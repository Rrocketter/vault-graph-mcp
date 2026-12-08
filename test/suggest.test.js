// @ts-check
// Suggestions on NOTE_NOT_FOUND and the new error messages.

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { editDistance } from '../src/vault/resolver.js';
import { callError, closeCtx, connectClient, exitWatchdog, makeVault, openContext } from './helpers.js';

after(() => exitWatchdog());

/** @param {Record<string, string>} files */
async function open(files) {
  const vault = await makeVault(files);
  const ctx = await openContext(vault.root);
  const client = await connectClient(ctx);
  return { ctx, client, close: async () => { await client.close(); await closeCtx(ctx); await vault.cleanup(); } };
}

describe('editDistance', () => {
  it('counts insertions, deletions, substitutions and adjacent swaps', () => {
    assert.equal(editDistance('abc', 'abc', 3), 0);
    assert.equal(editDistance('abc', 'abd', 3), 1);
    assert.equal(editDistance('abc', 'ab', 3), 1);
    assert.equal(editDistance('ab', 'ba', 3), 1, 'a swap is one edit');
    assert.equal(editDistance('kitten', 'sitting', 5), 3);
    assert.ok(editDistance('aaaaaaaa', 'bbbbbbbb', 2) > 2, 'stops early');
    assert.ok(editDistance('a', 'abcdefgh', 2) > 2);
  });
});

describe('NOTE_NOT_FOUND suggestions', () => {
  /** @type {Awaited<ReturnType<typeof open>>} */
  let env;
  before(async () => {
    env = await open({
      'Calibration.md': '# Calibration\n',
      'Projects/Tide Clock.md': '# Tide Clock\n',
      'Projects/Tide Table.md': '# Tide Table\n',
      'People/Mira Okafor.md': '---\naliases: [Mira, MO]\n---\nx\n',
      'Docs/QR.md': '---\ntitle: Quarterly Review\n---\nx\n',
      'Docs/Hard Case.md': '# Hard Case\n',
      'Many/Alpha 1.md': 'x\n',
      'Many/Alpha 2.md': 'x\n',
      'Many/Alpha 3.md': 'x\n',
      'Many/Alpha 4.md': 'x\n',
      'Many/Alpha 5.md': 'x\n',
      'Many/Alpha 6.md': 'x\n',
      'Many/Alpha 7.md': 'x\n',
    });
  });
  after(() => env.close());

  /** @param {string} note */
  const suggest = async (note) => {
    const error = await callError(env.client, 'vault_read_note', { note });
    assert.equal(error.code, 'NOTE_NOT_FOUND', note);
    return error;
  };

  it('suggests a note for a typo, a swap and a missing letter', async () => {
    for (const typo of ['Calibraton', 'Calbration', 'Calibratoin', 'calibrationn']) {
      assert.deepEqual((await suggest(typo)).suggestions, [{ id: 'Calibration.md' }], typo);
    }
  });

  it('suggests by prefix, by substring and by words in any order', async () => {
    assert.deepEqual((await suggest('Tide C')).suggestions, [{ id: 'Projects/Tide Clock.md' }]);
    assert.deepEqual((await suggest('Clock')).suggestions, [{ id: 'Projects/Tide Clock.md' }]);
    const words = (await suggest('Table Tide')).suggestions;
    assert.equal(words[0].id, 'Projects/Tide Table.md');
  });

  it('suggests through aliases and titles, and shows the title when it differs from the name', async () => {
    assert.deepEqual((await suggest('Miraa')).suggestions, [{ id: 'People/Mira Okafor.md' }]);
    assert.deepEqual((await suggest('Quarterly Revue')).suggestions, [{ id: 'Docs/QR.md', title: 'Quarterly Review' }]);
  });

  it('says nothing for unrelated text, and the message says how to continue', async () => {
    const none = await suggest('Zzyzx Quux Plumbus');
    assert.ok(!none.suggestions || none.suggestions.length === 0);
    assert.equal(none.message, 'No note matches "Zzyzx Quux Plumbus". Find the note with vault_search.');
    const some = await suggest('Calibraton');
    assert.equal(some.message, 'No note matches "Calibraton". Retry with one of "suggestions", or find the note with vault_search.');
  });

  it('returns at most five suggestions, closest first', async () => {
    const many = (await suggest('Alpha')).suggestions;
    assert.equal(many.length, 5);
    assert.deepEqual(many.map((/** @type {any} */ s) => s.id), ['Many/Alpha 1.md', 'Many/Alpha 2.md', 'Many/Alpha 3.md', 'Many/Alpha 4.md', 'Many/Alpha 5.md']);
  });

  it('keeps the new messages of AMBIGUOUS_NOTE and HEADING_NOT_FOUND', async () => {
    const twins = await open({ 'A/Twin.md': 'x\n', 'B/Twin.md': 'x\n', 'Note.md': '# One\ntext\n## Two\nmore\n' });
    try {
      const ambiguous = await callError(twins.client, 'vault_read_note', { note: 'Twin' });
      assert.equal(ambiguous.code, 'AMBIGUOUS_NOTE');
      assert.equal(ambiguous.message, '"Twin" matches 2 notes. Call the tool again with one of the paths in "candidates".');
      assert.deepEqual(ambiguous.candidates, ['A/Twin.md', 'B/Twin.md']);
      const heading = await callError(twins.client, 'vault_read_note', { note: 'Note', heading: 'Three' });
      assert.equal(heading.code, 'HEADING_NOT_FOUND');
      assert.match(heading.message, /Use one of "headings"\.$/);
      assert.deepEqual(heading.headings, ['# One', '## Two']);
    } finally {
      await twins.close();
    }
  });
});

describe('suggestion cost', () => {
  it('a miss on a 5000-note vault stays fast', { skip: process.env.VGM_SKIP_PERF === '1' }, async () => {
    /** @type {Record<string, string>} */
    const files = {};
    for (let i = 0; i < 5000; i++) files[`Folder ${i % 50}/Note number ${i} about topic ${(i * 7) % 311}.md`] = `# Note ${i}\n`;
    const env = await open(files);
    try {
      const started = process.hrtime.bigint();
      const resolver = env.ctx.index.resolver;
      for (let i = 0; i < 5; i++) resolver.suggest(`Nothing like this exists ${i}`);
      const each = Number(process.hrtime.bigint() - started) / 1e6 / 5;
      assert.ok(each < 50, `a miss took ${each.toFixed(1)} ms`);
    } finally {
      await env.close();
    }
  });
});
