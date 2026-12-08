// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import { parseFrontmatter, editFrontmatter } from '../src/vault/frontmatter.js';
import { COMPANY_VAULT, expectCode, seededRandom } from './helpers.js';

/** @param {string[]} lines */
const fm = (...lines) => `---\n${lines.join('\n')}\n---\nBody text.\n`;
/** @param {string[]} lines */
const data = (...lines) => parseFrontmatter(fm(...lines)).data;

describe('parseFrontmatter: block detection', () => {
  it('returns an empty result for a file without frontmatter', () => {
    const text = '# Title\n\nJust a body.\n';
    const result = parseFrontmatter(text);
    assert.equal(result.present, false);
    assert.deepEqual(result.data, {});
    assert.equal(result.bodyOffset, 0);
    assert.equal(result.bodyLine, 1);
    assert.deepEqual(result.warnings, []);
  });

  it('reports where the body starts', () => {
    const text = '---\ntitle: Plan\ncount: 2\n---\nFirst body line\nSecond\n';
    const result = parseFrontmatter(text);
    assert.equal(result.present, true);
    assert.equal(text.slice(result.bodyOffset), 'First body line\nSecond\n');
    assert.equal(result.bodyLine, 5);
    assert.equal(result.editable, true);
    assert.deepEqual(result.warnings, []);
  });

  it('accepts trailing spaces on the delimiter lines and a "..." closing line', () => {
    const spaced = parseFrontmatter('---  \na: 1\n---   \nbody\n');
    assert.equal(spaced.present, true);
    assert.deepEqual(spaced.data, { a: 1 });
    const dots = '---\na: 1\n...\nbody\n';
    const dotted = parseFrontmatter(dots);
    assert.equal(dotted.present, true);
    assert.deepEqual(dotted.data, { a: 1 });
    assert.equal(dots.slice(dotted.bodyOffset), 'body\n');
  });

  it('treats a block without a closing line as body', () => {
    const text = '---\ntitle: Never closed\n\nSome text\n';
    const result = parseFrontmatter(text);
    assert.equal(result.present, false);
    assert.deepEqual(result.data, {});
    assert.equal(result.bodyOffset, 0);
  });

  it('only recognises a block that starts on line 1 with exactly ---', () => {
    for (const text of ['\n---\na: 1\n---\nbody\n', ' ---\na: 1\n---\nbody\n', '----\na: 1\n---\nbody\n', '--- x\na: 1\n---\nbody\n']) {
      const result = parseFrontmatter(text);
      assert.equal(result.present, false, JSON.stringify(text));
      assert.equal(result.bodyOffset, 0);
    }
  });

  it('handles CRLF line endings', () => {
    const text = '---\r\ntitle: Windows\r\ntags: [a, b]\r\ncount: 3\r\n---\r\nBody\r\n';
    const result = parseFrontmatter(text);
    assert.equal(result.present, true);
    assert.deepEqual(result.data, { title: 'Windows', tags: ['a', 'b'], count: 3 });
    assert.equal(text.slice(result.bodyOffset), 'Body\r\n');
    assert.equal(result.bodyLine, 6);
  });

  it('handles an empty block and a file that ends at the closing line', () => {
    const empty = parseFrontmatter('---\n---\nbody\n');
    assert.equal(empty.present, true);
    assert.deepEqual(empty.data, {});
    const text = '---\na: 1\n---';
    const atEnd = parseFrontmatter(text);
    assert.equal(atEnd.present, true);
    assert.deepEqual(atEnd.data, { a: 1 });
    assert.equal(text.slice(atEnd.bodyOffset), '');
  });
});

