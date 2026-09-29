import { spawn } from 'child_process';
import { getSettings } from '../config';
import { buildSystemPrompt, getContext } from './meetingContext';

export interface ClaudeCallOptions {
  /** Restrict tool use; pass ['Read'] when the prompt references a local file (screenshot). */
  allowedTools?: string[];
  timeoutMs?: number;
  /**
   * When given, the answer is streamed token by token as Claude generates it.
   * First text lands in ~1.5s instead of the ~4-8s a complete answer takes, so
   * the user starts reading while the rest is still being written.
   */
  onDelta?: (text: string) => void;
  /** Aborts the call and kills the CLI - used to drop a speculative answer that a newer question superseded. */
  signal?: AbortSignal;
  /** Overrides the meeting briefing as the system prompt (tests/diagnostics). */
  systemPrompt?: string;
  /** Overrides settings.claudeModel for this call (e.g. a stronger model for the post-meeting review). */
  model?: string;
  /**
   * Sends the prompt on stdin instead of as a command-line argument. Needed for
   * long prompts (a full meeting transcript): Windows caps a command line at
   * 32,767 chars.
   */
  promptViaStdin?: boolean;
}

/**
 * Environment tuning shared by every call. These are the things Claude Code
 * does at startup that are pure overhead for a one-shot question typed during a
 * live meeting.
 */
function fastEnv(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // Extended thinking is on by default and costs real wall-clock time before
    // the first visible token - measured TTFT 2.9s -> 1.6s on a two-sentence
    // answer. These questions are short and factual; the thinking budget buys
    // nothing here.
    MAX_THINKING_TOKENS: '0',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
    DISABLE_NON_ESSENTIAL_MODEL_CALLS: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  };
}

function buildArgs(prompt: string, options: ClaudeCallOptions): string[] {
  const settings = getSettings();
  const streaming = Boolean(options.onDelta);
  // With no prompt argument, `claude -p` reads the prompt from stdin.
  const args = options.promptViaStdin ? ['-p'] : ['-p', prompt];

  if (streaming) {
    args.push('--output-format', 'stream-json', '--verbose', '--include-partial-messages');
  } else {
    args.push('--output-format', 'text');
  }

  const model = options.model || settings.claudeModel;
  if (model) {
    args.push('--model', model);
  }

  if (options.allowedTools && options.allowedTools.length > 0) {
    args.push('--allowedTools', options.allowedTools.join(','));
  } else {
    // Plain Q&A/translation calls never need file or shell access.
    args.push('--allowedTools', '');
  }

  // The overlay is meant for fast, unattended calls during a live meeting -
  // never block on an interactive permission prompt.
  args.push('--permission-mode', 'bypassPermissions');

  const systemPrompt = options.systemPrompt ?? buildSystemPrompt();

  if (settings.fastClaudeMode) {
    // None of Claude Code's project-awareness machinery helps answer a spoken
    // question, and all of it is startup latency: CLAUDE.md discovery, skills,
    // plugins, hooks, MCP server handshakes, session files on disk. Auth and
    // model selection are unaffected, so the user's own subscription login
    // keeps working.
    args.push('--safe-mode', '--strict-mcp-config', '--no-session-persistence');
    // Replaces Claude Code's large default system prompt with the meeting
    // briefing. Because the briefing changes only when the user edits it, the
    // prompt prefix stays byte-identical across calls and the API can serve it
    // from its prefix cache.
    args.push('--system-prompt', systemPrompt);
  } else if (systemPrompt) {
    args.push('--append-system-prompt', systemPrompt);
  }

  return args;
}

/**
 * Invokes the user's local Claude Code CLI in non-interactive "print" mode and
 * returns the full text response. Requires `claude` to already be logged in
 * (claude /login) with the user's own subscription - no API key is used.
 */
