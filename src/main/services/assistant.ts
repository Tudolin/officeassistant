import { answerFromTranscript, askClaude, askClaudeAboutImage, type ClaudeCallOptions } from './claudeCli';
import { addAssistantMessage } from './sessionStore';
import type { AssistantMessage, AssistantStreamEvent } from '../../shared/types';

/**
 * Every assistant answer - typed question, screenshot question, spoken-question
 * answer, speculative auto-answer - runs through here so they all stream to the
 * panels the same way and all end up in the session log.
 */

type StreamListener = (event: AssistantStreamEvent) => void;

let streamListener: StreamListener | null = null;

export function onAssistantStream(cb: StreamListener): void {
  streamListener = cb;
}

let counter = 0;
function nextId(suffix: string): string {
  counter += 1;
  return `${Date.now()}-${counter}-${suffix}`;
}

interface RunOptions {
  /** Kind recorded on the resulting message: 'answer' for user-triggered, 'auto' for speculative. */
  kind: AssistantMessage['kind'];
  /** When the user's action happened, for the reported latency. */
  startedAt?: number;
  signal?: AbortSignal;
  /**
   * Lets a speculative run discard its own answer - nothing is logged and the
   * panels drop the partial text. Used when the model reports that there was no
   * real question in the transcript, so a guess triggered by an ordinary
   * sentence leaves no trace.
   */
  discardIf?: (text: string) => boolean;
  /** Does the actual call; gets the delta callback to forward streamed text. */
  call: (options: ClaudeCallOptions) => Promise<string>;
}

/**
 * Runs one assistant call, streaming its text out as it arrives and persisting
 * the finished message. Errors become an 'error' message rather than throwing,
 * except aborts (a superseded speculative answer), which resolve to null.
 */
export async function runAssistantCall({
  kind,
  startedAt = Date.now(),
  signal,
  discardIf,
  call,
}: RunOptions): Promise<AssistantMessage | null> {
  const id = nextId(kind);
  let streamed = '';

  const emit = (event: AssistantStreamEvent) => streamListener?.(event);

  try {
    const text = await call({
      signal,
      onDelta: (delta) => {
        streamed += delta;
        emit({ id, kind, delta });
      },
    });

    const latencyMs = Date.now() - startedAt;
    const finalText = text || streamed;

    if (discardIf?.(finalText)) {
      emit({ id, kind, delta: '', done: true, text: '' });
      return null;
    }

    const message: AssistantMessage = { id, timestamp: Date.now(), kind, text: finalText, latencyMs };
    addAssistantMessage(message);
    emit({ id, kind, delta: '', done: true, text: message.text, latencyMs });
    return message;
  } catch (err) {
    const reason = (err as Error).message;
    if (signal?.aborted || reason === 'aborted') {
      // Superseded by a newer question: drop it silently, and tell the panels to
      // discard the partial text they already rendered.
      emit({ id, kind, delta: '', done: true, text: '' });
      return null;
    }
    const message: AssistantMessage = { id, timestamp: Date.now(), kind: 'error', text: reason };
    addAssistantMessage(message);
    emit({ id, kind: 'error', delta: '', done: true, text: reason });
    return message;
  }
}

/** Records what the user asked (or what triggered an answer) before the answer streams in. */
export function logPrompt(kind: AssistantMessage['kind'], text: string, imagePath?: string): AssistantMessage {
  const message: AssistantMessage = { id: nextId(kind), timestamp: Date.now(), kind, text, imagePath };
  addAssistantMessage(message);
  streamListener?.({ id: message.id, kind, delta: text, done: true, text });
  return message;
}

export function askTyped(question: string, startedAt: number): Promise<AssistantMessage | null> {
  return runAssistantCall({
    kind: 'answer',
    startedAt,
    call: (options) => askClaude(question, options),
  });
}

export function askScreenshot(imagePath: string, question: string, startedAt: number): Promise<AssistantMessage | null> {
  return runAssistantCall({
    kind: 'answer',
    startedAt,
    call: (options) => askClaudeAboutImage(imagePath, question, options),
  });
}

export function answerSpokenQuestion(
  transcriptText: string,
  {
    kind = 'answer',
    startedAt,
    signal,
    discardIf,
  }: {
    kind?: AssistantMessage['kind'];
    startedAt: number;
    signal?: AbortSignal;
    discardIf?: (text: string) => boolean;
  }
): Promise<AssistantMessage | null> {
  return runAssistantCall({
    kind,
    startedAt,
    signal,
    discardIf,
    call: (options) => answerFromTranscript(transcriptText, options),
  });
}
