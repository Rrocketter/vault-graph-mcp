// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { VaultIndex } from '../src/vault/index.js';
import { indexConfigHash, loadIndexCache } from '../src/vault/cache.js';
import { tokenize } from '../src/search/tokenize.js';
import {
  COMPANY_VAULT,
  FIXTURE_VAULT,
  addRuntimeNotes,
  byCodePoint,
  copyFixture,
  edgeStrings,
  exitWatchdog,
  expectCode,
  makeConfig,
  makeVault,
  openIndex,
  silentLog,
  trySymlink,
  writeFiles,
} from './helpers.js';
import { ALL_IDS, EDGE_STRINGS, EDGE_TABLE, ID, IN_DEGREE } from './fixture-facts.js';

const KEYS = /** @type {Array<keyof typeof ID>} */ (Object.keys(ID));

/**
 * Run `fn` with an index over a fresh temp copy of a fixture, then close and clean up.
 * @param {Record<string, any>} overrides
 * @param {(env: { index: VaultIndex, root: string, base: string, config: any }) => Promise<void>} fn
 * @param {string} [source]
 */
async function withIndex(overrides, fn, source = FIXTURE_VAULT) {
  const vault = await copyFixture(source);
  /** @type {VaultIndex | undefined} */
  let index;
  try {
    const opened = await openIndex(vault.root, overrides);
    index = opened.index;
    await fn({ index, root: vault.root, base: vault.base, config: opened.config });
  } finally {
    await index?.close();
    await vault.cleanup();
  }
}

/** @param {string} root @param {string} rel */
const abs = (root, rel) => path.join(root, ...rel.split('/'));

after(() => exitWatchdog());

