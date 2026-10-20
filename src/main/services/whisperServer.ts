import { spawn, ChildProcess } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { getSettings } from '../config';
import type { WhisperLang } from '../../shared/types';

/**
 * whisper.cpp ships a `whisper-server` next to `whisper-cli` in the same
 * release archive. Keeping one of those alive removes the two costs that
 * dominated per-chunk latency in the spawn-per-chunk design: process startup
 * and re-reading/allocating the whole ggml model for every single chunk.
 * Measured on this machine with ggml-base and a 6s chunk: ~1.55s spawning
 * whisper-cli vs. ~0.55s posting to a warm server.
 *
 * Everything here degrades gracefully: if the binary is absent or the process
 * dies, `transcribeViaServer` throws/returns null and the caller falls back to
 * the CLI path.
 */

interface ServerState {
  /** null until the process has actually been spawned by the async startup below. */
  child: ChildProcess | null;
  port: number;
  binaryPath: string;
  modelPath: string;
  /**
   * Resolves when startup finished, successfully or not - it deliberately
   * never rejects. A rejected promise here would go unhandled whenever the
   * warm-up runs with no chunk waiting on it, and node turns an unhandled
   * rejection into a process crash. Failure is reported through `child`
   * staying null instead, which sends callers down the CLI path.
   */
  ready: Promise<void>;
}

let server: ServerState | null = null;
let startupError: string | null = null;

/** Sibling of the configured whisper-cli.exe, or null when the build has no server. */
export function findServerBinary(): string | null {
  const cli = getSettings().whisperBinaryPath;
  if (!cli) return null;
  const dir = path.dirname(cli);
  const exe = process.platform === 'win32' ? '.exe' : '';
  for (const name of [`whisper-server${exe}`, `server${exe}`]) {
    const candidate = path.join(dir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error('could not reserve a local port'))));
    });
  });
}

async function waitUntilListening(port: number, child: ChildProcess, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`whisper-server exited with code ${child.exitCode}`);
    try {
      // Any HTTP answer at all proves the model finished loading and the
      // request loop is up - whisper-server only binds the socket after that.
      await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 150));
    }
  }
  throw new Error('whisper-server did not start listening in time');
}

/**
 * Starts the warm server if it isn't running (or if the configured binary/model
 * changed under it). Safe to call repeatedly and concurrently - callers await
 * the same `ready` promise.
 */