export function askClaude(prompt: string, options: ClaudeCallOptions = {}): Promise<string> {
  const settings = getSettings();
  const args = buildArgs(prompt, options);
  const streaming = Boolean(options.onDelta);

  return new Promise((resolve, reject) => {
    const child = spawn(settings.claudeCliPath, args, {
      windowsHide: true,
      env: fastEnv(),
      // Without this, the CLI waits ~3s to see if anything will be piped in
      // on stdin before proceeding - pure dead time for every single call
      // here, since none of them ever pipe input.
      stdio: [(options.promptViaStdin ? 'pipe' : 'ignore') as 'pipe' | 'ignore', 'pipe', 'pipe'],
    });

    if (options.promptViaStdin && child.stdin) {
      child.stdin.on('error', () => {
        // The CLI exiting early surfaces through 'close' with its stderr.
      });
      child.stdin.end(prompt, 'utf8');
    }

    let stderr = '';
    let textOutput = '';
    let streamedText = '';
    let resultText: string | null = null;
    let pending = '';
    let settled = false;

    const timeoutMs = options.timeoutMs ?? 45_000;
    const timer = setTimeout(() => {
      child.kill();
      fail(new Error(`Claude CLI timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    const onAbort = () => {
      child.kill();
      fail(new Error('aborted'));
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });

    function cleanup(): void {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    }

    function fail(err: Error): void {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    }

    function succeed(value: string): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    }

    /** One line of `--output-format stream-json` output. */
    function handleStreamLine(line: string): void {
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        return; // partial/non-JSON noise
      }

      if (event.type === 'stream_event' && event.event?.type === 'content_block_delta') {
        const delta = event.event.delta;
        // thinking_delta / signature_delta blocks also arrive here and must not
        // reach the panel as answer text.
        if (delta?.type === 'text_delta' && typeof delta.text === 'string') {
          streamedText += delta.text;
          options.onDelta?.(delta.text);
        }
        return;
      }

      if (event.type === 'result' && typeof event.result === 'string') {
        resultText = event.result;
      }
    }

    child.stdout!.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      if (!streaming) {
        textOutput += text;
        return;
      }
      pending += text;
      const lines = pending.split('\n');
      pending = lines.pop() ?? '';
      for (const line of lines) {
        if (line.trim()) handleStreamLine(line);
      }
    });

    child.stderr!.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      fail(new Error(`Failed to launch Claude CLI ("${settings.claudeCliPath}"): ${err.message}`));
    });

    child.on('close', (code) => {
      if (streaming && pending.trim()) handleStreamLine(pending);
      if (code === 0) {
        // The `result` event carries the authoritative final text; the
        // accumulated deltas are the fallback if it never arrived.
        succeed((resultText ?? streamedText ?? textOutput).trim() || textOutput.trim());
      } else {
        fail(new Error(stderr.trim() || `Claude CLI exited with code ${code}`));
      }
    });
  });
}

/**
 * Pays the CLI's cold-start cost (node boot, config load, auth check, and the
 * server-side cache entry for our system prompt) once at startup with a
 * throwaway question, so the first real question of the meeting doesn't.
 */
let prewarmed = false;

export function prewarmClaude(): void {
  if (prewarmed) return;
  prewarmed = true;
  askClaude('Responda apenas: ok', { timeoutMs: 30_000 })
    .then(() => console.log('[claudeCli] prewarm done'))
    .catch((err) => console.warn('[claudeCli] prewarm failed:', (err as Error).message));
}

export function askClaudeAboutImage(
  imagePath: string,
  question: string,
  options: ClaudeCallOptions = {}
): Promise<string> {
  const prompt = [
    `Read the image file at "${imagePath}".`,
    question?.trim()
      ? `Then help with this: ${question.trim()}`
      : 'Then explain what is shown, and if it is a coding problem, question, or exercise, solve it directly with a clear, ready-to-use answer.',
    'Be concise and go straight to the answer/solution - this is being read during a live meeting.',
  ].join('\n');

  return askClaude(prompt, { ...options, allowedTools: ['Read'] });
}

/**
 * Given the last stretch of live transcript (mic + system audio, chronological),
 * finds the question being asked to the user and answers it directly. Meant
 * for spoken questions (e.g. an interviewer talking) that never touch the
 * screen, so screenshotAsk can't help.
 *
 * The meeting briefing lives in the system prompt (see meetingContext), not
 * here, so this prompt stays small and the briefing stays cacheable.
 */
export function answerFromTranscript(transcriptText: string, options: ClaudeCallOptions = {}): Promise<string> {
  const language = getContext().answerLanguage;
  const replyLanguage =
    language === 'pt'
      ? 'Responda em portugues.'
      : language === 'en'
        ? 'Answer in English.'
        : 'Reply in the same language as the question.';

  const prompt = [
    'Transcript of the last seconds of the meeting ("Voce" = the user\'s microphone, "Outros" = the other participant(s)):',
    transcriptText,
    '',
    'This is raw real-time speech-to-text: expect run-on sentences, missing punctuation and misheard words. The question may not be the last line and may be phrased awkwardly - read past the noise and find the underlying question being asked to "Voce".',
    'The questions are usually simple/factual - prioritize being fast and correct over exhaustive.',
    `Reply in this exact compact format. ${replyLanguage}`,
    'Pergunta: <the question you identified, one line>',
    'Resposta: <a solid, correct, direct answer - 2-4 sentences max>',
    'Por que: <one short sentence justifying the answer>',
    '',
    'If no clear question is present, reply with exactly: "Nenhuma pergunta clara detectada."',
  ].join('\n');

  return askClaude(prompt, { timeoutMs: 20_000, ...options });
}

export function translateLine(text: string, options: ClaudeCallOptions = {}): Promise<string> {
  const prompt = [
    'You are a real-time meeting interpreter between Portuguese and English.',
    'Translate the following utterance to the other language of the pair (if it is Portuguese, translate to English; if English, translate to Portuguese).',
    'Reply with ONLY the translation, no explanations, no quotes.',
    '',
    `Utterance: ${text}`,
  ].join('\n');

  return askClaude(prompt, { timeoutMs: 20_000, ...options });
}
