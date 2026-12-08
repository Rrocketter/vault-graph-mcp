// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { LinkResolver } from '../src/vault/resolver.js';
import { expectCode } from './helpers.js';

/**
 * @param {string} id
 * @param {{ aliases?: string[], title?: string }} [extra]
 */
function note(id, extra = {}) {
  const name = id.slice(id.lastIndexOf('/') + 1).replace(/\.md$/i, '');
  return {
    id,
    name,
    folder: id.includes('/') ? id.slice(0, id.lastIndexOf('/')) : '',
    aliases: extra.aliases ?? [],
    title: extra.title ?? name,
  };
}

/**
 * @param {string} target
 * @param {Record<string, unknown>} [extra]
 */
function wiki(target, extra = {}) {
  return /** @type {any} */ ({ kind: 'wiki', target, heading: null, block: null, alias: null, embed: false, line: 1, ...extra });
}
/** @param {string} target */
const md = (target) => wiki(target, { kind: 'md' });

const NOTES = [
  note('Home.md', { title: 'Welcome Page' }),
  note('Planning.md'),
  note('Projects/Plan.md'),
  note('Projects/Alpha/Plan.md'),
  note('Projects/Alpha/Notes.md'),
  note('Projects/Beta/Plan.md'),
  note('Projects/Beta/Deep/Plan.md'),
  note('Projects/Beta/Summary.md'),
  note('People/Ada Quill.md', { aliases: ['Ada', 'AQ', 'Summary'] }),
  note('People/Bo Tarn.md', { aliases: ['Bo', 'Shared Alias'] }),
  note('People/Cy Wren.md', { aliases: ['Shared Alias'] }),
  note('Areas/Ops.md', { aliases: ['Home'], title: 'Operations Handbook' }),
  note('Docs/QR.md', { title: 'Quarterly Review' }),
  note('Docs/Café Menu.md'),
  note('Docs/Node.js Notes.md'),
  note('Twins/One.md', { title: 'Twin Title' }),
  note('Twins/Two.md', { title: 'Twin Title' }),
];
// Attachment entries are given as path and as basename, both in key form, so the set is valid
// whether the resolver keys raw paths itself or expects keys.
const ATTACHMENTS = new Set(['assets/diagram.png', 'diagram.png', 'assets/org chart.pdf', 'org chart.pdf']);
const resolver = new LinkResolver(NOTES, ATTACHMENTS);

/**
 * @param {any} link
 * @param {string} source
 */
const resolve = (link, source = 'Home.md') => resolver.resolveLink(link, source);

