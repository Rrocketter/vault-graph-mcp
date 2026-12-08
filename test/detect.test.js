// @ts-check
// Vault detection: registry paths per platform, parsing, selection, resolution order.

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { cleanValue, readRegistry, registryFiles, resolveVault, selectVault } from '../src/detect.js';
import { loadConfig } from '../src/config.js';
import { FIXTURE_VAULT, makeTempDir, writeFiles } from './helpers.js';

/** @type {string} */
let sandbox;
/** @type {string} */
let home;
/** @type {string} */
let emptyCwd;
before(async () => {
  sandbox = await makeTempDir('vgm-detect-');
  home = path.join(sandbox, 'home');
  emptyCwd = path.join(sandbox, 'cwd');
  await fs.mkdir(home);
  await fs.mkdir(emptyCwd);
});
after(async () => {
  await fs.rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
});

/**
 * @param {string} name
 * @param {boolean} [obsidian] add a .obsidian folder
 * @returns {Promise<string>} real path of a new vault folder
 */
async function makeVaultDir(name, obsidian = false) {
  const dir = path.join(sandbox, name);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'Note.md'), '# Note\n');
  if (obsidian) await fs.mkdir(path.join(dir, '.obsidian'));
  return fs.realpath(dir);
}

/** @param {Record<string, { path: string, ts?: number, open?: boolean }>} vaults */
const registryJson = (vaults) => JSON.stringify({ vaults });

/**
 * Writes a macOS-style registry under a fresh home.
 * @param {string} text
 * @returns {Promise<string>} the home directory
 */
async function homeWithRegistry(text) {
  const h = await fs.mkdtemp(path.join(sandbox, 'h-'));
  const file = registryFiles('darwin', {}, h)[0];
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text);
  return h;
}

describe('registryFiles', () => {
  it('macOS', () => {
    assert.deepEqual(registryFiles('darwin', {}, '/Users/ann'), ['/Users/ann/Library/Application Support/obsidian/obsidian.json']);
  });
  it('Windows uses APPDATA, else the roaming folder under the home directory', () => {
    assert.deepEqual(registryFiles('win32', { APPDATA: 'D:\\Roam' }, 'C:\\Users\\ann'), ['D:\\Roam\\obsidian\\obsidian.json']);
    assert.deepEqual(registryFiles('win32', {}, 'C:\\Users\\ann'), ['C:\\Users\\ann\\AppData\\Roaming\\obsidian\\obsidian.json']);
    assert.deepEqual(registryFiles('win32', { APPDATA: '${APPDATA}' }, 'C:\\Users\\ann'), ['C:\\Users\\ann\\AppData\\Roaming\\obsidian\\obsidian.json']);
  });
  it('Linux: XDG, Flatpak and Snap', () => {
    assert.deepEqual(registryFiles('linux', {}, '/home/ann'), [
      '/home/ann/.config/obsidian/obsidian.json',
      '/home/ann/.var/app/md.obsidian.Obsidian/config/obsidian/obsidian.json',
      '/home/ann/snap/obsidian/current/.config/obsidian/obsidian.json',
    ]);
    assert.equal(registryFiles('linux', { XDG_CONFIG_HOME: '/x/cfg' }, '/home/ann')[0], '/x/cfg/obsidian/obsidian.json');
  });
});

describe('cleanValue', () => {
  it('treats empty, blank and unexpanded placeholders as not set', () => {
    for (const v of [undefined, null, '', '   ', '${user_config.vault_path}', ' ${X}']) assert.equal(cleanValue(v), undefined, String(v));
    assert.equal(cleanValue('/a/b'), '/a/b');
  });
});

describe('readRegistry', () => {
  it('reads a good file and keeps the open flag and the time stamp', async () => {
    const a = await makeVaultDir('read-a');
    const h = await homeWithRegistry(registryJson({ aaaaaaaaaaaaaaaa: { path: a, ts: 1700000000000, open: true } }));
    const entries = await readRegistry(registryFiles('darwin', {}, h));
    assert.deepEqual(entries, [{ path: a, name: 'read-a', open: true, ts: 1700000000000 }]);
  });
  it('skips empty, oversized, broken and wrongly shaped files', async () => {
    const a = await makeVaultDir('skip-a');
    const big = JSON.stringify({ vaults: { x: { path: a } }, pad: 'x'.repeat(1048576) });
    for (const text of ['', big, '{broken', '[]', '{"vaults": []}', '{"vaults": {"x": 5, "y": {"path": 7}}}']) {
      const h = await homeWithRegistry(text);
      assert.deepEqual(await readRegistry(registryFiles('darwin', {}, h)), [], text.slice(0, 20));
    }
    assert.deepEqual(await readRegistry([path.join(sandbox, 'missing.json')]), []);
  });
  it('drops entries whose folder is gone, that are not absolute, or that are files', async () => {
    const a = await makeVaultDir('drop-a');
    const h = await homeWithRegistry(
      registryJson({
        one: { path: a },
        two: { path: path.join(sandbox, 'gone') },
        three: { path: 'relative/dir' },
        four: { path: path.join(a, 'Note.md') },
      }),
    );
    const entries = await readRegistry(registryFiles('darwin', {}, h));
    assert.deepEqual(entries.map((e) => e.path), [a]);
  });
  it('merges files and de-duplicates by real path', async () => {
    const a = await makeVaultDir('merge-a');
    const b = await makeVaultDir('merge-b');
    const link = path.join(sandbox, 'merge-link');
    await fs.symlink(a, link);
    const h = await fs.mkdtemp(path.join(sandbox, 'h-'));
    const files = registryFiles('linux', {}, h);
    await writeFiles(h, {
      '.config/obsidian/obsidian.json': registryJson({ x: { path: a, ts: 5 }, y: { path: link, ts: 9, open: true } }),
      '.var/app/md.obsidian.Obsidian/config/obsidian/obsidian.json': registryJson({ z: { path: b, ts: 1 } }),
    });
    const entries = await readRegistry(files);
    assert.equal(entries.length, 2);
    const merged = /** @type {any} */ (entries.find((e) => e.path === a));
    assert.equal(merged.ts, 9);
    assert.equal(merged.open, true);
  });
});

