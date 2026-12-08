/**
 * Tokenizer shared by indexing and querying. No stop words, no stemming.
 */

export const TOKENIZER_VERSION = 1;

const RUN_RE = /[\p{L}\p{N}]+/gu;
const CJK_CLASS = '\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}\\p{Script=Hangul}';
const CJK_TEST = new RegExp(`[${CJK_CLASS}]`, 'u');
const CJK_SPLIT = new RegExp(`[${CJK_CLASS}]+|[^${CJK_CLASS}]+`, 'gu');
const MARKS_RE = /\p{M}+/gu;
const DIGIT_RE = /^\p{N}$/u;
const MAX_TOKEN_LENGTH = 40;

/**
 * Lower case, accent-free form used for matching.
 * @param {string} text
 * @returns {string}
 */
export function foldText(text) {
  // NFKD splits accents off, the marks are dropped, and NFC puts Hangul syllables back together.
  return String(text).normalize('NFKD').replace(MARKS_RE, '').normalize('NFC').toLowerCase();
}

/**
 * @param {string} text
 * @returns {string[]} tokens in order of appearance, duplicates kept
 */
export function tokenize(text) {
  /** @type {string[]} */
  const out = [];
  if (typeof text !== 'string' || text === '') return out;
  const folded = foldText(text);
  const runs = folded.match(RUN_RE);
  if (!runs) return out;
  for (const run of runs) {
    if (!CJK_TEST.test(run)) {
      pushWord(out, run);
      continue;
    }
    for (const part of run.match(CJK_SPLIT) ?? []) {
      if (!CJK_TEST.test(part)) {
        pushWord(out, part);
        continue;
      }
      const chars = Array.from(part);
      if (chars.length === 1) out.push(chars[0]);
      else for (let i = 0; i < chars.length - 1; i++) out.push(chars[i] + chars[i + 1]);
    }
  }
  return out;
}

/**
 * @param {string[]} out
 * @param {string} word
 */
function pushWord(out, word) {
  if (word.length > MAX_TOKEN_LENGTH) return;
  if (word.length === 1 && !DIGIT_RE.test(word)) return;
  out.push(word);
}
