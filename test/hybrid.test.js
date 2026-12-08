// @ts-check
import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { parseQuery, rrf, makeSnippet, hybridSearch, relatedNotes } from '../src/search/hybrid.js';
import {
  FIXTURE_VAULT,
  byCodePoint,
  closeCtx,
  connectClient,
  deadPort,
  exitWatchdog,
  expectCode,
  keywordEmbed,
  makeVault,
  openContext,
  startFakeOllama,
} from './helpers.js';
import { callError, callJson } from './legacy.js';
import { ALL_IDS, ID, referenceAdamicAdar, referenceAdjacency } from './fixture-facts.js';

after(() => exitWatchdog());

const round4 = (/** @type {number} */ x) => Math.round(x * 10000) / 10000;

describe('rrf', () => {
  it('fuses two lists with 1 / (60 + rank), normalised so that first everywhere is 1', () => {
    const fused = rrf([
      ['a', 'b', 'c'],
      ['a', 'c', 'd'],
    ]);
    const max = 2 / 61;
    assert.deepEqual(fused.map((row) => row.id), ['a', 'c', 'b', 'd']);
    assert.equal(fused[0].score, 1);
    assert.equal(fused[1].score, round4((1 / 63 + 1 / 62) / max));
    assert.equal(fused[2].score, round4(1 / 62 / max));
    assert.equal(fused[3].score, round4(1 / 63 / max));
    assert.deepEqual(fused.map((row) => row.ranks), [
      [1, 1],
      [3, 2],
      [2, null],
      [null, 3],
    ]);
  });

  it('breaks ties by id in code point order', () => {
    const fused = rrf([
      ['b', 'a'],
      ['a', 'b'],
    ]);
    assert.deepEqual(fused.map((row) => row.id), ['a', 'b']);
    assert.equal(fused[0].score, fused[1].score);
    assert.equal(fused[0].score, round4((1 / 61 + 1 / 62) / (2 / 61)));
    const mixed = rrf([['b', 'B', 'a']].map((list) => list), 60);
    assert.deepEqual(mixed.map((row) => row.id), ['b', 'B', 'a']);
    const tied = rrf([['x'], ['Y']]);
    assert.deepEqual(tied.map((row) => row.id), ['Y', 'x'], 'equal scores sort by code point');
  });

  it('gives the top of a single list the score 1', () => {
    const fused = rrf([['x', 'y', 'z']]);
    assert.deepEqual(fused, [
      { id: 'x', score: 1, ranks: [1] },
      { id: 'y', score: round4(61 / 62), ranks: [2] },
      { id: 'z', score: round4(61 / 63), ranks: [3] },
    ]);
  });

  it('honours another k', () => {
    const fused = rrf([['x', 'y']], 1);
    assert.equal(fused[0].score, 1);
    assert.equal(fused[1].score, round4((1 / 3) / (1 / 2)));
  });

  it('rounds to 4 decimals and returns nothing for no input', () => {
    for (const row of rrf([Array.from({ length: 50 }, (_, i) => `n${i}`), Array.from({ length: 50 }, (_, i) => `n${49 - i}`)])) {
      assert.equal(row.score, round4(row.score));
      assert.ok(row.score > 0 && row.score <= 1);
    }
    assert.deepEqual(rrf([]), []);
    assert.deepEqual(rrf([[]]), []);
  });
});

describe('parseQuery', () => {
  it('splits plain words into tokens', () => {
    assert.deepEqual(parseQuery('Tide Clock design'), { tokens: ['tide', 'clock', 'design'], phrases: [] });
  });

  it('takes double-quoted spans as phrases and still tokenizes their words', () => {
    const parsed = parseQuery('harbour "Signal Noise" floor "dark frame"');
    assert.deepEqual(parsed.tokens, ['harbour', 'signal', 'noise', 'floor', 'dark', 'frame']);
    assert.deepEqual(parsed.phrases.map((p) => p.toLowerCase()), ['signal noise', 'dark frame']);
  });

  it('handles an empty or punctuation-only query', () => {
    assert.deepEqual(parseQuery(''), { tokens: [], phrases: [] });
    assert.deepEqual(parseQuery('  ?!  ').tokens, []);
    assert.deepEqual(parseQuery('""').phrases, []);
  });

  it('uses the shared tokenizer', () => {
    assert.deepEqual(parseQuery('Café 東京都').tokens, ['cafe', '東京', '京都']);
  });
});

