// @ts-check
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';

import { MAX_ALIASES, MAX_ALIAS_LENGTH, MAX_LINKS_PER_NOTE, MAX_TAGS, maskNonProse, normalizeTag, parseNote, findSection } from '../src/vault/parser.js';
import { COMPANY_VAULT, FIXTURE_VAULT } from './helpers.js';
import { ID } from './fixture-facts.js';

/** @param {string} body */
const links = (body) => parseNote(body, 'Folder/Note.md').links;
/** @param {string} body */
const tags = (body) => parseNote(body, 'Folder/Note.md').tags;
/** @param {any} link */
const brief = (link) => [link.kind, link.target, link.heading, link.block, link.alias, link.embed];

/**
 * maskNonProse must keep the length and every newline, and may only turn characters into spaces.
 * @param {string} text
 */
function assertMaskShape(text) {
  const masked = maskNonProse(text);
  assert.equal(masked.length, text.length);
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') assert.equal(masked[i], '\n', `newline at ${i} must survive`);
    else assert.ok(masked[i] === text[i] || masked[i] === ' ', `character at ${i} changed to something else`);
  }
  return masked;
}

describe('maskNonProse', () => {
  it('masks fenced code blocks and keeps offsets', () => {
    const text = 'before [[A]]\n```js\nconst x = "[[B]]"; // #tag\n```\nafter [[C]]\n';
    const masked = assertMaskShape(text);
    assert.ok(masked.includes('before [[A]]'));
    assert.ok(masked.includes('after [[C]]'));
    assert.ok(!masked.includes('[[B]]'));
    assert.ok(!masked.includes('#tag'));
    assert.equal(masked.indexOf('after'), text.indexOf('after'));
  });

  it('supports tilde fences, longer fences and indented fences', () => {
    const tilde = assertMaskShape('~~~\n[[A]]\n~~~\n[[B]]\n');
    assert.ok(!tilde.includes('[[A]]'));
    assert.ok(tilde.includes('[[B]]'));

    const longer = assertMaskShape('````\n```\n[[A]]\n```\nstill code [[B]]\n````\n[[C]]\n');
    assert.ok(!longer.includes('[[A]]'));
    assert.ok(!longer.includes('[[B]]'));
    assert.ok(longer.includes('[[C]]'));

    const indented = assertMaskShape('   ```\n[[A]]\n   ```\n[[B]]\n');
    assert.ok(!indented.includes('[[A]]'));
    assert.ok(indented.includes('[[B]]'));
  });

  it('does not close a backtick fence with tildes, or with a shorter run', () => {
    const mixed = assertMaskShape('```\n[[A]]\n~~~\n[[B]]\n```\n[[C]]\n');
    assert.ok(!mixed.includes('[[A]]'));
    assert.ok(!mixed.includes('[[B]]'));
    assert.ok(mixed.includes('[[C]]'));
  });

  it('masks an unclosed fence to the end of the file', () => {
    const masked = assertMaskShape('[[A]]\n```\n[[B]]\n\n[[C]]');
    assert.ok(masked.includes('[[A]]'));
    assert.ok(!masked.includes('[[B]]'));
    assert.ok(!masked.includes('[[C]]'));
  });

  it('masks inline code spans delimited by equal backtick runs', () => {
    const masked = assertMaskShape('a `[[A]]` b ``[[B]] ` still`` c [[C]] `unclosed [[D]]\n');
    assert.ok(!masked.includes('[[A]]'));
    assert.ok(!masked.includes('[[B]]'));
    assert.ok(masked.includes('[[C]]'));
    assert.ok(masked.includes('[[D]]'), 'a lone backtick does not open a span');
  });

  it('does not let an inline code span cross a line', () => {
    const masked = assertMaskShape('open ` here\n[[A]]\nclose ` there\n');
    assert.ok(masked.includes('[[A]]'));
  });

  it('masks HTML comments and Obsidian comments, also across lines', () => {
    const text = 'x <!-- [[A]] #a --> y [[B]]\n<!--\n[[C]]\n-->\n%% [[D]] #d %% z [[E]]\n%%\n[[F]]\n%%\n[[G]]\n';
    const masked = assertMaskShape(text);
    for (const hidden of ['[[A]]', '[[C]]', '[[D]]', '[[F]]', '#a', '#d']) assert.ok(!masked.includes(hidden), hidden);
    for (const shown of ['[[B]]', '[[E]]', '[[G]]']) assert.ok(masked.includes(shown), shown);
  });

  it('leaves plain prose untouched', () => {
    const text = '# Title\n\nSome *prose* with a [[Link]] and a #tag.\n';
    assert.equal(maskNonProse(text), text);
  });
});

