// @ts-check
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { createNote, appendToNote, updateFrontmatter } from '../src/vault/writer.js';
import { parseFrontmatter } from '../src/vault/frontmatter.js';
import {
  COMPANY_VAULT,
  closeCtx,
  connectClient,
  copyFixture,
  exitWatchdog,
  expectCode,
  listFiles,
  makeVault,
  openContext,
  tempLeftovers,
  trySymlink,
  noteText,
} from './helpers.js';
import { callError, callJson, callRaw } from './legacy.js';
import { ID } from './fixture-facts.js';

after(() => exitWatchdog());

const WRITE_TOOLS = ['create_note', 'append_to_note', 'update_frontmatter'];

/**
 * A writable context and client on a temp vault. `files` builds a small vault, otherwise the fixture is copied.
 * @param {{ files?: Record<string, string>, source?: string, overrides?: Record<string, any> }} [options]
 */
async function writable({ files, source, overrides = {} } = {}) {
  const vault = files ? await makeVault(files) : await copyFixture(source);
  const ctx = await openContext(vault.root, { allowWrite: true, ...overrides });
  const client = await connectClient(ctx);
  /** @param {string} rel */
  const abs = (rel) => path.join(vault.root, rel);
  return {
    vault,
    ctx,
    client,
    abs,
    read: (/** @type {string} */ rel) => fsp.readFile(abs(rel), 'utf8'),
    exists: (/** @type {string} */ rel) => fsp.lstat(abs(rel)).then(() => true, () => false),
    close: async () => {
      await client.close();
      await closeCtx(ctx);
      await vault.cleanup();
    },
  };
}

/**
 * Every file of a vault with its bytes, for "nothing else changed" checks.
 * @param {string} root
 */
async function snapshot(root) {
  /** @type {Map<string, string>} */
  const out = new Map();
  for (const rel of await listFiles(root)) {
    const stat = await fsp.lstat(path.join(root, rel));
    out.set(rel, stat.isSymbolicLink() ? '<symlink>' : (await fsp.readFile(path.join(root, rel))).toString('base64'));
  }
  return out;
}

/**
 * @param {Map<string, string>} before
 * @param {Map<string, string>} afterMap
 * @returns {{ added: string[], removed: string[], changed: string[] }}
 */
function diff(before, afterMap) {
  return {
    added: [...afterMap.keys()].filter((key) => !before.has(key)),
    removed: [...before.keys()].filter((key) => !afterMap.has(key)),
    changed: [...before.keys()].filter((key) => afterMap.has(key) && afterMap.get(key) !== before.get(key)),
  };
}

describe('writes are off by default', () => {
  it('does not list or run the write tools without the flag', async () => {
    const vault = await copyFixture();
    const ctx = await openContext(vault.root);
    const client = await connectClient(ctx);
    try {
      const before = await snapshot(vault.root);
      const { tools } = await client.listTools();
      for (const name of WRITE_TOOLS) assert.ok(!tools.some((tool) => tool.name === name), name);
      const calls = /** @type {Array<[string, Record<string, unknown>]>} */ ([
        ['create_note', { path: 'Should Not Exist', content: 'x' }],
        ['append_to_note', { note: 'Home', content: 'x' }],
        ['update_frontmatter', { note: 'Home', set: { a: 1 } }],
      ]);
      for (const [name, args] of calls) {
        const error = await callError(client, name, args);
        assert.ok(['PROTOCOL', 'WRITE_DISABLED'].includes(error.code), `${name}: ${error.code}`);
      }
      assert.deepEqual(diff(before, await snapshot(vault.root)), { added: [], removed: [], changed: [] });
      assert.equal((await callJson(client, 'vault_stats')).writes_enabled, false);
    } finally {
      await client.close();
      await closeCtx(ctx);
      await vault.cleanup();
    }
  });

  it('makes the writer functions throw WRITE_DISABLED, before anything else is checked', async () => {
    const vault = await copyFixture();
    const ctx = await openContext(vault.root);
    try {
      const before = await snapshot(vault.root);
      await expectCode(createNote(ctx, { path: 'Should Not Exist.md', content: 'x' }), 'WRITE_DISABLED');
      await expectCode(createNote(ctx, { path: '../escape.md', content: 'x' }), 'WRITE_DISABLED');
      await expectCode(appendToNote(ctx, { id: ID.H, content: 'x' }), 'WRITE_DISABLED');
      await expectCode(appendToNote(ctx, { id: 'No Such Note', content: 'x' }), 'WRITE_DISABLED');
      await expectCode(updateFrontmatter(ctx, { id: ID.H, set: { a: 1 } }), 'WRITE_DISABLED');
      await expectCode(updateFrontmatter(ctx, { id: ID.H, set: {}, remove: [] }), 'WRITE_DISABLED');
      assert.deepEqual(diff(before, await snapshot(vault.root)), { added: [], removed: [], changed: [] });
      assert.deepEqual(await tempLeftovers(vault.root), []);
    } finally {
      await closeCtx(ctx);
      await vault.cleanup();
    }
  });
});