describe('makeSnippet', () => {
  const filler = (/** @type {string} */ word) => Array.from({ length: 60 }, () => word).join(' ');
  const text = [
    'Opening line about nothing in particular.', // 1
    filler('padding'), // 2
    'Here the comet appears once.', // 3
    filler('stuffing'), // 4
    'Later the comet and the meteor appear together.', // 5
    filler('wadding'), // 6
    'The comet and the meteor return.', // 7
    '',
  ].join('\n');

  it('picks the window with the most distinct query terms, the earliest on a tie', () => {
    const snippet = makeSnippet(text, ['comet', 'meteor']);
    assert.ok(snippet.text.includes('comet') && snippet.text.includes('meteor'));
    assert.ok(snippet.text.includes('appear together'), snippet.text);
    assert.ok(!snippet.text.includes('return'), 'the earlier of two equally good windows wins');
    assert.ok(snippet.line >= 4 && snippet.line <= 5, `line ${snippet.line}`);
  });

  it('returns a window around a single term', () => {
    const snippet = makeSnippet(text, ['comet']);
    assert.ok(snippet.text.includes('comet appears once'), snippet.text);
    assert.ok(snippet.line >= 2 && snippet.line <= 3);
  });

  it('keeps the snippet within the size limit and collapses whitespace', () => {
    for (const terms of [['comet'], ['meteor'], ['padding'], ['nothing', 'comet', 'meteor'], []]) {
      const snippet = makeSnippet(text, terms);
      assert.ok(snippet.text.length <= 240 + 6, `length ${snippet.text.length}`);
      assert.ok(!/\s{2,}/.test(snippet.text) && !snippet.text.includes('\n'));
      assert.ok(Number.isInteger(snippet.line) && snippet.line >= 1);
    }
    const small = makeSnippet(text, ['meteor'], { max: 80 });
    assert.ok(small.text.length <= 86);
    assert.ok(small.text.includes('meteor'));
  });

  it('marks cut text with an ellipsis', () => {
    const long = `${'before '.repeat(80)}needle ${'after '.repeat(80)}`;
    const snippet = makeSnippet(long, ['needle']);
    assert.ok(snippet.text.includes('needle'));
    assert.ok(snippet.text.includes('...'));
    assert.ok(snippet.text.length <= 246);
    const short = makeSnippet('A short line with a needle.', ['needle']);
    assert.equal(short.text, 'A short line with a needle.');
    assert.equal(short.line, 1);
  });

  it('returns the start of the text when there are no terms or no match', () => {
    const none = makeSnippet(text, []);
    assert.ok(none.text.startsWith('Opening line about nothing'));
    assert.equal(none.line, 1);
    const miss = makeSnippet(text, ['zzzzzz']);
    assert.ok(miss.text.startsWith('Opening line about nothing'));
  });

  it('starts at the given offset', () => {
    const offset = text.indexOf('Later the comet');
    const snippet = makeSnippet(text, [], { start: offset });
    assert.ok(snippet.text.startsWith('Later the comet'), snippet.text);
    assert.equal(snippet.line, 5);
    const withTerm = makeSnippet(text, ['comet'], { start: text.indexOf(filler('wadding')) });
    assert.ok(withTerm.text.includes('return'), 'matches before the offset are not used');
  });

  it('matches terms without regard to case or accents in the same way the tokenizer does', () => {
    const snippet = makeSnippet(`${filler('pad')}\nThe CAFÉ opens early.\n`, ['cafe']);
    assert.ok(snippet.text.includes('CAFÉ'), snippet.text);
  });

  it('copes with empty text and with one very long line', () => {
    assert.deepEqual(makeSnippet('', ['x']).text, '');
    const snippet = makeSnippet('word '.repeat(50000), ['word']);
    assert.ok(snippet.text.length <= 246);
  });
});