describe('normalizeTag', () => {
  it('lower-cases, applies NFC and trims slashes', () => {
    assert.equal(normalizeTag('Project'), 'project');
    assert.equal(normalizeTag('Project/Alpha'), 'project/alpha');
    assert.equal(normalizeTag('/a/b/'), 'a/b');
    assert.equal(normalizeTag('snake_case-and-dash'), 'snake_case-and-dash');
    assert.equal(normalizeTag('y2031'), 'y2031');
    assert.equal(normalizeTag('Café'), 'café');
    assert.equal(normalizeTag('ÉCOLE'), 'école');
  });

  it('rejects tags without a non-digit character and tags with invalid characters', () => {
    assert.equal(normalizeTag('123'), null);
    assert.equal(normalizeTag('2031'), null);
    assert.equal(normalizeTag(''), null);
    assert.equal(normalizeTag('/'), null);
    assert.equal(normalizeTag('two words'), null);
    assert.equal(normalizeTag('semi;colon'), null);
  });
});

describe('parseNote: identity fields', () => {
  it('derives name and folder from the id', () => {
    const nested = parseNote('text', 'Projects/Deep/My Plan.md');
    assert.equal(nested.id, 'Projects/Deep/My Plan.md');
    assert.equal(nested.name, 'My Plan');
    assert.equal(nested.folder, 'Projects/Deep');
    const top = parseNote('text', 'Top.md');
    assert.equal(top.name, 'Top');
    assert.equal(top.folder, '');
    assert.equal(parseNote('text', 'Dir/Dotted.Name.v2.md').name, 'Dotted.Name.v2');
  });

  it('picks the title from frontmatter, then the first H1, then the file name', () => {
    assert.equal(parseNote('---\ntitle: From Frontmatter\n---\n# From Heading\n', 'A/File Name.md').title, 'From Frontmatter');
    assert.equal(parseNote('intro\n\n## Sub first\n\n# From Heading\n\n# Second H1\n', 'A/File Name.md').title, 'From Heading');
    assert.equal(parseNote('## Only a level two heading\n', 'A/File Name.md').title, 'File Name');
    assert.equal(parseNote('', 'A/File Name.md').title, 'File Name');
  });

  it('ignores a frontmatter title that is not a string', () => {
    assert.equal(parseNote('---\ntitle: 42\n---\n# Heading Wins\n', 'A/File.md').title, 'Heading Wins');
    assert.equal(parseNote('---\ntitle: [a, b]\n---\ntext\n', 'A/File.md').title, 'File');
  });

  it('does not take an H1 from inside a code fence', () => {
    assert.equal(parseNote('```\n# not a heading\n```\n\n# Real Title\n', 'A/File.md').title, 'Real Title');
  });

  it('reads aliases from a list, a comma separated string, and the alias key', () => {
    assert.deepEqual(parseNote('---\naliases: [One, "Two, Three"]\n---\n', 'N.md').aliases, ['One', 'Two, Three']);
    assert.deepEqual(parseNote('---\naliases:\n  - One\n  - Two\n---\n', 'N.md').aliases, ['One', 'Two']);
    assert.deepEqual(parseNote('---\naliases: One, Two\n---\n', 'N.md').aliases, ['One', 'Two']);
    assert.deepEqual(parseNote('---\nalias: Solo\n---\n', 'N.md').aliases, ['Solo']);
    assert.deepEqual(parseNote('---\nAliases: [Upper]\n---\n', 'N.md').aliases, ['Upper']);
    assert.deepEqual(parseNote('no frontmatter', 'N.md').aliases, []);
  });

  it('exposes the frontmatter data, its warnings and the body offset', () => {
    const text = '---\nstatus: active\npriority: 2\n---\nBody here\n';
    const parsed = parseNote(text, 'N.md');
    assert.deepEqual(parsed.frontmatter, { status: 'active', priority: 2 });
    assert.deepEqual(parsed.fmWarnings, []);
    assert.equal(text.slice(parsed.bodyOffset), 'Body here\n');
    const none = parseNote('Body only\n', 'N.md');
    assert.deepEqual(none.frontmatter, {});
    assert.equal(none.bodyOffset, 0);
    const odd = parseNote('---\ntitle: T\nbase: &a\n  x: 1\n---\nBody\n', 'N.md');
    assert.ok(odd.fmWarnings.length >= 1);
    assert.equal(odd.title, 'T');
  });

  it('counts words in the body only', () => {
    assert.equal(parseNote('---\ntitle: five words in here now\n---\none two  three\n\tfour\n', 'N.md').wordCount, 4);
    assert.equal(parseNote('', 'N.md').wordCount, 0);
    assert.equal(parseNote('   \n\n', 'N.md').wordCount, 0);
  });

  it('builds the four BM25 fields', () => {
    const text = '---\ntitle: Display Title\naliases: [Nickname]\ntags: [alpha]\n---\n# Heading One\n\nBody words #beta\n\n## Heading Two\n\n```\ncodeword\n```\n';
    const { fields } = parseNote(text, 'Dir/File Name.md');
    for (const part of ['File Name', 'Display Title', 'Nickname']) assert.ok(fields.name.includes(part), part);
    assert.ok(fields.headings.includes('Heading One'));
    assert.ok(fields.headings.includes('Heading Two'));
    assert.ok(fields.tags.includes('alpha'));
    assert.ok(fields.tags.includes('beta'));
    assert.ok(fields.body.includes('Body words'));
    assert.ok(fields.body.includes('codeword'), 'code stays searchable');
    assert.ok(!fields.body.includes('Display Title'), 'the frontmatter block is not part of the body field');
  });
});

