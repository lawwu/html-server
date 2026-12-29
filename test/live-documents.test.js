// Live documents: several people writing and suggesting in one document, through its room.
//   node --test test/live-documents.test.js
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { Fragment, Node, Slice } from 'prosemirror-model';
import { Step, Transform } from 'prosemirror-transform';
import WebSocket from 'ws';
import { livePages, STEPS } from '../src/live-pages.js';
import { bring } from '../src/document-merge.js';
import { fromMarkdown, toMarkdown } from '../src/document-markdown.js';
import { schema } from '../src/document-schema.js';
import { newId, settle, suggestDelete, suggestReplace, suggestions, withoutSuggestions } from '../src/document-suggest.js';
import { roomHub } from '../src/rooms.js';
import { makeServer } from '../src/server.js';
import { testDatabase } from './fixture.js';

let dir, db, store, server, base, ann, bob, cat, dee;
const clients = [];
const id = (token) => store.userForToken(token).id;
const START = '# Plan\n\nAlpha beta gamma.\n\nSecond paragraph.\n';

async function start(timing = {}) {
  store = db.open();
  roomHub(store, { pages: { idleMs: 60 * 60 * 1000, leftMs: 60 * 60 * 1000, readMs: 10, ...timing } });
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
}
async function stop() {
  await Promise.all(clients.splice(0).map(({ ws }) => (ws.readyState === ws.CLOSED ? null : new Promise((r) => { ws.once('close', r); ws.once('error', r); ws.close(); }))));
  livePages(store).stop();
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
  await store.close();
}
beforeEach(async () => {
  dir = mkdtempSync(joinPath(tmpdir(), 'documents-'));
  db = await testDatabase(dir);
  await start();
  [ann, bob, cat, dee] = ['ann', 'bob', 'cat', 'dee'].map((name, i) => store.createUser(name, i === 0));
  store.putVersion(id(ann), 'plan.md', Buffer.from(START), { kind: 'document', visibility: 'private' });
  for (const [name, role] of [['bob', 'editor'], ['cat', 'commenter'], ['dee', 'viewer']]) store.setCollaborator(id(ann), 'plan.md', name, role);
});
afterEach(async () => { await stop(); await db.drop(); rmSync(dir, { recursive: true, force: true }); });

async function req(method, path, { body, token } = {}) {
  const r = await fetch(base + path, { method, body: typeof body === 'object' ? JSON.stringify(body) : body, headers: token ? { Authorization: `Bearer ${token}` } : {} });
  const text = await r.text();
  return [r.status, r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text];
}
const until = async (check, what = 'the condition', ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (check()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail(`timed out waiting for ${what}`);
};
const source = () => store.readVersion(store.find('plan.md')).source.toString('utf8');

/** Someone with the document open. `from`: what they had before the connection dropped. */
async function open(token, from) {
  const [s, t] = await req('POST', '/api/artifacts/plan.md/room-ticket', { token });
  assert.equal(s, 200, JSON.stringify(t));
  const ws = new WebSocket(`${base.replace('http', 'ws')}${t.url}?ticket=${encodeURIComponent(t.ticket)}`, { origin: base });
  const c = { ws, msgs: [], doc: from?.doc ?? null, rev: from?.rev ?? 0, gen: from?.gen ?? null, client: Math.random().toString(36).slice(2) };
  c.got = (type) => c.msgs.filter((m) => m.t === type);
  c.text = () => toMarkdown(withoutSuggestions(c.doc));
  c.raw = (steps, more = {}) => ws.send(Buffer.concat([Buffer.from([STEPS]), Buffer.from(JSON.stringify({ gen: c.gen, rev: c.rev, client: c.client, steps, ...more }))]));
  /** Make a change to this copy's text and send it; it lands here when the server says so. */
  c.change = (make) => { const tr = new Transform(c.doc); make(tr); c.raw(tr.steps.map((x) => x.toJSON())); return tr; };
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    c.msgs.push(m);
    if (m.t === 'hello') ws.send(JSON.stringify(m.gen === c.gen ? { t: 'sync', gen: c.gen, rev: c.rev } : { t: 'sync' }));
    else if (m.t === 'doc') Object.assign(c, { gen: m.gen, rev: m.rev, doc: Node.fromJSON(schema, m.doc), can: m.can });
    else if (m.t === 'read') Object.assign(c, { doc: Node.fromJSON(schema, m.doc), can: m.can });
    else if (m.t === 'steps') { for (const x of m.steps.slice(c.rev - m.rev)) { c.doc = Step.fromJSON(schema, x).apply(c.doc).doc; c.rev++; } }
  });
  clients.push(c);
  await until(() => c.can || c.got('steps').length, 'the document');
  return c;
}
const at = (doc, words) => { let found = null; doc.descendants((n, pos) => { if (found == null && n.isText && n.text.includes(words)) found = pos + n.text.indexOf(words); }); assert.notEqual(found, null, words); return [found, found + words.length]; };
const text = (s) => new Slice(Fragment.from(schema.text(s)), 0, 0);
const type = (words, more) => (tr) => tr.insert(at(tr.doc, words)[1], schema.text(more));
const suggest = (words, instead, user) => (tr) => suggestReplace(tr, ...at(tr.doc, words), instead ? text(instead) : Slice.empty, user);