describe('selectVault', () => {
  const e = (/** @type {string} */ p, /** @type {boolean} */ open, /** @type {number} */ ts) => ({ path: p, name: p, open, ts });
  it('none, one', () => {
    assert.equal(selectVault([]), null);
    assert.equal(selectVault([e('/a', false, 1)])?.path, '/a');
  });
  it('exactly one open vault wins over a newer closed one', () => {
    assert.equal(selectVault([e('/a', false, 9), e('/b', true, 1)])?.path, '/b');
  });
  it('several open: the newest of the open ones', () => {
    assert.equal(selectVault([e('/a', true, 1), e('/b', true, 5), e('/c', false, 99)])?.path, '/b');
  });
  it('none open: the newest of all', () => {
    assert.equal(selectVault([e('/a', false, 1), e('/b', false, 5)])?.path, '/b');
  });
  it('equal time stamps: the path that sorts first', () => {
    assert.equal(selectVault([e('/b', false, 5), e('/a', false, 5)])?.path, '/a');
  });
});

describe('resolveVault, in order', () => {
  it('1: an argument wins over everything', async () => {
    const arg = await makeVaultDir('order-arg');
    const envDir = await makeVaultDir('order-env');
    const r = await resolveVault({ vault: arg, vaultSource: 'argument' }, { VAULT_GRAPH_VAULT: envDir }, emptyCwd, 'darwin', home);
    assert.equal(r?.path, arg);
    assert.equal(r?.source, 'argument');
  });
  it('2 and 3: VAULT_GRAPH_VAULT wins over VAULT_PATH, which is an alias', async () => {
    const a = await makeVaultDir('order-env-a');
    const b = await makeVaultDir('order-env-b');
    const both = await resolveVault({}, { VAULT_GRAPH_VAULT: a, VAULT_PATH: b }, emptyCwd, 'darwin', home);
    assert.equal(both?.path, a);
    assert.equal(both?.source, 'environment');
    const alias = await resolveVault({}, { VAULT_PATH: b }, emptyCwd, 'darwin', home);
    assert.equal(alias?.path, b);
    assert.equal(alias?.from, 'VAULT_PATH');
  });
  it('empty values fall through to the next source, an unexpanded placeholder is an error', async () => {
    const b = await makeVaultDir('order-alias');
    const r = await resolveVault({}, { VAULT_GRAPH_VAULT: ' ', VAULT_PATH: b }, emptyCwd, 'darwin', home);
    assert.equal(r?.path, b);
    const cwdVault = await makeVaultDir('order-placeholder', true);
    await assert.rejects(
      resolveVault({}, { VAULT_GRAPH_VAULT: '${user_config.vault_path}', VAULT_PATH: b }, cwdVault, 'darwin', home),
      (/** @type {any} */ err) => err.code === 'INVALID_ARGUMENT' && /VAULT_GRAPH_VAULT is an unexpanded placeholder/.test(err.message),
    );
    // A valid path from a higher source wins, whatever a lower source holds.
    const fromArgument = await resolveVault({ vault: b, vaultSource: 'argument' }, { VAULT_GRAPH_VAULT: '${user_config.vault_path}' }, emptyCwd, 'darwin', home);
    assert.equal(fromArgument?.path, b);
    assert.equal(await resolveVault({}, { VAULT_GRAPH_VAULT: '  ', VAULT_PATH: '' }, emptyCwd, 'darwin', home), null);
  });
  it('an explicit path that does not exist throws, names its source and never falls through', async () => {
    const cwdVault = await makeVaultDir('order-cwd-fallback', true);
    const h = await homeWithRegistry(registryJson({ x: { path: cwdVault } }));
    await assert.rejects(
      resolveVault({}, { VAULT_PATH: path.join(sandbox, 'nope') }, cwdVault, 'darwin', h),
      (/** @type {any} */ err) => err.code === 'INVALID_ARGUMENT' && /^vault path from VAULT_PATH \(".*nope"\) does not exist or is not a directory$/.test(err.message),
    );
    await assert.rejects(resolveVault({ vault: path.join(FIXTURE_VAULT, 'Home.md'), vaultSource: 'argument' }, {}, cwdVault, 'darwin', h), /not a directory/);
  });
  it('4: the working directory counts only with a direct .obsidian child', async () => {
    const vault = await makeVaultDir('order-cwd', true);
    const r = await resolveVault({}, {}, vault, 'darwin', home);
    assert.equal(r?.source, 'cwd');
    assert.equal(r?.path, vault);
    // A subfolder of a vault, and a parent of one, do not count.
    await fs.mkdir(path.join(vault, 'Sub'));
    assert.equal(await resolveVault({}, {}, path.join(vault, 'Sub'), 'darwin', home), null);
    assert.equal(await resolveVault({}, {}, sandbox, 'darwin', home), null);
  });
  it('4: other vaults in the registry are counted', async () => {
    const vault = await makeVaultDir('order-cwd-others', true);
    const other = await makeVaultDir('order-cwd-others-2');
    const h = await homeWithRegistry(registryJson({ a: { path: vault }, b: { path: other } }));
    const r = await resolveVault({}, {}, vault, 'darwin', h);
    assert.equal(r?.source, 'cwd');
    assert.equal(r?.otherVaults, 1);
  });
  it('5: Obsidian registry, on each platform', async () => {
    const vault = await makeVaultDir('order-obs');
    const body = registryJson({ a: { path: vault, ts: 1, open: true } });
    const darwin = await homeWithRegistry(body);
    assert.equal((await resolveVault({}, {}, emptyCwd, 'darwin', darwin))?.source, 'obsidian');
    const linux = await fs.mkdtemp(path.join(sandbox, 'h-'));
    await writeFiles(linux, { '.config/obsidian/obsidian.json': body });
    assert.equal((await resolveVault({}, {}, emptyCwd, 'linux', linux))?.path, vault);
    const snap = await fs.mkdtemp(path.join(sandbox, 'h-'));
    await writeFiles(snap, { 'snap/obsidian/current/.config/obsidian/obsidian.json': body });
    assert.equal((await resolveVault({}, {}, emptyCwd, 'linux', snap))?.path, vault);
    const xdg = await fs.mkdtemp(path.join(sandbox, 'h-'));
    await writeFiles(xdg, { 'cfg/obsidian/obsidian.json': body });
    assert.equal((await resolveVault({}, { XDG_CONFIG_HOME: path.join(xdg, 'cfg') }, emptyCwd, 'linux', xdg))?.path, vault);
  });
  it('nothing found gives null', async () => {
    assert.equal(await resolveVault({}, {}, emptyCwd, 'darwin', home), null);
  });
});

