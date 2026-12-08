/**
 * Link resolution (links found in notes) and note reference resolution
 * (references given as tool arguments). Both use the same lookup tables.
 */

import path from 'node:path';
import { VaultError } from '../errors.js';
import { noteKey } from './paths.js';

const NON_ASCII_RE = /[^\x00-\x7f]/;

/** @param {string} s */
function lowerKey(s) {
  // normalize() is the slow part, and most names are plain ASCII.
  return (NON_ASCII_RE.test(s) ? s.normalize('NFC') : s).toLowerCase();
}

/** @param {string} a @param {string} b */
function byCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Adds `id` to the list of `key`. Every caller adds all entries of one id
 * to a map before it moves to the next id, so a repeat can only be the last
 * element. That keeps this constant-time for keys that many notes share.
 *
 * @param {Map<string, string[]>} map
 * @param {string} key
 * @param {string} id
 */
function push(map, key, id) {
  if (key === '') return;
  const list = map.get(key);
  if (list) {
    if (list[list.length - 1] !== id) list.push(id);
  } else map.set(key, [id]);
}

/**
 * @param {string} a folder path
 * @param {string} b folder path
 * @returns {number} number of leading path segments the two folders share
 */
function sharedSegments(a, b) {
  if (a === '' || b === '') return 0;
  const left = a.split('/');
  const right = b.split('/');
  let n = 0;
  while (n < left.length && n < right.length && left[n] === right[n]) n++;
  return n;
}

export class LinkResolver {
  /**
   * @param {Iterable<{ id: string, name: string, folder: string, aliases?: string[], title?: string }>} notes
   * @param {Set<string>} [attachments] vault-relative paths of non-Markdown files
   */
  constructor(notes, attachments = new Set()) {
    /** @type {Set<string>} */
    this.ids = new Set();
    /** @type {Map<string, string[]>} */
    this.byPath = new Map();
    /** @type {Map<string, string[]>} */
    this.byName = new Map();
    /** @type {Map<string, string[]>} */
    this.byAlias = new Map();
    /** @type {Map<string, string[]>} */
    this.byTitle = new Map();
    /** @type {Map<string, string>} id -> folder */
    this.folders = new Map();
    /** @type {Map<string, string>} id -> name key */
    this.nameKeys = new Map();
    /** @type {Map<string, string[]>|null} built on first use */
    this.bySuffix = null;
    /** @type {Set<string>} */
    this.attachmentKeys = new Set();
    /**
     * Results for plain wikilink targets, by target text. Many links share a target.
     * @type {Map<string, { candidates: string[]|null, status: 'self'|'attachment'|'unresolved'|null }>}
     */
    this.wikiCache = new Map();

    for (const note of notes) {
      const id = note.id;
      this.ids.add(id);
      this.folders.set(id, note.folder ?? '');
      push(this.byPath, noteKey(id), id);
      const nameKey = noteKey(note.name ?? '');
      this.nameKeys.set(id, nameKey);
      push(this.byName, nameKey, id);
      for (const alias of note.aliases ?? []) push(this.byAlias, noteKey(String(alias).trim()), id);
      if (typeof note.title === 'string') push(this.byTitle, noteKey(note.title.trim()), id);
    }
    for (const attachment of attachments ?? []) {
      const key = lowerKey(String(attachment).replace(/\\/g, '/'));
      this.attachmentKeys.add(key);
      const slash = key.lastIndexOf('/');
      if (slash !== -1) this.attachmentKeys.add(key.slice(slash + 1));
    }
  }

  /**
   * Notes whose path key ends with `/` + key.
   * @param {string} key
   * @returns {string[]}
   */
  suffixMatches(key) {
    if (!this.bySuffix) {
      this.bySuffix = new Map();
      for (const [pathKey, ids] of this.byPath) {
        let slash = pathKey.indexOf('/');
        while (slash !== -1) {
          const suffix = pathKey.slice(slash + 1);
          if (suffix.includes('/')) for (const id of ids) push(this.bySuffix, suffix, id);
          slash = pathKey.indexOf('/', slash + 1);
        }
      }
    }
    return this.bySuffix.get(key) ?? [];
  }

