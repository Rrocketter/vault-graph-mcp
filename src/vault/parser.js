/**
 * Note parser: masking of non-prose spans, headings, links, tags, sections.
 *
 * Everything here is linear in the input size, and the lists a note can
 * produce (links, aliases, tags) are capped. Patterns avoid nested
 * quantifiers over overlapping classes, and very long lines are skipped for
 * link and tag extraction.
 */

import { parseFrontmatter } from './frontmatter.js';

/** @typedef {{ level: number, text: string, line: number }} Heading */
/**
 * @typedef {Object} RawLink
 * @property {'wiki'|'md'} kind
 * @property {string} target
 * @property {string|null} heading
 * @property {string|null} block
 * @property {string|null} alias
 * @property {boolean} embed
 * @property {number} line
 */
/**
 * @typedef {Object} ParsedNote
 * @property {string} id
 * @property {string} name
 * @property {string} folder
 * @property {string} title
 * @property {string[]} aliases
 * @property {string[]} tags
 * @property {Record<string, unknown>} frontmatter
 * @property {string[]} fmWarnings
 * @property {Heading[]} headings
 * @property {RawLink[]} links
 * @property {number} linksDropped links left out because the note has more than the per-note limit
 * @property {number} wordCount
 * @property {number} bodyOffset
 * @property {{ name: string, headings: string, tags: string, body: string }} fields
 */

export const MAX_LINE_LENGTH = 20000;
/** Per-note limits. What is over a limit is left out of the index. */
export const MAX_LINKS_PER_NOTE = 5000;
export const MAX_ALIASES = 200;
export const MAX_ALIAS_LENGTH = 200;
export const MAX_TAGS = 500;
const FM_LINK_DEPTH = 6;