describe('LinkResolver.resolveLink (section 7.1)', () => {
  it('step 1: an empty target is a link to the source itself', () => {
    assert.deepEqual(resolve(wiki('', { heading: 'Part' }), 'Projects/Plan.md'), { to: 'Projects/Plan.md', status: 'self', ambiguous: false });
    assert.deepEqual(resolve(wiki('   '), 'Home.md'), { to: 'Home.md', status: 'self', ambiguous: false });
  });

  it('step 1: trims, converts backslashes, applies NFC and drops one trailing .md', () => {
    assert.equal(resolve(wiki('  Planning  ')).to, 'Planning.md');
    assert.equal(resolve(wiki('Projects\\Alpha\\Notes')).to, 'Projects/Alpha/Notes.md');
    assert.equal(resolve(wiki('Planning.md')).to, 'Planning.md');
    assert.equal(resolve(wiki('Café Menu')).to, 'Docs/Café Menu.md');
    assert.equal(resolve(wiki('Node.js Notes')).to, 'Docs/Node.js Notes.md');
    assert.equal(resolve(wiki('Node.js Notes.md')).to, 'Docs/Node.js Notes.md');
  });

  it('step 2: a leading slash is an exact vault path and nothing else', () => {
    assert.deepEqual(resolve(wiki('/Projects/Plan'), 'People/Ada Quill.md'), { to: 'Projects/Plan.md', status: 'note', ambiguous: false });
    assert.equal(resolve(wiki('/projects/ALPHA/plan')).to, 'Projects/Alpha/Plan.md');
    assert.equal(resolve(md('/Home.md'), 'Projects/Alpha/Notes.md').to, 'Home.md');
    assert.deepEqual(resolve(wiki('/Notes'), 'Projects/Alpha/Plan.md'), { to: null, status: 'unresolved', ambiguous: false });
    assert.deepEqual(resolve(wiki('/Alpha/Plan')), { to: null, status: 'unresolved', ambiguous: false });
    assert.equal(resolve(wiki('/Ada')).status, 'unresolved');
  });

  it('step 3: ./ and ../ resolve relative to the source folder', () => {
    assert.deepEqual(resolve(wiki('./Notes'), 'Projects/Alpha/Plan.md'), { to: 'Projects/Alpha/Notes.md', status: 'note', ambiguous: false });
    assert.deepEqual(resolve(wiki('../Plan'), 'Projects/Alpha/Notes.md'), { to: 'Projects/Plan.md', status: 'note', ambiguous: false });
    assert.equal(resolve(wiki('../Beta/Deep/Plan'), 'Projects/Alpha/Notes.md').to, 'Projects/Beta/Deep/Plan.md');
    assert.equal(resolve(wiki('../../Home'), 'Projects/Alpha/Notes.md').to, 'Home.md');
    assert.equal(resolve(wiki('./Planning'), 'Home.md').to, 'Planning.md');
    assert.equal(resolve(wiki('./alpha/NOTES'), 'Projects/Plan.md').to, 'Projects/Alpha/Notes.md');
  });

  it('step 3: a dot target that does not match is unresolved, with no fallback to names', () => {
    assert.deepEqual(resolve(wiki('./Home'), 'Projects/Alpha/Plan.md'), { to: null, status: 'unresolved', ambiguous: false });
    assert.equal(resolve(wiki('../Notes'), 'Projects/Alpha/Plan.md').status, 'unresolved');
    assert.equal(resolve(wiki('./Ada'), 'People/Bo Tarn.md').status, 'unresolved');
  });

  it('step 3: a dot target that climbs above the vault root is unresolved', () => {
    assert.deepEqual(resolve(wiki('../Home'), 'Home.md'), { to: null, status: 'unresolved', ambiguous: false });
    assert.equal(resolve(wiki('../../../Home'), 'Projects/Alpha/Notes.md').status, 'unresolved');
    assert.equal(resolve(md('../../../../etc/passwd.md'), 'Projects/Alpha/Notes.md').status, 'unresolved');
  });

  it('step 3: a Markdown link is tried relative to the source folder first', () => {
    assert.deepEqual(resolve(md('Notes.md'), 'Projects/Alpha/Plan.md'), { to: 'Projects/Alpha/Notes.md', status: 'note', ambiguous: false });
    assert.deepEqual(resolve(md('Plan.md'), 'Projects/Beta/Summary.md'), { to: 'Projects/Beta/Plan.md', status: 'note', ambiguous: false });
    assert.equal(resolve(md('Deep/Plan.md'), 'Projects/Beta/Summary.md').to, 'Projects/Beta/Deep/Plan.md');
    assert.equal(resolve(md('../Alpha/Notes.md'), 'Projects/Beta/Summary.md').to, 'Projects/Alpha/Notes.md');
  });

  it('step 3: a Markdown link without a dot segment falls through to the later steps', () => {
    assert.equal(resolve(md('People/Ada Quill.md'), 'Projects/Alpha/Plan.md').to, 'People/Ada Quill.md');
    assert.equal(resolve(md('Home.md'), 'Projects/Alpha/Plan.md').to, 'Home.md');
    assert.equal(resolve(md('Alpha/Notes.md'), 'People/Ada Quill.md').to, 'Projects/Alpha/Notes.md');
    assert.equal(resolve(md('Nowhere.md'), 'Projects/Alpha/Plan.md').status, 'unresolved');
  });

  it('step 4: an exact vault-relative path wins and is not ambiguous', () => {
    assert.deepEqual(resolve(wiki('Projects/Plan'), 'People/Ada Quill.md'), { to: 'Projects/Plan.md', status: 'note', ambiguous: false });
    assert.deepEqual(resolve(wiki('projects/beta/plan'), 'Home.md'), { to: 'Projects/Beta/Plan.md', status: 'note', ambiguous: false });
    assert.deepEqual(resolve(wiki('Planning'), 'Projects/Alpha/Plan.md'), { to: 'Planning.md', status: 'note', ambiguous: false });
  });

  it('step 5: a target with a slash matches by path suffix', () => {
    assert.deepEqual(resolve(wiki('Alpha/Notes'), 'People/Ada Quill.md'), { to: 'Projects/Alpha/Notes.md', status: 'note', ambiguous: false });
    assert.deepEqual(resolve(wiki('Deep/Plan')), { to: 'Projects/Beta/Deep/Plan.md', status: 'note', ambiguous: false });
    assert.equal(resolve(wiki('beta/summary')).to, 'Projects/Beta/Summary.md');
    assert.equal(resolve(wiki('pha/Notes')).status, 'unresolved', 'a suffix must start at a segment boundary');
  });

  it('step 5: a target without a slash matches by note name, case-insensitively', () => {
    assert.deepEqual(resolve(wiki('Notes'), 'People/Ada Quill.md'), { to: 'Projects/Alpha/Notes.md', status: 'note', ambiguous: false });
    assert.equal(resolve(wiki('qr')).to, 'Docs/QR.md');
    assert.equal(resolve(wiki('ADA QUILL')).to, 'People/Ada Quill.md');
    assert.equal(resolve(wiki('Plan'), 'Home.md').ambiguous, true);
  });

  it('step 6: aliases are used only when no name matches and the target has no slash', () => {
    assert.deepEqual(resolve(wiki('Ada')), { to: 'People/Ada Quill.md', status: 'note', ambiguous: false });
    assert.equal(resolve(wiki('aq')).to, 'People/Ada Quill.md');
    assert.deepEqual(resolve(wiki('Home'), 'People/Bo Tarn.md'), { to: 'Home.md', status: 'note', ambiguous: false });
    assert.deepEqual(resolve(wiki('Summary'), 'Home.md'), { to: 'Projects/Beta/Summary.md', status: 'note', ambiguous: false });
    assert.equal(resolve(wiki('People/Ada')).status, 'unresolved');
    assert.equal(resolve(wiki('Welcome Page')).status, 'unresolved', 'titles do not resolve links');
  });

  it('step 7: several alias candidates are ambiguous and tie-broken', () => {
    assert.deepEqual(resolve(wiki('Shared Alias'), 'Home.md'), { to: 'People/Bo Tarn.md', status: 'note', ambiguous: true });
    assert.deepEqual(resolve(wiki('Shared Alias'), 'People/Ada Quill.md'), { to: 'People/Bo Tarn.md', status: 'note', ambiguous: true });
  });

  it('tie-break 1: a candidate in the same folder as the source wins', () => {
    assert.deepEqual(resolve(wiki('Plan'), 'Projects/Alpha/Notes.md'), { to: 'Projects/Alpha/Plan.md', status: 'note', ambiguous: true });
    assert.deepEqual(resolve(wiki('Plan'), 'Projects/Beta/Summary.md'), { to: 'Projects/Beta/Plan.md', status: 'note', ambiguous: true });
    assert.deepEqual(resolve(wiki('plan'), 'Projects/Beta/Deep/Plan.md').status, 'self');
  });

  it('tie-break 2: otherwise the candidate with the fewest path segments wins', () => {
    assert.deepEqual(resolve(wiki('Plan'), 'Home.md'), { to: 'Projects/Plan.md', status: 'note', ambiguous: true });
    assert.deepEqual(resolve(wiki('Plan'), 'People/Ada Quill.md'), { to: 'Projects/Plan.md', status: 'note', ambiguous: true });
  });

  it('tie-break 3 and 4: then the shortest id, then the smallest id by code point', () => {
    const r = new LinkResolver(
      [
        note('Start.md'),
        note('A/Long Folder Name/Topic.md'),
        note('A/B/Topic.md'),
        note('Z/Y/X/Topic.md'),
        note('X/b/Item.md'),
        note('X/a/Item.md'),
        note('X/B/Item.md'),
        note('Q/beta/Case.md'),
        note('Q/Zeta/Case.md'),
      ],
      new Set(),
    );
    assert.deepEqual(r.resolveLink(wiki('Topic'), 'Start.md'), { to: 'A/B/Topic.md', status: 'note', ambiguous: true });
    assert.deepEqual(r.resolveLink(wiki('Item'), 'Start.md'), { to: 'X/B/Item.md', status: 'note', ambiguous: true });
    assert.deepEqual(r.resolveLink(wiki('Case'), 'Start.md'), { to: 'Q/Zeta/Case.md', status: 'note', ambiguous: true }, 'code point order, not locale order');
    assert.deepEqual(r.resolveLink(wiki('B/Topic'), 'Start.md'), { to: 'A/B/Topic.md', status: 'note', ambiguous: false });
  });

  it('suffix candidates are tie-broken the same way', () => {
    const r = new LinkResolver(
      [note('Start.md'), note('One/Sub/Page.md'), note('Two/Deeper/Sub/Page.md'), note('Two/Deeper/Start Here.md')],
      new Set(),
    );
    assert.deepEqual(r.resolveLink(wiki('Sub/Page'), 'Start.md'), { to: 'One/Sub/Page.md', status: 'note', ambiguous: true });
    // Read from the folder of the source note, the path is exact.
    assert.deepEqual(r.resolveLink(wiki('Sub/Page'), 'Two/Deeper/Start Here.md'), { to: 'Two/Deeper/Sub/Page.md', status: 'note', ambiguous: false });
    // The answer for one source folder is not reused for another one.
    assert.deepEqual(r.resolveLink(wiki('Sub/Page'), 'Start.md'), { to: 'One/Sub/Page.md', status: 'note', ambiguous: true });
  });

  it('a wikilink with a path is read from the source folder before the suffix match', () => {
    const r = new LinkResolver(
      [note('A/Sub/Deep.md'), note('B/Sub/Deep.md'), note('B/Index.md'), note('Projects/X/Notes/Plan.md'), note('Projects/Y/Notes/Plan.md'), note('Projects/Y/Readme.md')],
      new Set(),
    );
    assert.deepEqual(r.resolveLink(wiki('Sub/Deep'), 'B/Index.md'), { to: 'B/Sub/Deep.md', status: 'note', ambiguous: false });
    assert.deepEqual(r.resolveLink(wiki('Notes/Plan'), 'Projects/Y/Readme.md'), { to: 'Projects/Y/Notes/Plan.md', status: 'note', ambiguous: false });
    // An exact vault path still wins over the source folder.
    const exact = new LinkResolver([note('Sub/Deep.md'), note('B/Sub/Deep.md'), note('B/Index.md')], new Set());
    assert.deepEqual(exact.resolveLink(wiki('Sub/Deep'), 'B/Index.md'), { to: 'Sub/Deep.md', status: 'note', ambiguous: false });
  });

  it('a tie between bare names goes to the folder nearest to the source', () => {
    const r = new LinkResolver(
      [note('Area/One/Docs/Plan.md'), note('Area/Two/Docs/Plan.md'), note('Area/Two/Work/Index.md'), note('Other/Index.md')],
      new Set(),
    );
    assert.deepEqual(r.resolveLink(wiki('Plan'), 'Area/Two/Work/Index.md'), { to: 'Area/Two/Docs/Plan.md', status: 'note', ambiguous: true });
    assert.deepEqual(r.resolveLink(wiki('Plan'), 'Other/Index.md'), { to: 'Area/One/Docs/Plan.md', status: 'note', ambiguous: true });
  });

  it('builds its tables in linear time when many notes share a name, an alias and a title', () => {
    const many = Array.from({ length: 20000 }, (_, i) => note(`F${i}/Same.md`, { aliases: ['Shared', 'shared'], title: 'Same Title' }));
    const started = Date.now();
    const r = new LinkResolver(many, new Set());
    assert.equal(r.resolveLink(wiki('Same'), 'F7/Same.md').to, 'F7/Same.md');
    assert.equal(/** @type {string[]} */ (r.byAlias.get('shared')).length, 20000);
    assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
  });

  it('step 8: an attachment path or basename gives status attachment', () => {
    assert.deepEqual(resolve(wiki('diagram.png', { embed: true })), { to: null, status: 'attachment', ambiguous: false });
    assert.deepEqual(resolve(wiki('assets/diagram.png')), { to: null, status: 'attachment', ambiguous: false });
    assert.equal(resolve(wiki('Diagram.PNG')).status, 'attachment');
    assert.equal(resolve(wiki('Org Chart.pdf'), 'Projects/Alpha/Notes.md').status, 'attachment');
    assert.equal(resolve(wiki('other.png')).status, 'unresolved');
  });

  it('step 8: everything else is unresolved', () => {
    assert.deepEqual(resolve(wiki('No Such Note')), { to: null, status: 'unresolved', ambiguous: false });
    assert.deepEqual(resolve(wiki('Nope/Plan')), { to: null, status: 'unresolved', ambiguous: false });
    assert.deepEqual(resolve(md('missing/file.md')), { to: null, status: 'unresolved', ambiguous: false });
  });

  it('a link that resolves to its own note has status self', () => {
    assert.deepEqual(resolve(wiki('Home'), 'Home.md'), { to: 'Home.md', status: 'self', ambiguous: false });
    assert.equal(resolve(wiki('Projects/Alpha/Notes'), 'Projects/Alpha/Notes.md').status, 'self');
    assert.equal(resolve(md('Notes.md'), 'Projects/Alpha/Notes.md').status, 'self');
    assert.equal(resolve(wiki('Ada'), 'People/Ada Quill.md').status, 'self');
    const own = resolve(wiki('Plan'), 'Projects/Alpha/Plan.md');
    assert.equal(own.status, 'self');
    assert.equal(own.to, 'Projects/Alpha/Plan.md');
  });

  it('ignores heading, block, alias and embed when resolving', () => {
    assert.equal(resolve(wiki('Planning', { heading: 'No Such Heading' })).to, 'Planning.md');
    assert.equal(resolve(wiki('Planning', { block: 'nope' })).status, 'note');
    assert.equal(resolve(wiki('Planning', { alias: 'shown', embed: true })).to, 'Planning.md');
  });
});

