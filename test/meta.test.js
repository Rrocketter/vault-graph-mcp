// @ts-check
// Package metadata agrees across files, and the embed entry stays bundleable.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { TOOL_ORDER } from '../src/tools/index.js';
import { VERSION } from '../src/version.js';
import { REPO_ROOT } from './helpers.js';

/** @param {string} rel */
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8'));

/**
 * @param {string} entry
 * @returns {string[]} absolute paths of every local module reachable from the entry
 */
function localImports(entry) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length > 0) {
    const file = /** @type {string} */ (stack.pop());
    if (seen.has(file)) continue;
    seen.add(file);
    const text = fs.readFileSync(file, 'utf8');
    for (const m of text.matchAll(/(?:from|import)\s*\(?\s*['"](\.[^'"]+)['"]/g)) stack.push(path.resolve(path.dirname(file), m[1]));
  }
  return [...seen];
}

describe('version', () => {
  test('src/version.js equals package.json and the lock file', () => {
    const pkg = readJson('package.json');
    assert.equal(VERSION, pkg.version);
    assert.equal(readJson('package-lock.json').version, pkg.version);
  });
});

describe('embed entry', () => {
  test('no module reachable from src/embed.js uses import.meta or top-level await, or imports the CLI', () => {
    const files = localImports(fileURLToPath(new URL('../src/embed.js', import.meta.url)));
    assert.ok(files.length > 10);
    for (const file of files) {
      const text = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
      const rel = path.relative(REPO_ROOT, file);
      assert.ok(!/\bimport\.meta\b/.test(text), `${rel} uses import.meta`);
      assert.ok(!/^await\s/m.test(text), `${rel} uses top-level await`);
      assert.notEqual(rel, path.join('src', 'index.js'), 'embed imports the CLI');
      assert.ok(!/package\.json/.test(text), `${rel} reads package.json`);
    }
  });

  test('package.json exports the entry with types', () => {
    const exp = readJson('package.json').exports;
    assert.deepEqual(exp['./embed'], { types: './src/embed.d.ts', default: './src/embed.js' });
    assert.ok(fs.existsSync(path.join(REPO_ROOT, 'src', 'embed.d.ts')));
  });
});

describe('package files', () => {
  test('package.json, server.json and the .mcpb manifest agree on the version and the name', () => {
    const pkg = readJson('package.json');
    const server = readJson('server.json');
    const manifest = readJson('mcpb/manifest.json');
    assert.equal(server.version, pkg.version);
    assert.equal(server.packages[0].version, pkg.version);
    assert.equal(server.packages[0].identifier, pkg.name);
    assert.equal(manifest.version, pkg.version);
    assert.equal(manifest.name, pkg.name);
    assert.equal(pkg.mcpName, server.name);
    assert.equal(server.name, 'io.github.Rrocketter/vault-graph-mcp');
    assert.equal(manifest.license, pkg.license);
  });

  test('server.json has the shape the registry schema asks for', () => {
    const server = readJson('server.json');
    assert.equal(server.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
    assert.ok(server.description.length > 0 && server.description.length <= 100, `description is ${server.description.length} characters`);
    assert.match(server.name, /^[a-zA-Z0-9.-]+\/[a-zA-Z0-9._-]+$/);
    assert.deepEqual(server.packages[0].transport, { type: 'stdio' });
    assert.equal(server.packages[0].registryType, 'npm');
    for (const variable of server.packages[0].environmentVariables) assert.match(variable.name, /^[A-Z][A-Z0-9_]*$/);
  });

  test('the .mcpb manifest lists exactly the registered read tools, and the descriptions are short', () => {
    const manifest = readJson('mcpb/manifest.json');
    assert.deepEqual(manifest.tools.map((/** @type {any} */ t) => t.name), TOOL_ORDER.slice(0, 10));
    for (const tool of manifest.tools) assert.ok(tool.description.length > 10 && tool.description.length < 100, tool.name);
    assert.equal(manifest.user_config.vault_path.required, true);
    assert.equal(manifest.user_config.vault_path.default, undefined, 'no default folder');
    assert.deepEqual(Object.keys(manifest.server.mcp_config.env).sort(), ['VAULT_GRAPH_EMBEDDINGS', 'VAULT_GRAPH_VAULT']);
    assert.ok(!manifest.server.mcp_config.args.some((/** @type {string} */ a) => a.includes('allow-write')), 'the bundle is read-only');
  });

  test('npm pack lists only src, README, LICENSE, CHANGELOG, llms.txt and package.json', () => {
    const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: REPO_ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    const [report] = JSON.parse(output);
    const files = report.files.map((/** @type {{ path: string }} */ f) => f.path);
    assert.ok(files.includes('src/index.js') && files.includes('src/embed.js') && files.includes('src/embed.d.ts'));
    for (const name of ['README.md', 'LICENSE', 'CHANGELOG.md', 'llms.txt', 'package.json']) assert.ok(files.includes(name), name);
    for (const file of files) {
      assert.ok(/^(src\/|README\.md$|LICENSE$|CHANGELOG\.md$|llms\.txt$|package\.json$)/.test(file), `unexpected file in the tarball: ${file}`);
    }
  });

  test('llms.txt names every registered read tool and the install command', () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, 'llms.txt'), 'utf8');
    for (const name of TOOL_ORDER.slice(0, 10)) assert.ok(text.includes(`\`${name}\``), name);
    assert.ok(text.includes('npx -y vault-graph-mcp'));
    assert.ok(text.startsWith('# vault-graph-mcp\n\n> '));
  });

  test('the Dockerfile and glama.json exist and are consistent', () => {
    const docker = fs.readFileSync(path.join(REPO_ROOT, 'Dockerfile'), 'utf8');
    assert.match(docker, /npm ci --omit=dev --ignore-scripts/);
    assert.match(docker, /ENTRYPOINT \["node", "src\/index\.js"\]/);
    assert.deepEqual(readJson('glama.json').maintainers, ['Rrocketter']);
  });

  test('the release workflow is triggered by tags and does not publish unless the variable is set', () => {
    const text = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
    assert.match(text, /tags: \['v\*'\]/);
    assert.match(text, /vars\.NPM_TRUSTED_PUBLISHING == 'true'/);
    assert.match(text, /--draft/);
    assert.match(text, /cosign verify-blob/);
  });
});

describe('eval cases', () => {
  test('every case has an id, a tier, a prompt and an expectation that names real tools', () => {
    const cases = readJson('eval/cases.json');
    const names = new Set(TOOL_ORDER.slice(0, 10));
    const ids = new Set();
    for (const c of cases) {
      assert.ok(!ids.has(c.id), `duplicate id ${c.id}`);
      ids.add(c.id);
      assert.ok(['core', 'extended', 'negative'].includes(c.tier), c.id);
      assert.ok(typeof c.prompt === 'string' && c.prompt.length > 5, c.id);
      const keys = Object.keys(c.expect).filter((k) => k !== 'args');
      assert.equal(keys.length, 1, `${c.id}: one of first, any, all, none`);
      const listed = [c.expect.first, c.expect.any, ...(c.expect.all ?? [])].flat().filter(Boolean);
      for (const name of listed) assert.ok(names.has(name), `${c.id}: unknown tool ${name}`);
    }
    assert.ok(cases.filter((c) => c.tier === 'core').length >= 12);
  });
});
