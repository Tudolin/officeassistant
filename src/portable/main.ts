// Must stay the first import: redirects userData next to the .exe before
// config.ts creates its settings store (see paths.ts).
import { dataDir, transcriptsDir, whisperDir } from './paths';
import { app, BrowserWindow, clipboard, ipcMain, shell } from 'electron';
import fs from 'fs';
import path from 'path';
import { getSettings, setSettings } from '../main/config';
import { createAudioCaptureWindow, getAudioCaptureWindow } from '../main/windows/audioCaptureWindow';
import {
  ingestPcmChunk,
  onDiagnostic,
  onHeartbeat,
  onTranscriptLine,
  setTranscriptionEnabled,
  waitForNextChunk,
  waitForQueues,
} from '../main/services/audioPipeline';
import { stopServer } from '../main/services/whisperServer';
import { getContext, saveContext } from '../main/services/meetingContext';
import { addTranscriptLine, saveLineAudio, startNewMeeting } from '../main/services/sessionStore';
import { isRefineEnabled, refineSession } from '../main/services/transcriptRefiner';
import { buildAssistantPrompt, buildTranscriptMarkdown } from './transcriptMarkdown';
import { IPC } from '../shared/ipc-channels';
import { PORTABLE_IPC, type PortableOptions, type PortableState } from './ipc';
import type { MeetingSession, TranscriptLine, WhisperLang } from '../shared/types';

/**
 * "Meeting Transcriber": the meeting-copilot capture + whisper pipeline with
 * everything else stripped out (no Claude CLI, overlay, hotkeys, Obsidian or
 * installer). Unzip, run the .exe, press Gravar; each meeting becomes a
 * Markdown file in Transcricoes/ next to the .exe, ready to paste into a chat
 * assistant.
 */

let win: BrowserWindow | null = null;
let recording = false;
let session: MeetingSession | null = null;
let startedAt = 0;
let outFile = '';
let refining = false;
let lastStatus = '';
let saveTimer: NodeJS.Timeout | null = null;

function findFile(dir: string, test: (name: string) => boolean): string | null {
  if (!fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFile(full, test);
      if (found) return found;
    } else if (test(entry.name)) {
      return full;
    }
  }
  return null;
}

/** Points the shared whisper settings at the binary and models shipped in whisper/. */
function configureWhisper(): string | null {
  const exe = process.platform === 'win32' ? '.exe' : '';
  const cli = findFile(whisperDir, (n) => n.toLowerCase() === `whisper-cli${exe}`);
  const models = path.join(whisperDir, 'models');
  const live =
    findFile(models, (n) => /^ggml-small.*\.bin$/i.test(n)) ??
    findFile(models, (n) => /^ggml-(?!large).*\.bin$/i.test(n));
  const refine = findFile(models, (n) => /^ggml-large.*\.bin$/i.test(n));
  setSettings({
    whisperBinaryPath: cli ?? '',
    // With only the big model present, it has to do the live work too.
    whisperModelPath: live ?? refine ?? '',
    whisperRefineModelPath: live && refine ? refine : '',
    dataDir,
    setupCompleted: true,
  });
  if (!cli) return `Não encontrei whisper-cli${exe} dentro de ${whisperDir}.`;
  if (!live && !refine) return `Não encontrei nenhum modelo ggml-*.bin em ${models}.`;
  return null;
}

function state(): PortableState {
  const settings = getSettings();
  return {
    recording,
    refining,
    startedAt,
    transcript: session?.transcript ?? [],
    outFile,
    status: lastStatus,
    liveModel: path.basename(settings.whisperModelPath || '-'),
    refineModel: settings.whisperRefineModelPath ? path.basename(settings.whisperRefineModelPath) : '',
  };
}

function send(channel: string, payload: unknown): void {
  win?.webContents.send(channel, payload);
}

function setStatus(message: string): void {
  lastStatus = message;
  send(PORTABLE_IPC.status, message);
}

