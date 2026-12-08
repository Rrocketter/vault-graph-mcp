// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, describe, it } from 'node:test';

import { createIgnore } from '../src/util/glob.js';
import { startWatcher } from '../src/vault/watcher.js';
import { VaultIndex } from '../src/vault/index.js';
import { copyFixture, exitWatchdog, makeConfig, silentLog, sleep, waitFor, writeFiles } from './helpers.js';
import { ID } from './fixture-facts.js';

after(() => exitWatchdog());

/**
 * Start a watcher on a fresh vault copy. Some platforms deliver events for files that were written
 * just before the watcher started, so the helper waits and then forgets whatever arrived so far.
 * @param {{ debounceMs?: number, maxWaitMs?: number, ignore?: string[] }} [options]
 */
async function watchCopy({ debounceMs = 150, maxWaitMs = 2000, ignore = [] } = {}) {
  const vault = await copyFixture();
  await sleep(300);
  /** @type {string[][]} */
  const calls = [];
  /** @type {unknown[]} */
  const errors = [];
  const watcher = startWatcher(makeConfig(vault.root, { watch: true, ignore }), createIgnore(ignore), (rels) => calls.push([...rels]), {
    debounceMs,
    maxWaitMs,
    onError: (err) => errors.push(err),
  });
  await sleep(700);
  calls.length = 0;
  return {
    vault,
    calls,
    errors,
    watcher,
    seen: () => new Set(calls.flat()),
    close: async () => {
      watcher.close();
      await vault.cleanup();
    },
  };
}

describe('startWatcher', () => {
  it('returns a handle and never throws, even for a root that does not exist', () => {
    const handle = startWatcher(makeConfig(path.join(path.sep, 'no', 'such', 'vault', 'anywhere')), createIgnore([]), () => {}, {});
    assert.equal(typeof handle.active, 'boolean');
    assert.equal(typeof handle.close, 'function');
    assert.doesNotThrow(() => handle.close());
    assert.doesNotThrow(() => handle.close(), 'close can be called twice');
  });

  it('reports a written file as a vault-relative POSIX path', async (t) => {
    const env = await watchCopy();
    try {
      if (!env.watcher.active) return t.skip('fs.watch is not available here');
      await writeFiles(env.vault.root, { 'Fresh/Deep/New Note.md': 'hello [[Home]]\n' });
      await waitFor(() => env.seen().has('Fresh/Deep/New Note.md'), { message: 'the new file to be reported' });
      for (const rel of env.seen()) {
        assert.ok(!rel.includes('\\'), rel);
        assert.ok(!path.isAbsolute(rel), rel);
        assert.ok(!rel.startsWith('./') && !rel.startsWith('../'), rel);
      }
      assert.deepEqual(env.errors, []);
    } finally {
      await env.close();
    }
  });

  it('reports modified and deleted files', async (t) => {
    const env = await watchCopy();
    try {
      if (!env.watcher.active) return t.skip('fs.watch is not available here');
      await fs.appendFile(path.join(env.vault.root, 'Home.md'), '\nOne more line.\n');
      await waitFor(() => env.seen().has(ID.H), { message: 'the modified file to be reported' });
      await fs.rm(path.join(env.vault.root, 'Orphan Note.md'));
      await waitFor(() => env.seen().has(ID.OR), { message: 'the deleted file to be reported' });
    } finally {
      await env.close();
    }
  });

  it('merges a burst of changes into one call', async (t) => {
    const env = await watchCopy({ debounceMs: 500, maxWaitMs: 5000 });
    try {
      if (!env.watcher.active) return t.skip('fs.watch is not available here');
      const names = Array.from({ length: 8 }, (_, i) => `Burst ${i}.md`);
      for (const name of names) {
        await fs.writeFile(path.join(env.vault.root, name), `burst ${name}\n`);
        await sleep(15);
      }
      await waitFor(() => env.calls.length >= 1, { message: 'the debounced call' });
      await sleep(1200);
      assert.equal(env.calls.length, 1, `expected one merged call, got ${JSON.stringify(env.calls)}`);
      for (const name of names) assert.ok(env.calls[0].includes(name), name);
      assert.equal(new Set(env.calls[0]).size, env.calls[0].length, 'no path is listed twice');
    } finally {
      await env.close();
    }
  });

  it('waits for the debounce interval before calling', async (t) => {
    const env = await watchCopy({ debounceMs: 600, maxWaitMs: 5000 });
    try {
      if (!env.watcher.active) return t.skip('fs.watch is not available here');
      const started = Date.now();
      await fs.writeFile(path.join(env.vault.root, 'Timed.md'), 'timed\n');
      await waitFor(() => env.calls.length >= 1, { message: 'the debounced call' });
      assert.ok(Date.now() - started >= 500, `called after ${Date.now() - started} ms`);
    } finally {
      await env.close();
    }
  });

  it('flushes at the maximum wait even when changes keep coming', async (t) => {
    const env = await watchCopy({ debounceMs: 400, maxWaitMs: 1000 });
    try {
      if (!env.watcher.active) return t.skip('fs.watch is not available here');
      const started = Date.now();
      let firstCallAt = 0;
      for (let i = 0; i < 30 && Date.now() - started < 3000; i++) {
        await fs.writeFile(path.join(env.vault.root, 'Busy.md'), `tick ${i}\n`);
        await sleep(100);
        if (env.calls.length > 0) {
          firstCallAt = Date.now();
          break;
        }
      }
      assert.ok(firstCallAt > 0, 'a call arrived while changes were still coming');
      assert.ok(firstCallAt - started < 2500, `first call after ${firstCallAt - started} ms`);
    } finally {
      await env.close();
    }
  });

  it('makes no call for temp files, dot paths and ignored paths', async (t) => {
    const env = await watchCopy({ ignore: ['Drafts/'] });
    try {
      if (!env.watcher.active) return t.skip('fs.watch is not available here');
      await writeFiles(env.vault.root, {
        '.Home.md.vgm-4242-a1b2c3.tmp': 'temp',
        'Projects/.Tide Clock.md.vgm-4242-d4e5f6.tmp': 'temp',
        '.obsidian/workspace.json': '{"changed":true}',
        '.trash/Another.md': 'gone',
        '.hidden/New Secret.md': 'secret',
        'Drafts/Draft.md': 'draft',
        'node_modules/pkg/readme.md': 'dependency',
      });
      await fs.rm(path.join(env.vault.root, '.Home.md.vgm-4242-a1b2c3.tmp'));
      await sleep(1000);
      assert.deepEqual(env.calls, []);

      await fs.writeFile(path.join(env.vault.root, 'Visible.md'), 'visible\n');
      await waitFor(() => env.seen().has('Visible.md'), { message: 'a visible file to be reported' });
      for (const rel of env.seen()) {
        assert.ok(!rel.split('/').some((segment) => segment.startsWith('.')), rel);
        assert.ok(!rel.startsWith('Drafts'), rel);
        assert.ok(!rel.includes('node_modules'), rel);
      }
    } finally {
      await env.close();
    }
  });

  it('stops calling after close', async (t) => {
    const env = await watchCopy();
    try {
      if (!env.watcher.active) return t.skip('fs.watch is not available here');
      env.watcher.close();
      await fs.writeFile(path.join(env.vault.root, 'After Close.md'), 'late\n');
      await sleep(700);
      assert.deepEqual(env.calls, []);
    } finally {
      await env.close();
    }
  });
});

