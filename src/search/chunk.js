/**
 * Splits a note body into chunks for embedding. Chunks are identified by a
 * hash of the text that is embedded, so an unchanged chunk is never embedded
 * twice, whatever happens to the file name or the model.
 */

import { sha256Hex } from '../util/fsx.js';
import { findFences } from '../vault/parser.js';

/** @typedef {{ hash: string, start: number, end: number, heading: string|null }} Chunk */

export const CHUNK = Object.freeze({ target: 1200, max: 1800, minHeadingSplit: 300, minChars: 20, maxPerNote: 12 });
/** Longest title or heading that is put in front of a chunk. */
const HEAD_MAX = 300;

/**
 * The text that is embedded for one chunk.
 *
 * @param {string} text full file text
 * @param {{ title: string, aliases?: string[], tags?: string[] }} note
 * @param {{ start: number, end: number, heading: string|null }} chunk
 * @returns {string}
 */
export function chunkText(text, note, chunk) {
  // A title or heading of any length would otherwise be repeated in front of every chunk.
  const title = String(note.title ?? '').slice(0, HEAD_MAX);
  if (chunk.end <= chunk.start) {
    const names = [title, ...(note.aliases ?? []).slice(0, 20), ...(note.tags ?? []).slice(0, 50)];
    return names.filter((s) => typeof s === 'string' && s !== '').join('\n').trim();
  }
  return `${title}\n${(chunk.heading ?? '').slice(0, HEAD_MAX)}\n${text.slice(chunk.start, chunk.end)}`.trim();
}

/**
 * @param {string} text full file text
 * @param {{ title: string, aliases: string[], tags: string[], headings: Array<{ level: number, text: string, line: number }>,
 *           bodyOffset: number }} parsed
 * @returns {Chunk[]} offsets are into `text`
 */
export function chunkNote(text, parsed) {
  const bodyOffset = parsed.bodyOffset ?? 0;
  /** @param {number} start @param {number} end @param {string|null} heading */
  const make = (start, end, heading) => {
    const chunk = { hash: '', start, end, heading };
    chunk.hash = sha256Hex(chunkText(text, parsed, chunk), 24);
    return chunk;
  };
  if (text.slice(bodyOffset).trim() === '') return [make(bodyOffset, bodyOffset, null)];

  // Headings by line number. Lines are counted from the start of the file.
  /** @type {Map<number, { level: number, text: string }>} */
  const headingAt = new Map();
  for (const h of parsed.headings ?? []) headingAt.set(h.line, h);
  let line = 1;
  for (let i = text.indexOf('\n'); i !== -1 && i < bodyOffset; i = text.indexOf('\n', i + 1)) line++;

  const fences = findFences(text.slice(bodyOffset)).map(([s, e]) => [s + bodyOffset, e + bodyOffset]);
  let fenceIndex = 0;

  // 1. Blocks: split at blank lines, a heading starts a block, a fence is one block.
  /** @type {Array<{ start: number, end: number, level: number, heading: string|null }>} */
  const blocks = [];
  /** @type {{ start: number, end: number, level: number, heading: string|null }|null} */
  let current = null;
  /** @type {string|null} */
  let lastHeading = null;
  const flush = () => {
    if (current) blocks.push(current);
    current = null;
  };
  let pos = bodyOffset;
  while (pos < text.length) {
    let end = text.indexOf('\n', pos);
    const lineEnd = end === -1 ? text.length : end;
    const next = end === -1 ? text.length : end + 1;

    while (fenceIndex < fences.length && fences[fenceIndex][1] <= pos) fenceIndex++;
    const fence = fenceIndex < fences.length && fences[fenceIndex][0] <= pos ? fences[fenceIndex] : null;
    if (fence) {
      // A fenced code block is always one block of its own.
      if (fence[0] === pos) {
        flush();
        current = { start: pos, end: lineEnd, level: 0, heading: lastHeading };
      } else if (current) current.end = lineEnd;
      if (lineEnd >= fence[1]) flush();
    } else {
      const heading = headingAt.get(line);
      let isBlank = true;
      for (let i = pos; i < lineEnd; i++) {
        const c = text.charCodeAt(i);
        if (c !== 32 && c !== 9 && c !== 13) {
          isBlank = false;
          break;
        }
      }
      if (isBlank) flush();
      else if (heading) {
        flush();
        lastHeading = heading.text;
        current = { start: pos, end: lineEnd, level: heading.level, heading: heading.text };
      } else if (current) current.end = lineEnd;
      else current = { start: pos, end: lineEnd, level: 0, heading: lastHeading };
    }
    pos = next;
    line++;
  }
  flush();

  // 3. (before packing) split a block that is longer than the hard limit at white space.
  /** @type {typeof blocks} */
  const pieces = [];
  for (const block of blocks) {
    let start = block.start;
    let level = block.level;
    while (block.end - start > CHUNK.max) {
      let cut = -1;
      for (let i = start + CHUNK.max; i > start + Math.floor(CHUNK.max / 2); i--) {
        const c = text.charCodeAt(i);
        if (c === 32 || c === 10 || c === 9 || c === 13) {
          cut = i;
          break;
        }
      }
      if (cut === -1) cut = start + CHUNK.max;
      // Never cut a surrogate pair in half.
      const code = text.charCodeAt(cut);
      if (code >= 0xdc00 && code <= 0xdfff) cut--;
      pieces.push({ start, end: cut, level, heading: block.heading });
      level = 0;
      start = cut;
    }
    pieces.push({ start, end: block.end, level, heading: block.heading });
  }

  // 2. Pack blocks greedily.
  /** @type {Array<{ start: number, end: number, heading: string|null }>} */
  const packed = [];
  /** @type {{ start: number, end: number, heading: string|null }|null} */
  let open = null;
  for (const piece of pieces) {
    if (open) {
      const size = open.end - open.start;
      const wouldPass = piece.end - open.start > CHUNK.target;
      const majorHeading = (piece.level === 1 || piece.level === 2) && size >= CHUNK.minHeadingSplit;
      if (wouldPass || majorHeading) {
        packed.push(open);
        open = null;
      }
    }
    if (open) open.end = piece.end;
    else open = { start: piece.start, end: piece.end, heading: piece.heading };
  }
  if (open) packed.push(open);

  // 4. Drop tiny chunks unless nothing would be left. 5. Cap the count.
  const substantial = packed.filter((c) => text.slice(c.start, c.end).replace(/\s+/g, '').length >= CHUNK.minChars);
  const kept = (substantial.length > 0 ? substantial : packed).slice(0, CHUNK.maxPerNote);
  if (kept.length === 0) return [make(bodyOffset, bodyOffset, null)];
  return kept.map((c) => make(c.start, c.end, c.heading));
}