describe('LinkResolver.resolveRef (section 7.2)', () => {
  it('matches an exact id, with or without the extension', () => {
    assert.equal(resolver.resolveRef('Projects/Alpha/Plan.md'), 'Projects/Alpha/Plan.md');
    assert.equal(resolver.resolveRef('Projects/Alpha/Plan'), 'Projects/Alpha/Plan.md');
    assert.equal(resolver.resolveRef('Home.md'), 'Home.md');
    assert.equal(resolver.resolveRef('Docs/Node.js Notes'), 'Docs/Node.js Notes.md');
  });

  it('cleans the reference: whitespace, wikilink wrapper, alias, heading, slashes', () => {
    assert.equal(resolver.resolveRef('  Planning  '), 'Planning.md');
    assert.equal(resolver.resolveRef('[[Planning]]'), 'Planning.md');
    assert.equal(resolver.resolveRef('[[Projects/Plan|the plan]]'), 'Projects/Plan.md');
    assert.equal(resolver.resolveRef('[[Planning#Some Heading]]'), 'Planning.md');
    assert.equal(resolver.resolveRef('Planning#Heading'), 'Planning.md');
    assert.equal(resolver.resolveRef('Planning|alias'), 'Planning.md');
    assert.equal(resolver.resolveRef('Projects\\Alpha\\Notes.md'), 'Projects/Alpha/Notes.md');
    assert.equal(resolver.resolveRef('/Home.md'), 'Home.md');
    assert.equal(resolver.resolveRef('./Home'), 'Home.md');
    assert.equal(resolver.resolveRef('/Projects/Plan'), 'Projects/Plan.md');
  });

  it('matches a path by key before anything else', () => {
    assert.equal(resolver.resolveRef('projects/plan'), 'Projects/Plan.md');
    assert.equal(resolver.resolveRef('PROJECTS/ALPHA/PLAN.MD'), 'Projects/Alpha/Plan.md');
    assert.equal(resolver.resolveRef('docs/café menu'), 'Docs/Café Menu.md');
    assert.equal(resolver.resolveRef('planning'), 'Planning.md');
  });

  it('matches by path suffix when the reference contains a slash', () => {
    assert.equal(resolver.resolveRef('Alpha/Plan'), 'Projects/Alpha/Plan.md');
    assert.equal(resolver.resolveRef('deep/plan'), 'Projects/Beta/Deep/Plan.md');
    assert.equal(resolver.resolveRef('Beta/Summary.md'), 'Projects/Beta/Summary.md');
  });

  it('matches by name, then alias, then title', () => {
    assert.equal(resolver.resolveRef('notes'), 'Projects/Alpha/Notes.md');
    assert.equal(resolver.resolveRef('Ada Quill'), 'People/Ada Quill.md');
    assert.equal(resolver.resolveRef('Ada'), 'People/Ada Quill.md');
    assert.equal(resolver.resolveRef('aq'), 'People/Ada Quill.md');
    assert.equal(resolver.resolveRef('Quarterly Review'), 'Docs/QR.md');
    assert.equal(resolver.resolveRef('operations handbook'), 'Areas/Ops.md');
    assert.equal(resolver.resolveRef('Welcome Page'), 'Home.md');
  });

  it('lets the first step with candidates decide', () => {
    assert.equal(resolver.resolveRef('Home'), 'Home.md', 'a name beats an alias');
    assert.equal(resolver.resolveRef('Summary'), 'Projects/Beta/Summary.md', 'a name beats an alias');
    assert.equal(resolver.resolveRef('Projects/Plan'), 'Projects/Plan.md', 'an exact path beats a suffix');
  });

  it('throws AMBIGUOUS_NOTE with sorted candidates and no tie-break', async () => {
    const byName = await expectCode(() => resolver.resolveRef('Plan'), 'AMBIGUOUS_NOTE');
    assert.deepEqual(byName.details.candidates, [
      'Projects/Alpha/Plan.md',
      'Projects/Beta/Deep/Plan.md',
      'Projects/Beta/Plan.md',
      'Projects/Plan.md',
    ]);
    const byAlias = await expectCode(() => resolver.resolveRef('Shared Alias'), 'AMBIGUOUS_NOTE');
    assert.deepEqual(byAlias.details.candidates, ['People/Bo Tarn.md', 'People/Cy Wren.md']);
    const byTitle = await expectCode(() => resolver.resolveRef('Twin Title'), 'AMBIGUOUS_NOTE');
    assert.deepEqual(byTitle.details.candidates, ['Twins/One.md', 'Twins/Two.md']);
    const bySuffix = await expectCode(
      () => new LinkResolver([note('A/Sub/Page.md'), note('B/Sub/Page.md')], new Set()).resolveRef('Sub/Page'),
      'AMBIGUOUS_NOTE',
    );
    assert.deepEqual(bySuffix.details.candidates, ['A/Sub/Page.md', 'B/Sub/Page.md']);
  });

  it('lists at most 10 candidates', async () => {
    const many = Array.from({ length: 14 }, (_, i) => note(`Folder ${String(i).padStart(2, '0')}/Same.md`));
    const error = await expectCode(() => new LinkResolver(many, new Set()).resolveRef('Same'), 'AMBIGUOUS_NOTE');
    assert.equal(error.details.candidates.length, 10);
    assert.deepEqual(error.details.candidates, [...error.details.candidates].sort());
    for (const id of error.details.candidates) assert.ok(many.some((n) => n.id === id));
  });

  it('rejects traversal, NUL and overlong references with INVALID_PATH', async () => {
    for (const ref of ['../Home', '../../etc/passwd', 'Projects/../Home', 'Projects/Alpha/../../Home.md', '..', '..\\Home', 'Home\u0000.md', 'x'.repeat(513)]) {
      await expectCode(() => resolver.resolveRef(ref), 'INVALID_PATH');
    }
  });

  it('turns an absolute path into a plain miss', async () => {
    for (const ref of ['/etc/passwd', '/etc/hosts.md', '/var/data/vault/Nope.md']) {
      await expectCode(() => resolver.resolveRef(ref), 'NOTE_NOT_FOUND');
    }
  });

  it('throws NOTE_NOT_FOUND with suggestions sorted by name length difference, then id', async () => {
    const error = await expectCode(() => resolver.resolveRef('Pla'), 'NOTE_NOT_FOUND');
    assert.deepEqual(error.details.suggestions, [
      'Projects/Alpha/Plan.md',
      'Projects/Beta/Deep/Plan.md',
      'Projects/Beta/Plan.md',
      'Projects/Plan.md',
      'Planning.md',
    ]);
    const contained = await expectCode(() => resolver.resolveRef('Home Page Draft'), 'NOTE_NOT_FOUND');
    assert.deepEqual(contained.details.suggestions, ['Areas/Ops.md', 'Home.md'], 'an alias that the reference contains counts too');
    const none = await expectCode(() => resolver.resolveRef('zzzz qqqq'), 'NOTE_NOT_FOUND');
    assert.deepEqual(none.details.suggestions ?? [], []);
  });

  it('does not match attachments', async () => {
    await expectCode(() => resolver.resolveRef('diagram.png'), 'NOTE_NOT_FOUND');
    await expectCode(() => resolver.resolveRef('assets/diagram.png'), 'NOTE_NOT_FOUND');
  });

  it('keeps error details free of anything but ids', async () => {
    const error = await expectCode(() => resolver.resolveRef('Plan'), 'AMBIGUOUS_NOTE');
    assert.doesNotThrow(() => JSON.stringify(error.details));
    for (const id of error.details.candidates) assert.ok(!id.startsWith('/'));
  });
});

