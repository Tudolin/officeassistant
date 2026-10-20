export type PanelId = 'assistant' | 'transcript' | 'translation' | 'teleprompter' | 'notes' | 'context' | 'settings';

/** Every panel except 'settings' can be popped out into its own floating window. */
export type PoppablePanelId = Exclude<PanelId, 'settings'>;

export type WhisperLang = 'auto' | 'pt' | 'en';

/** ggml model files the setup wizard can download (ggml-<name>.bin on Hugging Face). */
export type WhisperModelName = 'tiny' | 'base' | 'small' | 'medium' | 'large-v3-turbo-q5_0';

export type OverlayPositionPreset = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right' | 'custom';

export interface WindowBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PanelVisibility {
  assistant: boolean;
  transcript: boolean;
  translation: boolean;
  teleprompter: boolean;
  notes: boolean;
  context: boolean;
}

/** Per-panel state for a panel that's been popped out of the main overlay into its own window. */
export interface PanelWindowState {
  popped: boolean;
  bounds: WindowBounds | null;
  positionPreset: OverlayPositionPreset;
}

export interface AppSettings {
  claudeCliPath: string;
  claudeModel: string;
  whisperBinaryPath: string;
  whisperModelPath: string;
  /**
   * Optional bigger model (e.g. ggml-large-v3-turbo) that re-transcribes the
   * meeting once it is saved, for the Obsidian note and the review. Empty =
   * off. Live transcription keeps using whisperModelPath.
   */
  whisperRefineModelPath: string;
  /** Transcription language for your own microphone audio. */
  whisperLanguageYou: WhisperLang;
  /** Transcription language for the other participants (system audio loopback). */
  whisperLanguageOthers: WhisperLang;
  translationEnabled: boolean;
  translationTargetPair: 'pt-en';
  keepAudioChunks: boolean;
  /**
   * Keeps one warm whisper-server process with the model already loaded in RAM
   * and posts each chunk to it over localhost HTTP, instead of spawning
   * whisper-cli per chunk (which reloads the model every time). Measured
   * ~1.5s -> ~0.55s per 6s chunk. Falls back to the CLI automatically when no
   * whisper-server binary sits next to the configured whisper-cli.
   */
  whisperServerEnabled: boolean;
  /**
   * Greedy decoding (best-of 1, beam 1, no temperature fallback, no carried
   * text context). Faster per chunk; costs a little accuracy on hard audio.
   */
  fastWhisper: boolean;
  /**
   * Cuts Claude CLI startup work that is useless for these one-shot calls:
   * no CLAUDE.md/skills/plugins/hooks/MCP discovery, no session persistence,
   * and a small purpose-built system prompt instead of the full Claude Code
   * one. Auth (your logged-in subscription) is unaffected.
   */
  fastClaudeMode: boolean;
  /**
   * Answers questions the other participants ask *before* you press the
   * hotkey: as soon as a transcript line from "Outros" looks like a question,
   * the answer is already being generated, so the hotkey usually just reveals
   * a finished answer.
   */
  autoAnswerEnabled: boolean;
  /**
   * Absolute path of the user's Obsidian vault. When set, briefings can be
   * loaded from notes in `<vault>/<obsidianFolder>/Contextos` and finished
   * meetings are written as notes into `<vault>/<obsidianFolder>/Reuniões`.
   */
  obsidianVaultPath: string;
  /** Folder inside the vault that holds everything this app reads/writes. */
  obsidianFolder: string;
  /** Saves the meeting to the vault automatically when "Nova reunião" starts the next one. */
  obsidianAutoExport: boolean;
  /**
   * Model for the post-meeting review. Unlike the live calls this one is not
   * latency-bound, so a stronger model than the live `claudeModel` pays off.
   */
  reviewModel: string;
  /**
   * Secret iCal (.ics) addresses of the user's calendars - Outlook and Google
   * Calendar both publish one - one per line. Read-only, no OAuth needed.
   */
  calendarIcsUrls: string;
  dataDir: string;
  setupCompleted: boolean;
  overlayBounds: WindowBounds | null;
  overlayPositionPreset: OverlayPositionPreset;
  glassOpacity: number;
  panels: PanelVisibility;
  poppedPanels: Partial<Record<PoppablePanelId, PanelWindowState>>;
  hotkeys: {
    toggleOverlay: string;
    toggleClickThrough: string;
    askClaude: string;
    screenshotAsk: string;
    toggleTranscription: string;
    toggleTeleprompter: string;
    toggleTranslation: string;
    toggleAutoAnswer: string;
  };
}