describe('create_note', () => {
  it('creates a note, adds .md, and makes missing folders', async () => {
    const env = await writable();
    try {
      const before = await snapshot(env.vault.root);
      const content = '# New Idea\n\nA quokka census, linked from [[Home]] and [[Orphan Note]].\n';
      const result = await callJson(env.client, 'create_note', { path: 'Inbox/Deep/Deeper/New Idea', content });
      assert.deepEqual(result, { id: 'Inbox/Deep/Deeper/New Idea.md', created: true, bytes: Buffer.byteLength(content) });
      assert.equal(await env.read('Inbox/Deep/Deeper/New Idea.md'), content);
      assert.deepEqual(diff(before, await snapshot(env.vault.root)), { added: ['Inbox/Deep/Deeper/New Idea.md'], removed: [], changed: [] });
      assert.deepEqual(await tempLeftovers(env.vault.root), []);

      const withExtension = await callJson(env.client, 'create_note', { path: 'Inbox/Second.md', content: 'second\n' });
      assert.equal(withExtension.id, 'Inbox/Second.md');
      assert.ok(!(await env.exists('Inbox/Second.md.md')));
      const empty = await callJson(env.client, 'create_note', { path: 'Inbox/Blank' });
      assert.deepEqual(empty, { id: 'Inbox/Blank.md', created: true, bytes: 0 });
      assert.equal(await env.read('Inbox/Blank.md'), '');
    } finally {
      await env.close();
    }
  });

  it('makes the new note visible to every tool at once', async () => {
    const env = await writable();
    try {
      const generation = env.ctx.index.generation;
      await callJson(env.client, 'create_note', {
        path: 'Inbox/New Idea',
        content: '# New Idea\n\nA quokka census, linked from [[Home]] and [[Orphan Note]]. #fresh\n',
      });
      assert.ok(env.ctx.index.generation > generation);
      assert.ok(env.ctx.index.notes.has('Inbox/New Idea.md'));
      assert.equal((await callJson(env.client, 'backlinks', { note: 'Orphan Note' })).total, 1);
      assert.equal((await callJson(env.client, 'backlinks', { note: 'Home' })).total, 3);
      assert.deepEqual((await callJson(env.client, 'orphans', {})).items, []);
      assert.equal((await callJson(env.client, 'search', { query: 'quokka' })).items[0].id, 'Inbox/New Idea.md');
      assert.deepEqual((await callJson(env.client, 'tag_notes', { tag: 'fresh' })).items.map((/** @type {any} */ i) => i.id), ['Inbox/New Idea.md']);
      assert.equal((await callJson(env.client, 'vault_stats')).vault.notes, 18);
      const read = await callRaw(env.client, 'read_note', { note: 'New Idea' });
      assert.ok(noteText(read).includes('quokka census'));
      await callJson(env.client, 'create_note', { path: 'Missing Page', content: 'Now it exists.\n' });
      const unresolved = await callJson(env.client, 'unresolved_links', {});
      assert.deepEqual(unresolved.items.map((/** @type {any} */ i) => i.target), ['Unwritten Idea'], 'old links to the new name resolve now');
      assert.equal((await callJson(env.client, 'backlinks', { note: 'Missing Page' })).total, 2);
    } finally {
      await env.close();
    }
  });

  it('writes a frontmatter block before the content', async () => {
    const env = await writable();
    try {
      const frontmatter = { status: 'draft', priority: 3, done: false, tags: ['alpha', 'beta'], ratio: 0.5, nothing: null, title: 'Plan: phase two' };
      const result = await callJson(env.client, 'create_note', { path: 'With Props', content: '# With Props\n\nBody text.\n', frontmatter });
      const text = await env.read('With Props.md');
      assert.equal(result.bytes, Buffer.byteLength(text));
      assert.ok(text.startsWith('---\n'));
      assert.ok(text.endsWith('---\n# With Props\n\nBody text.\n'));
      assert.match(text, /^status: draft$/m);
      assert.match(text, /^priority: 3$/m);
      assert.match(text, /^done: false$/m);
      assert.match(text, /^tags:\n {2}- alpha\n {2}- beta$/m);
      assert.match(text, /^nothing:\s*$/m);
      assert.match(text, /^title: "Plan: phase two"$/m);
      const parsed = parseFrontmatter(text);
      assert.deepEqual(parsed.data, frontmatter);
      assert.equal(parsed.editable, true);
      assert.deepEqual(env.ctx.index.notes.get('With Props.md').frontmatter, frontmatter);
      assert.deepEqual((await callJson(env.client, 'notes_by_frontmatter', { key: 'status', value: 'draft' })).items, [
        { id: 'With Props.md', title: 'Plan: phase two', value: 'draft' },
      ]);
    } finally {
      await env.close();
    }
  });

  it('keeps frontmatter that is written inside the content', async () => {
    const env = await writable();
    try {
      const content = '---\ntags: [inline]\n---\nBody.\n';
      await callJson(env.client, 'create_note', { path: 'Inline Props', content });
      assert.equal(await env.read('Inline Props.md'), content);
      assert.deepEqual(env.ctx.index.notes.get('Inline Props.md').tags, ['inline']);
      const both = await callError(env.client, 'create_note', { path: 'Both', content, frontmatter: { a: 1 } });
      assert.equal(both.code, 'INVALID_ARGUMENT');
      assert.ok(!(await env.exists('Both.md')));
      const nested = await callError(env.client, 'create_note', { path: 'Nested', content: 'x', frontmatter: { owner: { name: 'x' } } });
      assert.ok(['PROTOCOL', 'INVALID_ARGUMENT'].includes(nested.code));
      assert.ok(!(await env.exists('Nested.md')));
    } finally {
      await env.close();
    }
  });

  it('never overwrites: an existing note, another letter case, or a file the index has not seen', async () => {
    const env = await writable();
    try {
      await fsp.writeFile(env.abs('Unseen.md'), 'written behind the back of the index\n');
      await fsp.writeFile(env.abs('Daily/Scratch.MD'), 'upper case extension\n');
      const before = await snapshot(env.vault.root);
      for (const target of ['Home', 'Home.md', 'home', 'HOME.MD', 'projects/tide clock', 'People/Mira Okafor.md', 'Unseen', 'Unseen.md']) {
        const error = await callError(env.client, 'create_note', { path: target, content: 'replacement text\n' });
        assert.equal(error.code, 'ALREADY_EXISTS', target);
        assert.ok(!error.message.includes(env.vault.root), 'no absolute path in the message');
      }
      assert.deepEqual(diff(before, await snapshot(env.vault.root)), { added: [], removed: [], changed: [] });
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
    } finally {
      await env.close();
    }
  });

  it('lets exactly one of several concurrent creates win', async () => {
    const env = await writable();
    try {
      const attempts = Array.from({ length: 8 }, (_, i) => createNote(env.ctx, { path: 'Race/Winner.md', content: `attempt ${i}\n` }));
      const results = await Promise.allSettled(attempts);
      const won = results.map((r, i) => (r.status === 'fulfilled' ? i : -1)).filter((i) => i >= 0);
      assert.equal(won.length, 1, 'one create succeeds');
      for (const result of results) {
        if (result.status === 'rejected') assert.equal(result.reason.code, 'ALREADY_EXISTS');
      }
      assert.equal(await env.read('Race/Winner.md'), `attempt ${won[0]}\n`);
      assert.deepEqual(await listFiles(env.abs('Race')), ['Winner.md']);
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
    } finally {
      await env.close();
    }
  });

  it('refuses characters that are unsafe in file names or in links', async () => {
    const env = await writable();
    try {
      const before = await snapshot(env.vault.root);
      for (const ch of ['<', '>', ':', '"', '|', '?', '*', '#', '^', '[', ']', '\\', '\u0000', '\u0001', '\n', '\t', '\u007f']) {
        for (const target of [`Bad${ch}Name`, `Bad${ch}Folder/Name`]) {
          const error = await callError(env.client, 'create_note', { path: target, content: 'x' });
          assert.equal(error.code, 'INVALID_PATH', JSON.stringify(target));
        }
      }
      assert.deepEqual(diff(before, await snapshot(env.vault.root)), { added: [], removed: [], changed: [] });
    } finally {
      await env.close();
    }
  });

  it('refuses traversal, absolute paths, dot segments and over-long names', async () => {
    const env = await writable();
    try {
      const before = await snapshot(env.vault.root);
      const outsideBefore = await listFiles(env.vault.base);
      const targets = [
        '../Outside',
        '../../Outside.md',
        'Projects/../../Outside',
        'Projects/../Sideways',
        '..',
        '.',
        './Dotted',
        'A/./B',
        'A//B',
        '/etc/vgm-test-note',
        `${env.vault.base}/Absolute`,
        `${env.vault.root}/Inside But Absolute`,
        '.hidden/New Note',
        '.obsidian/New Note',
        'Projects/.secret',
        'Projects/.dir/Note',
        ' ',
        'Trailing/',
        `${'a'.repeat(260)}`,
        `${'\u00e9'.repeat(130)}`,
        `${'d'.repeat(256)}/Note`,
      ];
      for (const target of targets) {
        const error = await callError(env.client, 'create_note', { path: target, content: 'escape attempt\n' });
        assert.ok(['INVALID_PATH', 'PATH_OUTSIDE_VAULT', 'IGNORED_PATH'].includes(error.code), `${JSON.stringify(target.slice(0, 40))}: ${error.code}`);
        assert.ok(!error.message.includes(env.vault.base), 'no absolute path in the message');
      }
      const tooLong = await callError(env.client, 'create_note', { path: `${'Folder/'.repeat(80)}Note`, content: 'x' });
      assert.ok(['PROTOCOL', 'INVALID_PATH', 'INVALID_ARGUMENT'].includes(tooLong.code));
      assert.deepEqual(diff(before, await snapshot(env.vault.root)), { added: [], removed: [], changed: [] });
      assert.deepEqual(await listFiles(env.vault.base), outsideBefore, 'nothing was written next to the vault');
      await assert.rejects(fsp.stat('/etc/vgm-test-note.md'), { code: 'ENOENT' });

      // "~" is an ordinary folder name. It is not expanded to the home directory.
      const tilde = await callJson(env.client, 'create_note', { path: '~/Tilde Note', content: 'stays in the vault\n' });
      assert.equal(tilde.id, '~/Tilde Note.md');
      assert.equal(await env.read('~/Tilde Note.md'), 'stays in the vault\n');
    } finally {
      await env.close();
    }
  });

  it('refuses ignored paths and creates no folder for them', async () => {
    const env = await writable({ overrides: { ignore: ['Private/', '*.draft.md', 'Templates/**'] } });
    try {
      for (const target of ['Private/Diary', 'Private/Deep/Diary', 'Notes/idea.draft.md', 'Templates/New Template', 'node_modules/pkg/Readme']) {
        const error = await callError(env.client, 'create_note', { path: target, content: 'x' });
        assert.ok(['IGNORED_PATH', 'INVALID_PATH'].includes(error.code), `${target}: ${error.code}`);
      }
      assert.equal((await callError(env.client, 'create_note', { path: 'Private/Diary', content: 'x' })).code, 'IGNORED_PATH');
      assert.ok(!(await env.exists('Private')));
      assert.ok(!(await env.exists('Notes')));
      assert.ok(!(await env.exists('node_modules')));
      const fine = await callJson(env.client, 'create_note', { path: 'Public/Diary', content: 'x' });
      assert.equal(fine.id, 'Public/Diary.md');
    } finally {
      await env.close();
    }
  });

  it('refuses a note over the size limit, counted in bytes', async () => {
    const env = await writable({ overrides: { maxFileSize: 1000 } });
    try {
      assert.equal((await callError(env.client, 'create_note', { path: 'Big', content: 'x'.repeat(1001) })).code, 'FILE_TOO_LARGE');
      assert.equal((await callError(env.client, 'create_note', { path: 'Wide', content: '\u20ac'.repeat(400) })).code, 'FILE_TOO_LARGE');
      assert.equal((await callError(env.client, 'create_note', { path: 'Props', content: 'x'.repeat(990), frontmatter: { key: 'value' } })).code, 'FILE_TOO_LARGE');
      for (const name of ['Big.md', 'Wide.md', 'Props.md']) assert.ok(!(await env.exists(name)), name);
      const fits = await callJson(env.client, 'create_note', { path: 'Fits', content: 'x'.repeat(1000) });
      assert.equal(fits.bytes, 1000);
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
    } finally {
      await env.close();
    }
  });

  it('refuses to create through a symlinked folder that leaves the vault', async (t) => {
    const env = await writable();
    try {
      const outside = path.join(env.vault.base, 'outside');
      await fsp.mkdir(outside);
      await fsp.writeFile(path.join(outside, 'Existing.md'), 'outside the vault\n');
      if (!(await trySymlink(outside, env.abs('Linked Dir'), 'dir'))) return t.skip('symlinks are not permitted here');
      for (const target of ['Linked Dir/Note', 'Linked Dir/New Folder/Note', 'Linked Dir/Existing']) {
        const error = await callError(env.client, 'create_note', { path: target, content: 'escape attempt\n' });
        assert.ok(['PATH_OUTSIDE_VAULT', 'INVALID_PATH'].includes(error.code), `${target}: ${error.code}`);
      }
      assert.deepEqual(await listFiles(outside), ['Existing.md']);
      assert.equal(await fsp.readFile(path.join(outside, 'Existing.md'), 'utf8'), 'outside the vault\n');
    } finally {
      await env.close();
    }
  });

  it('refuses a path below a file', async () => {
    const env = await writable();
    try {
      const before = await snapshot(env.vault.root);
      const result = await callRaw(env.client, 'create_note', { path: 'Home.md/Child', content: 'x' });
      assert.equal(result.isError, true);
      assert.deepEqual(diff(before, await snapshot(env.vault.root)), { added: [], removed: [], changed: [] });
    } finally {
      await env.close();
    }
  });

  it('accepts unicode names and spaces', async () => {
    const env = await writable();
    try {
      const result = await callJson(env.client, 'create_note', { path: 'Notizen/\u00dcber caf\u00e9 \u6771\u4eac', content: 'Gr\u00fc\u00dfe.\n' });
      assert.equal(result.id.normalize('NFC'), 'Notizen/\u00dcber caf\u00e9 \u6771\u4eac.md');
      assert.equal(result.bytes, Buffer.byteLength('Gr\u00fc\u00dfe.\n'));
      const read = await callRaw(env.client, 'read_note', { note: '\u00fcber caf\u00e9 \u6771\u4eac' });
      assert.equal(noteText(read), 'Gr\u00fc\u00dfe.\n');
    } finally {
      await env.close();
    }
  });
});

