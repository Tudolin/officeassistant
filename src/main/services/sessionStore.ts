import fs from 'fs';
import path from 'path';
import { getDataDir } from '../config';
import { getContext } from './meetingContext';
import { buildMeetingNote } from './obsidianMarkdown';
import type { AssistantMessage, MeetingSession, TranscriptLine } from '../../shared/types';

let active: MeetingSession | null = null;

function ensureDataDir(): string {
  const dir = path.join(getDataDir(), 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function newSession(): MeetingSession {
  const now = Date.now();
  return {
    id: String(now),
    startedAt: now,
    title: new Date(now).toLocaleString('pt-BR'),
    transcript: [],
    notes: '',
    assistantLog: [],
  };
}

export function getActiveSession(): MeetingSession {
  if (!active) {
    active = newSession();
  }
  return active;
}

export function startNewMeeting(): MeetingSession {
  if (active) persistToDisk(active);
  active = newSession();
  return active;
}

export function addTranscriptLine(line: TranscriptLine): void {
  getActiveSession().transcript.push(line);
  persistToDisk(getActiveSession());
}

export function updateTranscriptLine(id: string, patch: Partial<TranscriptLine>): void {
  const session = getActiveSession();
  const line = session.transcript.find((l) => l.id === id);
  if (line) Object.assign(line, patch);
  persistToDisk(session);
}

/** Transcript lines whose timestamp falls within the last `windowMs`, oldest first. */
export function getRecentTranscript(windowMs: number): TranscriptLine[] {
  const cutoff = Date.now() - windowMs;
  return getActiveSession().transcript.filter((line) => line.timestamp >= cutoff);
}

export function addAssistantMessage(message: AssistantMessage): void {
  getActiveSession().assistantLog.push(message);
  persistToDisk(getActiveSession());
}

export function updateNotes(notes: string): void {
  getActiveSession().notes = notes;
  persistToDisk(getActiveSession());
}

/** Merges bookkeeping fields (Obsidian note path, review, calendar event) into a session and saves it. */
export function patchSession(session: MeetingSession, patch: Partial<Pick<MeetingSession, 'obsidianNotePath' | 'review' | 'calendarEvent' | 'title'>>): void {
  Object.assign(session, patch);
  persistToDisk(session);
}

/** Whether there's anything in the session worth saving. */
export function hasContent(session: MeetingSession): boolean {
  return session.transcript.length > 0 || session.notes.trim().length > 0 || session.assistantLog.length > 0;
}

/** Where a session's per-line audio waits for the post-meeting refinement pass. */
export function sessionAudioDir(session: MeetingSession): string {
  return path.join(ensureDataDir(), `${session.id}-audio`);
}

export function lineAudioPath(session: MeetingSession, line: TranscriptLine): string {
  return path.join(sessionAudioDir(session), `${line.id}.wav`);
}

/** Keeps the audio behind a transcript line so transcriptRefiner can redo it with a bigger model. */
export function saveLineAudio(line: TranscriptLine, wav: Buffer): void {
  try {
    const session = getActiveSession();
    fs.mkdirSync(sessionAudioDir(session), { recursive: true });
    fs.writeFileSync(lineAudioPath(session, line), wav);
  } catch (err) {
    console.error('[sessionStore] failed to keep line audio:', (err as Error).message);
  }
}

export function persistSession(session: MeetingSession): void {
  persistToDisk(session);
}

function persistToDisk(session: MeetingSession): void {
  try {
    const dir = ensureDataDir();
    const filePath = path.join(dir, `${session.id}.json`);
    fs.writeFileSync(filePath, JSON.stringify(session, null, 2), 'utf8');
  } catch (err) {
    console.error('[sessionStore] failed to persist session:', (err as Error).message);
  }
}

/** Same Markdown as the Obsidian note, so a copied export carries the briefing, review and assistant log too. */
export function exportSessionMarkdown(session: MeetingSession): string {
  return buildMeetingNote(session, getContext());
}
