/**
 * Keeps "auto" transcription inside Portuguese/English.
 *
 * whisper.cpp's `-l auto` picks among all ~99 languages it knows, once per
 * chunk, from only the first seconds of audio. On short, noisy meeting chunks
 * that routinely lands on French, Indonesian, Chinese, Korean... and the chunk
 * is then decoded *as* that language, so the line comes out as gibberish in
 * the wrong script instead of the Portuguese that was actually spoken. Kept
 * free of Electron/IO so it can be exercised directly (see
 * scripts/test-language-guard.js).
 */

export type SpokenLang = 'pt' | 'en';

const LANGUAGE_NAMES: Record<string, SpokenLang> = {
  pt: 'pt',
  portuguese: 'pt',
  en: 'en',
  english: 'en',
};

/**
 * Maps whatever whisper reported (ISO code from whisper-cli's log, full name
 * like "portuguese" from whisper-server's verbose_json) to pt/en. Returns
 * 'other' for any other language and null when nothing was reported at all.
 */
export function normalizeDetectedLanguage(raw: string | null | undefined): SpokenLang | 'other' | null {
  if (!raw) return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  return LANGUAGE_NAMES[key] ?? 'other';
}

/** whisper-cli logs "auto-detected language: pt (p = 0.93)" to stderr. */
export function parseCliDetectedLanguage(log: string): string | null {
  const match = /auto-detected language:\s*([a-z]{2,3})\b/i.exec(log);
  return match ? match[1] : null;
}

// Scripts that never appear in Portuguese or English speech: CJK, Hangul,
// kana, Arabic, Hebrew, Cyrillic, Greek, Thai, Devanagari.
const FOREIGN_SCRIPT =
  /[Ͱ-ϿЀ-ӿ֐-׿؀-ۿऀ-ॿ฀-๿぀-ヿ㐀-鿿가-힯]/;

/** True when the text contains characters no PT/EN utterance would produce. */
export function hasForeignScript(text: string): boolean {
  return FOREIGN_SCRIPT.test(text);
}

/**
 * Decides whether an "auto" chunk must be transcribed again with a fixed
 * language: whisper detected something other than PT/EN, or the text itself
 * proves it went off the rails.
 */
export function needsLanguageRetry(detected: SpokenLang | 'other' | null, text: string): boolean {
  return detected === 'other' || hasForeignScript(text);
}

// Phrases whisper is known to invent on silence/noise, learned from subtitle
// credits and video outros in its training data. Matched as substrings, so
// only patterns that real meeting speech essentially never contains.
const HALLUCINATIONS = [
  /amara\.org/i,
  /legendas?\s+(pela|por|da)\s+comunidade/i,
  /legenda\s+adriana\s+zanotto/i,
  // Subtitle credits with a name: "Legenda por Sônia Ruberti".
  /[Ll]egendas?\s+(por|de)\s+\p{Lu}/u,
  /inscreva-se\s+no\s+canal/i,
  /obrigad[oa]\s+por\s+assistir/i,
  /thanks?\s+(you\s+)?for\s+watching/i,
  /subtitles\s+by/i,
];

export function isKnownHallucination(text: string): boolean {
  return HALLUCINATIONS.some((pattern) => pattern.test(text));
}

function comparable(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/**
 * Drops segments that only repeat one of the last two kept ones. Decoding
 * with the previous text as context (the post-meeting pass does) can fall into
 * a loop on trailing silence, emitting the last sentence dozens of times.
 */
export function dropRepeats<T extends { text: string }>(segments: T[]): T[] {
  const kept: T[] = [];
  for (const seg of segments) {
    const key = comparable(seg.text);
    if (!key) continue;
    if (kept.slice(-2).some((prev) => comparable(prev.text) === key)) continue;
    kept.push(seg);
  }
  return kept;
}