describe('parseFrontmatter: scalars', () => {
  it('types plain scalars', () => {
    assert.deepEqual(
      data(
        'int: 42',
        'zero: 0',
        'dec: 3.25',
        'yes1: true',
        'yes2: True',
        'yes3: TRUE',
        'no1: false',
        'no2: False',
        'no3: FALSE',
        'nil1: ~',
        'nil2: null',
        'nil3:',
        'text: hello world',
        'date: 2031-02-10',
        'mixed: tRuE',
        'version: 1.2.3',
        'time: 10:30',
      ),
      {
        int: 42,
        zero: 0,
        dec: 3.25,
        yes1: true,
        yes2: true,
        yes3: true,
        no1: false,
        no2: false,
        no3: false,
        nil1: null,
        nil2: null,
        nil3: null,
        text: 'hello world',
        date: '2031-02-10',
        mixed: 'tRuE',
        version: '1.2.3',
        time: '10:30',
      },
    );
  });

  it('keeps quoted scalars as strings and applies the escapes', () => {
    assert.deepEqual(
      data(
        "single: 'it''s here'",
        'double: "say \\"hi\\" \\\\ done"',
        'escapes: "a\\nb\\tc\\rd\\/e"',
        'unicode: "caf\\u00e9"',
        'num: "42"',
        "bool: 'true'",
        'nil: "null"',
        'colon: "key: value"',
        "hash: 'a # b'",
        'empty: ""',
        "spaces: '  padded  '",
      ),
      {
        single: "it's here",
        double: 'say "hi" \\ done',
        escapes: 'a\nb\tc\rd/e',
        unicode: 'café',
        num: '42',
        bool: 'true',
        nil: 'null',
        colon: 'key: value',
        hash: 'a # b',
        empty: '',
        spaces: '  padded  ',
      },
    );
  });

  it('strips comments outside quotes only', () => {
    assert.deepEqual(
      data(
        '# a full-line comment',
        'a: 1 # trailing comment',
        'b: text # trailing comment',
        'c: "quoted # kept"',
        "d: 'quoted # kept'",
        'e: no#comment',
        '  # an indented comment',
        'f: last',
      ),
      { a: 1, b: 'text', c: 'quoted # kept', d: 'quoted # kept', e: 'no#comment', f: 'last' },
    );
  });
});

describe('parseFrontmatter: collections', () => {
  it('parses flow sequences and flow mappings', () => {
    assert.deepEqual(
      data('seq: [a, "b, c", 3, true, \'d\']', 'empty: []', 'map: {a: 1, b: x, c: "y, z"}', 'none: {}'),
      { seq: ['a', 'b, c', 3, true, 'd'], empty: [], map: { a: 1, b: 'x', c: 'y, z' }, none: {} },
    );
  });

  it('parses block sequences, indented and at the same indent as the key', () => {
    assert.deepEqual(
      data('indented:', '  - one', '  - two', 'flush:', '- three', '- 4', '- "five: six"', 'after: done'),
      { indented: ['one', 'two'], flush: ['three', 4, 'five: six'], after: 'done' },
    );
  });

  it('parses nested mappings and sequences of mappings', () => {
    assert.deepEqual(
      data(
        'owner:',
        '  name: Ada Quill',
        '  contact:',
        '    city: Port Varn',
        '    floor: 3',
        'people:',
        '  - name: Bo Tarn',
        '    role: lead',
        '  - name: Cy Wren',
        '    role: dev',
        'matrix:',
        '  rows:',
        '    - a',
        '    - b',
        'last: true',
      ),
      {
        owner: { name: 'Ada Quill', contact: { city: 'Port Varn', floor: 3 } },
        people: [
          { name: 'Bo Tarn', role: 'lead' },
          { name: 'Cy Wren', role: 'dev' },
        ],
        matrix: { rows: ['a', 'b'] },
        last: true,
      },
    );
  });

  it('parses block scalars with chomping indicators', () => {
    const result = data(
      'literal: |',
      '  line one',
      '  line two',
      'strip: |-',
      '  line one',
      '  line two',
      'folded: >',
      '  folded one',
      '  folded two',
      'foldstrip: >-',
      '  folded one',
      '  folded two',
      'keep: |+',
      '  kept',
      'after: 1',
    );
    assert.equal(result.literal, 'line one\nline two\n');
    assert.equal(result.strip, 'line one\nline two');
    assert.equal(result.folded, 'folded one folded two\n');
    assert.equal(result.foldstrip, 'folded one folded two');
    assert.equal(typeof result.keep, 'string');
    assert.ok(/** @type {string} */ (result.keep).startsWith('kept\n'));
    assert.equal(result.after, 1);
  });

  it('parses the tricky but supported block of the company fixture', async () => {
    const text = await fs.readFile(path.join(COMPANY_VAULT, 'Areas/Finance/Budget 2032.md'), 'utf8');
    const result = parseFrontmatter(text);
    assert.equal(result.present, true);
    assert.equal(result.editable, true);
    assert.deepEqual(result.warnings, []);
    assert.deepEqual(result.data, {
      title: 'Budget 2032: plan & actuals',
      tags: ['finance', 'year/2032'],
      status: 'approved',
      fiscal: { year: 2032, currency: 'EUR', split: { routing: 0.6, portal: 0.25, ops: 0.15 } },
      approvers: [
        { name: 'Amara Nwosu', role: 'Operations' },
        { name: 'Ines Carvalho', role: 'Head of Routing' },
      ],
      summary: 'Hold portal spend until Q3.\nRouting keeps its two hires.\n',
      note: 'Folded text that should become one line.',
      quoted: 'It\'s "fine" # not a comment',
      empty: null,
      flag: false,
      ratio: 0.75,
    });
    assert.ok(text.slice(result.bodyOffset).startsWith('# Budget 2032'));
  });
});

