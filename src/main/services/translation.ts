import { translateLine } from './claudeCli';
import { getSettings } from '../config';
import type { TranscriptLine } from '../../shared/types';

type TranslationListener = (line: TranscriptLine) => void;

/**
 * Translation runs one Claude call per line, which is slower than speech
 * arrives when someone talks continuously. Left unbounded, the queue turns into
 * a growing backlog that competes with the assistant for CPU and API time and
 * eventually shows translations of things said a minute ago. Only the newest
 * few lines are worth translating live, so the queue is a small buffer that
 * drops the oldest pending lines instead of growing.
 */
const MAX_PENDING = 3;

let listener: TranslationListener | null = null;
let pending: TranscriptLine[] = [];
let draining = false;

export function onTranslation(cb: TranslationListener): void {
  listener = cb;
}

export function queueTranslation(line: TranscriptLine): void {
  if (!getSettings().translationEnabled) return;

  pending.push(line);
  if (pending.length > MAX_PENDING) pending = pending.slice(-MAX_PENDING);
  void drain();
}

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    while (pending.length > 0) {
      const line = pending.shift() as TranscriptLine;
      try {
        const translation = await translateLine(line.text);
        listener?.({ ...line, translation });
      } catch (err) {
        console.error('[translation] failed:', (err as Error).message);
      }
    }
  } finally {
    draining = false;
  }
}

/** New meeting: drop anything still waiting from the previous one. */
export function resetTranslationQueue(): void {
  pending = [];
}