test('two people write at once: each batch is checked, kept and passed on, and one made too late is told what it missed', async () => {
  const a = await open(ann), b = await open(bob);
  assert.deepEqual([a.can, b.can], [{ edit: true, suggest: true }, { edit: true, suggest: true }]);
  a.change(type('Alpha', ' one'));
  await until(() => a.rev === 1 && b.rev === 1, 'both to have it');
  assert.match(b.text(), /Alpha one beta/);
  // Both at the same revision: the second is answered with the first's change, and nothing of its own is taken.
  a.change(type('gamma', ' two')); b.change(type('Second', ' three'));
  await until(() => a.rev === 2 && b.rev === 2, 'one batch');
  b.change(type('Second', ' again'));
  await until(() => a.rev === 3 && b.rev === 3, 'the other, sent again');
  assert.equal(a.text(), b.text());
  assert.equal(source(), START, 'no version until it is saved');
  a.ws.send(JSON.stringify({ t: 'save', note: 'First pass' }));
  await until(() => b.got('saved').length, 'the version');
  assert.equal(b.got('saved')[0].by, 'ann');
  assert.equal(source(), a.text());
  const [, page] = await req('GET', '/api/artifacts/plan.md?summary=1', { token: ann });
  assert.equal(page.latest_version, 2);
});

test('someone who may comment suggests, and cannot change the text, forge a name or add a file', async () => {
  const a = await open(ann), c = await open(cat);
  assert.deepEqual(c.can, { edit: false, suggest: true });
  const refused = async (steps, why) => {
    const n = c.got('refused').length, rev = c.rev;
    c.raw(steps);
    await until(() => c.got('refused').length > n, why);
    assert.equal(a.rev, rev, why);
    assert.ok(a.doc.eq(c.doc), why);
  };
  const steps = (make) => { const tr = new Transform(c.doc); make(tr); return tr.steps.map((s) => s.toJSON()); };
  await refused(steps(type('Alpha', '!')), 'a plain edit');
  await refused(steps(suggest('beta', 'delta', id(ann))), 'a suggestion in someone else’s name');
  await refused(steps((tr) => tr.insert(at(tr.doc, 'Alpha')[1], schema.nodes.image.create({ src: '/assets/secret.png' }, null, [schema.marks.ins.create({ id: newId(id(cat)) })]))), 'an uploaded image');
  await refused([{ stepType: 'nonsense' }], 'not a step');
  c.change(suggest('beta', 'delta', id(cat)));
  await until(() => a.rev === 2 || suggestions(a.doc).length, 'the suggestion');
  assert.deepEqual(suggestions(a.doc).map((s) => [s.by, s.removed, s.added]), [[id(cat), 'beta', 'delta']]);
  assert.equal(a.got('steps').at(-1).people[id(cat)], 'cat');
  // The editor's own suggestion next to it is not the commenter's to take back.
  a.change((tr) => suggestDelete(tr, ...at(tr.doc, 'Second'), id(ann)));
  await until(() => suggestions(c.doc).length === 2, 'the second suggestion');
  await refused(steps((tr) => settle(tr, () => 'reject')), 'rejecting everyone’s');
  await refused(steps((tr) => settle(tr, () => 'accept')), 'accepting');
  c.change((tr) => settle(tr, (m) => (m.attrs.id.startsWith(`${id(cat)}.`) ? 'reject' : null)));
  await until(() => suggestions(a.doc).length === 1, 'cat’s withdrawn');
  c.ws.send(JSON.stringify({ t: 'save' }));
  await until(() => c.got('error').length, 'only editors save');
});

