import { ipcMain, IpcMainInvokeEvent } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { getSettings, setSettings } from './config';
import { prewarmClaude } from './services/claudeCli';
import { answerSpokenQuestion, askScreenshot, askTyped, logPrompt, onAssistantStream } from './services/assistant';
import {
  cancelPending,
  considerTranscriptLine,
  isAutoAnswerEnabled,
  resetAutoAnswer,
  setAutoAnswerEnabled,
  takeSpeculativeAnswer,
} from './services/autoAnswer';
import { captureScreenToFile } from './services/screenshot';
import { getScript, saveScript } from './services/teleprompter';
import { getContext, saveContext } from './services/meetingContext';
import {
  addAssistantMessage,
  addTranscriptLine,
  exportSessionMarkdown,
  getActiveSession,
  getRecentTranscript,
  startNewMeeting,
  updateNotes,
  updateTranscriptLine,
} from './services/sessionStore';
import {
  ingestPcmChunk,
  isTranscriptionEnabled,
  onDiagnostic,
  onHeartbeat,
  onTranscriptLine,
  reloadWhisperEngine,
  setTranscriptionEnabled,
  waitForNextChunk,
  waitForQueues,
} from './services/audioPipeline';
import { onTranslation, queueTranslation, resetTranslationQueue } from './services/translation';
import { getOverlayWindow, setOverlayPositionPreset, toggleClickThrough, toggleOverlayVisibility } from './windows/overlayWindow';
import { closePanelWindow, createPanelWindow, getAllPanelWindows } from './windows/panelWindow';
import { getAudioCaptureWindow } from './windows/audioCaptureWindow';
import { createOrShowSetupWindow, getSetupWindow } from './windows/setupWindow';
import { checkAllRequirements } from './services/requirements';
import { downloadWhisperBinary, downloadWhisperModel, installClaudeCliViaNpm, openClaudeLoginTerminal } from './services/setupActions';
import type { AppSettings, AssistantMessage, MeetingContext, PoppablePanelId, TranscriptLine } from '../shared/types';

/** Every panel-content event (transcript lines, translations, etc.) needs to reach whichever window currently hosts that panel - the main overlay, or a popped-out window. */
function broadcastToPanelWindows(channel: string, payload: unknown): void {
  getOverlayWindow()?.webContents.send(channel, payload);
  for (const win of getAllPanelWindows()) win.webContents.send(channel, payload);
}

function sendToSetup(channel: string, payload: unknown): void {
  getSetupWindow()?.webContents.send(channel, payload);
}

