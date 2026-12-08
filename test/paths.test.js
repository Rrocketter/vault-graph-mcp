// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { createIgnore } from '../src/util/glob.js';
import { toPosix, noteKey, normalizeRel, isInside, resolveInVault, resolveForCreate } from '../src/vault/paths.js';
import { copyFixture, expectCode, makeConfig, trySymlink, listFiles } from './helpers.js';

describe('toPosix and noteKey', () => {
  it('converts backslashes to slashes', () => {
    assert.equal(toPosix('a\\b\\c.md'), 'a/b/c.md');
    assert.equal(toPosix('a/b/c.md'), 'a/b/c.md');
    assert.equal(toPosix(''), '');
  });

  it('builds the comparison key: NFC, lower case, slashes, one trailing .md removed', () => {
    assert.equal(noteKey('Projects/Plan.md'), 'projects/plan');
    assert.equal(noteKey('Projects\\Plan.MD'), 'projects/plan');
    assert.equal(noteKey('PLAN'), 'plan');
    assert.equal(noteKey('Double.md.md'), 'double.md');
    assert.equal(noteKey('Node.js Notes.md'), 'node.js notes');
    assert.equal(noteKey('diagram.png'), 'diagram.png');
    assert.equal(noteKey('Cafe\u0301.md'), 'caf\u00e9');
    assert.equal(noteKey('\u00c5ngstr\u00f6m'), '\u00e5ngstr\u00f6m');
    assert.equal(noteKey('A\u030angstro\u0308m'), noteKey('\u00c5ngstr\u00f6m'));
  });
});

describe('normalizeRel', () => {
  it('returns a clean vault-relative POSIX path', () => {
    assert.equal(normalizeRel('Projects/Plan.md'), 'Projects/Plan.md');
    assert.equal(normalizeRel('Projects\\Deep\\Plan.md'), 'Projects/Deep/Plan.md');
    assert.equal(normalizeRel('./Projects/Plan.md'), 'Projects/Plan.md');
    assert.equal(normalizeRel('Plan.md'), 'Plan.md');
  });

  it('rejects traversal, NUL characters and empty input', async () => {
    for (const bad of ['..', '../x.md', '../../etc/passwd', 'a/../../x.md', 'a/b/../../../x.md', '..\\x.md', 'a\\..\\..\\x.md', 'a/\u0000b.md', '\u0000', '']) {
      await expectCode(() => normalizeRel(bad), 'INVALID_PATH');
    }
  });

  it('never returns a path that is absolute or climbs out', async () => {
    for (const input of ['/etc/passwd', '/Home.md', '//server/share/x.md', 'C:\\Windows\\x.md', 'a/./b.md', 'a//b.md', 'a/../b.md']) {
      let result;
      try {
        result = normalizeRel(input);
      } catch (err) {
        assert.equal(/** @type {any} */ (err).code, 'INVALID_PATH', input);
        continue;
      }
      assert.ok(!result.startsWith('/'), `${input} -> ${result}`);
      assert.ok(!result.split('/').includes('..'), `${input} -> ${result}`);
      assert.ok(!result.includes('\\'), `${input} -> ${result}`);
    }
  });
});

describe('isInside', () => {
  const root = path.resolve(path.sep, 'data', 'vault');

  it('accepts the root and anything below it', () => {
    assert.equal(isInside(root, root), true);
    assert.equal(isInside(root, path.join(root, 'Home.md')), true);
    assert.equal(isInside(root, path.join(root, 'a', 'b', 'c.md')), true);
  });

  it('rejects siblings that merely share the prefix, parents and unrelated paths', () => {
    assert.equal(isInside(root, `${root}-other`), false);
    assert.equal(isInside(root, path.join(`${root}-other`, 'Home.md')), false);
    assert.equal(isInside(root, `${root}2`), false);
    assert.equal(isInside(root, path.dirname(root)), false);
    assert.equal(isInside(root, path.resolve(path.sep, 'etc', 'passwd')), false);
    assert.equal(isInside(root, path.resolve(path.sep)), false);
  });
});

