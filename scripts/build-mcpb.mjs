#!/usr/bin/env node
// Builds dist/vault-graph-mcp-<version>.mcpb, the one-click bundle for Claude Desktop.
// Run with `npm run build:mcpb`. Set MCPB_OUT_DIR to write the build and the bundle somewhere else.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MCPB_VERSION = '2.1.2';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outRoot = process.env.MCPB_OUT_DIR ? path.resolve(process.env.MCPB_OUT_DIR) : root;
const buildDir = path.join(outRoot, 'build', 'mcpb');
const distDir = path.join(outRoot, 'dist');

/** @param {string} file */
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));

/**
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 */
function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit', shell: process.platform === 'win32' });
  if (result.status !== 0) {
    console.error(`build-mcpb: "${command} ${args.join(' ')}" failed (${result.status ?? result.signal})`);
    process.exit(1);
  }
}

const pkg = readJson(path.join(root, 'package.json'));
const manifest = readJson(path.join(root, 'mcpb', 'manifest.json'));
if (manifest.version !== pkg.version) {
  console.error(`build-mcpb: mcpb/manifest.json is ${manifest.version} but package.json is ${pkg.version}`);
  process.exit(1);
}

fs.rmSync(buildDir, { recursive: true, force: true });
fs.mkdirSync(path.join(buildDir, 'server'), { recursive: true });
fs.mkdirSync(distDir, { recursive: true });

fs.copyFileSync(path.join(root, 'mcpb', 'manifest.json'), path.join(buildDir, 'manifest.json'));
for (const name of ['LICENSE', 'README.md']) fs.copyFileSync(path.join(root, name), path.join(buildDir, name));
fs.cpSync(path.join(root, 'src'), path.join(buildDir, 'server', 'src'), { recursive: true });
for (const name of ['package.json', 'package-lock.json']) fs.copyFileSync(path.join(root, name), path.join(buildDir, 'server', name));

run('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], path.join(buildDir, 'server'));
run('npx', ['--yes', `@anthropic-ai/mcpb@${MCPB_VERSION}`, 'validate', path.join(buildDir, 'manifest.json')], root);
const output = path.join(distDir, `vault-graph-mcp-${pkg.version}.mcpb`);
run('npx', ['--yes', `@anthropic-ai/mcpb@${MCPB_VERSION}`, 'pack', buildDir, output], root);
console.log(`build-mcpb: wrote ${output}`);
