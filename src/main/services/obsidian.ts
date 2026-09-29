import fs from 'fs';
import path from 'path';
import { shell } from 'electron';
import { getSettings } from '../config';
import { getContext } from './meetingContext';
import {
  buildMeetingNote,
  CONTEXT_TEMPLATE,
  dashboardNote,
  extractWikilinks,
  fmList,
  fmString,
  hhmm,
  isoDate,
  meetingFileName,
  normalizeKey,
  noteToContext,
  parseNote,
  sanitizeFileName,
  stripComments,
} from './obsidianMarkdown';
import type { CalendarEvent, MeetingContext, MeetingSession, ObsidianContextNote } from '../../shared/types';

/**
 * Obsidian integration. The vault is plain Markdown on disk, so there is no
 * plugin or API involved: the app reads briefing notes from
 * `<vault>/<folder>/Contextos` and writes finished meetings to
 * `<vault>/<folder>/Reuniões`. Obsidian picks the files up on its own.
 */

const CONTEXTS_DIR = 'Contextos';
const MEETINGS_DIR = 'Reuniões';
const TEMPLATE_NAME = '_Modelo de contexto.md';
const DASHBOARD_NAME = 'Painel.md';

/** Per linked note, and for all of them together - see MAX_REFERENCE_IN_PROMPT for what reaches the live prompt. */
const MAX_CHARS_PER_LINKED_NOTE = 8_000;
const MAX_REFERENCE_CHARS = 30_000;
const MAX_INDEXED_FILES = 20_000;

interface VaultPaths {
  vault: string;
  folder: string;
  contexts: string;
  meetings: string;
}

function toVaultRelative(vault: string, abs: string): string {
  return path.relative(vault, abs).split(path.sep).join('/');
}

export function getVaultPaths(): VaultPaths {
  const settings = getSettings();
  const vault = settings.obsidianVaultPath.trim();
  if (!vault) throw new Error('Configure a pasta do vault do Obsidian em ⚙ > Obsidian.');
  if (!fs.existsSync(vault) || !fs.statSync(vault).isDirectory()) {
    throw new Error(`Vault do Obsidian não encontrado: ${vault}`);
  }
  const folder = (settings.obsidianFolder || 'Meeting Copilot').replace(/^[\\/]+|[\\/]+$/g, '');
  const root = path.join(vault, folder);
  return { vault, folder, contexts: path.join(root, CONTEXTS_DIR), meetings: path.join(root, MEETINGS_DIR) };
}

export function isVaultConfigured(): boolean {
  try {
    getVaultPaths();
    return true;
  } catch {
    return false;
  }
}

/** Resolves a vault-relative path coming from the renderer, refusing anything that escapes the vault. */
function resolveInVault(vault: string, relative: string): string {
  const abs = path.resolve(vault, relative);
  const rel = path.relative(vault, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('Caminho fora do vault.');
  return abs;
}

function writeIfMissing(file: string, content: string): void {
  if (!fs.existsSync(file)) fs.writeFileSync(file, content, 'utf8');
}

/** Creates the app's folders, the briefing template and the Dataview dashboard (never overwriting the user's edits). */
export function ensureVaultScaffold(): VaultPaths {
  const paths = getVaultPaths();
  fs.mkdirSync(paths.contexts, { recursive: true });
  fs.mkdirSync(paths.meetings, { recursive: true });
  writeIfMissing(path.join(paths.contexts, TEMPLATE_NAME), CONTEXT_TEMPLATE);
  writeIfMissing(path.join(paths.vault, paths.folder, DASHBOARD_NAME), dashboardNote(paths.folder.split(path.sep).join('/')));
  return paths;
}

function walkMarkdown(dir: string, out: string[]): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (out.length >= MAX_INDEXED_FILES) return;
    // .obsidian (config), .trash, .git - never notes.
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(full, out);
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push(full);
  }
}