describe('VaultIndex: build on the fixture vault', () => {
  /** @type {VaultIndex} */
  let index;
  before(async () => {
    ({ index } = await openIndex(FIXTURE_VAULT));
  });
  after(() => index.close());

  it('starts at generation 0 and reaches 1 after the first build', async () => {
    const fresh = new VaultIndex(makeConfig(FIXTURE_VAULT), silentLog());
    assert.equal(fresh.generation, 0);
    assert.ok(fresh.ready instanceof Promise);
    await fresh.start();
    await fresh.ready;
    assert.equal(fresh.generation, 1);
    await fresh.start();
    assert.equal(fresh.generation, 1, 'start is idempotent');
    await fresh.close();
    assert.equal(index.generation, 1);
  });

  it('indexes exactly the 17 notes of section 17.2', () => {
    assert.equal(index.notes.size, 17);
    assert.deepEqual([...index.notes.keys()].sort(byCodePoint), ALL_IDS);
  });

  it('produces exactly the 31 expected edges', () => {
    assert.equal(index.graph.nodeCount, 17);
    assert.equal(index.graph.edgeCount, 31);
    assert.deepEqual(edgeStrings(index.graph), EDGE_STRINGS);
  });

  it('has the expected in and out degrees', () => {
    for (const key of KEYS) {
      assert.deepEqual(
        index.graph.degree(ID[key]),
        { in: IN_DEGREE[key], out: EDGE_TABLE[key].length, total: IN_DEGREE[key] + EDGE_TABLE[key].length },
        key,
      );
    }
  });

  it('marks the embed edge and counts every edge once', () => {
    for (const id of ALL_IDS) {
      for (const [target, edge] of index.graph.outEdges(id)) {
        assert.equal(edge.count, 1, `${id} -> ${target}`);
        assert.equal(edge.embed, id === ID.AS && target === ID.CA, `${id} -> ${target}`);
        assert.ok(Number.isInteger(edge.line) && edge.line >= 1);
      }
    }
    assert.equal(index.graph.outEdges(ID.H).get(ID.AS).line, 5);
  });

  it('resolves the three ambiguous links by tie-break', () => {
    const ambiguous = [];
    for (const note of index.notes.values()) {
      for (const link of note.links) if (link.ambiguous) ambiguous.push(`${note.id} | ${link.target} | ${link.to}`);
    }
    assert.deepEqual(ambiguous.sort(byCodePoint), [
      `${ID.D2} | Tide Clock | ${ID.TC}`,
      `${ID.JW} | tide clock | ${ID.TC}`,
      `${ID.AS} | Tide Clock | ${ID.TC}`,
    ].sort(byCodePoint));
  });

  it('keeps self and attachment links out of the graph and out of the unresolved table', () => {
    const design = index.notes.get(ID.TC).links.find((l) => l.target === '');
    assert.equal(design.status, 'self');
    assert.equal(design.to, ID.TC);
    assert.equal(design.heading, 'Design');
    const diagram = index.notes.get(ID.AS).links.find((l) => l.target === 'diagram.png');
    assert.equal(diagram.status, 'attachment');
    assert.equal(diagram.to, null);
    assert.equal(index.notes.get(ID.AS).links.length, 6, 'the links inside the code fence are not links');
    for (const key of index.unresolved.keys()) {
      assert.ok(!key.includes('design') && !key.includes('diagram') && !key.includes('not a link'), key);
    }
  });

  it('builds the unresolved table', () => {
    assert.deepEqual([...index.unresolved.keys()].sort(byCodePoint), ['missing page', 'unwritten idea']);
    const missing = index.unresolved.get('missing page');
    assert.equal(missing.target, 'Missing Page');
    assert.equal(missing.count, 2);
    assert.deepEqual([...missing.sources].sort(), [[ID.SA, 1], [ID.H, 1]].sort());
    const idea = index.unresolved.get('unwritten idea');
    assert.equal(idea.target, 'Unwritten Idea');
    assert.equal(idea.count, 2);
    assert.deepEqual([...idea.sources.keys()].sort(byCodePoint), [ID.D2, ID.AS].sort(byCodePoint));
  });

  it('ignores dot folders and never indexes non-Markdown files', () => {
    for (const id of index.notes.keys()) {
      assert.ok(!id.split('/').some((segment) => segment.startsWith('.')), id);
      assert.ok(id.endsWith('.md'), id);
    }
    assert.equal(index.notes.has('.trash/Deleted.md'), false);
    assert.equal(index.notes.has('.hidden/Secret.md'), false);
    assert.equal(index.graph.degree(ID.H).in, 2, 'links from ignored notes do not count');
    assert.deepEqual(index.bm25.search(tokenize('zyxsecretword')), []);
    assert.deepEqual(index.bm25.search(tokenize('qwvtrashword')), []);
  });

  it('fills every NoteRecord field', async () => {
    const note = index.notes.get(ID.AS);
    const stat = await fs.stat(abs(FIXTURE_VAULT, ID.AS));
    assert.equal(note.id, ID.AS);
    assert.equal(note.name, 'Aurora Survey');
    assert.equal(note.folder, 'Projects');
    assert.equal(note.title, 'Aurora Survey');
    assert.deepEqual(note.aliases, []);
    assert.deepEqual(note.tags, ['astronomy', 'project', 'project/aurora']);
    assert.deepEqual(note.frontmatter, { tags: ['project', 'astronomy'], status: 'active', priority: 2, started: '2031-02-10' });
    assert.deepEqual(note.fmWarnings, []);
    assert.deepEqual(note.headings.map((h) => h.text), ['Aurora Survey', 'Team', 'Pipeline', 'Ideas']);
    assert.equal(note.size, stat.size);
    assert.equal(note.mtimeMs, stat.mtimeMs);
    assert.match(note.hash, /^[0-9a-f]{16}$/);
    assert.ok(note.wordCount > 50);
    assert.ok(note.chunks.length >= 1);
    for (const chunk of note.chunks) assert.match(chunk.hash, /^[0-9a-f]{24}$/);
    assert.ok(note.doc.len > 0);
    assert.ok(note.doc.tf.aurora >= 3);
    for (const link of note.links) {
      assert.ok(['note', 'self', 'attachment', 'unresolved'].includes(link.status));
      assert.equal(typeof link.ambiguous, 'boolean');
    }
    assert.deepEqual(index.notes.get(ID.MO).aliases, ['Mira', 'M. Okafor']);
    assert.equal(index.notes.get(ID.H).title, 'Skerry Point Observatory');
    assert.equal(index.notes.get(ID.H).folder, '');
    assert.equal(index.notes.get(ID.TCA).folder, 'Projects/Archive');
    assert.deepEqual(index.notes.get(ID.NJ).tags, ['reference']);
  });

  it('gives different notes different hashes', () => {
    const hashes = new Set([...index.notes.values()].map((n) => n.hash));
    assert.equal(hashes.size, 17);
  });

  it('exposes the BM25 index: Calibration is first for "heliostat" and "calibration"', () => {
    assert.equal(index.bm25.size, 17);
    assert.equal(index.bm25.search(tokenize('heliostat'))[0].id, ID.CA);
    assert.equal(index.bm25.search(tokenize('calibration'))[0].id, ID.CA);
  });

  it('resolves note references through get()', async () => {
    assert.equal(index.get(ID.H).id, ID.H);
    assert.equal(index.get('Home').id, ID.H);
    assert.equal(index.get('[[Aurora Survey|the survey]]').id, ID.AS);
    assert.equal(index.get('Mira').id, ID.MO);
    assert.equal(index.get('m. okafor').id, ID.MO);
    assert.equal(index.get('Skerry Point Observatory').id, ID.H);
    assert.equal(index.get('Projects/Tide Clock').id, ID.TC);
    assert.equal(index.get('Archive/Tide Clock').id, ID.TCA);
    assert.equal(index.get('2031-03-01').id, ID.D1);
    const ambiguous = await expectCode(() => index.get('Tide Clock'), 'AMBIGUOUS_NOTE');
    assert.deepEqual(ambiguous.details.candidates, [ID.TCA, ID.TC]);
    const missing = await expectCode(() => index.get('Calibratio'), 'NOTE_NOT_FOUND');
    assert.deepEqual(missing.details.suggestions, [{ id: ID.CA }]);
    assert.match(missing.message, /^No note matches "Calibratio"\. Retry with one of "suggestions", or find the note with vault_search\.$/);
    await expectCode(() => index.get('../Home'), 'INVALID_PATH');
    await expectCode(() => index.get('.trash/Deleted'), 'NOTE_NOT_FOUND');
    await expectCode(() => index.get('diagram.png'), 'NOTE_NOT_FOUND');
    assert.equal(index.resolver.resolveRef('Glossary'), ID.GL);
  });

  it('reads note text only for indexed ids', async () => {
    const text = await index.readText(ID.H);
    assert.equal(text, await fs.readFile(abs(FIXTURE_VAULT, ID.H), 'utf8'));
    assert.ok((await index.readText(ID.AS)).startsWith('---\ntags: [project, astronomy]'));
    for (const id of [
      'Nope.md',
      'Home',
      'home.md',
      '.trash/Deleted.md',
      '.hidden/Secret.md',
      '.obsidian/app.json',
      'attachments/diagram.png',
      '../vault/Home.md',
      '../../package.json',
      '/etc/passwd',
      abs(FIXTURE_VAULT, ID.H),
      '',
    ]) {
      await expectCode(index.readText(id), ['NOTE_NOT_FOUND', 'INVALID_PATH']);
    }
  });

  it('reports the stats of section 17.2', async () => {
    const stats = index.stats();
    let bytes = 0;
    for (const id of ALL_IDS) bytes += (await fs.stat(abs(FIXTURE_VAULT, id))).size;
    assert.equal(stats.vault.name, 'vault');
    assert.equal(stats.vault.notes, 17);
    assert.equal(stats.vault.bytes, bytes);
    assert.ok(stats.vault.folders >= 8);
    assert.ok(stats.vault.words > 200);
    assert.equal(stats.links.edges, 31);
    assert.ok(stats.links.occurrences >= 31);
    assert.equal(stats.links.unresolved_targets, 2);
    assert.equal(stats.links.unresolved_occurrences, 4);
    assert.equal(stats.links.ambiguous, 3);
    assert.equal(stats.links.isolated_notes, 1);
    assert.equal(stats.tags.unique, 9);
    assert.deepEqual(stats.tags.top, [
      { tag: 'concept', count: 3 },
      { tag: 'astronomy', count: 2 },
      { tag: 'log', count: 2 },
      { tag: 'person', count: 2 },
      { tag: 'project', count: 2 },
      { tag: 'project/aurora', count: 2 },
      { tag: 'reference', count: 2 },
      { tag: 'archived', count: 1 },
      { tag: 'hardware', count: 1 },
    ]);
    assert.deepEqual(stats.frontmatter_keys, [
      { key: 'tags', count: 9 },
      { key: 'status', count: 3 },
      { key: 'priority', count: 2 },
      { key: 'role', count: 2 },
      { key: 'aliases', count: 1 },
      { key: 'started', count: 1 },
    ]);
    assert.equal(stats.index.generation, 1);
    assert.match(stats.index.indexed_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    assert.ok(Number.isFinite(stats.index.build_ms) && stats.index.build_ms >= 0);
    assert.equal(stats.index.from_cache, 0);
    assert.equal(stats.index.watching, false);
    assert.equal(index.watching, false);
    assert.ok(stats.index.skipped.ignored >= 1);
    assert.equal(stats.index.skipped.symlinks, 0);
    assert.equal(stats.index.skipped.too_large, 0);
    assert.equal(stats.index.skipped.unreadable, 0);
    assert.equal(stats.index.skipped.over_limit, 0);
    assert.ok(!JSON.stringify(stats).includes(FIXTURE_VAULT), 'no absolute path in stats');
  });

  it('exposes the ignore predicate', () => {
    assert.equal(index.ignore('.obsidian/app.json', false), true);
    assert.equal(index.ignore('Home.md', false), false);
  });
});

describe('VaultIndex: configuration limits', () => {
  it('applies ignore globs: 16 notes, 30 edges, Home has in-degree 1', async () => {
    const { index } = await openIndex(FIXTURE_VAULT, { ignore: ['Templates/**'] });
    try {
      assert.equal(index.notes.size, 16);
      assert.equal(index.graph.edgeCount, 30);
      assert.equal(index.graph.degree(ID.H).in, 1);
      assert.equal(index.notes.has(ID.TM), false);
      await expectCode(index.readText(ID.TM), ['NOTE_NOT_FOUND', 'IGNORED_PATH']);
      assert.equal(index.ignore(ID.TM, false), true);
    } finally {
      await index.close();
    }
  });

  it('applies basename globs and several globs at once', async () => {
    const { index } = await openIndex(FIXTURE_VAULT, { ignore: ['2031-*.md', 'Island/', 'tide clock.md'] });
    try {
      assert.deepEqual(
        [...index.notes.keys()].sort(byCodePoint),
        ALL_IDS.filter((id) => ![ID.D1, ID.D2, ID.IA, ID.IB, ID.TC, ID.TCA].includes(id)),
      );
    } finally {
      await index.close();
    }
  });

  it('stops at maxNotes in scan order: files before folders, names ascending', async () => {
    const { index } = await openIndex(FIXTURE_VAULT, { maxNotes: 5 });
    try {
      assert.deepEqual([...index.notes.keys()].sort(byCodePoint), [ID.CA, ID.SN, ID.SA, ID.H, ID.OR].sort(byCodePoint));
      assert.equal(index.stats().index.skipped.over_limit, 12);
    } finally {
      await index.close();
    }
  });

  it('skips files larger than maxFileSize, binary files, and strips a BOM', async () => {
    const vault = await copyFixture();
    try {
      await writeFiles(vault.root, {
        'Big.md': `# Big\n\n${'filler '.repeat(1000)}\n[[Home]]\n`,
        'Binary.md': Buffer.concat([Buffer.from('# Looks like a note\n'), Buffer.from([0, 1, 2, 0]), Buffer.from('[[Home]]\n')]),
        'Bom.md': '﻿---\ntitle: With Bom\ntags: [bom]\n---\nBody after a byte order mark. [[Home]]\n',
        'UPPER.MD': '# Upper\n\nUpper case extension. [[Home]]\n',
      });
      const { index } = await openIndex(vault.root, { maxFileSize: 4096 });
      try {
        assert.equal(index.notes.has('Big.md'), false);
        assert.equal(index.stats().index.skipped.too_large, 1);
        assert.equal(index.notes.has('Binary.md'), false);
        await expectCode(index.readText('Big.md'), 'NOTE_NOT_FOUND');
        await expectCode(index.readText('Binary.md'), 'NOTE_NOT_FOUND');
        const bom = index.notes.get('Bom.md');
        assert.ok(bom, 'a note with a BOM is indexed');
        assert.equal(bom.title, 'With Bom');
        assert.deepEqual(bom.tags, ['bom']);
        assert.ok(!(await index.readText('Bom.md')).startsWith('﻿'));
        assert.ok(index.notes.has('UPPER.MD'), 'the .md extension is case-insensitive');
        assert.equal(index.graph.degree(ID.H).in, 4, 'Bom.md and UPPER.MD link to Home, Big.md and Binary.md do not count');
        assert.equal(index.notes.size, 19);
      } finally {
        await index.close();
      }
    } finally {
      await vault.cleanup();
    }
  });

  it('refuses to read a note that grew past maxFileSize after it was indexed', async () => {
    await withIndex({ maxFileSize: 4096 }, async ({ index, root }) => {
      await fs.appendFile(abs(root, ID.OR), 'x'.repeat(8000));
      await expectCode(index.readText(ID.OR), 'FILE_TOO_LARGE');
    });
  });

  it('does not follow symlinks and counts them', async (t) => {
    const vault = await copyFixture();
    try {
      await fs.mkdir(path.join(vault.base, 'outside'));
      await fs.writeFile(path.join(vault.base, 'outside', 'Secret.md'), '# Outside\n\nzzoutsideword [[Home]]\n');
      if (!(await trySymlink(path.join(vault.base, 'outside', 'Secret.md'), path.join(vault.root, 'Linked File.md'), 'file'))) {
        return t.skip('symlinks are not available here');
      }
      await trySymlink(path.join(vault.base, 'outside'), path.join(vault.root, 'Linked Dir'), 'dir');
      await trySymlink(path.join(vault.root, 'Home.md'), path.join(vault.root, 'Inner Link.md'), 'file');
      const { index } = await openIndex(vault.root);
      try {
        assert.equal(index.notes.size, 17);
        assert.deepEqual([...index.notes.keys()].sort(byCodePoint), ALL_IDS);
        assert.equal(index.stats().index.skipped.symlinks, 3);
        assert.equal(index.graph.degree(ID.H).in, 2);
        assert.deepEqual(index.bm25.search(tokenize('zzoutsideword')), []);
        for (const id of ['Linked File.md', 'Linked Dir/Secret.md', 'Inner Link.md']) {
          await expectCode(index.readText(id), ['NOTE_NOT_FOUND', 'PATH_OUTSIDE_VAULT']);
        }
      } finally {
        await index.close();
      }
    } finally {
      await vault.cleanup();
    }
  });

  it('refuses to read an indexed note that was swapped for a symlink to a file outside the vault', async (t) => {
    const vault = await copyFixture();
    try {
      const secret = path.join(vault.base, 'secret.md');
      await fs.writeFile(secret, 'zzswappedsecret\n');
      const { index } = await openIndex(vault.root);
      try {
        await fs.rm(abs(vault.root, ID.OR));
        if (!(await trySymlink(secret, abs(vault.root, ID.OR), 'file'))) return t.skip('symlinks are not available here');
        let text = null;
        try {
          text = await index.readText(ID.OR);
        } catch (err) {
          assert.ok(['PATH_OUTSIDE_VAULT', 'NOTE_NOT_FOUND', 'INVALID_PATH', 'IO_ERROR'].includes(/** @type {any} */ (err).code));
        }
        assert.equal(text, null, 'the text behind the symlink must not be returned');
        const change = await index.sweep();
        assert.deepEqual(change.removed, [ID.OR]);
        assert.equal(index.notes.has(ID.OR), false);
      } finally {
        await index.close();
      }
    } finally {
      await vault.cleanup();
    }
  });

  it('rejects ready with IO_ERROR when the vault cannot be read, and stays usable as an object', async () => {
    const vault = await makeVault({});
    const gone = path.join(vault.base, 'no-such-vault');
    const index = new VaultIndex(makeConfig(gone), silentLog());
    try {
      await index.start().catch(() => {});
      await expectCode(index.ready, 'IO_ERROR');
      await expectCode(index.ready, 'IO_ERROR');
    } finally {
      await index.close();
      await vault.cleanup();
    }
  });

  it('builds an empty vault', async () => {
    const vault = await makeVault({});
    try {
      const { index } = await openIndex(vault.root);
      assert.equal(index.notes.size, 0);
      assert.equal(index.graph.edgeCount, 0);
      assert.equal(index.generation, 1);
      assert.equal(index.stats().vault.notes, 0);
      await index.close();
    } finally {
      await vault.cleanup();
    }
  });
});

describe('VaultIndex: cache', () => {
  it('round-trips: the second build reads zero files and gives the same index', async () => {
    const vault = await copyFixture();
    const cacheDir = path.join(vault.base, 'cache');
    try {
      const first = await openIndex(vault.root, { cacheDir });
      assert.equal(first.index.stats().index.from_cache, 0);
      await first.index.close();

      const file = path.join(cacheDir, 'index.json');
      const saved = JSON.parse(await fs.readFile(file, 'utf8'));
      assert.equal(saved.schema, 2);
      assert.equal(saved.configHash, indexConfigHash(first.config));
      assert.equal(typeof saved.savedAt, 'number');
      assert.equal(saved.notes.length, 17);
      for (const note of saved.notes) {
        for (const link of note.links) {
          assert.ok(!('to' in link) && !('status' in link) && !('ambiguous' in link), 'resolved link fields are not cached');
        }
      }
      if (process.platform !== 'win32') {
        assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
        assert.equal((await fs.stat(cacheDir)).mode & 0o777, 0o700);
      }
      assert.deepEqual((await fs.readdir(cacheDir)).filter((name) => name.endsWith('.tmp')), []);

      const loaded = await loadIndexCache(first.config);
      assert.ok(loaded instanceof Map);
      assert.equal(loaded.size, 17);

      const second = await openIndex(vault.root, { cacheDir });
      try {
        assert.equal(second.index.stats().index.from_cache, 17);
        assert.equal(second.index.notes.size, 17);
        assert.deepEqual(edgeStrings(second.index.graph), EDGE_STRINGS);
        assert.equal(second.index.stats().links.ambiguous, 3);
        assert.deepEqual([...second.index.unresolved.keys()].sort(), ['missing page', 'unwritten idea']);
        assert.equal(second.index.bm25.search(tokenize('heliostat'))[0].id, ID.CA);
        assert.deepEqual(second.index.notes.get(ID.AS).tags, ['astronomy', 'project', 'project/aurora']);
        assert.equal(second.index.notes.get(ID.TC).links.find((l) => l.target === '').status, 'self');
        assert.equal(await second.index.readText(ID.OR), await fs.readFile(abs(vault.root, ID.OR), 'utf8'));
      } finally {
        await second.index.close();
      }
    } finally {
      await vault.cleanup();
    }
  });

  it('re-reads only the files that changed since the cache was written', async () => {
    const vault = await copyFixture();
    const cacheDir = path.join(vault.base, 'cache');
    try {
      await (await openIndex(vault.root, { cacheDir })).index.close();
      await fs.writeFile(abs(vault.root, ID.OR), 'Now it links to [[Home]] and has more text.\n');
      await fs.writeFile(abs(vault.root, 'Brand New.md'), 'A new note for [[Calibration]].\n');
      await fs.rm(abs(vault.root, ID.IB));
      const { index } = await openIndex(vault.root, { cacheDir });
      try {
        assert.equal(index.stats().index.from_cache, 15);
        assert.equal(index.notes.size, 17);
        assert.equal(index.notes.has(ID.IB), false);
        assert.equal(index.graph.degree(ID.H).in, 3);
        assert.equal(index.graph.degree(ID.CA).in, 5);
        assert.ok(index.unresolved.has('isolated b'));
      } finally {
        await index.close();
      }
    } finally {
      await vault.cleanup();
    }
  });

  it('ignores a cache written under another configuration', async () => {
    const vault = await copyFixture();
    const cacheDir = path.join(vault.base, 'cache');
    try {
      await (await openIndex(vault.root, { cacheDir })).index.close();
      for (const overrides of [{ ignore: ['Templates/**'] }, { maxFileSize: 1000000 }]) {
        const { index, config } = await openIndex(vault.root, { cacheDir, ...overrides });
        try {
          assert.equal(index.stats().index.from_cache, 0, JSON.stringify(overrides));
          assert.notEqual(indexConfigHash(config), indexConfigHash(makeConfig(vault.root, { cacheDir })));
        } finally {
          await index.close();
        }
      }
    } finally {
      await vault.cleanup();
    }
  });

  it('computes a config hash that ignores glob order and unrelated settings', () => {
    const base = makeConfig(FIXTURE_VAULT);
    assert.match(indexConfigHash(base), /^[0-9a-f]{16}$/);
    assert.equal(
      indexConfigHash(makeConfig(FIXTURE_VAULT, { ignore: ['a/**', 'b/**'] })),
      indexConfigHash(makeConfig(FIXTURE_VAULT, { ignore: ['b/**', 'a/**'] })),
    );
    assert.notEqual(indexConfigHash(makeConfig(FIXTURE_VAULT, { ignore: ['a/**'] })), indexConfigHash(base));
    assert.notEqual(indexConfigHash(makeConfig(FIXTURE_VAULT, { maxFileSize: 1234 })), indexConfigHash(base));
    assert.equal(indexConfigHash(makeConfig(FIXTURE_VAULT, { allowWrite: true, maxOutputChars: 9000, logLevel: 'debug' })), indexConfigHash(base));
  });

  it('ignores a corrupt, truncated or foreign cache file', async () => {
    const vault = await copyFixture();
    const cacheDir = path.join(vault.base, 'cache');
    try {
      const { config, index: first } = await openIndex(vault.root, { cacheDir });
      await first.close();
      const file = path.join(cacheDir, 'index.json');
      const good = await fs.readFile(file, 'utf8');
      const variants = [
        'this is not json',
        good.slice(0, Math.floor(good.length / 2)),
        '',
        'null',
        '[]',
        JSON.stringify({ ...JSON.parse(good), schema: 999 }),
        JSON.stringify({ ...JSON.parse(good), configHash: '0000000000000000' }),
        JSON.stringify({ ...JSON.parse(good), notes: 'nope' }),
        JSON.stringify({ schema: 2, configHash: indexConfigHash(config), savedAt: 1, notes: [null, 7, { id: 5 }, {}] }),
      ];
      for (const [i, text] of variants.entries()) {
        await fs.writeFile(file, text);
        const { index } = await openIndex(vault.root, { cacheDir });
        try {
          assert.equal(index.notes.size, 17, `variant ${i}`);
          assert.equal(index.stats().index.from_cache, 0, `variant ${i}`);
          assert.deepEqual(edgeStrings(index.graph), EDGE_STRINGS, `variant ${i}`);
        } finally {
          await index.close();
        }
      }
    } finally {
      await vault.cleanup();
    }
  });

  it('works without a cache directory and loadIndexCache never throws', async () => {
    assert.equal(await loadIndexCache(makeConfig(FIXTURE_VAULT)), null);
    const vault = await makeVault({});
    try {
      assert.equal(await loadIndexCache(makeConfig(FIXTURE_VAULT, { cacheDir: path.join(vault.base, 'never-created') })), null);
      await fs.writeFile(path.join(vault.base, 'a-file'), 'x');
      assert.equal(await loadIndexCache(makeConfig(FIXTURE_VAULT, { cacheDir: path.join(vault.base, 'a-file') })), null);
      const { index } = await openIndex(FIXTURE_VAULT, { cacheDir: path.join(vault.base, 'a-file') });
      assert.equal(index.notes.size, 17, 'a cache problem never stops the index');
      await index.close();
    } finally {
      await vault.cleanup();
    }
  });
});

describe('VaultIndex: refresh', () => {
  it('adds a new note and re-resolves links that pointed at nothing', async () => {
    await withIndex({}, async ({ index, root }) => {
      /** @type {any[]} */
      const events = [];
      index.on('change', (change) => events.push(change));
      await writeFiles(root, { 'Missing Page.md': '# Missing Page\n\nNow written. Back to [[Home]] and on to [[Brand New Target]].\n' });
      const change = await index.refresh(['Missing Page.md']);
      assert.deepEqual(change.added, ['Missing Page.md']);
      assert.deepEqual(change.modified, []);
      assert.deepEqual(change.removed, []);
      assert.equal(change.generation, 2);
      assert.equal(index.generation, 2);
      assert.deepEqual(events, [change]);
      assert.equal(index.notes.size, 18);
      assert.equal(index.graph.edgeCount, 34, 'Home and Spectral Analysis now link to the new note, and it links to Home');
      assert.deepEqual(index.graph.neighbors('Missing Page.md', 'in'), [ID.SA, ID.H]);
      assert.equal(index.graph.degree(ID.H).in, 3);
      assert.equal(index.unresolved.has('missing page'), false);
      assert.ok(index.unresolved.has('brand new target'));
      assert.equal(index.bm25.size, 18);
      assert.equal(index.get('Missing Page').id, 'Missing Page.md');
      assert.equal(await index.readText('Missing Page.md'), '# Missing Page\n\nNow written. Back to [[Home]] and on to [[Brand New Target]].\n');
    });
  });

  it('adds a note in a new nested folder', async () => {
    await withIndex({}, async ({ index, root }) => {
      await writeFiles(root, { 'New/Deep/Fresh.md': 'Fresh note about the [[Tide Clock]]. #fresh\n' });
      const change = await index.refresh(['New/Deep/Fresh.md']);
      assert.deepEqual(change.added, ['New/Deep/Fresh.md']);
      const note = index.notes.get('New/Deep/Fresh.md');
      assert.equal(note.folder, 'New/Deep');
      assert.deepEqual(note.tags, ['fresh']);
      assert.equal(note.links[0].to, ID.TC);
      assert.equal(note.links[0].ambiguous, true);
      assert.equal(index.graph.degree(ID.TC).in, 6);
    });
  });

  it('updates a modified note: links, tags, search terms', async () => {
    await withIndex({}, async ({ index, root }) => {
      await fs.writeFile(abs(root, ID.D2), 'Rewritten entry with the word zanzibar. Only [[Home]] is linked now. #rewritten\n');
      const change = await index.refresh([ID.D2]);
      assert.deepEqual(change.added, []);
      assert.deepEqual(change.modified, [ID.D2]);
      assert.deepEqual(change.removed, []);
      assert.equal(index.generation, 2);
      assert.equal(index.graph.degree(ID.TC).in, 4);
      assert.equal(index.graph.degree(ID.D1).in, 0);
      assert.equal(index.graph.degree(ID.H).in, 3);
      assert.deepEqual(index.graph.neighbors(ID.D2, 'out'), [ID.H]);
      assert.deepEqual(index.notes.get(ID.D2).tags, ['rewritten']);
      assert.equal(index.unresolved.get('unwritten idea').count, 1);
      assert.deepEqual(index.bm25.search(tokenize('zanzibar')).map((h) => h.id), [ID.D2]);
      assert.deepEqual(index.bm25.search(tokenize('bearings')), [], 'old terms are gone');
      assert.equal(index.notes.size, 17);
    });
  });

  it('does not report a note whose content hash is unchanged', async () => {
    await withIndex({}, async ({ index, root }) => {
      /** @type {any[]} */
      const events = [];
      index.on('change', (change) => events.push(change));
      const before = index.notes.get(ID.SN).hash;
      const future = new Date(Date.now() + 60000);
      await fs.utimes(abs(root, ID.SN), future, future);
      const change = await index.refresh([ID.SN]);
      assert.deepEqual(change.added, []);
      assert.deepEqual(change.modified, []);
      assert.deepEqual(change.removed, []);
      assert.equal(index.generation, 1);
      assert.equal(change.generation, 1);
      assert.deepEqual(events, []);
      assert.equal(index.notes.get(ID.SN).hash, before);
      assert.equal(index.notes.get(ID.SN).mtimeMs, (await fs.stat(abs(root, ID.SN))).mtimeMs);

      const again = await index.refresh([ID.H, ID.AS, 'Never Existed.md']);
      assert.deepEqual([again.added, again.modified, again.removed], [[], [], []]);
      assert.equal(index.generation, 1);
    });
  });

  it('removes a deleted note and turns links to it into unresolved links', async () => {
    await withIndex({}, async ({ index, root }) => {
      await fs.rm(abs(root, ID.CA));
      const change = await index.refresh([ID.CA]);
      assert.deepEqual(change.removed, [ID.CA]);
      assert.deepEqual(change.added, []);
      assert.equal(index.notes.has(ID.CA), false);
      assert.equal(index.graph.has(ID.CA), false);
      assert.equal(index.graph.edgeCount, 26);
      assert.equal(index.unresolved.get('calibration').count, 4);
      assert.deepEqual([...index.unresolved.get('calibration').sources.keys()].sort(byCodePoint), [ID.SA, ID.AS, ID.TC, ID.GL].sort(byCodePoint));
      assert.deepEqual(index.bm25.search(tokenize('heliostat')), []);
      await expectCode(index.readText(ID.CA), 'NOTE_NOT_FOUND');
      await expectCode(() => index.get('Calibration'), 'NOTE_NOT_FOUND');
    });
  });

  it('removes every note under a deleted folder', async () => {
    await withIndex({}, async ({ index, root }) => {
      await fs.rm(abs(root, 'Projects'), { recursive: true });
      const change = await index.refresh(['Projects']);
      assert.deepEqual([...change.removed].sort(byCodePoint), [ID.TCA, ID.AS, ID.TC].sort(byCodePoint));
      assert.equal(index.notes.size, 14);
      assert.equal(index.graph.degree(ID.CA).in, 2);
      assert.ok(index.unresolved.has('aurora survey'));
    });
  });

  it('adds every note under a new folder', async () => {
    await withIndex({}, async ({ index, root }) => {
      await writeFiles(root, {
        'Batch/One.md': 'See [[Two]].\n',
        'Batch/Two.md': 'See [[One]] and [[Home]].\n',
        'Batch/Sub/Three.md': 'See [[One]].\n',
        'Batch/.hidden/Four.md': 'Hidden [[Home]].\n',
        'Batch/picture.png': 'not really a picture',
      });
      const change = await index.refresh(['Batch']);
      assert.deepEqual([...change.added].sort(byCodePoint), ['Batch/One.md', 'Batch/Sub/Three.md', 'Batch/Two.md']);
      assert.equal(index.notes.size, 20);
      assert.equal(index.graph.degree('Batch/One.md').in, 2);
      assert.equal(index.graph.degree(ID.H).in, 3);
    });
  });

  it('handles a rename as one removal and one addition', async () => {
    await withIndex({}, async ({ index, root }) => {
      const renamed = 'Concepts/Noise Floor.md';
      const oldHash = index.notes.get(ID.SN).hash;
      const oldChunks = index.notes.get(ID.SN).chunks.map((c) => c.hash);
      await fs.rename(abs(root, ID.SN), abs(root, renamed));
      const change = await index.refresh([ID.SN, renamed]);
      assert.deepEqual(change.removed, [ID.SN]);
      assert.deepEqual(change.added, [renamed]);
      assert.deepEqual(change.modified, []);
      assert.equal(index.notes.size, 17);
      const note = index.notes.get(renamed);
      assert.equal(note.name, 'Noise Floor');
      assert.equal(note.title, 'Signal Noise', 'the H1 still gives the title');
      assert.equal(note.hash, oldHash);
      assert.deepEqual(note.chunks.map((c) => c.hash), oldChunks, 'chunk hashes follow the content, not the path');
      assert.equal(index.graph.degree(renamed).in, 0, 'links by the old name no longer resolve');
      assert.equal(index.unresolved.get('signal noise').count, 3);
      assert.equal(index.graph.edgeCount, 27);
      assert.equal(index.get('Noise Floor').id, renamed);
      assert.equal(index.get('Signal Noise').id, renamed, 'the title still resolves as a reference');
    });
  });

  it('follows a rename that makes a link resolve to another note', async () => {
    await withIndex({}, async ({ index, root }) => {
      await fs.rename(abs(root, ID.TC), abs(root, 'Projects/Harbour Clock.md'));
      await index.refresh([ID.TC, 'Projects/Harbour Clock.md']);
      const link = index.notes.get(ID.AS).links.find((l) => l.target === 'Tide Clock');
      assert.equal(link.to, ID.TCA, 'the only remaining Tide Clock is the archived one');
      assert.equal(link.ambiguous, false);
      assert.equal(index.stats().links.ambiguous, 0);
      assert.equal(index.notes.get(ID.H).links.find((l) => l.target === 'Projects/Tide Clock').status, 'unresolved');
    });
  });

  it('flips links between attachment and unresolved when only the attachment set changes', async () => {
    await withIndex({}, async ({ index, root }) => {
      const diagram = () => index.notes.get(ID.AS).links.find((l) => l.target === 'diagram.png');
      assert.equal(diagram().status, 'attachment');
      await fs.rm(abs(root, 'attachments/diagram.png'));
      await index.refresh(['attachments/diagram.png']);
      assert.equal(diagram().status, 'unresolved');
      assert.equal(index.unresolved.get('diagram.png').count, 1);
      await writeFiles(root, { 'media/diagram.png': 'png bytes' });
      await index.refresh(['media/diagram.png']);
      assert.equal(diagram().status, 'attachment');
      assert.equal(index.unresolved.has('diagram.png'), false);
      assert.equal(index.notes.size, 17);
      assert.equal(index.graph.edgeCount, 31);
    });
  });

  it('ignores paths that are hidden or excluded', async () => {
    await withIndex({ ignore: ['Drafts/'] }, async ({ index, root }) => {
      await writeFiles(root, {
        '.hidden/Another.md': '[[Home]]',
        '.obsidian/workspace.json': '{}',
        'Drafts/Draft.md': '[[Home]]',
        '.Home.md.vgm-1-abcdef.tmp': 'temp',
      });
      const change = await index.refresh(['.hidden/Another.md', '.obsidian/workspace.json', 'Drafts/Draft.md', 'Drafts', '.Home.md.vgm-1-abcdef.tmp']);
      assert.deepEqual([change.added, change.modified, change.removed], [[], [], []]);
      assert.equal(index.generation, 1);
      assert.equal(index.notes.size, 17);
    });
  });

  it('rejects nothing and changes nothing for paths outside the vault', async () => {
    await withIndex({}, async ({ index, base }) => {
      await fs.writeFile(path.join(base, 'Outside.md'), '[[Home]]');
      const change = await index.refresh(['../Outside.md', '/etc/passwd', '..']).catch((err) => err);
      if (change instanceof Error) assert.equal(typeof (/** @type {any} */ (change).code), 'string');
      assert.equal(index.notes.size, 17);
      assert.equal(index.graph.degree(ID.H).in, 2);
      assert.ok(![...index.notes.keys()].some((id) => id.includes('Outside')));
    });
  });

  it('serialises concurrent refresh calls', async () => {
    await withIndex({}, async ({ index, root }) => {
      const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`Burst/N${String(i).padStart(2, '0')}.md`, `Note ${i} links to [[Home]].\n`]));
      await writeFiles(root, files);
      const changes = await Promise.all(Object.keys(files).map((rel) => index.refresh([rel])));
      assert.deepEqual(changes.flatMap((c) => c.added).sort(byCodePoint), Object.keys(files).sort(byCodePoint));
      assert.deepEqual(changes.map((c) => c.generation), Array.from({ length: 12 }, (_, i) => i + 2));
      assert.equal(index.generation, 13);
      assert.equal(index.notes.size, 29);
      assert.equal(index.graph.degree(ID.H).in, 14);
    });
  });
});

