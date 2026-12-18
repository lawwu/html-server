// Test reconciliation against a small remote model: no HTTP server or CLI process
// is needed to exercise partial failures, dry runs and pruning.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { FolderSync } from '../src/sync.js';
import { commitNotes, localFiles } from '../src/sync-files.js';
import { syncRemote } from '../src/sync-remote.js';

const hash = (body) => createHash('sha256').update(body).digest('hex');
function folder(t, files) {
  const root = mkdtempSync(join(tmpdir(), 'html-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  return root;
}
function remote(initial = [], fail = () => false) {
  const pages = new Map(initial.map((p) => [p.slug, { ...p, versions: [{ sha256: hash(p.body ?? '') }], state: 'active', can_edit: true }]));
  const calls = [];
  const change = (method, name) => {
    calls.push([method, name]);
    if (fail(method, name)) throw new Error(`rejected ${method}: ${name}`);
  };
  return {
    pages, calls,
    listSourcePages: async (_source, state = 'active') => [...pages.values()].filter((p) => p.state === state).map((p) => ({ ...p })),
    listAssets: async () => [],
    findPage: async (name) => [...pages.values()].find((p) => p.slug.toLowerCase() === name.toLowerCase()) ?? null,
    async movePage(from, to) { change('move', from); const p = pages.get(from); pages.delete(from); pages.set(to, { ...p, slug: to }); },
    async moveSources(_root, moves, dryRun) {
      if (dryRun) return;
      for (const { from, to, path } of moves) {
        change('rebind', from);
        const p = pages.get(from);
        pages.delete(from);
        pages.set(to, { ...p, slug: to, source_path: path });
      }
    },
    async putPage(name, body, metadata) {
      change('put', name);
      if (metadata.rename_from) pages.delete(metadata.rename_from);
      pages.set(name, { slug: name, body, metadata, versions: [{ sha256: hash(body) }] });
      return { url: `/pages/${name}` };
    },
    async putAsset(name) { change('asset', name); },
    async trashPage(name) { change('trash', name); pages.delete(name); },
  };
}

test('dry-run migration reads the existing address, reports changes and never prunes a moved page', async (t) => {
  const root = folder(t, { 'notes/A.md': '# A', 'new.md': '# New', 'pic.png': 'image' });
  const server = remote([{ slug: 'notes-A.md', source_path: 'notes/A.md', body: '# A' }, { slug: 'gone.md', source_path: 'gone.md' }]);
  const events = [];
  const result = await new FolderSync(root, { remote: server, onEvent: (e) => events.push(e) }).run({ dryRun: true, migratePaths: true, prune: true });
  assert.deepEqual(result.counts, { new: 2, updated: 0, renamed: 0, moved: 1, unchanged: 1, skipped: 0, failed: 0, trashed: 1 });
  assert.deepEqual(server.calls, []);
  assert.deepEqual(events.filter((e) => e.action === 'trashed').map((e) => e.path), ['gone.md']);
  assert.ok(events.every((e) => e.dryRun));
});

test('real migration preserves the successful move when upload fails, continues later files and suppresses pruning', async (t) => {
  const root = folder(t, { 'a/A.md': '# changed', 'z.md': '# later' });
  const server = remote([{ slug: 'a-A.md', source_path: 'a/A.md', body: '# old' }, { slug: 'gone.md', source_path: 'gone.md' }], (method, name) => method === 'put' && name === 'a/A.md');
  const events = [];
  const { counts } = await new FolderSync(root, { remote: server, onEvent: (e) => events.push(e) }).run({ migratePaths: true, prune: true });
  assert.deepEqual(server.calls, [['move', 'a-A.md'], ['put', 'a/A.md'], ['put', 'z.md']]);
  assert.equal(counts.moved, 1);
  assert.equal(counts.failed, 1);
  assert.equal(counts.new, 1);
  assert.ok(server.pages.has('a/A.md'));
  assert.ok(server.pages.has('gone.md'));
  assert.equal(events.find((e) => e.type === 'failure').path, 'a/A.md');
});

test('asset and notebook failures also suppress pruning while later pages still publish', async (t) => {
  for (const file of ['a.png', 'a.ipynb']) {
    const root = folder(t, { [file]: file.endsWith('.ipynb') ? '{"cells":{}}' : 'invalid', 'z.md': '# later' });
    const server = remote([{ slug: 'gone.md', source_path: 'gone.md' }], (method) => method === 'asset');
    const { counts } = await new FolderSync(root, { remote: server }).run({ prune: true });
    assert.equal(counts.failed, 1);
    assert.equal(counts.new, 1);
    assert.ok(server.pages.has('gone.md'));
    assert.ok(server.pages.has('z.md'));
  }
});

test('pruning continues after a trash failure and drafts are eligible for removal', async (t) => {
  const root = folder(t, { 'draft.md': '---\ndraft: true\n---\n# Draft' });
  const server = remote([{ slug: 'gone.md', source_path: 'gone.md' }, { slug: 'draft.md', source_path: 'draft.md' }], (method, name) => method === 'trash' && name === 'gone.md');
  const { counts } = await new FolderSync(root, { remote: server }).run({ prune: true });
  assert.deepEqual(server.calls, [['trash', 'gone.md'], ['trash', 'draft.md']]);
  assert.equal(counts.skipped, 1);
  assert.equal(counts.failed, 1);
  assert.equal(counts.trashed, 1);
});

test('sync still checks the page when an older server lists no hash, and a failed lookup prevents pruning', async (t) => {
  const root = folder(t, { 'A.md': '# Same' });
  const server = remote([{ slug: 'A.md', source_path: 'A.md', body: '# Same' }, { slug: 'gone.md' }]);
  const sync = new FolderSync(root, { remote: server });
  assert.equal((await sync.run()).counts.unchanged, 1);
  server.findPage = async () => { throw new Error('unavailable'); };
  assert.equal((await sync.run({ prune: true })).counts.failed, 1);
  assert.deepEqual(server.calls, []);
});

test('remote moves stay put by default and private only applies to new pages', async (t) => {
  const root = folder(t, { 'A.md': '# changed', 'new.md': '# new' });
  const server = remote([{ slug: 'archive/A.md', source_path: 'A.md', body: '# old' }]);
  const { counts } = await new FolderSync(root, { remote: server }).run({ private: true, prune: true });
  assert.deepEqual(server.calls, [['put', 'archive/A.md'], ['put', 'new.md']]);
  assert.equal(counts.updated, 1);
  assert.equal(server.pages.get('archive/A.md').metadata.visibility, undefined);
  assert.equal(server.pages.get('new.md').metadata.visibility, 'private');
  assert.equal(server.pages.get('archive/A.md').metadata.source, root);
});

test('duplicate migrations keep both source pages through prune and match the dry run', async (t) => {
  const root = folder(t, { 'notes/A B.md': 'one', 'notes/A-B.md': 'two' });
  const server = remote([
    { slug: 'one.md', source_path: 'notes/A B.md', latest_sha256: hash('one') },
    { slug: 'two.md', source_path: 'notes/A-B.md', latest_sha256: hash('two') },
  ]);
  const sync = new FolderSync(root, { remote: server });
  const opts = { migratePaths: true, prune: true };
  const preview = await sync.run({ ...opts, dryRun: true });
  assert.deepEqual(server.calls, []);
  const result = await sync.run(opts);
  assert.deepEqual(result.counts, preview.counts);
  assert.equal(result.counts.moved, 1);
  assert.equal(result.counts.skipped, 1);
  assert.deepEqual(server.calls, [['move', 'one.md']]);
  assert.ok(server.pages.has('two.md'));
});

test('cold sync pairs unique missing files by extension and content, without guessing copies or duplicates', async (t) => {
  const root = folder(t, { 'new.md': 'unique', 'kept.md': 'copy', 'copy.md': 'copy', 'x.md': 'same', 'y.md': 'same',
    'html.html': 'type', 'other.md': 'duplicate', 'other2.md': 'duplicate' });
  const files = { 'old.md': 'unique', 'kept.md': 'copy', 'a.md': 'same', 'b.md': 'same', 'html.md': 'type', 'orig.md': 'duplicate' };
  const server = remote(Object.entries(files).map(([slug, body]) => ({ slug, source_path: slug, latest_sha256: hash(body) })));
  const { counts } = await new FolderSync(root, { remote: server }).run();
  assert.equal(counts.renamed, 1);
  assert.equal(counts.new, 6);
  assert.equal(counts.unchanged, 1);
  assert.deepEqual(server.calls.filter(([method]) => method === 'rebind'), [['rebind', 'old.md']]);
  assert.equal(server.pages.get('new.md').source_path, 'new.md');
  assert.equal(server.pages.has('old.md'), false);
  assert.ok(server.pages.has('a.md') && server.pages.has('b.md') && server.pages.has('orig.md'));
});

test('a local rename can change only the source path, preserving custom server addresses', async (t) => {
  const root = folder(t, { 'new.md': 'same', 'My-File.md': 'normalized' });
  const server = remote([
    { slug: 'archive/custom.md', source_path: 'old.md', latest_sha256: hash('same') },
    { slug: 'My-File.md', source_path: 'My File.md', latest_sha256: hash('normalized') },
  ]);
  const sync = new FolderSync(root, { remote: server });
  const { counts } = await sync.run({ prune: true });
  assert.equal(counts.renamed, 2);
  assert.equal(counts.trashed, 0);
  assert.equal(server.pages.get('archive/custom.md').source_path, 'new.md');
  assert.equal(server.pages.get('My-File.md').source_path, 'My-File.md');
  assert.equal((await sync.run({ prune: true })).counts.unchanged, 2);
});

test('file identity disambiguates identical files and an edit made during a move', async (t) => {
  const root = folder(t, { 'a.md': 'same', 'b.md': 'same' }), cacheDir = join(root, '.cache');
  const server = remote(['a.md', 'b.md'].map((slug) => ({ slug, id: slug, source_path: slug, latest_sha256: hash('same') })));
  const sync = new FolderSync(root, { remote: server, cacheDir });
  assert.equal((await sync.run()).counts.unchanged, 2);
  renameSync(join(root, 'a.md'), join(root, 'y.md'));
  renameSync(join(root, 'b.md'), join(root, 'x.md'));
  writeFileSync(join(root, 'x.md'), 'different');
  if (!localFiles(root, cacheDir).inspect('x.md').identity) return t.skip('filesystem lacks birth times');
  const preview = await sync.run({ dryRun: true, prune: true });
  assert.deepEqual(server.calls, []);
  const { counts } = await sync.run({ prune: true });
  assert.deepEqual(counts, preview.counts);
  assert.equal(counts.renamed, 2);
  assert.equal(counts.updated, 1);
  assert.equal(counts.trashed, 0);
  assert.equal(server.pages.get('y.md').id, 'a.md');
  assert.deepEqual(server.calls, [['rebind', 'b.md'], ['rebind', 'a.md'], ['put', 'x.md']]);
});

test('a failed source move never uploads or prunes, even with an uncertain outcome', async (t) => {
  const root = folder(t, { 'new.md': 'same', 'next.md': 'next' });
  const server = remote([{ slug: 'old.md', source_path: 'old.md', latest_sha256: hash('same') },
    { slug: 'other.md', source_path: 'other.md', latest_sha256: hash('next') }, { slug: 'gone.md' }]);
  let attempts = 0;
  server.moveSources = async () => { attempts++; throw new Error('connection failed'); };
  const { counts } = await new FolderSync(root, { remote: server }).run({ prune: true });
  assert.equal(attempts, 1);
  assert.equal(counts.failed, 2);
  assert.equal(counts.renamed, 0);
  assert.deepEqual(server.calls, []);
});

test('moving onto a tracked path does not overwrite the target or prune the original', async (t) => {
  const root = folder(t, { 'a.md': 'first', 'b.md': 'second' }), cacheDir = join(root, '.cache');
  const server = remote([{ slug: 'a.md', source_path: 'a.md', latest_sha256: hash('first') },
    { slug: 'b.md', source_path: 'b.md', latest_sha256: hash('second') }]);
  const sync = new FolderSync(root, { remote: server, cacheDir });
  await sync.run();
  renameSync(join(root, 'a.md'), join(root, 'b.md'));
  const cache = localFiles(root, cacheDir);
  cache.inspect('b.md');
  if (!cache.priorFile('b.md')) return t.skip('filesystem lacks stable file identity');
  for (const dryRun of [true, false]) {
    const { counts } = await sync.run({ prune: true, dryRun });
    assert.equal(counts.failed, 1);
    assert.equal(counts.trashed, 0);
  }
  assert.deepEqual(server.calls, []);
});

test('a local file cannot take the address of a moved page in either sort order', async (t) => {
  for (const destination of ['a.md', 'z.md']) {
    const root = folder(t, { '0.png': 'unrelated', 'm.md': '# Revised original', [destination]: '# Different file' });
    const server = remote([
      { slug: destination, source_path: 'm.md', body: '# Original' },
      { slug: 'old.md', source_path: 'gone.md' },
    ]);
    const sync = new FolderSync(root, { remote: server });
    for (const dryRun of [true, false]) {
      await assert.rejects(sync.run({ dryRun, prune: true }), (error) => {
        assert.match(error.message, /page name collision/);
        assert.ok(error.message.includes('m.md') && error.message.includes(destination));
        return true;
      });
      assert.deepEqual(server.calls, []);
    }
  }
});

test('a skipped draft or unreadable notebook cannot lose its moved page to a second local file', async t => {
  for (const [original, body, slug, other] of [
    ['z.md', '---\ndraft: true\n---\n# Draft', 'a.md', '# Different file'],
    ['z.ipynb', '{"cells":{}}', 'a.ipynb', '{"cells":[]}'],
  ]) {
    const root = folder(t, { [slug]: other, [original]: body });
    const server = remote([{ slug, source_path: original }]);
    await assert.rejects(new FolderSync(root, { remote: server }).run({ prune: true }), /page name collision/);
    assert.deepEqual(server.calls, []);
  }
});

test('a legacy flat address and its redirect are reserved during path migration', async t => {
  const root = folder(t, { 'one/A.md': '# Legacy', 'one-a.md': '# New', '0.html': 'Unrelated' });
  const server = remote([{ slug: 'one-A.md', source_path: 'one/A.md' }]);
  server.listSourcePages = async () => []; // legacy address belongs to another checkout
  for (const migratePaths of [false, true]) {
    await assert.rejects(new FolderSync(root, { remote: server }).run({ migratePaths }), /page name collision/);
    assert.deepEqual(server.calls, []);
  }
});

test('a normalized duplicate sorting first cannot overwrite the tracked spelling', async t => {
  const root = folder(t, { 'a b.md': '# Different file', 'a-b.md': '# Revised' });
  const server = remote([{ slug: 'a-b.md', source_path: 'a-b.md', latest_sha256: hash('# Original') }]);
  const events = [];
  const sync = new FolderSync(root, { remote: server, onEvent: event => events.push(event) });
  const preview = await sync.run({ dryRun: true, prune: true });
  assert.deepEqual(server.calls, []);
  const result = await sync.run({ prune: true });
  assert.deepEqual(result.counts, preview.counts);
  assert.deepEqual(server.calls, [['put', 'a-b.md']]);
  assert.equal(server.pages.get('a-b.md').metadata.path, 'a-b.md');
  assert.equal(server.pages.get('a-b.md').body.toString(), '# Revised');
  assert.deepEqual(events[0], { type: 'duplicate', path: 'a b.md', previous: 'a-b.md', name: 'a-b.md' });
});

test('a local rename reserves its custom server address before any source moves', async t => {
  const root = folder(t, { 'a.md': '# Different file', 'z.md': '# Original' });
  const server = remote([{ slug: 'a.md', source_path: 'old.md', latest_sha256: hash('# Original') }]);
  const sync = new FolderSync(root, { remote: server });
  for (const migratePaths of [false, true]) {
    await assert.rejects(sync.run({ migratePaths, prune: true }), /page name collision: z\.md and a\.md/);
    assert.deepEqual(server.calls, []);
  }
});

test('case-only renames publish a version even when the contents are identical', async (t) => {
  const root = folder(t, { 'note.md': '# Same' });
  const server = remote([{ slug: 'Note.md', source_path: 'Note.md', body: '# Same' }]);
  const { counts } = await new FolderSync(root, { remote: server }).run({ prune: true });
  assert.equal(counts.renamed, 1);
  assert.equal(counts.trashed, 0);
  assert.equal(server.pages.get('note.md').metadata.rename_from, 'Note.md');
});

test('asset collision preflight finishes before consulting the remote', async (t) => {
  const root = folder(t, { 'a/Chart one.png': 'a', 'b/chart-one.PNG': 'b' });
  const inaccessible = new Proxy({}, { get() { throw new Error('remote must not be consulted'); } });
  await assert.rejects(new FolderSync(root, { remote: inaccessible }).run({ prune: true }), /asset name collision/);
});

test('HTTP adapter gathers all pages and only translates the missing-page error', async () => {
  const requests = [];
  const adapter = syncRemote(async (method, path) => {
    requests.push([method, path]);
    if (path.includes('offset=0')) return Array.from({ length: 500 }, (_, i) => ({ slug: `p${i}.md` }));
    if (path.includes('offset=500')) return [{ slug: 'last.md' }];
    throw new Error(path.endsWith('absent.md') ? 'no such artifact' : 'bad token');
  });
  const pages = await adapter.listSourcePages('/my notes');
  assert.equal(pages.length, 501);
  assert.match(requests[0][1], /source=%2Fmy%20notes&limit=500&offset=0$/);
  assert.equal(await adapter.findPage('absent.md'), null);
  await assert.rejects(adapter.findPage('private.md'), /bad token/);
});

test('a shifting inventory cannot authorize uploads or pruning', async (t) => {
  const root = folder(t, { 'new.md': 'new' });
  const requests = [];
  const remote = syncRemote(async (method, path) => {
    requests.push(method);
    if (path.includes('offset=0')) return Array.from({ length: 500 }, (_, i) => ({ slug: `p${i}.md` }));
    return [{ slug: 'p499.md' }];
  });
  await assert.rejects(new FolderSync(root, { remote }).run({ prune: true }), /inventory changed/);
  assert.deepEqual(requests, ['GET', 'GET']);
});

test('a large no-op uses only the paginated inventory, even for moved pages and duplicates', async (t) => {
  const paths = Array.from({ length: 1001 }, (_, i) => `notes/${i}.md`);
  const root = folder(t, Object.fromEntries(paths.map((path) => [path, path])));
  const inventory = paths.map((path) => ({ slug: 'archive/' + path, source_path: path, state: 'active', latest_sha256: hash(path) }));
  writeFileSync(join(root, 'a b.md'), 'winner');
  writeFileSync(join(root, 'a-b.md'), 'duplicate');
  inventory.push({ slug: 'a-b.md', source_path: 'a b.md', state: 'active', latest_sha256: hash('winner') });
  const requests = [], events = [];
  const api = async (method, path, { auth }) => {
    const url = new URL(path, 'http://server');
    const offset = Number(url.searchParams.get('offset'));
    requests.push([method, url.pathname, auth, url.searchParams.get('state'), offset]);
    return url.searchParams.get('state') === 'active' ? inventory.slice(offset, offset + 500) : [];
  };
  const { counts } = await new FolderSync(root, { remote: syncRemote(api), onEvent: (e) => events.push(e) }).run({ prune: true });
  assert.equal(counts.unchanged, 1002);
  assert.deepEqual(events, [{ type: 'duplicate', path: 'a-b.md', previous: 'a b.md', name: 'a-b.md' }]);
  assert.deepEqual(requests, [0, 500, 1000].map((offset) => ['GET', '/api/artifacts', 'required', 'active', offset])
    .concat([['GET', '/api/artifacts', 'required', 'trashed', 0]]));
});

test('bulk probes cover nested and legacy addresses and publish only the first duplicate', async (t) => {
  const files = Object.fromEntries(Array.from({ length: 251 }, (_, i) => [`notes/${i}.md`, String(i)]));
  const root = folder(t, { ...files, 'notes/A B.md': 'one', 'notes/A-B.md': 'two' });
  const batches = [], server = remote();
  server.lookupPages = async (names) => {
    batches.push(names.length);
    return names.map((name) => name === 'notes-0.md'
      ? { slug: name, source_path: 'notes/0.md', state: 'active', can_edit: true, latest_sha256: hash('0') } : null);
  };
  server.findPage = async () => assert.fail('no individual lookups');
  const events = [];
  const { counts, flat } = await new FolderSync(root, { remote: server, onEvent: (e) => events.push(e) }).run();
  assert.deepEqual(batches, [500, 4]);
  assert.deepEqual(flat, [['notes-0.md', 'notes/0.md']]);
  assert.equal(counts.unchanged, 1);
  assert.equal(counts.new, 251);
  assert.equal(counts.skipped, 1);
  assert.equal(server.pages.get('notes/A-B.md').body.toString(), 'one');
  assert.equal(events.at(-1).type, 'duplicate');
});

test('bounded uploads finish before pruning, even when an early file fails last', async (t) => {
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`file-${i}.md`, 'new']));
  const root = folder(t, files);
  const server = remote([{ slug: 'gone.md' }, ...Object.keys(files).map((slug) =>
    ({ slug, source_path: slug, latest_sha256: hash('old') }))]);
  server.findPage = async () => assert.fail('known updates need no history');
  let active = 0, peak = 0, finished = 0;
  const last = Promise.withResolvers();
  server.putPage = async (name) => {
    peak = Math.max(peak, ++active);
    if (name === 'file-0.md') { await last.promise; active--; throw new Error('late failure'); }
    await new Promise((resolve) => setImmediate(resolve));
    active--;
    if (++finished === 39) last.resolve();
    return { url: '/' + name };
  };
  const events = [];
  const { counts } = await new FolderSync(root, { remote: server, onEvent: (e) => events.push(e) }).run({ prune: true });
  assert.ok(peak > 1 && peak <= 12);
  assert.equal(active, 0);
  assert.equal(counts.failed, 1);
  assert.equal(counts.updated, 39);
  assert.deepEqual(server.calls, []);
  assert.deepEqual(events.map((e) => e.path), Object.keys(files).sort());
});

