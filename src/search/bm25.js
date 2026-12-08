/**
 * Fielded BM25. Each note has one weighted term-frequency map. The inverted
 * index is derived from those maps and rebuilt lazily after a change.
 */

import { tokenize } from './tokenize.js';

const WORD_RE = /^[a-z]+$/;
const MAX_VARIANTS = 6;

/**
 * Light English stemmer, used only to relate a query word to indexed words. It strips a plural,
 * "ing", "ed" and a final "e". Words it does not know stay as they are.
 *
 * @param {string} word lower case, accent-free
 * @returns {string}
 */
export function stem(word) {
  let w = word;
  if (w.length < 4) return w;
  if (w.endsWith('ies') && w.length > 4) w = `${w.slice(0, -3)}y`;
  else if (/(ss|sh|ch|x|z)es$/.test(w)) w = w.slice(0, -2);
  else if (w.endsWith('s') && !/(ss|us|is)$/.test(w)) w = w.slice(0, -1);
  if (w.endsWith('ing') && w.length > 5) w = w.slice(0, -3);
  else if (w.endsWith('ed') && w.length > 4) w = w.slice(0, -2);
  if (w.endsWith('e') && w.length > 3) w = w.slice(0, -1);
  if (w.length > 3 && w[w.length - 1] === w[w.length - 2] && !/[aeiou]/.test(w[w.length - 1])) w = w.slice(0, -1);
  return w;
}

export const FIELD_WEIGHTS = Object.freeze({ name: 3, headings: 2, tags: 2, body: 1 });

/**
 * Builds the BM25 document of a note.
 *
 * @param {{ name?: string, headings?: string, tags?: string, body?: string }} fields
 * @returns {{ tf: Record<string, number>, len: number }} weighted term frequencies and their sum
 */
export function buildDoc(fields) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  let len = 0;
  for (const field of /** @type {Array<keyof typeof FIELD_WEIGHTS>} */ (Object.keys(FIELD_WEIGHTS))) {
    const text = fields ? fields[field] : '';
    if (!text) continue;
    const weight = FIELD_WEIGHTS[field];
    for (const token of tokenize(text)) {
      counts.set(token, (counts.get(token) ?? 0) + weight);
      len += weight;
    }
  }
  // fromEntries defines own properties, so terms such as "constructor" are safe.
  return { tf: Object.fromEntries(counts), len: Math.round(len * 100) / 100 };
}

export class Bm25Index {
  /** @param {{ k1?: number, b?: number }} [options] */
  constructor({ k1 = 1.2, b = 0.75 } = {}) {
    this.k1 = k1;
    this.b = b;
    /** @type {Map<string, { tf: Record<string, number>, len: number }>} */
    this.docs = new Map();
    this.totalLen = 0;
    /** @type {Map<string, Array<[string, number]>>|null} term -> [id, tf] */
    this.postings = null;
    /** @type {Map<string, string[]>|null} light stem -> vocabulary terms, derived from the postings */
    this.stems = null;
  }

  /** @returns {number} number of documents */
  get size() {
    return this.docs.size;
  }

  /**
   * Adds a document, replacing one with the same id.
   * @param {string} id
   * @param {{ tf: Record<string, number>, len: number }} doc
   */
  add(id, doc) {
    this.remove(id);
    const safe = { tf: doc && doc.tf ? doc.tf : {}, len: doc && Number.isFinite(doc.len) ? doc.len : 0 };
    this.docs.set(id, safe);
    this.totalLen += safe.len;
    this.postings = null;
    this.stems = null;
  }

  /**
   * @param {string} id
   * @returns {boolean} true when a document was removed
   */
  remove(id) {
    const doc = this.docs.get(id);
    if (!doc) return false;
    this.docs.delete(id);
    this.totalLen -= doc.len;
    this.postings = null;
    this.stems = null;
    return true;
  }

