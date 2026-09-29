/**
 * Offline checks for the Obsidian note parser/writer
 * (src/main/services/obsidianMarkdown.ts) and the iCal reader
 * (src/main/services/icsParser.ts). Both are pure, so they run without
 * Electron. Run: node scripts/test-obsidian.js
 */
const esbuild = require('esbuild');
const os = require('os');
const path = require('path');
const assert = require('assert');

function load(entry) {
  const out = path.join(os.tmpdir(), `${path.basename(entry, '.ts')}-test-${process.pid}.js`);
  esbuild.buildSync({ entryPoints: [entry], bundle: true, platform: 'node', format: 'cjs', outfile: out });
  return require(out);
}

const md = load('src/main/services/obsidianMarkdown.ts');
const ics = load('src/main/services/icsParser.ts');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok - ${name}`);
  } catch (err) {
    console.error(`FAIL - ${name}\n  ${err.message}`);
    process.exitCode = 1;
  }
}

// ---------- Obsidian notes ----------

const briefing = `---
tipo: entrevista # comentário
empresa: "Acme: Pagamentos"
papel: Dev backend sênior
participantes:
  - Ana (tech lead)
  - Bruno
glossario: [Kafka, gRPC, "NF-e"]
idioma: pt
material: ["[[Histórias STAR]]", "[[Arquitetura|arq]]"]
---
<!-- instruções do modelo -->
Texto solto antes dos títulos.