  /**
   * Tie-break for several candidates: same folder as the source, then the
   * folder that shares the longest leading path with the source folder, then
   * fewest path segments, shortest id, smallest id.
   * @param {string[]} candidates
   * @param {string} sourceFolder
   * @returns {string}
   */
  pick(candidates, sourceFolder) {
    if (candidates.length === 1) return candidates[0];
    let pool = candidates.filter((id) => this.folders.get(id) === sourceFolder);
    if (pool.length === 0) {
      pool = candidates;
      if (sourceFolder !== '') {
        let most = 0;
        /** @type {string[]} */
        let nearest = [];
        for (const id of candidates) {
          const shared = sharedSegments(this.folders.get(id) ?? '', sourceFolder);
          if (shared > most) {
            most = shared;
            nearest = [id];
          } else if (shared === most && most > 0) nearest.push(id);
        }
        if (nearest.length > 0) pool = nearest;
      }
    }
    let best = pool[0];
    let bestSegments = best.split('/').length;
    for (let i = 1; i < pool.length; i++) {
      const id = pool[i];
      const segments = id.split('/').length;
      if (
        segments < bestSegments ||
        (segments === bestSegments && (id.length < best.length || (id.length === best.length && id < best)))
      ) {
        best = id;
        bestSegments = segments;
      }
    }
    return best;
  }

  /**
   * Resolves a link found in a note (spec section 7.1).
   *
   * @param {{ kind?: 'wiki'|'md', target: string }} link
   * @param {string} sourceId id of the note that holds the link
   * @returns {{ to: string|null, status: 'note'|'self'|'attachment'|'unresolved', ambiguous: boolean }}
   */
  resolveLink(link, sourceId) {
    const raw = typeof link.target === 'string' ? link.target : String(link.target ?? '');
    const sourceFolder = this.folders.get(sourceId) ?? (sourceId.includes('/') ? sourceId.slice(0, sourceId.lastIndexOf('/')) : '');

    // Plain wikilinks do not depend on the source note until a tie has to be broken.
    // A target with a path can be relative to the source folder, so its cache key holds that folder.
    const cacheable = link.kind !== 'md';
    const cacheKey = raw.includes('/') || raw.includes('\\') ? `${sourceFolder}\n${raw}` : raw;
    if (cacheable) {
      const known = this.wikiCache.get(cacheKey);
      if (known) {
        if (known.candidates) {
          const to = this.pick(known.candidates, sourceFolder);
          return { to, status: to === sourceId ? 'self' : 'note', ambiguous: known.candidates.length > 1 };
        }
        if (known.status === 'self') return { to: sourceId, status: 'self', ambiguous: false };
        if (known.status) return { to: null, status: known.status, ambiguous: false };
      }
    }

    let target = raw.trim();
    if (target.includes('\\')) target = target.replace(/\\/g, '/');
    if (NON_ASCII_RE.test(target)) target = target.normalize('NFC');
    if (target.length >= 3 && target.slice(-3).toLowerCase() === '.md') target = target.slice(0, -3);
    if (target === '') {
      if (cacheable) this.wikiCache.set(cacheKey, { candidates: null, status: 'self' });
      return { to: sourceId, status: 'self', ambiguous: false };
    }
    const dotted = target.startsWith('./') || target.startsWith('../');
    const remember = cacheable && !dotted;

    /** @param {string[]} candidates */
    const done = (candidates) => {
      if (remember) this.wikiCache.set(cacheKey, { candidates, status: null });
      const to = this.pick(candidates, sourceFolder);
      return { to, status: /** @type {'note'|'self'} */ (to === sourceId ? 'self' : 'note'), ambiguous: candidates.length > 1 };
    };
    /** @param {string[]} keys */
    const fallback = (keys) => {
      /** @type {'attachment'|'unresolved'} */
      let status = 'unresolved';
      for (const key of keys) {
        const slash = key.lastIndexOf('/');
        if (this.attachmentKeys.has(key) || (slash !== -1 && this.attachmentKeys.has(key.slice(slash + 1)))) {
          status = 'attachment';
          break;
        }
      }
      if (remember) this.wikiCache.set(cacheKey, { candidates: null, status });
      return { to: null, status, ambiguous: false };
    };

    // Vault-absolute.
    if (target.startsWith('/')) {
      const key = lowerKey(target.replace(/^\/+/, ''));
      const exact = this.byPath.get(key);
      return exact ? done(exact) : fallback([key]);
    }

    const targetKey = lowerKey(target);

    // Relative to the folder of the source note.
    if (dotted || link.kind === 'md') {
      const joined = path.posix.normalize(sourceFolder === '' ? target : `${sourceFolder}/${target}`);
      const above = joined === '..' || joined.startsWith('../');
      if (!above) {
        const key = lowerKey(joined);
        const exact = this.byPath.get(key);
        if (exact) return done(exact);
        if (dotted) return fallback([key]);
      } else if (dotted) {
        return fallback([]);
      }
    }

    // Exact vault-relative path.
    const exact = this.byPath.get(targetKey);
    if (exact) return done(exact);

    const hasSlash = targetKey.includes('/');
    // A wikilink with a path, read from the folder of the source note ("[[Sub/Note]]" next to "Sub/").
    if (hasSlash && link.kind !== 'md' && sourceFolder !== '') {
      const near = this.byPath.get(lowerKey(`${sourceFolder}/${target}`));
      if (near) return done(near);
    }
    let candidates = hasSlash ? this.suffixMatches(targetKey) : (this.byName.get(targetKey) ?? []);
    if (candidates.length === 0 && !hasSlash) candidates = this.byAlias.get(targetKey) ?? [];
    if (candidates.length > 0) return done(candidates);
    return fallback([targetKey]);
  }

