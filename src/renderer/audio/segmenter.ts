/**
 * Speech segmentation for the capture pipeline, kept free of Web Audio and IPC
 * so it can be exercised directly (see scripts/test-segmenter.js).
 *
 * The old capture design cut a chunk every 6 seconds regardless of what was
 * being said, so a question that ended 200ms into a chunk still waited ~5.8s
 * for the buffer to fill before transcription even started. Here a segment is
 * closed as soon as the speaker pauses, which bounds that dead time by
 * SILENCE_HOLD_MS - and silence-only stretches never reach whisper at all,
 * which also frees the CPU for the chunks that do contain speech.
 */

export const SAMPLE_RATE = 16_000;
/** ~128ms per frame: the resolution at which speech/silence decisions are made. */
export const FRAME_SAMPLES = 2048;
export const FRAME_MS = (FRAME_SAMPLES / SAMPLE_RATE) * 1000;

export const SILENCE_HOLD_MS = 550; // pause that ends an utterance
export const MIN_SEGMENT_MS = 700; // shorter than this is a cough or a keyboard click, not speech
// Cap so a monologue still streams in pieces. It was 8s, which cut ~40% of
// real utterances mid-sentence; measured on PT-BR speech over a VoIP-degraded
// line, 15s with the quiet-frame split below lowers WER for the same model.
export const MAX_SEGMENT_MS = 15_000;
export const PREROLL_MS = 320; // audio kept from *before* speech was detected, so onsets aren't clipped
export const TAIL_PAD_MS = 200;
export const SPLIT_SEARCH_MS = 2_500; // window before the cap searched for the quietest frame to cut at // trailing silence: whisper transcribes a hard cut-off worse

// Absolute floor: below this a frame is silence no matter what the adaptive
// noise estimate says. Speech also has to clear the running noise floor by
// NOISE_MULTIPLIER, which is what makes this work on a noisy line or an open
// room mic instead of only in a quiet office.
export const ABSOLUTE_SPEECH_RMS = 0.006;
export const NOISE_MULTIPLIER = 2.5;

const framesFor = (ms: number) => Math.max(1, Math.round(ms / FRAME_MS));

export interface Segmenter {
  /** Frames belonging to the segment currently being collected. */
  segment: Float32Array[];
  /** RMS and speech flag of every frame in `segment`, for choosing where to split a monologue. */
  levels: number[];
  voiced: boolean[];
  segmentSamples: number;
  /** Rolling pre-speech window, so a segment starts slightly before the first loud frame. */
  preroll: Float32Array[];
  speaking: boolean;
  speechSamples: number;
  silenceMs: number;
  noiseFloor: number;
}

export interface Segment {
  samples: Float32Array;
  durationMs: number;
}

export function createSegmenter(): Segmenter {
  return {
    segment: [],
    levels: [],
    voiced: [],
    segmentSamples: 0,
    preroll: [],
    speaking: false,
    speechSamples: 0,
    silenceMs: 0,
    noiseFloor: ABSOLUTE_SPEECH_RMS / NOISE_MULTIPLIER,
  };
}

export function rms(frame: Float32Array): number {
  let sum = 0;
  for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
  return Math.sqrt(sum / frame.length);
}

function reset(state: Segmenter): void {
  state.segment = [];
  state.levels = [];
  state.voiced = [];
  state.segmentSamples = 0;
  state.speaking = false;
  state.speechSamples = 0;
  state.silenceMs = 0;
}

/**
 * Closes the current segment and returns it, or null when there isn't enough
 * speech to be worth transcribing. A forced close (hotkey, stop, max length)
 * keeps whatever speech it has; a pause-triggered one still requires a real
 * utterance.
 */
export function closeSegment(state: Segmenter, force = false): Segment | null {
  const speechMs = (state.speechSamples / SAMPLE_RATE) * 1000;
  if (!state.speaking || speechMs < (force ? FRAME_MS : MIN_SEGMENT_MS)) {
    reset(state);
    return null;
  }

  const padSamples = framesFor(TAIL_PAD_MS) * FRAME_SAMPLES;
  const samples = new Float32Array(state.segmentSamples + padSamples);
  let offset = 0;
  for (const frame of state.segment) {
    samples.set(frame, offset);
    offset += frame.length;
  }
  reset(state);

  return { samples, durationMs: (samples.length / SAMPLE_RATE) * 1000 };
}