describe('VaultIndex: sweep', () => {
  it('finds added, modified, removed and renamed files without a watcher', async () => {
    await withIndex({}, async ({ index, root }) => {
      const nothing = await index.sweep();
      assert.deepEqual([nothing.added, nothing.modified, nothing.removed], [[], [], []]);
      assert.equal(index.generation, 1);

      await writeFiles(root, { 'Sweep/Added.md': 'Added with a link to [[Orphan Note]].\n' });
      await fs.writeFile(abs(root, ID.IB), '# Isolated B\n\nNow links back to [[Isolated A]] with extra text.\n');
      await fs.rm(abs(root, ID.TM));
      await fs.rename(abs(root, ID.GL), abs(root, 'Reference/Lexicon.md'));

      const change = await index.sweep();
      assert.deepEqual([...change.added].sort(byCodePoint), ['Reference/Lexicon.md', 'Sweep/Added.md']);
      assert.deepEqual(change.modified, [ID.IB]);
      assert.deepEqual([...change.removed].sort(byCodePoint), [ID.GL, ID.TM].sort(byCodePoint));
      assert.equal(index.generation, 2);
      assert.equal(index.notes.size, 17);
      assert.equal(index.graph.degree(ID.OR).in, 1);
      assert.equal(index.graph.degree(ID.IA).in, 1);
      assert.equal(index.graph.degree(ID.H).in, 1);
      assert.ok(index.unresolved.has('glossary'));

      const quiet = await index.sweep();
      assert.deepEqual([quiet.added, quiet.modified, quiet.removed], [[], [], []]);
      assert.equal(index.generation, 2);
    });
  });

  it('replaces the attachment set', async () => {
    await withIndex({}, async ({ index, root }) => {
      await fs.rm(abs(root, 'attachments/diagram.png'));
      await index.sweep();
      assert.equal(index.notes.get(ID.AS).links.find((l) => l.target === 'diagram.png').status, 'unresolved');
    });
  });

  it('ensureFresh resolves and keeps a fresh index untouched', async () => {
    await withIndex({}, async ({ index }) => {
      await index.ensureFresh();
      await index.ensureFresh();
      assert.equal(index.generation, 1);
      assert.equal(index.notes.size, 17);
    });
  });
});