  /** @returns {Map<string, Array<[string, number]>>} */
  ensurePostings() {
    if (this.postings) return this.postings;
    /** @type {Map<string, Array<[string, number]>>} */
    const postings = new Map();
    for (const [id, doc] of this.docs) {
      for (const term of Object.keys(doc.tf)) {
        const tf = doc.tf[term];
        if (!(tf > 0)) continue;
        const list = postings.get(term);
        if (list) list.push([id, tf]);
        else postings.set(term, [[id, tf]]);
      }
    }
    this.postings = postings;
    return postings;
  }

  /**
   * @param {string} term
   * @returns {number} number of documents that contain the term
   */
  df(term) {
    return this.ensurePostings().get(term)?.length ?? 0;
  }

  /**
   * Indexed words that stand in for a query term that no note contains: the same word with another
   * ending ("tides" and "tide"), or a longer word that starts with it ("heliost" and "heliostat").
   * Returns an empty list when the term itself is indexed or has no close relative.
   *
   * @param {string} term a token as produced by `tokenize`
   * @returns {string[]} at most `MAX_VARIANTS` words, the most common first
   */
  variants(term) {
    if (!WORD_RE.test(term) || term.length < 3) return [];
    const postings = this.ensurePostings();
    if (postings.has(term)) return [];
    if (!this.stems) {
      /** @type {Map<string, string[]>} */
      const stems = new Map();
      for (const word of postings.keys()) {
        if (!WORD_RE.test(word)) continue;
        const key = stem(word);
        const list = stems.get(key);
        if (list) list.push(word);
        else stems.set(key, [word]);
      }
      this.stems = stems;
    }
    const found = new Set(this.stems.get(stem(term)) ?? []);
    if (found.size === 0 && term.length >= 4) {
      for (const word of postings.keys()) if (word.length > term.length && word.startsWith(term) && WORD_RE.test(word)) found.add(word);
    }
    const common = (/** @type {string} */ word) => postings.get(word)?.length ?? 0;
    return [...found].sort((a, b) => common(b) - common(a) || (a < b ? -1 : a > b ? 1 : 0)).slice(0, MAX_VARIANTS);
  }

  /**
   * @param {string[]} tokens query terms. Duplicates are ignored. A document matches when it has any of them
   * @param {{ limit?: number, filter?: (id: string) => boolean, requireAll?: string[] }} [options]
   *   `requireAll`: terms every hit must contain
   * @returns {Array<{ id: string, score: number }>} score descending, then id
   */
  search(tokens, { limit = 100, filter, requireAll } = {}) {
    const terms = [...new Set(tokens ?? [])];
    if (terms.length === 0 || this.docs.size === 0) return [];
    const postings = this.ensurePostings();
    const n = this.docs.size;
    const avgLen = this.totalLen > 0 ? this.totalLen / n : 1;
    const { k1, b } = this;
    const required = requireAll && requireAll.length > 0 ? [...new Set(requireAll)] : null;

    /** @type {Map<string, number>} */
    const scores = new Map();
    /** @type {Map<string, boolean>} */
    const allowed = new Map();
    for (const term of terms) {
      const list = postings.get(term);
      if (!list) continue;
      const idf = Math.log(1 + (n - list.length + 0.5) / (list.length + 0.5));
      for (const [id, tf] of list) {
        let ok = allowed.get(id);
        if (ok === undefined) {
          ok = !filter || filter(id) === true;
          if (ok && required) {
            const doc = /** @type {{ tf: Record<string, number> }} */ (this.docs.get(id));
            for (const need of required) {
              if (!Object.hasOwn(doc.tf, need)) {
                ok = false;
                break;
              }
            }
          }
          allowed.set(id, ok);
        }
        if (!ok) continue;
        const len = /** @type {{ len: number }} */ (this.docs.get(id)).len;
        const part = (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * len) / avgLen));
        scores.set(id, (scores.get(id) ?? 0) + part);
      }
    }
    const hits = [];
    for (const [id, score] of scores) hits.push({ id, score });
    hits.sort((x, y) => y.score - x.score || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0));
    return hits.length > limit ? hits.slice(0, limit) : hits;
  }
}