describe('loadConfig with detection', () => {
  const env = {};
  it('records the source and the number of other vaults', async () => {
    const a = await makeVaultDir('cfg-a');
    const b = await makeVaultDir('cfg-b');
    const h = await homeWithRegistry(registryJson({ a: { path: a, ts: 2, open: true }, b: { path: b, ts: 1 } }));
    const config = await loadConfig(['--no-cache'], env, { cwd: emptyCwd, platform: 'darwin', home: h });
    assert.equal(config.vaultRoot, a);
    assert.equal(config.vaultSource, 'obsidian');
    assert.equal(config.otherVaults, 1);
    assert.equal(config.unconfigured, undefined);
  });
  it('--allow-write needs an explicit path', async () => {
    const a = await makeVaultDir('cfg-write');
    const h = await homeWithRegistry(registryJson({ a: { path: a } }));
    await assert.rejects(
      loadConfig(['--allow-write', '--no-cache'], env, { cwd: emptyCwd, platform: 'darwin', home: h }),
      (/** @type {any} */ err) => err.message === '--allow-write needs an explicit vault path',
    );
    const ok = await loadConfig([a, '--allow-write', '--no-cache'], env, { cwd: emptyCwd, platform: 'darwin', home: h });
    assert.equal(ok.allowWrite, true);
    assert.equal(ok.vaultSource, 'argument');
    const viaEnv = await loadConfig(['--allow-write', '--no-cache'], { VAULT_PATH: a }, { cwd: emptyCwd, platform: 'darwin', home: h });
    assert.equal(viaEnv.allowWrite, true);
    assert.equal(viaEnv.vaultSource, 'environment');
  });
  it('nothing found: --check and --allow-write fail, plain mode returns an unconfigured config', async () => {
    const where = { cwd: emptyCwd, platform: 'darwin', home };
    await assert.rejects(loadConfig(['--check'], env, where), /No Obsidian vault is configured/);
    await assert.rejects(loadConfig(['--allow-write'], env, where), /No Obsidian vault is configured/);
    const config = await loadConfig([], env, where);
    assert.deepEqual(config.unconfigured?.tried, ['argument', 'VAULT_GRAPH_VAULT', 'VAULT_PATH', 'cwd', 'obsidian.json']);
    assert.equal(config.allowWrite, false);
  });
});