describe('VaultIndex: the company vault', () => {
  /** @type {Awaited<ReturnType<typeof copyFixture>>} */
  let vault;
  /** @type {VaultIndex} */
  let index;
  /** @param {string} wanted */
  const idOf = (wanted) => {
    const found = [...index.notes.keys()].find((id) => id.normalize('NFC') === wanted.normalize('NFC'));
    assert.ok(found, `${wanted} is indexed`);
    return /** @type {string} */ (found);
  };
  /** @param {string} id @param {string} target */
  const linkOf = (id, target) => {
    const link = index.notes.get(id).links.find((l) => l.target === target);
    assert.ok(link, `${id} has a link to ${target}`);
    return /** @type {any} */ (link);
  };

  before(async () => {
    vault = await copyFixture(COMPANY_VAULT);
    await addRuntimeNotes(vault.root);
    await writeFiles(vault.root, {
      'Inbox/Café Board.md': '# Board\n\nWritten with a decomposed file name. See [[README]].\n',
      'Inbox/Pointer.md': 'Points at [[Café Board]] and at [[Café Board]].\n',
    });
    ({ index } = await openIndex(vault.root));
  });
  after(async () => {
    await index.close();
    await vault.cleanup();
  });

  it('indexes all 23 committed notes plus the notes written at test time', () => {
    assert.equal(index.notes.size, 23 + 5 + 2);
    assert.ok(index.notes.has('Inbox/Empty.md'));
    assert.equal(index.notes.get('Inbox/Empty.md').wordCount, 0);
    assert.equal(index.notes.get('Inbox/Empty.md').title, 'Empty');
  });

  it('resolves duplicate basenames by the tie-break rules', () => {
    const lanternRoadmap = 'Projects/Lantern/Roadmap.md';
    const pelicanRoadmap = 'Projects/Pelican/Roadmap.md';
    assert.deepEqual(
      [linkOf('Projects/Lantern/Overview.md', 'Roadmap').to, linkOf('Projects/Lantern/Overview.md', 'Roadmap').ambiguous],
      [lanternRoadmap, true],
    );
    assert.deepEqual(
      [linkOf('Projects/Pelican/Overview.md', 'Roadmap').to, linkOf('Projects/Pelican/Overview.md', 'Roadmap').ambiguous],
      [pelicanRoadmap, true],
    );
    assert.equal(linkOf(lanternRoadmap, 'Overview').to, 'Projects/Lantern/Overview.md');
    const kickoff = 'Meetings/2032/04/2032-04-05 Lantern Kickoff.md';
    assert.deepEqual([linkOf(kickoff, 'Overview').to, linkOf(kickoff, 'Overview').ambiguous], ['Meetings/Overview.md', true], 'fewest segments');
    const review = 'Meetings/2032/05/2032-05-03 Quarterly Review.md';
    assert.deepEqual([linkOf(review, 'Roadmap').to, linkOf(review, 'Roadmap').ambiguous], [lanternRoadmap, true], 'same length, code point order');
    assert.deepEqual(index.graph.outEdges(review).get(lanternRoadmap), { count: 2, embed: true, line: 10 });
    assert.deepEqual([linkOf(lanternRoadmap, '../Pelican/Roadmap').to, linkOf(lanternRoadmap, '../Pelican/Roadmap').ambiguous], [pelicanRoadmap, false]);
    assert.equal(linkOf(pelicanRoadmap, '../Lantern/Roadmap.md').to, lanternRoadmap);
    assert.equal(linkOf('Projects/Lantern/Overview.md', 'Pelican/Overview').to, 'Projects/Pelican/Overview.md');
    assert.equal(linkOf('Projects/Lantern/Overview.md', 'Specs/Routing Engine').to, 'Projects/Lantern/Specs/Routing Engine.md');
    assert.equal(index.stats().links.ambiguous, 5);
  });

  it('resolves aliases, case-insensitive paths, self links and attachments', () => {
    assert.equal(linkOf('README.md', 'Toby').to, 'People/Tobias Reinholt.md');
    assert.equal(linkOf('People/Wen Li.md', 'IC').to, 'People/Ines Carvalho.md');
    assert.equal(linkOf('Meetings/Overview.md', 'Amara').to, 'People/Amara Nwosu.md');
    assert.equal(linkOf('Inbox/Loose Thought.md', 'Handbook').to, 'README.md');
    assert.equal(linkOf('Inbox/Loose Thought.md', 'projects/lantern/overview').to, 'Projects/Lantern/Overview.md');
    assert.equal(linkOf('Inbox/Loose Thought.md', 'Loose Thought').status, 'self');
    assert.equal(linkOf('Reference/Glossary.md', '').status, 'self');
    assert.equal(linkOf('Projects/Lantern/Specs/Routing Engine.md', 'logo.png').status, 'attachment');
    assert.equal(linkOf('Areas/Ops/On-call.md', 'Org Chart.pdf').status, 'attachment');
    assert.equal(linkOf('Areas/Ops/On-call.md', 'Runbook').block, 'restart');
    assert.equal(linkOf('Areas/Ops/On-call.md', 'Runbook').to, 'Areas/Ops/Runbook.md');
    assert.equal(index.notes.get('Projects/Lantern/Specs/Routing Engine.md').links.some((l) => l.target.includes('Org')), false, 'a Markdown link to a PDF is not a note link');
  });

  it('counts edges and unresolved targets of the committed notes', () => {
    const committed = (/** @type {string} */ id) => !/Caf|Zo|Large Log|Windows Note|Pointer|Board|東/.test(id.normalize('NFC'));
    let edges = 0;
    for (const id of index.graph.ids()) {
      if (!committed(id)) continue;
      for (const target of index.graph.outEdges(id).keys()) if (committed(target)) edges += 1;
    }
    assert.equal(edges, 76);
    assert.deepEqual([...index.unresolved.keys()].sort(byCodePoint), ['customer interviews', 'draft spec v2', 'incident log', 'nobody yet']);
    for (const entry of index.unresolved.values()) assert.equal(entry.count, 1);
    assert.equal(index.graph.degree('People/Ines Carvalho.md').in, 8);
    assert.equal(index.graph.degree('README.md').out, 9);
    assert.deepEqual(index.graph.degree('Inbox/Empty.md'), { in: 0, out: 0, total: 0 });
    const kickoff = 'Meetings/2032/04/2032-04-05 Lantern Kickoff.md';
    assert.equal(index.graph.outEdges(kickoff).get('People/Wen Li.md').count, 2);
  });

  it('keeps masked text out of links and tags', () => {
    const allTags = new Set([...index.notes.values()].flatMap((n) => n.tags));
    for (const tag of ['notatag', 'nottag', 'hiddentag', 'privatetag', '123', 'b', 'anchor']) assert.ok(!allTags.has(tag), tag);
    for (const key of index.unresolved.keys()) {
      assert.ok(!/not a note|also not a link|commented out|obsidian comment|tilde fence/.test(key), key);
    }
    assert.deepEqual(index.notes.get('Areas/Ops/Runbook.md').tags, ['ops', 'ops/incident', 'runbook']);
    assert.deepEqual(index.notes.get('People/Tobias Reinholt.md').tags, ['person', 'team/portal']);
    assert.deepEqual(index.notes.get('Areas/Finance/Budget 2032.md').tags, ['finance', 'year/2032']);
  });

  it('keeps tricky frontmatter and flags what it cannot parse', () => {
    const budget = index.notes.get('Areas/Finance/Budget 2032.md');
    assert.equal(budget.title, 'Budget 2032: plan & actuals');
    assert.deepEqual(budget.fmWarnings, []);
    assert.deepEqual(budget.frontmatter.fiscal, { year: 2032, currency: 'EUR', split: { routing: 0.6, portal: 0.25, ops: 0.15 } });
    assert.equal(budget.frontmatter.quoted, 'It\'s "fine" # not a comment');
    assert.equal(budget.frontmatter.empty, null);
    assert.equal(budget.frontmatter.flag, false);
    const tricky = index.notes.get('Reference/Tricky YAML.md');
    assert.ok(tricky.fmWarnings.length >= 1);
    assert.equal(tricky.title, 'Tricky YAML');
    assert.equal(index.notes.get('README.md').title, 'Quillmoor Handbook');
    assert.equal(index.get('Quillmoor Handbook').id, 'README.md');
    assert.equal(index.get('Start Here').id, 'README.md');
  });

  it('refuses ambiguous references to duplicate basenames and accepts qualified ones', async () => {
    const error = await expectCode(() => index.get('Overview'), 'AMBIGUOUS_NOTE');
    assert.deepEqual(error.details.candidates, ['Meetings/Overview.md', 'Projects/Lantern/Overview.md', 'Projects/Pelican/Overview.md']);
    assert.equal(index.get('Lantern/Overview').id, 'Projects/Lantern/Overview.md');
    assert.equal(index.get('Meetings/Overview').id, 'Meetings/Overview.md');
    assert.equal(index.get('Lantern').id, 'Projects/Lantern/Overview.md', 'by title');
    assert.equal(index.get('Nwosu, A.').id, 'People/Amara Nwosu.md', 'by an alias that contains a comma');
    assert.equal(index.get('李雯').id, 'People/Wen Li.md');
  });

  it('indexes unicode file names and resolves them in either normalisation form', async () => {
    const cafe = idOf('Reference/Café Ångström.md');
    const zoe = idOf('People/Zoë Müller.md');
    const tokyo = idOf('Inbox/東京オフィス.md');
    assert.deepEqual(index.graph.neighbors(zoe, 'in').sort(byCodePoint), [cafe, tokyo, idOf('Reference/Large Log.md'), idOf('Reference/Windows Note.md')].sort(byCodePoint));
    assert.deepEqual(index.graph.neighbors(zoe, 'out'), [cafe]);
    assert.equal(index.get('Café Ångström').id, cafe);
    assert.equal(index.get('Café Ångström').id, cafe);
    assert.equal(index.get('Coffee Corner').id, cafe);
    assert.equal(index.get('東京オフィス').id, tokyo);
    assert.deepEqual(index.notes.get(cafe).tags, ['café']);
    assert.equal(index.bm25.search(tokenize('espresso'))[0].id, cafe);
    assert.equal(index.bm25.search(tokenize('事務所'))[0].id, tokyo);
    assert.ok(index.bm25.search(tokenize('muller')).some((hit) => hit.id === zoe));
    assert.equal(await index.readText(tokyo), await fs.readFile(abs(vault.root, tokyo), 'utf8'));

    const board = idOf('Inbox/Café Board.md');
    assert.equal(index.get('Café Board').id, board);
    assert.equal(index.get('Café Board').id, board);
    const pointer = index.notes.get('Inbox/Pointer.md');
    assert.deepEqual(pointer.links.map((l) => l.to), [board, board]);
    assert.equal(index.graph.outEdges('Inbox/Pointer.md').get(board).count, 2);
  });

  it('indexes a large note within its limits', () => {
    const large = index.notes.get('Reference/Large Log.md');
    assert.ok(large.size > 100000);
    assert.equal(large.headings.length, 121);
    assert.equal(large.links.length, 120);
    assert.ok(large.chunks.length <= 12);
    assert.equal(index.graph.outEdges('Reference/Large Log.md').get(idOf('People/Zoë Müller.md')).count, 120);
    assert.equal(index.bm25.search(tokenize('zzlargeend'))[0].id, 'Reference/Large Log.md');
  });

  it('parses a CRLF note', () => {
    const note = index.notes.get('Reference/Windows Note.md');
    assert.equal(note.title, 'Windows Note');
    assert.deepEqual(note.tags, ['crlf']);
    assert.equal(note.frontmatter.status, 'draft');
    assert.deepEqual(note.headings.map((h) => [h.text, h.line]), [['Windows Note', 5], ['Section', 9]]);
  });
});