/**
 * Everything the user can tell the assistant up-front about the meeting. It is
 * injected as a stable prefix into every assistant prompt (so it stays
 * prompt-cache friendly across calls) and its vocabulary is also handed to
 * whisper.cpp as an initial prompt, which measurably improves recognition of
 * company names, product names and acronyms.
 */
export interface MeetingContext {
  /** Company/client the meeting is with. */
  company: string;
  /** What the user is there as - role, vacancy, "vendor", etc. */
  role: string;
  /** What this meeting is for. */
  goal: string;
  participants: string;
  /** Free-form background: product, stack, history, numbers worth having ready. */
  background: string;
  /** Questions the user expects to be asked, one per line. */
  likelyQuestions: string;
  /** Proper nouns, acronyms and jargon - also fed to whisper as --prompt. */
  glossary: string;
  /** Language the assistant should answer in. */
  answerLanguage: 'auto' | 'pt' | 'en';
  /**
   * Study material pulled from the Obsidian notes the briefing links to
   * ([[wikilinks]]) - architecture docs, STAR stories, the job description.
   * Filled only by loading a note from the vault, never typed in the panel.
   */
  reference: string;
  /** Vault-relative path of the Obsidian note this briefing was loaded from ('' when typed by hand). */
  sourceNote: string;
}

/** A briefing note found in the vault's Contextos folder. */
export interface ObsidianContextNote {
  /** Vault-relative path, forward slashes. */
  path: string;
  title: string;
  /** Frontmatter `tipo` (entrevista, trabalho, cliente...), '' when absent. */
  kind: string;
  company: string;
  modifiedAt: number;
}

export interface ObsidianResult {
  ok: boolean;
  /** Vault-relative path of the note written/read. */
  path?: string;
  message?: string;
}

/** A calendar event from one of the configured iCal feeds. */
export interface CalendarEvent {
  uid: string;
  title: string;
  start: number;
  end: number;
  location: string;
  description: string;
  /** Online meeting link found in the event (Teams/Meet/Zoom), '' if none. */
  joinUrl: string;
  attendees: string[];
  /** Which feed it came from ("Outlook", "Google", or the host name). */
  source: string;
}

export type SpeakerTag = 'you' | 'others';

export interface AudioHeartbeat {
  speaker: SpeakerTag;
  timestamp: number;
  hadSpeech: boolean;
  /** Ms from the end of the captured audio to this chunk being transcribed. */
  latencyMs?: number;
}

export interface DiagnosticEvent {
  level: 'error' | 'info';
  message: string;
  timestamp: number;
}

export interface TranscriptLine {
  id: string;
  timestamp: number;
  speaker: SpeakerTag;
  language: 'pt' | 'en' | 'unknown';
  text: string;
  translation?: string;
  /** Ms from the end of the captured audio to the transcript being ready. */
  latencyMs?: number;
}

export interface AssistantMessage {
  id: string;
  timestamp: number;
  kind: 'question' | 'screenshot' | 'answer' | 'error' | 'auto';
  text: string;
  imagePath?: string;
  /** Wall-clock ms from the triggering action to the answer being complete. */
  latencyMs?: number;
}

/**
 * Incremental assistant output. The Claude CLI streams tokens as it generates
 * them, so the panel can show the answer forming (~2s to first token) instead
 * of waiting for the whole response (~4-8s).
 */
export interface AssistantStreamEvent {
  /** Matches the AssistantMessage.id this text belongs to. */
  id: string;
  kind: AssistantMessage['kind'];
  /** Text generated since the previous event. */
  delta: string;
  /** Set on the final event; `delta` is empty and `text` holds the full answer. */
  done?: boolean;
  text?: string;
  latencyMs?: number;
}

export interface MeetingSession {
  id: string;
  startedAt: number;
  title: string;
  transcript: TranscriptLine[];
  notes: string;
  assistantLog: AssistantMessage[];
  /** Vault-relative path of this meeting's Obsidian note, once exported - re-exports overwrite it. */
  obsidianNotePath?: string;
  /** Claude's post-meeting review of the user's answers (markdown). */
  review?: string;
  /** Calendar event this meeting was started from, if any. */
  calendarEvent?: CalendarEvent;
}

export interface TeleprompterScript {
  title: string;
  content: string;
}
