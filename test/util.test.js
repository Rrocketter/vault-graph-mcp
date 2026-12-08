// @ts-check
// Small shared modules of SPEC section 16: errors, logging, cursors and file system helpers.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { ERROR_CODES, VaultError } from '../src/errors.js';
import { createLogger } from '../src/log.js';
import { argsHash, encodeCursor, decodeCursor, paginate, fitList } from '../src/util/cursor.js';
import { sha256Hex, mapLimit, atomicWrite, readCapped } from '../src/util/fsx.js';
import { expectCode, listFiles, makeTempDir, sleep, tempLeftovers } from './helpers.js';

describe('errors', () => {
  it('lists the error codes of the specification', () => {
    assert.deepEqual(
      [...ERROR_CODES].sort(),
      [
        'ALREADY_EXISTS',
        'AMBIGUOUS_NOTE',
        'CONFLICT',
        'EMBEDDINGS_UNAVAILABLE',
        'FILE_TOO_LARGE',
        'FRONTMATTER_UNSUPPORTED',
        'HEADING_NOT_FOUND',
        'IGNORED_PATH',
        'INTERNAL',
        'INVALID_ARGUMENT',
        'INVALID_CURSOR',
        'INVALID_PATH',
        'IO_ERROR',
        'NOTE_NOT_FOUND',
        'PATH_OUTSIDE_VAULT',
        'VAULT_NOT_CONFIGURED',
        'WRITE_DISABLED',
      ],
    );
    assert.ok(Object.isFrozen(ERROR_CODES));
  });

  it('carries a code, a message and JSON-safe details', () => {
    const error = new VaultError('AMBIGUOUS_NOTE', 'Two notes match', { candidates: ['A.md', 'B.md'] });
    assert.ok(error instanceof Error);
    assert.equal(error.code, 'AMBIGUOUS_NOTE');
    assert.equal(error.message, 'Two notes match');
    assert.deepEqual(error.details, { candidates: ['A.md', 'B.md'] });
    assert.deepEqual(JSON.parse(JSON.stringify(error.details)), error.details);
    assert.deepEqual(new VaultError('NOTE_NOT_FOUND', 'x').details, {});
    assert.equal(typeof error.stack, 'string');
  });
});

describe('createLogger', () => {
  /** @param {'error'|'warn'|'info'|'debug'} [level] */
  const capture = (level) => {
    /** @type {string[]} */
    const lines = [];
    const log = level === undefined ? createLogger(undefined, { write: (chunk) => lines.push(String(chunk)) }) : createLogger(level, { write: (chunk) => lines.push(String(chunk)) });
    return { log, lines };
  };

  it('writes one line per message in the documented format', () => {
    const { log, lines } = capture('debug');
    log.info('index built', { notes: 17, ms: 12 });
    log.error('plain');
    log.warn('warned', ['a']);
    log.debug('details', { id: 'A/B.md' });
    assert.deepEqual(lines, [
      '[vault-graph-mcp] info index built {"notes":17,"ms":12}\n',
      '[vault-graph-mcp] error plain\n',
      '[vault-graph-mcp] warn warned ["a"]\n',
      '[vault-graph-mcp] debug details {"id":"A/B.md"}\n',
    ]);
  });

  it('filters by level, with info as the default', () => {
    /** @param {'error'|'warn'|'info'|'debug'} [level] */
    const emitted = (level) => {
      const { log, lines } = capture(level);
      log.error('e');
      log.warn('w');
      log.info('i');
      log.debug('d');
      return lines.map((line) => line.split(' ')[1]);
    };
    assert.deepEqual(emitted('error'), ['error']);
    assert.deepEqual(emitted('warn'), ['error', 'warn']);
    assert.deepEqual(emitted('info'), ['error', 'warn', 'info']);
    assert.deepEqual(emitted('debug'), ['error', 'warn', 'info', 'debug']);
    assert.deepEqual(emitted(undefined), ['error', 'warn', 'info']);
  });

  it('never throws, whatever it is given', () => {
    const broken = createLogger('debug', {
      write: () => {
        throw new Error('stream is closed');
      },
    });
    assert.doesNotThrow(() => broken.error('still fine', { a: 1 }));
    const { log, lines } = capture('debug');
    /** @type {any} */
    const circular = { name: 'loop' };
    circular.self = circular;
    assert.doesNotThrow(() => log.info('circular', circular));
    assert.doesNotThrow(() => log.info('bigint', { n: 10n }));
    assert.equal(lines.length, 2);
    for (const line of lines) assert.ok(line.startsWith('[vault-graph-mcp] info ') && line.endsWith('\n'));
  });
});