describe('LinkResolver.suggest', () => {
  it('returns up to max ids whose name contains the reference or is contained in it', () => {
    assert.deepEqual(resolver.suggest('Pla'), [
      'Projects/Alpha/Plan.md',
      'Projects/Beta/Deep/Plan.md',
      'Projects/Beta/Plan.md',
      'Projects/Plan.md',
      'Planning.md',
    ]);
    assert.deepEqual(resolver.suggest('Pla', 2), ['Projects/Alpha/Plan.md', 'Projects/Beta/Deep/Plan.md']);
    assert.deepEqual(resolver.suggest('ada quill and friends'), ['People/Ada Quill.md']);
    assert.deepEqual(resolver.suggest('zzzz qqqq'), []);
  });

  it('is case-insensitive', () => {
    assert.deepEqual(resolver.suggest('QUILL'), ['People/Ada Quill.md']);
  });
});

describe('LinkResolver.resolveRef: names with # or |, and strict mode', () => {
  const r = new LinkResolver(
    [
      note('C.md'),
      note('C# Notes.md'),
      note('Issue.md'),
      note('Tracker.md', { title: 'Issue #42 fix' }),
      note('Q4.md'),
      note('Plan.md', { title: 'Q4 | Planning' }),
      note('Clippings/Web Article.md', { aliases: ['Inbox', 'Daily Log'], title: 'Todo' }),
      note('Real/Inbox Zero.md'),
    ],
    new Set(),
  );

  it('tries the whole reference before it cuts at # or |', () => {
    assert.equal(r.resolveRef('C# Notes'), 'C# Notes.md');
    assert.equal(r.resolveRef('[[C# Notes]]'), 'C# Notes.md');
    assert.equal(r.resolveRef('Issue #42 fix'), 'Tracker.md');
    assert.equal(r.resolveRef('Q4 | Planning'), 'Plan.md');
  });

  it('still reads a link with a heading or an alias part', () => {
    assert.equal(r.resolveRef('[[C#Heading]]'), 'C.md');
    assert.equal(r.resolveRef('Issue#Part'), 'Issue.md');
    assert.equal(r.resolveRef('[[Q4|shown text]]'), 'Q4.md');
    assert.equal(r.resolveRef('C# Notes#Section'), 'C.md', 'no note is named "C# Notes#Section", so the link cut applies');
  });

  it('strict mode accepts a path or a unique file name only', async () => {
    assert.equal(r.resolveRef('Clippings/Web Article.md', { strict: true }), 'Clippings/Web Article.md');
    assert.equal(r.resolveRef('Web Article', { strict: true }), 'Clippings/Web Article.md');
    assert.equal(r.resolveRef('[[Web Article]]', { strict: true }), 'Clippings/Web Article.md');
    assert.equal(r.resolveRef('C# Notes', { strict: true }), 'C# Notes.md');
    for (const ref of ['Inbox', 'Daily Log', 'Todo', 'Issue #42 fix']) {
      const err = await expectCode(() => r.resolveRef(ref, { strict: true }), 'NOTE_NOT_FOUND');
      assert.match(err.message, /alias or a title/);
      assert.ok(Array.isArray(err.details.suggestions) && err.details.suggestions.length === 1, ref);
    }
    // No link cut for a plain write target: "Issue #42 fix" is not the note "Issue".
    await expectCode(() => r.resolveRef('Issue#Part', { strict: true }), 'NOTE_NOT_FOUND');
    await expectCode(() => r.resolveRef('[[Issue #42 fix]]', { strict: true }), 'NOTE_NOT_FOUND');
    assert.equal(r.resolveRef('[[Issue#Part]]', { strict: true }), 'Issue.md');
    // The same references still work for reading.
    assert.equal(r.resolveRef('Inbox'), 'Clippings/Web Article.md');
    assert.equal(r.resolveRef('Todo'), 'Clippings/Web Article.md');
  });
});