export function listContextNotes(): ObsidianContextNote[] {
  const paths = ensureVaultScaffold();
  const files: string[] = [];
  walkMarkdown(paths.contexts, files);
  return files
    .filter((file) => !path.basename(file).startsWith('_'))
    .map((file) => {
      const parsed = parseNote(fs.readFileSync(file, 'utf8'));
      return {
        path: toVaultRelative(paths.vault, file),
        title: path.basename(file, '.md'),
        kind: fmString(parsed.frontmatter, 'tipo', 'type'),
        company: fmString(parsed.frontmatter, 'empresa', 'company', 'cliente'),
        modifiedAt: fs.statSync(file).mtimeMs,
      };
    })
    .sort((a, b) => b.modifiedAt - a.modifiedAt);
}

/**
 * Obsidian resolves [[Name]] to the note with that file name anywhere in the
 * vault (or [[folder/Name]] to a path suffix); mirror that.
 */
function buildLinkResolver(vault: string): (target: string) => string | null {
  const files: string[] = [];
  walkMarkdown(vault, files);
  const byName = new Map<string, string>();
  const byPath = new Map<string, string>();
  for (const file of files) {
    const rel = toVaultRelative(vault, file).replace(/\.md$/i, '');
    byPath.set(normalizeKey(rel), file);
    const name = normalizeKey(path.basename(rel));
    if (!byName.has(name)) byName.set(name, file);
  }
  return (target) => {
    const key = normalizeKey(target.replace(/\.md$/i, '').replace(/\\/g, '/'));
    if (key.includes('/')) {
      if (byPath.has(key)) return byPath.get(key)!;
      for (const [rel, file] of byPath) if (rel.endsWith(`/${key}`)) return file;
      return null;
    }
    return byName.get(key) ?? null;
  };
}

/** Gathers the text of every note the briefing links to (one level deep), within the size budget. */
function collectReference(vault: string, sourceFile: string, links: string[]): { text: string; count: number } {
  if (links.length === 0) return { text: '', count: 0 };
  const resolve = buildLinkResolver(vault);
  const parts: string[] = [];
  const seen = new Set<string>([path.resolve(sourceFile)]);
  let total = 0;

  for (const link of links) {
    const file = resolve(link);
    if (!file || seen.has(path.resolve(file))) continue;
    seen.add(path.resolve(file));
    let content: string;
    try {
      content = stripComments(parseNote(fs.readFileSync(file, 'utf8')).body).trim();
    } catch {
      continue;
    }
    if (!content) continue;
    if (content.length > MAX_CHARS_PER_LINKED_NOTE) {
      content = `${content.slice(0, MAX_CHARS_PER_LINKED_NOTE)}\n[...truncado]`;
    }
    const block = `### ${path.basename(file, '.md')}\n${content}`;
    if (total + block.length > MAX_REFERENCE_CHARS) break;
    parts.push(block);
    total += block.length;
  }
  return { text: parts.join('\n\n'), count: parts.length };
}

export interface LoadedContext {
  context: MeetingContext;
  linkedNotes: number;
}

/** Reads a briefing note (and the notes it links to) into a MeetingContext. Does not save it. */
export function loadContextNote(relativePath: string): LoadedContext {
  const { vault } = getVaultPaths();
  const file = resolveInVault(vault, relativePath);
  const parsed = parseNote(fs.readFileSync(file, 'utf8'));
  const base = noteToContext(parsed, path.basename(file, '.md'));

  const links = [
    ...fmList(parsed.frontmatter, 'material', 'referencias', 'references', 'links'),
    stripComments(parsed.body),
  ].flatMap((text) => extractWikilinks(text));
  const reference = collectReference(vault, file, [...new Set(links)]);

  return {
    context: { ...base, reference: reference.text, sourceNote: toVaultRelative(vault, file) },
    linkedNotes: reference.count,
  };
}

/**
 * Writes (or rewrites) the meeting's note. The first export picks a fresh file
 * name; later exports of the same session overwrite that same file, so saving
 * again after the review never leaves duplicates behind.
 */