describe('append_to_note', () => {
  /**
   * @param {string} original
   * @param {{ content: string, heading?: string }} args
   */
  async function appended(original, args) {
    const env = await writable({ files: { 'Note.md': original } });
    try {
      const result = await callJson(env.client, 'append_to_note', { note: 'Note', ...args });
      const text = await env.read('Note.md');
      assert.equal(result.id, 'Note.md');
      assert.equal(result.appended, true);
      assert.equal(result.bytes, Buffer.byteLength(text));
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
      return { result, text };
    } finally {
      await env.close();
    }
  }

  it('appends at the end with exactly one line ending before and after', async () => {
    assert.equal((await appended('abc', { content: 'def' })).text, 'abc\ndef\n');
    assert.equal((await appended('abc\n', { content: 'def' })).text, 'abc\ndef\n');
    assert.equal((await appended('abc\n', { content: 'def\n' })).text, 'abc\ndef\n');
    assert.equal((await appended('abc\n\n', { content: 'def' })).text, 'abc\n\ndef\n');
    assert.equal((await appended('', { content: 'first line' })).text, 'first line\n');
    assert.equal((await appended('abc\n', { content: 'one\n\ntwo\n- [[Link]]' })).text, 'abc\none\n\ntwo\n- [[Link]]\n');
    const plain = await appended('abc\n', { content: 'def' });
    assert.deepEqual(Object.keys(plain.result).sort(), ['appended', 'bytes', 'id'], 'no section without a heading');
  });

  it('keeps the frontmatter and everything before the new text byte for byte', async () => {
    const original = '---\ntags: [keep]\n# comment\ncount: 1\n---\n# Title\n\nBody with trailing spaces   \n\tand a tab.\n';
    const { text } = await appended(original, { content: 'tail' });
    assert.equal(text, `${original}tail\n`);
  });

  it('appends to the end of a section and keeps its trailing blank lines after the new text', async () => {
    const original = '# T\n\n## A\n\nalpha\n\n\n## B\n\nbeta\n';
    const { text, result } = await appended(original, { content: 'new line', heading: 'A' });
    assert.equal(text, '# T\n\n## A\n\nalpha\nnew line\n\n\n## B\n\nbeta\n');
    assert.equal(result.section, 'A');
    assert.equal((await appended(original, { content: 'new line\n', heading: 'A' })).text, '# T\n\n## A\n\nalpha\nnew line\n\n\n## B\n\nbeta\n');
    assert.equal((await appended(original, { content: 'x\n\ny', heading: 'A' })).text, '# T\n\n## A\n\nalpha\nx\n\ny\n\n\n## B\n\nbeta\n');
  });

  it('handles the last section, an empty section and a section with subsections', async () => {
    assert.equal((await appended('# T\n\n## A\n\nalpha\n', { content: 'new', heading: 'A' })).text, '# T\n\n## A\n\nalpha\nnew\n');
    assert.equal((await appended('# T\n\n## A\n\nalpha', { content: 'new', heading: 'A' })).text, '# T\n\n## A\n\nalpha\nnew\n');
    assert.equal((await appended('## A\n\n## B\n\nbeta\n', { content: 'new', heading: 'A' })).text, '## A\nnew\n\n## B\n\nbeta\n');
    assert.equal(
      (await appended('## A\n\na\n\n### A1\n\na1\n\n## B\n\nb\n', { content: 'new', heading: 'A' })).text,
      '## A\n\na\n\n### A1\n\na1\nnew\n\n## B\n\nb\n',
      'a section runs to the next heading of the same or a higher level',
    );
    assert.equal(
      (await appended('## A\n\na\n\n### A1\n\na1\n\n## B\n\nb\n', { content: 'new', heading: 'A1' })).text,
      '## A\n\na\n\n### A1\n\na1\nnew\n\n## B\n\nb\n',
    );
    assert.equal((await appended('# T\n\nintro\n\n## A\n\na\n', { content: 'new', heading: 'T' })).text, '# T\n\nintro\n\n## A\n\na\nnew\n');
  });

  it('matches headings without regard to case and takes the first of two', async () => {
    const original = '## Log\n\none\n\n## Other\n\nx\n\n## Log\n\ntwo\n';
    for (const heading of ['Log', 'log', '  LOG ', '## Log', '#Log']) {
      const { text, result } = await appended(original, { content: 'entry', heading });
      assert.equal(text, '## Log\n\none\nentry\n\n## Other\n\nx\n\n## Log\n\ntwo\n', heading);
      assert.equal(result.section, 'Log');
    }
  });

  it('does not create a missing heading and does not take headings inside code', async () => {
    const original = '# T\n\n```\n## Fenced\n```\n\n## Real\n\ntext\n';
    const env = await writable({ files: { 'Note.md': original } });
    try {
      const stat = await fsp.stat(env.abs('Note.md'));
      for (const heading of ['Nope', 'Fenced']) {
        const error = await callError(env.client, 'append_to_note', { note: 'Note', content: 'x', heading });
        assert.equal(error.code, 'HEADING_NOT_FOUND', heading);
        assert.ok(error.headings.some((/** @type {string} */ h) => h.includes('Real')));
        assert.ok(!error.headings.some((/** @type {string} */ h) => h.includes('Fenced')));
      }
      assert.equal(await env.read('Note.md'), original);
      assert.equal((await fsp.stat(env.abs('Note.md'))).mtimeMs, stat.mtimeMs, 'the file was not rewritten');
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
    } finally {
      await env.close();
    }
  });

  it('keeps CRLF line endings', async () => {
    assert.equal((await appended('a\r\nb\r\n', { content: 'c\nd' })).text, 'a\r\nb\r\nc\r\nd\r\n');
    assert.equal((await appended('a\r\nb', { content: 'c' })).text, 'a\r\nb\r\nc\r\n');
    assert.equal((await appended('a\r\nb\r\n', { content: 'c\r\nd\r\n' })).text, 'a\r\nb\r\nc\r\nd\r\n');
    assert.equal(
      (await appended('## A\r\n\r\nalpha\r\n\r\n## B\r\n\r\nbeta\r\n', { content: 'new\nlines', heading: 'A' })).text,
      '## A\r\n\r\nalpha\r\nnew\r\nlines\r\n\r\n## B\r\n\r\nbeta\r\n',
    );
  });

  it('resolves the note by path or file name and refreshes the index', async () => {
    const env = await writable();
    try {
      const before = await snapshot(env.vault.root);
      const result = await callJson(env.client, 'append_to_note', { note: 'Mira Okafor', content: 'Also mentors [[Orphan Note]]. Keyword: marmoset. #mentor' });
      assert.equal(result.id, ID.MO);
      assert.deepEqual(diff(before, await snapshot(env.vault.root)), { added: [], removed: [], changed: [ID.MO] });
      assert.ok((await env.read(ID.MO)).endsWith('[[Jonas Weller]].\nAlso mentors [[Orphan Note]]. Keyword: marmoset. #mentor\n'));
      assert.deepEqual((await callJson(env.client, 'backlinks', { note: 'Orphan Note' })).items.map((/** @type {any} */ i) => i.id), [ID.MO]);
      assert.equal((await callJson(env.client, 'search', { query: 'marmoset' })).items[0].id, ID.MO);
      assert.deepEqual((await callJson(env.client, 'tag_notes', { tag: 'mentor' })).items.map((/** @type {any} */ i) => i.id), [ID.MO]);
      const section = await callJson(env.client, 'append_to_note', { note: '[[Projects/Tide Clock]]', heading: 'design', content: 'Checked by [[Mira]].' });
      assert.deepEqual(section, { id: ID.TC, appended: true, bytes: Buffer.byteLength(await env.read(ID.TC)), section: 'Design' });
      assert.ok((await env.read(ID.TC)).includes('[noise](../Concepts/Signal%20Noise.md) note.\nChecked by [[Mira]].\n\n## Open questions'));
      assert.ok((await callJson(env.client, 'outlinks', { note: ID.TC })).items.some((/** @type {any} */ i) => i.id === ID.MO));
    } finally {
      await env.close();
    }
  });

  it('does not let a note take over a write through an alias or a title', async () => {
    const env = await writable({
      files: {
        'Clippings/Web Article.md': '---\naliases: [Inbox, Daily Log]\ntitle: Todo\n---\nclipped text\n',
        'C.md': 'c\n',
        'C# Notes.md': 'notes\n',
      },
    });
    try {
      const before = await snapshot(env.vault.root);
      for (const note of ['Inbox', 'Daily Log', 'Todo']) {
        const err = await callError(env.client, 'append_to_note', { note, content: 'x' });
        assert.equal(err.code, 'NOTE_NOT_FOUND', note);
        assert.deepEqual(err.suggestions, [{ id: 'Clippings/Web Article.md', title: 'Todo' }], note);
        assert.equal((await callError(env.client, 'update_frontmatter', { note, set: { a: 1 } })).code, 'NOTE_NOT_FOUND', note);
      }
      assert.deepEqual(diff(before, await snapshot(env.vault.root)), { added: [], removed: [], changed: [] });
      // Reading through the alias still works, and the file name is a valid write target.
      assert.equal((await callJson(env.client, 'backlinks', { note: 'Inbox' })).note.id, 'Clippings/Web Article.md');
      assert.equal((await callJson(env.client, 'append_to_note', { note: 'Web Article', content: 'x' })).id, 'Clippings/Web Article.md');
      // A file name with "#" is the target, not the note named by the text before it.
      assert.equal((await callJson(env.client, 'append_to_note', { note: 'C# Notes', content: 'APPENDED' })).id, 'C# Notes.md');
      assert.equal(await env.read('C.md'), 'c\n');
      assert.equal(await env.read('C# Notes.md'), 'notes\nAPPENDED\n');
    } finally {
      await env.close();
    }
  });

  it('fails without writing for unknown, ambiguous, ignored and oversized targets', async () => {
    const env = await writable({ overrides: { maxFileSize: 1200 } });
    try {
      const before = await snapshot(env.vault.root);
      assert.equal((await callError(env.client, 'append_to_note', { note: 'No Such Note', content: 'x' })).code, 'NOTE_NOT_FOUND');
      assert.equal((await callError(env.client, 'append_to_note', { note: 'Tide Clock', content: 'x' })).code, 'AMBIGUOUS_NOTE');
      for (const note of ['.hidden/Secret.md', '.trash/Deleted', 'attachments/diagram.png', 'Missing Page']) {
        assert.equal((await callError(env.client, 'append_to_note', { note, content: 'x' })).code, 'NOTE_NOT_FOUND', note);
      }
      const traversal = await callError(env.client, 'append_to_note', { note: '../outside.md', content: 'x' });
      assert.ok(['INVALID_PATH', 'PATH_OUTSIDE_VAULT', 'NOTE_NOT_FOUND'].includes(traversal.code));
      assert.equal((await callError(env.client, 'append_to_note', { note: 'Home', content: 'y'.repeat(1200) })).code, 'FILE_TOO_LARGE');
      const empty = await callError(env.client, 'append_to_note', { note: 'Home', content: '' });
      assert.ok(['PROTOCOL', 'INVALID_ARGUMENT'].includes(empty.code));
      assert.deepEqual(diff(before, await snapshot(env.vault.root)), { added: [], removed: [], changed: [] });
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
    } finally {
      await env.close();
    }
  });

  it('keeps the file mode', async (t) => {
    if (process.platform === 'win32') return t.skip('POSIX file modes only');
    const env = await writable();
    try {
      await fsp.chmod(env.abs(ID.OR), 0o640);
      await callJson(env.client, 'append_to_note', { note: 'Orphan Note', content: 'more' });
      assert.equal((await fsp.stat(env.abs(ID.OR))).mode & 0o777, 0o640);
      await callJson(env.client, 'update_frontmatter', { note: 'Orphan Note', set: { seen: true } });
      assert.equal((await fsp.stat(env.abs(ID.OR))).mode & 0o777, 0o640);
    } finally {
      await env.close();
    }
  });

  it('refuses a note that became a symlink after it was indexed', async (t) => {
    const env = await writable();
    try {
      const outside = path.join(env.vault.base, 'outside.md');
      await fsp.writeFile(outside, 'outside the vault\n');
      await fsp.rm(env.abs(ID.OR));
      if (!(await trySymlink(outside, env.abs(ID.OR)))) return t.skip('symlinks are not permitted here');
      assert.ok(env.ctx.index.notes.has(ID.OR), 'the index still lists the note');
      for (const [name, args] of /** @type {Array<[string, Record<string, unknown>]>} */ ([
        ['append_to_note', { note: ID.OR, content: 'x' }],
        ['update_frontmatter', { note: ID.OR, set: { a: 1 } }],
      ])) {
        const error = await callError(env.client, name, args);
        assert.ok(['PATH_OUTSIDE_VAULT', 'INVALID_PATH', 'NOTE_NOT_FOUND'].includes(error.code), `${name}: ${error.code}`);
      }
      assert.equal(await fsp.readFile(outside, 'utf8'), 'outside the vault\n');
      assert.ok((await fsp.lstat(env.abs(ID.OR))).isSymbolicLink(), 'the link itself was not replaced');
    } finally {
      await env.close();
    }
  });
});