test('a suggestion that could not be decided is refused, even from an editor', async () => {
  const a = await open(ann);
  const [from, to] = at(a.doc, 'beta');
  a.raw([{ stepType: 'addMark', from, to, mark: { type: 'fmt', attrs: { id: newId(id(ann)), add: { type: 'nope' }, remove: null } } }]);
  await until(() => a.got('refused').length, 'the refusal');
  a.change(type('Alpha', '!'));
  await until(() => a.rev === 1, 'the document still works');
});

test('a viewer is sent the text and never a suggestion, in the room, the API or a version', async () => {
  const a = await open(ann), d = await open(dee);
  assert.deepEqual(d.can, { edit: false, suggest: false });
  a.change((tr) => { type('Alpha', ' open')(tr); suggest('gamma', 'SECRET', id(ann))(tr); });
  await until(() => d.text().includes('Alpha open'), 'the text');
  a.ws.send(JSON.stringify({ t: 'save' }));
  await until(() => d.got('saved').length, 'the version');
  assert.doesNotMatch(JSON.stringify(d.msgs), /SECRET/);
  assert.doesNotMatch(source(), /SECRET/);
  assert.equal((await req('GET', '/api/artifacts/plan.md/suggestions', { token: dee }))[0], 403);
  d.gen = a.gen; d.rev = a.rev;
  d.raw([]);
  await until(() => d.got('refused').length, 'a viewer’s change');
  d.ws.send(JSON.stringify({ t: 'sync', gen: a.gen, rev: 0 }));
  await new Promise((r) => setTimeout(r, 50));
  assert.doesNotMatch(JSON.stringify(d.msgs), /SECRET/, 'nor by asking for what was missed');
});

test('someone who drops off gets what they missed; a restart loses nothing', async () => {
  const a = await open(ann), b = await open(bob);
  b.ws.close();
  a.change((tr) => { type('Alpha', ' kept')(tr); suggest('gamma', 'delta', id(ann))(tr); });
  await until(() => a.rev > 0, 'the change');
  const back = await open(bob, b);
  assert.equal(back.got('doc').length, 0, 'only the steps are sent');
  assert.ok(back.doc.eq(a.doc));
  await stop(); await start();
  const again = await open(bob, back);
  assert.equal(again.got('doc').length, 0);
  assert.equal(suggestions(again.doc).length, 1);
  again.change(type('Alpha', ' and'));
  await until(() => /Alpha and kept/.test(again.text()), 'still editable');
});

test('it becomes a version by itself, and suggestions alone make none', async () => {
  await stop(); await start({ idleMs: 40, leftMs: 20 });
  const a = await open(ann), c = await open(cat);
  c.change(suggest('beta', 'delta', id(cat)));
  await until(() => a.rev > 0, 'the suggestion');
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(store.find('plan.md').latest_version, 1);
  a.change(type('Second', ' short'));
  await until(() => store.find('plan.md').latest_version === 2, 'the version');
  assert.match(source(), /Second short paragraph/);
  assert.match(source(), /Alpha beta/);
});

test('a version published elsewhere joins the open document: unsaved edits are kept as a version, suggestions stay', async () => {
  const a = await open(ann), c = await open(cat);
  c.change(suggest('gamma', 'delta', id(cat)));
  await until(() => a.rev > 0, 'the suggestion');
  a.change(type('Alpha', ' typed'));
  await until(() => a.got('state').some((m) => m.unsaved), 'the edit');
  // With the version it read, an agent hears that the document has moved on.
  let [s] = await req('PUT', '/api/artifacts/plan.md?base=1', { token: bob, body: START });
  assert.equal(s, 409);
  assert.match(source(), /Alpha typed beta/, 'what was written is a version now');
  [s] = await req('PUT', '/api/artifacts/plan.md?base=2', { token: bob, body: source().replace('Second paragraph.', 'Second paragraph, from an agent.\n\nThird.') });
  assert.equal(s, 200);
  await until(() => a.text().includes('from an agent'), 'the new version');
  assert.match(a.text(), /Third\./);
  assert.deepEqual(suggestions(a.doc).map((x) => [x.removed, x.added]), [['gamma', 'delta']]);
  await until(() => c.doc.eq(a.doc), 'the same for both');
});