const FENCE_OPEN_RE = /^(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^(`{3,}|~{3,})[ \t]*$/;
const SPECIAL_RE = /`+|<!--|%%/g;
const HEADING_MARK_RE = /^ {0,3}#{1,6}[ \t]/;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*)$/;
const WIKILINK_RE = /(!?)\[\[([^[\]\n]+)\]\]/g;
const MDLINK_RE = /(!?)\[([^[\]\n]*)\]\(([^()\n]*(?:\([^()\n]*\)[^()\n]*)*)\)/g;
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
// Not a tag: "#" after a word character, "/", "#" or "&" (URLs, entities), after a backslash
// (escaped), or after '"', "=" or ":" (HTML attributes and CSS colours).
const TAG_RE = /(?<![\p{L}\p{N}\p{M}_/#&\\"=:])#([\p{L}\p{N}\p{M}_/-]+)/gu;
const TAG_VALID_RE = /^[\p{L}\p{N}\p{M}_/-]+$/u;
const ALL_DIGITS_RE = /^\p{N}+$/u;

/** @param {string} s */
function blank(s) {
  return s.replace(/[^\n]/g, ' ');
}

/**
 * Ranges of fenced code blocks, fence lines included.
 * @param {string} text
 * @returns {Array<[number, number]>} [start, end) offsets, in order
 */
export function findFences(text) {
  /** @type {Array<[number, number]>} */
  const ranges = [];
  if (!text.includes('```') && !text.includes('~~~')) return ranges;
  let pos = 0;
  /** @type {{ ch: string, len: number, start: number, quoted: boolean }|null} */
  let open = null;
  while (pos <= text.length) {
    let end = text.indexOf('\n', pos);
    if (end === -1) end = text.length;
    // Container prefix: indentation and blockquote markers. A fence inside a
    // list item or a callout is indented or prefixed with ">".
    let i = pos;
    let quoted = false;
    while (i < end) {
      const c = text[i];
      if (c === ' ' || c === '\t') i++;
      else if (c === '>') {
        quoted = true;
        i++;
      } else break;
    }
    if (open && open.quoted && !quoted) {
      // The blockquote ended, and the fence with it.
      ranges.push([open.start, Math.max(open.start, pos - 1)]);
      open = null;
    }
    if (!open && i < end) {
      // An opening fence may follow a list marker: "- ```js".
      let j = i;
      const c = text[j];
      if (c === '-' || c === '*' || c === '+') j++;
      else {
        while (j < end && j - i < 9 && text[j] >= '0' && text[j] <= '9') j++;
        if (j > i && (text[j] === '.' || text[j] === ')')) j++;
        else j = i;
      }
      if (j > i && j < end && (text[j] === ' ' || text[j] === '\t')) {
        while (j < end && (text[j] === ' ' || text[j] === '\t')) j++;
        const next = text[j];
        if (next === '`' || next === '~') i = j;
      }
    }
    const ch = text[i];
    if ((ch === '`' || ch === '~') && end - pos <= MAX_LINE_LENGTH) {
      let line = text.slice(i, end);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (open) {
        const m = FENCE_CLOSE_RE.exec(line);
        if (m && m[1][0] === open.ch && m[1].length >= open.len) {
          ranges.push([open.start, end]);
          open = null;
        }
      } else {
        const m = FENCE_OPEN_RE.exec(line);
        if (m && !(m[1][0] === '`' && m[2].includes('`'))) open = { ch: m[1][0], len: m[1].length, start: pos, quoted };
      }
    }
    if (end === text.length) break;
    pos = end + 1;
  }
  if (open) ranges.push([open.start, text.length]);
  return ranges;
}

/**
 * Replaces code fences, inline code, HTML comments and `%%` comments with
 * spaces. Newlines are kept, so offsets and line numbers stay valid.
 *
 * @param {string} text
 * @returns {string} string of the same length
 */
export function maskNonProse(text) {
  if (typeof text !== 'string' || text === '') return '';
  const fences = findFences(text);
  /** @type {Array<[number, number]>} */
  const ranges = fences.slice();

  if (text.includes('`') || text.includes('<!--') || text.includes('%%')) {
    let fenceIndex = 0;
    let htmlDead = false;
    let lineStart = -1;
    let lineEnd = -1;
    /** @type {Set<number>} backtick run lengths with no closing run on the current line */
    let failed = new Set();
    SPECIAL_RE.lastIndex = 0;
    let m;
    while ((m = SPECIAL_RE.exec(text)) !== null) {
      const at = m.index;
      while (fenceIndex < fences.length && fences[fenceIndex][1] <= at) fenceIndex++;
      if (fenceIndex < fences.length && fences[fenceIndex][0] <= at) {
        SPECIAL_RE.lastIndex = fences[fenceIndex][1];
        continue;
      }
      const token = m[0];
      if (token === '<!--') {
        if (htmlDead) continue;
        const close = text.indexOf('-->', at + 4);
        if (close === -1) {
          htmlDead = true;
          continue;
        }
        ranges.push([at, close + 3]);
        SPECIAL_RE.lastIndex = close + 3;
      } else if (token === '%%') {
        const close = text.indexOf('%%', at + 2);
        if (close === -1) {
          ranges.push([at, text.length]);
          break;
        }
        ranges.push([at, close + 2]);
        SPECIAL_RE.lastIndex = close + 2;
      } else {
        if (at >= lineEnd) {
          lineStart = text.lastIndexOf('\n', at) + 1;
          lineEnd = text.indexOf('\n', at);
          if (lineEnd === -1) lineEnd = text.length;
          failed = new Set();
        }
        const n = token.length;
        if (lineEnd - lineStart > MAX_LINE_LENGTH || failed.has(n)) continue;
        let scan = at + n;
        let found = -1;
        while (scan < lineEnd) {
          const tick = text.indexOf('`', scan);
          if (tick === -1 || tick >= lineEnd) break;
          let stop = tick;
          while (stop < lineEnd && text[stop] === '`') stop++;
          if (stop - tick === n) {
            found = stop;
            break;
          }
          scan = stop;
        }
        if (found === -1) {
          failed.add(n);
          continue;
        }
        ranges.push([at, found]);
        SPECIAL_RE.lastIndex = found;
      }
    }
  }

  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0]);
  let out = '';
  let prev = 0;
  for (const [start, end] of ranges) {
    if (end <= prev) continue;
    const from = Math.max(start, prev);
    out += text.slice(prev, from) + blank(text.slice(from, end));
    prev = end;
  }
  return out + text.slice(prev);
}

/**
 * Normalises a tag: no `#`, lower case, NFC, letters, digits, `_`, `-`, `/`,
 * with at least one character that is not a digit.
 *
 * @param {unknown} raw
 * @returns {string|null} null when the tag is not valid
 */
export function normalizeTag(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  let tag = String(raw);
  if (tag.length > 400) return null;
  tag = tag.trim();
  if (tag.startsWith('#')) tag = tag.slice(1);
  tag = tag.normalize('NFC').toLowerCase().replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '');
  if (tag === '' || tag.length > 200) return null;
  if (!TAG_VALID_RE.test(tag)) return null;
  const core = tag.replace(/[/_-]/g, '');
  if (core === '') return null;
  // "#2031" and "#1/2" are numbers, not tags. "#2031-03" and "#y2031" are tags.
  if (ALL_DIGITS_RE.test(core) && !/[_-]/.test(tag)) return null;
  return tag;
}

/**
 * Case-insensitive lookup of a top-level frontmatter key.
 * @param {Record<string, unknown>} data
 * @param {string[]} names lower case names, in order of preference
 * @returns {unknown}
 */
function fmGet(data, names) {
  for (const name of names) {
    if (Object.hasOwn(data, name)) return data[name];
  }
  for (const key of Object.keys(data)) {
    if (names.includes(key.toLowerCase())) return data[key];
  }
  return undefined;
}

/**
 * @param {unknown} value
 * @param {RegExp} splitter used when the value is a single string
 * @returns {string[]}
 */
function toStringList(value, splitter) {
  if (value === null || value === undefined) return [];
  const items = Array.isArray(value) ? value : typeof value === 'string' ? value.split(splitter) : [value];
  const out = [];
  for (const item of items) {
    if (typeof item !== 'string' && typeof item !== 'number') continue;
    const s = String(item).trim();
    if (s !== '') out.push(s);
  }
  return out;
}

/**
 * Shared scan: frontmatter, masked text, headings with offsets.
 * @param {string} text
 */
function scan(text) {
  const fm = parseFrontmatter(text);
  const bodyOffset = fm.bodyOffset;
  const masked = (bodyOffset > 0 ? blank(text.slice(0, bodyOffset)) : '') + maskNonProse(text.slice(bodyOffset));

  /** @type {Array<Heading & { offset: number }>} */
  const headings = [];
  /** @type {Array<[number, number]>} */
  const longLines = [];
  let pos = bodyOffset;
  let line = fm.bodyLine;
  while (pos <= masked.length) {
    let end = masked.indexOf('\n', pos);
    if (end === -1) end = masked.length;
    if (end - pos > MAX_LINE_LENGTH) {
      longLines.push([pos, end]);
    } else if (end > pos) {
      let i = pos;
      while (i < end && i - pos < 3 && masked[i] === ' ') i++;
      if (masked[i] === '#' && HEADING_MARK_RE.test(masked.slice(pos, Math.min(end, pos + 12)))) {
        let original = text.slice(pos, end);
        if (original.endsWith('\r')) original = original.slice(0, -1);
        const m = HEADING_RE.exec(original);
        if (m) {
          let title = m[2].trim();
          // Optional closing sequence: " ##".
          let stop = title.length;
          while (stop > 0 && title[stop - 1] === '#') stop--;
          if (stop === 0) title = '';
          else if (stop < title.length && (title[stop - 1] === ' ' || title[stop - 1] === '\t')) title = title.slice(0, stop).trim();
          if (title !== '') headings.push({ level: m[1].length, text: title, line, offset: pos });
        }
      }
    }
    if (end === masked.length) break;
    pos = end + 1;
    line++;
  }
  return { fm, bodyOffset, masked, headings, longLines };
}

/** @param {string} s */
function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/**
 * Splits the inside of a `[[...]]` link.
 * @param {string} inner
 * @returns {{ target: string, heading: string|null, block: string|null, alias: string|null }|null} null for an empty link
 */
function splitWikiInner(inner) {
  /** @type {string|null} */
  let alias = null;
  const pipe = inner.indexOf('|');
  if (pipe !== -1) {
    alias = inner.slice(pipe + 1).trim() || null;
    inner = inner.slice(0, pipe > 0 && inner[pipe - 1] === '\\' ? pipe - 1 : pipe);
  }
  /** @type {string|null} */
  let heading = null;
  /** @type {string|null} */
  let block = null;
  const hash = inner.indexOf('#');
  let target = inner;
  if (hash !== -1) {
    target = inner.slice(0, hash);
    const sub = inner.slice(hash + 1).trim();
    if (sub.startsWith('^')) block = sub.slice(1).trim() || null;
    else heading = sub || null;
  }
  target = target.trim();
  if (target === '' && heading === null && block === null) return null;
  return { target, heading, block, alias };
}

/**
 * Wikilinks in frontmatter string values, such as `up: "[[Parent]]"`. The
 * frontmatter reader also returns an unquoted `[[Parent]]` as a string, so
 * that form is collected too.
 *
 * @param {unknown} value parsed frontmatter value
 * @param {string} fmText the frontmatter block as written, used to find the line of each link
 * @param {Array<RawLink & { at: number }>} out
 * @param {{ from: number }} state search position in `fmText`
 * @param {number} depth
 */
function collectFrontmatterLinks(value, fmText, out, state, depth) {
  if (out.length > MAX_LINKS_PER_NOTE) return;
  if (typeof value === 'string') {
    if (!value.includes('[[') || value.length > MAX_LINE_LENGTH) return;
    const re = new RegExp(WIKILINK_RE.source, 'g');
    let m;
    while ((m = re.exec(value)) !== null) {
      const parts = splitWikiInner(m[2]);
      if (!parts) continue;
      let at = fmText.indexOf(m[0], state.from);
      if (at === -1) at = fmText.indexOf(m[0]);
      if (at === -1) at = Math.min(state.from, Math.max(0, fmText.length - 1));
      else state.from = at + m[0].length;
      out.push({ kind: 'wiki', ...parts, embed: false, line: 0, at });
    }
    return;
  }
  if (depth >= FM_LINK_DEPTH || value === null || typeof value !== 'object') return;
  for (const item of Array.isArray(value) ? value : Object.values(value)) collectFrontmatterLinks(item, fmText, out, state, depth + 1);
}

/**
 * Parses one note.
 *
 * @param {string} text full file text, BOM already stripped
 * @param {string} id vault-relative POSIX path including `.md`
 * @param {{ maxLinks?: number }} [options] `maxLinks`: per-note link limit (default MAX_LINKS_PER_NOTE)
 * @returns {ParsedNote} never throws
 */
export function parseNote(text, id, options = {}) {
  const maxLinks = Number.isInteger(options.maxLinks) && /** @type {number} */ (options.maxLinks) >= 0 ? /** @type {number} */ (options.maxLinks) : MAX_LINKS_PER_NOTE;
  const slash = id.lastIndexOf('/');
  const base = slash === -1 ? id : id.slice(slash + 1);
  const name = base.toLowerCase().endsWith('.md') ? base.slice(0, -3) : base;
  const folder = slash === -1 ? '' : id.slice(0, slash);
  try {
    return parseNoteInner(typeof text === 'string' ? text : '', id, name, folder, maxLinks);
  } catch {
    return {
      id,
      name,
      folder,
      title: name,
      aliases: [],
      tags: [],
      frontmatter: {},
      fmWarnings: ['note could not be parsed'],
      headings: [],
      links: [],
      linksDropped: 0,
      wordCount: 0,
      bodyOffset: 0,
      fields: { name, headings: '', tags: '', body: '' },
    };
  }
}

/**
 * @param {string} text
 * @param {string} id
 * @param {string} name
 * @param {string} folder
 * @param {number} maxLinks
 * @returns {ParsedNote}
 */
function parseNoteInner(text, id, name, folder, maxLinks) {
  const { fm, bodyOffset, masked, headings: found, longLines } = scan(text);

  // Lines over the limit are left out of link and tag extraction.
  let prose = masked;
  if (longLines.length > 0) {
    let out = '';
    let prev = 0;
    for (const [start, end] of longLines) {
      out += masked.slice(prev, start) + ' '.repeat(end - start);
      prev = end;
    }
    prose = out + masked.slice(prev);
  }

  /** @type {Array<RawLink & { at: number }>} */
  const links = [];
  /** @type {Array<[number, number]>} spans hidden from tag extraction */
  const hidden = [];

  // Links in properties come first: the frontmatter block is before the body.
  if (bodyOffset > 0 && fm.data && typeof fm.data === 'object') {
    const fmText = text.slice(0, bodyOffset);
    if (fmText.includes('[[')) collectFrontmatterLinks(fm.data, fmText, links, { from: 0 }, 0);
  }

  if (prose.includes('[[')) {
    WIKILINK_RE.lastIndex = 0;
    let m;
    while ((m = WIKILINK_RE.exec(prose)) !== null) {
      hidden.push([m.index, m.index + m[0].length]);
      const parts = splitWikiInner(m[2]);
      if (!parts) continue;
      links.push({ kind: 'wiki', ...parts, embed: m[1] === '!', line: 0, at: m.index });
    }
  }

  if (prose.includes('](')) {
    MDLINK_RE.lastIndex = 0;
    let m;
    while ((m = MDLINK_RE.exec(prose)) !== null) {
      const destStart = m.index + m[0].length - m[3].length - 2;
      hidden.push([destStart, m.index + m[0].length]);
      let dest = m[3].trim();
      if (dest.startsWith('<')) {
        const close = dest.indexOf('>');
        if (close === -1) continue;
        const rest = dest.slice(close + 1).trim();
        if (rest !== '' && !/^(?:"[^"]*"|'[^']*'|\([^()]*\))$/.test(rest)) continue;
        dest = dest.slice(1, close);
      } else {
        const space = dest.search(/[ \t]/);
        if (space !== -1) {
          const rest = dest.slice(space).trim();
          if (rest !== '' && !/^(?:"[^"]*"|'[^']*'|\([^()]*\))$/.test(rest)) continue;
          dest = dest.slice(0, space);
        }
      }
      if (dest === '' || SCHEME_RE.test(dest) || dest.startsWith('#') || dest.startsWith('//')) continue;
      /** @type {string|null} */
      let heading = null;
      /** @type {string|null} */
      let block = null;
      const hash = dest.indexOf('#');
      if (hash !== -1) {
        const fragment = safeDecode(dest.slice(hash + 1)).trim();
        dest = dest.slice(0, hash);
        if (fragment.startsWith('^')) block = fragment.slice(1) || null;
        else heading = fragment || null;
      }
      const query = dest.indexOf('?');
      if (query !== -1) dest = dest.slice(0, query);
      const target = safeDecode(dest);
      if (!target.toLowerCase().endsWith('.md')) continue;
      links.push({ kind: 'md', target, heading, block, alias: m[2].trim() || null, embed: m[1] === '!', line: 0, at: m.index });
    }
  }

  // Line numbers, in one forward pass.
  links.sort((a, b) => a.at - b.at);
  const linksDropped = Math.max(0, links.length - maxLinks);
  if (linksDropped > 0) links.length = maxLinks;
  let line = 1;
  let cursor = 0;
  /** @type {RawLink[]} */
  const rawLinks = [];
  for (const link of links) {
    let nl = prose.indexOf('\n', cursor);
    while (nl !== -1 && nl < link.at) {
      line++;
      cursor = nl + 1;
      nl = prose.indexOf('\n', cursor);
    }
    rawLinks.push({
      kind: link.kind,
      target: link.target,
      heading: link.heading,
      block: link.block,
      alias: link.alias,
      embed: link.embed,
      line,
    });
  }

  // Inline tags: link syntax is hidden first so that "[[Note#Heading]]" yields no tag.
  const tagSet = new Set();
  if (prose.includes('#')) {
    let tagText = prose;
    if (hidden.length > 0) {
      hidden.sort((a, b) => a[0] - b[0]);
      let out = '';
      let prev = 0;
      for (const [start, end] of hidden) {
        if (end <= prev) continue;
        const from = Math.max(start, prev);
        out += prose.slice(prev, from) + ' '.repeat(end - from);
        prev = end;
      }
      tagText = out + prose.slice(prev);
    }
    TAG_RE.lastIndex = 0;
    let m;
    while (tagSet.size < MAX_TAGS && (m = TAG_RE.exec(tagText)) !== null) {
      const tag = normalizeTag(m[1]);
      if (tag) tagSet.add(tag);
    }
  }

  const data = fm.data;
  for (const raw of toStringList(fmGet(data, ['tags', 'tag']), /[,\s]+/)) {
    if (tagSet.size >= MAX_TAGS) break;
    const tag = normalizeTag(raw);
    if (tag) tagSet.add(tag);
  }
  const tags = [...tagSet].sort();

  /** @type {string[]} */
  const aliases = [];
  const aliasSeen = new Set();
  for (const alias of toStringList(fmGet(data, ['aliases', 'alias']), /,/)) {
    if (aliases.length >= MAX_ALIASES) break;
    if (alias.length > MAX_ALIAS_LENGTH || aliasSeen.has(alias)) continue;
    aliasSeen.add(alias);
    aliases.push(alias);
  }

  const headings = found.map(({ level, text: t, line: l }) => ({ level, text: t, line: l }));
  const fmTitle = fmGet(data, ['title']);
  const firstH1 = headings.find((h) => h.level === 1);
  const title = typeof fmTitle === 'string' && fmTitle.trim() !== '' ? fmTitle.trim() : firstH1 ? firstH1.text : name;

  const body = text.slice(bodyOffset);
  const words = body.match(/\S+/g);
  const nameField = [name, title !== name ? title : '', ...aliases].filter((s) => s !== '').join('\n');

  return {
    id,
    name,
    folder,
    title,
    aliases,
    tags,
    frontmatter: data,
    fmWarnings: fm.warnings,
    headings,
    links: rawLinks,
    linksDropped,
    wordCount: words ? words.length : 0,
    bodyOffset,
    fields: {
      name: nameField,
      headings: headings.map((h) => h.text).join('\n'),
      tags: tags.join(' '),
      body,
    },
  };
}

/** @param {string} s */
function headingKey(s) {
  return String(s).replace(/^[#\s]+/, '').trim().normalize('NFC').toLowerCase();
}

/**
 * Finds the section that starts at a heading. A section runs to the next
 * heading of the same or a higher level, or to the end of the text.
 *
 * @param {string} text full file text
 * @param {string} heading heading text, matched trimmed and case-insensitively. Leading `#` is ignored
 * @returns {{ start: number, end: number, heading: Heading } | null} offsets into `text`
 */
export function findSection(text, heading) {
  if (typeof text !== 'string' || typeof heading !== 'string') return null;
  const want = headingKey(heading);
  if (want === '') return null;
  let headings;
  try {
    headings = scan(text).headings;
  } catch {
    return null;
  }
  const index = headings.findIndex((h) => headingKey(h.text) === want);
  if (index === -1) return null;
  const found = headings[index];
  let end = text.length;
  for (let i = index + 1; i < headings.length; i++) {
    if (headings[i].level <= found.level) {
      end = headings[i].offset;
      break;
    }
  }
  return { start: found.offset, end, heading: { level: found.level, text: found.text, line: found.line } };
}

/**
 * Headings of a text with their offsets. Used by the read tools.
 * @param {string} text
 * @returns {Array<Heading & { offset: number }>}
 */
export function listHeadings(text) {
  try {
    return scan(text).headings;
  } catch {
    return [];
  }
}