describe('update_frontmatter', () => {
  it('replaces one key and leaves every other byte alone', async () => {
    const env = await writable();
    try {
      const before = await env.read(ID.AS);
      const result = await callJson(env.client, 'update_frontmatter', { note: 'Aurora Survey', set: { status: 'done' } });
      const afterText = await env.read(ID.AS);
      assert.equal(afterText, before.replace('status: active', 'status: done'));
      assert.deepEqual(result, {
        id: ID.AS,
        updated: true,
        set: ['status'],
        removed: [],
        frontmatter: { tags: ['project', 'astronomy'], status: 'done', priority: 2, started: '2031-02-10' },
      });
      assert.deepEqual((await callJson(env.client, 'notes_by_frontmatter', { key: 'status', value: 'active' })).items.map((/** @type {any} */ i) => i.id), [ID.TC]);
      assert.deepEqual((await callJson(env.client, 'notes_by_frontmatter', { key: 'status', value: 'done' })).items, [{ id: ID.AS, value: 'done' }]);
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
    } finally {
      await env.close();
    }
  });

  it('adds new keys before the closing line and removes keys with their whole span', async () => {
    const env = await writable();
    try {
      const before = await env.read(ID.TC);
      const result = await callJson(env.client, 'update_frontmatter', {
        note: ID.TC,
        set: { reviewed: true, owner: 'Jonas Weller', score: 4.5 },
        remove: ['tags', 'not there'],
      });
      const afterText = await env.read(ID.TC);
      assert.equal(afterText, before.replace('tags:\n  - project\n  - hardware\n', '').replace('priority: 1\n---', 'priority: 1\nreviewed: true\nowner: Jonas Weller\nscore: 4.5\n---'));
      assert.deepEqual(result.set, ['reviewed', 'owner', 'score']);
      assert.deepEqual(result.removed, ['tags'], 'removing a missing key is not an error');
      assert.deepEqual(result.frontmatter, { status: 'active', priority: 1, reviewed: true, owner: 'Jonas Weller', score: 4.5 });
      assert.deepEqual(env.ctx.index.notes.get(ID.TC).tags, []);
      assert.deepEqual((await callJson(env.client, 'tag_notes', { tag: 'hardware' })).items, []);
    } finally {
      await env.close();
    }
  });

  it('creates a block when the note has none', async () => {
    const env = await writable();
    try {
      const before = await env.read(ID.H);
      const result = await callJson(env.client, 'update_frontmatter', { note: 'Home', set: { aliases: ['Start', 'Front Door'], pinned: true } });
      assert.equal(await env.read(ID.H), `---\naliases:\n  - Start\n  - Front Door\npinned: true\n---\n${before}`);
      assert.deepEqual(result.frontmatter, { aliases: ['Start', 'Front Door'], pinned: true });
      assert.deepEqual((await callJson(env.client, 'outlinks', { note: 'Front Door', limit: 1 })).note.id, ID.H, 'the new alias resolves at once');
      const removeOnly = await callJson(env.client, 'update_frontmatter', { note: 'Orphan Note', remove: ['nothing'] });
      assert.deepEqual(removeOnly.removed, []);
      assert.ok(!(await env.read(ID.OR)).startsWith('---'), 'removing from a note without a block adds no block');
    } finally {
      await env.close();
    }
  });

  it('serialises every value type so that it reads back unchanged', async () => {
    const env = await writable({ files: { 'Note.md': '---\nkeep: 1\n---\nBody\n' } });
    try {
      const values = {
        plain: 'simple text',
        colon: 'key: value',
        hash: 'trailing #comment',
        leading: ' padded ',
        looksTrue: 'true',
        looksNull: 'null',
        looksNumber: '0042',
        looksDate: '2031-03-01',
        dash: '- not a list',
        bracket: '[not, a, list]',
        quote: 'she said "hi"',
        single: "it's",
        backslash: 'C:\\temp\\new',
        emptyText: '',
        multi: 'line one\nline two',
        unicode: 'na\u00efve \u6771\u4eac \u{1F30A}',
        wikilink: '[[Home]]',
        number: 42,
        negative: -3.25,
        zero: 0,
        yes: true,
        no: false,
        nothing: null,
        list: ['a', 'b: c', 3, false, '#tagish', ''],
      };
      const result = await callJson(env.client, 'update_frontmatter', { note: 'Note', set: values });
      const text = await env.read('Note.md');
      assert.deepEqual(parseFrontmatter(text).data, { keep: 1, ...values });
      assert.deepEqual(result.frontmatter, { keep: 1, ...values });
      assert.ok(text.endsWith('---\nBody\n'));
      assert.match(text, /^plain: simple text$/m);
      assert.match(text, /^number: 42$/m);
      assert.match(text, /^yes: true$/m);
      assert.match(text, /^looksTrue: "true"$/m);
      assert.match(text, /^colon: "key: value"$/m);
      assert.match(text, /^nothing:\s*$/m);
      assert.match(text, /^list:\n {2}- a\n/m);
      const again = await callJson(env.client, 'update_frontmatter', { note: 'Note', set: values });
      assert.equal(await env.read('Note.md'), text, 'the same update twice gives the same file');
      assert.deepEqual(again.frontmatter, result.frontmatter);
    } finally {
      await env.close();
    }
  });

  it('keeps comments, blank lines, nested values and odd spacing of untouched keys', async () => {
    const env = await writable({ source: COMPANY_VAULT });
    try {
      const id = 'Areas/Finance/Budget 2032.md';
      const before = await env.read(id);
      const result = await callJson(env.client, 'update_frontmatter', { note: 'Budget 2032', set: { status: 'final', reviewed: '2032-06-01' }, remove: ['empty'] });
      const afterText = await env.read(id);
      const expected = before.replace('status: approved\n', 'status: final\n').replace('empty:\n', '').replace('ratio: 0.75 # trailing comment\n---', 'ratio: 0.75 # trailing comment\nreviewed: 2032-06-01\n---');
      assert.equal(afterText, expected);
      assert.equal(result.frontmatter.status, 'final');
      assert.deepEqual(result.frontmatter.fiscal, { year: 2032, currency: 'EUR', split: { routing: 0.6, portal: 0.25, ops: 0.15 } });
      assert.equal(result.frontmatter.quoted, 'It\'s "fine" # not a comment');
      assert.ok(!('empty' in result.frontmatter));

      const nested = await callJson(env.client, 'update_frontmatter', { note: 'Budget 2032', remove: ['fiscal', 'approvers', 'summary'] });
      const lean = await env.read(id);
      for (const gone of ['fiscal:', 'year: 2032', 'split:', 'approvers:', 'role: Operations', 'summary: |', 'Hold portal spend']) assert.ok(!lean.includes(gone), gone);
      for (const kept of ['note: >-\n  Folded text that should\n  become one line.\n', "quoted: 'It''s \"fine\" # not a comment'\n", 'flag: False\n', '# a full-line comment\n']) {
        assert.ok(lean.includes(kept), kept);
      }
      assert.deepEqual(nested.removed.sort(), ['approvers', 'fiscal', 'summary']);
      assert.ok(lean.endsWith(before.slice(before.indexOf('# Budget 2032'))), 'the body is untouched');
    } finally {
      await env.close();
    }
  });

  it('refuses frontmatter that it cannot edit without loss', async () => {
    const env = await writable({ source: COMPANY_VAULT });
    try {
      const before = await snapshot(env.vault.root);
      const anchors = await callError(env.client, 'update_frontmatter', { note: 'Tricky YAML', set: { status: 'x' } });
      assert.equal(anchors.code, 'FRONTMATTER_UNSUPPORTED');
      assert.equal((await callError(env.client, 'update_frontmatter', { note: 'Tricky YAML', remove: ['title'] })).code, 'FRONTMATTER_UNSUPPORTED');
      assert.deepEqual(diff(before, await snapshot(env.vault.root)), { added: [], removed: [], changed: [] });
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
    } finally {
      await env.close();
    }
    const odd = await writable({
      files: {
        'Twice.md': '---\nstatus: a\nother: 1\nstatus: b\n---\nBody\n',
        'Stray.md': '---\nstatus: a\nthis line is not a key\n---\nBody\n',
        'Tagged.md': '---\nwhen: !!timestamp 2031-01-01\n---\nBody\n',
      },
    });
    try {
      const before = await snapshot(odd.vault.root);
      assert.equal((await callError(odd.client, 'update_frontmatter', { note: 'Twice', set: { status: 'c' } })).code, 'FRONTMATTER_UNSUPPORTED');
      assert.equal((await callError(odd.client, 'update_frontmatter', { note: 'Twice', remove: ['status'] })).code, 'FRONTMATTER_UNSUPPORTED');
      assert.equal((await callError(odd.client, 'update_frontmatter', { note: 'Stray', set: { status: 'c' } })).code, 'FRONTMATTER_UNSUPPORTED');
      assert.equal((await callError(odd.client, 'update_frontmatter', { note: 'Tagged', set: { status: 'c' } })).code, 'FRONTMATTER_UNSUPPORTED');
      assert.deepEqual(diff(before, await snapshot(odd.vault.root)), { added: [], removed: [], changed: [] });
    } finally {
      await odd.close();
    }
  });

  it('rejects empty and contradictory requests', async () => {
    const env = await writable();
    try {
      const before = await snapshot(env.vault.root);
      for (const args of [{ note: 'Home' }, { note: 'Home', set: {} }, { note: 'Home', set: {}, remove: [] }, { note: 'Home', remove: [] }]) {
        assert.equal((await callError(env.client, 'update_frontmatter', args)).code, 'INVALID_ARGUMENT', JSON.stringify(args));
      }
      assert.equal((await callError(env.client, 'update_frontmatter', { note: 'Home', set: { a: 1 }, remove: ['a'] })).code, 'INVALID_ARGUMENT');
      for (const set of [{ nested: { a: 1 } }, { list: [['deep']] }, { list: [{ a: 1 }] }]) {
        const error = await callError(env.client, 'update_frontmatter', { note: 'Home', set });
        assert.ok(['PROTOCOL', 'INVALID_ARGUMENT'].includes(error.code), JSON.stringify(set));
      }
      assert.equal((await callError(env.client, 'update_frontmatter', { note: 'Nowhere', set: { a: 1 } })).code, 'NOTE_NOT_FOUND');
      assert.equal((await callError(env.client, 'update_frontmatter', { note: 'Tide Clock', set: { a: 1 } })).code, 'AMBIGUOUS_NOTE');
      assert.equal((await callError(env.client, 'update_frontmatter', { note: '.hidden/Secret.md', set: { a: 1 } })).code, 'NOTE_NOT_FOUND');
      assert.deepEqual(diff(before, await snapshot(env.vault.root)), { added: [], removed: [], changed: [] });
    } finally {
      await env.close();
    }
  });

  it('keeps CRLF line endings and the size limit', async () => {
    const env = await writable({
      files: { 'Windows.md': '---\r\nstatus: old\r\ntags:\r\n  - a\r\n---\r\nBody\r\n', 'Small.md': `---\nk: v\n---\n${'x'.repeat(950)}\n` },
      overrides: { maxFileSize: 1000 },
    });
    try {
      await callJson(env.client, 'update_frontmatter', { note: 'Windows', set: { status: 'new', added: ['first', 'second'] } });
      assert.equal(await env.read('Windows.md'), '---\r\nstatus: new\r\ntags:\r\n  - a\r\nadded:\r\n  - first\r\n  - second\r\n---\r\nBody\r\n');
      const small = await env.read('Small.md');
      assert.equal((await callError(env.client, 'update_frontmatter', { note: 'Small', set: { long: 'y'.repeat(100) } })).code, 'FILE_TOO_LARGE');
      assert.equal(await env.read('Small.md'), small);
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
    } finally {
      await env.close();
    }
  });

  it('updates tags and aliases in the index', async () => {
    const env = await writable();
    try {
      await callJson(env.client, 'update_frontmatter', { note: 'Signal Noise', set: { tags: ['concept', 'physics/statistics'], aliases: ['Noise Floor'] } });
      assert.deepEqual((await callJson(env.client, 'tag_notes', { tag: 'physics' })).items.map((/** @type {any} */ i) => i.id), [ID.SN]);
      assert.equal((await callJson(env.client, 'backlinks', { note: 'Noise Floor' })).note.id, ID.SN);
      assert.equal((await callJson(env.client, 'backlinks', { note: 'Noise Floor' })).total, 4, 'links are untouched');
      const read = await callRaw(env.client, 'read_note', { note: ID.SN });
      assert.deepEqual(JSON.parse(read.content[0].text).frontmatter, { tags: ['concept', 'physics/statistics'], aliases: ['Noise Floor'] });
      assert.ok(noteText(read).includes('Random variation'));
    } finally {
      await env.close();
    }
  });
});