describe('parseFrontmatter: unsupported input', () => {
  /** @type {Array<[string, string[]]>} */
  const unsupported = [
    ['an anchor', ['title: Kept', 'base: &defaults', '  retries: 3']],
    ['an alias', ['title: Kept', 'copy: *defaults']],
    ['a YAML tag', ['title: Kept', 'count: !!str 42']],
    ['a complex key', ['title: Kept', '? complex', ': value']],
    ['a multi-line flow sequence', ['title: Kept', 'list: [a,', '  b]']],
    ['a multi-line flow mapping', ['title: Kept', 'map: {a: 1,', '  b: 2}']],
    ['a multi-line plain scalar', ['title: Kept', 'text: first line', '  second line']],
    ['a multi-line quoted scalar', ['title: Kept', 'text: "first line', '  second line"']],
    ['tab indentation', ['title: Kept', 'owner:', '\tname: Ada']],
  ];
  for (const [label, lines] of unsupported) {
    it(`marks ${label} as not editable, with a warning, and keeps what it could parse`, () => {
      const result = parseFrontmatter(fm(...lines));
      assert.equal(result.present, true);
      assert.equal(result.editable, false);
      assert.ok(result.warnings.length >= 1);
      for (const warning of result.warnings) assert.equal(typeof warning, 'string');
      assert.equal(result.data.title, 'Kept');
    });
  }

  it('flags the anchor note of the company fixture', async () => {
    const text = await fs.readFile(path.join(COMPANY_VAULT, 'Reference/Tricky YAML.md'), 'utf8');
    const result = parseFrontmatter(text);
    assert.equal(result.editable, false);
    assert.ok(result.warnings.length >= 1);
    assert.equal(result.data.title, 'Tricky YAML');
    assert.ok(text.slice(result.bodyOffset).startsWith('# Tricky YAML'));
  });

  it('never throws, whatever the block contains', () => {
    const samples = [
      '---\n---',
      '---\n: no key\n---\n',
      '---\nkey: [unclosed\n---\n',
      '---\nkey: {unclosed\n---\n',
      '---\nkey: "unclosed\n---\n',
      "---\nkey: 'unclosed\n---\n",
      '---\n- top level sequence\n- second\n---\n',
      '---\njust a sentence without a colon\n---\n',
      '---\na:\n      b: 1\n  c: 2\n d: 3\n---\n',
      '---\nkey: |\n---\n',
      '---\nkey: >-\n\n\n---\n',
      '---\n\u0000\u0001\u0002: \uffff\n---\n',
      '---\na: 1\na: 2\n---\n',
      '---\n? \n: \n---\n',
      '---\n[a, b]: c\n---\n',
      '---\nkey: [[nested, flow], x]\n---\n',
      '---\nkey: "bad \\x escape \\u12"\n---\n',
      `---\nkey: ${'x'.repeat(100000)}\n---\n`,
      `---\n${'a:\n'.repeat(5000)}---\n`,
      `---\n${' '.repeat(50000)}k: v\n---\n`,
    ];
    const random = seededRandom(20310302);
    const alphabet = ['a', 'b', ':', ' ', '\n', '-', '#', '"', "'", '[', ']', '{', '}', ',', '|', '>', '&', '*', '!', '?', '\t', '\\', '~', '0', '.'];
    for (let i = 0; i < 400; i++) {
      let block = '';
      const length = 1 + Math.floor(random() * 60);
      for (let j = 0; j < length; j++) block += alphabet[Math.floor(random() * alphabet.length)];
      samples.push(`---\n${block}\n---\nbody\n`);
    }
    for (const sample of samples) {
      let result;
      assert.doesNotThrow(() => {
        result = parseFrontmatter(sample);
      }, JSON.stringify(sample.slice(0, 80)));
      const r = /** @type {any} */ (result);
      assert.equal(typeof r.present, 'boolean');
      assert.equal(typeof r.editable, 'boolean');
      assert.ok(r.data && typeof r.data === 'object' && !Array.isArray(r.data));
      assert.ok(Array.isArray(r.warnings));
      assert.ok(Number.isInteger(r.bodyOffset) && r.bodyOffset >= 0 && r.bodyOffset <= sample.length);
    }
  });

  it('stays fast on a pathological block', () => {
    const started = Date.now();
    parseFrontmatter(`---\nkey: ${'[ '.repeat(100000)}\nother: ${'"\\'.repeat(100000)}\n---\n`);
    parseFrontmatter(`---\n${'- '.repeat(200000)}\n---\n`);
    assert.ok(Date.now() - started < 3000, 'frontmatter parsing must be linear');
  });
});

