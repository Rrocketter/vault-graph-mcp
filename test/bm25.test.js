// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import { TOKENIZER_VERSION, tokenize } from '../src/search/tokenize.js';
import { FIELD_WEIGHTS, buildDoc, Bm25Index } from '../src/search/bm25.js';
import { parseNote } from '../src/vault/parser.js';
import { COMPANY_VAULT, FIXTURE_VAULT, listFiles } from './helpers.js';
import { ID } from './fixture-facts.js';

/** @param {Partial<{ name: string, headings: string, tags: string, body: string }>} fields */
const doc = (fields) => buildDoc({ name: '', headings: '', tags: '', body: '', ...fields });

describe('tokenize', () => {
  it('has version 2', () => {
    assert.equal(TOKENIZER_VERSION, 2);
  });

  it('lower-cases and splits on anything that is not a letter or a digit', () => {
    assert.deepEqual(tokenize('Hello, World! Tide-Clock v2'), ['hello', 'world', 'tide', 'clock', 'v2']);
    assert.deepEqual(tokenize('snake_case path/to/file.md key=value'), ['snake', 'case', 'path', 'to', 'file', 'md', 'key', 'value']);
    assert.deepEqual(tokenize('[[Aurora Survey|the survey]] #project/aurora'), ['aurora', 'survey', 'the', 'survey', 'project', 'aurora']);
    assert.deepEqual(tokenize(''), []);
    assert.deepEqual(tokenize('  \n\t ... --- !!! '), []);
  });

  it('removes diacritics through NFKD', () => {
    assert.deepEqual(tokenize('Café Ångström naïve Zoë'), ['cafe', 'angstrom', 'naive', 'zoe']);
    assert.deepEqual(tokenize('Café'), ['cafe']);
    assert.deepEqual(tokenize('ﬁne'), ['fine'], 'compatibility ligature');
    assert.deepEqual(tokenize('Ｈｅｌｌｏ'), ['hello'], 'full-width letters');
  });

  it('keeps the marks of scripts where they are part of the word', () => {
    // Devanagari vowel signs: two different words stay different, short words survive.
    assert.deepEqual(tokenize('किताब कतब की के नमस्ते'), ['किताब', 'कतब', 'की', 'के', 'नमस्ते']);
    // Japanese voiced kana stay voiced, also from the half-width form.
    assert.deepEqual(tokenize('ガ か が ｶﾞ'), ['ガ', 'か', 'が', 'ガ']);
    // Accents of Greek and Cyrillic letters are still folded.
    assert.deepEqual(tokenize('Ελληνικά ёлка'), ['ελληνικα', 'елка']);
  });

  it('keeps digits and drops other one-character tokens', () => {
    assert.deepEqual(tokenize('a b 7 xy I 0 é z9'), ['7', 'xy', '0', 'z9']);
    assert.deepEqual(tokenize('2031-03-01'), ['2031', '03', '01']);
    assert.deepEqual(tokenize('node.js v20'), ['node', 'js', 'v20']);
  });

  it('drops tokens longer than 40 characters', () => {
    const forty = 'a'.repeat(40);
    const fortyOne = 'b'.repeat(41);
    assert.deepEqual(tokenize(`${forty} ${fortyOne} ok`), [forty, 'ok']);
  });

  it('emits CJK runs as overlapping bigrams', () => {
    assert.deepEqual(tokenize('東京都'), ['東京', '京都']);
    assert.deepEqual(tokenize('潮汐模型'), ['潮汐', '汐模', '模型']);
    assert.deepEqual(tokenize('猫'), ['猫'], 'a single character run is one token');
    assert.deepEqual(tokenize('さくら'), ['さく', 'くら'], 'hiragana');
    assert.deepEqual(tokenize('カタカナ'), ['カタ', 'タカ', 'カナ'], 'katakana');
    assert.deepEqual(tokenize('ｶﾀｶﾅ'), ['カタ', 'タカ', 'カナ'], 'half-width katakana');
  });

  it('handles CJK and other scripts side by side', () => {
    assert.deepEqual(tokenize('office 東京 2031'), ['office', '東京', '2031']);
    assert.deepEqual(tokenize('東京, 大阪'), ['東京', '大阪']);
    assert.ok(tokenize('한국어 문서').length > 0, 'hangul produces tokens');
    assert.deepEqual(tokenize('привет Καλημέρα'), ['привет', 'καλημερα']);
  });

  it('is deterministic and linear', () => {
    const text = 'harbour ledger compass '.repeat(50000);
    const started = Date.now();
    const tokens = tokenize(text);
    assert.equal(tokens.length, 150000);
    assert.ok(Date.now() - started < 3000);
    assert.deepEqual(tokenize('Same Input'), tokenize('Same Input'));
  });
});