export function exportMeetingToVault(session: MeetingSession, context: MeetingContext = getContext()): string {
  const paths = ensureVaultScaffold();
  let file: string;
  if (session.obsidianNotePath) {
    file = resolveInVault(paths.vault, session.obsidianNotePath);
    fs.mkdirSync(path.dirname(file), { recursive: true });
  } else {
    const name = meetingFileName(session, context);
    file = path.join(paths.meetings, name);
    for (let i = 2; fs.existsSync(file); i += 1) {
      file = path.join(paths.meetings, name.replace(/\.md$/, ` (${i}).md`));
    }
  }
  fs.writeFileSync(file, buildMeetingNote(session, context), 'utf8');
  return toVaultRelative(paths.vault, file);
}

/** Invite text minus the Teams/Zoom boilerplate (dial-in numbers, separator lines, legal footer). */
export function cleanInviteText(description: string): string {
  const cut = description.search(/_{10,}|─{10,}|-{20,}|Microsoft Teams (?:meeting|reunião)|Join Zoom Meeting|Participar da reunião/i);
  return (cut >= 0 ? description.slice(0, cut) : description).trim().slice(0, 2000);
}

/**
 * The briefing note already prepared for a calendar event: one whose `evento`
 * property matches the event title, or whose file name contains it, or whose
 * company appears in the title.
 */
export function findContextNoteForEvent(event: CalendarEvent): string | null {
  const title = normalizeKey(event.title);
  const notes = listContextNotes();
  const { vault } = getVaultPaths();
  for (const note of notes) {
    const fm = parseNote(fs.readFileSync(resolveInVault(vault, note.path), 'utf8')).frontmatter;
    if (normalizeKey(fmString(fm, 'evento', 'event')) === title) return note.path;
  }
  const byName = notes.find((note) => title && normalizeKey(note.title).includes(title));
  if (byName) return byName.path;
  const byCompany = notes.find((note) => note.company && title.includes(normalizeKey(note.company)));
  return byCompany?.path ?? null;
}

/** Creates (or returns the existing) briefing note for a calendar event, pre-filled from the invite. */
export function createContextNoteFromEvent(event: CalendarEvent): string {
  const existing = findContextNoteForEvent(event);
  if (existing) return existing;

  const paths = ensureVaultScaffold();
  const name = `${isoDate(event.start)} - ${sanitizeFileName(event.title)}.md`;
  const file = path.join(paths.contexts, name);
  const kind = /entrevista|interview|recrut|vaga|hiring|screening|tech(nical)? (call|round)/i.test(event.title) ? 'entrevista' : 'reuniao';
  const q = (v: string) => JSON.stringify(v);
  const invite = cleanInviteText(event.description);

  const content = [
    '---',
    `tipo: ${kind}`,
    'empresa:',
    'papel:',
    `objetivo: ${q(event.title)}`,
    `evento: ${q(event.title)}`,
    `data: ${isoDate(event.start)}`,
    `inicio: "${hhmm(event.start)}"`,
    `agenda: ${event.source}`,
    ...(event.joinUrl ? [`link: ${q(event.joinUrl)}`] : []),
    'participantes:',
    ...event.attendees.slice(0, 20).map((a) => `  - ${q(a)}`),
    'glossario: []',
    'idioma: auto',
    'tags:',
    '  - contexto',
    '---',
    '',
    '## Contexto',
    invite || 'Produto, stack, histórico, números importantes.',
    '',
    'Material: ',
    '',
    '## Perguntas prováveis',
    '- ',
    '',
    '## Glossário',
    '- ',
    '',
  ].join('\n');

  fs.writeFileSync(file, content, 'utf8');
  return toVaultRelative(paths.vault, file);
}

/** Opens a vault note in the Obsidian app via its URI scheme. */
export async function openInObsidian(relativePath?: string): Promise<void> {
  const paths = getVaultPaths();
  const target = relativePath
    ? resolveInVault(paths.vault, relativePath)
    : path.join(paths.vault, paths.folder, DASHBOARD_NAME);
  await shell.openExternal(`obsidian://open?path=${encodeURIComponent(target)}`);
}