describe('conflict detection', () => {
  const TEMP_NAME = /\.vgm-\d+-[0-9a-f]+\.tmp$/;

  /**
   * Run `action` while a hook fires each time the writer opens its temp file, which is after the
   * note was read and before the conflict check (section 12). Returns how often the hook fired.
   * @param {import('node:test').TestContext} t
   * @param {(call: number) => Promise<void>} onTempFile
   */
  function hookTempFile(t, onTempFile) {
    const state = { calls: 0 };
    const originalOpen = fsp.open;
    const originalWriteFile = fsp.writeFile;
    let busy = false;
    /** @param {unknown} target */
    const intercept = async (target) => {
      if (busy || typeof target !== 'string' || !TEMP_NAME.test(target)) return;
      busy = true;
      try {
        state.calls += 1;
        await onTempFile(state.calls);
      } finally {
        busy = false;
      }
    };
    t.mock.method(fsp, 'open', async (/** @type {any[]} */ ...args) => {
      await intercept(args[0]);
      return Reflect.apply(originalOpen, fsp, args);
    });
    t.mock.method(fsp, 'writeFile', async (/** @type {any[]} */ ...args) => {
      await intercept(args[0]);
      return Reflect.apply(originalWriteFile, fsp, args);
    });
    return state;
  }

  it('retries once when the note changes while it is edited, and keeps both changes', async (t) => {
    const env = await writable({ files: { 'Note.md': 'original\n' } });
    try {
      const state = hookTempFile(t, async (call) => {
        if (call === 1) await fsp.appendFile(env.abs('Note.md'), 'edited in another program\n');
      });
      const result = await appendToNote(env.ctx, { id: 'Note.md', content: 'appended by the server' });
      t.mock.restoreAll();
      if (state.calls === 0) return t.skip('the writer does not create its temp file through fs.promises');
      assert.equal(state.calls, 2, 'one retry');
      assert.equal(await env.read('Note.md'), 'original\nedited in another program\nappended by the server\n');
      assert.equal(result.bytes, Buffer.byteLength(await env.read('Note.md')));
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
      assert.equal((await callJson(env.client, 'search', { query: 'program' })).items[0].id, 'Note.md');
    } finally {
      t.mock.restoreAll();
      await env.close();
    }
  });

  it('fails with CONFLICT when the note keeps changing, and writes nothing', async (t) => {
    const env = await writable({ files: { 'Note.md': '---\nstatus: old\n---\noriginal\n' } });
    try {
      const state = hookTempFile(t, async (call) => {
        await fsp.appendFile(env.abs('Note.md'), `external edit ${call}\n`);
      });
      const appendError = await expectCode(appendToNote(env.ctx, { id: 'Note.md', content: 'appended by the server' }), ['CONFLICT']).catch((err) => err);
      const calls = state.calls;
      t.mock.restoreAll();
      if (calls === 0) return t.skip('the writer does not create its temp file through fs.promises');
      assert.equal(appendError.code, 'CONFLICT');
      assert.equal(calls, 2, 'one retry, then the error');
      assert.equal(await env.read('Note.md'), '---\nstatus: old\n---\noriginal\nexternal edit 1\nexternal edit 2\n');
      assert.deepEqual(await tempLeftovers(env.vault.root), []);

      hookTempFile(t, async (call) => {
        await fsp.appendFile(env.abs('Note.md'), `second round ${call}\n`);
      });
      const error = await callError(env.client, 'update_frontmatter', { note: 'Note', set: { status: 'new' } });
      t.mock.restoreAll();
      assert.equal(error.code, 'CONFLICT');
      assert.ok(!error.message.includes(env.vault.root));
      const text = await env.read('Note.md');
      assert.ok(text.startsWith('---\nstatus: old\n---\n'), 'the frontmatter was not changed');
      assert.ok(text.endsWith('second round 1\nsecond round 2\n'));
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
    } finally {
      t.mock.restoreAll();
      await env.close();
    }
  });

  it('notices a change that keeps the size but moves the modification time', async (t) => {
    const env = await writable({ files: { 'Note.md': 'aaaa\n' } });
    try {
      let stamp = Date.now() / 1000 + 100;
      const state = hookTempFile(t, async () => {
        await fsp.writeFile(env.abs('Note.md'), 'bbbb\n');
        stamp += 100;
        await fsp.utimes(env.abs('Note.md'), stamp, stamp);
      });
      const error = await appendToNote(env.ctx, { id: 'Note.md', content: 'x' }).then(() => null, (err) => err);
      const calls = state.calls;
      t.mock.restoreAll();
      if (calls === 0) return t.skip('the writer does not create its temp file through fs.promises');
      assert.equal(error?.code, 'CONFLICT');
      assert.equal(await env.read('Note.md'), 'bbbb\n');
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
    } finally {
      t.mock.restoreAll();
      await env.close();
    }
  });

  it('does not bring back a note that was deleted while it was edited', async (t) => {
    const env = await writable({ files: { 'Note.md': 'original\n', 'Other.md': 'other\n' } });
    try {
      const state = hookTempFile(t, async (call) => {
        if (call === 1) await fsp.rm(env.abs('Note.md'));
      });
      const error = await appendToNote(env.ctx, { id: 'Note.md', content: 'x' }).then(() => null, (err) => err);
      const calls = state.calls;
      t.mock.restoreAll();
      if (calls === 0) return t.skip('the writer does not create its temp file through fs.promises');
      assert.ok(['CONFLICT', 'NOTE_NOT_FOUND'].includes(error?.code), String(error?.code));
      assert.ok(!(await env.exists('Note.md')), 'the note stays deleted');
      assert.deepEqual(await listFiles(env.vault.root), ['Other.md']);
    } finally {
      t.mock.restoreAll();
      await env.close();
    }
  });
});