describe('VaultIndex: renames that only change letter case', () => {
  /** @returns {Promise<boolean>} true when the temp folder is on a case-insensitive file system */
  async function caseInsensitive() {
    const vault = await makeVault({ 'Probe.md': 'x\n' });
    try {
      await fs.lstat(path.join(vault.root, 'probe.md'));
      return true;
    } catch {
      return false;
    } finally {
      await vault.cleanup();
    }
  }

  it('replaces the old spelling of a renamed note, whichever spelling the event names', async (t) => {
    if (!(await caseInsensitive())) return t.skip('this file system is case-sensitive');
    for (const events of [['Beta.md', 'beta.md'], ['Beta.md'], ['beta.md']]) {
      const vault = await makeVault({ 'Alpha.md': '[[Beta]]\n', 'Beta.md': 'beta\n' });
      const { index } = await openIndex(vault.root);
      try {
        await fs.rename(path.join(vault.root, 'Beta.md'), path.join(vault.root, 'beta.md'));
        await index.refresh(events);
        assert.deepEqual([...index.notes.keys()].sort(byCodePoint), ['Alpha.md', 'beta.md'], `events ${events.join(', ')}`);
        const link = /** @type {any} */ (index.notes.get('Alpha.md')).links[0];
        assert.deepEqual([link.to, link.ambiguous], ['beta.md', false]);
      } finally {
        await index.close();
        await vault.cleanup();
      }
    }
  });

  it('replaces the old spelling of a renamed folder', async (t) => {
    if (!(await caseInsensitive())) return t.skip('this file system is case-sensitive');
    for (const events of [['Dir'], ['dir'], ['Dir', 'dir'], ['dir/A.md']]) {
      const vault = await makeVault({ 'Dir/A.md': 'a\n', 'Dir/B.md': 'b [[A]]\n', 'Dir/pic.png': 'p', 'Top.md': 't\n' });
      const { index } = await openIndex(vault.root);
      try {
        // Two steps: a direct rename that only changes the case is not possible everywhere.
        await fs.rename(path.join(vault.root, 'Dir'), path.join(vault.root, 'dir-tmp'));
        await fs.rename(path.join(vault.root, 'dir-tmp'), path.join(vault.root, 'dir'));
        await index.refresh(events);
        const ids = [...index.notes.keys()].sort(byCodePoint);
        if (events.length === 1 && events[0] === 'dir/A.md') {
          assert.deepEqual(ids, ['Dir/B.md', 'Top.md', 'dir/A.md'], 'only the named file is looked at, its old spelling goes');
        } else {
          assert.deepEqual(ids, ['Top.md', 'dir/A.md', 'dir/B.md'], `events ${events.join(', ')}`);
          assert.deepEqual([...index.attachments], ['dir/pic.png']);
        }
        await index.sweep();
        assert.deepEqual([...index.notes.keys()].sort(byCodePoint), ['Top.md', 'dir/A.md', 'dir/B.md']);
      } finally {
        await index.close();
        await vault.cleanup();
      }
    }
  });
});