## Contexto
Fintech de pagamentos. Ver [[Arquitetura Pix#Filas]] e ![[diagrama.png]].

## Perguntas prováveis
- Como escalar consumidores Kafka?
- Conte um conflito no time.

## Glossário
- PSP
- SPI

## Stack
Node, Postgres
\`\`\`
## não é título (dentro de código)
\`\`\`
`;

test('frontmatter: scalars, quotes, comments, block and inline lists', () => {
  const { frontmatter } = md.parseNote(briefing);
  assert.strictEqual(frontmatter.tipo, 'entrevista');
  assert.strictEqual(frontmatter.empresa, 'Acme: Pagamentos');
  assert.deepStrictEqual(frontmatter.participantes, ['Ana (tech lead)', 'Bruno']);
  assert.deepStrictEqual(frontmatter.glossario, ['Kafka', 'gRPC', 'NF-e']);
  assert.deepStrictEqual(frontmatter.material, ['[[Histórias STAR]]', '[[Arquitetura|arq]]']);
});

test('note -> briefing maps properties and sections, keeps unknown text as background', () => {
  const ctx = md.noteToContext(md.parseNote(briefing), 'fallback');
  assert.strictEqual(ctx.company, 'Acme: Pagamentos');
  assert.strictEqual(ctx.role, 'Dev backend sênior');
  assert.strictEqual(ctx.participants, 'Ana (tech lead), Bruno');
  assert.strictEqual(ctx.answerLanguage, 'pt');
  assert.match(ctx.likelyQuestions, /Kafka/);
  assert.strictEqual(ctx.glossary, 'Kafka, gRPC, NF-e, PSP, SPI');
  assert.match(ctx.background, /Texto solto/);
  assert.match(ctx.background, /Fintech/);
  assert.match(ctx.background, /Stack:\nNode/);
  assert.match(ctx.background, /## não é título/);
  assert.doesNotMatch(ctx.background, /instruções do modelo/);
});

test('wikilinks: aliases, headings and embeds stripped, de-duplicated', () => {
  const links = md.extractWikilinks('[[A]] [[B|b]] [[C#h]] ![[D.png]] [[A]] [[pasta/E]]');
  assert.deepStrictEqual(links, ['A', 'B', 'C', 'D.png', 'pasta/E']);
});

test('note without frontmatter falls back to the file name as company', () => {
  const ctx = md.noteToContext(md.parseNote('## Perguntas\n- x'), 'Globex');
  assert.strictEqual(ctx.company, 'Globex');
  assert.strictEqual(ctx.likelyQuestions, '- x');
  assert.strictEqual(ctx.answerLanguage, 'auto');
});

test('score is extracted from the review', () => {
  assert.strictEqual(md.extractScore('**Nota geral: 7/10** - bom'), 7);
  assert.strictEqual(md.extractScore('Nota: 8,5 / 10'), 8.5);
  assert.strictEqual(md.extractScore('sem nota'), null);
});

test('meeting note: frontmatter, backlink to briefing, sections, transcript', () => {
  const start = new Date(2026, 8, 29, 14, 5, 0).getTime();
  const session = {
    id: '1',
    startedAt: start,
    title: 't',
    notes: 'lembrar do follow-up',
    transcript: [
      { id: 'a', timestamp: start + 1000, speaker: 'others', language: 'pt', text: 'Como escalar Kafka?' },
      { id: 'b', timestamp: start + 40 * 60_000, speaker: 'you', language: 'pt', text: 'Particionando.', translation: 'Partitioning.' },
    ],
    assistantLog: [{ id: 'q', timestamp: start + 2000, kind: 'answer', text: 'Resposta: partições' }],
    review: '**Nota geral: 6/10** - ok',
  };
  const context = {
    company: 'Acme',
    role: 'candidato dev',
    goal: 'entrevista técnica',
    participants: 'Ana',
    background: '',
    likelyQuestions: '',
    glossary: '',
    answerLanguage: 'auto',
    reference: '',
    sourceNote: 'Meeting Copilot/Contextos/Acme.md',
  };
  const note = md.buildMeetingNote(session, context);
  assert.match(note, /^---\ntipo: reuniao\ncategoria: entrevista\ndata: 2026-09-29\ninicio: "14:05"\nduracao_min: 40\n/);
  assert.match(note, /contexto: "\[\[Meeting Copilot\/Contextos\/Acme\]\]"/);
  assert.match(note, /\nnota: 6\n/);
  assert.match(note, /## Avaliação do Claude\n\n\*\*Nota geral: 6\/10\*\*/);
  assert.match(note, /\*\*\[\d\d:\d\d:\d\d\] Você:\*\* Particionando\.\n> _Partitioning\._/);
  assert.strictEqual(md.meetingFileName(session, context), '2026-09-29 1405 - Acme.md');
  // What the app writes, it must read back.
  const reparsed = md.parseNote(note).frontmatter;
  assert.strictEqual(reparsed.empresa, 'Acme');
  assert.strictEqual(reparsed.contexto, '[[Meeting Copilot/Contextos/Acme]]');
  assert.deepStrictEqual(reparsed.tags, ['meeting-copilot', 'entrevista']);
});

test('file names are sanitized', () => {
  assert.strictEqual(md.sanitizeFileName('Acme: 1:1 / [sync]?'), 'Acme 1 1 sync');
});

// ---------- iCal ----------

const feed = [
  'BEGIN:VCALENDAR',
  'BEGIN:VEVENT',
  'UID:single',
  'SUMMARY:Entrevista técnica\\, Acme',
  'DTSTART;TZID=E. South America Standard Time:20261001T100000',
  'DTEND;TZID=E. South America Standard Time:20261001T110000',
  'DESCRIPTION:Olá\\nLink: https://teams.microsoft.com/l/meetup-join/19%3ameeting_abc%40thread.v2/0?context=x',
  'ATTENDEE;CN="Ana Lima";ROLE=REQ-PARTICIPANT:mailto:ana@acme.com',
  'ORGANIZER;CN=Bruno:mailto:bruno@acme.com',
  'BEGIN:VALARM',
  'DESCRIPTION:alarm',
  'END:VALARM',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:weekly',
  'SUMMARY:1:1 semanal',
  'DTSTART;TZID=America/Sao_Paulo:20260901T090000',
  'DTEND;TZID=America/Sao_Paulo:20260901T093000',
  'RRULE:FREQ=WEEKLY;BYDAY=TU,TH;UNTIL=20261231T000000Z',
  'EXDATE;TZID=America/Sao_Paulo:20261006T090000',
  'LOCATION:https://meet.google.com/abc-defg-hij',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:weekly',
  'RECURRENCE-ID;TZID=America/Sao_Paulo:20261001T090000',
  'SUMMARY:1:1 semanal (movido)',
  'DTSTART;TZID=America/Sao_Paulo:20261001T150000',
  'DTEND;TZID=America/Sao_Paulo:20261001T153000',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:cancelled',
  'SUMMARY:Cancelada',
  'STATUS:CANCELLED',
  'DTSTART:20261001T120000Z',
  'DTEND:20261001T130000Z',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:monthly',
  'SUMMARY:Retro',
  'DTSTART:20260106T170000Z',
  'DURATION:PT1H',
  'RRULE:FREQ=MONTHLY;BYDAY=1TU',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:folded',
  'SUMMARY:Linha muito lon',
  ' ga dobrada',
  'DTSTART;VALUE=DATE:20261002',
  'DTEND;VALUE=DATE:20261003',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

const windowStart = Date.UTC(2026, 8, 30);
const windowEnd = Date.UTC(2026, 9, 9);
const events = ics.parseIcs(feed, 'https://outlook.office365.com/owa/calendar/x/calendar.ics', windowStart, windowEnd);

test('ics: Windows TZ name, escapes, attendees, Teams link, alarms ignored', () => {
  const e = events.find((ev) => ev.uid.startsWith('single@'));
  assert.ok(e, 'single event present');
  assert.strictEqual(e.title, 'Entrevista técnica, Acme');
  assert.strictEqual(e.start, Date.UTC(2026, 9, 1, 13, 0)); // 10:00 in São Paulo (UTC-3)
  assert.strictEqual(e.end - e.start, 3_600_000);
  assert.deepStrictEqual(e.attendees, ['Ana Lima', 'Bruno']);
  assert.match(e.joinUrl, /^https:\/\/teams\.microsoft\.com\/l\/meetup-join\//);
  assert.strictEqual(e.description.startsWith('Olá\nLink:'), true);
  assert.strictEqual(e.source, 'Outlook');
});

test('ics: weekly BYDAY expansion honours EXDATE and RECURRENCE-ID overrides', () => {
  const weekly = events.filter((ev) => ev.uid.startsWith('weekly@')).map((ev) => [ev.title, new Date(ev.start).toISOString()]);
  assert.deepStrictEqual(weekly, [
    // Thu 10-01 09:00 was moved to 15:00 by the override
    ['1:1 semanal (movido)', '2026-10-01T18:00:00.000Z'],
    // Tue 10-06 excluded by EXDATE
    ['1:1 semanal', '2026-10-08T12:00:00.000Z'],
  ]);
});

test('ics: cancelled dropped, monthly nth weekday, DURATION, folded all-day', () => {
  assert.ok(!events.some((ev) => ev.uid.startsWith('cancelled@')));
  const retro = events.find((ev) => ev.uid.startsWith('monthly@'));
  assert.strictEqual(new Date(retro.start).toISOString(), '2026-10-06T17:00:00.000Z'); // first Tuesday of Oct
  assert.strictEqual(retro.end - retro.start, 3_600_000);
  const folded = events.find((ev) => ev.uid.startsWith('folded@'));
  assert.strictEqual(folded.title, 'Linha muito longa dobrada');
  assert.strictEqual(folded.end - folded.start, 86_400_000);
});

test('ics: Google feed label and Meet link', () => {
  const g = ics.parseIcs(feed, 'webcal://calendar.google.com/calendar/ical/x/basic.ics', windowStart, windowEnd);
  assert.strictEqual(g[0].source, 'Google');
  assert.strictEqual(ics.findJoinUrl('entre em https://meet.google.com/abc-defg-hij.'), 'https://meet.google.com/abc-defg-hij');
});

console.log(`\n${passed} passed${process.exitCode ? ', some FAILED' : ''}`);