describe('property names that cannot be written', () => {
  it('refuses a "__proto__" key instead of dropping it', async () => {
    const env = await writable({ files: { 'Q.md': 'body\n' } });
    try {
      const args = JSON.parse('{"note":"Q","set":{"__proto__":"x","a":1}}');
      const err = await callError(env.client, 'update_frontmatter', args);
      assert.match(err.message, /__proto__/);
      assert.equal(await env.read('Q.md'), 'body\n', 'nothing was written, not even the other key');
      const create = JSON.parse('{"path":"R","frontmatter":{"__proto__":"x"}}');
      assert.match((await callError(env.client, 'create_note', create)).message, /__proto__/);
      assert.equal(await env.exists('R.md'), false);
      assert.equal(/** @type {any} */ ({}).a, undefined);
      assert.equal((await callJson(env.client, 'update_frontmatter', { note: 'Q', set: { a: 1 } })).updated, true);
    } finally {
      await env.close();
    }
  });
});

describe('files that an edit must not touch', () => {
  it('refuses a note that is not valid UTF-8 and leaves its bytes alone', async () => {
    const latin = Buffer.from([0x23, 0x20, 0x43, 0x61, 0x66, 0xe9, 0x0a, 0x0a, 0x62, 0x6f, 0x64, 0x79, 0x0a]);
    const env = await writable({ files: { 'Other.md': 'x\n' } });
    try {
      await fsp.writeFile(env.abs('Latin.md'), latin);
      await env.ctx.index.refresh(['Latin.md']);
      for (const [tool, args] of /** @type {Array<[string, Record<string, unknown>]>} */ ([
        ['append_to_note', { note: 'Latin', content: 'new line' }],
        ['update_frontmatter', { note: 'Latin', set: { status: 'done' } }],
      ])) {
        const err = await callError(env.client, tool, args);
        assert.equal(err.code, 'IO_ERROR', tool);
        assert.match(err.message, /not valid UTF-8/);
        assert.ok((await fsp.readFile(env.abs('Latin.md'))).equals(latin), `${tool}: the bytes are unchanged`);
      }
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
    } finally {
      await env.close();
    }
  });

  it('keeps a byte order mark and every other byte of a valid note', async () => {
    const env = await writable({ files: { 'Other.md': 'x\n' } });
    try {
      const original = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('# Café ☕ 日本語\r\n\r\nbody\r\n', 'utf8')]);
      await fsp.writeFile(env.abs('Bom.md'), original);
      await env.ctx.index.refresh(['Bom.md']);
      await callJson(env.client, 'append_to_note', { note: 'Bom', content: 'more' });
      const after = await fsp.readFile(env.abs('Bom.md'));
      assert.ok(after.subarray(0, original.length).equals(original), 'the old bytes are a prefix of the new file');
      assert.equal(after.subarray(original.length).toString('utf8'), 'more\r\n');
    } finally {
      await env.close();
    }
  });

  it('refuses a read-only note', { skip: process.platform === 'win32' }, async () => {
    const env = await writable({ files: { 'Locked.md': 'locked\n' } });
    try {
      await fsp.chmod(env.abs('Locked.md'), 0o444);
      const err = await callError(env.client, 'append_to_note', { note: 'Locked', content: 'x' });
      assert.equal(err.code, 'IO_ERROR');
      assert.match(err.message, /read-only/);
      assert.equal((await callError(env.client, 'update_frontmatter', { note: 'Locked', set: { a: 1 } })).code, 'IO_ERROR');
      assert.equal(await env.read('Locked.md'), 'locked\n');
      assert.equal((await fsp.stat(env.abs('Locked.md'))).mode & 0o777, 0o444);
    } finally {
      await fsp.chmod(env.abs('Locked.md'), 0o644).catch(() => {});
      await env.close();
    }
  });

  it('detects an edit that keeps the size and the modification time', async () => {
    const env = await writable({ files: { 'Note.md': 'aaaa\n' } });
    const realOpen = fsp.open;
    try {
      const when = new Date('2031-03-02T10:00:00Z');
      await fsp.utimes(env.abs('Note.md'), when, when);
      await env.ctx.index.refresh(['Note.md']);
      let fired = false;
      /** @type {any} */ (fsp).open = async function (/** @type {any[]} */ ...args) {
        if (!fired && /\.vgm-[^/\\]*\.tmp$/.test(String(args[0]))) {
          fired = true;
          // Another program saves the note: same length, same timestamp, other bytes.
          await fsp.writeFile(env.abs('Note.md'), 'bbbb\n');
          await fsp.utimes(env.abs('Note.md'), when, when);
        }
        return realOpen.apply(fsp, /** @type {any} */ (args));
      };
      const done = await callJson(env.client, 'append_to_note', { note: 'Note', content: 'tail' });
      assert.equal(fired, true);
      assert.equal(done.appended, true);
      assert.equal(await env.read('Note.md'), 'bbbb\ntail\n', 'the other edit is kept, the append lands on top of it');
    } finally {
      /** @type {any} */ (fsp).open = realOpen;
      await env.close();
    }
  });

  it('keeps the creation time of the note on macOS', { skip: process.platform !== 'darwin' }, async () => {
    const env = await writable({ files: { 'Old.md': 'old\n' } });
    try {
      const born = new Date('2020-01-01T00:00:00Z');
      await fsp.utimes(env.abs('Old.md'), born, born);
      const before = await fsp.stat(env.abs('Old.md'));
      if (Math.abs(before.birthtimeMs - born.getTime()) > 2000) return; // This volume does not move creation times.
      await env.ctx.index.refresh(['Old.md']);
      await callJson(env.client, 'append_to_note', { note: 'Old', content: 'new' });
      const after = await fsp.stat(env.abs('Old.md'));
      assert.ok(Math.abs(after.birthtimeMs - born.getTime()) < 2000, `creation time is ${after.birthtime.toISOString()}`);
      assert.ok(Date.now() - after.mtimeMs < 60_000, 'the modification time is now');
      await callJson(env.client, 'update_frontmatter', { note: 'Old', set: { k: 1 } });
      assert.ok(Math.abs((await fsp.stat(env.abs('Old.md'))).birthtimeMs - born.getTime()) < 2000);
    } finally {
      await env.close();
    }
  });
});