/**
 * A monologue hit MAX_SEGMENT_MS without a real pause. Cutting right there
 * slices a word in half, and whisper mangles both halves; instead cut after
 * the quietest frame of the last SPLIT_SEARCH_MS - usually a breath or the gap
 * between words - and carry the rest over as the start of the next segment.
 */
function splitAtQuietest(state: Segmenter): Segment | null {
  const searchFrom = Math.max(1, state.segment.length - framesFor(SPLIT_SEARCH_MS));
  let cut = state.segment.length - 1;
  for (let i = searchFrom; i < state.segment.length; i++) {
    if (state.levels[i] < state.levels[cut]) cut = i;
  }
  const carryFrames = state.segment.slice(cut + 1);
  const carryLevels = state.levels.slice(cut + 1);
  const carryVoiced = state.voiced.slice(cut + 1);

  state.segment = state.segment.slice(0, cut + 1);
  state.segmentSamples = state.segment.reduce((total, f) => total + f.length, 0);
  const out = closeSegment(state, true);

  if (carryFrames.length > 0) {
    state.speaking = true;
    state.segment = carryFrames;
    state.levels = carryLevels;
    state.voiced = carryVoiced;
    state.segmentSamples = carryFrames.reduce((total, f) => total + f.length, 0);
    state.speechSamples = carryVoiced.reduce((total, v, i) => total + (v ? carryFrames[i].length : 0), 0);
    let trailing = 0;
    for (let i = carryVoiced.length - 1; i >= 0 && !carryVoiced[i]; i--) trailing++;
    state.silenceMs = trailing * FRAME_MS;
  }
  return out;
}

/** Feeds one frame in; returns a finished segment when this frame ended one. */
export function pushFrame(state: Segmenter, frame: Float32Array): Segment | null {
  const level = rms(frame);

  // Adaptive noise floor: tracks quiet frames quickly and loud ones barely at
  // all, so a steady hiss or fan raises the bar while speech doesn't.
  const rate = level < state.noiseFloor ? 0.2 : 0.002;
  state.noiseFloor = state.noiseFloor * (1 - rate) + level * rate;

  const threshold = Math.max(ABSOLUTE_SPEECH_RMS, state.noiseFloor * NOISE_MULTIPLIER);
  const isSpeech = level >= threshold;

  if (!state.speaking) {
    state.preroll.push(frame);
    while (state.preroll.length > framesFor(PREROLL_MS)) state.preroll.shift();
    if (!isSpeech) return null;

    // Speech just started: seed the segment with the pre-roll so the first
    // syllable isn't sliced off.
    state.speaking = true;
    state.segment = state.preroll;
    state.levels = state.preroll.map(rms);
    state.voiced = state.preroll.map(() => false);
    state.segmentSamples = state.segment.reduce((total, f) => total + f.length, 0);
    state.preroll = [];
    state.speechSamples = 0;
    state.silenceMs = 0;
  }

  state.segment.push(frame);
  state.levels.push(level);
  state.voiced.push(isSpeech);
  state.segmentSamples += frame.length;

  if (isSpeech) {
    state.speechSamples += frame.length;
    state.silenceMs = 0;
  } else {
    state.silenceMs += FRAME_MS;
  }

  const segmentMs = (state.segmentSamples / SAMPLE_RATE) * 1000;
  const speechMs = (state.speechSamples / SAMPLE_RATE) * 1000;

  if (state.silenceMs >= SILENCE_HOLD_MS && speechMs >= MIN_SEGMENT_MS) {
    return closeSegment(state);
  }
  if (segmentMs >= MAX_SEGMENT_MS) {
    return splitAtQuietest(state);
  }
  if (state.silenceMs >= SILENCE_HOLD_MS) {
    // The pause arrived but there was too little actual speech to be worth a
    // whisper call - drop it and wait for the next onset.
    reset(state);
  }
  return null;
}

export function float32ToInt16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}