test('an unsupported lookup route falls back, malformed or failed batches prevent writes and pruning', async (t) => {
  const root = folder(t, { 'page.md': 'same' });
  for (const mode of ['unsupported', 'partial', 'error']) {
    const calls = [];
    const api = async (method, path, { auth }) => {
      calls.push([method, path.split('?')[0], auth]);
      if (path.includes('inventory=1')) return path.includes('state=active') ? [{ slug: 'gone.md' }] : [];
      if (path === '/api/sync/lookup') {
        if (mode === 'partial') return [];
        if (mode === 'error') throw new Error('bad token');
        throw Object.assign(new Error('no route'), { status: 404 });
      }
      if (method === 'GET') return { slug: 'page.md', versions: [{ sha256: hash('same') }] };
    };
    const { counts } = await new FolderSync(root, { remote: syncRemote(api) }).run({ prune: true });
    assert.ok(calls.every(([, , auth]) => auth === 'required'));
    if (mode === 'unsupported') {
      assert.equal(counts.unchanged, 1);
      assert.equal(counts.trashed, 1);
    } else {
      assert.equal(counts.failed, 1);
      assert.equal(calls.length, 3);
      assert.equal(calls.at(-1)[1], '/api/sync/lookup');
    }
  }
});

test('cache hits still reconcile remote edits, local drafts and changes with a restored mtime', async (t) => {
  const root = folder(t, { 'A.md': 'first' }), cacheDir = join(root, '.cache'), path = join(root, 'A.md');
  const server = remote([{ slug: 'A.md', source_path: 'A.md', latest_sha256: hash('first') }]);
  const run = (opts) => new FolderSync(root, { remote: server, cacheDir }).run(opts);
  const stamp = new Date('2020-01-01');
  utimesSync(path, stamp, stamp);
  assert.equal((await run({ dryRun: true })).counts.unchanged, 1);
  assert.equal(existsSync(cacheDir), false);
  assert.equal((await run()).counts.unchanged, 1);
  assert.equal(localFiles(root, cacheDir).inspect('A.md').body, undefined);
  server.pages.get('A.md').latest_sha256 = hash('remote edit');
  assert.equal((await run()).counts.updated, 1);
  assert.equal(server.pages.get('A.md').body.toString(), 'first');
  writeFileSync(path, 'other');
  utimesSync(path, stamp, stamp);
  assert.equal((await run()).counts.updated, 1);
  assert.equal(server.pages.get('A.md').body.toString(), 'other');
  writeFileSync(path, '---\npublish: false\n---\n# Private');
  assert.equal((await run()).counts.skipped, 1);
  assert.equal((await run()).counts.skipped, 1);
  assert.equal(server.calls.length, 2);
});

test('one history walk picks the latest subject per literal path relative to the sync root', async (t) => {
  const paths = ['[1].md', 'not a pattern.md', 'line\nbreak.md', 'sub/日本語.md'];
  const root = folder(t, Object.fromEntries(paths.map((p) => ['content/' + p, p])));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } });
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'first');
  const content = join(root, 'content');
  writeFileSync(join(content, paths[0]), 'edited');
  git('commit', '-qam', 'second');
  const notes = await commitNotes(content, [...paths, 'untracked.md']);
  assert.deepEqual(paths.map((p) => notes.get(p)), ['second', 'first', 'first', 'first']);
  assert.equal(notes.has('untracked.md'), false);
});
