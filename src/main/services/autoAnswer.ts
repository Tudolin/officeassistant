import { answerSpokenQuestion } from './assistant';
import { getRecentTranscript } from './sessionStore';
import { getSettings, setSettings } from '../config';
import type { AssistantMessage, TranscriptLine } from '../../shared/types';

/**
 * Speculative answering. The unavoidable part of the pipeline's latency is that
 * a question has to be *spoken*, *transcribed*, and only then can the model
 * start generating - and the user can only press the hotkey once all of that
 * already happened. So don't wait for the hotkey: the moment a line from the
 * other participants looks like a question, start answering it. By the time the
 * user reaches for the shortcut the answer is usually already on screen, and if
 * they press it mid-generation they simply join the stream in progress instead
 * of starting a second, slower call.
 */

/** Pause after a question-looking line before answering, so a question split across two segments arrives whole. */
const SETTLE_MS = 700;
/** How much conversation goes into a speculative answer. */
const TRANSCRIPT_WINDOW_MS = 45_000;
/** An auto answer older than this is stale - the hotkey asks again instead of showing it. */
const FRESH_MS = 60_000;

// Bare interrogatives. These appear in plenty of ordinary statements too
// ("como eu disse", "quando a gente subiu isso"), so they only count near the
// start or the end of an utterance, where a question actually puts them.
const INTERROGATIVES =
  /\b(o que|que que|qual|quais|como|por que|porqu[eê]|pra que|quando|onde|quem|quantos?|quantas?|what|why|how|when|where|who|which|whose)\b/i;

// Phrasings that are a request for an answer wherever they appear.
const QUESTION_PHRASES =
  /\b(me (fala|conta|explica|diz)|fala (um pouco )?sobre|conta (um pouco )?sobre|poderia|voc[eê] (pode|poderia|sabe|conhece|j[aá]|teria|usou|trabalhou)|diferen[cç]a entre|qual a sua|can you|could you|would you|do you|did you|have you|tell me|walk me through|difference between)\b/i;

const WORDS_FROM_EDGE = 6;

function looksLikeQuestion(text: string): boolean {
  const trimmed = text.trim();
  // Very short fragments ("how?", "ok what") are usually mis-segmented noise,
  // and answering them wastes a call and a slot in the panel.
  if (trimmed.length < 12) return false;

  // Speech-to-text punctuation is unreliable, but when it does produce a
  // question mark it is a strong signal.
  if (trimmed.includes('?')) return true;
  if (QUESTION_PHRASES.test(trimmed)) return true;

  const words = trimmed.split(/\s+/);
  const edges = [...words.slice(0, WORDS_FROM_EDGE), ...words.slice(-WORDS_FROM_EDGE)].join(' ');
  return INTERROGATIVES.test(edges);
}

/**
 * The answer the prompt asks for when the transcript held no real question.
 * A speculative run that comes back with this was triggered by an ordinary
 * sentence, so it is thrown away instead of cluttering the panel.
 */
function isNonAnswer(text: string): boolean {
  return /nenhuma pergunta clara/i.test(text.trim());
}

interface InFlight {
  controller: AbortController;
  promise: Promise<AssistantMessage | null>;
  /** The transcript tail this run was started for, used to skip duplicate work. */
  fingerprint: string;
}

let settleTimer: NodeJS.Timeout | null = null;
let inFlight: InFlight | null = null;
let lastAnswer: { message: AssistantMessage; at: number; consumed: boolean } | null = null;
let lastFingerprint = '';

function fingerprintOf(lines: TranscriptLine[]): string {
  return lines
    .slice(-4)
    .map((line) => line.text)
    .join(' | ')
    .toLowerCase()
    .replace(/[^a-z0-9áàâãéêíóôõúç ]/gi, '')
    .slice(-300);
}

function transcriptText(lines: TranscriptLine[]): string {
  return lines.map((line) => `[${line.speaker === 'you' ? 'Voce' : 'Outros'}] ${line.text}`).join('\n');
}

export function isAutoAnswerEnabled(): boolean {
  return getSettings().autoAnswerEnabled;
}

export function setAutoAnswerEnabled(enabled: boolean): boolean {
  setSettings({ autoAnswerEnabled: enabled });
  if (!enabled) cancelPending();
  return enabled;
}

export function cancelPending(): void {
  if (settleTimer) {
    clearTimeout(settleTimer);
    settleTimer = null;
  }
  inFlight?.controller.abort();
  inFlight = null;
}

/** Called for every new transcript line; decides whether to start answering ahead of the user. */
export function considerTranscriptLine(line: TranscriptLine): void {
  if (!isAutoAnswerEnabled()) return;
  // Only the other participants' speech is a question *to* the user. The user's
  // own microphone is them answering, which needs no help.
  if (line.speaker !== 'others') return;
  if (!looksLikeQuestion(line.text)) return;

  if (settleTimer) clearTimeout(settleTimer);
  settleTimer = setTimeout(start, SETTLE_MS);
}

function start(): void {
  settleTimer = null;
  const recent = getRecentTranscript(TRANSCRIPT_WINDOW_MS);
  if (recent.length === 0) return;

  const fingerprint = fingerprintOf(recent);
  // The same question re-triggering (two segments of one sentence, or the
  // speaker repeating themselves) shouldn't spend a second call.
  if (fingerprint === lastFingerprint && lastAnswer && Date.now() - lastAnswer.at < FRESH_MS) return;

  // A newer question supersedes whatever was still being generated.
  inFlight?.controller.abort();

  const controller = new AbortController();
  const startedAt = Date.now();
  lastFingerprint = fingerprint;

  const promise = answerSpokenQuestion(transcriptText(recent), {
    kind: 'auto',
    startedAt,
    signal: controller.signal,
    discardIf: isNonAnswer,
  }).then((message) => {
    if (inFlight?.controller === controller) inFlight = null;
    if (message && message.kind !== 'error') lastAnswer = { message, at: Date.now(), consumed: false };
    return message;
  });

  inFlight = { controller, promise, fingerprint };
}

/**
 * The hotkey's fast path: if a speculative answer for the current question is
 * already finished or still streaming, hand that back instead of starting a
 * duplicate call from scratch. Returns null when there's nothing usable and the
 * caller should ask normally.
 */
export async function takeSpeculativeAnswer(): Promise<AssistantMessage | null> {
  if (!isAutoAnswerEnabled()) return null;

  const recent = getRecentTranscript(TRANSCRIPT_WINDOW_MS);
  const fingerprint = fingerprintOf(recent);

  if (inFlight && inFlight.fingerprint === fingerprint) {
    return inFlight.promise;
  }

  if (
    lastAnswer &&
    !lastAnswer.consumed &&
    lastFingerprint === fingerprint &&
    Date.now() - lastAnswer.at < FRESH_MS
  ) {
    lastAnswer.consumed = true;
    return lastAnswer.message;
  }

  return null;
}

/** New meeting: nothing from the previous conversation should be reused. */
export function resetAutoAnswer(): void {
  cancelPending();
  lastAnswer = null;
  lastFingerprint = '';
}