describe('editFrontmatter', () => {
  const original = [
    '---',
    'title:   Spaced   Value',
    '# keep this comment',
    'tags:',
    '  - alpha',
    '  - beta',
    '',
    'status: draft',
    'count: 3',
    '---',
    '# Heading',
    '',
    'Body with --- dashes and key: value text.',
    '',
  ].join('\n');

  it('replaces the value of an existing key in place and leaves every other byte alone', () => {
    const edited = editFrontmatter(original, { set: { status: 'done' } });
    assert.equal(edited, original.replace('status: draft', 'status: done'));
  });

  it('appends a new key before the closing line', () => {
    const edited = editFrontmatter(original, { set: { reviewed: true } });
    assert.equal(edited, original.replace('count: 3\n---', 'count: 3\nreviewed: true\n---'));
  });

  it('removes a key together with its whole span', () => {
    const edited = editFrontmatter(original, { remove: ['tags'] });
    assert.equal(edited, original.replace('tags:\n  - alpha\n  - beta\n', ''));
    assert.deepEqual(parseFrontmatter(edited).data, { title: 'Spaced   Value', status: 'draft', count: 3 });
  });

  it('replaces a list span with a block sequence', () => {
    const edited = editFrontmatter(original, { set: { tags: ['gamma', 'delta', 7] } });
    assert.equal(edited, original.replace('tags:\n  - alpha\n  - beta\n', 'tags:\n  - gamma\n  - delta\n  - 7\n'));
  });

  it('handles a sequence written at the same indent as its key', () => {
    const text = '---\ntags:\n- one\n- two\nother: 1\n---\nBody\n';
    assert.equal(editFrontmatter(text, { remove: ['tags'] }), '---\nother: 1\n---\nBody\n');
    assert.equal(editFrontmatter(text, { set: { other: 2 } }), '---\ntags:\n- one\n- two\nother: 2\n---\nBody\n');
    const replaced = editFrontmatter(text, { set: { tags: ['three'] } });
    assert.deepEqual(parseFrontmatter(replaced).data, { tags: ['three'], other: 1 });
    assert.ok(replaced.endsWith('other: 1\n---\nBody\n'));
  });

  it('sets and removes in one call', () => {
    const edited = editFrontmatter(original, { set: { status: 'done', owner: 'Ada Quill' }, remove: ['count'] });
    assert.deepEqual(parseFrontmatter(edited).data, {
      title: 'Spaced   Value',
      tags: ['alpha', 'beta'],
      status: 'done',
      owner: 'Ada Quill',
    });
    assert.ok(edited.includes('title:   Spaced   Value\n# keep this comment\n'));
    assert.ok(edited.endsWith('---\n# Heading\n\nBody with --- dashes and key: value text.\n'));
  });

  it('ignores the removal of a key that is not there', () => {
    assert.equal(editFrontmatter(original, { remove: ['nope'] }), original);
  });

  it('is idempotent', () => {
    const once = editFrontmatter(original, { set: { status: 'done', extra: ['a', 'b'] }, remove: ['count'] });
    const twice = editFrontmatter(once, { set: { status: 'done', extra: ['a', 'b'] }, remove: ['count'] });
    assert.equal(twice, once);
  });

  it('creates a block at the top of a file that has none', () => {
    const text = '# Plain note\n\nNo frontmatter yet.\n';
    const edited = editFrontmatter(text, { set: { status: 'new', priority: 2 } });
    assert.ok(edited.startsWith('---\n'));
    assert.ok(edited.endsWith(text));
    const parsed = parseFrontmatter(edited);
    assert.equal(parsed.present, true);
    assert.deepEqual(parsed.data, { status: 'new', priority: 2 });
    assert.ok(edited.slice(parsed.bodyOffset).endsWith(text));
  });

  it('creates a block in an empty file', () => {
    const edited = editFrontmatter('', { set: { status: 'new' } });
    assert.deepEqual(parseFrontmatter(edited).data, { status: 'new' });
  });

  it('writes values so that they read back unchanged', () => {
    /** @type {Record<string, unknown>} */
    const values = {
      plain: 'simple text',
      colon: 'key: value',
      hash: 'a #b',
      leadingSpace: ' padded',
      trailingSpace: 'padded ',
      looksTrue: 'true',
      looksFalse: 'False',
      looksNull: 'null',
      looksTilde: '~',
      looksNumber: '42',
      looksDecimal: '3.5',
      emptyString: '',
      dash: '- item',
      bracket: '[not a list]',
      brace: '{not: a map}',
      quote: 'say "hi"',
      apostrophe: "it's",
      star: '*starred',
      amp: '&anchored',
      bang: '!tagged',
      pipe: '| piped',
      greater: '> folded',
      at: '@mention',
      backtick: '`code`',
      percent: '%percent',
      backslash: 'back\\slash',
      wikilink: '[[Some Note]]',
      unicode: 'Zoë Ångström 東京',
      number: 12,
      decimal: 0.5,
      yes: true,
      no: false,
      nothing: null,
      list: ['one', 'two: three', 4, false, '5'],
    };
    const edited = editFrontmatter('Body\n', { set: values });
    const parsed = parseFrontmatter(edited);
    assert.deepEqual(parsed.data, values);
    assert.equal(parsed.editable, true);
    assert.ok(edited.endsWith('Body\n'));
  });

  it('writes safe strings plain, null as an empty value and lists as block sequences', () => {
    const edited = editFrontmatter('---\nkeep: 1\n---\n', {
      set: { name: 'Ada Quill', gone: null, items: ['a', 'b'] },
    });
    const lines = edited.split('\n');
    assert.ok(lines.includes('name: Ada Quill'));
    assert.ok(lines.some((line) => /^gone:\s*$/.test(line)));
    const at = lines.indexOf('items:');
    assert.ok(at > 0);
    assert.deepEqual(lines.slice(at + 1, at + 3), ['  - a', '  - b']);
  });

  it('keeps top-level comments and blank lines where they are', () => {
    const text = '---\n# header comment\n\na: 1\n\n# between\nb: 2\n# footer comment\n---\nBody\n';
    const edited = editFrontmatter(text, { set: { a: 10 }, remove: ['b'] });
    assert.equal(edited, '---\n# header comment\n\na: 10\n\n# between\n# footer comment\n---\nBody\n');
  });

  it('leaves untouched keys with deeply equal values for many edits', () => {
    const text = [
      '---',
      'title: "Quoted: title"',
      'nested:',
      '  inner:',
      '    deep: [1, 2]',
      '  other: x',
      'people:',
      '  - name: Bo',
      '    role: lead',
      'summary: |',
      '  line one',
      '  line two',
      'flow: {a: 1, b: two}',
      'last: 9',
      '---',
      'Body',
      '',
    ].join('\n');
    const before = parseFrontmatter(text).data;
    for (const key of Object.keys(before)) {
      const edited = editFrontmatter(text, { set: { [key]: 'replaced' } });
      const after = parseFrontmatter(edited).data;
      assert.deepEqual(after, { ...before, [key]: 'replaced' }, `set ${key}`);
      const removed = parseFrontmatter(editFrontmatter(text, { remove: [key] })).data;
      const expected = { ...before };
      delete expected[key];
      assert.deepEqual(removed, expected, `remove ${key}`);
      assert.ok(edited.endsWith('---\nBody\n'));
    }
  });

  it('refuses a block it cannot edit without loss', async () => {
    const anchored = '---\ntitle: Kept\nbase: &defaults\n  retries: 3\ncopy: *defaults\n---\nBody\n';
    await expectCode(() => editFrontmatter(anchored, { set: { title: 'New' } }), 'FRONTMATTER_UNSUPPORTED');
    await expectCode(() => editFrontmatter(anchored, { remove: ['title'] }), 'FRONTMATTER_UNSUPPORTED');
    const stray = '---\ntitle: Kept\nthis line is not a key\n---\nBody\n';
    await expectCode(() => editFrontmatter(stray, { set: { title: 'New' } }), 'FRONTMATTER_UNSUPPORTED');
    const tabbed = '---\nowner:\n\tname: Ada\n---\nBody\n';
    await expectCode(() => editFrontmatter(tabbed, { set: { status: 'x' } }), 'FRONTMATTER_UNSUPPORTED');
  });

  it('refuses to touch a key that occurs twice', async () => {
    const text = '---\nstatus: a\nother: 1\nstatus: b\n---\nBody\n';
    await expectCode(() => editFrontmatter(text, { set: { status: 'c' } }), 'FRONTMATTER_UNSUPPORTED');
    await expectCode(() => editFrontmatter(text, { remove: ['status'] }), 'FRONTMATTER_UNSUPPORTED');
  });

  it('does not treat a body that merely looks like frontmatter as a block', () => {
    const text = 'Intro line\n---\nstatus: body text\n---\n';
    const edited = editFrontmatter(text, { set: { status: 'real' } });
    assert.ok(edited.endsWith(text));
    assert.deepEqual(parseFrontmatter(edited).data, { status: 'real' });
  });
});

