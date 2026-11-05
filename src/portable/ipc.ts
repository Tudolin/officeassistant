import type { TranscriptLine } from '../shared/types';

export const PORTABLE_IPC = {
  getState: 'portable:get-state',
  start: 'portable:start',
  stop: 'portable:stop',
  getOptions: 'portable:get-options',
  setOptions: 'portable:set-options',
  copyForAssistant: 'portable:copy-for-assistant',
  openFolder: 'portable:open-folder',
  openFile: 'portable:open-file',
  // main -> window
  state: 'portable:state',
  line: 'portable:line',
  status: 'portable:status',
  heartbeat: 'portable:heartbeat',
  log: 'portable:log',
} as const;

export interface PortableState {
  recording: boolean;
  /** The post-meeting pass with the bigger model is running. */
  refining: boolean;
  startedAt: number;
  transcript: TranscriptLine[];
  /** Markdown file of the current/last meeting ('' before the first one). */
  outFile: string;
  status: string;
  liveModel: string;
  refineModel: string;
}

export interface PortableOptions {
  languageYou: string;
  languageOthers: string;
  glossary: string;
}