describe('VaultIndex with a watcher', () => {
  it('picks up a written file and emits a change event', async (t) => {
    const vault = await copyFixture();
    await sleep(300);
    const index = new VaultIndex(makeConfig(vault.root, { watch: true }), silentLog());
    try {
      await index.start();
      await index.ready;
      if (!index.watching) return t.skip('fs.watch is not available here');
      assert.equal(index.stats().index.watching, true);
      /** @type {any[]} */
      const changes = [];
      index.on('change', (change) => changes.push(change));
      await sleep(700);

      await writeFiles(vault.root, { 'Watched/Seen.md': 'Seen by the watcher. [[Home]]\n' });
      await waitFor(() => changes.some((c) => c.added.includes('Watched/Seen.md')), { message: 'the change event for the new file' });
      assert.ok(index.notes.has('Watched/Seen.md'));
      assert.equal(index.graph.degree(ID.H).in, 3);

      await fs.writeFile(path.join(vault.root, 'Watched', 'Seen.md'), 'Rewritten with other words and no link.\n');
      await waitFor(() => changes.some((c) => c.modified.includes('Watched/Seen.md')), { message: 'the change event for the edit' });
      assert.equal(index.graph.degree(ID.H).in, 2);

      await fs.rm(path.join(vault.root, 'Watched', 'Seen.md'));
      await waitFor(() => changes.some((c) => c.removed.includes('Watched/Seen.md')), { message: 'the change event for the removal' });
      assert.equal(index.notes.has('Watched/Seen.md'), false);

      for (let i = 1; i < changes.length; i++) assert.ok(changes[i].generation > changes[i - 1].generation);
      assert.equal(index.generation, changes[changes.length - 1].generation);
    } finally {
      await index.close();
      await vault.cleanup();
    }
  });

  it('does not watch when the configuration says so', async () => {
    const vault = await copyFixture();
    const index = new VaultIndex(makeConfig(vault.root, { watch: false }), silentLog());
    try {
      await index.start();
      await index.ready;
      assert.equal(index.watching, false);
      await writeFiles(vault.root, { 'Unwatched.md': 'nobody sees this until a sweep\n' });
      await sleep(900);
      assert.equal(index.notes.has('Unwatched.md'), false);
      const change = await index.sweep();
      assert.deepEqual(change.added, ['Unwatched.md']);
    } finally {
      await index.close();
      await vault.cleanup();
    }
  });
});