describe('write safety across many operations', () => {
  it('never deletes or renames a file and leaves no temp files behind', async () => {
    const env = await writable();
    try {
      const before = await snapshot(env.vault.root);
      /** @type {Array<[string, Record<string, unknown>]>} */
      const operations = [
        ['create_note', { path: 'Log/One', content: 'one [[Home]]\n' }],
        ['create_note', { path: 'Log/One', content: 'again\n' }],
        ['create_note', { path: '../escape', content: 'x' }],
        ['append_to_note', { note: 'Log/One', content: 'two' }],
        ['append_to_note', { note: 'Log/One', content: 'x', heading: 'Missing' }],
        ['append_to_note', { note: 'Aurora Survey', heading: 'Team', content: '- [[Jonas Weller]] joins in spring.' }],
        ['update_frontmatter', { note: 'Log/One', set: { kind: 'log' } }],
        ['update_frontmatter', { note: 'Log/One', set: { kind: 'log' }, remove: ['kind'] }],
        ['update_frontmatter', { note: 'Aurora Survey', set: { priority: 5 }, remove: ['started'] }],
        ['update_frontmatter', { note: 'Glossary', remove: ['tags'] }],
      ];
      const outcomes = [];
      for (const [name, args] of operations) {
        const result = await callRaw(env.client, name, args);
        assert.equal(result.content.length, 1);
        const parsed = JSON.parse(result.content[0].text);
        assert.equal(JSON.stringify(parsed), result.content[0].text, 'minified JSON');
        outcomes.push(result.isError ? parsed.error.code : 'ok');
      }
      assert.deepEqual(outcomes, ['ok', 'ALREADY_EXISTS', outcomes[2], 'ok', 'HEADING_NOT_FOUND', 'ok', 'ok', 'INVALID_ARGUMENT', 'ok', 'ok']);
      assert.ok(['INVALID_PATH', 'PATH_OUTSIDE_VAULT'].includes(outcomes[2]));
      const change = diff(before, await snapshot(env.vault.root));
      assert.deepEqual(change.removed, []);
      assert.deepEqual(change.added, ['Log/One.md']);
      assert.deepEqual(change.changed.sort(), [ID.AS, ID.GL].sort());
      assert.deepEqual(await tempLeftovers(env.vault.root), []);
      assert.deepEqual((await listFiles(env.vault.base)).filter((rel) => !rel.startsWith('vault/')), [], 'nothing outside the vault');
      assert.equal(await env.read('Log/One.md'), '---\nkind: log\n---\none [[Home]]\ntwo\n');
      assert.ok((await env.read(ID.AS)).includes('who schedules the observing runs.\n- [[Jonas Weller]] joins in spring.\n\n## Pipeline'));
      assert.equal((await env.read(ID.GL)).startsWith('---\n---\n# Glossary') || (await env.read(ID.GL)).startsWith('# Glossary'), true);

      const stats = await callJson(env.client, 'vault_stats');
      assert.equal(stats.vault.notes, 18);
      assert.equal(stats.writes_enabled, true);
      assert.equal((await callJson(env.client, 'backlinks', { note: 'Jonas Weller' })).total, 3);
      assert.deepEqual((await callJson(env.client, 'notes_by_frontmatter', { key: 'priority', value: 5 })).items.map((/** @type {any} */ i) => i.id), [ID.AS]);
      assert.deepEqual((await callJson(env.client, 'tag_notes', { tag: 'reference' })).items.map((/** @type {any} */ i) => i.id), [ID.NJ]);
    } finally {
      await env.close();
    }
  });

  it('gives the same index as a fresh build after a series of writes', async () => {
    const env = await writable();
    try {
      await callJson(env.client, 'create_note', { path: 'Projects/Tide Clock Review', content: 'Review of [[Projects/Tide Clock]] with [[Mira]] and [[Nobody Yet]].\n' });
      await callJson(env.client, 'append_to_note', { note: 'Home', content: '- Review: [[Tide Clock Review]]' });
      await callJson(env.client, 'update_frontmatter', { note: 'Home', set: { tags: ['hub'] } });
      const fresh = await openContext(env.vault.root);
      try {
        const live = env.ctx.index;
        assert.deepEqual([...live.notes.keys()].sort(), [...fresh.index.notes.keys()].sort());
        assert.deepEqual(live.stats().links, fresh.index.stats().links);
        assert.deepEqual(live.stats().tags, fresh.index.stats().tags);
        for (const id of live.notes.keys()) {
          assert.deepEqual(live.graph.degree(id), fresh.index.graph.degree(id), id);
          assert.deepEqual(live.notes.get(id).tags, fresh.index.notes.get(id).tags, id);
          assert.deepEqual(live.notes.get(id).frontmatter, fresh.index.notes.get(id).frontmatter, id);
        }
      } finally {
        await closeCtx(fresh);
      }
    } finally {
      await env.close();
    }
  });
});
