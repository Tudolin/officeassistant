import type { CalendarEvent, MeetingContext, MeetingSession } from '../../shared/types';

/**
 * Pure Markdown/frontmatter helpers for the Obsidian integration - no fs, no
 * Electron, so scripts/test-obsidian.js can exercise them offline.
 *
 * Only the YAML subset people actually type in Obsidian's Properties is
 * supported: `key: value`, quoted strings, inline lists `[a, b]` and block
 * lists (`- item` lines). That covers every property the app reads.
 */

export type FrontmatterValue = string | string[];

export interface ParsedNote {
  frontmatter: Record<string, FrontmatterValue>;
  body: string;
}

function unquote(value: string): string {
  const v = value.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    return v.slice(1, -1);
  }
  return v;
}

/** Drops a trailing ` # comment` from an unquoted YAML scalar. */
function stripComment(value: string): string {
  const v = value.trim();
  if (v.startsWith('"') || v.startsWith("'")) return v;
  const idx = v.search(/\s#/);
  return idx >= 0 ? v.slice(0, idx).trim() : v;
}

function parseInlineList(value: string): string[] {
  const inner = value.trim().slice(1, -1);
  if (!inner.trim()) return [];
  // Split on commas that aren't inside [[wikilinks]] or quotes.
  const items: string[] = [];
  let current = '';
  let depth = 0;
  let quote = '';
  for (const ch of inner) {
    if (quote) {
      if (ch === quote) quote = '';
      current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === '[') {
      depth += 1;
      current += ch;
    } else if (ch === ']') {
      depth -= 1;
      current += ch;
    } else if (ch === ',' && depth === 0) {
      items.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  items.push(current);
  return items.map(unquote).filter(Boolean);
}

export function parseNote(markdown: string): ParsedNote {
  const text = markdown.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(text);
  if (!match) return { frontmatter: {}, body: text };

  const frontmatter: Record<string, FrontmatterValue> = {};
  let listKey: string | null = null;
  for (const rawLine of match[1].split('\n')) {
    if (!rawLine.trim() || rawLine.trim().startsWith('#')) continue;
    const listItem = /^\s*-\s+(.*)$/.exec(rawLine);
    if (listItem && listKey) {
      const list = frontmatter[listKey];
      const item = unquote(stripComment(listItem[1]));
      if (item) (Array.isArray(list) ? list : (frontmatter[listKey] = [])).push(item);
      continue;
    }
    const kv = /^([^:\s][^:]*?):\s*(.*)$/.exec(rawLine);
    if (!kv) continue;
    const key = kv[1].trim().toLowerCase();
    const value = stripComment(kv[2]);
    if (value === '') {
      // Either an empty property or the start of a block list.
      frontmatter[key] = [];
      listKey = key;
    } else if (value.startsWith('[') && value.endsWith(']') && !value.startsWith('[[')) {
      frontmatter[key] = parseInlineList(value);
      listKey = null;
    } else {
      frontmatter[key] = unquote(value);
      listKey = null;
    }
  }
  return { frontmatter, body: text.slice(match[0].length) };
}

/** Lower-case, accent-free - so "Glossário", "glossario" and "GLOSSARIO" all match. */
export function normalizeKey(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();
}

export function fmString(fm: Record<string, FrontmatterValue>, ...keys: string[]): string {
  for (const key of keys) {
    const value = fm[normalizeKey(key)] ?? fm[key];
    if (Array.isArray(value)) {
      if (value.length) return value.join(', ');
    } else if (value && value.trim()) {
      return value.trim();
    }
  }
  return '';
}

export function fmList(fm: Record<string, FrontmatterValue>, ...keys: string[]): string[] {
  for (const key of keys) {
    const value = fm[normalizeKey(key)] ?? fm[key];
    if (Array.isArray(value) && value.length) return value;
    if (typeof value === 'string' && value.trim()) return [value.trim()];
  }
  return [];
}

export interface NoteSection {
  heading: string;
  content: string;
}

/** Splits a note body on `#`/`##` headings; text before the first heading gets heading ''. */
export function splitSections(body: string): NoteSection[] {
  const sections: NoteSection[] = [{ heading: '', content: '' }];
  let inFence = false;
  for (const line of body.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const heading = !inFence && /^#{1,2}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) {
      sections.push({ heading: heading[1], content: '' });
    } else {
      sections[sections.length - 1].content += `${line}\n`;
    }
  }
  return sections
    .map((s) => ({ heading: s.heading, content: s.content.trim() }))
    .filter((s) => s.heading || s.content);
}

/** Targets of every [[wikilink]] / ![[embed]] in the text, without alias or #heading, de-duplicated. */
export function extractWikilinks(text: string): string[] {
  const found = new Set<string>();
  const re = /!?\[\[([^\]|#^]+)(?:[#^][^\]|]*)?(?:\|[^\]]*)?\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const target = m[1].trim();
    if (target) found.add(target);
  }
  return [...found];
}

/** Drops HTML comments and Obsidian %%comments%% - instructions to the author, not content. */
export function stripComments(text: string): string {
  return text.replace(/<!--[\s\S]*?-->/g, '').replace(/%%[\s\S]*?%%/g, '');
}

/** Which MeetingContext field a section heading feeds. */
function fieldForHeading(heading: string): keyof MeetingContext | null {
  const h = normalizeKey(heading);
  if (/pergunta|question/.test(h)) return 'likelyQuestions';
  if (/glossario|vocabulario|glossary|jargao|siglas/.test(h)) return 'glossary';
  if (/participante|participants|pessoas|entrevistador/.test(h)) return 'participants';
  if (/^objetivo|^goal|^proposito/.test(h)) return 'goal';
  return null;
}

/**
 * Maps a briefing note onto the app's MeetingContext. Properties win for the
 * short fields; known `##` sections fill the long ones and everything else in
 * the note (unknown sections, loose text) becomes background, so nothing the
 * user wrote is dropped.
 */
export function noteToContext(parsed: ParsedNote, fallbackTitle: string): Omit<MeetingContext, 'reference' | 'sourceNote'> {
  const fm = parsed.frontmatter;
  const fromSections: Partial<Record<keyof MeetingContext, string[]>> = {};
  const background: string[] = [];

  for (const section of splitSections(stripComments(parsed.body))) {
    const field = section.heading ? fieldForHeading(section.heading) : null;
    if (field) {
      (fromSections[field] ??= []).push(section.content);
    } else if (section.content) {
      background.push(section.heading ? `${section.heading}:\n${section.content}` : section.content);
    }
  }

  const join = (field: keyof MeetingContext) => (fromSections[field] ?? []).filter(Boolean).join('\n');
  const languageRaw = normalizeKey(fmString(fm, 'idioma', 'language', 'answerLanguage'));
  const answerLanguage: MeetingContext['answerLanguage'] = /^(pt|portugues)/.test(languageRaw)
    ? 'pt'
    : /^(en|ingles|english)/.test(languageRaw)
      ? 'en'
      : 'auto';

  const glossaryList = fmList(fm, 'glossario', 'glossary', 'vocabulario');
  const glossarySection = join('glossary')
    .split('\n')
    .map((line) => line.replace(/^\s*[-*]\s+/, '').trim())
    .filter(Boolean)
    .join(', ');

  return {
    company: fmString(fm, 'empresa', 'company', 'cliente', 'client') || fmString(fm, 'evento', 'event') || fallbackTitle,
    role: fmString(fm, 'papel', 'role', 'vaga', 'cargo'),
    goal: fmString(fm, 'objetivo', 'goal') || join('goal'),
    participants: fmString(fm, 'participantes', 'participants') || join('participants'),
    background: background.join('\n\n'),
    likelyQuestions: join('likelyQuestions'),
    glossary: [glossaryList.join(', '), glossarySection].filter(Boolean).join(', '),
    answerLanguage,
  };
}

/** Removes characters Windows/Obsidian refuse in file names. */
export function sanitizeFileName(name: string): string {
  return (
    name
      .replace(/[\\/:*?"<>|#^[\]]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80) || 'Reuniao'
  );
}

const pad = (n: number) => String(n).padStart(2, '0');

export function isoDate(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function hhmm(ts: number, sep = ':'): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}${sep}${pad(d.getMinutes())}`;
}

function hhmmss(ts: number): string {
  const d = new Date(ts);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** YAML-safe scalar: quoted whenever it could be misread. */
function yamlValue(value: string): string {
  const v = value.replace(/\s*\n\s*/g, ' ').trim();
  if (v === '') return '""';
  return /^[\wÀ-ſ][\wÀ-ſ .()/-]*$/.test(v) && !/^\d/.test(v) ? v : JSON.stringify(v);
}

/** Pulls "Nota geral: 7/10" (or "Nota: 7,5/10") out of a review, for the note's `nota` property. */
export function extractScore(review: string): number | null {
  const m = /nota(?:\s+geral)?\**\s*[:\-]\s*\**\s*(\d{1,2}(?:[.,]\d)?)\s*\/\s*10/i.exec(review);
  if (!m) return null;
  const score = Number(m[1].replace(',', '.'));
  return score >= 0 && score <= 10 ? score : null;
}

/** Basename without extension of a vault-relative path - what a [[wikilink]] to it looks like. */
export function linkTarget(vaultRelativePath: string): string {
  return vaultRelativePath.replace(/\.md$/i, '');
}

function meetingTitle(session: MeetingSession, context: MeetingContext): string {
  return session.calendarEvent?.title || context.company || 'Reunião';
}

export function meetingFileName(session: MeetingSession, context: MeetingContext): string {
  return `${isoDate(session.startedAt)} ${hhmm(session.startedAt, '')} - ${sanitizeFileName(meetingTitle(session, context))}.md`;
}

function inferKind(context: MeetingContext): string {
  const text = normalizeKey(`${context.role} ${context.goal}`);
  if (/entrevista|interview|candidat|vaga|recrut/.test(text)) return 'entrevista';
  return 'reuniao';
}

/**
 * The meeting as an Obsidian note: properties Dataview can query (date,
 * company, kind, score), a link back to the briefing note - so the briefing's
 * backlinks list every meeting held with that company - then notes, the
 * assistant log, Claude's review and the full transcript.
 */
export function buildMeetingNote(
  session: MeetingSession,
  context: MeetingContext,
  options: { kind?: string; calendarEvent?: CalendarEvent } = {}
): string {
  const last = session.transcript[session.transcript.length - 1];
  const endedAt = last ? last.timestamp : session.startedAt;
  const durationMin = Math.max(0, Math.round((endedAt - session.startedAt) / 60_000));
  const score = session.review ? extractScore(session.review) : null;
  const kind = options.kind || inferKind(context);
  const event = options.calendarEvent ?? session.calendarEvent;

  const fm: string[] = ['---', 'tipo: reuniao', `categoria: ${yamlValue(kind)}`, `data: ${isoDate(session.startedAt)}`];
  fm.push(`inicio: "${hhmm(session.startedAt)}"`, `duracao_min: ${durationMin}`);
  if (context.company) fm.push(`empresa: ${yamlValue(context.company)}`);
  if (context.role) fm.push(`papel: ${yamlValue(context.role)}`);
  if (context.goal) fm.push(`objetivo: ${yamlValue(context.goal)}`);
  if (context.sourceNote) fm.push(`contexto: "[[${linkTarget(context.sourceNote)}]]"`);
  if (event) fm.push(`evento: ${yamlValue(event.title)}`, `agenda: ${yamlValue(event.source)}`);
  if (score !== null) fm.push(`nota: ${score}`);
  fm.push('tags:', '  - meeting-copilot', `  - ${kind}`, '---', '');

  const out: string[] = [...fm];
  out.push(`# ${meetingTitle(session, context)} - ${new Date(session.startedAt).toLocaleDateString('pt-BR')} ${hhmm(session.startedAt)}`, '');

  const info: string[] = [];
  if (context.sourceNote) info.push(`**Contexto:** [[${linkTarget(context.sourceNote)}]]`);
  if (context.role) info.push(`**Meu papel:** ${context.role}`);
  if (context.goal) info.push(`**Objetivo:** ${context.goal}`);
  if (context.participants) info.push(`**Participantes:** ${context.participants.replace(/\s*\n\s*/g, ', ')}`);
  if (event?.joinUrl) info.push(`**Link:** ${event.joinUrl}`);
  if (info.length) {
    out.push('> [!info] Contexto');
    for (const line of info) out.push(`> ${line}`);
    out.push('');
  }

  out.push('## Anotações', '', session.notes.trim() || '_(sem anotações)_', '');

  if (session.review) {
    out.push('## Avaliação do Claude', '', session.review.trim(), '');
  }

  const qa = session.assistantLog.filter((m) => m.kind !== 'error' && m.text.trim());
  if (qa.length) {
    out.push('## Assistente durante a reunião', '');
    for (const message of qa) {
      const label = { question: 'Pergunta', screenshot: 'Print', answer: 'Resposta', auto: 'Resposta antecipada', error: 'Erro' }[message.kind];
      const callout = message.kind === 'question' || message.kind === 'screenshot' ? 'question' : 'tip';
      out.push(`> [!${callout}]- ${hhmm(message.timestamp)} · ${label}`);
      for (const line of message.text.trim().split('\n')) out.push(`> ${line}`);
      out.push('');
    }
  }

  out.push('## Transcrição', '');
  if (session.transcript.length === 0) {
    out.push('_(sem transcrição)_');
  } else {
    for (const line of session.transcript) {
      const who = line.speaker === 'you' ? 'Você' : 'Outros';
      out.push(`**[${hhmmss(line.timestamp)}] ${who}:** ${line.text}`);
      if (line.translation) out.push(`> _${line.translation}_`);
      out.push('');
    }
  }

  return `${out.join('\n').trimEnd()}\n`;
}

/** Transcript flattened for the review prompt: one "[hh:mm:ss] Speaker: text" line per utterance. */
export function transcriptForReview(session: MeetingSession): string {
  return session.transcript
    .map((line) => `[${hhmmss(line.timestamp)}] ${line.speaker === 'you' ? 'VOCÊ' : 'OUTROS'}: ${line.text}`)
    .join('\n');
}

/** Briefing note scaffold written into Contextos/ the first time the vault is set up. */
export const CONTEXT_TEMPLATE = `---
tipo: entrevista
empresa:
papel:
objetivo:
participantes: []
glossario: []
idioma: auto
tags:
  - contexto
---
<!--
Duplique esta nota (sem o "_" no começo do nome) para cada reunião/entrevista.
No Meeting Copilot: aba Contexto > Obsidian > escolha a nota > Carregar.

- As propriedades acima viram o briefing do assistente.
- idioma: auto | pt | en (idioma das respostas).
- Toda [[nota]] linkada aqui (arquitetura, histórias STAR, descrição da vaga...)
  é lida e enviada ao Claude como material de referência.
-->

## Contexto
Produto, stack, histórico, números importantes.
Material: [[Minha arquitetura]] · [[Histórias STAR]]

## Perguntas prováveis
- Me fale de um projeto desafiador.
- Como você desenharia ...?

## Glossário
-
`;

export function dashboardNote(folder: string): string {
  return `---
tags:
  - meeting-copilot
---
# Meeting Copilot

Painel gerado pelo app. As tabelas abaixo usam o plugin **Dataview**
(Configurações > Plugins da comunidade > Dataview).

## Contextos
\`\`\`dataview
TABLE tipo, empresa, papel, file.mtime AS "Atualizado"
FROM "${folder}/Contextos"
WHERE !startswith(file.name, "_")
SORT file.mtime DESC
\`\`\`

## Reuniões recentes
\`\`\`dataview
TABLE data, categoria, empresa, nota, duracao_min AS "min", contexto
FROM "${folder}/Reuniões"
SORT data DESC, inicio DESC
LIMIT 30
\`\`\`

## Evolução nas entrevistas
\`\`\`dataview
TABLE data, empresa, nota
FROM "${folder}/Reuniões"
WHERE categoria = "entrevista" AND nota
SORT data ASC
\`\`\`
`;
}
