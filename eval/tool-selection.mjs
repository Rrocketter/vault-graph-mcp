#!/usr/bin/env node
// Tool-selection eval. Measures whether a small model picks the right vault-graph tool from a
// realistic prompt. Opt-in: it needs a logged-in `claude` command-line tool and costs a few cents.
//
//   npm run eval
//   npm run eval -- --cases search-topic,backlinks --repeat 3
//   npm run eval -- --distractors
//
// Options: --cases <ids>   comma separated case ids (default: all). --case <id> is the same.
//          --tier <name>   core, extended or negative
//          --repeat <n>    runs per case. A case passes when it passes in most runs.
//          --distractors   also run four cases with a second server that offers generic tools
//          --concurrency   runs at once (default 4)
//          --model <id>    default $EVAL_MODEL or claude-haiku-5-5
// Exit code 1 when a threshold is missed.

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { TOOL_ORDER } from '../src/tools/index.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = 'vault-graph';
const DISTRACTOR = 'files';
const READ_TOOLS = new Set(TOOL_ORDER.slice(0, 10));
const DISTRACTOR_TOOLS = new Set(['search', 'fetch', 'list_files']);
const DISTRACTOR_CASES = ['search-topic', 'search-explicit', 'backlinks', 'overview'];

const { values } = parseArgs({
  options: {
    cases: { type: 'string' },
    case: { type: 'string' },
    tier: { type: 'string' },
    repeat: { type: 'string', default: '1' },
    distractors: { type: 'boolean', default: false },
    concurrency: { type: 'string', default: '4' },
    model: { type: 'string' },
    budget: { type: 'string', default: '0.20' },
  },
});
const model = values.model ?? process.env.EVAL_MODEL ?? 'claude-haiku-5-5';
const repeat = Math.max(1, Number.parseInt(values.repeat ?? '1', 10) || 1);
const concurrency = Math.max(1, Number.parseInt(values.concurrency ?? '4', 10) || 4);

/** @typedef {{ id: string, tier: string, prompt: string, expect: any }} Case */
/** @type {Case[]} */
let cases = JSON.parse(await fs.readFile(path.join(root, 'eval', 'cases.json'), 'utf8'));
const caseList = values.cases ?? values.case;
if (caseList) {
  const wanted = caseList.split(',').map((s) => s.trim()).filter(Boolean);
  const missing = wanted.filter((id) => !cases.some((c) => c.id === id));
  if (missing.length > 0) {
    console.error(`Unknown case id: ${missing.join(', ')}`);
    process.exit(2);
  }
  cases = wanted.map((id) => /** @type {Case} */ (cases.find((c) => c.id === id)));
}
if (values.tier) cases = cases.filter((c) => c.tier === values.tier);

const work = await fs.mkdtemp(path.join(os.tmpdir(), 'vgm-eval-'));
const fixture = path.join(root, 'test', 'fixtures', 'vault');
const serverArgs = [path.join(root, 'src', 'index.js'), fixture, '--no-cache', '--no-embeddings', '--no-watch', '--log-level', 'error'];
const configs = {
  plain: path.join(work, 'mcp.json'),
  distractors: path.join(work, 'mcp-distractors.json'),
};
await fs.writeFile(configs.plain, JSON.stringify({ mcpServers: { [SERVER]: { command: process.execPath, args: serverArgs } } }));
await fs.writeFile(
  configs.distractors,
  JSON.stringify({
    mcpServers: {
      [SERVER]: { command: process.execPath, args: serverArgs },
      [DISTRACTOR]: { command: process.execPath, args: [path.join(root, 'eval', 'distractor-server.mjs')] },
    },
  }),
);

/**
 * Argument values that count as equal: strings ignore case and a leading "#", lists match when
 * they hold the expected value, other values compare as JSON.
 * @param {unknown} want
 * @param {unknown} got
 * @returns {boolean}
 */