describe('cursors', () => {
  it('hashes arguments without cursor and limit, in any key order', () => {
    const hash = argsHash({ note: 'Home', depth: 2, direction: 'both' });
    assert.match(hash, /^[0-9a-f]{8}$/);
    assert.equal(argsHash({ direction: 'both', depth: 2, note: 'Home' }), hash);
    assert.equal(argsHash({ note: 'Home', depth: 2, direction: 'both', limit: 10, cursor: 'abc' }), hash);
    assert.notEqual(argsHash({ note: 'Home', depth: 3, direction: 'both' }), hash);
    assert.notEqual(argsHash({ note: 'home', depth: 2, direction: 'both' }), hash);
    assert.notEqual(argsHash({ note: 'Home', depth: '2', direction: 'both' }), hash, 'types matter');
    assert.equal(argsHash({ tags: ['a', 'b'], f: { y: 1, x: 2 } }), argsHash({ f: { x: 2, y: 1 }, tags: ['a', 'b'] }));
    assert.notEqual(argsHash({ tags: ['a', 'b'] }), argsHash({ tags: ['b', 'a'] }), 'list order matters');
    assert.equal(argsHash({}), argsHash({ limit: 5 }));
    assert.match(argsHash({}), /^[0-9a-f]{8}$/);
  });

  it('round-trips offset and generation', () => {
    const q = argsHash({ note: 'Home' });
    const cursor = encodeCursor({ t: 'backlinks', q, o: 50, g: 7 });
    assert.match(cursor, /^[A-Za-z0-9_-]+$/, 'base64url without padding');
    assert.deepEqual(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')), { v: 1, t: 'backlinks', q, o: 50, g: 7 });
    assert.deepEqual(decodeCursor(cursor, { t: 'backlinks', q }), { o: 50, g: 7 });
    assert.deepEqual(decodeCursor(undefined, { t: 'backlinks', q }), { o: 0, g: null });
    assert.ok(cursor.length < 200);
  });

  it('rejects cursors of another tool, of other arguments, and damaged cursors', async () => {
    const q = argsHash({ note: 'Home' });
    const cursor = encodeCursor({ t: 'backlinks', q, o: 50, g: 7 });
    const encode = (/** @type {unknown} */ value) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const bad = [
      [cursor, { t: 'outlinks', q }],
      [cursor, { t: 'backlinks', q: argsHash({ note: 'Other' }) }],
      ['%%%', { t: 'backlinks', q }],
      ['bm90IGpzb24', { t: 'backlinks', q }],
      [cursor.slice(0, -6), { t: 'backlinks', q }],
      [`${cursor}=`, { t: 'backlinks', q }],
      [encode({ v: 2, t: 'backlinks', q, o: 5, g: 1 }), { t: 'backlinks', q }],
      [encode({ t: 'backlinks', q, o: 5, g: 1 }), { t: 'backlinks', q }],
      [encode({ v: 1, t: 'backlinks', q, o: -1, g: 1 }), { t: 'backlinks', q }],
      [encode({ v: 1, t: 'backlinks', q, o: 2.5, g: 1 }), { t: 'backlinks', q }],
      [encode({ v: 1, t: 'backlinks', q, o: '5', g: 1 }), { t: 'backlinks', q }],
      [encode({ v: 1, t: 'backlinks', q, g: 1 }), { t: 'backlinks', q }],
      [encode({ v: 1, t: 'backlinks', q, o: 1e300, g: 1 }), { t: 'backlinks', q }],
      [encode(null), { t: 'backlinks', q }],
      [encode('text'), { t: 'backlinks', q }],
      [encode([1]), { t: 'backlinks', q }],
      ['A'.repeat(5000), { t: 'backlinks', q }],
    ];
    for (const [value, expected] of bad) {
      await expectCode(() => decodeCursor(/** @type {string} */ (value), /** @type {any} */ (expected)), 'INVALID_CURSOR');
    }
  });

  it('paginates by limit', () => {
    const items = Array.from({ length: 10 }, (_, i) => ({ id: `n${i}` }));
    assert.deepEqual(paginate(items, { offset: 0, limit: 4, budget: 1e9 }), { page: items.slice(0, 4), nextOffset: 4 });
    assert.deepEqual(paginate(items, { offset: 4, limit: 4, budget: 1e9 }), { page: items.slice(4, 8), nextOffset: 8 });
    assert.deepEqual(paginate(items, { offset: 8, limit: 4, budget: 1e9 }), { page: items.slice(8), nextOffset: null });
    assert.deepEqual(paginate(items, { offset: 0, limit: 10, budget: 1e9 }), { page: items, nextOffset: null });
    assert.deepEqual(paginate(items, { offset: 10, limit: 4, budget: 1e9 }), { page: [], nextOffset: null });
    assert.deepEqual(paginate(items, { offset: 99, limit: 4, budget: 1e9 }), { page: [], nextOffset: null });
    assert.deepEqual(paginate([], { offset: 0, limit: 4, budget: 1e9 }), { page: [], nextOffset: null });
  });

  it('paginates by size budget, and always returns one item when one exists', () => {
    const items = ['aaaa', 'bbbb', 'cccc', 'dddd', 'eeee'];
    const each = JSON.stringify('aaaa').length + 1;
    assert.equal(each, 7, 'the default measure is the JSON length plus one separator');
    assert.deepEqual(paginate(items, { offset: 0, limit: 100, budget: each * 2 }), { page: ['aaaa', 'bbbb'], nextOffset: 2 });
    assert.deepEqual(paginate(items, { offset: 0, limit: 100, budget: each * 2 + 6 }), { page: ['aaaa', 'bbbb'], nextOffset: 2 });
    assert.deepEqual(paginate(items, { offset: 0, limit: 100, budget: each * 3 }), { page: ['aaaa', 'bbbb', 'cccc'], nextOffset: 3 });
    assert.deepEqual(paginate(items, { offset: 3, limit: 100, budget: each * 3 }), { page: ['dddd', 'eeee'], nextOffset: null });
    assert.deepEqual(paginate(items, { offset: 0, limit: 100, budget: 1 }), { page: ['aaaa'], nextOffset: 1 }, 'at least one item');
    assert.deepEqual(paginate(items, { offset: 4, limit: 100, budget: 0 }), { page: ['eeee'], nextOffset: null });
    assert.deepEqual(paginate(items, { offset: 0, limit: 1, budget: 1e9 }), { page: ['aaaa'], nextOffset: 1 });
    const big = ['x'.repeat(100), 'y', 'z'];
    assert.deepEqual(paginate(big, { offset: 0, limit: 100, budget: 50 }), { page: [big[0]], nextOffset: 1 });
    assert.deepEqual(paginate(big, { offset: 1, limit: 100, budget: 50 }), { page: ['y', 'z'], nextOffset: null });
  });

  it('uses a custom measure', () => {
    const items = [{ w: 5 }, { w: 5 }, { w: 5 }, { w: 1 }];
    const measure = (/** @type {{ w: number }} */ item) => item.w;
    assert.deepEqual(paginate(items, { offset: 0, limit: 100, budget: 10, measure }), { page: items.slice(0, 2), nextOffset: 2 });
    assert.deepEqual(paginate(items, { offset: 2, limit: 100, budget: 10, measure }), { page: items.slice(2), nextOffset: null });
  });

  it('walks a whole list without loss for many budgets', () => {
    const items = Array.from({ length: 57 }, (_, i) => ({ id: `note-${i}`, text: 'x'.repeat((i * 37) % 90) }));
    for (const budget of [1, 40, 100, 333, 1000, 1e6]) {
      for (const limit of [1, 7, 200]) {
        const seen = [];
        let offset = 0;
        for (let guard = 0; guard < 100; guard++) {
          const { page, nextOffset } = paginate(items, { offset, limit, budget });
          assert.ok(page.length >= 1 && page.length <= limit);
          if (page.length > 1) assert.ok(page.reduce((sum, item) => sum + JSON.stringify(item).length + 1, 0) <= budget);
          seen.push(...page);
          if (nextOffset === null) break;
          assert.equal(nextOffset, offset + page.length);
          offset = nextOffset;
        }
        assert.deepEqual(seen, items, `budget ${budget}, limit ${limit}`);
      }
    }
  });

  it('fits a list into a budget by cutting from the end', () => {
    const items = ['aaaa', 'bbbb', 'cccc'];
    assert.deepEqual(fitList(items, 1e6), { list: items, truncated: false });
    assert.deepEqual(fitList([], 0), { list: [], truncated: false });
    const two = fitList(items, JSON.stringify(['aaaa', 'bbbb']).length + 1);
    assert.deepEqual(two, { list: ['aaaa', 'bbbb'], truncated: true });
    assert.deepEqual(fitList(items, 3), { list: [], truncated: true });
    assert.deepEqual(fitList(items, -5), { list: [], truncated: true });
    for (let budget = 0; budget < 40; budget++) {
      const { list, truncated } = fitList(items, budget);
      assert.deepEqual(list, items.slice(0, list.length), 'always a prefix');
      assert.equal(truncated, list.length < items.length);
      if (list.length > 0) assert.ok(JSON.stringify(list).length <= budget, `budget ${budget}: ${JSON.stringify(list).length}`);
    }
    const measured = fitList([{ w: 4 }, { w: 4 }, { w: 4 }], 10, (item) => item.w);
    assert.equal(measured.truncated, true);
    assert.ok(measured.list.length >= 1 && measured.list.length <= 2);
  });
});

describe('sha256Hex and mapLimit', () => {
  it('hashes text and bytes', () => {
    assert.equal(sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    assert.equal(sha256Hex('abc', 16), 'ba7816bf8f01cfea');
    assert.equal(sha256Hex(new TextEncoder().encode('abc')), sha256Hex('abc'));
    assert.equal(sha256Hex('héllo'), createHash('sha256').update('héllo', 'utf8').digest('hex'));
    assert.equal(sha256Hex('', 8).length, 8);
  });

  it('keeps the input order and the concurrency limit', async () => {
    let inFlight = 0;
    let peak = 0;
    const items = Array.from({ length: 25 }, (_, i) => i);
    const results = await mapLimit(items, 4, async (item, index) => {
      assert.equal(item, index);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await sleep((25 - item) % 5);
      inFlight -= 1;
      return item * 2;
    });
    assert.deepEqual(results, items.map((i) => i * 2));
    assert.ok(peak <= 4, `peak ${peak}`);
    assert.ok(peak >= 2, 'work runs in parallel');
    assert.deepEqual(await mapLimit([], 4, async () => 1), []);
    assert.deepEqual(await mapLimit([1, 2], 100, async (x) => x + 1), [2, 3]);
    assert.deepEqual(await mapLimit([1, 2, 3], 1, async (x) => x), [1, 2, 3]);
  });

  it('rejects when one call fails', async () => {
    let started = 0;
    await assert.rejects(
      mapLimit([1, 2, 3, 4, 5, 6, 7, 8], 2, async (x) => {
        started += 1;
        await sleep(2);
        if (x === 3) throw new Error('third item failed');
        return x;
      }),
      /third item failed/,
    );
    assert.ok(started >= 3);
  });
});

describe('atomicWrite', () => {
  /** @type {string} */
  let dir;
  before(async () => {
    dir = await makeTempDir('vgm-fsx-');
  });
  after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 3 }));

  it('creates and replaces files without leaving temp files', async () => {
    const target = path.join(dir, 'Plain Note.md');
    await atomicWrite(target, 'first\n');
    assert.equal(await fs.readFile(target, 'utf8'), 'first\n');
    await atomicWrite(target, 'second version, héllo 東京\n');
    assert.equal(await fs.readFile(target, 'utf8'), 'second version, héllo 東京\n');
    await atomicWrite(target, new Uint8Array([0, 1, 2, 255]));
    assert.deepEqual([...(await fs.readFile(target))], [0, 1, 2, 255]);
    await atomicWrite(target, '');
    assert.equal((await fs.stat(target)).size, 0);
    assert.deepEqual(await tempLeftovers(dir), []);
  });

  it('applies the requested file mode', async (t) => {
    if (process.platform === 'win32') return t.skip('POSIX file modes only');
    const target = path.join(dir, 'private.json');
    await atomicWrite(target, '{}', { mode: 0o600 });
    assert.equal((await fs.stat(target)).mode & 0o777, 0o600);
    await atomicWrite(target, '{"a":1}', { mode: 0o640 });
    assert.equal((await fs.stat(target)).mode & 0o777, 0o640);
  });

  it('creates only, with exclusive', async () => {
    const target = path.join(dir, 'Exclusive.md');
    await atomicWrite(target, 'winner\n', { exclusive: true });
    assert.equal(await fs.readFile(target, 'utf8'), 'winner\n');
    const error = await expectCode(atomicWrite(target, 'loser\n', { exclusive: true }), 'ALREADY_EXISTS');
    assert.ok(error instanceof VaultError);
    assert.ok(!error.message.includes(dir), 'no absolute path in the message');
    assert.equal(await fs.readFile(target, 'utf8'), 'winner\n');
    assert.deepEqual(await tempLeftovers(dir), []);

    const raced = path.join(dir, 'Raced.md');
    const results = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => atomicWrite(raced, `writer ${i}\n`, { exclusive: true })));
    const winners = results.map((r, i) => (r.status === 'fulfilled' ? i : -1)).filter((i) => i >= 0);
    assert.equal(winners.length, 1);
    assert.equal(await fs.readFile(raced, 'utf8'), `writer ${winners[0]}\n`);
    for (const result of results) if (result.status === 'rejected') assert.equal(result.reason.code, 'ALREADY_EXISTS');
    assert.deepEqual(await tempLeftovers(dir), []);
  });

  it('runs beforeCommit after the temp file is complete and before the target changes', async () => {
    const target = path.join(dir, 'Hooked.md');
    await fs.writeFile(target, 'old\n');
    /** @type {string[]} */
    let seenTemp = [];
    let targetDuringHook = '';
    let tempDuringHook = '';
    await atomicWrite(target, 'new\n', {
      beforeCommit: async () => {
        seenTemp = await tempLeftovers(dir);
        targetDuringHook = await fs.readFile(target, 'utf8');
        tempDuringHook = await fs.readFile(path.join(dir, seenTemp[0]), 'utf8');
      },
    });
    assert.equal(seenTemp.length, 1);
    assert.match(seenTemp[0], new RegExp(`^\\.Hooked\\.md\\.vgm-${process.pid}-[0-9a-f]+\\.tmp$`), 'temp name: dot, base name, pid, random hex');
    assert.equal(targetDuringHook, 'old\n');
    assert.equal(tempDuringHook, 'new\n');
    assert.equal(await fs.readFile(target, 'utf8'), 'new\n');
    assert.deepEqual(await tempLeftovers(dir), []);
  });

  it('leaves the target alone and removes the temp file when beforeCommit throws', async () => {
    const target = path.join(dir, 'Guarded.md');
    await fs.writeFile(target, 'keep me\n');
    const failure = new VaultError('CONFLICT', 'changed on disk');
    await assert.rejects(
      atomicWrite(target, 'replacement\n', {
        beforeCommit: async () => {
          throw failure;
        },
      }),
      (err) => err === failure,
    );
    assert.equal(await fs.readFile(target, 'utf8'), 'keep me\n');
    const fresh = path.join(dir, 'Never Created.md');
    await assert.rejects(
      atomicWrite(fresh, 'x', {
        exclusive: true,
        beforeCommit: () => {
          throw new Error('plain error');
        },
      }),
      /plain error/,
    );
    await assert.rejects(fs.stat(fresh), { code: 'ENOENT' });
    assert.deepEqual(await tempLeftovers(dir), []);
  });

  it('fails with a VaultError when the folder does not exist', async () => {
    const target = path.join(dir, 'missing-folder', 'Note.md');
    const error = await expectCode(atomicWrite(target, 'x'), ['IO_ERROR']).catch((err) => err);
    assert.ok(error instanceof Error);
    await assert.rejects(fs.stat(path.join(dir, 'missing-folder')), { code: 'ENOENT' }, 'folders are not created here');
    assert.ok((await listFiles(dir)).every((rel) => !rel.includes('missing-folder')));
  });

  it('copes with very long file names', async () => {
    const target = path.join(dir, `${'n'.repeat(240)}.md`);
    await atomicWrite(target, 'long name\n');
    assert.equal(await fs.readFile(target, 'utf8'), 'long name\n');
    await atomicWrite(target, 'long name, replaced\n');
    assert.equal(await fs.readFile(target, 'utf8'), 'long name, replaced\n');
    assert.deepEqual(await tempLeftovers(dir), []);
  });
});

