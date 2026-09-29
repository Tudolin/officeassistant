import fs from 'fs';
import path from 'path';
import { getDataDir } from '../config';
import type { MeetingContext } from '../../shared/types';

const empty: MeetingContext = {
  company: '',
  role: '',
  goal: '',
  participants: '',
  background: '',
  likelyQuestions: '',
  glossary: '',
  answerLanguage: 'auto',
  reference: '',
  sourceNote: '',
};

/**
 * The briefing is re-sent as --system-prompt on every live call, and a Windows
 * command line tops out at 32,767 chars - so the linked study material gets a
 * hard ceiling well under that (it also keeps Haiku's time-to-first-token low).
 */
const MAX_REFERENCE_IN_PROMPT = 14_000;

function filePath(): string {
  return path.join(getDataDir(), 'meeting-context.json');
}

export function getContext(): MeetingContext {
  try {
    return { ...empty, ...JSON.parse(fs.readFileSync(filePath(), 'utf8')) };
  } catch {
    return empty;
  }
}

export function saveContext(context: MeetingContext): void {
  fs.mkdirSync(getDataDir(), { recursive: true });
  fs.writeFileSync(filePath(), JSON.stringify(context, null, 2), 'utf8');
}

function hasContent(context: MeetingContext): boolean {
  return Object.entries(context).some(
    ([key, value]) => key !== 'answerLanguage' && key !== 'sourceNote' && String(value).trim().length > 0
  );
}

/**
 * The briefing rendered as the assistant's system prompt. It is deliberately
 * the *only* thing that varies slowly: passing it as --system-prompt (instead
 * of gluing it onto every question) keeps the prompt prefix byte-identical
 * between calls, which is what lets the API reuse its cached prefix and answer
 * faster - and it replaces Claude Code's own much larger default system prompt.
 */
export function buildSystemPrompt(): string {
  const context = getContext();
  const lines: string[] = [
    'You are a live meeting copilot. The user is in a meeting or interview right now and reads your answers off a small always-on-top overlay while someone is talking to them.',
    'Answer immediately, in the fewest words that are still complete and correct. No preamble, no restating the question, no meta-commentary, no follow-up offers.',
  ];

  const language = {
    auto: 'Answer in the same language the question was asked in.',
    pt: 'Always answer in Brazilian Portuguese.',
    en: 'Always answer in English.',
  }[context.answerLanguage];
  lines.push(language);

  if (hasContent(context)) {
    lines.push('', 'MEETING BRIEFING (provided by the user before the meeting - use it as established fact and do not ask for it again):');
    const field = (label: string, value: string) => {
      const trimmed = value.trim();
      if (trimmed) lines.push(`${label}: ${trimmed}`);
    };
    field('Company/client', context.company);
    field("User's role in this meeting", context.role);
    field('Purpose of the meeting', context.goal);
    field('Participants', context.participants);
    if (context.background.trim()) lines.push('Background:', context.background.trim());
    if (context.likelyQuestions.trim()) {
      lines.push('Questions the user expects to be asked (prepare these answers mentally):', context.likelyQuestions.trim());
    }
    if (context.glossary.trim()) {
      lines.push(
        `Names, acronyms and jargon in play (the speech-to-text often mangles these - map near-misses back to them): ${context.glossary.trim()}`
      );
    }
    if (context.reference.trim()) {
      lines.push(
        '',
        "REFERENCE MATERIAL (the user's own notes - prefer these facts, architectures and stories over generic answers):",
        context.reference.trim().slice(0, MAX_REFERENCE_IN_PROMPT)
      );
    }
  }

  return lines.join('\n');
}

/**
 * Vocabulary hint for whisper.cpp's --prompt. whisper conditions on it as if it
 * were preceding text, so seeding it with the meeting's proper nouns and
 * acronyms makes it far likelier to spell them correctly instead of guessing a
 * phonetically similar common word. Kept short on purpose: whisper only gets
 * n_text_ctx/2 tokens for this, and a long prompt costs decode time and
 * invites the model to parrot it back.
 */
export function buildWhisperPrompt(): string {
  const context = getContext();
  const parts = [context.company, context.participants, context.glossary]
    .map((part) => part.replace(/\s*\n\s*/g, ', ').trim())
    .filter(Boolean);
  if (parts.length === 0) return '';
  return parts.join(', ').slice(0, 400);
}
