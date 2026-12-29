// Documents: their Markdown, and suggestions, with no server.
//   node --test test/documents.test.js
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { Fragment, Slice } from 'prosemirror-model';
import { Transform } from 'prosemirror-transform';
import { fromMarkdown, toMarkdown } from '../src/document-markdown.js';
import { safeUrl, schema } from '../src/document-schema.js';
import {
  idParts, newId, onlySuggests, settle, suggestBlock, suggestBreak, suggestDelete, suggestFormat, suggestReplace, suggestions, withoutSuggestions,
} from '../src/document-suggest.js';
import { renderMarkdown } from '../src/markdown.js';

const { nodes: N, marks: M } = schema;
const ANN = 1, BOB = 2;
const words = (s) => new Slice(Fragment.from(schema.text(s)), 0, 0);
const md = (doc) => toMarkdown(doc).trim();
/** Where `needle` is in a document. */
function at(doc, needle) {
  let found = null;
  doc.descendants((n, pos) => { const i = found == null && n.isText ? n.text.indexOf(needle) : -1; if (i >= 0) found = pos + i; });
  assert.notEqual(found, null, `"${needle}" is in the document`);
  return [found, found + needle.length];
}
const accept = (doc) => settle(new Transform(doc), () => 'accept').doc;

test('Markdown survives being a document: the guide reads the same after', () => {
  // The HTML of a note, but for whether a link is in bold or bold in a link when both cover the same words.
  const html = (s) => renderMarkdown(s).replace(/\s+/g, ' ').replace(/> </g, '><').replace(/ <\//g, '</').replace(/<\/?(strong|a)\b[^>]*>/g, '');
  for (const file of readdirSync(new URL('../guide/', import.meta.url))) {
    const source = readFileSync(new URL(`../guide/${file}`, import.meta.url), 'utf8');
    const doc = fromMarkdown(source);
    doc.check();
    const again = toMarkdown(doc);
    assert.equal(html(again), html(source), file);
    assert.equal(toMarkdown(fromMarkdown(again)), again, `${file} settles`);
  }
});

test('Markdown the editor has no shape for is kept as written', () => {
  const source = `---
title: A plan
tags: [a, b]
---
> [!warning] Careful
>
> See [[Other page|this_one]] and ![[chart.png|400]]

- [ ] open
- [x] done
  - nested

Text with <kbd>K</kbd>, a_b_c, \\*stars\\*, ==marked== and a note[^1].\\
Next line

| a | b |
| --- | :---: |
| x\\|y | p<br>q |

[^1]: The note

<details><summary>More</summary>hidden</details>
`;
  assert.equal(toMarkdown(fromMarkdown(source)), source);
  assert.equal(md(fromMarkdown('')), '');
});

test('text that looks like Markdown stays text', () => {
  for (const s of ['# not a heading', '- not a list', '1. not a list', '> no', '*a* _b_ `c` ~~d~~ ==e==', '<b>x</b>', '[a](b)', '&lt;', '\\*', '---', '+ x', '===', '[[a_b]] _c_']) {
    const doc = N.doc.create(null, N.paragraph.create(null, schema.text(s)));
    assert.ok(fromMarkdown(toMarkdown(doc)).eq(doc), `${s} → ${toMarkdown(doc)}`);
  }
});

test('an address that could run script goes nowhere', () => {
  for (const bad of ['javascript:alert(1)', ' JavaScript:alert(1)', 'data:text/html,x', 'vbscript:x', 'java\nscript:x']) assert.equal(safeUrl(bad), '', bad);
  for (const good of ['https://a.example/x?y=1', 'mailto:a@b.c', '/pages/x', '#top', '../x.md', 'x.md', 'notes/x.md']) assert.equal(safeUrl(good), good);
});

test('replacing, deleting and adding words: kept beside the text until decided', () => {
  const doc = fromMarkdown('The quick brown fox.');
  const tr = new Transform(doc);
  suggestReplace(tr, ...at(doc, 'quick'), words('slow'), ANN);
  assert.equal(tr.doc.textContent, 'The quickslow brown fox.');
  assert.equal(md(withoutSuggestions(tr.doc)), 'The quick brown fox.');
  assert.equal(md(accept(tr.doc)), 'The slow brown fox.');
  const [s, ...none] = suggestions(tr.doc);
  assert.deepEqual([s.by, s.added, s.removed, none], [ANN, 'slow', 'quick', []]);
  // Typing on carries the same suggestion on; taking one's own words back takes them out at once.
  suggestReplace(tr, at(tr.doc, 'slow')[1], at(tr.doc, 'slow')[1], words('er'), ANN);
  assert.deepEqual(suggestions(tr.doc).map((x) => x.added), ['slower']);
  suggestDelete(tr, ...at(tr.doc, 'slower'), ANN);
  assert.equal(tr.doc.textContent, 'The quick brown fox.');
  // Someone else's change beside it is their own.
  suggestReplace(tr, at(tr.doc, 'quick')[1], at(tr.doc, 'quick')[1], words('est'), BOB);
  assert.deepEqual(suggestions(tr.doc).map((x) => [x.by, x.added, x.removed]), [[ANN, '', 'quick'], [BOB, 'est', '']]);
});

test('breaks, joins, whole blocks, formatting and headings', () => {
  const doc = fromMarkdown('# Title\n\nOne two\n\n- a\n- b\n\nLast **bold** line');
  const change = (fn) => { const tr = new Transform(doc); fn(tr); tr.doc.check(); assert.ok(onlySuggests(doc, tr.doc, ANN)); assert.ok(withoutSuggestions(tr.doc).eq(doc)); return md(accept(tr.doc)); };
  assert.equal(change((tr) => suggestBreak(tr, at(doc, ' two')[0], ANN)), '# Title\n\nOne\n\ntwo\n\n- a\n- b\n\nLast **bold** line');
  assert.equal(change((tr) => suggestBreak(tr, at(doc, 'a')[1], ANN)), '# Title\n\nOne two\n\n- a\n- \n- b\n\nLast **bold** line'.replace('- \n', '-\n'));
  assert.equal(change((tr) => suggestDelete(tr, at(doc, 'le')[1], at(doc, 'two')[0], ANN)), '# Titletwo\n\n- a\n- b\n\nLast **bold** line');
  assert.equal(change((tr) => suggestDelete(tr, at(doc, 'One')[1], at(doc, 'bold')[0], ANN)), '# Title\n\nOne**bold** line');
  assert.equal(change((tr) => suggestFormat(tr, ...at(doc, 'two'), M.em.create(), true, ANN)), '# Title\n\nOne _two_\n\n- a\n- b\n\nLast **bold** line');
  assert.equal(change((tr) => suggestFormat(tr, ...at(doc, 'bold'), M.strong.create(), false, ANN)), '# Title\n\nOne two\n\n- a\n- b\n\nLast bold line');
  assert.equal(change((tr) => suggestBlock(tr, 0, N.heading, { level: 3 }, ANN)), '### Title\n\nOne two\n\n- a\n- b\n\nLast **bold** line');
  const pasted = new Slice(fromMarkdown('## New\n\n- x').content, 0, 0);
  assert.equal(change((tr) => suggestReplace(tr, at(doc, 'two')[1], at(doc, 'two')[1], pasted, ANN)), '# Title\n\nOne two\n\n## New\n\n- x\n\n- a\n- b\n\nLast **bold** line'.replace('- a\n- b', '* a\n* b'));
  // Undone by hand, nothing is left to decide.
  const tr = new Transform(doc);
  for (const add of [true, false]) suggestFormat(tr, ...at(doc, 'two'), M.em.create(), add, ANN);
  for (const level of [2, 1]) suggestBlock(tr, 0, N.heading, { level }, ANN);
  assert.ok(tr.doc.eq(doc));
});

test('the rule for people who suggest: nothing else of the document changes', () => {
  const doc = fromMarkdown('One two three\n\nFour');
  const tr = new Transform(doc);
  suggestReplace(tr, ...at(doc, 'two'), words('2'), BOB);
  const before = tr.doc;
  const refused = (fn) => { const t = new Transform(before); fn(t); return !onlySuggests(before, t.doc, ANN); };
  assert.ok(refused((t) => t.delete(1, 4)), 'a plain deletion');
  assert.ok(refused((t) => t.insert(1, schema.text('x'))), 'a plain insertion');
  assert.ok(refused((t) => t.addMark(1, 4, M.strong.create())), 'plain formatting');
  assert.ok(refused((t) => t.insert(1, schema.text('x', [M.ins.create({ id: newId(BOB) })]))), 'a suggestion in someone else\'s name');
  assert.ok(refused((t) => settle(t, () => 'accept')), 'accepting someone else\'s');
  assert.ok(refused((t) => settle(t, () => 'reject')), 'rejecting someone else\'s');
  assert.ok(refused((t) => t.setDocAttribute('front', 'x')), 'the frontmatter');
  assert.ok(refused((t) => t.setNodeMarkup(0, N.heading, { level: 1 })), 'a heading');
  assert.ok(!refused((t) => suggestDelete(t, 1, 4, ANN)));
  assert.ok(!refused((t) => t.addMark(1, 4, M.cmt.create({ id: 7 }))), 'a comment\'s place');
});

test('any mix of suggestions: rejecting gives the original back, and each person can only suggest', () => {
  let seed = 7;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const source = '# Head line\n\nAlpha **beta** gamma [delta](https://x.example).\n\n- one\n- two words\n  - deep\n\n1. first\n\n> quoted text\n\n```\ncode\n```\n\n| a | b |\n| --- | --- |\n| c | d |\n\n---\n\nEnd of it';
  for (let round = 0; round < 250; round++) {
    const original = fromMarkdown(source);
    let doc = original;
    const log = [];
    for (let i = 0; i < 12; i++) {
      const who = 1 + rand(3), size = doc.content.size, before = doc;
      let a = rand(size), b = Math.min(size, a + rand(rand(4) ? 9 : 60));
      const near = (p) => { for (let q = p; q <= size; q++) if (doc.resolve(q).parent.isTextblock) return q; for (let q = p; ; q--) if (doc.resolve(q).parent.isTextblock) return q; };
      a = near(a); b = Math.max(a, near(b));
      const tr = new Transform(doc), kind = rand(7);
      log.push([who, kind, a, b]);
      try {
        if (kind === 0) suggestReplace(tr, a, b, words('new'), who);
        else if (kind === 1) suggestDelete(tr, a, b, who);
        else if (kind === 2) suggestBreak(tr, a, who);
        else if (kind === 3) suggestFormat(tr, a, b, M.strong.create(), !!rand(2), who);
        else if (kind === 4) suggestBlock(tr, doc.resolve(a).before(), rand(2) ? N.paragraph : N.heading, null, who);
        else if (kind === 5) suggestReplace(tr, a, b, new Slice(fromMarkdown('x\n\ny').content, 1, 1), who);
        else suggestReplace(tr, a, a, new Slice(fromMarkdown('# h\n\n- i').content, 0, 0), who);
        doc = tr.doc;
        doc.check();
        assert.ok(onlySuggests(before, doc, who), 'only suggests');
        accept(doc).check();
        const one = suggestions(doc)[0];
        if (one) for (const d of ['accept', 'reject']) settle(new Transform(doc), (m) => (m.attrs.id === one.id ? d : null)).doc.check();
      } catch (e) { e.message += ` (round ${round}: ${JSON.stringify(log)})`; throw e; }
    }
    assert.ok(withoutSuggestions(doc).eq(original), `round ${round}: ${JSON.stringify(log)}\n${md(withoutSuggestions(doc))}`);
  }
});

test('an id says whose a suggestion is', () => {
  assert.deepEqual(idParts(newId(12, 1700000000000)), { by: 12, at: 1700000000000 });
  assert.equal(idParts('nonsense'), null);
});