describe('hybridSearch: keyword only (embeddings disabled)', () => {
  /** @type {any} */
  let ctx;
  before(async () => {
    ctx = await openContext(FIXTURE_VAULT);
  });
  after(() => closeCtx(ctx));

  it('returns BM25 results with mode bm25 and a disabled semantic status', async () => {
    const result = await hybridSearch(ctx, { query: 'heliostat' });
    assert.equal(result.mode, 'bm25');
    assert.deepEqual(result.semantic, { status: 'disabled' });
    assert.deepEqual(result.terms, ['heliostat']);
    assert.deepEqual(result.hits, [{ id: ID.CA, score: 1, matched: ['bm25'], chunk: null }]);
  });

  it('ranks Calibration first for "calibration" and normalises the scores', async () => {
    const result = await hybridSearch(ctx, { query: 'calibration' });
    assert.equal(result.hits[0].id, ID.CA);
    assert.equal(result.hits[0].score, 1);
    assert.deepEqual(result.hits.map((h) => h.id).sort(byCodePoint), [ID.CA, ID.SA, ID.AS, ID.TC, ID.GL].sort(byCodePoint));
    for (let i = 1; i < result.hits.length; i++) {
      assert.ok(result.hits[i].score <= result.hits[i - 1].score);
      assert.equal(result.hits[i].score, round4(61 / (60 + i + 1)));
      assert.deepEqual(result.hits[i].matched, ['bm25']);
    }
  });

  it('gives the same result for mode bm25 and for auto', async () => {
    const auto = await hybridSearch(ctx, { query: 'tide clock harbour' });
    const bm25 = await hybridSearch(ctx, { query: 'tide clock harbour', mode: 'bm25' });
    assert.deepEqual(auto.hits, bm25.hits);
    assert.equal(bm25.mode, 'bm25');
    assert.ok(auto.hits.length >= 4);
  });

  it('requires quoted phrases to occur in the note text', async () => {
    const loose = await hybridSearch(ctx, { query: 'dark frame' });
    const looseIds = loose.hits.map((h) => h.id);
    assert.ok(looseIds.includes(ID.SA) && looseIds.includes(ID.D1), 'both notes hold the two words');
    const phrase = await hybridSearch(ctx, { query: '"dark frame"' });
    assert.deepEqual(phrase.hits.map((h) => h.id), [ID.SA]);
    const upper = await hybridSearch(ctx, { query: '"DARK   Frame"' });
    assert.deepEqual(upper.hits.map((h) => h.id), [ID.SA], 'phrases ignore case and runs of whitespace');
  });

  it('combines phrases with other words and with several phrases', async () => {
    const noise = await hybridSearch(ctx, { query: '"signal noise"' });
    assert.deepEqual(noise.hits.map((h) => h.id).sort(byCodePoint), [ID.CA, ID.SN, ID.SA, ID.GL].sort(byCodePoint));
    assert.ok(!noise.hits.some((h) => h.id === ID.TC), 'Tide Clock only has the words apart');
    const both = await hybridSearch(ctx, { query: '"signal noise" "dark frame" lamp' });
    assert.deepEqual(both.hits.map((h) => h.id), [ID.SA]);
  });

  it('does not match a phrase whose words occur only in the other order', async () => {
    // No note text holds "noise signal". A check that joins name, title and text with whitespace
    // would see "Signal Noise" + "# Signal Noise" as "signal noise signal noise" and match by mistake.
    const none = await hybridSearch(ctx, { query: '"noise signal"' });
    assert.deepEqual(none.hits, []);
  });

  it('applies the filter', async () => {
    const onlyProjects = await hybridSearch(ctx, { query: 'calibration', filter: (/** @type {string} */ id) => id.startsWith('Projects/') });
    assert.deepEqual(onlyProjects.hits.map((h) => h.id).sort(byCodePoint), [ID.AS, ID.TC].sort(byCodePoint));
    assert.equal(onlyProjects.hits[0].score, 1);
    const nothing = await hybridSearch(ctx, { query: 'calibration', filter: () => false });
    assert.deepEqual(nothing.hits, []);
  });

  it('returns nothing for words that occur nowhere and for an empty token list', async () => {
    assert.deepEqual((await hybridSearch(ctx, { query: 'xylophone zeppelin' })).hits, []);
    assert.deepEqual((await hybridSearch(ctx, { query: '?!' })).hits, []);
    assert.deepEqual((await hybridSearch(ctx, { query: 'zyxsecretword' })).hits, [], 'ignored notes are not searchable');
  });

  it('fails with EMBEDDINGS_UNAVAILABLE in semantic mode', async () => {
    await expectCode(hybridSearch(ctx, { query: 'heliostat', mode: 'semantic' }), 'EMBEDDINGS_UNAVAILABLE');
  });
});