describe('readCapped', () => {
  it('reads the whole file up to the limit and one byte more when it is larger', async () => {
    const dir = await makeTempDir();
    try {
      const file = path.join(dir, 'f.bin');
      const data = Buffer.from(Array.from({ length: 200000 }, (_, i) => i % 251));
      await fs.writeFile(file, data);
      const handle = await fs.open(file, 'r');
      try {
        assert.ok((await readCapped(handle, 1_000_000, data.length)).equals(data));
      } finally {
        await handle.close();
      }
      // The size hint is wrong on purpose: the file "grew" after it was measured.
      for (const hint of [0, 10, data.length]) {
        const again = await fs.open(file, 'r');
        try {
          const part = await readCapped(again, 1000, hint);
          assert.equal(part.length, 1001, `hint ${hint}: one byte over the limit, never the whole file`);
          assert.ok(part.equals(data.subarray(0, 1001)));
        } finally {
          await again.close();
        }
        const whole = await fs.open(file, 'r');
        try {
          assert.ok((await readCapped(whole, data.length, hint)).equals(data), `hint ${hint}`);
        } finally {
          await whole.close();
        }
      }
      await fs.writeFile(file, '');
      const empty = await fs.open(file, 'r');
      try {
        assert.equal((await readCapped(empty, 100, 0)).length, 0);
      } finally {
        await empty.close();
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('atomicWrite: checked parent folder', () => {
  it('refuses to write when the folder is not the expected one, and leaves no temp file', async () => {
    const dir = await makeTempDir();
    try {
      await fs.mkdir(path.join(dir, 'a'));
      await fs.mkdir(path.join(dir, 'b'));
      const a = await fs.stat(path.join(dir, 'a'));
      const b = await fs.stat(path.join(dir, 'b'));
      await atomicWrite(path.join(dir, 'a', 'x.md'), 'one', { parent: { dev: a.dev, ino: a.ino } });
      assert.equal(await fs.readFile(path.join(dir, 'a', 'x.md'), 'utf8'), 'one');
      await expectCode(atomicWrite(path.join(dir, 'a', 'x.md'), 'two', { parent: { dev: b.dev, ino: b.ino } }), 'CONFLICT');
      await expectCode(atomicWrite(path.join(dir, 'a', 'y.md'), 'two', { exclusive: true, parent: { dev: b.dev, ino: b.ino } }), 'CONFLICT');
      assert.equal(await fs.readFile(path.join(dir, 'a', 'x.md'), 'utf8'), 'one');
      assert.deepEqual(await listFiles(dir), ['a/x.md']);
      assert.deepEqual(await tempLeftovers(dir), []);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
