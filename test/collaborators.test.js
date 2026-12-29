// Exercise the same HTTP boundaries on Node SQLite (PostgreSQL with TEST_DATABASE_URL)
// and the Durable Object SQLite adapter. All identities go through real credentials.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import WebSocket from 'ws';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DurableSqlite } from '../cloudflare/sqlite.js';
import { Store } from '../src/store.js';
import { fakeStorage } from './durable-storage.js';
import { backend, testDatabase } from './fixture.js';
import { fixture } from './page-fixture.js';

for (const kind of process.env.TEST_WRANGLER ? ['workerd'] : [backend, 'durable']) {
  test(kind + ' • an owner can invite two accounts and remove one without rotating the link', async (t) => {
    const { request, get, invite, revoke } = await fixture(t, kind);
    const path = '/api/artifacts/draft.md';
    const page = await request('owner', 'PUT', path + '?visibility=private', '# Private draft', 201);
    await get('viewer', page.url, 404);
    await invite(' Viewer ', 'viewer');
    await invite('commenter');
    for (const url of [page.url, '/history/draft.md', path, path + '/comments', path + '/versions/1', '/?scope=shared', '/api/search?q=draft']) {
      const headers = await request('viewer', 'HEAD', url);
      assert.match(headers.get('cache-control'), /no-store/, url);
      assert.equal(headers.has('access-control-allow-origin'), false, url);
    }
    assert.equal((await request(null, 'HEAD', '/api/search?q=draft')).get('access-control-allow-origin'), '*');
    assert.deepEqual(await get('owner', path + '/collaborators'), [
      { name: 'commenter', role: 'commenter' }, { name: 'viewer', role: 'viewer' },
    ]);
    assert.match(await get('viewer', page.url), /Private draft/);
    assert.doesNotMatch(await get('viewer', page.url), /\?move=1/);
    const meta = await get('viewer', path);
    assert.equal(meta.role, 'viewer');
    assert.equal(meta.share_url, undefined);
    await revoke('viewer');
    await get('viewer', page.url, 404);
    assert.equal((await get('commenter', path)).role, 'commenter');
    assert.equal((await get('owner', path)).share_url, page.share_url);
    assert.match(await get(null, page.share_url), /Private draft/);
  });

  test(kind + ' • invite suggestions name only people the owner can already see, unless they are an admin', async (t) => {
    const { store, request, get, invite } = await fixture(t, kind);
    if (!store) return t.skip('needs direct access to the store');
    const user = (name) => { store.createUser(name); return store.one('SELECT * FROM users WHERE name = ?', name); };
    const [author, mate, reader, hidden, odd] = ['sug-author', 'sug-mate', 'sug-reader', 'sug-hidden', 'x-sug_odd'].map(user);
    const owner = store.one("SELECT * FROM users WHERE name = 'owner'");
    const path = '/api/artifacts/draft.md';
    await request('owner', 'PUT', path + '?visibility=private', '# Draft', 201);
    const find = (q) => store.invitees({ ...owner, is_admin: 0 }, 'draft.md', q);
    assert.deepEqual(find('sug'), []);
    store.putVersion(author.id, 'theirs.md', Buffer.from('# Public'));
    store.putVersion(hidden.id, 'secret.md', Buffer.from('# Private'), { visibility: 'private' });
    store.putVersion(owner.id, 'other.md', Buffer.from('# Other'), { visibility: 'private' });
    store.setCollaborator(owner.id, 'other.md', reader.name, 'viewer');
    const admin = store.one("SELECT * FROM users WHERE is_admin = 1") ?? { ...hidden, is_admin: 1 };
    store.createTeam({ ...admin, is_admin: 1 }, 'suggesters');
    for (const name of ['owner', mate.name]) store.setTeamMember({ ...admin, is_admin: 1 }, 'suggesters', name);
    assert.deepEqual(find('SUG'), ['sug-author', 'sug-mate', 'sug-reader']);
    // An admin sees every account, those that start with it first. Wildcards are only text.
    const all = (q) => store.invitees({ ...owner, is_admin: 1 }, 'draft.md', q);
    assert.deepEqual(all('sug'), ['sug-author', 'sug-hidden', 'sug-mate', 'sug-reader', odd.name]);
    assert.deepEqual(all('sug_'), [odd.name]);
    for (const q of ['%', '!', '', ' ']) assert.deepEqual(all(q), [], q);
    assert.ok(!all('owner').includes('owner'));
    store.setCollaborator(owner.id, 'draft.md', mate.name, 'viewer');
    assert.deepEqual(find('sug'), ['sug-author', 'sug-reader']);
    // Only the page's owner may ask.
    await invite('editor');
    await get('editor', path + '/invitees?q=sug', 403);
    await get(null, path + '/invitees?q=sug', 401);
    await request('owner', 'POST', path + '/visibility?to=public');
    await get('owner', path + '/invitees?q=sug', 409);
  });

  test(kind + ' • comment writes require current permission, even for an old thread ID', async (t) => {
    const { get, request, invite, revoke } = await fixture(t, kind);
    const path = '/api/artifacts/draft.md', comments = path + '/comments';
    await request('owner', 'PUT', path + '?visibility=private', '# Draft', 201);
    for (const user of ['viewer', 'commenter', 'editor']) await invite(user);
    const thread = await request('commenter', 'POST', comments, { body: 'Please check' }, 201);
    const reply = await request('editor', 'POST', comments, { body: 'Sure', parent: thread.id }, 201);
    const url = '/api/comments/' + thread.id;
    assert.deepEqual((await get('viewer', comments)).map((c) => c.can_change), [false, false]);
    assert.deepEqual((await get('editor', comments)).map((c) => c.can_change), [false, true]);
    assert.equal((await get('viewer', comments))[0].body, 'Please check');
    await request('viewer', 'POST', comments, { body: 'No' }, 403);
    await request('viewer', 'POST', comments, { body: 'No', parent: thread.id }, 403);
    await request('editor', 'POST', url + '/resolve', null, 403);
    await request('editor', 'DELETE', url, null, 403);
    const feedback = '/api/feedback/draft.md';
    assert.equal((await get('commenter', feedback)).threads[0].can_resolve, true);
    await invite('commenter', 'viewer');
    assert.equal((await get('commenter', feedback)).threads[0].can_resolve, false);
    await request('commenter', 'POST', url + '/resolve', null, 403);
    await request('owner', 'POST', url + '/resolve');
    await request('commenter', 'POST', url + '/resolve?undo=1', null, 403);
    await request('commenter', 'DELETE', url, null, 403);
    await revoke('commenter');
    await request('commenter', 'DELETE', url, null, 404);
    await request('commenter', 'POST', url + '/resolve?undo=1', null, 404);
    await get('commenter', feedback, 404);
    await request('owner', 'POST', url + '/resolve?undo=1');
    await request('owner', 'DELETE', path);
    await request('editor', 'DELETE', '/api/comments/' + reply.id, null, 404);
    await request('owner', 'POST', path + '/restore');
    await request('owner', 'DELETE', url);
    assert.deepEqual(await get('viewer', comments), []);
  });

  test(kind + ' • private permission matrix for accounts, history, editing and owner actions', async (t) => {
    const { get, request, invite, store } = await fixture(t, kind);
    const slug = 'team/draft.md', path = '/api/artifacts/' + slug;
    const page = await request('owner', 'PUT', path + '?visibility=private', '# First', 201);
    await request('owner', 'PUT', path, '# Current');
    for (const name of ['viewer', 'commenter', 'editor']) await invite(name, name, slug);
    // Settings for public wikis must have no bearing on a private role.
    store?.setEditing('open');
    for (const [user, read, comment, edit, own] of [
      [null, false, false, false, false],
      ['other', false, false, false, false],
      ['admin', false, false, false, false],
      ['viewer', true, false, false, false],
      ['commenter', true, true, false, false],
      ['editor', true, true, true, false],
      ['owner', true, true, true, true],
    ]) {
      const meta = await get(user, path, read ? 200 : 404);
      if (read) {
        assert.equal(meta.role, user);
        assert.equal(meta.can_comment, comment);
        assert.equal(meta.can_edit, edit);
        assert.equal(meta.can_manage_collaborators, own);
        assert.equal(meta.can_move, own);
        assert.equal(meta.share_url, own ? page.share_url : undefined);
        assert.equal(meta.collaborators, undefined);
      }
      for (const url of [page.url, '/pages/' + slug + '?v=1', page.url + '?preview=1', page.url + '?embed=1',
        page.url + '?format=md', page.url + '?format=md&v=1',
        '/history/' + slug, '/review/' + slug + '/changes', path + '/diff', path + '/versions/1',
        path + '/versions/1?format=md', path + '?summary=version&v=1', path + '/comments']) {
        const body = await get(user, url, read ? 200 : 404);
        if (!own) assert.ok(!JSON.stringify(body).includes(page.share_url.slice(3)), url);
      }
      const denied = !user ? 401 : read ? 403 : 404;
      await request(user, 'POST', path + '/comments', { body: 'Feedback' }, comment ? 201 : denied);
      if (!own) {
        for (const [method, url, body] of [
          ['GET', path + '/collaborators'], ['PUT', path + '/collaborators', { name: 'other', role: 'editor' }],
          ['DELETE', path + '/collaborators?name=viewer'], ['POST', path + '/share'], ['POST', path + '/visibility?to=public'],
          ['DELETE', path], ['DELETE', path + '?purge=1'], ['POST', path + '/restore'], ['GET', path + '/links'],
          ['POST', path + '/links', { max_views: 1 }], ['POST', path + '/team?to='], ['GET', path + '/views'], ['POST', '/api/moves', { moves: [{ from: slug, to: 'moved.md' }] }],
        ]) await request(user, method, url, body, denied);
      }
      const result = await request(user, 'PUT', path, '# New version by ' + user, edit ? 200 : !user ? 401 : read ? 403 : 409);
      if (edit) {
        assert.equal(result.versions.at(-1).author, user);
        assert.equal(result.owner, 'owner');
        assert.equal(result.visibility, 'private');
        assert.equal(result.share_url, own ? page.share_url : undefined);
        await request(user, 'PUT', path + '?base=1', 'stale', 409);
      }
      await request(user, 'POST', path + '/versions/1/restore', undefined, edit ? 200 : denied);
      const { results } = await request(user, 'POST', '/api/tags', { pages: [slug], add: ['edit'] }, user ? 200 : 401);
      if (user) assert.equal(!!results[0].error, !edit);
    }
    for (const option of ['visibility=public', 'source=takeover', 'path=other.md', 'rename_from=other.md', 'name=takeover']) {
      await request('editor', 'PUT', path + '?' + option, '# Change', 403);
    }
    assert.equal((await get('owner', path)).share_url, page.share_url);
    await invite('admin', 'viewer', slug);
    await request('admin', 'POST', path + '/pin', undefined, 403);
    await request('editor', 'POST', path + '/pin', undefined, 403);
  });

  test(kind + ' • saved SQL queries and datasets follow the private page through updates and revocation', async (t) => {
    const { request, get, invite, revoke } = await fixture(t, kind);
    const slug = 'shop.html', path = '/api/artifacts/' + slug + '/content';
    const content = {
      title: 'Shop', files: [{ name: 'orders', format: 'csv', data: 'total\n515\n' }],
      queries: [{ name: 'Revenue', sql: 'SELECT sum(total) FROM orders' }],
    };
    const page = await request('owner', 'PUT', path + '?visibility=private', { type: 'sql', content }, 201);
    await get('other', path, 404);
    for (const role of ['viewer', 'commenter', 'editor']) {
      await invite(role, role, slug);
      assert.deepEqual((await get(role, path)).content, content);
      if (role !== 'editor') await request(role, 'PUT', path, { content }, 403);
    }
    const update = { ...content, title: 'New shop' };
    const next = await request('editor', 'PUT', path + '?base=1', { content: update });
    assert.equal(next.latest_version, 2);
    assert.equal(next.share_url, undefined);
    assert.deepEqual((await get('viewer', path + '?v=1')).content, content);
    assert.deepEqual((await get('commenter', path)).content, update);
    await revoke('editor', slug);
    for (const url of [page.url, path, path + '?v=1', path + '?summary=1']) await get('editor', url, 404);
    await request('editor', 'PUT', path, { type: 'sql', content }, 409);
    assert.deepEqual((await get('viewer', path)).content, update);
  });

  test(kind + ' • discovery filters, link caches and search agree on role changes before pagination', async (t) => {
    const { request, get, invite, revoke, store, tokens } = await fixture(t, kind);
    const slug = 'work/brief.md', path = '/api/artifacts/' + slug;
    await request('owner', 'PUT', path + '?visibility=private', '---\ntags: [amber]\naliases: [Beacon, Signalname]\n---\n# Lunar sketch\n\n[[public]]', 201);
    await request('owner', 'PUT', '/api/artifacts/public.md', '# Public page\n\n[[Beacon]]', 201);
    await request('viewer', 'PUT', '/api/artifacts/mine.md?visibility=private', '# Lunar notes', 201);
    await request('other', 'PUT', '/api/artifacts/theirs.md?visibility=private', '# Lunar secret', 201);
    await get(null, '/api/artifacts?scope=shared', 401);
    await get(null, '/?scope=shared&fragment=1', 401);
    assert.doesNotMatch(await get(null, '/?scope=shared'), /Lunar|Signalname/);
    await get('viewer', '/api/artifacts?scope=typo', 400);
    const names = (items) => items.map((p) => p.slug).sort();
    async function check(allowed) {
      const pages = allowed ? ['mine.md', 'public.md', slug] : ['mine.md', 'public.md'];
      assert.deepEqual(names(await get('viewer', '/api/artifacts')), pages);
      const shared = await get('viewer', '/api/artifacts?scope=shared');
      assert.deepEqual(names(shared), allowed ? [slug] : []);
      if (allowed) {
        assert.equal(shared[0].role, 'viewer');
        assert.ok(!shared[0].share_url);
      }
      for (const url of ['/api/artifacts?scope=shared&folder=work&q=lunar&category=amber&owner=owner&limit=1',
        '/api/artifacts?q=Signalname', '/api/artifacts?folder=work', '/api/artifacts?category=amber']) {
        assert.deepEqual(names(await get('viewer', url)), allowed ? [slug] : [], url);
      }
      const matches = await get('viewer', '/api/search?q=lunar&scope=shared');
      assert.equal(matches.count, allowed ? 1 : 0);
      assert.deepEqual((await get('viewer', '/api/search?q=lunar&scope=shared&limit=1&offset=1')).results, []);
      if (allowed) assert.equal(matches.results[0].role, 'viewer');
      assert.deepEqual(await get('viewer', '/api/folders'), allowed ? ['work'] : []);
      assert.deepEqual(await get('viewer', '/api/tags'), allowed ? [{ tag: 'amber', count: 1 }] : []);
      assert.equal((await get('viewer', '/api/stats')).totals.pages, pages.length);
      assert.equal((await get('viewer', '/api/graph')).edges.length, allowed ? 2 : 0);
      await get('viewer', '/work/', allowed ? 200 : 404);
      await get('viewer', '/Beacon', allowed ? 200 : 404);
      assert.equal((await get('viewer', '/llms.txt')).includes('Lunar sketch'), allowed);
      if (store) {
        const viewer = store.userForToken(tokens.viewer).id;
        assert.equal(store.count(viewer, { scope: 'shared', q: 'Lunar' }), allowed ? 1 : 0);
        assert.equal(!!store.previews([slug], viewer)[slug], allowed);
        assert.equal(store.random(viewer, { folder: 'work' }), allowed ? slug : null);
      }
      assert.equal((await get('viewer', '/?scope=shared&fragment=1&q=sketch')).includes('Lunar'), allowed);
      assert.ok(!(await get('viewer', '/?fragment=1&q=sketch')).includes('Lunar')); // the default library stays public
      assert.ok(!(await get(null, '/?q=sketch')).includes('Lunar'));
      // Sandboxed notes cannot read the navigating user's other pages.
      assert.ok(!(await get('viewer', '/public.md')).includes('Lunar sketch'));
    }
    await check(false);
    await invite('viewer', 'viewer', slug);
    await check(true);
    await revoke('viewer', slug);
    await check(false);
  });

  test(kind + ' • private files follow the granting page, never another page readable by the editor', async (t) => {
    const { get, request, invite, revoke } = await fixture(t, kind);
    for (const file of ['figure.svg', 'notes.pdf', 'elsewhere.svg']) {
      await request('owner', 'PUT', '/api/assets/' + file, 'contents-' + file);
    }
    const path = '/api/artifacts/draft.md';
    const draft = await request('owner', 'PUT', path + '?visibility=private', '# Draft\n![[figure.svg]] [[notes.pdf]]', 201);
    await request('owner', 'PUT', path, '# New version without files');
    await request('owner', 'PUT', '/api/artifacts/other.md?visibility=private', '# Restricted\n![[elsewhere.svg]]', 201);
    await invite('editor', 'viewer', 'other.md');
    for (const user of ['viewer', 'commenter', 'editor']) {
      await invite(user);
      assert.equal(await get(user, '/assets/figure.svg'), 'contents-figure.svg');
      assert.deepEqual(await get(user, '/api/assets'), []);
    }
    const from = async (user) => {
      const body = await get(user, '/pages/draft.md?v=1');
      assert.ok(body.includes(Buffer.from('contents-figure.svg').toString('base64')));
      assert.ok(!body.includes(draft.share_url.slice(3)));
      return body.match(/href="(\/assets\/notes.pdf\?from=[^"]+)"/)[1];
    };
    const first = await from('viewer'), second = await from('commenter');
    assert.notEqual(first, second);
    assert.match((await request(null, 'HEAD', first)).get('cache-control'), /no-store/);
    assert.match((await request('viewer', 'HEAD', '/assets/figure.svg')).get('cache-control'), /no-store/);
    assert.equal(await get(null, first), 'contents-notes.pdf');
    await get(null, '/v/' + first.split('=')[1], 404);
    await get(null, first.replace('notes.pdf', 'elsewhere.svg'), 404);
    await get('viewer', '/assets/elsewhere.svg', 404);
    await request('editor', 'PUT', path, '# Stolen\n![[elsewhere.svg]]', 403);
    await request('editor', 'PUT', path, '# Legitimate\n![[figure.svg]] [[future.pdf]]');
    await request('owner', 'PUT', '/api/assets/future.pdf', 'secret');
    await get('viewer', '/assets/future.pdf', 404);
    await request('editor', 'DELETE', '/api/assets/figure.svg', undefined, 403);
    await request('editor', 'PUT', '/api/assets/figure.svg', 'replacement', 409);
    await revoke('viewer');
    await get('viewer', '/assets/figure.svg', 404);
    await get(null, first, 404);
    assert.equal(await get(null, second), 'contents-notes.pdf');
    await invite('viewer');
    await get(null, first, 404); // re-inviting the same account never revives old file links
    assert.equal(await get(null, '/assets/notes.pdf?from=' + draft.share_url.slice(3)), 'contents-notes.pdf');
  });

  test(kind + ' • private bundle and HTML asset URLs are scoped to one grant, version and resource type', async (t) => {
    const { get, request, invite, revoke } = await fixture(t, kind);
    const slug = 'client/report.html', path = '/api/artifacts/' + slug;
    const publish = (user, value, status, query = '') => request(user, 'PUT', '/api/bundles/' + slug + query, {
      files: Object.entries({ 'index.html': '<title>Build</title><img src="/assets/plot.svg"><script src="main.js"></script>', 'main.js': value })
        .map(([path, data]) => ({ path, base64: Buffer.from(data).toString('base64') })),
    }, status);
    await request('owner', 'PUT', '/api/assets/plot.svg', 'plot');
    const page = await publish('owner', 'v1', 201, '?visibility=private');
    for (const role of ['viewer', 'commenter', 'editor']) await invite(role, role, slug);
    await publish('viewer', 'denied', 403);
    await publish('commenter', 'denied', 403);
    const v2 = await publish('editor', 'v2', 200, '?base=1');
    assert.equal(v2.share_url, undefined);
    const compare = [
      page.url + '?v=1&preview=1&compare=1&srcdoc=1', path + '/diff?from=1&to=2&of=files',
      path + '/diff?from=1&to=2&file=main.js', '/review/' + slug + '/changes?from=1&to=2&file=main.js',
    ];
    for (const user of ['viewer', 'commenter', 'editor']) {
      const [before, list, source, rendered] = await Promise.all(compare.map((url) => get(user, url)));
      assert.match(before, /data-html-server-compare/);
      assert.ok(!before.includes(page.share_url.slice(3)));
      assert.deepEqual(list.files.map((f) => [f.path, f.status]), [['main.js', 'modified']]);
      assert.match(source, /-v1\n\+v2/);
      assert.match(rendered, /v2/);
    }
    const document = { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Site': 'same-origin' };
    assert.doesNotMatch(await get('editor', page.url, 200, document), /\?move=1/);
    assert.match(await get('owner', page.url, 200, document), /\?move=1/);
    const files = async (user, url = page.url) => {
      const html = await get(user, url);
      if (user) assert.ok(!html.includes(page.share_url.slice(3)));
      return [html.match(/<base href="([^"]+\/)index.html">/)[1], html.match(/src="(\/assets\/plot.svg\?from=[^"]+)"/)[1]];
    };
    const [link] = await files(null, page.share_url);
    const [viewer, image] = await files('viewer');
    const [editor] = await files('editor');
    const [first] = await files('viewer', page.url + '?v=1&preview=1');
    assert.equal(new Set([viewer, link, editor]).size, 3);
    assert.equal(await get(null, viewer + 'main.js'), 'v2');
    assert.equal(await get(null, first + 'main.js'), 'v1');
    assert.equal(await get(null, image), 'plot');
    await get(null, viewer.replace('/2/', '/1/') + 'main.js', 404);
    await get(null, '/assets/plot.svg?from=' + viewer.split('/').at(-2), 404);
    await request('owner', 'POST', path + '/share');
    await get(null, link + 'main.js', 404);
    assert.equal(await get(null, viewer + 'main.js'), 'v2');
    await request('editor', 'POST', path + '/versions/1/restore');
    const [restored] = await files('viewer');
    assert.equal(await get(null, restored + 'main.js'), 'v1');
    await revoke('viewer', slug);
    for (const url of compare) await get('viewer', url, 404);
    for (const url of [image, first + 'main.js', viewer + 'index.html', restored + 'main.js']) await get(null, url, 404);
    assert.equal(await get(null, editor + 'main.js'), 'v2');
    await invite('viewer', 'viewer', slug);
    await get(null, viewer + 'main.js', 404);
    await request('owner', 'DELETE', path);
    await get(null, editor + 'main.js', 404);
  });

  test(kind + ' • targeted bundle changes require current editor access and a matching invitation snapshot', async (t) => {
    const { request, get, invite, revoke } = await fixture(t, kind);
    const slug = 'reports/patch.html', bundles = '/api/bundles/' + slug, page = '/api/artifacts/' + slug;
    const create = { files: ['index.html', 'plot.js'].map((path) => ({ path,
      base64: Buffer.from(path === 'plot.js' ? 'draw(1)' : '<script src="plot.js"></script>').toString('base64'),
    })) };
    const published = await request('owner', 'PUT', bundles + '?visibility=private', create, 201);
    const changes = [{ op: 'edit', path: 'plot.js', old_text: 'draw(1)', new_text: 'draw(2)' }];
    const patch = (name, base_check, status, dry_run = false) => request(name, 'PATCH', bundles,
      { base_version: 1, base_check, changes, dry_run }, status);
    for (const role of ['viewer', 'commenter', 'editor']) await invite(role, role, slug);
    const file = bundles + '?path=plot.js&v=1';
    for (const user of [null, 'other', 'admin', 'viewer', 'commenter', 'editor', 'owner']) {
      const read = ['viewer', 'commenter', 'editor', 'owner'].includes(user);
      const edit = user === 'owner' || user === 'editor';
      const manifest = await get(user, bundles, read ? 200 : 404);
      const slice = await get(user, file, read ? 200 : 404);
      if (read) {
        assert.equal(manifest.can_edit, edit);
        assert.equal(slice.text, 'draw(1)');
        assert.equal(slice.base_check, manifest.base_check);
        assert.ok(!JSON.stringify(manifest).includes(published.share_url.slice(3)));
      }
      const denied = user == null ? 401 : read ? 403 : 404;
      await patch(user, manifest.base_check, edit ? 200 : denied, true);
      if (!edit) await patch(user, undefined, denied);
    }
    const old = (await get('editor', bundles)).base_check;
    await invite('editor', 'commenter', slug);
    await patch('editor', old, 403);
    await revoke('editor', slug);
    await patch('editor', old, 404);
    await get('editor', file, 404);
    await invite('editor', 'editor', slug);
    const conflict = await patch('editor', old, 409);
    assert.equal(conflict.details.code, 'snapshot_conflict');
    const next = await patch('editor', (await get('editor', bundles)).base_check, 200);
    assert.equal(next.version, 2);
    assert.equal(next.share_url, undefined);
    assert.equal((await get('viewer', bundles + '?path=plot.js')).text, 'draw(2)');
    assert.equal((await get('viewer', file)).text, 'draw(1)');
    const meta = await get('owner', page);
    assert.equal(meta.owner, 'owner');
    assert.equal(meta.share_url, published.share_url);
    assert.equal(meta.versions.at(-1).author, 'editor');
  });

  test(kind + ' • Needs my review follows the latest version independently for each invited reviewer', async (t) => {
    const { get, request, invite, revoke } = await fixture(t, kind);
    const path = '/api/artifacts/draft.md';
    await request('owner', 'PUT', path + '?visibility=private', '# Lunar notes', 201);
    await request('owner', 'PUT', '/api/artifacts/public.md', '# Lunar reports', 201);
    for (const user of ['viewer', 'commenter', 'editor']) await invite(user);
    const pending = async (user, expected) => {
      for (const route of ['/api/artifacts?scope=review', '/api/search?q=lunar&scope=review']) {
        const list = await get(user, route);
        assert.deepEqual((list.results ?? list).map((a) => a.slug), expected ? ['draft.md'] : [], user + route);
      }
      assert.equal((await get(user, path)).needs_review, expected);
    };
    const mark = (user, version, status = 200) => request(user, 'POST', path + '/reviewed', { version }, status);
    await get(null, '/api/artifacts?scope=review', 401);
    await get('editor', '/api/artifacts?scope=review&state=trashed', 400);
    for (const user of ['owner', 'viewer', 'editor', 'commenter']) await pending(user, ['editor', 'commenter'].includes(user));
    await mark('viewer', 1, 403);
    await mark('other', 1, 404);
    await mark('commenter', '1', 400);
    await mark('commenter', 1);
    await pending('commenter', false);
    await pending('editor', true);
    assert.equal((await get('commenter', '/api/artifacts?scope=shared')).length, 1);
    const published = await request('editor', 'PUT', path + '?summary=1', '# Lunar notes 2');
    assert.equal(published.role, 'editor');
    assert.equal(published.can_edit, true);
    assert.equal(published.needs_review, false);
    assert.equal(published.versions, undefined);
    assert.equal(published.share_url, undefined);
    await pending('editor', false);
    await pending('commenter', true);
    await mark('commenter', 1, 409); // stale UI cannot clear a new version
    await request('commenter', 'POST', path + '/comments', { body: 'Historical', version: 1 }, 201);
    await pending('commenter', true);
    const thread = await request('owner', 'POST', path + '/comments', { body: 'Thoughts?' }, 201);
    const reply = await request('commenter', 'POST', path + '/comments', { body: 'Yes', parent: thread.id }, 201);
    await pending('commenter', false);
    assert.equal((await request('commenter', 'DELETE', '/api/comments/' + reply.id)).needs_review, true);
    await pending('commenter', true);
    await mark('commenter', 2);
    const again = await request('commenter', 'POST', path + '/comments', { body: 'On second thought' }, 201);
    assert.equal((await request('commenter', 'DELETE', '/api/comments/' + again.id)).needs_review, false);
    await pending('commenter', false);
    await request('owner', 'PUT', path, '# Lunar notes 3');
    await pending('commenter', true);
    await invite('commenter', 'viewer');
    await pending('commenter', false);
    await revoke('editor');
    assert.deepEqual(await get('editor', '/api/artifacts?scope=review'), []);
    await get('editor', path + '/versions/1?format=md', 404);
    await get('editor', path + '?summary=version&v=1', 404);
  });

  test(kind + ' • grants follow identity, pause in trash and on public pages, and disappear on account deletion or purge', async (t) => {
    const { get, request, invite, revoke, tokens, store } = await fixture(t, kind);
    const path = '/api/artifacts/draft.md';
    await request('owner', 'PUT', path + '?visibility=private', '# Draft', 201);
    for (const [body, status] of [
      [{ name: 'owner', role: 'viewer' }, 400], [{ name: 'other', role: 'owner' }, 400],
      [{ name: 'other', role: null }, 400], [{ name: 'other', role: ['editor'] }, 400],
      [{ name: 3, role: 'viewer' }, 400], [{ name: '  ', role: 'editor' }, 400],
      [{ name: 'absent', role: 'viewer' }, 404], [{ name: 'ci', role: 'editor' }, 404],
    ]) await request('owner', 'PUT', path + '/collaborators', body, status);
    assert.ok(!(await get('admin', '/api/users')).some((u) => u.name === 'absent'));
    await get('ci', path + '/collaborators', 403);
    await invite('editor', 'viewer');
    await invite('editor', 'editor');
    await invite('editor', 'editor');
    await invite('commenter');
    await request('owner', 'POST', '/api/moves', { moves: [{ from: 'draft.md', to: 'private/work.md' }] });
    const slug = 'private/work.md', moved = '/api/artifacts/' + slug;
    await request('owner', 'PUT', path + '/collaborators', { name: 'other', role: 'editor' }, 404);
    assert.equal((await get('editor', path)).can_edit, true);
    const { token } = await request('editor', 'POST', '/api/me/token');
    await get('editor', path, 401);
    tokens.editor = token;
    assert.equal((await get('editor', moved)).role, 'editor');
    await request('owner', 'DELETE', moved);
    await get('editor', moved, 404);
    assert.deepEqual(await get('editor', '/api/artifacts?state=trashed'), []);
    assert.deepEqual(await get('editor', '/api/artifacts?scope=shared'), []);
    await request('owner', 'PUT', moved + '/collaborators', { name: 'other', role: 'viewer' }, 409);
    await revoke('commenter', slug);
    await request('owner', 'POST', moved + '/restore');
    assert.equal((await get('editor', moved)).can_edit, true);
    await get('commenter', moved, 404);
    assert.deepEqual(await get('owner', moved + '/collaborators'), [{ name: 'editor', role: 'editor' }]);
    const link = (await request('owner', 'POST', moved + '/visibility?to=public')).share_url;
    await get(null, moved);
    const publicPage = await get('editor', moved);
    assert.deepEqual([publicPage.can_edit, publicPage.can_comment, publicPage.role], [false, true, null]);
    assert.deepEqual(await get('editor', '/api/artifacts?scope=shared'), []);
    await request('owner', 'PUT', moved + '/collaborators', { name: 'viewer', role: 'viewer' }, 409);
    if (store) {
      store.setEditing('open');
      await request('other', 'PUT', moved, '# Public revision');
    }
    await request('admin', 'POST', moved + '/pin');
    await request('owner', 'POST', moved + '/visibility?to=private');
    await get(null, link, 404);
    await get('other', moved, 404);
    assert.equal((await get('editor', moved)).can_edit, true);
    await invite('other', 'viewer', slug);
    await request('other', 'PUT', moved, '# Not the editor', 403);
    await request('other', 'POST', moved + '/comments', { body: 'No' }, 403);
    await request('admin', 'DELETE', '/api/users/editor');
    tokens.editor = (await request('admin', 'POST', '/api/users', { name: 'editor' }, 201)).token;
    await get('editor', moved, 404);
    await request('owner', 'DELETE', moved);
    await request('owner', 'DELETE', moved + '?purge=1');
    await request('owner', 'PUT', moved + '?visibility=private', '# New identity', 201);
    await get('other', moved, 404);
    assert.deepEqual(await get('owner', moved + '/collaborators'), []);
  });

  test(kind + ' • raw asset links in a private note work for a reader without disclosing the page link', async (t) => {
    const { request, get, invite, revoke } = await fixture(t, kind);
    await request('owner', 'PUT', '/api/assets/diagram.svg', '<svg/>');
    await request('owner', 'PUT', '/api/assets/paper.pdf', 'paper');
    const text = '# Resources\n\n<img src="/assets/diagram.svg"> [Read](/assets/paper.pdf)';
    const draft = await request('owner', 'PUT', '/api/artifacts/draft.md?visibility=private', text, 201);
    await invite('viewer');
    const note = await get('viewer', draft.url);
    assert.ok(!note.includes(draft.share_url.slice(3)));
    const keys = [...note.matchAll(/(?:href|src)="(\/assets\/(?:diagram.svg|paper.pdf)\?from=[^"]+)"/g)].map((m) => m[1]);
    assert.equal(keys.length, 2);
    assert.deepEqual(await Promise.all(keys.map((url) => get(null, url))), ['<svg/>', 'paper']);
    assert.equal(await get('viewer', '/api/artifacts/draft.md/versions/1'), text);
    await revoke('viewer');
    for (const key of keys) await get(null, key, 404);
  });

  test(kind + ' • team access, named permissions and open discussions follow the current audience', async (t) => {
    const { get, request, invite, revoke } = await fixture(t, kind);
    const page = '/api/artifacts/draft.md';
    await request('admin', 'POST', '/api/teams', { name: 'design', maintainers: ['owner'], members: ['viewer', 'other'] }, 201);
    await request('owner', 'PUT', page + '?visibility=private&team=design', '# Draft', 201);
    for (const user of ['admin', 'other', 'viewer']) await get(user, page, 404);
    await invite('viewer');
    await invite('commenter');
    await invite('editor');
    await request('viewer', 'PUT', page, 'Cannot rely on a team membership', 403);
    const note = await request('commenter', 'POST', page + '/comments', { body: 'Check this', quote: 'Draft' }, 201);
    for (const user of ['viewer', 'commenter', 'editor', 'owner']) {
      const { comments } = await get(user, '/api/comments?page=draft.md');
      assert.equal(comments[0].id, note.id);
      assert.equal(comments[0].quote, 'Draft');
      if (user !== 'owner') assert.deepEqual((await get(user, '/api/comments')).comments, []);
    }
    await request('editor', 'POST', page + '/team?to=design', undefined, 403);
    const team = await request('owner', 'POST', page + '/visibility?to=team');
    for (const user of ['commenter', 'editor']) {
      await get(user, page, 404);
      assert.deepEqual(await get(user, '/api/artifacts?scope=shared'), []);
    }
    for (const user of ['admin', 'viewer', 'other']) {
      const info = await get(user, page);
      assert.deepEqual([info.role, info.can_edit, info.share_url], [null, user !== 'admin', team.share_url]);
    }
    const comment = await request('other', 'POST', page + '/comments', { body: 'Team review' }, 201);
    await request('other', 'POST', '/api/comments/' + comment.id + '/resolve');
    await revoke('commenter');
    await request('owner', 'POST', page + '/visibility?to=private');
    await get(null, team.share_url, 404);
    await get('commenter', page, 404);
    await request('other', 'DELETE', '/api/comments/' + comment.id, undefined, 404);
    assert.equal((await get('viewer', page)).can_edit, false);
    assert.equal((await get('editor', page)).can_edit, true);
  });

  test(kind + ' • public pages keep their asset URLs on direct visits and through existing links', async (t) => {
    const { get, request } = await fixture(t, kind);
    await request('owner', 'PUT', '/api/assets/photo.svg', '<svg/>');
    for (const slug of ['public.html', 'public.md']) {
      const page = await request('owner', 'PUT', '/api/artifacts/' + slug, '<img src="/assets/photo.svg?colour=red#chart">', 201);
      for (const path of [page.url, page.share_url]) {
        const body = await get(null, path);
        assert.ok(body.includes('src="/assets/photo.svg?colour=red#chart"'), path);
        assert.ok(!body.includes('/assets/photo.svg?from='), path);
      }
    }
  });

  test(kind + ' • limited links count visits separately from named access', async (t) => {
    const { get, request, invite, revoke } = await fixture(t, kind);
    const path = '/api/artifacts/brief.html';
    await request('owner', 'PUT', '/api/assets/diagram.png', 'image');
    const image = '<img src="/assets/diagram.png?width=300#total">';
    const first = await request('owner', 'PUT', path + '?visibility=private', '<p>First draft</p>' + image, 201);
    const link = await request('owner', 'POST', path + '/links', { max_views: 2, password: 'open sesame', version: 1 }, 201);
    const url = new URL(link.url).pathname;
    await request('owner', 'PUT', path, '<p>Second draft</p>');
    await invite('viewer', 'viewer', first.slug);
    await invite('editor', 'editor', first.slug);
    await get('viewer', url, 401, { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0 test' });
    await request('editor', 'DELETE', '/api/links/' + link.id, undefined, 403);
    assert.match(await get('viewer', first.url), /Second draft/);
    assert.equal((await get('owner', path + '/links'))[0].views, 0);
    await revoke('viewer', first.slug);
    await get('viewer', first.url, 404);
    const open = () => request(null, 'POST', url, 'password=open+sesame', 200,
      { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'text/html', 'User-Agent': 'Mozilla/5.0' });
    const limited = await open();
    assert.match(limited, /First draft/);
    assert.ok(limited.includes(image));
    assert.ok((await get(null, first.share_url + '?v=1')).includes(image));
    const named = await get('editor', first.url + '?v=1');
    const src = named.match(/src="(\/assets\/diagram.png\?from=[^"]+&width=300#total)"/)[1];
    assert.equal(await get(null, src), 'image');
    await request('owner', 'DELETE', '/api/links/' + link.id);
    assert.equal((await get('editor', path)).role, 'editor');
    assert.match(await get(null, first.share_url), /Second draft/);
    await request('owner', 'POST', path + '/share');
    await get(null, first.share_url, 404);
    assert.equal((await get('editor', path)).role, 'editor');
  });

  test(kind + ' • an upload plan, personal pins and data access are rechecked after a role change', async (t) => {
    const { get, request, invite, revoke } = await fixture(t, kind);
    const slug = 'board.html', path = '/api/artifacts/' + slug;
    const html = '<meta name="html-server-data" content="shared-write=anyone"><p>Voting</p>';
    await request('owner', 'PUT', path + '?visibility=private', html, 201);
    for (const user of ['viewer', 'commenter', 'editor']) await invite(user, user, slug);
    const plan = async (user) => (await request(user, 'POST', '/api/upload-plan', { files: [{ kind: 'page', path: slug }] })).results[0];
    const { check } = await plan('editor');
    assert.ok(check);
    const change = (user, status) => request(user, 'PUT', path + '/data', { scope: 'shared', key: 'count', value: 2 }, status);
    await change('editor', 200);
    for (const user of ['viewer', 'commenter']) {
      assert.equal((await plan(user)).status, 403);
      await change(user, 403);
      assert.equal((await get(user, path + '/data')).items[0].value, 2);
      // Data of their own is theirs to keep and delete; what others see is not.
      await request(user, 'PUT', path + '/data', { scope: 'mine', key: 'seen', value: user });
      await request(user, 'PUT', path + '/data', { scope: 'each', key: 'vote', value: 1 }, 403);
      assert.deepEqual((await get(user, path + '/data?scope=mine')).items.map((i) => i.value), [user]);
      assert.deepEqual((await get('owner', path + '/data?scope=mine')).items, []);
      await request(user, 'DELETE', path + '/data?scope=mine', undefined, 403); // only the owner empties a scope
      assert.equal((await request(user, 'DELETE', path + '/data?scope=mine&key=seen')).deleted, 1);
    }
    await request('owner', 'PUT', '/api/artifacts/plain.html?visibility=private', '<p>Keeps nothing</p>', 201);
    await invite('viewer', 'viewer', 'plain.html');
    await request('viewer', 'PUT', '/api/artifacts/plain.html/data', { scope: 'mine', key: 'seen', value: 1 }, 403);
    await request('editor', 'POST', path + '/my-pin');
    assert.equal((await get('editor', '/api/recent')).pinned[0].role, 'editor');
    await invite('editor', 'viewer', slug);
    assert.equal((await get('editor', '/api/recent')).pinned[0].role, 'viewer');
    await request('editor', 'PUT', path, html, 403, { 'X-Upload-Plan': check });
    await change('editor', 403);
    await revoke('editor', slug);
    await get('editor', path + '/data', 404);
    await request('editor', 'PUT', path + '/data', { scope: 'mine', key: 'seen', value: 1 }, 404);
    await get('editor', path + '/comments', 404);
    await request('editor', 'POST', path + '/room-ticket', undefined, 404);
    await request('editor', 'PUT', path, html, 409, { 'X-Upload-Plan': check });
    assert.deepEqual((await get('editor', '/api/recent')).pinned, []);
    await invite('editor', 'editor', slug);
    await request('editor', 'PUT', path, html, 409, { 'X-Upload-Plan': check });
    assert.equal((await get('owner', path)).latest_version, 1);
    await request('editor', 'PUT', path, html, 200, { 'X-Upload-Plan': (await plan('editor')).check });
  });

  test(kind + ' • reviewing a published version grants no access to maintenance proposals or agent credentials', async (t) => {
    const { request, get, invite, tokens } = await fixture(t, kind);
    const slug = 'reports/live.md', page = '/api/artifacts/' + slug;
    const maintenance = '/api/maintenance', plan = maintenance + '/pages/' + slug;
    const submit = maintenance + '/proposals/' + slug, decide = maintenance + '/decisions/' + slug;
    const first = await request('owner', 'PUT', page + '?visibility=private', '# Published', 201);
    const spec = {
      purpose: 'Report totals', data_sources: ['Private source'], freshness_days: 7,
      instructions: 'Update the total', validation_criteria: ['The total matches'],
    };
    const { spec_revision, base_version } = await request('owner', 'PUT', plan, { spec });
    tokens.agent = (await request('owner', 'POST', maintenance + '/token', undefined, 201)).token;
    for (const name of ['viewer', 'commenter', 'editor']) await invite(name, name, slug);
    const update = { base_version, spec_revision, summary: 'Checked totals', source: '# Revised total',
      checks: [{ passed: true, evidence: 'Private evidence' }] };
    const { proposal_id } = await request('agent', 'POST', submit, update, 201);
    const approval = { decision: 'approve', proposal_id };
    const preview = maintenance + '/preview/' + slug + '?proposal=' + proposal_id;
    assert.match((await get('owner', preview)).html, /Revised total/);
    assert.ok((await get('owner', page)).pending_review_url.includes(proposal_id));
    await get('agent', page + '/collaborators', 401);
    await request('agent', 'PUT', page + '/collaborators', { name: 'other', role: 'editor' }, 401);
    await request('agent', 'POST', page + '/reviewed', { version: 1 }, 401);
    await get('agent', '/api/artifacts?scope=shared', 401);
    for (const name of ['viewer', 'commenter', 'editor']) {
      const meta = await get(name, page);
      assert.ok(meta.freshness);
      assert.equal(meta.pending_review_url, undefined);
      for (const body of [JSON.stringify(meta), await get(name, first.url), await get(name, '/history/' + slug)]) {
        assert.doesNotMatch(body, /Revised total|Private source|Private evidence|Checked totals/);
        assert.ok(!body.includes(proposal_id));
      }
      assert.deepEqual((await get(name, maintenance)).pages, []);
      await get(name, plan + '?source=1', 404);
      await request(name, 'PUT', plan, { spec, spec_revision }, 403);
      await request(name, 'DELETE', plan + '?revision=' + spec_revision, undefined, 403);
      await request(name, 'POST', submit, update, 404);
      await get(name, preview, 404);
      await get(name, '/review/' + slug + '/changes?proposal=' + proposal_id, 404);
      await request(name, 'POST', decide, approval, 404);
      await request(name, 'POST', decide, { decision: 'reject', proposal_id }, 404);
    }
    await request('editor', 'POST', page + '/reviewed', { version: 1 });
    assert.deepEqual(await get('editor', '/api/artifacts?scope=review'), []);
    assert.equal((await get('owner', plan)).pending.id, proposal_id);
    assert.match(await get('editor', first.url), /Published/);
    await request('owner', 'POST', decide, approval);
    assert.equal((await get('editor', '/api/artifacts?scope=review'))[0].latest_version, 2);
    assert.equal((await get('editor', page)).role, 'editor');
    assert.match(await get('viewer', first.url), /Revised total/);
    assert.match(await get(null, first.share_url), /Revised total/);
  });

  test(kind + ' • an active socket and an unused room ticket both lose named access', async (t) => {
    const { base, request, invite, revoke } = await fixture(t, kind);
    await request('owner', 'PUT', '/api/artifacts/draft.md?visibility=private', '# Live draft', 201);
    await invite('editor');
    const ticket = () => request('editor', 'POST', '/api/artifacts/draft.md/room-ticket');
    const connect = ({ url, ticket }) => new WebSocket(base.replace(/^http/, 'ws') + url + '?ticket=' + encodeURIComponent(ticket),
      // Wrangler can keep the transport around after the close frame arrives.
      // Bound that wait, still requiring the server's exact close code below.
      { origin: base, handshakeTimeout: 5000, closeTimeout: 500 });
    const pending = await ticket(), live = connect(await ticket());
    const next = (ws, event) => once(ws, event, { signal: AbortSignal.timeout(5000) });
    try {
      const [welcome] = await next(live, 'message');
      assert.equal(JSON.parse(welcome).you.editor, true);
      const closed = next(live, 'close');
      await revoke('editor');
      assert.equal((await closed)[0], 4403);
      const stale = connect(pending);
      const [, response] = await next(stale, 'unexpected-response');
      response.resume();
      assert.equal(response.statusCode, 403);
    } finally { live.close(); }
  });

  if (kind === 'workerd') continue;

  test(kind + ' • a pre-grant database upgrades in place and preserves links and reviews through restart', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'html-upgrade-'));
    const db = kind === 'durable' ? null : await testDatabase(dir);
    const storage = db ? null : fakeStorage();
    const open = () => db ? db.open() : new Store(new DurableSqlite(storage));
    let store = open();
    t.after(async () => { await store.close(); await db?.drop(); rmSync(dir, { recursive: true, force: true }); });
    const owner = store.userForToken(store.createUser('writer')).id;
    const reader = store.userForToken(store.createUser('reader')).id;
    const slug = 'old.md';
    store.putVersion(owner, slug, Buffer.from('# Before'), { visibility: 'private' });
    const { share_url } = store.describe(slug, owner, { summary: true });
    store.addComment(owner, slug, 'Initial feedback');
    store.db.exec('DROP TABLE collaborators');
    await store.close();
    store = open();
    assert.equal(store.describe(slug, owner).share_url, share_url);
    assert.deepEqual(store.list(reader), []);
    assert.throws(() => store.describe(slug, reader), { status: 404 });
    store.setCollaborator(owner, slug, 'reader', 'commenter');
    store.markReviewed(reader, slug, 1);
    await store.close();
    store = open();
    assert.deepEqual(store.list(reader, { scope: 'review' }), []);
    assert.equal(store.list(reader, { scope: 'shared' })[0].role, 'commenter');
    assert.equal(store.comments(slug, reader)[0].body, 'Initial feedback');
    assert.equal(store.renderShare(share_url.slice(3), 1).version.source.toString(), '# Before');
    store.putVersion(owner, slug, Buffer.from('# After'));
    assert.equal(store.describe(slug, reader).needs_review, true);
  });

  test(kind + ' • private roles cannot change a public wiki or publish files through it beyond existing open editing', async (t) => {
    const { store, get, request, invite } = await fixture(t, kind);
    const secret = '/api/artifacts/team/Private.md', wiki = '/api/artifacts/wiki.md';
    await request('owner', 'PUT', '/api/assets/secret.svg', 'private');
    await request('owner', 'PUT', '/api/assets/sample.svg', 'already public');
    await request('owner', 'PUT', secret + '?visibility=private', '# Secret\n![[secret.svg]]', 201);
    const conflict = await request('other', 'PUT', '/api/artifacts/team/private.MD', '# New', 409);
    assert.doesNotMatch(conflict.error, /Private\.md|owner/);
    await invite('editor', 'editor', 'team/Private.md');
    await request('owner', 'PUT', '/api/artifacts/public.md', '# Sample\n![[sample.svg]]', 201);
    await request('owner', 'PUT', wiki, '# Wiki', 201);
    await request('editor', 'PUT', wiki, '# No', 409);
    await request('editor', 'POST', wiki + '/comments', { body: 'Comment' }, 201);
    store.setEditing('open');
    await request('editor', 'PUT', wiki, '# No\n![[secret.svg]]', 403);
    await get(null, '/assets/secret.svg', 404);
    await request('editor', 'PUT', wiki + '?source=shared-folder&path=wiki.md', '# Yes\n![[sample.svg]]');
    await request('owner', 'DELETE', '/api/artifacts/public.md');
    assert.equal(await get(null, '/assets/sample.svg'), 'already public');
    assert.deepEqual((await get('editor', '/api/artifacts?source=shared-folder')), []);
    assert.equal((await get(null, wiki)).can_comment, false);
  });
}
