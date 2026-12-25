import assert from 'node:assert/strict';
import { test } from 'node:test';

import { createResolver, rewriteLinks } from '../shared/links.js';
import { parseHeadings, parseLinks, parseNote, splitFrontmatter } from '../shared/parse.js';
import { searchNotes } from '../shared/search.js';

test('extracts wiki and markdown links but not code or web links', () => {
  const text = [
    '[[One]] ![[pic.png|200]] [[Two#Part|two]] [[#here]]',
    '`[[no]]` [x](My%20Note.md#h) [y](https://a.b/c.md) [z](<a b.md>)',
    '| [[Cell\\|c]] |',
    '```',
    '[[fenced]] #nope',
    '```',
  ].join('\n');
  const links = parseLinks(text);
  assert.deepEqual(
    links.map(l => l.target),
    ['One', 'pic.png', 'Two', 'My Note.md', 'a b.md', 'Cell'],
  );
  assert.deepEqual(
    links.map(l => text.slice(l.start, l.end)),
    ['One', 'pic.png', 'Two', 'My%20Note.md', 'a b.md', 'Cell'],
  );
});

test('collects tags from text and frontmatter', () => {
  const { tags, aliases } = parseNote(
    '---\ntags: [a, "b"]\naliases:\n  - Other\n---\n# Title\n#work/x #123 `#code` a#b (#c)',
  );
  assert.deepEqual(tags.sort(), ['a', 'b', 'c', 'work/x']);
  assert.deepEqual(aliases, ['Other']);
});

test('frontmatter keeps the body offset and ignores a plain rule', () => {
  assert.equal(splitFrontmatter('---\na: 1\n---\nhi').body, 'hi');
  assert.equal(splitFrontmatter('text\n---\nmore').raw, '');
});

test('headings skip code blocks', () => {
  assert.deepEqual(
    parseHeadings('# A\n```\n# no\n```\n## B ##').map(h => [h.level, h.text, h.line]),
    [[1, 'A', 0], [2, 'B', 4]],
  );
});

test('resolves links the way Obsidian does', () => {
  const r = createResolver(['a/Note.md', 'b/Note.md', 'b/x.md', 'v1.2.md', 'img/p.png', 'Café.md']);
  assert.equal(r.resolve('note', 'b/x.md'), 'b/Note.md');
  assert.equal(r.resolve('a/Note', 'b/x.md'), 'a/Note.md');
  assert.equal(r.resolve('v1.2', 'b/x.md'), 'v1.2.md');
  assert.equal(r.resolve('p.png', 'b/x.md'), 'img/p.png');
  assert.equal(r.resolve('../a/Note.md', 'b/x.md', 'md'), 'a/Note.md');
  assert.equal(r.resolve('../../etc', 'b/x.md', 'md'), null);
  assert.equal(r.resolve('Cafe\u0301', 'b/x.md'), 'Café.md');
  assert.equal(r.resolve('missing', 'b/x.md'), null);
});

test('rewrites only links that a move breaks', () => {
  const before = createResolver(['A.md', 'B.md', 'pic.png']);
  const after = createResolver(['A.md', 'sub/C d.md', 'pic.png']);
  const relocate = p => (p === 'B.md' ? 'sub/C d.md' : p);
  assert.equal(
    rewriteLinks('[[B|b]] [[B#h]] [b](B.md) [[A]] ![[pic.png]]', {
      oldSource: 'A.md', newSource: 'A.md', before, after, relocate,
    }),
    '[[C d|b]] [[C d#h]] [b](sub/C%20d.md) [[A]] ![[pic.png]]',
  );
});

test('search supports phrases, tags, paths and exclusion', () => {
  const notes = [
    { path: 'w/Plan.md', content: 'big red bus', tags: ['work/now'] },
    { path: 'Bus.md', content: 'timetable', tags: [] },
  ];
  const run = q => searchNotes(notes, q).map(r => r.path);
  assert.deepEqual(run('bus'), ['Bus.md', 'w/Plan.md']);
  assert.deepEqual(run('"red bus"'), ['w/Plan.md']);
  assert.deepEqual(run('#work'), ['w/Plan.md']);
  assert.deepEqual(run('bus -path:w/'), ['Bus.md']);
  assert.deepEqual(run(''), []);
});

test('keeps relative markdown links relative when their note moves', () => {
  const before = createResolver(['A.md', 'sub/B.md']);
  const after = createResolver(['sub/A.md', 'sub/B.md']);
  assert.equal(
    rewriteLinks('[b](sub/B.md) [[B]]', {
      oldSource: 'A.md', newSource: 'sub/A.md', before, after,
      relocate: p => (p === 'A.md' ? 'sub/A.md' : p),
    }),
    '[b](B.md) [[B]]',
  );
});