test('a dry run, or a publish that is refused, leaves unsaved edits as they are', async () => {
  const a = await open(ann);
  a.change(type('Alpha', ' typed'));
  await until(() => a.got('state').some((m) => m.unsaved), 'the edit');
  const patch = (body) => req('PATCH', '/api/artifacts/plan.md', { token: bob, body: { base_version: 1, edits: [{ old_str: 'Second', new_str: '2nd' }], ...body } });
  const [s, preview] = await patch({ dry_run: true });
  assert.equal(s, 200, JSON.stringify(preview));
  assert.equal(preview.dry_run, true);
  for (const [what, args, status] of [
    ['a reader', { token: dee }, 403], ['a commenter', { token: cat }, 403], ['a stranger', { token: store.createUser('eve') }, 409], ['nobody', {}, 401],
    ['an old base', { token: bob, base: 7 }, 409], ['a kind it cannot be', { token: bob, kind: 'skill' }, 409],
  ]) {
    const { token, ...query } = args;
    const [got, r] = await req('PUT', `/api/artifacts/plan.md?${new URLSearchParams(query)}`, { token, body: '# Other\n' });
    assert.equal(got, status, `${what}: ${JSON.stringify(r)}`);
    assert.equal(store.find('plan.md').latest_version, 1, what);
  }
  assert.throws(() => store.putVersion(id(bob), 'plan.md', Buffer.from('# Other\n'), { made: { prompt: 5 } }), /prompt must be text/);
  assert.equal(store.find('plan.md').latest_version, 1);
  assert.ok(store.liveDraft(store.find('plan.md').id).unsaved);
  // The real patch hears of them, once they are a version.
  assert.equal((await patch())[0], 409);
  assert.equal(store.find('plan.md').latest_version, 2);
  assert.match(source(), /Alpha typed beta/);
});

test('losing access closes the document; a changed role changes what it takes', async () => {
  const b = await open(bob), c = await open(cat);
  store.setCollaborator(id(ann), 'plan.md', 'bob', 'commenter');
  await until(() => b.can.edit === false, 'the new role');
  const closed = new Promise((r) => c.ws.once('close', r));
  store.revokeCollaborator(id(ann), 'plan.md', 'cat');
  assert.equal(await closed, 4403);
});

test('agents suggest and editors decide through the API', async () => {
  const a = await open(ann);
  const call = (tail, token, body) => req(body ? 'POST' : 'GET', `/api/artifacts/plan.md/suggestions${tail}`, { token, body });
  let [s, r] = await call('', cat, { edits: [{ find: 'Alpha beta gamma', replace: 'Alpha **bold** gamma' }, { find: 'paragraph', replace: 'section' }] });
  assert.equal(s, 201, JSON.stringify(r));
  assert.deepEqual(r.suggestions.map((x) => [x.author, x.removed, x.added, x.yours]), [['cat', 'beta', 'bold', true], ['cat', 'paragraph', 'section', true]]);
  await until(() => suggestions(a.doc).length === 2, 'them to show');
  assert.equal(a.got('steps').at(-1).people[id(cat)], 'cat');
  assert.equal(source(), START);
  for (const [edits, status] of [[[{ find: 'nowhere', replace: 'x' }], 404], [[{ find: 'a', replace: 'x' }], 409], [[], 400], [[{ find: 'x' }], 400]]) assert.equal((await call('', cat, { edits }))[0], status, JSON.stringify(edits));
  assert.equal((await call('', dee, { edits: [{ find: 'Alpha', replace: 'x' }] }))[0], 403);
  const [one, two] = r.suggestions;
  assert.equal((await call('/decide', cat, { ids: [one.id], decision: 'accept' }))[0], 403);
  assert.equal((await call('/decide', cat, { ids: [two.id], decision: 'reject' }))[0], 200);
  [s, r] = await call('/decide', bob, { ids: 'all', decision: 'accept' });
  assert.deepEqual([s, r.decided, r.waiting], [200, 1, 0]);
  await until(() => a.text().includes('Alpha **bold** gamma'), 'the accepted text');
  a.ws.send(JSON.stringify({ t: 'save' }));
  await until(() => a.got('saved').length, 'the version');
  assert.equal(source(), START.replace('beta', '**bold**'));
  assert.equal((await call('/decide', bob, { ids: 'all', decision: 'accept' }))[0], 409);
  store.putVersion(id(ann), 'note.md', Buffer.from('# Note'));
  assert.equal((await req('GET', '/api/artifacts/note.md/suggestions', { token: ann }))[0], 400);
});