describe('VaultIndex: a file and a folder that trade places', () => {
  it('drops the notes of a folder that became a file, and a note that became a folder', async () => {
    const vault = await makeVault({ 'Proj/A.md': 'a\n', 'Proj/B.md': 'b\n', 'Proj/pic.png': 'p', 'X.md': 'x\n', 'Keep.md': 'k\n' });
    const { index } = await openIndex(vault.root);
    try {
      await fs.rm(path.join(vault.root, 'Proj'), { recursive: true });
      await fs.writeFile(path.join(vault.root, 'Proj'), 'now a file');
      await index.refresh(['Proj']);
      assert.deepEqual([...index.notes.keys()].sort(byCodePoint), ['Keep.md', 'X.md']);
      assert.deepEqual([...index.attachments], ['Proj']);

      await fs.rm(path.join(vault.root, 'X.md'));
      await fs.mkdir(path.join(vault.root, 'X.md'));
      await fs.writeFile(path.join(vault.root, 'X.md', 'Inner.md'), 'inner\n');
      await index.refresh(['X.md']);
      assert.deepEqual([...index.notes.keys()].sort(byCodePoint), ['Keep.md', 'X.md/Inner.md']);
    } finally {
      await index.close();
      await vault.cleanup();
    }
  });
});

describe('VaultIndex: limits', () => {
  it('logs a warning once when the note limit cuts the vault', async () => {
    /** @type {Array<[string, any]>} */
    const warnings = [];
    const log = { ...silentLog(), warn: (/** @type {string} */ msg, /** @type {any} */ extra) => warnings.push([msg, extra]) };
    const index = new VaultIndex(makeConfig(FIXTURE_VAULT, { maxNotes: 5 }), log);
    try {
      await index.start();
      const hits = () => warnings.filter(([msg]) => msg.includes('note limit reached'));
      assert.equal(hits().length, 1);
      assert.deepEqual(hits()[0][1], { limit: 5, skipped: 12 });
      await index.sweep();
      assert.equal(hits().length, 1, 'the same count is not logged again');
    } finally {
      await index.close();
    }
    const quiet = new VaultIndex(makeConfig(FIXTURE_VAULT), log);
    try {
      warnings.length = 0;
      await quiet.start();
      assert.equal(warnings.length, 0);
    } finally {
      await quiet.close();
    }
  });

  it('caps links per note and in total, and reports what was left out', async () => {
    const many = (/** @type {string} */ prefix, /** @type {number} */ n) => Array.from({ length: n }, (_, i) => `[[${prefix}${i}]]`).join('\n');
    const vault = await makeVault({ 'A.md': many('a', 30), 'B.md': many('b', 30), 'C.md': many('c', 5), 'D.md': 'plain\n' });
    const { index } = await openIndex(vault.root, { maxLinksPerNote: 20, maxLinksTotal: 45 });
    try {
      const count = (/** @type {string} */ id) => /** @type {any} */ (index.notes.get(id)).links.length;
      assert.deepEqual([count('A.md'), count('B.md'), count('C.md')], [20, 20, 5]);
      assert.equal(index.linkTotal, 45);
      assert.equal(index.stats().index.skipped.links_over_limit, 20);
      assert.equal(index.stats().links.unresolved_occurrences, 45);

      // A fourth note finds no room. Removing a note frees room for the next change.
      await fs.writeFile(path.join(vault.root, 'D.md'), many('d', 10));
      await index.refresh(['D.md']);
      assert.equal(count('D.md'), 0);
      assert.equal(index.stats().index.skipped.links_over_limit, 30);
      await fs.rm(path.join(vault.root, 'C.md'));
      await fs.appendFile(path.join(vault.root, 'D.md'), '\n');
      await index.refresh(['C.md', 'D.md']);
      assert.equal(count('D.md'), 5);
      assert.equal(index.linkTotal, 45);
    } finally {
      await index.close();
      await vault.cleanup();
    }
  });

  it('drops many attachments in one refresh without a quadratic scan', async () => {
    /** @type {Record<string, string>} */
    const files = { 'Note.md': 'n\n' };
    for (let i = 0; i < 4000; i++) files[`assets/f${i}.bin`] = '';
    const vault = await makeVault(files);
    const { index } = await openIndex(vault.root);
    try {
      assert.equal(index.attachments.size, 4000);
      await fs.rm(path.join(vault.root, 'assets'), { recursive: true });
      const started = Date.now();
      await index.refresh(Array.from({ length: 4000 }, (_, i) => `assets/f${i}.bin`));
      assert.equal(index.attachments.size, 0);
      assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    } finally {
      await index.close();
      await vault.cleanup();
    }
  });
});

describe('VaultIndex: cache trust', () => {
  it('ignores a cache file that other users can write', { skip: process.platform === 'win32' }, async () => {
    const vault = await copyFixture();
    const cacheDir = path.join(vault.base, 'cache');
    try {
      const first = await openIndex(vault.root, { cacheDir });
      await first.index.close();
      const file = path.join(cacheDir, 'index.json');
      const second = await openIndex(vault.root, { cacheDir });
      assert.equal(second.index.stats().index.from_cache, 17);
      await second.index.close();

      await fs.chmod(file, 0o666);
      assert.equal(await loadIndexCache(first.config), null);
      const third = await openIndex(vault.root, { cacheDir });
      assert.equal(third.index.stats().index.from_cache, 0);
      await third.index.close();
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600, 'the next save writes a private file again');
    } finally {
      await vault.cleanup();
    }
  });
});