function sameValue(want, got) {
  if (typeof want === 'string' && typeof got === 'string') return got.replace(/^#/, '').toLowerCase() === want.replace(/^#/, '').toLowerCase();
  if (Array.isArray(got)) return got.some((item) => sameValue(want, item));
  return JSON.stringify(want) === JSON.stringify(got);
}

/**
 * @param {Record<string, unknown>} want
 * @param {Record<string, unknown>} got
 */
const argsMatch = (want, got) => Object.entries(want).every(([key, value]) => key in got && sameValue(value, got[key]));

/**
 * @param {{ name: string, args: Record<string, unknown> }[]} calls
 * @param {any} expect
 * @returns {{ pass: boolean, why: string }}
 */
function score(calls, expect) {
  if (expect.none) return calls.length === 0 ? { pass: true, why: '' } : { pass: false, why: `called ${calls[0].name}` };
  const want = expect.args;
  if (expect.first) {
    const call = calls[0];
    if (!call) return { pass: false, why: 'no call' };
    if (!expect.first.includes(call.name)) return { pass: false, why: `first call was ${call.name}` };
    if (want && !argsMatch(want, call.args)) return { pass: false, why: `arguments ${JSON.stringify(call.args)}` };
    return { pass: true, why: '' };
  }
  const groups = expect.all ?? [expect.any];
  for (const group of groups) {
    const hit = calls.find((c) => group.includes(c.name) && (!want || argsMatch(want, c.args)));
    if (!hit) return { pass: false, why: `none of ${group.join(', ')}${calls.length ? ` (called ${calls.map((c) => c.name).join(', ')})` : ''}` };
  }
  return { pass: true, why: '' };
}

/**
 * Runs one prompt through `claude -p` and reads the stream.
 * @param {Case} testCase
 * @param {'plain'|'distractors'} variant
 */
async function runOnce(testCase, variant) {
  const args = [
    '-p', testCase.prompt,
    '--model', model,
    '--mcp-config', configs[variant], '--strict-mcp-config',
    // Leave out the user's own settings and CLAUDE.md, which can name a vault and make the score look better.
    '--setting-sources', 'project,local',
    '--tools', '', '--allowedTools', `mcp__${SERVER}`, ...(variant === 'distractors' ? [`mcp__${DISTRACTOR}`] : []),
    '--permission-mode', 'dontAsk',
    '--output-format', 'stream-json', '--verbose',
    '--no-session-persistence', '--max-budget-usd', values.budget ?? '0.20',
  ];
  const child = spawn('claude', args, { cwd: work, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (out += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (err += chunk));
  const timer = setTimeout(() => child.kill('SIGKILL'), 180000);
  const code = await new Promise((resolve) => child.on('close', resolve));
  clearTimeout(timer);

  /** @type {{ name: string, args: Record<string, unknown> }[]} */
  const calls = [];
  /** @type {string[]} */
  const unknownTools = [];
  let errors = 0;
  let results = 0;
  let cost = 0;
  let turns = 0;
  let failure = '';
  for (const line of out.split('\n')) {
    if (!line.trim().startsWith('{')) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'assistant') {
      for (const item of event.message?.content ?? []) {
        if (item.type !== 'tool_use') continue;
        const match = /^mcp__([^_]+(?:-[^_]+)*)__(.+)$/.exec(item.name);
        if (!match) {
          calls.push({ name: item.name, args: item.input ?? {} });
          continue;
        }
        const [, server, tool] = match;
        const known = server === SERVER ? READ_TOOLS.has(tool) : server === DISTRACTOR && DISTRACTOR_TOOLS.has(tool);
        if (!known) unknownTools.push(item.name);
        calls.push({ name: tool, args: item.input ?? {}, ...(server === DISTRACTOR ? { distractor: true } : {}) });
      }
    } else if (event.type === 'user') {
      for (const item of event.message?.content ?? []) {
        if (item.type === 'tool_result') {
          results += 1;
          if (item.is_error) errors += 1;
        }
      }
    } else if (event.type === 'result') {
      cost = Number(event.total_cost_usd ?? event.cost_usd ?? 0);
      turns = Number(event.num_turns ?? 0);
      if (event.is_error) failure = String(event.result ?? 'error').slice(0, 200);
    }
  }
  if (calls.length === 0 && out.trim() === '') failure = `no output (exit ${code}): ${err.slice(-200)}`;
  return { calls, unknownTools, errors, results, cost, turns, failure };
}

/**
 * Runs one case `repeat` times. It passes when it passes in most runs.
 * @param {Case} testCase
 * @param {'plain'|'distractors'} variant
 */
async function runCase(testCase, variant) {
  const expect = variant === 'distractors'
    ? { first: testCase.expect.first ?? testCase.expect.any ?? testCase.expect.all?.[0], ...(testCase.expect.args ? { args: testCase.expect.args } : {}) }
    : testCase.expect;
  const runs = [];
  for (let i = 0; i < repeat; i++) {
    const run = await runOnce(testCase, variant);
    const verdict = run.failure ? { pass: false, why: run.failure } : score(run.calls, expect);
    runs.push({ ...run, ...verdict });
  }
  const passed = runs.filter((r) => r.pass).length;
  return { id: testCase.id, tier: testCase.tier, variant, prompt: testCase.prompt, expect, pass: passed * 2 > runs.length, runs };
}

/** @type {{ testCase: Case, variant: 'plain'|'distractors' }[]} */
const jobs = cases.map((testCase) => ({ testCase, variant: 'plain' }));
if (values.distractors) {
  const all = JSON.parse(await fs.readFile(path.join(root, 'eval', 'cases.json'), 'utf8'));
  for (const id of DISTRACTOR_CASES) jobs.push({ testCase: all.find((/** @type {Case} */ c) => c.id === id), variant: 'distractors' });
}

console.error(`eval: ${jobs.length} runs x ${repeat}, model ${model}, ${concurrency} at a time`);
/** @type {Awaited<ReturnType<typeof runCase>>[]} */
const results = new Array(jobs.length);
let next = 0;
await Promise.all(
  Array.from({ length: Math.min(concurrency, jobs.length) }, async () => {
    while (next < jobs.length) {
      const index = next++;
      results[index] = await runCase(jobs[index].testCase, jobs[index].variant);
    }
  }),
);

const rows = results.map((r) => {
  const run = r.runs[0];
  return {
    case: r.variant === 'distractors' ? `${r.id} (+distractors)` : r.id,
    expected: JSON.stringify(r.expect.none ? 'no call' : r.expect.first ?? r.expect.all ?? r.expect.any).replace(/"/g, ''),
    called: run.calls.map((c) => c.name).join(' > ') || '-',
    pass: r.pass ? 'yes' : `NO ${run.why}`,
    calls: String(run.calls.length),
    cost: `$${r.runs.reduce((sum, x) => sum + x.cost, 0).toFixed(4)}`,
  };
});
const widths = Object.fromEntries(Object.keys(rows[0] ?? {}).map((key) => [key, Math.max(key.length, ...rows.map((row) => String(row[/** @type {keyof typeof row} */ (key)]).length))]));
const line = (/** @type {Record<string, string>} */ row) => Object.keys(widths).map((key) => String(row[key]).padEnd(widths[key])).join('  ');
console.log(line(Object.fromEntries(Object.keys(widths).map((key) => [key, key]))));
for (const row of rows) console.log(line(row));

const allRuns = results.flatMap((r) => r.runs);
const toolCalls = allRuns.flatMap((r) => r.calls);
const totalCost = allRuns.reduce((sum, r) => sum + r.cost, 0);
const passed = results.filter((r) => r.pass).length;
const corePassed = results.filter((r) => r.tier === 'core' && r.variant === 'plain').every((r) => r.pass);
const unknown = allRuns.reduce((sum, r) => sum + r.unknownTools.length, 0);
const resultCount = allRuns.reduce((sum, r) => sum + r.results, 0);
const errorCount = allRuns.reduce((sum, r) => sum + r.errors, 0);
const meanCalls = toolCalls.length / Math.max(1, allRuns.length);
const accuracy = passed / Math.max(1, results.length);
const checks = [
  ['every core case passes', corePassed],
  ['at least 85 percent of cases pass', accuracy >= 0.85],
  ['no call names a tool that does not exist', unknown === 0],
  ['at most 10 percent of calls end in an error', resultCount === 0 || errorCount / resultCount <= 0.1],
  ['at most 3 calls per case on average', meanCalls <= 3],
];
console.log(`\npassed ${passed} of ${results.length} (${(accuracy * 100).toFixed(0)} percent), ${toolCalls.length} calls (mean ${meanCalls.toFixed(2)}), ${errorCount} errors, cost $${totalCost.toFixed(4)}`);
for (const [name, ok] of checks) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
await fs.mkdir(path.join(root, 'eval', 'results'), { recursive: true });
const file = path.join(root, 'eval', 'results', `${stamp}.json`);
await fs.writeFile(file, `${JSON.stringify({ model, repeat, accuracy, passed, total: results.length, cost: totalCost, meanCalls, checks: Object.fromEntries(checks), results }, null, 2)}\n`);
console.error(`eval: wrote ${file}`);
await fs.rm(work, { recursive: true, force: true });
process.exit(checks.every(([, ok]) => ok) ? 0 : 1);