describe('parseNote: headings', () => {
  it('records ATX headings with level, text and file line', () => {
    const text = '---\ntitle: T\n---\n# One\n\ntext\n## Two ##\n###### Six\n####### Seven is not a heading\n#NoSpace\n### Three   \n';
    assert.deepEqual(parseNote(text, 'N.md').headings, [
      { level: 1, text: 'One', line: 4 },
      { level: 2, text: 'Two', line: 7 },
      { level: 6, text: 'Six', line: 8 },
      { level: 3, text: 'Three', line: 11 },
    ]);
  });

  it('does not recognise setext headings or headings inside masked spans', () => {
    const text = 'Setext Title\n============\n\nSecond\n------\n\n```\n# in code\n```\n<!--\n# in comment\n-->\n%%\n# in obsidian comment\n%%\n# Real\n';
    assert.deepEqual(parseNote(text, 'N.md').headings, [{ level: 1, text: 'Real', line: 16 }]);
  });
});

describe('parseNote: wikilinks', () => {
  it('parses every wikilink form', () => {
    const body = [
      '[[Plain]]',
      '[[Target|Shown]]',
      '[[Target#Some Heading]]',
      '[[Target#Some Heading|Shown]]',
      '[[Target#^block-1]]',
      '![[Embedded]]',
      '![[Image.png|300]]',
      '[[#Local Heading]]',
      '[[#^local-block]]',
      '[[Folder/Sub/Deep Note]]',
      '[[  Padded  ]]',
      '[[With.md]]',
    ].join('\n');
    assert.deepEqual(links(body).map(brief), [
      ['wiki', 'Plain', null, null, null, false],
      ['wiki', 'Target', null, null, 'Shown', false],
      ['wiki', 'Target', 'Some Heading', null, null, false],
      ['wiki', 'Target', 'Some Heading', null, 'Shown', false],
      ['wiki', 'Target', null, 'block-1', null, false],
      ['wiki', 'Embedded', null, null, null, true],
      ['wiki', 'Image.png', null, null, '300', true],
      ['wiki', '', 'Local Heading', null, null, false],
      ['wiki', '', null, 'local-block', null, false],
      ['wiki', 'Folder/Sub/Deep Note', null, null, null, false],
      ['wiki', 'Padded', null, null, null, false],
      ['wiki', 'With.md', null, null, null, false],
    ]);
    assert.deepEqual(links(body).map((l) => l.line), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  });

  it('removes the backslash of an escaped pipe inside a table', () => {
    const body = '| Note | Owner |\n| --- | --- |\n| [[Target Note\\|Shown]] | [[Other#Part\\|Label]] |\n';
    assert.deepEqual(links(body).map(brief), [
      ['wiki', 'Target Note', null, null, 'Shown', false],
      ['wiki', 'Other', 'Part', null, 'Label', false],
    ]);
    assert.deepEqual(links(body).map((l) => l.line), [3, 3]);
  });

  it('finds several links on one line and reports 1-based file lines', () => {
    const text = '---\ntitle: T\n---\n\nfirst [[A]] then [[B]] and ![[C]]\n\n\nlater [[D]]\n';
    const found = parseNote(text, 'N.md').links;
    assert.deepEqual(found.map((l) => [l.target, l.line]), [['A', 5], ['B', 5], ['C', 5], ['D', 8]]);
  });

  it('rejects malformed wikilinks', () => {
    const body = '[[broken\nacross lines]]\n[[a[b]]\n[single]\n[[unclosed\n[[half]\n';
    assert.deepEqual(links(body).map(brief), []);
  });

  it('ignores links in code, comments and fences', () => {
    const body = '`[[A]]`\n```\n[[B]]\n```\n<!-- [[C]] -->\n%% [[D]] %%\n[[Real]]\n';
    assert.deepEqual(links(body).map((l) => l.target), ['Real']);
  });
});

describe('parseNote: Markdown links', () => {
  it('keeps links to Markdown files and decodes them', () => {
    const body = [
      '[text](Other.md)',
      '[spaced](<My Folder/My Note.md>)',
      '[encoded](Sub/My%20Note.md#Section%20One)',
      '[titled](Note.md "A title")',
      '[query](Note.md?raw=1)',
      '![embedded](Pic.md)',
      '[upper](Shout.MD)',
      '[up](../Sibling/Note.md)',
      '[abs](/Root/Note.md)',
      '[bad](Bad%ZZ.md)',
      '[unicode](Caf%C3%A9.md)',
    ].join('\n');
    const found = links(body);
    assert.deepEqual(
      found.map((l) => [l.kind, l.target, l.alias, l.embed]),
      [
        ['md', 'Other.md', 'text', false],
        ['md', 'My Folder/My Note.md', 'spaced', false],
        ['md', 'Sub/My Note.md', 'encoded', false],
        ['md', 'Note.md', 'titled', false],
        ['md', 'Note.md', 'query', false],
        ['md', 'Pic.md', 'embedded', true],
        ['md', 'Shout.MD', 'upper', false],
        ['md', '../Sibling/Note.md', 'up', false],
        ['md', '/Root/Note.md', 'abs', false],
        ['md', 'Bad%ZZ.md', 'bad', false],
        ['md', 'Café.md', 'unicode', false],
      ],
    );
    assert.ok(found[2].heading === 'Section One' || found[2].heading === 'Section%20One');
    assert.equal(found[0].heading, null);
    assert.equal(found[0].block, null);
    assert.deepEqual(found.map((l) => l.line), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });

  it('skips external, fragment-only and non-Markdown destinations', () => {
    const body = [
      '[web](https://example.invalid/page.md)',
      '[mail](mailto:someone@example.invalid)',
      '[obsidian](obsidian://open?file=Note.md)',
      '[frag](#section)',
      '[proto](//cdn.example.invalid/x.md)',
      '![image](picture.png)',
      '[pdf](docs/manual.pdf)',
      '[folder](Some/Folder/)',
      '[empty]()',
      '[checkbox] (not a link.md)',
    ].join('\n');
    assert.deepEqual(links(body), []);
  });

  it('finds Markdown links and wikilinks on the same line', () => {
    const found = links('see [one](One.md), [[Two]] and [three](Three.md)\n');
    assert.deepEqual(
      found.map((l) => `${l.kind}:${l.target}:${l.line}`).sort(),
      ['md:One.md:1', 'md:Three.md:1', 'wiki:Two:1'],
    );
  });
});

describe('parseNote: tags', () => {
  it('collects inline tags, normalised, unique and sorted', () => {
    assert.deepEqual(
      tags('Start #Zeta and #alpha, then #Project/Sub-Task. Again #ALPHA! (#paren) #snake_case #y2031 #café\n#linestart'),
      ['alpha', 'café', 'linestart', 'paren', 'project/sub-task', 'snake_case', 'y2031', 'zeta'],
    );
  });

  it('rejects digit-only tags and trims slashes', () => {
    assert.deepEqual(tags('issue #123 and #2031 but #1a and #trailing/ and #2031/q1'), ['1a', '2031/q1', 'trailing']);
  });

  it('does not match a # that follows a word character, /, # or &', () => {
    assert.deepEqual(
      tags('word#nope under_#nope path/#nope ##nope &#nope; x9#nope ok #yes'),
      ['yes'],
    );
  });

  it('does not find tags in URLs, link targets, code or comments', () => {
    const body = [
      'https://example.invalid/page#anchor',
      '[[Note#heading]] [[Other#^block|alias]]',
      '[label](Other.md#fragment) [web](https://example.invalid/#/route)',
      '`#inline`',
      '```',
      '#fenced',
      '```',
      '<!-- #html -->',
      '%% #obsidian %%',
      '# Heading is not a tag',
      '#real',
    ].join('\n');
    assert.deepEqual(tags(body), ['real']);
  });

  it('reads frontmatter tags in every supported form', () => {
    assert.deepEqual(parseNote('---\ntags: [Beta, alpha, "#hash", 123]\n---\n', 'N.md').tags, ['alpha', 'beta', 'hash']);
    assert.deepEqual(parseNote('---\ntags:\n  - one\n  - nested/Two\n---\n', 'N.md').tags, ['nested/two', 'one']);
    assert.deepEqual(parseNote('---\ntags: one, two  three\n---\n', 'N.md').tags, ['one', 'three', 'two']);
    assert.deepEqual(parseNote('---\ntags: single\n---\n', 'N.md').tags, ['single']);
    assert.deepEqual(parseNote('---\ntag: solo\n---\n', 'N.md').tags, ['solo']);
    assert.deepEqual(parseNote('---\nTAGS: [Upper]\n---\n', 'N.md').tags, ['upper']);
    assert.deepEqual(parseNote('---\ntags:\n---\n', 'N.md').tags, []);
  });

  it('merges frontmatter and inline tags without duplicates', () => {
    assert.deepEqual(parseNote('---\ntags: [project, shared]\n---\nBody #Shared #project/aurora\n', 'N.md').tags, [
      'project',
      'project/aurora',
      'shared',
    ]);
  });
});

describe('parseNote: robustness', () => {
  it('skips link and tag extraction on a line longer than 20000 characters', () => {
    const long = `${'word '.repeat(4100)}[[Hidden In Long Line]] #hiddentag`;
    assert.ok(long.length > 20000);
    const parsed = parseNote(`[[Before]] #before\n${long}\n[[After]] #after\n`, 'N.md');
    assert.deepEqual(parsed.links.map((l) => l.target), ['Before', 'After']);
    assert.deepEqual(parsed.tags, ['after', 'before']);
    assert.deepEqual(parsed.links.map((l) => l.line), [1, 3]);
  });

  it('still extracts from a line just under the limit', () => {
    const line = `${'x'.repeat(19000)} [[Kept]] #kept`;
    const parsed = parseNote(`${line}\n`, 'N.md');
    assert.deepEqual(parsed.links.map((l) => l.target), ['Kept']);
    assert.deepEqual(parsed.tags, ['kept']);
  });

  it('is linear on hostile input', () => {
    const samples = [
      '[['.repeat(100000),
      '[a]('.repeat(60000),
      '`'.repeat(200000),
      '#'.repeat(200000),
      `${'[[a|'.repeat(50000)}\n${']]'.repeat(50000)}`,
      '<!--'.repeat(60000),
      '%%'.repeat(100001),
      `${'```\n'.repeat(40000)}`,
      '!['.repeat(100000),
      `${'[x](<'.repeat(40000)}`,
      Array.from({ length: 4000 }, (_, i) => `[[note ${i}|alias ${i}]] #tag${i} [l${i}](f${i}.md)`).join(' ').replace(/(.{15000})/g, '$1\n'),
    ];
    const started = Date.now();
    for (const sample of samples) {
      assert.doesNotThrow(() => parseNote(sample, 'N.md'));
      assert.doesNotThrow(() => maskNonProse(sample));
    }
    assert.ok(Date.now() - started < 5000, `parsing took ${Date.now() - started} ms`);
  });

  it('never throws on odd input', () => {
    const samples = ['', '\n', '---', '---\n', '---\n---', '﻿# bom', '\u0000\u0001', '\r\n\r\n', '[[', ']]', '#', '![', '# ', '######', '---\ntitle: [\n---\n[[A]]'];
    for (const sample of samples) {
      const parsed = parseNote(sample, 'Odd/Note.md');
      assert.equal(parsed.id, 'Odd/Note.md');
      assert.ok(Array.isArray(parsed.links));
      assert.ok(Array.isArray(parsed.tags));
      assert.ok(Array.isArray(parsed.headings));
      assert.equal(typeof parsed.title, 'string');
    }
  });

  it('handles CRLF files', () => {
    const text = '---\r\ntags: [win]\r\n---\r\n# Title\r\n\r\nSee [[Target]] #inline\r\n\r\n## Part\r\n';
    const parsed = parseNote(text, 'N.md');
    assert.equal(parsed.title, 'Title');
    assert.deepEqual(parsed.tags, ['inline', 'win']);
    assert.deepEqual(parsed.links.map((l) => [l.target, l.line]), [['Target', 6]]);
    assert.deepEqual(parsed.headings, [
      { level: 1, text: 'Title', line: 4 },
      { level: 2, text: 'Part', line: 8 },
    ]);
  });
});

describe('parseNote on fixture files', () => {
  it('parses the Aurora Survey note as section 17.2 describes it', async () => {
    const text = await fs.readFile(path.join(FIXTURE_VAULT, ID.AS), 'utf8');
    const parsed = parseNote(text, ID.AS);
    assert.equal(parsed.name, 'Aurora Survey');
    assert.equal(parsed.folder, 'Projects');
    assert.equal(parsed.title, 'Aurora Survey');
    assert.deepEqual(parsed.tags, ['astronomy', 'project', 'project/aurora']);
    assert.deepEqual(parsed.frontmatter, { tags: ['project', 'astronomy'], status: 'active', priority: 2, started: '2031-02-10' });
    assert.deepEqual(parsed.links.map(brief), [
      ['wiki', 'Mira Okafor', null, null, 'Mira', false],
      ['wiki', 'Spectral Analysis', 'Method', null, null, false],
      ['wiki', 'Calibration', null, null, null, true],
      ['wiki', 'Tide Clock', null, null, null, false],
      ['wiki', 'diagram.png', null, null, null, true],
      ['wiki', 'Unwritten Idea', null, null, null, false],
    ]);
    assert.deepEqual(parsed.headings.map((h) => [h.level, h.text]), [
      [1, 'Aurora Survey'],
      [2, 'Team'],
      [2, 'Pipeline'],
      [2, 'Ideas'],
    ]);
  });

  it('parses the Tide Clock note: relative Markdown link and a link to its own heading', async () => {
    const text = await fs.readFile(path.join(FIXTURE_VAULT, ID.TC), 'utf8');
    const parsed = parseNote(text, ID.TC);
    assert.deepEqual(parsed.tags, ['hardware', 'project']);
    assert.deepEqual([...parsed.links].sort((x, y) => x.line - y.line).map(brief), [
      ['wiki', 'Calibration', null, null, null, false],
      ['wiki', 'Jonas Weller', null, null, null, false],
      ['md', '../Concepts/Signal Noise.md', null, null, 'noise', false],
      ['wiki', '', 'Design', null, null, false],
    ]);
  });

  it('parses the remaining tag and alias forms of the fixture', async () => {
    const read = (/** @type {string} */ id) => fs.readFile(path.join(FIXTURE_VAULT, id), 'utf8');
    assert.deepEqual(parseNote(await read(ID.TCA), ID.TCA).tags, ['archived']);
    assert.deepEqual(parseNote(await read(ID.NJ), ID.NJ).tags, ['reference']);
    assert.deepEqual(parseNote(await read(ID.D1), ID.D1).tags, ['log', 'project/aurora']);
    assert.deepEqual(parseNote(await read(ID.MO), ID.MO).aliases, ['Mira', 'M. Okafor']);
    assert.deepEqual(parseNote(await read(ID.NJ), ID.NJ).links.map(brief), [['md', '/Home.md', null, null, 'Home', false]]);
    assert.equal(parseNote(await read(ID.H), ID.H).title, 'Skerry Point Observatory');
    assert.equal(parseNote(await read(ID.OR), ID.OR).title, 'Orphan Note');
    assert.equal(parseNote(await read(ID.TCA), ID.TCA).title, 'Tide Clock (first prototype)');
  });

  it('keeps masked text of the company runbook out of links and tags', async () => {
    const id = 'Areas/Ops/Runbook.md';
    const parsed = parseNote(await fs.readFile(path.join(COMPANY_VAULT, id), 'utf8'), id);
    assert.deepEqual(parsed.links.map((l) => l.target), ['On-call', 'Incident Log', 'Amara Nwosu']);
    assert.deepEqual(parsed.tags, ['ops', 'ops/incident', 'runbook']);
    assert.deepEqual(parsed.headings.map((h) => h.text), ['Runbook']);
    assert.deepEqual(parsed.frontmatter.severity_levels, [1, 2, 3]);
  });

  it('parses table links, embeds and block references of the company vault', async () => {
    const onCall = 'Areas/Ops/On-call.md';
    const parsed = parseNote(await fs.readFile(path.join(COMPANY_VAULT, onCall), 'utf8'), onCall);
    assert.deepEqual(parsed.links.map(brief), [
      ['wiki', 'Amara Nwosu', null, null, 'Amara', false],
      ['wiki', 'Wen Li', null, null, 'Wen', false],
      ['wiki', 'Tobias Reinholt', null, null, 'Toby', false],
      ['wiki', 'Ines Carvalho', null, null, 'Ines', false],
      ['wiki', 'Runbook', null, 'restart', null, true],
      ['wiki', 'Org Chart.pdf', null, null, null, true],
    ]);
    const loose = 'Inbox/Loose Thought.md';
    const thought = parseNote(await fs.readFile(path.join(COMPANY_VAULT, loose), 'utf8'), loose);
    assert.deepEqual(thought.tags, ['idea', 'idea/pricing']);
    assert.equal(thought.title, 'Loose Thought');
    const people = 'People/Tobias Reinholt.md';
    const toby = parseNote(await fs.readFile(path.join(COMPANY_VAULT, people), 'utf8'), people);
    assert.deepEqual(toby.aliases, ['Toby']);
    assert.deepEqual(toby.tags, ['person', 'team/portal']);
    const glossary = 'Reference/Glossary.md';
    const gl = parseNote(await fs.readFile(path.join(COMPANY_VAULT, glossary), 'utf8'), glossary);
    assert.deepEqual(gl.headings.map((h) => [h.level, h.text]), [
      [1, 'Glossary'],
      [2, 'Tidal Window'],
      [2, 'Berth'],
      [2, 'Notes'],
      [2, 'Notes'],
      [3, 'Deep'],
    ]);
    const empty = parseNote('', 'Inbox/Empty.md');
    assert.equal(empty.title, 'Empty');
    assert.equal(empty.wordCount, 0);
  });
});

describe('findSection', () => {
  const text = [
    '# Top', // 1
    'intro',
    '## Alpha',
    'alpha text',
    '### Alpha Child',
    'child text',
    '## Beta',
    'beta text',
    '```',
    '## Fenced',
    '```',
    '# Second Top',
    'second text',
    '## Alpha',
    'duplicate alpha',
    '',
  ].join('\n');

  it('returns the range from the heading to the next heading of the same or a higher level', () => {
    const section = findSection(text, 'Alpha');
    assert.ok(section);
    assert.deepEqual(section.heading, { level: 2, text: 'Alpha', line: 3 });
    const slice = text.slice(section.start, section.end);
    assert.ok(slice.startsWith('## Alpha\nalpha text\n### Alpha Child\nchild text'));
    assert.ok(!slice.includes('## Beta'));
    assert.ok(text.slice(section.end).trimStart().startsWith('## Beta'));
  });

  it('ends a level-1 section at the next level-1 heading', () => {
    const section = findSection(text, 'Top');
    assert.ok(section);
    const slice = text.slice(section.start, section.end);
    assert.ok(slice.startsWith('# Top\nintro'));
    assert.ok(slice.includes('## Beta\nbeta text'));
    assert.ok(slice.includes('## Fenced'), 'a fenced pseudo heading does not end the section');
    assert.ok(!slice.includes('# Second Top'));
  });

  it('runs to the end of the file for the last section', () => {
    const section = findSection(text, 'Second Top');
    assert.ok(section);
    assert.equal(section.end, text.length);
    assert.ok(text.slice(section.start).startsWith('# Second Top'));
  });

  it('matches trimmed and case-insensitively, first match wins', () => {
    const section = findSection(text, '  aLPHA ');
    assert.ok(section);
    assert.equal(section.heading.line, 3);
    const child = findSection(text, 'alpha child');
    assert.ok(child);
    assert.equal(child.heading.level, 3);
    assert.ok(text.slice(child.start, child.end).startsWith('### Alpha Child\nchild text'));
    assert.ok(!text.slice(child.start, child.end).includes('## Beta'));
  });

  it('returns null for a missing heading and for a heading that only exists in a code fence', () => {
    assert.equal(findSection(text, 'Nope'), null);
    assert.equal(findSection(text, 'Fenced'), null);
    assert.equal(findSection('', 'Anything'), null);
  });

  it('gives file offsets when the text has frontmatter', () => {
    const withFm = `---\ntitle: T\n---\n${text}`;
    const section = findSection(withFm, 'Beta');
    assert.ok(section);
    assert.equal(section.heading.line, 10);
    assert.ok(withFm.slice(section.start, section.end).startsWith('## Beta\nbeta text'));
  });
});

describe('parseNote: fences inside containers', () => {
  it('masks a fenced block that is indented under a list item', () => {
    const parsed = parseNote('- step\n\n    ```bash\n    #include <x>\n    echo [[NotALink]] #nottag\n    ```\n- next [[Real]] #real\n', 'N.md');
    assert.deepEqual(parsed.links.map((l) => [l.target, l.line]), [['Real', 7]]);
    assert.deepEqual(parsed.tags, ['real']);
  });

  it('masks a tab-indented fence and a fence that starts on the list marker line', () => {
    const text = '- ```js\n  [[No]] #no\n  ```\n[[Yes]]\n\t- x\n\n\t\t```\n\t\t[[No2]]\n\t\t```\n[[Yes2]]\n1. ~~~\n   [[No3]]\n   ~~~\n';
    const parsed = parseNote(text, 'N.md');
    assert.deepEqual(parsed.links.map((l) => l.target), ['Yes', 'Yes2']);
    assert.deepEqual(parsed.tags, []);
    assertMaskShape(text);
  });

  it('masks a fenced block inside a blockquote or a callout', () => {
    const parsed = parseNote('> [!note]\n> ```js\n> const a = "#fff"; // [[NotALink]]\n> ```\n> after [[Real]] #kept\n', 'N.md');
    assert.deepEqual(parsed.links.map((l) => l.target), ['Real']);
    assert.deepEqual(parsed.tags, ['kept']);
  });

  it('ends an unclosed fence of a blockquote where the blockquote ends', () => {
    const parsed = parseNote('> ```js\n> [[No]]\n\noutside [[Yes]] #yes\n', 'N.md');
    assert.deepEqual(parsed.links.map((l) => l.target), ['Yes']);
    assert.deepEqual(parsed.tags, ['yes']);
  });

  it('does not treat a list item with strikethrough or inline code as a fence', () => {
    const parsed = parseNote('- ~~old~~ [[A]]\n- ```inline``` [[B]]\n- `x` [[C]]\n', 'N.md');
    assert.deepEqual(parsed.links.map((l) => l.target), ['A', 'B', 'C']);
  });
});

describe('parseNote: links in frontmatter', () => {
  it('indexes wikilinks in property values, with the line of the property', () => {
    const text = '---\nup: "[[Parent Note]]"\nrelated:\n  - "[[Sibling|Sib]]"\n  - "[[Folder/Other#Part]]"\nplain: text\n---\nbody [[Child]]\n';
    const parsed = parseNote(text, 'T.md');
    assert.deepEqual(
      parsed.links.map((l) => [l.kind, l.target, l.heading, l.alias, l.embed, l.line]),
      [
        ['wiki', 'Parent Note', null, null, false, 2],
        ['wiki', 'Sibling', null, 'Sib', false, 4],
        ['wiki', 'Folder/Other', 'Part', null, false, 5],
        ['wiki', 'Child', null, null, false, 8],
      ],
    );
  });

  it('finds no frontmatter link in a note without properties or without brackets', () => {
    assert.deepEqual(parseNote('---\ntitle: T\n---\n[[A]]\n', 'T.md').links.map((l) => l.target), ['A']);
    assert.deepEqual(parseNote('[[A]]\n', 'T.md').links.map((l) => l.target), ['A']);
  });

  it('does not turn frontmatter text into tags', () => {
    assert.deepEqual(parseNote('---\nup: "[[Note#Heading]]"\n---\n', 'T.md').tags, []);
  });
});

describe('parseNote: per-note limits', () => {
  it('caps the links of one note and counts the rest', () => {
    const text = Array.from({ length: MAX_LINKS_PER_NOTE + 250 }, (_, i) => `[[x${i}]]`).join('\n');
    const parsed = parseNote(text, 'N.md');
    assert.equal(parsed.links.length, MAX_LINKS_PER_NOTE);
    assert.equal(parsed.linksDropped, 250);
    assert.equal(parsed.links[MAX_LINKS_PER_NOTE - 1].target, `x${MAX_LINKS_PER_NOTE - 1}`);
    const small = parseNote('[[a]] [[b]] [[c]]', 'N.md', { maxLinks: 2 });
    assert.deepEqual([small.links.length, small.linksDropped], [2, 1]);
    assert.equal(parseNote('[[a]]', 'N.md').linksDropped, 0);
  });

  it('caps aliases and tags, and dedupes aliases in linear time', () => {
    for (const form of ['block', 'flow', 'string']) {
      const names = Array.from({ length: 120000 }, (_, i) => `alias number ${i}`);
      let fm = '';
      if (form === 'block') fm = `aliases:\n${names.map((n) => `  - ${n}`).join('\n')}`;
      else if (form === 'flow') fm = `aliases: [${names.join(', ')}]`;
      else fm = `aliases: ${names.join(', ')}`;
      const started = Date.now();
      const parsed = parseNote(`---\n${fm}\n---\n`, 'N.md');
      assert.ok(Date.now() - started < 3000, `${form}: parsing took ${Date.now() - started} ms`);
      assert.ok(parsed.aliases.length <= MAX_ALIASES, `${form}: ${parsed.aliases.length} aliases`);
    }
    const dup = parseNote('---\naliases: [A, B, A, B, C]\n---\n', 'N.md');
    assert.deepEqual(dup.aliases, ['A', 'B', 'C']);
    const long = parseNote(`---\naliases: [ok, ${'x'.repeat(MAX_ALIAS_LENGTH + 1)}]\n---\n`, 'N.md');
    assert.deepEqual(long.aliases, ['ok']);
    const tagged = parseNote(Array.from({ length: MAX_TAGS + 300 }, (_, i) => `#tag${i}`).join(' \n'), 'N.md');
    assert.equal(tagged.tags.length, MAX_TAGS);
  });
});

describe('parseNote: text that looks like a tag', () => {
  it('does not take an escaped hash, an HTML anchor or a CSS colour for a tag', () => {
    const text = 'a \\#notatag b <a href="#anchor">x</a> <span style="color:#ff0000">y</span> #real (#paren)\n';
    assert.deepEqual(parseNote(text, 'N.md').tags, ['paren', 'real']);
  });
});