test('comments made or resolved reach whoever has the document open', async () => {
  const a = await open(ann);
  const [s, c] = await req('POST', '/api/artifacts/plan.md/comments', { token: cat, body: { body: 'Why?', quote: 'beta' } });
  assert.equal(s, 201);
  await until(() => a.got('comments').length === 1, 'the comment');
  await req('POST', `/api/comments/${c.id}/resolve`, { token: ann });
  await until(() => a.got('comments').length === 2, 'its resolving');
});

test('a tab gets the editor, which names a private document to no one else; everything else gets the note', async () => {
  const get = async (path, headers = {}) => { const r = await fetch(base + path, { headers }); return [r.status, await r.text()]; };
  store.putVersion(id(ann), 'open.md', Buffer.from('# <Open> plan\n\nText'), { kind: 'document', visibility: 'public' });
  const tab = { 'Sec-Fetch-Dest': 'document', Accept: 'text/html' };
  let [, html] = await get('/pages/open.md', tab);
  assert.match(html, /doc-sheet/); assert.match(html, /&lt;Open&gt; plan/);
  [, html] = await get('/pages/open.md?v=1', tab);
  assert.doesNotMatch(html, /doc-sheet/);
  assert.equal((await get('/pages/open.md?raw=1'))[1].includes('doc-sheet'), false);
  assert.equal((await get('/pages/plan.md', tab))[0], 404);
  const there = (await get('/review/plan.md?doc=1'))[1], missing = (await get('/review/gone.md?doc=1'))[1];
  assert.equal(there.replaceAll('plan.md', 'X'), missing.replaceAll('gone.md', 'X'));
  assert.doesNotMatch(there, /Plan</);
});

test('merging a version changes only what differs, whatever is suggested around it', () => {
  let seed = 11;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const parts = ['# Head', 'One two three', '- a\n- b', '- a\n- c\n- d', '1. first', '> quoted 🎉 text', '| a | b |\n| --- | --- |\n| c | d |', '```\ncode\n```', 'One **two** four', '---', 'Last 🎈 words here'];
  const make = () => Array.from({ length: 1 + rand(7) }, () => parts[rand(parts.length)]).join('\n\n');
  for (let round = 0; round < 300; round++) {
    const live = new Transform(fromMarkdown(make())), size = () => live.doc.content.size;
    for (let i = 0; i < 4; i++) {
      const spots = []; live.doc.descendants((n, pos) => { if (n.isTextblock) spots.push([pos + 1, n.content.size]); });
      if (!spots.length) break;
      const [p, len] = spots[rand(spots.length)], a = p + rand(len + 1), b = Math.min(size(), a + rand(len + 1));
      suggestReplace(live, Math.min(a, p + len), Math.min(b, p + len), rand(2) ? text('new') : Slice.empty, 1 + rand(2));
    }
    const target = fromMarkdown(make()), tr = new Transform(live.doc);
    bring(tr, target);
    tr.doc.check();
    assert.equal(toMarkdown(withoutSuggestions(tr.doc)), toMarkdown(target), `round ${round}`);
  }
});

test('the browser’s editor is built from this source', async () => {
  const { buildEditor } = await import('../scripts/build-document-editor.js');
  const built = await buildEditor({ write: false });
  assert.ok(Buffer.from(built.outputFiles[0].contents).equals(readFileSync(new URL('../public/document-editor.js', import.meta.url))), 'run node scripts/build-document-editor.js');
});