describe('editFrontmatter: values and keys that other readers see differently', () => {
  it('quotes strings that other YAML readers type as numbers', () => {
    const values = ['02134', '0x1F', '0o17', '0777', '00', '.inf', '-.INF', '.NaN', '1_000', '1:30', '10:30:00', '+12', '1e3', '0b101', '-0x1f', '=', '<<'];
    for (const value of values) {
      const out = editFrontmatter('body\n', { set: { k: value } });
      assert.equal(out, `---\nk: "${value}"\n---\nbody\n`, value);
      assert.equal(parseFrontmatter(out).data.k, value);
    }
    const list = editFrontmatter('body\n', { set: { codes: ['007', 'abc', '0x10'] } });
    assert.equal(list, '---\ncodes:\n  - "007"\n  - abc\n  - "0x10"\n---\nbody\n');
  });

  it('keeps ordinary strings, dates and versions plain', () => {
    for (const value of ['draft', '2031-03-02', '1.2.3', 'v2', 'a1', 'x_1', '12 apples', 'inf', 'nan']) {
      assert.equal(editFrontmatter('body\n', { set: { k: value } }), `---\nk: ${value}\n---\nbody\n`, value);
    }
    assert.equal(editFrontmatter('body\n', { set: { n: 2134, f: 1.5 } }), '---\nn: 2134\nf: 1.5\n---\nbody\n');
  });

  it('refuses a key that differs from an existing key only in letter case', () => {
    const text = '---\nTags: [a]\nStatus: open\n---\nbody\n';
    for (const changes of [{ set: { tags: ['b'] } }, { set: { status: 'done' } }, { remove: ['tags'] }]) {
      assert.throws(
        () => editFrontmatter(text, changes),
        (/** @type {any} */ err) => err.code === 'INVALID_ARGUMENT' && /Use that spelling/.test(err.message),
      );
    }
    assert.equal(editFrontmatter(text, { set: { Tags: ['b'] } }), '---\nTags:\n  - b\nStatus: open\n---\nbody\n');
    assert.equal(editFrontmatter(text, { set: { other: 1 } }), '---\nTags: [a]\nStatus: open\nother: 1\n---\nbody\n');
  });
});
