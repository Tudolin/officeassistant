/**
 * Offline check of the PT/EN language guard (src/main/services/languageGuard.ts).
 *
 * The cases below are real lines from a Portuguese meeting transcribed with
 * `-l auto`: each one is a chunk whisper decoded in the wrong language, which
 * the pipeline must catch and redo as PT/EN. Run: node scripts/test-language-guard.js
 */
const esbuild = require('esbuild');
const os = require('os');
const path = require('path');

const bundle = path.join(os.tmpdir(), `language-guard-test-${process.pid}.js`);
esbuild.buildSync({
  entryPoints: ['src/main/services/languageGuard.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle,
});

const guard = require(bundle);
let failures = 0;
function check(name, actual, expected) {
  const ok = actual === expected;
  if (!ok) failures++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` (got ${actual}, expected ${expected})`}`);
}

check('portuguese full name', guard.normalizeDetectedLanguage('portuguese'), 'pt');
check('english code', guard.normalizeDetectedLanguage('en'), 'en');
check('french is other', guard.normalizeDetectedLanguage('french'), 'other');
check('indonesian code is other', guard.normalizeDetectedLanguage('id'), 'other');
check('missing language', guard.normalizeDetectedLanguage(''), null);

check(
  'cli log parsing',
  guard.parseCliDetectedLanguage('whisper_full_with_state: auto-detected language: fr (p = 0.412345)'),
  'fr'
);
check('cli log without detection', guard.parseCliDetectedLanguage('main: processing 1 file'), null);

check('chinese chunk', guard.needsLanguageRetry(null, '呃 呜'), true);
check('korean chunk', guard.needsLanguageRetry(null, '랩을 넣어서 먹겠습니다.'), true);
check('arabic chunk', guard.needsLanguageRetry(null, 'أغمى دولي دا يقى'), true);
check('persian chunk mixed with pt', guard.needsLanguageRetry(null, 'تریو دا گابیت tambén'), true);
check('french detected', guard.needsLanguageRetry('other', "que c'est comme aujourd'hui organisable."), true);
check('portuguese kept', guard.needsLanguageRetry('pt', 'Cada pedido é normalmente feito com SKU.'), false);
check('english kept', guard.needsLanguageRetry('en', "I don't know if you already met her too."), false);
check('accents are not foreign', guard.hasForeignScript('previsão, ação, você, à, ç'), false);

check('amara hallucination', guard.isKnownHallucination('Legendas pela comunidade Amara.org'), true);
check('zanotto hallucination', guard.isKnownHallucination('Legenda Adriana Zanotto'), true);
check('real speech is not hallucination', guard.isKnownHallucination('Obrigado, pode deixar.'), false);
check('named subtitle credit', guard.isKnownHallucination('Legenda por Sônia Ruberti'), true);

// A context-carrying decode looping on trailing silence (seen with large-v3-turbo).
const loop = ['Mas devido a suas queixas, suas condições físicas foi posta em dúvida', 'Mas devido a sua queixas, suas condições físicas foi posta em dúvida'];
const segs = ['O inverno pode ser frio.', loop[0], loop[0], loop[1], loop[0], loop[1], 'Outra frase.', 'O inverno pode ser frio.'].map((text) => ({ text }));
const kept = guard.dropRepeats(segs).map((s) => s.text);
check('repetition loop collapsed', kept.length, 5);
check('a sentence said again later is kept', kept[kept.length - 1], 'O inverno pode ser frio.');
check('empty segments dropped', guard.dropRepeats([{ text: '' }, { text: ' ... ' }]).length, 0);

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log('\nall language guard checks passed');