export function ensureServer(): ServerState | null {
  const settings = getSettings();
  if (!settings.whisperServerEnabled || !settings.whisperModelPath) return null;

  const binaryPath = findServerBinary();
  if (!binaryPath) return null;

  if (server) {
    const exited = server.child !== null && server.child.exitCode !== null;
    const stale = exited || server.binaryPath !== binaryPath || server.modelPath !== settings.whisperModelPath;
    if (!stale) return server;
    stopServer();
  }

  if (startupError) return null;

  const threads = String(Math.max(2, os.cpus().length - 2));
  // The state object is created up front and filled in by the async startup
  // below: callers get a handle (and its `ready` promise) immediately, while
  // `child` and `port` only exist once the process has actually been spawned.
  const state: ServerState = {
    child: null,
    port: 0,
    binaryPath,
    modelPath: settings.whisperModelPath,
    ready: Promise.resolve(),
  };

  state.ready = (async () => {
    const port = await findFreePort();
    const args = [
      '-m', settings.whisperModelPath,
      '--host', '127.0.0.1',
      '--port', String(port),
      '-t', threads,
      '-nt',
      '-l', 'auto',
    ];
    if (settings.fastWhisper) {
      // Greedy decode: no beam search, no best-of resampling, and no
      // temperature-fallback re-decodes (the single biggest source of
      // multi-second spikes on noisy meeting audio).
      args.push('-bo', '1', '-bs', '1', '-nf', '-mc', '0');
      // Stops whisper emitting non-speech annotations ("(whistling)",
      // "(música de fundo)") for background noise, which would otherwise land
      // in the transcript and, worse, in the prompt the assistant reads.
      args.push('-sns');
    }

    const child = spawn(binaryPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    state.child = child;
    state.port = port;
    child.stderr?.on('data', (chunk) => console.log('[whisper-server]', chunk.toString('utf8').trim().slice(-300)));
    child.on('exit', (code) => {
      console.warn(`[whisper-server] exited with code ${code}`);
      if (server?.child === child) server = null;
    });

    await waitUntilListening(port, child);
  })().catch((err) => {
    // One failed start is remembered so we don't respawn a broken binary on
    // every chunk; the CLI path takes over for the rest of the session.
    startupError = (err as Error).message;
    console.error('[whisper-server] failed to start:', startupError);
    state.child?.kill();
    state.child = null;
    if (server === state) server = null;
  });

  server = state;
  return server;
}

export function stopServer(): void {
  server?.child?.kill();
  server = null;
}

/** Clears the "this binary is broken" latch, e.g. after the user fixes the path. */
export function resetServerState(): void {
  stopServer();
  startupError = null;
}

/** True only once the process is up and has not exited - false while it is still loading. */
export function isServerRunning(): boolean {
  return server?.child != null && server.child.exitCode === null;
}

/**
 * Audio context in encoder frames (1500 == the full 30s window whisper always
 * pads to). A 4s chunk needs ~200 frames, so asking for the whole window burns
 * encoder time on padding. Sized to the chunk with generous headroom, and never
 * below 512 - lower starts costing accuracy even on short audio.
 */
function audioContextFor(durationMs: number, fast: boolean): number | null {
  if (!fast) return null;
  const frames = Math.ceil((durationMs / 30_000) * 1500 * 1.5);
  return Math.min(1500, Math.max(512, frames));
}

export interface ServerTranscribeOptions {
  language: WhisperLang;
  prompt: string;
  durationMs: number;
  timeoutMs?: number;
}

export interface ServerTranscribeResult {
  text: string;
  /** Language whisper decoded with, as the server reports it (e.g. "portuguese"); null if absent. */
  detectedLanguage: string | null;
}

/** Posts one WAV to the warm server. Returns null when no server is available. */
export async function transcribeViaServer(
  wav: Buffer,
  { language, prompt, durationMs, timeoutMs = 30_000 }: ServerTranscribeOptions
): Promise<ServerTranscribeResult | null> {
  const state = ensureServer();
  if (!state) return null;
  // `child`/`port` are assigned by the startup routine, so they are only
  // readable once `ready` has settled - and a null `child` at that point means
  // the server never came up, so the caller should fall back to the CLI.
  await state.ready;
  if (!state.child || state.child.exitCode !== null) return null;

  const settings = getSettings();
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(wav)], { type: 'audio/wav' }), 'chunk.wav');
  // verbose_json rather than plain text: it also reports which language the
  // chunk was decoded as, which is what lets an "auto" chunk that whisper
  // misdetected (French, Indonesian, Chinese...) be retried as PT/EN.
  form.append('response_format', 'verbose_json');
  form.append('temperature', '0.0');
  form.append('language', language);
  if (prompt) form.append('prompt', prompt);
  const audioCtx = audioContextFor(durationMs, settings.fastWhisper);
  if (audioCtx) form.append('audio_ctx', String(audioCtx));

  const res = await fetch(`http://127.0.0.1:${state.port}/inference`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`whisper-server HTTP ${res.status}: ${body.slice(0, 200)}`);
  return parseServerResponse(body);
}

function parseServerResponse(body: string): ServerTranscribeResult {
  let json: { text?: unknown; language?: unknown; detected_language?: unknown; segments?: unknown };
  try {
    json = JSON.parse(body);
  } catch {
    // A server build that ignores response_format answers with plain text.
    return { text: body.trim(), detectedLanguage: null };
  }
  let text = typeof json.text === 'string' ? json.text : '';
  if (!text && Array.isArray(json.segments)) {
    text = json.segments.map((seg: { text?: unknown }) => (typeof seg?.text === 'string' ? seg.text : '')).join('');
  }
  const detected = [json.detected_language, json.language].find((value) => typeof value === 'string');
  return { text: text.trim(), detectedLanguage: (detected as string | undefined) ?? null };
}
