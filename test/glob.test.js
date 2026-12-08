// @ts-check
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { globToRegExp, createIgnore } from '../src/util/glob.js';

describe('globToRegExp', () => {
  it('returns an anchored, case-insensitive RegExp', () => {
    const re = globToRegExp('Notes/Plan.md');
    assert.ok(re instanceof RegExp);
    assert.ok(re.flags.includes('i'));
    assert.ok(re.test('Notes/Plan.md'));
    assert.ok(re.test('notes/PLAN.MD'));
    assert.ok(!re.test('Notes/Plan.md.bak'));
    assert.ok(!re.test('Notes/Plan.mdx'));
    assert.ok(!re.test('Other/Notes/Plan.md'));
    assert.ok(!re.test('XNotes/Plan.md'));
  });

  it('lets * match within one segment only', () => {
    const re = globToRegExp('Notes/*.md');
    assert.ok(re.test('Notes/a.md'));
    assert.ok(re.test('Notes/.md'));
    assert.ok(re.test('Notes/a b c.md'));
    assert.ok(!re.test('Notes/sub/a.md'));
    assert.ok(!re.test('Notes/a.txt'));
    const middle = globToRegExp('Notes/*/Plan.md');
    assert.ok(middle.test('Notes/x/Plan.md'));
    assert.ok(!middle.test('Notes/x/y/Plan.md'));
    assert.ok(!middle.test('Notes/Plan.md'));
    const partial = globToRegExp('Logs/2031-*-01.md');
    assert.ok(partial.test('Logs/2031-03-01.md'));
    assert.ok(!partial.test('Logs/2031-03-02.md'));
  });

  it('lets ** match across segments', () => {
    const tail = globToRegExp('Notes/**');
    assert.ok(tail.test('Notes/a.md'));
    assert.ok(tail.test('Notes/a/b/c.md'));
    assert.ok(!tail.test('Other/a.md'));
    assert.ok(!tail.test('NotesX/a.md'));
    const middle = globToRegExp('Notes/**/Plan.md');
    assert.ok(middle.test('Notes/a/Plan.md'));
    assert.ok(middle.test('Notes/a/b/c/Plan.md'));
    assert.ok(!middle.test('Notes/a/Other.md'));
    const lead = globToRegExp('**/Drafts/*.md');
    assert.ok(lead.test('a/Drafts/x.md'));
    assert.ok(lead.test('a/b/Drafts/x.md'));
    assert.ok(!lead.test('a/Drafts/sub/x.md'));
  });

  it('lets ? match exactly one character that is not a slash', () => {
    const re = globToRegExp('Notes/?.md');
    assert.ok(re.test('Notes/a.md'));
    assert.ok(!re.test('Notes/ab.md'));
    assert.ok(!re.test('Notes/.md'));
    assert.ok(!globToRegExp('Notes?a.md').test('Notes/a.md'));
    assert.ok(globToRegExp('Notes?a.md').test('Notes-a.md'));
  });

  it('treats every other character literally', () => {
    const literal = 'Dir/a.b+c(1)[x]{y}^$|.md';
    const re = globToRegExp(literal);
    assert.ok(re.test(literal));
    assert.ok(!re.test('Dir/aXb+c(1)[x]{y}^$|.md'));
    assert.ok(!re.test('Dir/a.bbc(1)[x]{y}^$|.md'));
    assert.ok(!globToRegExp('Dir/[ab].md').test('Dir/a.md'));
    assert.ok(!globToRegExp('Dir/{a,b}.md').test('Dir/a.md'));
    assert.ok(!globToRegExp('Dir/a+.md').test('Dir/aa.md'));
  });
});

