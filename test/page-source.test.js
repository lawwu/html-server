import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { readOptions, sourceIndex, sourceWindow } from '../src/page-source.js';
import { backend } from './fixture.js';
import { fixture } from './page-fixture.js';

const digest = text => createHash('sha256').update(text).digest('hex');
const name = 'reports/日本.html';
const path = '/api/artifacts/' + name;
const source = '/api/source/' + name;
const original = '\uFEFF<title>Sales</title><meta name="category" content="old"><!--'
  + 'é🚲e\u0301中'.repeat(24000) + '--><p>日本 🚲</p>';

test('sparse source offsets agree with JS code units across surrogate, combining and block boundaries', () => {
  const text = 'a'.repeat(65535) + '🚲🚲' + 'α\u0301中👋'.repeat(30000) + '𝄞end';
  const bytes = Buffer.from(text);
  const index = sourceIndex(text);
  const part = (start, length) => start == null ? bytes : bytes.subarray(start, start + length);
  for (const offset of [0, 1, 65534, 65535, 65536, 65537, 65538, 65539, 131071, 196607, text.length - 1, text.length]) {
    const opts = readOptions({ offset, limit: 15 });
    if (!text.slice(0, offset).isWellFormed()) {
      for (const points of [index, null]) {
        assert.throws(() => sourceWindow(opts, points, part), /offset splits/);
        assert.throws(() => sourceWindow({ ...opts, find: 'end' }, points, part), /offset splits/);
      }
      continue;
    }
    const range = sourceWindow(opts, index, part);
    assert.deepEqual(range, sourceWindow(opts, null, part));
    assert.ok(range.html.isWellFormed());
    assert.equal(range.html, text.slice(offset, range.end));
    for (const find of ['🚲', '👋', '𝄞end', '👋α\u0301']) {
      if (text.indexOf(find, offset) === -1) {
        assert.throws(() => sourceWindow({ ...opts, find }, index, part), /text not found/);
      } else {
        const hit = sourceWindow({ ...opts, find }, index, part);
        assert.deepEqual(hit, sourceWindow({ ...opts, find }, null, part));
        assert.ok(hit.html.isWellFormed() && hit.html.includes(find));
      }
    }
  }
  assert.throws(() => readOptions({ find: '\ude97' }), /find/);
});