export function registerIpcHandlers(): void {
  ipcMain.on(IPC.overlayToggle, () => toggleOverlayVisibility());
  ipcMain.handle(IPC.clickThroughToggle, () => toggleClickThrough());
  ipcMain.on(IPC.panelShow, (_e, panelId: string) => getOverlayWindow()?.webContents.send(IPC.panelShow, panelId));
  ipcMain.on(IPC.overlaySetPositionPreset, (_e, preset) => setOverlayPositionPreset(preset));

  ipcMain.on(IPC.panelPopOut, (_e, panelId: PoppablePanelId) => {
    createPanelWindow(panelId);
    broadcastToPanelWindows(IPC.panelPopStateChanged, { panelId, popped: true });
  });
  ipcMain.on(IPC.panelDock, (_e, panelId: PoppablePanelId) => {
    closePanelWindow(panelId);
    broadcastToPanelWindows(IPC.panelPopStateChanged, { panelId, popped: false });
  });

  ipcMain.handle(IPC.askClaude, async (_e: IpcMainInvokeEvent, question: string) => {
    const startedAt = Date.now();
    logPrompt('question', question);
    return askTyped(question, startedAt);
  });

  ipcMain.handle(IPC.screenshotAsk, async (_e: IpcMainInvokeEvent, question: string) => {
    const startedAt = Date.now();
    try {
      const imagePath = await captureScreenToFile();
      logPrompt('screenshot', question, imagePath);
      return await askScreenshot(imagePath, question, startedAt);
    } catch (err) {
      const msg: AssistantMessage = {
        id: `${Date.now()}-e`,
        timestamp: Date.now(),
        kind: 'error',
        text: (err as Error).message,
      };
      addAssistantMessage(msg);
      return msg;
    }
  });

  ipcMain.handle(IPC.answerRecentQuestion, async () => {
    const startedAt = Date.now();

    // Fast path: auto-answer mode usually started answering this question the
    // moment it was transcribed, so the hotkey either reveals a finished answer
    // (instant) or joins the stream already in progress.
    const speculative = await takeSpeculativeAnswer();
    if (speculative) return speculative;

    // Nothing speculative to reuse - a fresh call is about to run, so drop any
    // half-started one instead of letting it compete for CPU and API time.
    cancelPending();

    try {
      // Force out the segment still being collected instead of waiting for the
      // speaker's next pause - otherwise the words spoken right before the
      // shortcut was pressed might still be unprocessed when the
      // recent-transcript window is read below.
      getAudioCaptureWindow()?.webContents.send(IPC.audioFlushNow);
      await waitForNextChunk(250);
      await waitForQueues();

      // 45s, not 30s: even with the faster pipeline the user needs a moment to
      // react and press the shortcut, and a question can be followed by more
      // speech - a tight window let real questions age out.
      const recent = getRecentTranscript(45_000);
      if (recent.length === 0) {
        const msg: AssistantMessage = {
          id: `${Date.now()}-e`,
          timestamp: Date.now(),
          kind: 'error',
          text: 'Nenhuma fala capturada nos ultimos 45s.',
        };
        addAssistantMessage(msg);
        return msg;
      }

      const transcriptText = recent
        .map((line) => `[${line.speaker === 'you' ? 'Voce' : 'Outros'}] ${line.text}`)
        .join('\n');
      return await answerSpokenQuestion(transcriptText, { startedAt });
    } catch (err) {
      const msg: AssistantMessage = {
        id: `${Date.now()}-e`,
        timestamp: Date.now(),
        kind: 'error',
        text: (err as Error).message,
      };
      addAssistantMessage(msg);
      return msg;
    }
  });

  ipcMain.handle(IPC.autoAnswerEnable, (_e, enabled: boolean) => setAutoAnswerEnabled(enabled));
  ipcMain.handle(IPC.autoAnswerGetState, () => isAutoAnswerEnabled());

  // Assistant answers stream in token by token; the panels render them as they
  // arrive instead of waiting for the finished message.
  onAssistantStream((event) => broadcastToPanelWindows(IPC.assistantDelta, event));

  // --- Transcription / audio ---
  ipcMain.handle(IPC.transcriptionEnable, (_e, enabled: boolean) => {
    setTranscriptionEnabled(enabled);
    // Turning transcription on is the clearest signal a meeting is starting:
    // warm up both engines now so the first question doesn't pay for it.
    if (enabled) prewarmClaude();
    getAudioCaptureWindow()?.webContents.send(enabled ? IPC.audioCaptureStart : IPC.audioCaptureStop);
    return enabled;
  });
  ipcMain.handle(IPC.transcriptionGetState, () => isTranscriptionEnabled());

  ipcMain.on(
    IPC.audioChunk,
    (_e, payload: { speaker: 'you' | 'others'; pcm: ArrayBufferLike; capturedAt?: number; durationMs?: number }) => {
      ingestPcmChunk(payload.speaker, Buffer.from(payload.pcm), {
        capturedAt: payload.capturedAt ?? Date.now(),
        durationMs: payload.durationMs ?? 0,
      });
    }
  );

  ipcMain.on(IPC.audioCaptureError, (_e, payload: { level: 'info' | 'error'; source: 'you' | 'others'; message: string }) => {
    const who = payload.source === 'you' ? 'Você (microfone)' : 'Outros (áudio do sistema)';
    broadcastToPanelWindows(IPC.diagnosticEvent, {
      level: payload.level,
      message: `${who}: ${payload.message}`,
      timestamp: Date.now(),
    });
  });

  onTranscriptLine((line: TranscriptLine) => {
    addTranscriptLine(line);
    broadcastToPanelWindows(IPC.transcriptEvent, line);
    // Start answering before the user asks - see services/autoAnswer.
    considerTranscriptLine(line);
    queueTranslation(line);
  });

  onHeartbeat((info) => broadcastToPanelWindows(IPC.audioHeartbeat, info));
  onDiagnostic((message) => broadcastToPanelWindows(IPC.diagnosticEvent, { level: 'error', message, timestamp: Date.now() }));

  onTranslation((line: TranscriptLine) => {
    updateTranscriptLine(line.id, { translation: line.translation });
    broadcastToPanelWindows(IPC.translationEvent, line);
  });

  ipcMain.handle(IPC.translationEnable, (_e, enabled: boolean) => {
    setSettings({ translationEnabled: enabled });
    return enabled;
  });

  // --- Meeting context / briefing ---
  ipcMain.handle(IPC.contextGet, () => getContext());
  ipcMain.handle(IPC.contextSet, (_e, context: MeetingContext) => {
    saveContext(context);
    broadcastToPanelWindows(IPC.contextEvent, context);
  });

  // --- Teleprompter ---
  ipcMain.handle(IPC.teleprompterGet, () => getScript());
  ipcMain.handle(IPC.teleprompterSet, (_e, script) => {
    saveScript(script);
    broadcastToPanelWindows(IPC.teleprompterEvent, script);
  });

  // --- Session / notes ---
  ipcMain.handle(IPC.sessionGetActive, () => getActiveSession());
  ipcMain.handle(IPC.sessionUpdateNotes, (_e, notes: string) => {
    updateNotes(notes);
    broadcastToPanelWindows(IPC.notesEvent, notes);
  });
  ipcMain.handle(IPC.sessionNewMeeting, () => {
    resetAutoAnswer();
    resetTranslationQueue();
    const session = startNewMeeting();
    broadcastToPanelWindows(IPC.sessionResetEvent, session);
    return session;
  });
  ipcMain.handle(IPC.sessionExport, () => exportSessionMarkdown(getActiveSession()));

  // --- Settings ---
  ipcMain.handle(IPC.settingsGet, () => getSettings());
  ipcMain.handle(IPC.settingsSet, (_e, partial: Partial<AppSettings>) => {
    const updated = setSettings(partial);
    // A changed whisper binary/model - or a toggled warm-server/fast-decode
    // setting - has to reach the already-running server process.
    const whisperKeys: Array<keyof AppSettings> = [
      'whisperBinaryPath',
      'whisperModelPath',
      'whisperServerEnabled',
      'fastWhisper',
    ];
    if (whisperKeys.some((key) => key in partial)) reloadWhisperEngine();
    return updated;
  });

  // --- Setup wizard ---
  ipcMain.on(IPC.setupOpenWindow, () => createOrShowSetupWindow());

  ipcMain.handle(IPC.setupCheckAll, () => checkAllRequirements());

  ipcMain.handle(IPC.setupInstallClaudeCli, async () => {
    try {
      await installClaudeCliViaNpm((line) => sendToSetup(IPC.setupLog, line));
      return { ok: true };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle(IPC.setupOpenClaudeLogin, () => {
    openClaudeLoginTerminal();
  });

  ipcMain.handle(IPC.setupDownloadWhisperBinary, async () => {
    try {
      const path = await downloadWhisperBinary((item, received, total) => sendToSetup(IPC.setupProgress, { item, received, total }));
      return { ok: true, path };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle(IPC.setupDownloadWhisperModel, async (_e, modelName: 'tiny' | 'base' | 'small' | 'medium') => {
    try {
      const path = await downloadWhisperModel(modelName, (item, received, total) =>
        sendToSetup(IPC.setupProgress, { item, received, total })
      );
      return { ok: true, path };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  });

  ipcMain.handle(IPC.setupFinish, () => {
    setSettings({ setupCompleted: true });
    getSetupWindow()?.close();
    getOverlayWindow()?.show();
  });
}