describe('hybridSearch: with embeddings', () => {
  /** @type {Awaited<ReturnType<typeof startFakeOllama>>} */
  let ollama;
  /** @type {any} */
  let ctx;
  before(async () => {
    ollama = await startFakeOllama({ embed: keywordEmbed, dim: 16 });
    ctx = await openContext(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
  });
  after(async () => {
    await closeCtx(ctx);
    await ollama.close();
  });

  it('fuses both lists in auto mode', async () => {
    assert.deepEqual(ctx.embeddings.status(), { status: 'ready', model: 'nomic-embed-text', coverage: 1 });
    const result = await hybridSearch(ctx, { query: 'heliostat' });
    assert.equal(result.mode, 'hybrid');
    assert.deepEqual(result.semantic, { status: 'ready', model: 'nomic-embed-text', coverage: 1 });
    assert.equal(result.hits[0].id, ID.CA);
    assert.equal(result.hits[0].score, 1, 'first in both lists');
    assert.deepEqual([...result.hits[0].matched].sort(), ['bm25', 'semantic']);
    assert.equal(result.hits[0].chunk, 0);
    assert.equal(result.hits.length, 17, 'the semantic list ranks every note');
    for (const hit of result.hits.slice(1)) {
      assert.deepEqual(hit.matched, ['semantic']);
      assert.ok(Number.isInteger(hit.chunk));
      assert.ok(hit.score < 1 && hit.score > 0);
    }
    for (let i = 1; i < result.hits.length; i++) assert.ok(result.hits[i].score <= result.hits[i - 1].score);
  });

  it('sends the query with the query prefix', async () => {
    const before = ollama.requests.length;
    await hybridSearch(ctx, { query: 'spectral glossary' });
    assert.equal(ollama.requests.length, before + 1);
    assert.deepEqual(ollama.requests[before].body.input, ['search_query: spectral glossary']);
  });

  it('skips the embedding request in bm25 mode', async () => {
    const before = ollama.requests.length;
    const result = await hybridSearch(ctx, { query: 'heliostat', mode: 'bm25' });
    assert.equal(ollama.requests.length, before);
    assert.equal(result.mode, 'bm25');
    assert.deepEqual(result.hits, [{ id: ID.CA, score: 1, matched: ['bm25'], chunk: null }]);
  });

  it('uses only vectors in semantic mode', async () => {
    const result = await hybridSearch(ctx, { query: 'fog', mode: 'semantic' });
    assert.equal(result.mode, 'semantic');
    assert.equal(result.hits[0].id, ID.D2);
    assert.equal(result.hits[0].score, 1);
    for (const hit of result.hits) assert.deepEqual(hit.matched, ['semantic']);
    assert.equal(result.hits.length, 17);
  });

  it('treats quotes as plain text in semantic mode', async () => {
    const result = await hybridSearch(ctx, { query: '"noise signal" scripts', mode: 'semantic' });
    assert.equal(result.mode, 'semantic');
    assert.equal(result.hits.length, 17);
    assert.ok(ollama.requests[ollama.requests.length - 1].body.input[0].includes('noise signal'));
  });

  it('restricts the semantic list to notes that pass the phrase check', async () => {
    const result = await hybridSearch(ctx, { query: '"dark frame" spectral' });
    assert.equal(result.mode, 'hybrid');
    assert.deepEqual(result.hits.map((h) => h.id), [ID.SA]);
    assert.deepEqual([...result.hits[0].matched].sort(), ['bm25', 'semantic']);
  });

  it('applies the filter to both lists', async () => {
    const result = await hybridSearch(ctx, { query: 'heliostat', filter: (/** @type {string} */ id) => id.startsWith('People/') });
    assert.deepEqual(result.hits.map((h) => h.id).sort(byCodePoint), [ID.JW, ID.MO].sort(byCodePoint));
    for (const hit of result.hits) assert.deepEqual(hit.matched, ['semantic']);
  });

  it('exposes hybrid results through the search tool with snippets and headings', async () => {
    const client = await connectClient(ctx);
    try {
      const result = await callJson(client, 'search', { query: 'heliostat', limit: 3 });
      assert.equal(result.mode, 'hybrid');
      assert.deepEqual(result.semantic, { status: 'ready', model: 'nomic-embed-text', coverage: 1 });
      assert.equal(result.notice, undefined);
      assert.equal(result.total, 17);
      assert.equal(result.items.length, 3);
      assert.equal(result.items[0].id, ID.CA);
      assert.deepEqual([...result.items[0].matched].sort(), ['bm25', 'semantic']);
      assert.match(result.items[0].snippet, /heliostat/);
      for (const item of result.items.slice(1)) {
        assert.deepEqual(item.matched, ['semantic']);
        assert.equal(typeof item.snippet, 'string');
        assert.ok(item.snippet.length <= 246);
      }
      const semantic = await callJson(client, 'search', { query: 'agenda', mode: 'semantic', limit: 1 });
      assert.equal(semantic.mode, 'semantic');
      assert.equal(semantic.items[0].id, ID.TM);
      assert.deepEqual(semantic.items[0].matched, ['semantic']);
      assert.equal(semantic.items[0].heading, 'Meeting Template');
      assert.ok(semantic.items[0].snippet.includes('Meeting Template'));
    } finally {
      await client.close();
    }
  });
});

describe('hybridSearch: unreachable backend', () => {
  /** @type {any} */
  let ctx;
  /** @type {import('@modelcontextprotocol/sdk/client/index.js').Client} */
  let client;
  before(async () => {
    ctx = await openContext(FIXTURE_VAULT, { embeddings: { url: `http://127.0.0.1:${await deadPort()}` } });
    client = await connectClient(ctx);
  });
  after(async () => {
    await client.close();
    await closeCtx(ctx);
  });

  it('falls back to keyword results in auto mode', async () => {
    const started = Date.now();
    const result = await hybridSearch(ctx, { query: 'heliostat' });
    assert.ok(Date.now() - started < 6000);
    assert.equal(result.mode, 'bm25');
    assert.equal(result.semantic.status, 'unavailable');
    assert.equal(typeof result.semantic.reason, 'string');
    assert.deepEqual(result.hits, [{ id: ID.CA, score: 1, matched: ['bm25'], chunk: null }]);
  });

  it('fails in semantic mode', async () => {
    await expectCode(hybridSearch(ctx, { query: 'heliostat', mode: 'semantic' }), 'EMBEDDINGS_UNAVAILABLE');
  });

  it('adds a notice to the search tool result', async () => {
    const result = await callJson(client, 'search', { query: 'calibration' });
    assert.equal(result.mode, 'bm25');
    assert.equal(result.semantic.status, 'unavailable');
    assert.equal(typeof result.notice, 'string');
    assert.ok(result.notice.startsWith('Semantic search is unavailable ('), result.notice);
    assert.ok(result.notice.endsWith('Results are keyword-only.'), result.notice);
    assert.ok(result.notice.includes(result.semantic.reason));
    assert.equal(result.items[0].id, ID.CA);
    assert.deepEqual(result.items[0].matched, ['bm25']);
  });

  it('adds no notice when the caller asked for bm25', async () => {
    const result = await callJson(client, 'search', { query: 'calibration', mode: 'bm25' });
    assert.equal(result.mode, 'bm25');
    assert.ok(!('notice' in result));
    assert.equal(result.items[0].id, ID.CA);
  });

  it('returns EMBEDDINGS_UNAVAILABLE from the search tool in semantic mode', async () => {
    const error = await callError(client, 'search', { query: 'calibration', mode: 'semantic' });
    assert.equal(error.code, 'EMBEDDINGS_UNAVAILABLE');
    assert.equal(typeof error.message, 'string');
  });

  it('still answers related with the graph method and a notice-free status', async () => {
    const result = await callJson(client, 'related', { note: 'Calibration' });
    assert.equal(result.method, 'graph');
    assert.equal(result.semantic.status, 'unavailable');
    assert.deepEqual(result.items.slice(0, 2).map((/** @type {any} */ item) => item.id).sort(byCodePoint), [ID.SN, ID.SA].sort(byCodePoint));
  });
});

describe('search tool: folder and tag filters', () => {
  /** @type {any} */
  let ctx;
  /** @type {import('@modelcontextprotocol/sdk/client/index.js').Client} */
  let client;
  before(async () => {
    ctx = await openContext(FIXTURE_VAULT);
    client = await connectClient(ctx);
  });
  after(async () => {
    await client.close();
    await closeCtx(ctx);
  });
  /** @param {Record<string, unknown>} args */
  const ids = async (args) => (await callJson(client, 'search', args)).items.map((/** @type {any} */ item) => item.id).sort(byCodePoint);

  it('limits results to a folder and its subfolders', async () => {
    assert.deepEqual(await ids({ query: 'calibration' }), [ID.CA, ID.SA, ID.AS, ID.TC, ID.GL].sort(byCodePoint));
    assert.deepEqual(await ids({ query: 'calibration', folder: 'Projects' }), [ID.AS, ID.TC].sort(byCodePoint));
    assert.deepEqual(await ids({ query: 'calibration', folder: 'projects/' }), [ID.AS, ID.TC].sort(byCodePoint), 'folder keys ignore case');
    assert.deepEqual(await ids({ query: 'tide clock', folder: 'Projects/Archive' }), [ID.TCA]);
    assert.ok((await ids({ query: 'tide clock', folder: 'Projects' })).includes(ID.TCA), 'subfolders are included');
    assert.deepEqual(await ids({ query: 'calibration', folder: 'Proj' }), [], 'a folder is not a name prefix');
    assert.deepEqual(await ids({ query: 'calibration', folder: 'No Such Folder' }), []);
  });

  it('requires every listed tag, where a tag also matches its nested tags', async () => {
    assert.deepEqual(await ids({ query: 'calibration', tags: ['concept'] }), [ID.CA, ID.SA].sort(byCodePoint));
    assert.deepEqual(await ids({ query: 'calibration', tags: ['concept', 'astronomy'] }), [ID.SA]);
    assert.deepEqual(await ids({ query: 'calibration', tags: ['#Concept'] }), [ID.CA, ID.SA].sort(byCodePoint), 'tags are normalised');
    assert.deepEqual(await ids({ query: 'aurora', tags: ['project'] }), [ID.D1, ID.AS].sort(byCodePoint), 'project also matches project/aurora');
    assert.deepEqual(await ids({ query: 'aurora', tags: ['project/aurora'] }), [ID.D1, ID.AS].sort(byCodePoint));
    assert.deepEqual(await ids({ query: 'aurora', tags: ['project', 'log'] }), [ID.D1]);
    assert.deepEqual(await ids({ query: 'aurora', tags: ['nosuchtag'] }), []);
  });

  it('combines folder, tags and phrases', async () => {
    assert.deepEqual(await ids({ query: '"signal noise"', folder: 'Concepts', tags: ['astronomy'] }), [ID.SA]);
    assert.deepEqual(await ids({ query: '"signal noise"', folder: 'Reference' }), [ID.GL]);
  });
});

describe('relatedNotes', () => {
  const direct = (/** @type {string} */ id) => referenceAdjacency().both.get(id);

  it('ranks by graph score alone when there are no vectors', async () => {
    const ctx = await openContext(FIXTURE_VAULT);
    try {
      const result = await relatedNotes(ctx, ID.CA);
      assert.equal(result.method, 'graph');
      assert.deepEqual(result.semantic, { status: 'disabled' });
      assert.deepEqual(result.hits.slice(0, 2).map((h) => h.id).sort(byCodePoint), [ID.SN, ID.SA].sort(byCodePoint));

      const reference = referenceAdamicAdar(ID.CA);
      const expectedOrder = [...reference].sort((a, b) => b[1].score - a[1].score || byCodePoint(a[0], b[0])).map(([id]) => id);
      assert.deepEqual(result.hits.map((h) => h.id), expectedOrder);
      assert.equal(result.hits[0].score, 1);
      for (const hit of result.hits) {
        const want = reference.get(hit.id);
        assert.ok(Math.abs(/** @type {number} */ (hit.adamic_adar) - want.aa) < 0.001, `${hit.id}: ${hit.adamic_adar} vs ${want.aa}`);
        assert.equal(hit.cosine, undefined);
        assert.equal(hit.linked ?? null, want.linked);
        assert.ok(hit.shared.length <= 5);
        for (const shared of hit.shared) assert.ok(want.shared.includes(shared));
        assert.equal(hit.shared.length, Math.min(5, want.shared.length));
        assert.ok(hit.score > 0 && hit.score <= 1);
        assert.notEqual(hit.id, ID.CA);
      }
    } finally {
      await closeCtx(ctx);
    }
  });

  it('drops directly linked notes with excludeLinked', async () => {
    const ctx = await openContext(FIXTURE_VAULT);
    try {
      const result = await relatedNotes(ctx, ID.CA, { excludeLinked: true });
      assert.ok(result.hits.length > 0);
      for (const hit of result.hits) {
        assert.ok(!direct(ID.CA).has(hit.id), `${hit.id} is linked to Calibration`);
        assert.equal(hit.linked ?? null, null);
      }
      const all = await relatedNotes(ctx, ID.CA);
      assert.deepEqual(
        result.hits.map((h) => h.id),
        all.hits.map((h) => h.id).filter((id) => !direct(ID.CA).has(id)),
      );
    } finally {
      await closeCtx(ctx);
    }
  });

  it('applies the filter and returns nothing for an isolated note', async () => {
    const ctx = await openContext(FIXTURE_VAULT);
    try {
      const people = await relatedNotes(ctx, ID.AS, { filter: (/** @type {string} */ id) => id.startsWith('People/') });
      assert.deepEqual(people.hits.map((h) => h.id).sort(byCodePoint), [ID.JW, ID.MO].sort(byCodePoint));
      assert.equal(people.hits[0].id, ID.MO, 'Mira is linked both ways');
      assert.equal(people.hits[0].linked, 'both');
      assert.deepEqual((await relatedNotes(ctx, ID.OR)).hits, []);
      assert.deepEqual((await relatedNotes(ctx, ID.IA)).hits.map((h) => h.id), [ID.IB]);
    } finally {
      await closeCtx(ctx);
    }
  });

  it('filters before the top 50 cut, so a note with many direct links still gets unlinked candidates', async () => {
    /** @type {Record<string, string>} */
    const files = {};
    const spokes = Array.from({ length: 60 }, (_, i) => `Spoke ${String(i + 1).padStart(2, '0')}`);
    files['Hub.md'] = `# Hub\n\n${spokes.map((name) => `- [[${name}]]`).join('\n')}\n`;
    for (const name of spokes) files[`Spokes/${name}.md`] = `# ${name}\n\nA spoke of the wheel.\n`;
    files['Spokes/Spoke 01.md'] = '# Spoke 01\n\nSee [[Rim A]], [[Rim B]] and [[Rim C]].\n';
    for (const name of ['Rim A', 'Rim B', 'Rim C']) files[`Rims/${name}.md`] = `# ${name}\n\nPart of the rim.\n`;
    const vault = await makeVault(files);
    const ctx = await openContext(vault.root);
    const client = await connectClient(ctx);
    try {
      const rims = ['Rims/Rim A.md', 'Rims/Rim B.md', 'Rims/Rim C.md'];
      const all = await relatedNotes(ctx, 'Hub.md');
      assert.equal(all.hits.length, 50, 'the list is still cut to 50');
      for (const hit of all.hits) assert.equal(hit.linked, 'out', 'the 60 linked spokes outrank the rim notes');

      const unlinked = await relatedNotes(ctx, 'Hub.md', { excludeLinked: true });
      assert.deepEqual(unlinked.hits.map((h) => h.id), rims);
      assert.equal(unlinked.hits[0].score, 1, 'ranks count only the notes that passed the filter');
      for (const hit of unlinked.hits) {
        assert.equal(hit.linked, null);
        assert.deepEqual(hit.shared, ['Spokes/Spoke 01.md']);
        assert.ok(/** @type {number} */ (hit.adamic_adar) > 0);
      }

      const inFolder = await relatedNotes(ctx, 'Hub.md', { filter: (/** @type {string} */ id) => id.startsWith('Rims/') });
      assert.deepEqual(inFolder.hits.map((h) => h.id), rims);

      const tool = await callJson(client, 'related', { note: 'Hub', exclude_linked: true, limit: 50 });
      assert.deepEqual(tool.items.map((/** @type {any} */ i) => i.id), rims);
      const toolFolder = await callJson(client, 'related', { note: 'Hub', folder: 'Rims' });
      assert.deepEqual(toolFolder.items.map((/** @type {any} */ i) => i.id), rims);
    } finally {
      await client.close();
      await closeCtx(ctx);
      await vault.cleanup();
    }
  });

  it('fuses graph and vectors when embeddings are usable', async () => {
    const ollama = await startFakeOllama({ embed: keywordEmbed, dim: 16 });
    const ctx = await openContext(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
    try {
      const result = await relatedNotes(ctx, ID.SN);
      assert.equal(result.method, 'graph+semantic');
      assert.equal(result.semantic.status, 'ready');
      const ids = result.hits.map((h) => h.id);
      assert.equal(new Set(ids).size, ids.length);
      assert.ok(!ids.includes(ID.SN));
      assert.ok(ids.includes(ID.OR), 'a note without any link can still be related by meaning');
      const graphOnly = referenceAdamicAdar(ID.SN);
      for (const hit of result.hits) {
        assert.equal(typeof hit.cosine, 'number');
        assert.ok(hit.cosine <= 1.001 && hit.cosine >= -1.001);
        if (graphOnly.has(hit.id)) assert.ok(Math.abs(/** @type {number} */ (hit.adamic_adar) - graphOnly.get(hit.id).aa) < 0.001);
        else assert.equal(hit.adamic_adar, undefined);
      }
      for (let i = 1; i < result.hits.length; i++) assert.ok(result.hits[i].score <= result.hits[i - 1].score);
      assert.ok([ID.CA, ID.SA, ID.GL, ID.TC].includes(result.hits[0].id), `top hit ${result.hits[0].id} is linked and shares the word`);
      const before = ollama.requests.length;
      await relatedNotes(ctx, ID.CA);
      assert.equal(ollama.requests.length, before, 'related needs no embedding request');
    } finally {
      await closeCtx(ctx);
      await ollama.close();
    }
  });

  it('filters the vector list as well, and uses the graph alone when no candidate has a vector', async () => {
    const ollama = await startFakeOllama({ embed: keywordEmbed, dim: 16 });
    const ctx = await openContext(FIXTURE_VAULT, { embeddings: { url: ollama.url } });
    try {
      const unlinked = await relatedNotes(ctx, ID.SN, { excludeLinked: true });
      assert.equal(unlinked.method, 'graph+semantic');
      assert.equal(unlinked.notice, undefined);
      assert.ok(unlinked.hits.length > 0);
      assert.ok(unlinked.hits.some((h) => typeof h.cosine === 'number'), 'vector hits are still used');
      for (const hit of unlinked.hits) {
        assert.ok(!direct(ID.SN).has(hit.id), `${hit.id} is linked to the start note`);
        assert.equal(hit.linked, null);
      }
      const all = await relatedNotes(ctx, ID.SN);
      assert.deepEqual(
        unlinked.hits.map((h) => h.id).sort(byCodePoint),
        all.hits.map((h) => h.id).filter((id) => !direct(ID.SN).has(id)).sort(byCodePoint),
        'with fewer than 50 candidates the same notes are returned as before',
      );

      const people = await relatedNotes(ctx, ID.AS, { filter: (/** @type {string} */ id) => id.startsWith('People/') });
      assert.equal(people.method, 'graph+semantic');
      assert.deepEqual(people.hits.map((h) => h.id).sort(byCodePoint), [ID.JW, ID.MO].sort(byCodePoint));

      const none = await relatedNotes(ctx, ID.SN, { filter: () => false });
      assert.equal(none.method, 'graph');
      assert.deepEqual(none.hits, []);
      assert.equal(none.notice, undefined, 'an empty filter result is not an embedding problem');
      assert.equal(none.semantic.status, 'ready');
    } finally {
      await closeCtx(ctx);
      await ollama.close();
    }
  });

  it('is exposed by the related tool with folder and exclude_linked', async () => {
    const ctx = await openContext(FIXTURE_VAULT);
    const client = await connectClient(ctx);
    try {
      const result = await callJson(client, 'related', { note: 'Calibration' });
      assert.deepEqual(result.note, { id: ID.CA });
      assert.equal(result.method, 'graph');
      assert.deepEqual(result.semantic, { status: 'disabled' });
      assert.deepEqual(result.items.slice(0, 2).map((/** @type {any} */ i) => i.id).sort(byCodePoint), [ID.SN, ID.SA].sort(byCodePoint));
      assert.ok(result.items.length <= 10);
      for (const item of result.items) {
        assert.equal(typeof item.score, 'number');
        assert.equal(item.cosine, undefined);
        assert.equal(typeof item.adamic_adar, 'number');
        assert.equal(item.adamic_adar, Math.round(item.adamic_adar * 1000) / 1000, '3 decimals');
        if ('linked' in item) assert.ok(['in', 'out', 'both'].includes(item.linked));
        if ('shared' in item) assert.ok(item.shared.length >= 1 && item.shared.length <= 5);
      }
      const sn = result.items.find((/** @type {any} */ i) => i.id === ID.SN);
      assert.equal(sn.linked, 'out');
      const sa = result.items.find((/** @type {any} */ i) => i.id === ID.SA);
      assert.equal(sa.linked, 'in');
      assert.deepEqual(sa.shared, [ID.SN, ID.AS, ID.GL].sort(byCodePoint));

      const limited = await callJson(client, 'related', { note: ID.CA, limit: 2 });
      assert.equal(limited.items.length, 2);
      const concepts = await callJson(client, 'related', { note: ID.CA, folder: 'Concepts' });
      assert.deepEqual(concepts.items.map((/** @type {any} */ i) => i.id).sort(byCodePoint), [ID.SN, ID.SA].sort(byCodePoint));
      const unlinked = await callJson(client, 'related', { note: ID.CA, exclude_linked: true, limit: 50 });
      assert.ok(unlinked.items.length > 0);
      for (const item of unlinked.items) {
        assert.ok(!direct(ID.CA).has(item.id));
        assert.equal(item.linked, undefined);
      }
      const orphan = await callJson(client, 'related', { note: 'Orphan Note' });
      assert.deepEqual(orphan.items, []);
      assert.equal((await callError(client, 'related', { note: 'No Such Note' })).code, 'NOTE_NOT_FOUND');
      assert.equal(ALL_IDS.length, 17);
    } finally {
      await client.close();
      await closeCtx(ctx);
    }
  });
});

describe('phrases and snippets fold accents like the keyword search', () => {
  it('finds an accented phrase with an unaccented query and the other way round', async () => {
    const vault = await makeVault({ 'Menu.md': 'The café menu changes every week.\n', 'Plain.md': 'A cafe menu on the wall.\n', 'Other.md': 'menu of the cafe\n' });
    const ctx = await openContext(vault.root);
    const client = await connectClient(ctx);
    try {
      const ids = async (/** @type {string} */ query) => (await callJson(client, 'search', { query })).items.map((/** @type {any} */ i) => i.id).sort(byCodePoint);
      assert.deepEqual(await ids('"cafe menu"'), ['Menu.md', 'Plain.md']);
      assert.deepEqual(await ids('"café menu"'), ['Menu.md', 'Plain.md']);
      assert.deepEqual(await ids('cafe menu'), ['Menu.md', 'Other.md', 'Plain.md']);
    } finally {
      await client.close();
      await closeCtx(ctx);
      await vault.cleanup();
    }
  });

  it('keeps an accented match in view in a long line', () => {
    const line = `${'filler word '.repeat(60)}and at last the résumé appears here`;
    const snippet = makeSnippet(line, ['resume'], { max: 120 });
    assert.ok(snippet.text.includes('résumé'), snippet.text);
  });
});
