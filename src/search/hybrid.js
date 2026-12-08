/**
 * Query parsing, reciprocal rank fusion, snippets, hybrid search and related
 * notes.
 */

import { VaultError } from '../errors.js';
import { adamicAdar } from '../graph/algorithms.js';
import { mapLimit } from '../util/fsx.js';
import { tokenize, foldText } from './tokenize.js';

/** @typedef {import('./embeddings.js').SemanticStatus} SemanticStatus */

const KEYWORD_LIMIT = 100;
const PHRASE_POOL = 200;
const SEMANTIC_LIMIT = 100;
const RELATED_LIST = 50;
const SNIPPET_LINE_CAP = 20000;

/** @param {string} a @param {string} b */
function byCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** @param {string} s */
function collapse(s) {
  return s.replace(/\s+/g, ' ').trim();
}

/** @param {string} s */
function phraseForm(s) {
  // Folded like the tokens, so that "cafe menu" finds "café menu" as the keyword search does.
  return collapse(foldText(String(s)));
}

/**
 * Splits a query into tokens and quoted phrases.
 *
 * @param {string} query
 * @returns {{ tokens: string[], phrases: string[] }} `tokens` covers the whole query, quoted parts included
 */
export function parseQuery(query) {
  const text = String(query ?? '');
  /** @type {string[]} */
  const phrases = [];
  const quoted = /"([^"]*)"/g;
  let m;
  while ((m = quoted.exec(text)) !== null) {
    const phrase = collapse(m[1]);
    if (phrase !== '' && !phrases.includes(phrase)) phrases.push(phrase);
  }
  return { tokens: tokenize(text.replace(/"/g, ' ')), phrases };
}

/**
 * Reciprocal rank fusion with equal weights. Scores are divided by the best
 * possible value, so 1.0 means "first in every list".
 *
 * @param {string[][]} lists ids, best first
 * @param {number} [k]
 * @returns {Array<{ id: string, score: number, ranks: (number|null)[] }>} score descending, then id.
 *   `ranks[i]` is the 1-based rank in list `i`, or null
 */
export function rrf(lists, k = 60) {
  const n = lists.length;
  if (n === 0) return [];
  /** @type {Map<string, { id: string, sum: number, ranks: (number|null)[] }>} */
  const rows = new Map();
  for (let l = 0; l < n; l++) {
    const list = lists[l];
    for (let i = 0; i < list.length; i++) {
      const id = list[i];
      let row = rows.get(id);
      if (!row) {
        row = { id, sum: 0, ranks: new Array(n).fill(null) };
        rows.set(id, row);
      }
      if (row.ranks[l] !== null) continue;
      row.ranks[l] = i + 1;
      row.sum += 1 / (k + i + 1);
    }
  }
  const best = n / (k + 1);
  const out = [];
  for (const row of rows.values()) {
    out.push({ id: row.id, score: Math.round((row.sum / best) * 10000) / 10000, ranks: row.ranks });
  }
  out.sort((a, b) => b.score - a.score || byCodePoint(a.id, b.id));
  return out;
}

/**
 * @param {string} s collapsed text
 * @param {number} max
 * @param {number} [focus] offset that should stay visible
 * @returns {string}
 */
function cut(s, max, focus = 0) {
  if (s.length <= max) return s;
  let from = 0;
  if (focus > max * 0.6) from = Math.min(Math.max(0, focus - Math.floor(max / 4)), s.length - (max - 6));
  if (from <= 0) return `${s.slice(0, max - 3).trimEnd()}...`;
  const end = from + max - 6;
  return `...${s.slice(from, end).trim()}${end < s.length ? '...' : ''}`;
}

/**
 * Builds a snippet: the line with the most distinct query terms (the earliest
 * on a tie), extended with the lines after it while they fit.
 *
 * @param {string} text
 * @param {string[]} terms tokens as produced by `tokenize`
 * @param {{ max?: number, start?: number }} [options] `start`: offset to begin at (for example the body offset)
 * @returns {{ text: string, line: number }} `line` is 1-based in `text`. With no terms, or no match:
 *   the first `max` characters from `start`
 */
export function makeSnippet(text, terms, { max = 240, start = 0 } = {}) {
  const source = String(text ?? '');
  const from = Math.min(Math.max(0, start), source.length);
  let lineNo = 1;
  for (let i = source.indexOf('\n'); i !== -1 && i < from; i = source.indexOf('\n', i + 1)) lineNo++;

  const wanted = new Set(terms ?? []);
  let bestStart = -1;
  let bestLine = 0;
  let bestCount = 0;
  let firstTextStart = -1;
  let firstTextLine = 0;

  let pos = from;
  let line = lineNo;
  while (pos <= source.length) {
    let end = source.indexOf('\n', pos);
    if (end === -1) end = source.length;
    if (end > pos) {
      const raw = source.slice(pos, Math.min(end, pos + SNIPPET_LINE_CAP));
      if (firstTextStart === -1 && raw.trim() !== '') {
        firstTextStart = pos;
        firstTextLine = line;
        if (wanted.size === 0) break;
      }
      if (wanted.size > 0) {
        const found = new Set();
        for (const token of tokenize(raw)) if (wanted.has(token)) found.add(token);
        if (found.size > bestCount) {
          bestCount = found.size;
          bestStart = pos;
          bestLine = line;
          if (bestCount === wanted.size) break;
        }
      }
    }
    if (end === source.length) break;
    pos = end + 1;
    line++;
  }

  if (bestStart === -1) {
    if (firstTextStart === -1) return { text: '', line: lineNo };
    const windowText = collapse(source.slice(firstTextStart, firstTextStart + max * 4));
    return { text: cut(windowText, max), line: firstTextLine };
  }

  let lineEnd = source.indexOf('\n', bestStart);
  if (lineEnd === -1) lineEnd = source.length;
  const first = collapse(source.slice(bestStart, Math.min(lineEnd, bestStart + SNIPPET_LINE_CAP)));
  if (first.length > max) {
    // Keep the first matching term in view.
    const lower = foldText(first);
    let focus = -1;
    for (const term of wanted) {
      const at = lower.indexOf(term);
      if (at !== -1 && (focus === -1 || at < focus)) focus = at;
    }
    return { text: cut(first, max, Math.max(0, focus)), line: bestLine };
  }
  // Add following lines while they fit.
  let out = first;
  let next = lineEnd + 1;
  let added = 0;
  while (next < source.length && added < 6) {
    let end = source.indexOf('\n', next);
    if (end === -1) end = source.length;
    const more = collapse(source.slice(next, Math.min(end, next + max + 1)));
    if (more !== '') {
      if (out.length + 1 + more.length > max) break;
      out += ` ${more}`;
      added++;
    }
    next = end + 1;
  }
  return { text: out, line: bestLine };
}

/**
 * @param {SemanticStatus} status
 * @param {number} embedded
 * @returns {string|null} why semantic results cannot be used, or null when they can
 */
function unusableReason(status, embedded) {
  if (status.status === 'disabled') return 'embeddings are disabled';
  if (status.status === 'unavailable') return status.reason ?? 'the embedding backend is unavailable';
  if (embedded === 0) return 'the embedding index is still being built';
  return null;
}

/**
 * Hybrid keyword and semantic search.
 *
 * @param {{ index: import('../vault/index.js').VaultIndex, embeddings: import('./embeddings.js').EmbeddingStore }} ctx
 * @param {{ query: string, mode?: 'auto'|'bm25'|'semantic', filter?: (id: string) => boolean }} options
 * @returns {Promise<{ mode: 'hybrid'|'bm25'|'semantic', semantic: SemanticStatus, terms: string[], variants: Record<string, string[]>,
 *                     hits: Array<{ id: string, score: number, matched: string[], chunk: number|null }>, notice?: string }>}
 * @throws {VaultError} EMBEDDINGS_UNAVAILABLE when `mode` is `semantic` and embeddings cannot be used
 */
export async function hybridSearch(ctx, { query, mode = 'auto', filter }) {
  const { index, embeddings } = ctx;
  const { tokens, phrases } = parseQuery(query);
  /** @type {Record<string, string[]>} */
  const variants = {};
  /** @type {string[]} */
  const queryTerms = [...new Set(tokens)];
  const terms = [...queryTerms];
  if (mode !== 'semantic') {
    // A word no note contains ("tides") is widened to related indexed words ("tide").
    for (const term of queryTerms) {
      const found = index.bm25.variants(term);
      if (found.length === 0) continue;
      variants[term] = found;
      for (const word of found) if (!terms.includes(word)) terms.push(word);
    }
  }
  const usePhrases = mode !== 'semantic' && phrases.length > 0;

  /** @type {string[]|null} */
  let keywordList = null;
  /** @type {Set<string>|null} notes that passed the phrase check */
  let verified = null;

  if (mode !== 'semantic') {
    if (!usePhrases) {
      keywordList = index.bm25.search(terms, { limit: KEYWORD_LIMIT, filter }).map((hit) => hit.id);
    } else {
      const phraseTokens = [...new Set(phrases.flatMap((phrase) => tokenize(phrase)))];
      const pool = index.bm25.search(terms, { limit: PHRASE_POOL, filter, requireAll: phraseTokens });
      const needles = phrases.map(phraseForm);
      // Copy what is needed before the first await: the index may change while files are read.
      const candidates = pool.map((hit) => {
        const note = index.notes.get(hit.id);
        return { id: hit.id, heads: note ? [note.name, note.title, ...note.aliases].map(phraseForm) : [] };
      });
      const checks = await mapLimit(candidates, 8, async (candidate) => {
        try {
          const text = await index.readText(candidate.id);
          // The name, the title, each alias and the text are checked one by one.
          // A phrase must not match across the seam between two of them.
          const haystacks = [phraseForm(text), ...candidate.heads];
          return needles.every((needle) => haystacks.some((haystack) => haystack.includes(needle)));
        } catch {
          return false;
        }
      });
      const passed = candidates.filter((_, i) => checks[i]).map((c) => c.id);
      verified = new Set(passed);
      keywordList = passed.slice(0, KEYWORD_LIMIT);
    }
  }

  let semantic = embeddings.status();
  /** @type {string[]|null} */
  let semanticList = null;
  /** @type {Map<string, number>} */
  const bestChunk = new Map();
  /** @type {string|undefined} */
  let notice;

  if (mode !== 'bm25') {
    let reason = unusableReason(semantic, embeddings.counts().embedded);
    /** @type {Float32Array|null} */
    let vector = null;
    if (reason === null) {
      vector = await embeddings.embedQuery(collapse(String(query).replace(/"/g, ' ')));
      if (!vector) {
        reason = embeddings.lastQueryError ?? 'the query could not be embedded';
        semantic = { status: 'unavailable', model: semantic.model, coverage: semantic.coverage, reason };
      }
    } else if (semantic.status === 'unavailable') {
      embeddings.maybeRetry();
    }
    if (vector) {
      const checked = verified;
      const semanticFilter = checked ? (/** @type {string} */ id) => checked.has(id) : filter;
      const hits = embeddings.search(vector, { limit: SEMANTIC_LIMIT, filter: semanticFilter });
      semanticList = hits.map((hit) => hit.id);
      for (const hit of hits) bestChunk.set(hit.id, hit.chunk);
    } else if (mode === 'semantic') {
      throw new VaultError('EMBEDDINGS_UNAVAILABLE', `Semantic search is unavailable (${reason}). Use mode "auto" or "keyword".`, { semantic });
    } else {
      notice = `Semantic search is unavailable (${reason}). Results are keyword-only.`;
    }
  }

  /** @type {string[][]} */
  const lists = [];
  if (keywordList) lists.push(keywordList);
  if (semanticList) lists.push(semanticList);
  const keywordSet = new Set(keywordList ?? []);
  const semanticSet = new Set(semanticList ?? []);
  const hits = rrf(lists).map((row) => {
    /** @type {string[]} */
    const matched = [];
    if (keywordSet.has(row.id)) matched.push('bm25');
    if (semanticSet.has(row.id)) matched.push('semantic');
    return { id: row.id, score: row.score, matched, chunk: bestChunk.has(row.id) ? /** @type {number} */ (bestChunk.get(row.id)) : null };
  });

  /** @type {'hybrid'|'bm25'|'semantic'} */
  const usedMode = mode === 'semantic' ? 'semantic' : keywordList && semanticList ? 'hybrid' : 'bm25';
  const result = { mode: usedMode, semantic, terms, variants, hits };
  return notice ? { ...result, notice } : result;
}

/**
 * Notes related to a note, by link structure and, when vectors exist, by meaning.
 * `filter` and `excludeLinked` apply before each list is cut to its top 50, so
 * that a note with many direct links still gets unlinked candidates.
 *
 * @param {{ index: import('../vault/index.js').VaultIndex, embeddings: import('./embeddings.js').EmbeddingStore }} ctx
 * @param {string} id
 * @param {{ filter?: (id: string) => boolean, excludeLinked?: boolean }} [options]
 * @returns {Promise<{ method: 'graph+semantic'|'graph', semantic: SemanticStatus,
 *                     hits: Array<{ id: string, score: number, cosine?: number, adamic_adar?: number, shared: string[], linked: string|null }>,
 *                     notice?: string }>}
 */
export async function relatedNotes(ctx, id, { filter, excludeLinked = false } = {}) {
  const { index, embeddings } = ctx;
  const graphScores = adamicAdar(index.graph, id);
  /** @param {string} other */
  const keep = (other) =>
    other !== id && index.notes.has(other) && (!filter || filter(other)) && !(excludeLinked && graphScores.get(other)?.linked);
  const graphList = [...graphScores.entries()]
    .filter(([other]) => keep(other))
    .sort((a, b) => b[1].score - a[1].score || byCodePoint(a[0], b[0]))
    .slice(0, RELATED_LIST)
    .map(([other]) => other);

  const semantic = embeddings.status();
  /** @type {string[]|null} */
  let semanticList = null;
  /** @type {Map<string, number>} */
  const cosine = new Map();
  /** @type {string|undefined} */
  let notice;
  let reason = unusableReason(semantic, embeddings.counts().embedded);
  if (reason === null) {
    const similar = embeddings.similar(id, { limit: RELATED_LIST, filter: keep });
    if (similar.length > 0) {
      semanticList = similar.map((hit) => hit.id);
      for (const hit of similar) cosine.set(hit.id, hit.score);
    } else if (!embeddings.noteVectors().has(id)) {
      reason = 'this note has no embedding yet';
    }
  } else if (semantic.status === 'unavailable') {
    embeddings.maybeRetry();
  }
  if (reason !== null) notice = `Semantic similarity is unavailable (${reason}). Results are based on links only.`;

  const lists = semanticList ? [graphList, semanticList] : [graphList];
  const hits = [];
  for (const row of rrf(lists)) {
    const graph = graphScores.get(row.id);
    const linked = graph ? graph.linked : null;
    /** @type {{ id: string, score: number, cosine?: number, adamic_adar?: number, shared: string[], linked: string|null }} */
    const hit = { id: row.id, score: row.score, shared: graph ? graph.shared.slice(0, 5) : [], linked };
    if (cosine.has(row.id)) hit.cosine = Math.round(/** @type {number} */ (cosine.get(row.id)) * 1000) / 1000;
    if (graph && graph.aa > 0) hit.adamic_adar = Math.round(graph.aa * 1000) / 1000;
    hits.push(hit);
  }
  const result = { method: /** @type {'graph+semantic'|'graph'} */ (semanticList ? 'graph+semantic' : 'graph'), semantic, hits };
  return notice ? { ...result, notice } : result;
}