function fileNameFor(start: number, name: string): string {
  const d = new Date(start);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}h${pad(d.getMinutes())}`;
  const safe = name.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
  return `${stamp} - ${safe || 'Reunião'}.md`;
}

function writeTranscript(refined: boolean): void {
  if (!session || !outFile) return;
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const md = buildTranscriptMarkdown(session.transcript, {
    startedAt,
    endedAt: recording ? Date.now() : session.transcript.at(-1)?.timestamp ?? Date.now(),
    refined,
    glossary: getContext().glossary,
  });
  fs.writeFileSync(outFile, md, 'utf8');
}

/** Saved while recording too, so a crash or a forgotten Parar never loses the meeting. */
function scheduleSave(): void {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      writeTranscript(false);
    } catch (err) {
      console.error('[portable] autosave failed:', (err as Error).message);
    }
  }, 5_000);
}

function startRecording(name: string): PortableState {
  if (recording) return state();
  const problem = configureWhisper();
  if (problem) {
    setStatus(problem);
    return state();
  }
  session = startNewMeeting();
  startedAt = Date.now();
  outFile = path.join(transcriptsDir, fileNameFor(startedAt, name));
  recording = true;
  setTranscriptionEnabled(true);
  getAudioCaptureWindow()?.webContents.send(IPC.audioCaptureStart);
  setStatus('Gravando. Fale normalmente; o texto aparece alguns segundos depois de cada frase.');
  return state();
}

async function stopRecording(): Promise<PortableState> {
  if (!recording || !session) return state();
  // Stopping the capture flushes the segment in progress; wait for it to be
  // transcribed before turning the pipeline off (it drops chunks once off).
  getAudioCaptureWindow()?.webContents.send(IPC.audioCaptureStop);
  await waitForNextChunk(1_000);
  await waitForQueues();
  recording = false;
  setTranscriptionEnabled(false);
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  writeTranscript(false);
  send(PORTABLE_IPC.state, state());

  const finished = session;
  if (!isRefineEnabled() || finished.transcript.length === 0) {
    setStatus(`Transcrição salva em ${outFile}`);
    return state();
  }
  refining = true;
  setStatus('Transcrição salva. Revisando com o modelo maior para corrigir erros... (pode levar alguns minutos; o arquivo já pode ser usado)');
  send(PORTABLE_IPC.state, state());
  try {
    await refineSession(finished);
    if (session === finished) writeTranscript(true);
    setStatus(`Transcrição revisada e salva em ${outFile}`);
  } catch (err) {
    setStatus(`Revisão falhou (${(err as Error).message}); a versão ao vivo continua salva em ${outFile}`);
  } finally {
    refining = false;
  }
  send(PORTABLE_IPC.state, state());
  return state();
}

/** Audio kept for a refinement that never ran (app closed mid-review) is useless afterwards. */
function removeOrphanAudio(): void {
  const sessions = path.join(dataDir, 'sessions');
  if (!fs.existsSync(sessions)) return;
  for (const entry of fs.readdirSync(sessions)) {
    if (entry.endsWith('-audio')) fs.rmSync(path.join(sessions, entry), { recursive: true, force: true });
  }
}

function registerIpc(): void {
  ipcMain.on(IPC.audioChunk, (_e, payload: { speaker: 'you' | 'others'; pcm: ArrayBufferLike; capturedAt?: number; durationMs?: number }) => {
    ingestPcmChunk(payload.speaker, Buffer.from(payload.pcm), {
      capturedAt: payload.capturedAt ?? Date.now(),
      durationMs: payload.durationMs ?? 0,
    });
  });
  ipcMain.on(IPC.audioCaptureError, (_e, payload: { level: 'info' | 'error'; source: 'you' | 'others'; message: string }) => {
    const who = payload.source === 'you' ? 'Microfone' : 'Áudio do computador';
    send(PORTABLE_IPC.log, { level: payload.level, message: `${who}: ${payload.message}` });
  });

  onTranscriptLine((line: TranscriptLine, wav: Buffer) => {
    if (!recording) return;
    addTranscriptLine(line);
    if (isRefineEnabled()) saveLineAudio(line, wav);
    send(PORTABLE_IPC.line, line);
    scheduleSave();
  });
  onHeartbeat((info) => send(PORTABLE_IPC.heartbeat, info));
  onDiagnostic((message) => send(PORTABLE_IPC.log, { level: 'error', message }));

  ipcMain.handle(PORTABLE_IPC.getState, () => state());
  ipcMain.handle(PORTABLE_IPC.start, (_e, name: string) => startRecording(name ?? ''));
  ipcMain.handle(PORTABLE_IPC.stop, () => stopRecording());
  ipcMain.handle(PORTABLE_IPC.getOptions, (): PortableOptions => {
    const settings = getSettings();
    return {
      languageYou: settings.whisperLanguageYou,
      languageOthers: settings.whisperLanguageOthers,
      glossary: getContext().glossary,
    };
  });
  ipcMain.handle(PORTABLE_IPC.setOptions, (_e, options: PortableOptions) => {
    setSettings({ whisperLanguageYou: options.languageYou as WhisperLang, whisperLanguageOthers: options.languageOthers as WhisperLang });
    saveContext({ ...getContext(), glossary: options.glossary });
  });
  ipcMain.handle(PORTABLE_IPC.copyForAssistant, () => {
    if (!outFile || !fs.existsSync(outFile)) return false;
    clipboard.writeText(buildAssistantPrompt(fs.readFileSync(outFile, 'utf8')));
    return true;
  });
  ipcMain.handle(PORTABLE_IPC.openFolder, () => {
    fs.mkdirSync(transcriptsDir, { recursive: true });
    return shell.openPath(outFile && fs.existsSync(outFile) ? path.dirname(outFile) : transcriptsDir);
  });
  ipcMain.handle(PORTABLE_IPC.openFile, () => (outFile && fs.existsSync(outFile) ? shell.openPath(outFile) : ''));
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    win?.show();
    win?.focus();
  });

  app.whenReady().then(() => {
    removeOrphanAudio();
    registerIpc();
    const problem = configureWhisper();
    lastStatus = problem ?? `Pronto. Pasta das transcrições: ${transcriptsDir}`;
    createAudioCaptureWindow();

    win = new BrowserWindow({
      width: 760,
      height: 720,
      minWidth: 520,
      minHeight: 480,
      title: 'Meeting Transcriber',
      autoHideMenuBar: true,
      backgroundColor: '#14161c',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'portablePreload.js'),
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    win.loadFile(path.join(__dirname, '..', 'renderer', 'portable', 'index.html'));

    // Closing mid-meeting saves the transcript first instead of dropping the
    // last segments still being transcribed.
    win.on('close', (event) => {
      if (!recording) return;
      event.preventDefault();
      setStatus('Salvando antes de fechar...');
      void stopRecording().finally(() => win?.destroy());
    });
    win.on('closed', () => {
      win = null;
      app.quit();
    });
  });

  app.on('will-quit', () => {
    setTranscriptionEnabled(false);
    stopServer();
  });
}

