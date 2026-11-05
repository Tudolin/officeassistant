import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getSettings } from '../config';
import { buildWhisperPrompt } from './meetingContext';
import { cleanTranscript } from './audioPipeline';
import { dropRepeats } from './languageGuard';
import { lineAudioPath, persistSession, sessionAudioDir } from './sessionStore';
import { pcm16ToWav } from './wav';
import type { MeetingSession, SpeakerTag, TranscriptLine } from '../../shared/types';

/**
 * Post-meeting pass that re-transcribes the meeting with a bigger model.
 *
 * Live transcription has to keep up with the conversation, so it runs a model
 * small enough to answer in ~2s per chunk. The note that lands in Obsidian
 * (and the transcript Claude reviews) has no such deadline. Measured on real
 * PT-BR speech over a VoIP-degraded line: ggml-small live 27.9% WER vs.
 * large-v3-turbo 19.7%, and turbo is far too slow per chunk on a CPU to run
 * live. Here each speaker's chunks are joined into one file, so whisper sees
 * full 30s windows (one encoder pass per 30s instead of per 2-5s chunk) plus
 * the preceding text as context, then the result is mapped back onto the
 * original lines by timestamp.
 */

const SAMPLE_RATE = 16_000;
const WAV_HEADER_BYTES = 44;
/** Silence between joined chunks, so whisper sees a boundary between utterances. */
const GAP_MS = 500;

interface Placed {
  line: TranscriptLine;
  file: string;
  startMs: number;
  endMs: number;
}

interface Segment {
  fromMs: number;
  toMs: number;
  text: string;
}

const running = new Map<string, Promise<number>>();

export function isRefineEnabled(): boolean {
  const { whisperRefineModelPath, whisperBinaryPath } = getSettings();
  return !!whisperRefineModelPath && !!whisperBinaryPath && fs.existsSync(whisperRefineModelPath);
}

/**
 * Re-transcribes every line of the session that still has its audio on disk,
 * then deletes that audio. Resolves to the number of lines rewritten. Safe to
 * call repeatedly: concurrent calls for one session share a run, and lines
 * refined earlier have no audio left to redo.
 */
export function refineSession(session: MeetingSession): Promise<number> {
  const pending = running.get(session.id);
  if (pending) return pending;
  const run = doRefine(session).finally(() => running.delete(session.id));
  running.set(session.id, run);
  return run;
}

async function doRefine(session: MeetingSession): Promise<number> {
  if (!isRefineEnabled()) return 0;
  let changed = 0;
  const done: string[] = [];
  for (const speaker of ['you', 'others'] as SpeakerTag[]) {
    const lines = session.transcript.filter((l) => l.speaker === speaker && fs.existsSync(lineAudioPath(session, l)));
    if (lines.length === 0) continue;
    changed += await refineSpeaker(session, speaker, lines);
    done.push(...lines.map((l) => lineAudioPath(session, l)));
  }
  persistSession(session);
  for (const file of done) fs.rmSync(file, { force: true });
  const dir = sessionAudioDir(session);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length === 0) fs.rmSync(dir, { recursive: true, force: true });
  return changed;
}

async function refineSpeaker(session: MeetingSession, speaker: SpeakerTag, lines: TranscriptLine[]): Promise<number> {
  const gap = Buffer.alloc(Math.round((GAP_MS / 1000) * SAMPLE_RATE) * 2);
  const parts: Buffer[] = [];
  const placed: Placed[] = [];
  let cursorMs = 0;
  for (const line of lines) {
    const file = lineAudioPath(session, line);
    const pcm = fs.readFileSync(file).subarray(WAV_HEADER_BYTES);
    const durMs = (pcm.length / 2 / SAMPLE_RATE) * 1000;
    placed.push({ line, file, startMs: cursorMs, endMs: cursorMs + durMs });
    parts.push(pcm, gap);
    cursorMs += durMs + GAP_MS;
  }

  const base = path.join(os.tmpdir(), `meeting-copilot-refine-${session.id}-${speaker}`);
  fs.writeFileSync(`${base}.wav`, pcm16ToWav(Buffer.concat(parts), SAMPLE_RATE, 1));
  const settings = getSettings();
  const language = speaker === 'you' ? settings.whisperLanguageYou : settings.whisperLanguageOthers;
  let segments: Segment[];
  try {
    segments = await runWhisper(`${base}.wav`, base, language, cursorMs);
  } finally {
    fs.rmSync(`${base}.wav`, { force: true });
    fs.rmSync(`${base}.json`, { force: true });
  }

  // Each refined segment belongs to the chunk its midpoint falls in. A chunk
  // can receive several segments (or none, when whisper folded its words into
  // a neighbour's segment).
  // Cleaned per segment, before joining: a hallucinated segment ("Legenda por
  // ...") must cost only itself, not blank out the real speech it is glued to.
  const usable = dropRepeats(segments.map((s) => ({ ...s, text: cleanTranscript(s.text) })));
  const texts = new Map<TranscriptLine, string[]>();
  for (const seg of usable) {
    const mid = (seg.fromMs + seg.toMs) / 2;
    const owner = placed.find((p) => mid < p.endMs + GAP_MS) ?? placed[placed.length - 1];
    texts.set(owner.line, [...(texts.get(owner.line) ?? []), seg.text]);
  }

  let changed = 0;
  for (const p of placed) {
    const refined = (texts.get(p.line) ?? []).join(' ').replace(/\s+/g, ' ').trim();
    if (refined) {
      if (refined !== p.line.text) {
        p.line.text = refined;
        // The live translation was of the old wording.
        delete p.line.translation;
        changed++;
      }
      continue;
    }
    // No segment of its own. If a neighbour's segment spans this chunk, its
    // words were absorbed there - keeping the live text would duplicate them.
    // Otherwise whisper found no speech; keep the live text rather than lose it.
    const covered = segments.some((s) => s.fromMs < p.endMs && s.toMs > p.startMs);
    if (covered) {
      session.transcript.splice(session.transcript.indexOf(p.line), 1);
      changed++;
    }
  }
  return changed;
}

function runWhisper(wavPath: string, outBase: string, language: string, audioMs: number): Promise<Segment[]> {
  const settings = getSettings();
  // Full-quality decoding: beam search and temperature fallback stay on, and
  // text context carries across windows - the opposite of the live path's
  // speed settings, because nothing is waiting on this.
  const args = [
    '-m', settings.whisperRefineModelPath,
    '-f', wavPath,
    '-l', language,
    '-oj',
    '-of', outBase,
    '-np',
    '-sns',
    '-t', String(Math.max(1, os.cpus().length - 1)),
  ];
  const prompt = buildWhisperPrompt();
  if (prompt) args.push('--prompt', prompt);

  return new Promise((resolve, reject) => {
    const child = spawn(settings.whisperBinaryPath, args, { windowsHide: true });
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr = (stderr + chunk.toString('utf8')).slice(-2000);
    });
    // Generous: a big model on a slow CPU can take several times real time.
    const timer = setTimeout(() => child.kill(), 10 * audioMs + 120_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      try {
        const json = JSON.parse(fs.readFileSync(`${outBase}.json`, 'utf8')) as {
          transcription?: Array<{ offsets?: { from?: number; to?: number }; text?: string }>;
        };
        resolve(
          (json.transcription ?? []).map((s) => ({
            fromMs: s.offsets?.from ?? 0,
            toMs: s.offsets?.to ?? 0,
            text: (s.text ?? '').trim(),
          }))
        );
      } catch {
        reject(new Error(`whisper.cpp (refino) falhou, código ${code}: ${stderr.slice(-400)}`));
      }
    });
  });
}
