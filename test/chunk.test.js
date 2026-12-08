// @ts-check
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import { CHUNK, chunkNote, chunkText } from '../src/search/chunk.js';
import { parseNote } from '../src/vault/parser.js';
import { FIXTURE_VAULT, largeNoteText } from './helpers.js';
import { ALL_IDS, ID } from './fixture-facts.js';

/**
 * @param {string} text
 * @param {string} [id]
 */
function chunksOf(text, id = 'Dir/Note.md') {
  const parsed = parseNote(text, id);
  return { parsed, chunks: chunkNote(text, parsed) };
}

/** @param {number} n @param {string} [word] */
const paragraph = (n, word = 'word') => Array.from({ length: n }, (_, i) => `${word}${i % 10}`).join(' ');

/**
 * Checks that hold for every chunk list (section 10.3).
 * @param {string} text
 * @param {ReturnType<typeof parseNote>} parsed
 * @param {Array<{ hash: string, start: number, end: number, heading: string|null }>} chunks
 */
function assertWellFormed(text, parsed, chunks) {
  assert.ok(chunks.length >= 1, 'every note has at least one chunk');
  assert.ok(chunks.length <= CHUNK.maxPerNote);
  let previousEnd = parsed.bodyOffset;
  for (const chunk of chunks) {
    assert.ok(Number.isInteger(chunk.start) && Number.isInteger(chunk.end));
    assert.ok(chunk.start >= previousEnd, 'chunks are ordered and do not overlap');
    assert.ok(chunk.end >= chunk.start);
    assert.ok(chunk.end <= text.length);
    assert.ok(chunk.end - chunk.start <= CHUNK.max, `chunk of ${chunk.end - chunk.start} characters`);
    assert.match(chunk.hash, /^[0-9a-f]{24}$/);
    assert.ok(chunk.heading === null || typeof chunk.heading === 'string');
    const embedded = chunkText(text, parsed, chunk);
    assert.equal(chunk.hash, createHash('sha256').update(embedded).digest('hex').slice(0, 24));
    previousEnd = chunk.end;
  }
}

describe('CHUNK constants', () => {
  it('match the specification', () => {
    assert.deepEqual(CHUNK, { target: 1200, max: 1800, minHeadingSplit: 300, minChars: 20, maxPerNote: 12 });
  });
});

