/**
 * Offline check of the speech segmenter (src/renderer/audio/segmenter.ts).
 *
 * A bug here is silent and total - the capture window would simply stop handing
 * audio to whisper and the transcript would stay empty with no error anywhere -
 * so the segmentation rules are exercised against synthetic audio instead of
 * only in a live meeting. Run: node scripts/test-segmenter.js
 */
const esbuild = require('esbuild');
const fs = require('fs');
const os = require('os');
const path = require('path');

const bundle = path.join(os.tmpdir(), `segmenter-test-${process.pid}.js`);
esbuild.buildSync({
  entryPoints: ['src/renderer/audio/segmenter.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundle,
});

const seg = require(bundle);
const { FRAME_SAMPLES, FRAME_MS, SAMPLE_RATE } = seg;

function frame(level) {
  const out = new Float32Array(FRAME_SAMPLES);
  for (let i = 0; i < out.length; i++) {
    // A tone plus a little noise: RMS ~= level, which is all the segmenter reads.
    out[i] = level * (Math.sin((2 * Math.PI * 220 * i) / SAMPLE_RATE) * 1.2 + (Math.random() * 2 - 1) * 0.2);
  }
  return out;
}

const SPEECH = 0.12;
const ROOM = 0.0008;

/** Feeds `ms` of audio at one level, collecting whatever segments come out. */
function feed(state, level, ms, segments) {
  const frames = Math.round(ms / FRAME_MS);
  for (let i = 0; i < frames; i++) {
    const out = seg.pushFrame(state, frame(level));
    if (out) segments.push(out);
  }
}

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`  ok   ${name}`);
  } else {
    failures += 1;
    console.log(`  FAIL ${name}${detail ? ` - ${detail}` : ''}`);
  }
}

console.log('segmenter:');

// 1. A normal utterance followed by a pause produces exactly one segment, and
//    it closes shortly after the speaker stops - not seconds later.
{
  const state = seg.createSegmenter();
  const segments = [];
  feed(state, ROOM, 1_000, segments);
  feed(state, SPEECH, 2_000, segments);
  check('silence before speech emits nothing', segments.length === 0);
  feed(state, ROOM, 900, segments);
  check('one utterance -> one segment', segments.length === 1, `got ${segments.length}`);
  if (segments[0]) {
    const durationMs = segments[0].durationMs;
    // 2s of speech + pre-roll + the pause it took to detect the end + tail pad.
    check(
      'segment covers the utterance without hoarding audio',
      durationMs > 2_000 && durationMs < 3_600,
      `durationMs=${Math.round(durationMs)}`
    );
  }
}

// 2. Pure silence never reaches whisper, however long it runs.
{
  const state = seg.createSegmenter();
  const segments = [];
  feed(state, ROOM, 30_000, segments);
  check('30s of silence -> no segments', segments.length === 0, `got ${segments.length}`);
}

// 3. Two utterances separated by a pause arrive as two separate segments.
{
  const state = seg.createSegmenter();
  const segments = [];
  feed(state, SPEECH, 1_500, segments);
  feed(state, ROOM, 800, segments);
  feed(state, SPEECH, 1_500, segments);
  feed(state, ROOM, 800, segments);
  check('two utterances -> two segments', segments.length === 2, `got ${segments.length}`);
}

// 4. A continuous monologue is still split, so text keeps flowing instead of
//    waiting for the speaker to finally stop talking.
{
  const state = seg.createSegmenter();
  const segments = [];
  feed(state, SPEECH, 50_000, segments);
  check('50s monologue is split into pieces', segments.length >= 3, `got ${segments.length}`);
  const tooLong = segments.filter((s) => s.durationMs > seg.MAX_SEGMENT_MS + 500);
  check('no piece exceeds the cap', tooLong.length === 0, `${tooLong.length} oversized`);
}

// 4b. When the cap is hit, the cut lands on the quietest moment just before it
//     (a breath between words) instead of mid-word, and the audio after the
//     cut is carried into the next piece rather than lost.
{
  const state = seg.createSegmenter();
  const segments = [];
  feed(state, SPEECH, seg.MAX_SEGMENT_MS - 1_500, segments);
  feed(state, ROOM, 300, segments); // too short to count as a pause
  feed(state, SPEECH, 3_000, segments);
  feed(state, ROOM, 1_000, segments);
  check('capped monologue -> two pieces', segments.length === 2, `got ${segments.length}`);
  const firstMs = segments[0]?.durationMs ?? 0;
  const expected = seg.MAX_SEGMENT_MS - 1_500 + 300 + seg.TAIL_PAD_MS;
  check('cut lands in the breath, not at the cap', Math.abs(firstMs - expected) < 400, `first piece ${Math.round(firstMs)}ms, expected ~${expected}ms`);
  check('speech after the cut is kept', (segments[1]?.durationMs ?? 0) >= 3_000, `second piece ${Math.round(segments[1]?.durationMs ?? 0)}ms`);
}

// 5. A click/cough is not worth a whisper call.
{
  const state = seg.createSegmenter();
  const segments = [];
  feed(state, SPEECH, 200, segments);
  feed(state, ROOM, 900, segments);
  check('200ms blip -> no segment', segments.length === 0, `got ${segments.length}`);
}

// 6. The hotkey path: whatever is mid-sentence right now must come out
//    immediately, without waiting for a pause.
{
  const state = seg.createSegmenter();
  const segments = [];
  feed(state, SPEECH, 1_200, segments);
  check('nothing emitted while still speaking', segments.length === 0);
  const forced = seg.closeSegment(state, true);
  check('forced flush returns the in-progress speech', forced !== null && forced.durationMs > 1_000);
}

// 7. A noisy line (constant background well above the absolute floor) must
//    still segment on speech rather than treating the noise as speech forever.
{
  const state = seg.createSegmenter();
  const segments = [];
  feed(state, 0.02, 4_000, segments); // loud room tone, no speech
  const afterNoise = segments.length;
  feed(state, 0.2, 2_000, segments); // speech clearly above it
  feed(state, 0.02, 1_200, segments);
  check('loud room tone alone does not fake an utterance', afterNoise <= 1, `got ${afterNoise}`);
  check('speech over loud room tone is captured', segments.length > afterNoise, `got ${segments.length}`);
}

fs.rmSync(bundle, { force: true });

if (failures > 0) {
  console.error(`\n${failures} segmenter check(s) failed`);
  process.exit(1);
}
console.log('\nall segmenter checks passed');