describe('resolveInVault', () => {
  /** @type {Awaited<ReturnType<typeof copyFixture>>} */
  let vault;
  /** @type {ReturnType<typeof makeConfig>} */
  let config;
  const ignore = createIgnore([]);
  let symlinks = false;

  before(async () => {
    vault = await copyFixture();
    config = makeConfig(vault.root);
    await fs.mkdir(path.join(vault.base, 'outside'));
    await fs.writeFile(path.join(vault.base, 'outside', 'Secret.md'), 'outside secret zzoutside\n');
    await fs.writeFile(path.join(vault.base, 'Sibling.md'), 'sibling of the vault\n');
    symlinks = await trySymlink(path.join(vault.base, 'outside', 'Secret.md'), path.join(vault.root, 'Linked File.md'), 'file');
    if (symlinks) {
      await trySymlink(path.join(vault.base, 'outside'), path.join(vault.root, 'Linked Dir'), 'dir');
      await trySymlink(path.join(vault.root, 'Home.md'), path.join(vault.root, 'Inner Link.md'), 'file');
    }
    await fs.mkdir(path.join(vault.root, 'Folder Named.md'));
    await fs.writeFile(path.join(vault.root, 'Big.md'), 'x'.repeat(5000));
  });
  after(() => vault.cleanup());

  it('returns the real absolute path of an existing note', async () => {
    assert.equal(await resolveInVault(config, 'Home.md', ignore), path.join(vault.root, 'Home.md'));
    assert.equal(
      await resolveInVault(config, 'Projects/Archive/Tide Clock.md', ignore),
      path.join(vault.root, 'Projects', 'Archive', 'Tide Clock.md'),
    );
  });

  it('rejects traversal out of the vault', async () => {
    for (const rel of ['../Sibling.md', '../outside/Secret.md', 'Projects/../../Sibling.md', '../../../../../../etc/passwd.md', '..\\Sibling.md']) {
      await expectCode(resolveInVault(config, rel, ignore), ['INVALID_PATH', 'PATH_OUTSIDE_VAULT']);
    }
  });

  it('rejects absolute paths, also ones that point into the vault', async () => {
    for (const rel of ['/etc/passwd', '/etc/hosts.md', path.join(vault.base, 'Sibling.md'), path.join(vault.root, 'Home.md')]) {
      await expectCode(resolveInVault(config, rel, ignore), ['INVALID_PATH', 'PATH_OUTSIDE_VAULT', 'NOTE_NOT_FOUND']);
    }
  });

  it('only serves Markdown files', async () => {
    await expectCode(resolveInVault(config, 'attachments/diagram.png', ignore), 'INVALID_PATH');
    await expectCode(resolveInVault(config, 'Projects', ignore), 'INVALID_PATH');
  });

  it('rejects hidden and ignored paths', async () => {
    await expectCode(resolveInVault(config, '.trash/Deleted.md', ignore), 'IGNORED_PATH');
    await expectCode(resolveInVault(config, '.hidden/Secret.md', ignore), 'IGNORED_PATH');
    const custom = createIgnore(['Templates/**']);
    await expectCode(resolveInVault(config, 'Templates/Meeting Template.md', custom), 'IGNORED_PATH');
    assert.ok(await resolveInVault(config, 'Templates/Meeting Template.md', ignore));
  });

  it('rejects a missing note and a directory with a note-like name', async () => {
    await expectCode(resolveInVault(config, 'Does Not Exist.md', ignore), ['NOTE_NOT_FOUND', 'INVALID_PATH']);
    await expectCode(resolveInVault(config, 'No Folder/Note.md', ignore), ['NOTE_NOT_FOUND', 'INVALID_PATH']);
    await expectCode(resolveInVault(config, 'Folder Named.md', ignore), ['INVALID_PATH', 'NOTE_NOT_FOUND']);
  });

  it('enforces the size limit', async () => {
    const small = makeConfig(vault.root, { maxFileSize: 4096 });
    await expectCode(resolveInVault(small, 'Big.md', ignore), 'FILE_TOO_LARGE');
    assert.ok(await resolveInVault(small, 'Home.md', ignore));
    assert.ok(await resolveInVault(config, 'Big.md', ignore));
  });

  it('rejects a symlinked file that points outside the vault', async (t) => {
    if (!symlinks) return t.skip('symlinks are not available here');
    await expectCode(resolveInVault(config, 'Linked File.md', ignore), 'PATH_OUTSIDE_VAULT');
  });

  it('rejects a note reached through a symlinked directory that points outside the vault', async (t) => {
    if (!symlinks) return t.skip('symlinks are not available here');
    await expectCode(resolveInVault(config, 'Linked Dir/Secret.md', ignore), 'PATH_OUTSIDE_VAULT');
  });

  it('never returns a path outside the vault for a symlink that stays inside', async (t) => {
    if (!symlinks) return t.skip('symlinks are not available here');
    let resolved;
    try {
      resolved = await resolveInVault(config, 'Inner Link.md', ignore);
    } catch (err) {
      assert.equal(typeof (/** @type {any} */ (err).code), 'string');
      return;
    }
    assert.equal(resolved, path.join(vault.root, 'Home.md'));
  });

  it('does not put absolute paths in error messages', async () => {
    const errors = [
      await expectCode(resolveInVault(config, 'Does Not Exist.md', ignore), ['NOTE_NOT_FOUND', 'INVALID_PATH']),
      await expectCode(resolveInVault(config, '../Sibling.md', ignore), ['INVALID_PATH', 'PATH_OUTSIDE_VAULT']),
      await expectCode(resolveInVault(makeConfig(vault.root, { maxFileSize: 10 }), 'Home.md', ignore), 'FILE_TOO_LARGE'),
    ];
    for (const error of errors) {
      assert.ok(!error.message.includes(vault.base), error.message);
      assert.ok(!JSON.stringify(error.details ?? {}).includes(vault.base));
    }
  });
});