  /**
   * Cleans a reference given by a caller.
   * @param {string} ref
   * @param {boolean} [cut] remove everything from the first `|` or `#` (alias and subpath of a link)
   * @returns {string}
   */
  static cleanRef(ref, cut = true) {
    let s = String(ref).trim();
    const wrapped = /^!?\[\[([\s\S]*)\]\]$/.exec(s);
    if (wrapped) s = wrapped[1];
    if (cut) {
      const at = s.search(/[|#]/);
      if (at !== -1) s = s.slice(0, at);
    }
    s = s.trim().replace(/\\/g, '/');
    for (;;) {
      if (s.startsWith('./')) s = s.slice(2);
      else if (s.startsWith('/')) s = s.slice(1);
      else break;
    }
    return s.trim();
  }

  /**
   * One lookup of a cleaned reference.
   * @param {string} clean
   * @param {boolean} strict only a path or a file name, never an alias or a title
   * @returns {{ id: string }|{ candidates: string[] }|{ loose: string[] }|null}
   *   `loose`: strict mode found nothing, but these notes match by alias or title
   */
  lookupRef(clean, strict) {
    if (clean === '') return null;
    if (this.ids.has(clean)) return { id: clean };
    if (this.ids.has(`${clean}.md`)) return { id: `${clean}.md` };
    const key = noteKey(clean);
    /** @type {string[][]} */
    const steps = [this.byPath.get(key) ?? [], key.includes('/') ? this.suffixMatches(key) : (this.byName.get(key) ?? [])];
    if (!strict) steps.push(this.byAlias.get(key) ?? [], this.byTitle.get(key) ?? []);
    for (const candidates of steps) {
      if (candidates.length === 1) return { id: candidates[0] };
      if (candidates.length > 1) return { candidates };
    }
    if (strict) {
      const loose = [...new Set([...(this.byAlias.get(key) ?? []), ...(this.byTitle.get(key) ?? [])])];
      if (loose.length > 0) return { loose };
    }
    return null;
  }

  /**
   * Resolves a note reference from a tool argument (spec section 7.2): a path,
   * a bare name, an alias, a title or a `[[wikilink]]`. Never guesses between
   * several candidates.
   *
   * The whole reference is tried first, so a file name or a title that
   * contains `#` or `|` is found. Only when that finds nothing is the part
   * after the first `|` or `#` dropped, as in a link. In strict mode that cut
   * is made only for a reference written as `[[...]]`.
   *
   * @param {string} ref
   * @param {{ strict?: boolean }} [options] `strict`: accept a path or a unique file name only.
   *   Used by the write tools, so that a note cannot take over a write through an alias or a title.
   * @returns {string} note id
   * @throws {VaultError} NOTE_NOT_FOUND, AMBIGUOUS_NOTE, INVALID_PATH
   */
  resolveRef(ref, { strict = false } = {}) {
    if (typeof ref !== 'string') throw new VaultError('INVALID_PATH', 'Note reference must be a string');
    if (ref.includes('\0')) throw new VaultError('INVALID_PATH', 'Note reference contains a NUL character');
    if (ref.length > 512) throw new VaultError('INVALID_PATH', 'Note reference is longer than 512 characters');

    // An id is always accepted as written, even when it contains "#" or "|".
    const raw = ref.trim();
    if (this.ids.has(raw)) return raw;

    const whole = LinkResolver.cleanRef(ref, false);
    const clean = LinkResolver.cleanRef(ref);
    if (whole === '' && clean === '') throw new VaultError('INVALID_PATH', 'Note reference is empty');
    for (const form of [whole, clean]) {
      if (form.split('/').includes('..')) throw new VaultError('INVALID_PATH', 'Note reference must not contain ".." segments');
    }

    // A write target is cut like a link only when it was written as a link. "Issue #42" must
    // never end up as a write to the note "Issue".
    const wrapped = /^!?\[\[[\s\S]*\]\]$/.test(raw);
    const forms = whole === clean || (strict && !wrapped) ? [whole] : [whole, clean];
    /** @type {string[]} */
    let loose = [];
    for (const form of forms) {
      const found = this.lookupRef(form, strict);
      if (!found) continue;
      if ('id' in found) return found.id;
      if ('loose' in found) {
        loose = found.loose;
        break;
      }
      const shown = form.length > 120 ? `${form.slice(0, 120)}...` : form;
      const sorted = [...found.candidates].sort(byCodePoint);
      throw new VaultError('AMBIGUOUS_NOTE', `"${shown}" matches ${sorted.length} notes. Call the tool again with one of the paths in "candidates".`, {
        candidates: sorted.slice(0, 10),
      });
    }
    const shown = whole.length > 120 ? `${whole.slice(0, 120)}...` : whole;
    if (loose.length > 0) {
      const sorted = [...new Set(loose)].sort(byCodePoint);
      throw new VaultError(
        'NOTE_NOT_FOUND',
        `No note has the path or file name "${shown}". Write tools do not accept an alias or a title. Use the exact path of the note you mean.`,
        { suggestions: sorted.slice(0, 10) },
      );
    }
    throw new VaultError('NOTE_NOT_FOUND', `No note matches "${shown}".`, { suggestions: this.suggest(ref) });
  }

  /**
   * Ids that the reference may have meant, for a NOTE_NOT_FOUND answer. Candidates are the file
   * names, aliases and titles, compared lower case, NFC and without ".md". One pass over the notes.
   * Order: exact match of another kind, the reference is a prefix, the reference is a substring,
   * the reference holds the whole name or all of its words appear, then small edit distance.
   * Inside a group the name closest in length comes first, then the id.
   *
   * @param {string} ref
   * @param {number} [max]
   * @returns {string[]}
   */
  suggest(ref, max = 5) {
    const clean = LinkResolver.cleanRef(String(ref ?? ''));
    const slash = clean.lastIndexOf('/');
    const key = noteKey(slash === -1 ? clean : clean.slice(slash + 1)).trim();
    if (key === '') return [];
    const tokens = key.split(/[^\p{L}\p{N}]+/u).filter((t) => t !== '');
    const allowed = Math.max(2, Math.floor(key.length / 4));
    /** @type {Map<string, { tier: number, diff: number }>} best match per id */
    const best = new Map();
    /**
     * @param {string} id
     * @param {string} candidate
     */
    const consider = (id, candidate) => {
      if (candidate === '') return;
      let tier = 5;
      if (candidate === key) tier = 0;
      else if (candidate.startsWith(key)) tier = 1;
      else if (candidate.includes(key)) tier = 2;
      else if ((candidate.length >= 3 && key.includes(candidate)) || (tokens.length > 1 && tokens.every((t) => candidate.includes(t)))) tier = 3;
      else if (Math.abs(candidate.length - key.length) <= allowed && editDistance(candidate, key, allowed) <= allowed) tier = 4;
      if (tier === 5) return;
      const diff = Math.abs(candidate.length - key.length);
      const known = best.get(id);
      if (!known || tier < known.tier || (tier === known.tier && diff < known.diff)) best.set(id, { tier, diff });
    };
    for (const [id, nameKey] of this.nameKeys) consider(id, nameKey);
    for (const [aliasKey, ids] of this.byAlias) for (const id of ids) consider(id, aliasKey);
    for (const [titleKey, ids] of this.byTitle) for (const id of ids) consider(id, titleKey);
    return [...best.entries()]
      .sort((a, b) => a[1].tier - b[1].tier || a[1].diff - b[1].diff || byCodePoint(a[0], b[0]))
      .slice(0, max)
      .map(([id]) => id);
  }
}

/**
 * Damerau-Levenshtein distance (adjacent transpositions count once), cut off
 * as soon as every cell of a row passes `limit`.
 *
 * @param {string} a
 * @param {string} b
 * @param {number} limit
 * @returns {number} the distance, or a number above `limit` when it is larger
 */
export function editDistance(a, b, limit) {
  const n = a.length;
  const m = b.length;
  if (Math.abs(n - m) > limit) return limit + 1;
  let prev2 = new Array(m + 1).fill(0);
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const row = new Array(m + 1);
    row[0] = i;
    let min = row[0];
    for (let j = 1; j <= m; j++) {
      const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
      let value = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && a.charCodeAt(i - 1) === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === b.charCodeAt(j - 1)) {
        value = Math.min(value, prev2[j - 2] + 1);
      }
      row[j] = value;
      if (value < min) min = value;
    }
    if (min > limit) return limit + 1;
    prev2 = prev;
    prev = row;
  }
  return prev[m];
}
