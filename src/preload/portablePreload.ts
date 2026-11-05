import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';
import { PORTABLE_IPC, type PortableOptions, type PortableState } from '../portable/ipc';
import type { TranscriptLine } from '../shared/types';

function on<T>(channel: string, cb: (payload: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, payload: T) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.removeListener(channel, handler);
}

const api = {
  getState: () => ipcRenderer.invoke(PORTABLE_IPC.getState) as Promise<PortableState>,
  start: (title: string) => ipcRenderer.invoke(PORTABLE_IPC.start, title) as Promise<PortableState>,
  stop: () => ipcRenderer.invoke(PORTABLE_IPC.stop) as Promise<PortableState>,
  getOptions: () => ipcRenderer.invoke(PORTABLE_IPC.getOptions) as Promise<PortableOptions>,
  setOptions: (options: PortableOptions) => ipcRenderer.invoke(PORTABLE_IPC.setOptions, options) as Promise<void>,
  copyForAssistant: () => ipcRenderer.invoke(PORTABLE_IPC.copyForAssistant) as Promise<boolean>,
  openFolder: () => ipcRenderer.invoke(PORTABLE_IPC.openFolder) as Promise<string>,
  openFile: () => ipcRenderer.invoke(PORTABLE_IPC.openFile) as Promise<string>,
  onState: (cb: (state: PortableState) => void) => on<PortableState>(PORTABLE_IPC.state, cb),
  onLine: (cb: (line: TranscriptLine) => void) => on<TranscriptLine>(PORTABLE_IPC.line, cb),
  onStatus: (cb: (message: string) => void) => on<string>(PORTABLE_IPC.status, cb),
  onHeartbeat: (cb: (info: { speaker: 'you' | 'others'; hadSpeech: boolean; latencyMs?: number }) => void) =>
    on<{ speaker: 'you' | 'others'; hadSpeech: boolean; latencyMs?: number }>(PORTABLE_IPC.heartbeat, cb),
  onLog: (cb: (entry: { level: 'info' | 'error'; message: string }) => void) =>
    on<{ level: 'info' | 'error'; message: string }>(PORTABLE_IPC.log, cb),
};

export type PortableApi = typeof api;

contextBridge.exposeInMainWorld('transcriber', api);