describe('resolveForCreate', () => {
  /** @type {Awaited<ReturnType<typeof copyFixture>>} */
  let vault;
  /** @type {ReturnType<typeof makeConfig>} */
  let config;
  const ignore = createIgnore([]);
  let symlinks = false;

  before(async () => {
    vault = await copyFixture();
    config = makeConfig(vault.root, { allowWrite: true });
    await fs.mkdir(path.join(vault.base, 'outside'));
    symlinks = await trySymlink(path.join(vault.base, 'outside'), path.join(vault.root, 'Linked Dir'), 'dir');
  });
  after(() => vault.cleanup());

  it('returns the relative and absolute target and creates missing parent folders', async () => {
    const result = await resolveForCreate(config, 'Fresh/Deep/Down/New Note.md', ignore);
    assert.equal(result.rel, 'Fresh/Deep/Down/New Note.md');
    assert.equal(result.abs, path.join(vault.root, 'Fresh', 'Deep', 'Down', 'New Note.md'));
    assert.ok((await fs.stat(path.join(vault.root, 'Fresh', 'Deep', 'Down'))).isDirectory());
    await assert.rejects(fs.stat(result.abs), { code: 'ENOENT' }, 'the note itself is not created here');
    const top = await resolveForCreate(config, 'Top Level.md', ignore);
    assert.equal(top.rel, 'Top Level.md');
    assert.equal(top.abs, path.join(vault.root, 'Top Level.md'));
  });

  it('accepts unicode names', async () => {
    const result = await resolveForCreate(config, 'Notes/Zo\u00eb \u00c5ngstr\u00f6m \u6771\u4eac.md', ignore);
    assert.equal(result.rel, 'Notes/Zo\u00eb \u00c5ngstr\u00f6m \u6771\u4eac.md');
  });

  it('rejects absolute paths and traversal', async () => {
    for (const rel of ['/tmp/escape.md', '/escape.md', '../escape.md', 'a/../../escape.md', 'a/../b.md', '..', 'a/..']) {
      await expectCode(resolveForCreate(config, rel, ignore), ['INVALID_PATH', 'PATH_OUTSIDE_VAULT']);
    }
    await assert.rejects(fs.stat(path.join(vault.base, 'escape.md')), { code: 'ENOENT' });
  });

  it('rejects empty, dot and hidden segments', async () => {
    for (const rel of ['', 'a//b.md', 'a/./b.md', './', 'a/']) {
      await expectCode(resolveForCreate(config, rel, ignore), 'INVALID_PATH');
    }
    for (const rel of ['.hidden/Note.md', 'Notes/.secret.md', '.obsidian/Note.md', 'a/.b/c.md']) {
      await expectCode(resolveForCreate(config, rel, ignore), ['INVALID_PATH', 'IGNORED_PATH']);
    }
    assert.ok(!(await listFiles(vault.root)).some((rel) => rel.startsWith('.hidden/Note') || rel.startsWith('.obsidian/Note')));
  });

  it('rejects every forbidden character', async () => {
    const forbidden = ['<', '>', ':', '"', '|', '?', '*', '#', '^', '[', ']', '\\', '\u0000', '\u0001', '\n', '\t', '\u001f', '\u007f'];
    for (const ch of forbidden) {
      await expectCode(resolveForCreate(config, `Bad${ch}Name.md`, ignore), 'INVALID_PATH');
      await expectCode(resolveForCreate(config, `Bad${ch}Folder/Name.md`, ignore), 'INVALID_PATH');
    }
  });

  it('rejects a segment longer than 255 UTF-8 bytes', async () => {
    await expectCode(resolveForCreate(config, `${'a'.repeat(253)}.md`, ignore), 'INVALID_PATH');
    await expectCode(resolveForCreate(config, `${'\u00e9'.repeat(130)}.md`, ignore), 'INVALID_PATH');
    await expectCode(resolveForCreate(config, `${'d'.repeat(256)}/Note.md`, ignore), 'INVALID_PATH');
    const ok = await resolveForCreate(config, `${'a'.repeat(200)}.md`, ignore);
    assert.equal(ok.rel.length, 203);
  });

  it('rejects a path matched by an ignore rule', async () => {
    const custom = createIgnore(['Templates/**', '*.draft.md']);
    await expectCode(resolveForCreate(config, 'Templates/New Template.md', custom), 'IGNORED_PATH');
    await expectCode(resolveForCreate(config, 'Notes/idea.draft.md', custom), 'IGNORED_PATH');
    await expectCode(resolveForCreate(config, 'node_modules/pkg/Note.md', ignore), ['IGNORED_PATH', 'INVALID_PATH']);
  });

  it('rejects a parent that is a file', async () => {
    await expectCode(resolveForCreate(config, 'Home.md/Child.md', ignore), ['INVALID_PATH', 'ALREADY_EXISTS', 'IO_ERROR']);
  });

  it('rejects a symlinked ancestor that leads outside the vault and creates nothing there', async (t) => {
    if (!symlinks) return t.skip('symlinks are not available here');
    await expectCode(resolveForCreate(config, 'Linked Dir/Note.md', ignore), ['PATH_OUTSIDE_VAULT', 'INVALID_PATH']);
    await expectCode(resolveForCreate(config, 'Linked Dir/New Folder/Note.md', ignore), ['PATH_OUTSIDE_VAULT', 'INVALID_PATH']);
    assert.deepEqual(await fs.readdir(path.join(vault.base, 'outside')), []);
  });
});