describe('buildDoc', () => {
  it('exposes the field weights', () => {
    assert.deepEqual(FIELD_WEIGHTS, { name: 3, headings: 2, tags: 2, body: 1 });
  });

  it('sums weight times count over the fields', () => {
    const built = buildDoc({ name: 'alpha', headings: 'alpha beta', tags: 'delta', body: 'alpha gamma gamma' });
    assert.deepEqual(built.tf, { alpha: 6, beta: 2, delta: 2, gamma: 2 });
    assert.equal(built.len, 12);
  });

  it('tokenizes with the shared tokenizer', () => {
    const built = buildDoc({ name: 'Café Menu', headings: '', tags: '', body: 'The CAFÉ opens at 7' });
    assert.deepEqual(built.tf, { cafe: 4, menu: 3, the: 1, opens: 1, at: 1, 7: 1 });
    assert.equal(built.len, 11);
  });

  it('returns an empty document for empty fields', () => {
    assert.deepEqual(buildDoc({ name: '', headings: '', tags: '', body: '' }), { tf: {}, len: 0 });
  });
});

describe('Bm25Index', () => {
  it('ranks a title hit above a body hit', () => {
    const index = new Bm25Index();
    const filler = 'lorem ipsum dolor sit amet consectetur';
    index.add('body-hit.md', doc({ name: 'Other Things', body: `quasar ${filler}` }));
    index.add('title-hit.md', doc({ name: 'Quasar', body: `nothing here ${filler}` }));
    index.add('unrelated.md', doc({ name: 'Unrelated', body: filler }));
    const hits = index.search(['quasar']);
    assert.deepEqual(hits.map((h) => h.id), ['title-hit.md', 'body-hit.md']);
    assert.ok(hits[0].score > hits[1].score);
    assert.ok(hits[1].score > 0);
  });

  it('ranks heading and tag hits above body hits', () => {
    const index = new Bm25Index();
    const filler = 'lorem ipsum dolor sit amet';
    index.add('body.md', doc({ name: 'One', body: `nebula ${filler}` }));
    index.add('heading.md', doc({ name: 'Two', headings: 'nebula', body: `plain ${filler}` }));
    index.add('tag.md', doc({ name: 'Six', tags: 'nebula', body: `plain ${filler}` }));
    const ids = index.search(['nebula']).map((h) => h.id);
    assert.equal(ids[2], 'body.md');
    assert.deepEqual(ids.slice(0, 2), ['heading.md', 'tag.md']);
  });

  it('computes the score with the documented formula', () => {
    const docs = {
      'a.md': doc({ name: 'tide clock', body: 'the tide comes in and the tide goes out' }),
      'b.md': doc({ name: 'harbour', body: 'a clock on the harbour wall shows the tide' }),
      'c.md': doc({ name: 'ledger', body: 'numbers and more numbers in a long ledger of numbers' }),
      'd.md': doc({ name: 'empty note' }),
    };
    const index = new Bm25Index();
    for (const [id, d] of Object.entries(docs)) index.add(id, d);
    const query = ['tide', 'clock', 'absentterm'];
    const N = 4;
    const avgLen = Object.values(docs).reduce((sum, d) => sum + d.len, 0) / N;
    const k1 = 1.2;
    const b = 0.75;
    const expected = [];
    for (const [id, d] of Object.entries(docs)) {
      let score = 0;
      for (const term of query) {
        const tf = d.tf[term] ?? 0;
        if (tf === 0) continue;
        const df = Object.values(docs).filter((x) => (x.tf[term] ?? 0) > 0).length;
        const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
        score += (idf * tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * d.len) / avgLen));
      }
      if (score > 0) expected.push({ id, score });
    }
    expected.sort((x, y) => y.score - x.score || (x.id < y.id ? -1 : 1));
    const actual = index.search(query);
    assert.deepEqual(actual.map((h) => h.id), expected.map((h) => h.id));
    for (let i = 0; i < expected.length; i++) {
      assert.ok(Math.abs(actual[i].score - expected[i].score) < 1e-9, `${actual[i].id}: ${actual[i].score} vs ${expected[i].score}`);
    }
    assert.equal(index.df('tide'), 2);
    assert.equal(index.df('clock'), 2);
    assert.equal(index.df('absentterm'), 0);
  });

  it('honours custom k1 and b', () => {
    const plain = new Bm25Index();
    const noLength = new Bm25Index({ k1: 1.2, b: 0 });
    for (const index of [plain, noLength]) {
      index.add('short.md', doc({ body: 'comet' }));
      index.add('long.md', doc({ body: `comet ${'filler '.repeat(200)}` }));
    }
    const [first, second] = plain.search(['comet']);
    assert.equal(first.id, 'short.md');
    assert.ok(first.score > second.score, 'length normalisation favours the short document');
    const flat = noLength.search(['comet']);
    assert.ok(Math.abs(flat[0].score - flat[1].score) < 1e-9, 'b = 0 switches length normalisation off');
    assert.deepEqual(flat.map((h) => h.id), ['long.md', 'short.md'], 'equal scores fall back to id order');
  });

  it('uses OR semantics and removes duplicate query terms', () => {
    const index = new Bm25Index();
    index.add('one.md', doc({ body: 'alpha beta' }));
    index.add('two.md', doc({ body: 'beta gamma' }));
    index.add('three.md', doc({ body: 'delta' }));
    assert.deepEqual(index.search(['alpha', 'gamma']).map((h) => h.id).sort(), ['one.md', 'two.md']);
    assert.deepEqual(index.search(['alpha', 'zzz']).map((h) => h.id), ['one.md']);
    assert.deepEqual(index.search(['zzz']), []);
    assert.deepEqual(index.search([]), []);
    assert.deepEqual(index.search(['beta', 'beta', 'beta']), index.search(['beta']));
  });

  it('breaks score ties by id in code point order', () => {
    const index = new Bm25Index();
    for (const id of ['b.md', 'a.md', 'C.md', 'é.md', 'B.md']) index.add(id, doc({ body: 'same words here' }));
    assert.deepEqual(index.search(['words']).map((h) => h.id), ['B.md', 'C.md', 'a.md', 'b.md', 'é.md']);
  });

  it('tracks size, replaces a document with the same id and removes documents', () => {
    const index = new Bm25Index();
    assert.equal(index.size, 0);
    index.add('n.md', doc({ body: 'original pelican' }));
    index.add('m.md', doc({ body: 'another pelican' }));
    assert.equal(index.size, 2);
    assert.equal(index.df('pelican'), 2);

    index.add('n.md', doc({ body: 'replaced heron' }));
    assert.equal(index.size, 2);
    assert.deepEqual(index.search(['original']), []);
    assert.deepEqual(index.search(['heron']).map((h) => h.id), ['n.md']);
    assert.deepEqual(index.search(['pelican']).map((h) => h.id), ['m.md']);
    assert.equal(index.df('pelican'), 1);

    assert.equal(index.remove('n.md'), true);
    assert.equal(index.remove('n.md'), false);
    assert.equal(index.remove('never-there.md'), false);
    assert.equal(index.size, 1);
    assert.deepEqual(index.search(['heron']), []);
    assert.equal(index.df('heron'), 0);

    index.add('n.md', doc({ body: 'heron again' }));
    assert.deepEqual(index.search(['heron']).map((h) => h.id), ['n.md']);
    assert.equal(index.size, 2);
  });

  it('applies limit, filter and requireAll', () => {
    const index = new Bm25Index();
    for (let i = 0; i < 30; i++) {
      index.add(`Notes/n${String(i).padStart(2, '0')}.md`, doc({ body: `shared ${i % 2 === 0 ? 'even' : 'odd'} ${i % 3 === 0 ? 'third' : ''}` }));
    }
    assert.equal(index.search(['shared']).length, 30);
    assert.equal(index.search(['shared'], { limit: 7 }).length, 7);
    assert.equal(index.search(['shared'], { limit: 1000 }).length, 30);

    const filtered = index.search(['shared'], { filter: (/** @type {string} */ id) => id.endsWith('0.md') });
    assert.deepEqual(filtered.map((h) => h.id).sort(), ['Notes/n00.md', 'Notes/n10.md', 'Notes/n20.md']);

    const required = index.search(['shared', 'third'], { requireAll: ['even', 'third'] });
    assert.deepEqual(required.map((h) => h.id).sort(), ['Notes/n00.md', 'Notes/n06.md', 'Notes/n12.md', 'Notes/n18.md', 'Notes/n24.md']);

    assert.deepEqual(index.search(['shared'], { requireAll: ['even', 'odd'] }), []);
    assert.deepEqual(index.search(['shared'], { requireAll: ['nosuchterm'] }), []);

    const limitedAfterFilter = index.search(['shared'], { limit: 2, filter: (/** @type {string} */ id) => id >= 'Notes/n28.md' });
    assert.equal(limitedAfterFilter.length, 2, 'the filter is applied before the limit');
  });

  it('defaults to a limit of 100', () => {
    const index = new Bm25Index();
    for (let i = 0; i < 150; i++) index.add(`n${i}.md`, doc({ body: 'everywhere' }));
    assert.equal(index.search(['everywhere']).length, 100);
  });

  it('returns results sorted by score descending', () => {
    const index = new Bm25Index();
    for (let i = 1; i <= 12; i++) index.add(`n${i}.md`, doc({ body: `${'signal '.repeat(i)}${'pad '.repeat(40 - i)}` }));
    const hits = index.search(['signal']);
    assert.equal(hits.length, 12);
    for (let i = 1; i < hits.length; i++) assert.ok(hits[i - 1].score >= hits[i].score);
    assert.equal(hits[0].id, 'n12.md');
    assert.equal(hits[11].id, 'n1.md');
  });
});

