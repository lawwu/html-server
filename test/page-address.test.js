// Where a page opens for each reader, and what the kinds are called.
//   node --test test/page-address.test.js
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KINDS, NAMED_KINDS, editingAddress, editorAsked, kindLabel, openingAddress } from '../public/page-address.js';
import { PAGE_KINDS } from '../src/config.js';

const page = (kind, visibility = 'private', more = {}) => ({ slug: 'plans/Q3 plan.md', url: '/plans/Q3%20plan.md', kind, visibility, ...more });
const REVIEW = '/review/plans/Q3%20plan.md', share_url = '/v/abc';

test('a page opens at its own address when it is public or the browser has a session', () => {
  for (const kind of PAGE_KINDS) {
    for (const [p, session] of [[page(kind, 'public', { share_url }), ''], [page(kind, 'private', { share_url }), 'ann'], [page(kind, 'team'), 'ann']]) {
      assert.equal(openingAddress(p, { session }), p.url);
      assert.equal(openingAddress(p, { session, version: 3 }), `${p.url}?v=3`);
    }
  }
});

test('a restricted page without a session opens where the token can be attached', () => {
  const rows = [
    // kind, the latest, version 3, version 3 without a share link
    ['document', `${REVIEW}?doc=1`, '/v/abc?v=3', `${REVIEW}?v=3`],
    ['sheet', `${REVIEW}?sheet=1`, '/v/abc?v=3', `${REVIEW}?v=3`],
    ['prompt', `${REVIEW}/runs`, `${REVIEW}/runs?v=3`, `${REVIEW}/runs?v=3`],
    ['skill', `${REVIEW}/runs`, `${REVIEW}/runs?v=3`, `${REVIEW}/runs?v=3`],
    ...['html', 'markdown', 'notebook', undefined].map((kind) => [kind, '/v/abc', '/v/abc?v=3', `${REVIEW}?v=3`]),
  ];
  for (const visibility of ['private', 'team']) {
    for (const [kind, latest, third, unshared] of rows) {
      const p = page(kind, visibility, { share_url });
      assert.equal(openingAddress(p), latest, `${kind}, latest`);
      assert.equal(openingAddress(p, { version: 3 }), third, `${kind}, v3`);
      assert.equal(openingAddress(p, { version: 3, share: false }), unshared, `${kind}, v3, no share link listed`);
      assert.equal(openingAddress(page(kind, visibility), { version: 3 }), unshared, `${kind}, v3, none to use`);
    }
  }
  assert.equal(openingAddress(page('markdown'), { version: 3, alone: true }), `${REVIEW}?v=3&open=1`);
  assert.equal(openingAddress(page('prompt'), { version: 3, query: { run: 7, tab: '' } }), `${REVIEW}/runs?v=3&run=7`);
  assert.equal(openingAddress(page('document'), { query: { embed: 1 } }), `${REVIEW}?doc=1&embed=1`);
});

test('the server reads back the editor each editing address asks for', () => {
  const asked = (address) => editorAsked(new URL(address, 'http://x').searchParams);
  for (const kind of Object.keys(KINDS).filter((k) => KINDS[k].editor)) assert.equal(asked(editingAddress('a/b.md', kind)), kind);
  assert.equal(asked(editingAddress('a/b.md', 'markdown')), 'note');
  assert.equal(asked('/review/a?v=2'), null);
});

test('every named kind is one a page can have', () => {
  for (const kind of NAMED_KINDS) assert.ok(PAGE_KINDS.includes(kind) && kindLabel(kind) && KINDS[kind].plural, kind);
  for (const kind of ['html', 'constructor', undefined, null]) assert.equal(kindLabel(kind), '');
});