describe('chunkNote', () => {
  it('gives a short note one chunk that covers its body', () => {
    const text = '---\ntitle: Short\n---\n# Short\n\nA small body with enough characters to keep.\n';
    const { parsed, chunks } = chunksOf(text);
    assertWellFormed(text, parsed, chunks);
    assert.equal(chunks.length, 1);
    const slice = text.slice(chunks[0].start, chunks[0].end);
    assert.ok(slice.includes('# Short'));
    assert.ok(slice.includes('A small body with enough characters to keep.'));
    assert.ok(!slice.includes('title: Short'), 'frontmatter is not part of a chunk');
    assert.ok(chunks[0].start >= parsed.bodyOffset);
  });

  it('gives an empty body one empty chunk at the body offset', () => {
    for (const text of ['', '---\ntitle: Only Frontmatter\ntags: [a]\n---\n']) {
      const { parsed, chunks } = chunksOf(text);
      assert.equal(chunks.length, 1);
      assert.equal(chunks[0].start, parsed.bodyOffset);
      assert.equal(chunks[0].end, parsed.bodyOffset);
      assert.match(chunks[0].hash, /^[0-9a-f]{24}$/);
    }
  });

  it('keeps a tiny body rather than dropping every chunk', () => {
    const text = 'tiny\n';
    const { parsed, chunks } = chunksOf(text);
    assertWellFormed(text, parsed, chunks);
    assert.equal(chunks.length, 1);
    assert.ok(text.slice(chunks[0].start, chunks[0].end).includes('tiny'));
  });

  it('packs paragraphs up to the target size', () => {
    const paragraphs = Array.from({ length: 10 }, (_, i) => `Paragraph ${i} ${paragraph(75)}`);
    const text = `${paragraphs.join('\n\n')}\n`;
    const { parsed, chunks } = chunksOf(text);
    assertWellFormed(text, parsed, chunks);
    assert.ok(chunks.length >= 4 && chunks.length <= 6, `got ${chunks.length} chunks`);
    for (const chunk of chunks) assert.ok(chunk.end - chunk.start <= CHUNK.target, 'no paragraph here forces an oversized chunk');
    const joined = chunks.map((c) => text.slice(c.start, c.end)).join('\n');
    for (let i = 0; i < 10; i++) assert.ok(joined.includes(`Paragraph ${i} `), `paragraph ${i} is covered`);
    for (const chunk of chunks) assert.ok(text.slice(chunk.start, chunk.end).trimStart().startsWith('Paragraph'), 'chunks start at block boundaries');
  });

  it('starts a new chunk at a level 1 or 2 heading once the current chunk has 300 characters', () => {
    const text = [
      '# First',
      '',
      paragraph(70, 'alpha'),
      '',
      '## Second',
      '',
      paragraph(70, 'beta'),
      '',
      '### Third stays with its parent',
      '',
      paragraph(20, 'gamma'),
      '',
    ].join('\n');
    const { parsed, chunks } = chunksOf(text);
    assertWellFormed(text, parsed, chunks);
    assert.equal(chunks.length, 2);
    assert.ok(text.slice(chunks[0].start, chunks[0].end).startsWith('# First'));
    assert.ok(text.slice(chunks[1].start, chunks[1].end).startsWith('## Second'));
    assert.ok(text.slice(chunks[1].start, chunks[1].end).includes('### Third stays with its parent'));
    assert.equal(chunks[0].heading, 'First');
    assert.equal(chunks[1].heading, 'Second');
  });

  it('does not split at a heading while the current chunk is still short', () => {
    const text = '# One\n\nshort intro text here\n\n## Two\n\nmore short text follows here\n\n## Three\n\nand a little more text\n';
    const { parsed, chunks } = chunksOf(text);
    assertWellFormed(text, parsed, chunks);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].heading, 'One');
  });

  it('reports the nearest heading at or before the chunk start', () => {
    const text = [
      'Preamble without any heading. ' + paragraph(60, 'pre'),
      '',
      '## Section A',
      '',
      paragraph(150, 'aaa'),
      '',
      paragraph(150, 'bbb'),
      '',
      '## Section B',
      '',
      paragraph(60, 'ccc'),
      '',
    ].join('\n');
    const { parsed, chunks } = chunksOf(text);
    assertWellFormed(text, parsed, chunks);
    assert.deepEqual(chunks.map((c) => c.heading), [null, 'Section A', 'Section A', 'Section B']);
    assert.ok(text.slice(chunks[1].start, chunks[1].end).startsWith('## Section A'));
    assert.ok(text.slice(chunks[2].start, chunks[2].end).trimStart().startsWith('bbb0'));
    assert.ok(text.slice(chunks[3].start, chunks[3].end).startsWith('## Section B'));
  });

  it('splits a single block longer than the maximum at whitespace', () => {
    const text = `${paragraph(900, 'long')}\n`;
    assert.ok(text.length > 5000);
    const { parsed, chunks } = chunksOf(text);
    assertWellFormed(text, parsed, chunks);
    assert.ok(chunks.length >= 3);
    for (const chunk of chunks) {
      const slice = text.slice(chunk.start, chunk.end);
      assert.ok(slice.length <= CHUNK.max);
      const first = slice.trim().split(/\s+/)[0];
      const last = slice.trim().split(/\s+/).pop();
      assert.match(first, /^long\d$/, 'no word is cut at the start of a piece');
      assert.match(/** @type {string} */ (last), /^long\d$/, 'no word is cut at the end of a piece');
    }
    const words = chunks.flatMap((c) => text.slice(c.start, c.end).trim().split(/\s+/));
    assert.equal(words.length, 900, 'no word is lost or duplicated');
  });

  it('keeps a fenced code block together as one block', () => {
    const lines = ['```js'];
    for (let i = 0; i < 30; i++) {
      lines.push(`const value_${String(i).padStart(2, '0')} = "${'x'.repeat(28)}";`);
      if (i % 5 === 4) lines.push('');
    }
    lines.push('```');
    const code = lines.join('\n');
    assert.ok(code.length > CHUNK.target && code.length < CHUNK.max);
    const text = `Intro paragraph before the code.\n\n${code}\n\nOutro paragraph after the code.\n`;
    const { parsed, chunks } = chunksOf(text);
    assertWellFormed(text, parsed, chunks);
    const holder = chunks.filter((c) => text.slice(c.start, c.end).includes('const value_00'));
    assert.equal(holder.length, 1);
    assert.ok(
      text.slice(holder[0].start, holder[0].end).includes('const value_29'),
      'blank lines inside a fence do not split it, so the block is not packed in pieces',
    );
  });

  it('keeps at most 12 chunks per note', () => {
    const text = largeNoteText({ sections: 120 });
    const { parsed, chunks } = chunksOf(text, 'Reference/Large Log.md');
    assertWellFormed(text, parsed, chunks);
    assert.equal(chunks.length, 12);
    assert.ok(text.slice(chunks[0].start, chunks[0].end).includes('# Large Log'));
  });

  it('drops chunks with fewer than 20 non-space characters when others remain', () => {
    const text = `${paragraph(230, 'big')}\n\n## Tail\n\nok\n`;
    const { parsed, chunks } = chunksOf(text);
    assertWellFormed(text, parsed, chunks);
    for (const chunk of chunks) {
      assert.ok(text.slice(chunk.start, chunk.end).replace(/\s/g, '').length >= CHUNK.minChars);
    }
  });

  it('is deterministic', () => {
    const text = largeNoteText({ sections: 15 });
    assert.deepEqual(chunksOf(text).chunks, chunksOf(text).chunks);
  });

  it('chunks every fixture note', async () => {
    for (const id of ALL_IDS) {
      const text = await fs.readFile(path.join(FIXTURE_VAULT, id), 'utf8');
      const parsed = parseNote(text, id);
      const chunks = chunkNote(text, parsed);
      assertWellFormed(text, parsed, chunks);
      assert.ok(chunks.length <= 3, `${id} is a small note`);
    }
  });
});