describe('BM25 over the fixture vaults', () => {
  /** @param {string} root */
  async function indexVault(root) {
    const index = new Bm25Index();
    for (const rel of await listFiles(root)) {
      if (!rel.endsWith('.md') || rel.split('/').some((segment) => segment.startsWith('.'))) continue;
      const parsed = parseNote(await fs.readFile(path.join(root, rel), 'utf8'), rel);
      index.add(rel, buildDoc(parsed.fields));
    }
    return index;
  }

  it('returns Calibration first for "heliostat" and for "calibration"', async () => {
    const index = await indexVault(FIXTURE_VAULT);
    assert.equal(index.size, 17);
    const heliostat = index.search(tokenize('heliostat'));
    assert.deepEqual(heliostat.map((h) => h.id), [ID.CA]);
    const calibration = index.search(tokenize('Calibration'));
    assert.equal(calibration[0].id, ID.CA);
    assert.deepEqual(calibration.map((h) => h.id).sort(), [ID.CA, ID.SA, ID.AS, ID.TC, ID.GL].sort());
    assert.ok(calibration[0].score > calibration[1].score);
  });

  it('finds text inside code fences, tags and file names', async () => {
    const index = await indexVault(FIXTURE_VAULT);
    assert.deepEqual(index.search(tokenize('notatag')).map((h) => h.id), [ID.AS]);
    assert.deepEqual(index.search(tokenize('hardware')).map((h) => h.id), [ID.TC]);
    assert.equal(index.search(tokenize('node.js notes'))[0].id, ID.NJ);
    assert.equal(index.search(tokenize('tide clock'))[0].id.endsWith('Tide Clock.md'), true);
  });

  it('matches accented and CJK text in the company vault', async () => {
    const index = await indexVault(COMPANY_VAULT);
    assert.equal(index.size, 23);
    assert.deepEqual(index.search(tokenize('angstrom')).map((h) => h.id), ['Inbox/Loose Thought.md']);
    assert.deepEqual(index.search(tokenize('RESUME')).map((h) => h.id), ['Inbox/Loose Thought.md']);
    assert.deepEqual(index.search(tokenize('潮汐')).map((h) => h.id), ['People/Wen Li.md']);
    assert.equal(index.search(tokenize('李雯'))[0].id, 'People/Wen Li.md');
    assert.equal(index.search(tokenize('budget 2032'))[0].id, 'Areas/Finance/Budget 2032.md');
    assert.equal(index.search(tokenize('runbook'))[0].id, 'Areas/Ops/Runbook.md');
  });
});
