import path from 'path';
import os from 'os';
import fs from 'fs';
import { pcm16ToWav } from './wav';
import { transcribeWavFile } from './whisper';
import { ensureServer, isServerRunning, resetServerState, stopServer, transcribeViaServer } from './whisperServer';
import { buildWhisperPrompt } from './meetingContext';
import { getSettings } from '../config';
import type { SpeakerTag, TranscriptLine } from '../../shared/types';

const SAMPLE_RATE = 16_000;

type TranscriptListener = (line: TranscriptLine) => void;
type HeartbeatListener = (info: { speaker: SpeakerTag; timestamp: number; hadSpeech: boolean; latencyMs?: number }) => void;
type DiagnosticListener = (message: string) => void;

let enabled = false;
let listener: TranscriptListener | null = null;
let heartbeatListener: HeartbeatListener | null = null;
let diagnosticListener: DiagnosticListener | null = null;

// One serial queue per speaker so we never have two transcriptions in flight
// for the same audio source (system audio vs. microphone) - out-of-order
// results would scramble the transcript.
const queues: Record<SpeakerTag, Promise<void>> = {
  you: Promise.resolve(),
  others: Promise.resolve(),
};

export function setTranscriptionEnabled(value: boolean): void {
  enabled = value;
  if (value) {
    // Load the model into the warm server now, while the user is still getting
    // the meeting started - otherwise the first chunk of real speech pays the
    // one-off model load (~1-3s for base, more for medium) on top of its own
    // transcription.
    try {
      ensureServer();
    } catch (err) {
      console.error('[audioPipeline] whisper warm-up failed:', (err as Error).message);
    }
  } else {
    stopServer();
  }
}

export function isTranscriptionEnabled(): boolean {
  return enabled;
}

export function onTranscriptLine(cb: TranscriptListener): void {
  listener = cb;
}

/** Fires after every processed chunk (speech or not) - proof the pipeline is alive. */
export function onHeartbeat(cb: HeartbeatListener): void {
  heartbeatListener = cb;
}

/** Fires when a chunk fails to process (e.g. whisper.cpp missing/crashing). */
export function onDiagnostic(cb: DiagnosticListener): void {
  diagnosticListener = cb;
}

// Woken by the next chunk that arrives from the capture window - see
// waitForNextChunk.
let chunkWaiters: Array<() => void> = [];

/**
 * Resolves as soon as the next captured chunk arrives, or after `timeoutMs` if
 * none does. Used right after forcing a flush: the alternative, a fixed sleep
 * long enough to cover the IPC round-trip, spent that time even when the chunk
 * had already landed.
 */
export function waitForNextChunk(timeoutMs: number): Promise<void> {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chunkWaiters = chunkWaiters.filter((waiter) => waiter !== finish);
      resolve();
    };
    chunkWaiters.push(finish);
    setTimeout(finish, timeoutMs);
  });
}

/** Resolves once whatever chunk is currently queued for each speaker has finished transcribing. */
export function waitForQueues(): Promise<void> {
  return Promise.all([queues.you, queues.others]).then(() => undefined);
}

/** Drops the cached whisper-server so the next chunk picks up new paths/settings. */
export function reloadWhisperEngine(): void {
  resetServerState();
  if (enabled) ensureServer();
}

export function isWhisperServerActive(): boolean {
  return isServerRunning();
}

export interface ChunkMeta {
  /** Date.now() when the capture side closed this segment. */
  capturedAt: number;
  /** Audio length in ms, used to size whisper's encoder context. */
  durationMs: number;
}

/**
 * Called from the IPC handler whenever the hidden audio-capture window flushes
 * one speech segment of raw 16-bit PCM mono samples for a source.
 */
export function ingestPcmChunk(speaker: SpeakerTag, pcmBuffer: Buffer, meta?: ChunkMeta): void {
  if (!enabled) return;

  for (const waiter of chunkWaiters.splice(0)) waiter();

  const capturedAt = meta?.capturedAt ?? Date.now();
  const durationMs = meta?.durationMs ?? (pcmBuffer.length / 2 / SAMPLE_RATE) * 1000;

  queues[speaker] = queues[speaker].then(async () => {
    const settings = getSettings();
    const language = speaker === 'you' ? settings.whisperLanguageYou : settings.whisperLanguageOthers;
    const prompt = buildWhisperPrompt();
    const wav = pcm16ToWav(pcmBuffer, SAMPLE_RATE, 1);

    try {
      let text: string | null = null;

      // Warm server first: the model is already resident, so this skips both a
      // process spawn and a model load. Writing the WAV to disk is skipped too
      // (unless the user asked to keep chunks for debugging) - it only existed
      // because whisper-cli can't read audio from stdin.
      try {
        text = await transcribeViaServer(wav, { language, prompt, durationMs });
      } catch (err) {
        console.warn('[audioPipeline] whisper-server failed, falling back to CLI:', (err as Error).message);
        text = null;
      }

      if (text === null) {
        const wavPath = path.join(os.tmpdir(), `meeting-copilot-${speaker}-${Date.now()}.wav`);
        fs.writeFileSync(wavPath, wav);
        ({ text } = await transcribeWavFile(wavPath, language, { prompt, durationMs }));
      } else if (settings.keepAudioChunks) {
        fs.writeFileSync(path.join(os.tmpdir(), `meeting-copilot-${speaker}-${Date.now()}.wav`), wav);
      }

      const cleaned = cleanTranscript(text);
      const latencyMs = Date.now() - capturedAt;
      heartbeatListener?.({ speaker, timestamp: Date.now(), hadSpeech: !!cleaned, latencyMs });
      if (!cleaned) return;

      const line: TranscriptLine = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        timestamp: Date.now(),
        speaker,
        language: language === 'auto' ? 'unknown' : language,
        text: cleaned,
        latencyMs,
      };
      listener?.(line);
    } catch (err) {
      const message = `Transcrição falhou (${speaker === 'you' ? 'Você' : 'Outros'}): ${(err as Error).message}`;
      console.error('[audioPipeline]', message);
      diagnosticListener?.(message);
    }
  });
}

function cleanTranscript(raw: string): string {
  const text = raw.replace(/\[[^\]]*\]/g, '').trim();
  // Filter whisper.cpp's common "silence" hallucinations on empty/near-silent chunks.
  const noise = ['', '.', '...', 'you', 'thank you.', '[BLANK_AUDIO]'];
  if (noise.includes(text.toLowerCase())) return '';
  // A chunk that is nothing but a non-speech annotation - "(whistling)",
  // "(música)", "(applause)" - is background noise, not something anyone said.
  if (/^\([^)]*\)$/.test(text)) return '';
  return text;
}