describe('chunkText', () => {
  it('is title, heading and chunk text joined by newlines, trimmed', () => {
    const text = '---\ntitle: Display Title\n---\n## Part One\n\nBody of part one, long enough to keep around.\n';
    const { parsed, chunks } = chunksOf(text);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].heading, 'Part One');
    const expected = `Display Title\nPart One\n${text.slice(chunks[0].start, chunks[0].end)}`.trim();
    assert.equal(chunkText(text, parsed, chunks[0]), expected);
    assert.ok(expected.startsWith('Display Title\nPart One\n## Part One'));
  });

  it('uses an empty heading line when the chunk has no heading', () => {
    const text = 'Just a paragraph without any heading, but long enough.\n';
    const { parsed, chunks } = chunksOf(text, 'Dir/Plain Note.md');
    assert.equal(chunks[0].heading, null);
    assert.equal(chunkText(text, parsed, chunks[0]), `Plain Note\n\n${text.slice(chunks[0].start, chunks[0].end)}`.trim());
  });

  it('falls back to title, aliases and tags for an empty body', () => {
    const text = '---\ntitle: Empty One\naliases: [Blank, Void]\ntags: [stub, todo]\n---\n';
    const { parsed, chunks } = chunksOf(text);
    assert.equal(chunkText(text, parsed, chunks[0]), 'Empty One\nBlank\nVoid\nstub\ntodo');
    const bare = chunksOf('', 'Inbox/Empty.md');
    assert.equal(chunkText('', bare.parsed, bare.chunks[0]), 'Empty');
  });

  it('gives the same hash for the same content under another path when the title is in the note', () => {
    const text = '# Signal Noise\n\nRandom variation that hides a faint measurement.\n';
    const before = chunksOf(text, 'Concepts/Signal Noise.md').chunks;
    const after = chunksOf(text, 'Archive/Noise Floor.md').chunks;
    assert.deepEqual(after.map((c) => c.hash), before.map((c) => c.hash));
  });

  it('gives another hash when the text, the title or the heading differs', () => {
    const base = chunksOf('# Title\n\nSome body text that is long enough.\n').chunks[0].hash;
    assert.notEqual(chunksOf('# Title\n\nSome body text that is long enough!\n').chunks[0].hash, base);
    assert.notEqual(chunksOf('---\ntitle: Other\n---\n# Title\n\nSome body text that is long enough.\n').chunks[0].hash, base);
    const untitled = chunksOf('Some body text that is long enough.\n', 'A/One.md').chunks[0].hash;
    assert.notEqual(chunksOf('Some body text that is long enough.\n', 'A/Two.md').chunks[0].hash, untitled, 'the file name is the title here');
  });

  it('matches the stored hash for a fixture note', async () => {
    const text = await fs.readFile(path.join(FIXTURE_VAULT, ID.CA), 'utf8');
    const parsed = parseNote(text, ID.CA);
    const [chunk] = chunkNote(text, parsed);
    const embedded = chunkText(text, parsed, chunk);
    assert.ok(embedded.startsWith('Calibration\nCalibration\n'));
    assert.ok(embedded.includes('heliostat'));
    assert.ok(!embedded.includes('tags: [concept]'));
  });
});