for (const kind of [backend, 'durable']) {
  test(kind + ' • bounded, historical and conditional reads keep version metadata and live permissions', async t => {
    const { request, get, invite, revoke, store } = await fixture(t, kind);
    const page = await request('owner', 'PUT', path + '?visibility=private', original, 201);
    await request('owner', 'PUT', path + '?base=1', '<p>New</p>');
    await invite('editor', 'editor', name);
    const read = (opts, status) => request('editor', 'POST', source, opts, status);
    const find = '日本 🚲';
    const hit = await read({ version: 1, find, offset: 65538, limit: 24 });
    assert.equal(hit.sha256, digest(original));
    assert.equal(hit.total, original.length);
    assert.equal(hit.match, original.indexOf(find));
    assert.equal(hit.html, original.slice(hit.offset, hit.end));
    assert.deepEqual([hit.version, hit.page.latest_version, hit.page.role, hit.page.can_edit], [1, 2, 'editor', true]);
    for (const key of ['versions', 'share_url', 'moves', 'views']) assert.ok(!(key in hit.page));
    assert.equal((await read({ if_sha256: hit.sha256 })).html, '<p>New</p>');
    await read({ version: 0 }, 400);
    await read({ version: 3 }, 404);
    for (const bad of [{ offset: -1 }, { limit: 0 }, { limit: 200001 }, { limit: 1, find }, { find: '' }, { if_sha256: 'no' }]) {
      await read(bad, 400);
    }
    await read({ version: 1, offset: hit.total + 1 }, 400);
    await read({ version: 1, find, offset: hit.match + 1 }, 404);
    const etag = (await request('editor', 'HEAD', path + '/versions/1')).get('etag');
    assert.ok(etag.includes(hit.sha256));
    const headers = { 'If-None-Match': etag };
    const queries = t.mock.method(store, 'one');
    const range = await read({ version: 1, offset: hit.match, limit: find.length });
    assert.equal(range.html, find);
    assert.equal((await read({ version: 1, offset: hit.total })).html, '');
    assert.equal((await read({ metadata_only: true })).html, undefined);
    const check = { version: 1, if_sha256: hit.sha256 };
    await invite('editor', 'viewer', name);
    const cached = await read(check);
    assert.deepEqual([cached.unchanged, cached.html, cached.page.can_edit, cached.page.role], [true, undefined, false, 'viewer']);
    assert.equal(await get('editor', path + '/versions/1', 304, headers), '');
    const sql = queries.mock.calls.map(c => c.arguments[0]);
    assert.ok(sql.some(q => q.includes('substr(html,')));
    assert.ok(!sql.some(q => q.includes('SELECT html,')));
    await revoke('editor', name);
    await read(check, 404);
    await get('editor', path + '/versions/1', 404, headers);
    await request('ci', 'POST', source, check, 403);
    await request(null, 'POST', source + '?from=' + page.share_url.slice(3), check, 404);
    // Pre-upgrade entries still read exactly, with no background rewrite.
    store.run('UPDATE versions SET source_index = NULL WHERE n = 1');
    const legacy = await request('owner', 'POST', source, { version: 1, find, limit: 24 });
    assert.equal(legacy.html, hit.html);
    assert.equal(legacy.sha256, hit.sha256);
  });

  test(kind + ' • server patches enforce edit access, version, exact address, and bundle invariants', async t => {
    const { request, get, invite, store } = await fixture(t, kind);
    const file = (path, text) => ({ path, base64: Buffer.from(text).toString('base64') });
    const first = await request('owner', 'PUT', '/api/bundles/' + name + '?visibility=private',
      { files: [file('index.html', original), file('a.css', 'p { color: blue }')] }, 201);
    assert.equal(first.versions[0].sha256, digest(original));
    assert.ok(first.share_url);
    for (const user of ['viewer', 'editor', 'commenter']) await invite(user, user, name);
    const edits = [{ old_str: '日本 🚲', new_str: 'Tokyo $&' }, { old_str: 'Tokyo $&', new_str: '東京 $&' },
      { old_str: 'content="old"', new_str: 'content="new"' }];
    const payload = { base_version: 1, edits, note: 'locale' };
    const patch = (args, status, user = 'editor') => request(user, 'PATCH', path, { ...payload, ...args }, status);
    for (const [user, status] of [[null, 401], ['other', 404], ['ci', 403], ['viewer', 403], ['commenter', 403]]) {
      await patch({ dry_run: true }, status, user);
      await patch({}, status, user);
    }
    await request('editor', 'PATCH', path.slice(0, -5), payload, 400);
    for (const bad of [{ base_version: 0 }, { dry_run: 'false' }, { typo: true }, { edits: [] },
      { edits: [null] }, { edits: Array(51).fill(edits[0]) }, { edits: [{ old_str: '🚲', new_str: 'x' }] },
      { edits: [{ old_str: '日本', new_str: '\ud800' }] }, { edits: [edits[0], edits[0]] }]) await patch(bad, 400);
    const dry = await patch({ dry_run: true });
    assert.equal(dry.preview[0].offset, original.indexOf('日本 🚲'));
    assert.equal((await get('owner', path)).latest_version, 1);
    assert.equal((await patch({})).latest_version, 2);
    await patch({}, 409);
    const expected = original.replace('日本 🚲', '東京 $$&').replace('content="old"', 'content="new"');
    assert.equal(dry.bytes, Buffer.byteLength(expected));
    const page = await get('owner', path);
    assert.deepEqual(page.tags, ['new']);
    assert.equal(page.share_url, first.share_url);
    assert.deepEqual(page.versions.map(v => [v.sha256, v.bundled, v.note]), [[first.versions[0].sha256, true, ''], [digest(expected), true, 'locale']]);
    assert.deepEqual((await get('editor', path + '/diff?of=files')).files.map(f => f.path), ['index.html']);
    const a = store.find(name);
    assert.deepEqual(store.readVersion(a, 1).source, Buffer.from(original));
    assert.deepEqual(store.readVersion(a, 2).source, Buffer.from(expected));
  });
}
