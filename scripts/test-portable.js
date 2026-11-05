/**
 * Offline check of the portable transcriber's Markdown output
 * (src/portable/transcriptMarkdown.ts). Run: node scripts/test-portable.js
 */
const esbuild = require('esbuild');
const os = require('os');
const path = require('path');

const bundle = path.join(os.tmpdir(), `portable-test-${process.pid}.js`);
esbuild.buildSync({ entryPoints: ['src/portable/transcriptMarkdown.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: bundle });
const md = require(bundle);

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` (${detail})`}`);
}

const t0 = new Date(2026, 10, 5, 14, 30, 0).getTime();
const line = (sec, speaker, text) => ({ id: String(sec), timestamp: t0 + sec * 1000, speaker, language: 'pt', text });
const lines = [
  line(5, 'others', 'Bom dia, pessoal.'),
  line(12, 'others', 'Vamos falar do OTIF.'),
  line(20, 'you', 'Pode começar.'),
  line(25, 'others', 'O indicador caiu.'),
  line(80, 'others', 'Depois de uma pausa longa.'),
];

const groups = md.groupTranscript(lines);
check('consecutive same-speaker lines merge', groups[0].text === 'Bom dia, pessoal. Vamos falar do OTIF.', groups[0].text);
check('speaker change starts a new paragraph', groups.length === 4, `got ${groups.length}`);
check('long pause starts a new paragraph', groups[3].text === 'Depois de uma pausa longa.', groups[3].text);
check('out-of-order input is sorted', md.groupTranscript([lines[2], lines[0]])[0].speaker === 'Outros');

const out = md.buildTranscriptMarkdown(lines, { startedAt: t0, endedAt: t0 + 30 * 60_000, refined: true, glossary: 'BD\nOTIF' });
check('title has date and time', out.startsWith('# Transcrição da reunião - 05/11/2026 14:30'), out.split('\n')[0]);
check('duration in minutes', out.includes('~30 min'));
check('mentions the refinement', out.includes('revisada com modelo maior'));
check('glossary on one line', out.includes('Grafia correta de nomes e siglas: BD, OTIF'));
check('speaker lines are timestamped', out.includes('**[14:30:05] Outros:** Bom dia, pessoal. Vamos falar do OTIF.'));
check('empty meeting says so', md.buildTranscriptMarkdown([], { startedAt: t0, endedAt: t0, refined: false, glossary: '' }).includes('nenhuma fala'));

const prompt = md.buildAssistantPrompt(out);
check('assistant prompt asks for decisions and next steps', /Decisões/.test(prompt) && /Próximos passos/.test(prompt));
check('assistant prompt carries the transcript', prompt.endsWith(out));

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall portable transcript checks passed');
