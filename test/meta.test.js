// @ts-check
// Package metadata agrees across files, and the embed entry stays bundleable.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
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