describe('createIgnore: built-in rules', () => {
  const ignore = createIgnore([]);

  it('ignores any path with a segment that starts with a dot', () => {
    assert.equal(ignore('.obsidian', true), true);
    assert.equal(ignore('.obsidian/app.json', false), true);
    assert.equal(ignore('.git/HEAD', false), true);
    assert.equal(ignore('.trash/Deleted.md', false), true);
    assert.equal(ignore('Notes/.hidden/Secret.md', false), true);
    assert.equal(ignore('Notes/.hidden', true), true);
    assert.equal(ignore('.hidden.md', false), true);
    assert.equal(ignore('Notes/.Plan.md.vgm-123-abcdef.tmp', false), true);
  });

  it('ignores node_modules at any depth', () => {
    assert.equal(ignore('node_modules', true), true);
    assert.equal(ignore('node_modules/pkg/README.md', false), true);
    assert.equal(ignore('tools/node_modules/pkg/README.md', false), true);
  });

  it('does not ignore ordinary paths', () => {
    assert.equal(ignore('Home.md', false), false);
    assert.equal(ignore('Projects', true), false);
    assert.equal(ignore('Projects/Tide Clock.md', false), false);
    assert.equal(ignore('Reference/Node.js Notes.md', false), false);
    assert.equal(ignore('Notes/file.with.dots.md', false), false);
    assert.equal(ignore('Notes/trailing.dot./x.md', false), false);
    assert.equal(ignore('my_node_modules/x.md', false), false);
    assert.equal(ignore('node_modules_old/x.md', false), false);
  });
});

describe('createIgnore: user globs', () => {
  it('matches a pattern without a slash against the basename at any depth', () => {
    const ignore = createIgnore(['*.excalidraw.md']);
    assert.equal(ignore('drawing.excalidraw.md', false), true);
    assert.equal(ignore('a/b/c/drawing.excalidraw.md', false), true);
    assert.equal(ignore('a/b/c/drawing.md', false), false);
    const exact = createIgnore(['Scratch.md']);
    assert.equal(exact('Scratch.md', false), true);
    assert.equal(exact('Deep/Down/Scratch.md', false), true);
    assert.equal(exact('Deep/Down/Not Scratch.md', false), false);
  });

  it('treats a trailing slash as the directory and everything in it', () => {
    const ignore = createIgnore(['Templates/']);
    assert.equal(ignore('Templates', true), true);
    assert.equal(ignore('Templates/Meeting Template.md', false), true);
    assert.equal(ignore('Templates/Sub/Deep.md', false), true);
    assert.equal(ignore('Templates.md', false), false);
    assert.equal(ignore('Templates Extra/Note.md', false), false);
    assert.equal(ignore('Home.md', false), false);
  });

  it('treats Dir/** like Dir/', () => {
    const ignore = createIgnore(['Templates/**']);
    assert.equal(ignore('Templates/Meeting Template.md', false), true);
    assert.equal(ignore('Templates/Sub/Deep.md', false), true);
    assert.equal(ignore('Templates Extra/Note.md', false), false);
    assert.equal(ignore('Projects/Tide Clock.md', false), false);
  });

  it('anchors a pattern that contains a slash at the vault root', () => {
    const ignore = createIgnore(['Projects/Archive/**']);
    assert.equal(ignore('Projects/Archive/Tide Clock.md', false), true);
    assert.equal(ignore('Projects/Tide Clock.md', false), false);
    assert.equal(ignore('Old/Projects/Archive/Tide Clock.md', false), false);
  });

  it('is case-insensitive', () => {
    const ignore = createIgnore(['templates/**', '*.DRAFT.md']);
    assert.equal(ignore('Templates/Meeting Template.md', false), true);
    assert.equal(ignore('TEMPLATES/x.md', false), true);
    assert.equal(ignore('Notes/idea.draft.md', false), true);
    assert.equal(ignore('Notes/idea.Draft.MD', false), true);
  });

  it('combines several globs with the built-in rules', () => {
    const ignore = createIgnore(['Daily/2031-03-0?.md', 'Island/']);
    assert.equal(ignore('Daily/2031-03-01.md', false), true);
    assert.equal(ignore('Daily/2031-03-02.md', false), true);
    assert.equal(ignore('Daily/2031-03-10.md', false), false);
    assert.equal(ignore('Island/Isolated A.md', false), true);
    assert.equal(ignore('.obsidian/app.json', false), true);
    assert.equal(ignore('Home.md', false), false);
  });

  it('ignores a file below an ignored folder even when asked about the file directly', () => {
    const ignore = createIgnore(['Private/']);
    assert.equal(ignore('Private/Deep/Deeper/Note.md', false), true);
    assert.equal(ignore('Private/Deep', true), true);
  });
});
