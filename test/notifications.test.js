// Notifications over HTTP with real credentials, on Node SQLite (PostgreSQL with
// TEST_DATABASE_URL) and the Durable Object SQLite adapter.
import assert from 'node:assert/strict';
import test from 'node:test';
import { NOTIFICATIONS_KEPT } from '../src/notifications.js';
import { backend } from './fixture.js';
import { fixture } from './page-fixture.js';

const P = '/api/artifacts/draft.md';

for (const kind of process.env.TEST_WRANGLER ? ['workerd'] : [backend, 'durable']) {
  const site = async (t) => {
    const f = await fixture(t, kind);
    const { get, request } = f;
    return { ...f,
      inbox: (who, query = '') => get(who, '/api/notifications' + query),
      types: async (who) => (await get(who, '/api/notifications')).notifications.map((n) => n.type),
      mark: (who, body, status) => request(who, 'POST', '/api/notifications/read', body, status),
      draft: (visibility = 'private') => request('owner', 'PUT', `${P}?visibility=${visibility}`, '# Draft', 201),
      comment: (who, body, parent) => request(who, 'POST', P + '/comments', { body, parent }, 201),
    };
  };

  test(kind + ' • an invitation arrives unread, is marked read and unread again, and is its reader\'s alone', async (t) => {
    const { get, inbox, invite, mark, draft } = await site(t);
    await draft();
    await invite('editor');
    const { unread, notifications: [n], next_before } = await inbox('editor');
    assert.deepEqual([unread, next_before], [1, null]);
    const { id, at, ...rest } = n;
    assert.ok(at > 0);
    assert.deepEqual(rest, { type: 'page.invited', read: false, actor: 'owner', page: { slug: 'draft.md', title: 'Draft' }, role: 'editor', url: '/review/draft.md' });
    for (const who of ['owner', 'other', 'admin']) assert.deepEqual(await inbox(who), { unread: 0, notifications: [], next_before: null });
    await mark('other', { ids: [id] });
    assert.equal((await inbox('editor')).unread, 1, 'someone else cannot mark it');
    assert.deepEqual(await mark('editor', { ids: [id] }), { unread: 0 });
    assert.equal((await inbox('editor')).notifications[0].read, true);
    assert.deepEqual((await inbox('editor', '?unread=1')).notifications, []);
    assert.deepEqual(await mark('editor', { ids: [id], read: false }), { unread: 1 });
    await get(null, '/api/notifications', 401);
    await get('ci', '/api/notifications', 403);
    for (const bad of [{}, { ids: [] }, { ids: ['1'] }, { ids: 1 }, { ids: [1], through: 1 }, { through: 0 }, { through: 1, read: 'no' }]) await mark('editor', bad, 400);
    await get('editor', '/api/notifications?limit=101', 400);
  });

  test(kind + ' • comments, replies and resolving tell the people in the thread, never whoever did it', async (t) => {
    const { request, inbox, types, invite, draft, comment } = await site(t);
    await draft();
    for (const who of ['viewer', 'commenter', 'editor']) await invite(who);
    const top = await comment('commenter', 'Is  this\nright? ' + 'x'.repeat(300));
    const { notifications: [n] } = await inbox('owner');
    assert.equal(n.type, 'comment.added');
    assert.equal(n.url, `/review/draft.md?v=1#comment-${top.id}`);
    assert.match(n.comment.excerpt, /^Is this right\? x+…$/);
    assert.equal(n.comment.excerpt.length, 160);
    await comment('editor', 'I think so', top.id);
    await comment('owner', 'Yes', top.id);
    assert.deepEqual(await types('owner'), ['comment.replied', 'comment.added']);
    assert.deepEqual(await types('commenter'), ['comment.replied', 'comment.replied', 'page.invited']);
    assert.deepEqual(await types('editor'), ['comment.replied', 'page.invited']);
    assert.deepEqual(await types('viewer'), ['page.invited']);
    const resolve = `/api/comments/${top.id}/resolve`;
    await request('owner', 'POST', resolve);
    await request('owner', 'POST', resolve);
    assert.equal((await types('commenter')).filter((x) => x === 'comment.resolved').length, 1);
    await request('owner', 'POST', resolve + '?undo=1');
    assert.equal((await types('commenter')).includes('comment.resolved'), false);
    await request('commenter', 'DELETE', `/api/comments/${top.id}`);
    assert.deepEqual(await inbox('owner'), { unread: 0, notifications: [], next_before: null }, 'a deleted comment takes its notifications');
  });

  test(kind + ' • new versions reach the owner and invited readers, one unread each a page', async (t) => {
    const { request, inbox, types, invite, mark, draft } = await site(t);
    await draft();
    for (const who of ['viewer', 'editor']) await invite(who);
    await mark('viewer', { through: (await inbox('viewer')).notifications[0].id });
    for (const v of [2, 3, 4]) await request('editor', 'PUT', P, `# Draft ${v}`);
    for (const who of ['owner', 'viewer']) {
      const { unread, notifications: [n] } = await inbox(who);
      assert.deepEqual([unread, n.type, n.version, n.actor], [1, 'page.published', 4, 'editor']);
      await mark(who, { ids: [n.id] });
    }
    assert.deepEqual(await types('editor'), ['page.invited']);
    await request('editor', 'PUT', P, '# Draft 5');
    assert.deepEqual((await inbox('owner')).notifications.map((n) => [n.version, n.read]), [[5, false], [4, true]], 'a read one stays in the history');
    await request('owner', 'PUT', P + '?visibility=public', '# Public');
    assert.equal((await inbox('viewer')).notifications[0].version, 5, 'a public page does not tell its former guests');
  });

  test(kind + ' • losing access hides what a page said, its count included', async (t) => {
    const { request, inbox, types, invite, revoke, draft, comment } = await site(t);
    await draft();
    await invite('commenter');
    const top = await comment('commenter', 'Hello');
    await comment('owner', 'Private answer', top.id);
    assert.equal((await inbox('commenter')).unread, 2);
    await revoke('commenter');
    assert.deepEqual(await inbox('commenter'), { unread: 0, notifications: [], next_before: null });
    await request('owner', 'POST', P + '/visibility?to=public');
    assert.deepEqual(await types('commenter'), ['comment.replied'], 'a withdrawn invitation is gone for good');
    await request('owner', 'DELETE', P);
    assert.equal((await inbox('commenter')).unread, 0);
    await request('owner', 'DELETE', P + '?purge=1');
    assert.equal((await inbox('commenter')).unread, 0);
  });

  test(kind + ' • changed roles: an unread invitation is corrected, a read one is followed by the change', async (t) => {
    const { inbox, invite, mark, draft } = await site(t);
    const seen = async () => (await inbox('other')).notifications.map((n) => [n.type, n.role]);
    await draft();
    await invite('other', 'viewer');
    await invite('other', 'viewer');
    await invite('other', 'editor');
    assert.deepEqual(await seen(), [['page.invited', 'editor']]);
    await mark('other', { through: (await inbox('other')).notifications[0].id });
    await invite('other', 'commenter');
    assert.deepEqual(await seen(), [['page.role', 'commenter'], ['page.invited', 'editor']]);
  });

  test(kind + ' • teams: being added and given a role; leaving takes them away', async (t) => {
    const { request, inbox } = await site(t);
    await request('admin', 'POST', '/api/teams', { name: 'docs' }, 201);
    const set = (role) => request('admin', 'PUT', '/api/teams/docs/members/other?role=' + role);
    await set('member'); await set('member'); await set('maintainer');
    const { notifications } = await inbox('other');
    assert.deepEqual(notifications.map((n) => [n.type, n.team, n.role, n.page, n.url]),
      [['team.role', 'docs', 'maintainer', null, '/?team=docs'], ['team.added', 'docs', 'member', null, '/?team=docs']]);
    await request('other', 'DELETE', '/api/teams/docs/members/other');
    assert.equal((await inbox('other')).unread, 0);
    // A team made with its members tells each; one that fails tells nobody.
    await request('admin', 'POST', '/api/teams', { name: 'ops', members: ['other'] }, 201);
    await request('admin', 'POST', '/api/teams', { name: 'void', members: ['other', 'nobody'] }, 404);
    assert.deepEqual((await inbox('other')).notifications.map((n) => [n.type, n.team]), [['team.added', 'ops']]);
  });

  test(kind + ' • paging, marking everything up to one, and how many are kept', { skip: kind === 'workerd' && 'needs the store' }, async (t) => {
    const { store, inbox, mark, draft } = await site(t);
    await draft('public');
    const id = (name) => store.one('SELECT id FROM users WHERE name = ?', name).id;
    for (let i = 0; i < NOTIFICATIONS_KEPT + 5; i++) store.addComment(id('other'), 'draft.md', `n${i}`);
    const first = await inbox('owner', '?limit=2');
    assert.equal(first.unread, NOTIFICATIONS_KEPT);
    const second = await inbox('owner', `?limit=2&before=${first.next_before}`);
    assert.deepEqual([...first.notifications, ...second.notifications].map((n) => n.comment.excerpt), [504, 503, 502, 501].map((i) => `n${i}`));
    assert.deepEqual(await inbox('owner', '?limit=0'), { unread: NOTIFICATIONS_KEPT, notifications: [], next_before: null });
    assert.deepEqual(await mark('owner', { through: second.notifications[0].id }), { unread: 2 }, 'newer ones stay unread');
  });

  test(kind + ' • a proposed update waits for the owner until it is decided', { skip: kind === 'workerd' && 'needs the store' }, async (t) => {
    const { store, inbox, draft } = await site(t);
    await draft();
    const owner = store.one("SELECT id FROM users WHERE name = 'owner'").id;
    store.maintenance.configure(owner, 'draft.md', { purpose: 'p', data_sources: ['d'], instructions: 'i', freshness_days: 7, validation_criteria: ['c'] });
    const { spec_revision, base_version } = store.maintenance.read(owner, 'draft.md');
    const { proposal_id, review_url } = store.maintenance.propose(owner, 'draft.md', { base_version, spec_revision, source: '# New', summary: 's', checks: [{ passed: true, evidence: 'e' }] });
    const { unread, notifications: [n] } = await inbox('owner');
    assert.deepEqual([unread, n.type, n.actor, n.url], [1, 'update.proposed', null, review_url]);
    store.maintenance.decide(owner, 'draft.md', { proposal_id, decision: 'reject' });
    const after = await inbox('owner');
    assert.deepEqual([after.unread, after.notifications[0].read, after.notifications[0].url], [0, true, '/review/draft.md']);
  });
}
