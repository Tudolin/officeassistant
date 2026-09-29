export type PanelId = 'assistant' | 'transcript' | 'translation' | 'teleprompter' | 'notes' | 'context' | 'settings';

/** Every panel except 'settings' can be popped out into its own floating window. */
export type PoppablePanelId = Exclude<PanelId, 'settings'>;

export type WhisperLang = 'auto' | 'pt' | 'en';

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
   * text context) and an audio context sized to the chunk instead of the full
   * 30s window. Roughly halves transcription time; costs a little accuracy on
   * hard audio.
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
}

export interface TeleprompterScript {
  title: string;
  content: string;
}
