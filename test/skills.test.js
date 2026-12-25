import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { backend } from './fixture.js';
import { fixture } from './page-fixture.js';

const path = 'experiments/SKILL.md', api = '/api/artifacts/' + path;
const source = (rule) => `---
name: experiment-readout
description: "Turn an A/B test into a launch decision."
metadata:
  audience: product
tags: [growth, experiments]
---

# Launch decision
${rule}
`;
const hash = text => createHash('sha256').update(text).digest('hex');
const v1 = source('Measure activation lift. 📈'), v2 = source('Check support requests too.');
const pin = (version, text, base_version = 0) => ({ version, sha256: hash(text), base_version });

if (!process.env.TEST_WRANGLER) test('a full discovery list rejects only the new choice and leaves space for both built-ins', async t => {
  const { store, tokens } = await fixture(t, backend);
  const id = store.userForToken(tokens.owner).id;
  function choose(i) {
    const slug = `checks/${i}.skill.md`;
    const text = `---\nname: check-${i}\ndescription: Review results.\n---\nInspect the output.`;
    store.putVersion(id, slug, text);
    store.skills.select(id, slug, pin(1, text));
  }
  for (let i = 0; i < 98; i++) choose(i);
  const before = store.skills.list(id);
  assert.equal(before.length, 98);
  assert.throws(() => choose(98), { status: 409 });
  assert.deepEqual(store.skills.list(id), before);
  assert.equal(store.describe('checks/98.skill.md', id).claude.enabled_version, null);
  store.skills.select(id, 'checks/0.skill.md', { base_version: 1 }, true);
  choose(99);
  assert.equal(store.skills.list(id).length, 98);
});

for (const kind of process.env.TEST_WRANGLER ? ['workerd'] : [backend, 'durable']) {
  test(kind + ' • enabling a skill pins one exact version only for the reader who chose it', async t => {
    const { get, request, invite } = await fixture(t, kind);
    await request('owner', 'PUT', api + '?visibility=private', v1, 201);
    await invite('viewer', 'viewer', path);
    await request('owner', 'PUT', api, v2);
    assert.deepEqual(await get('viewer', '/api/skills'), []);
    await get(null, '/api/skills', 401);
    await request('other', 'PUT', api + '/claude', pin(1, v1), 404);
    await request('viewer', 'PUT', api + '/claude', pin(1, v2), 409);
    const status = await request('viewer', 'PUT', api + '/claude', pin(1, v1));
    assert.equal(status.enabled_version, 1);
    assert.equal(status.enabled_name, 'experiment-readout');
    assert.deepEqual((await get('viewer', api)).claude, status);
    assert.equal((await get('owner', api)).claude.enabled_version, null);
    assert.deepEqual(await get('owner', '/api/skills'), []);
    const [entry] = await get('viewer', '/api/skills');
    assert.equal(status.enabled_uri, entry.uri);
    assert.equal((await get('owner', api)).claude.enabled_uri, null);
    assert.deepEqual(entry.frontmatter, { name: 'experiment-readout', description: 'Turn an A/B test into a launch decision.',
      metadata: { audience: 'product' }, tags: ['growth', 'experiments'] });
    assert.match(entry.uri, /^skill:\/\/html-server\/[a-f0-9]{24}\/v1\/experiment-readout\/SKILL.md$/);
    assert.deepEqual(entry.resources, [{ uri: entry.uri, size: Buffer.byteLength(v1), digest: 'sha256:' + hash(v1) }]);
    const resource = '/api/skills/' + new URL(entry.uri).pathname.split('/')[1];
    assert.deepEqual(await get('viewer', resource), entry);
    assert.deepEqual(await get('viewer', resource + '/source'), { uri: entry.uri, text: v1, mimeType: 'text/markdown' });
    await get('owner', resource + '/source', 404);
    assert.deepEqual(await get('viewer', api + '/runs'), []);
    await request('owner', 'PUT', api, source('New draft.'));
    assert.deepEqual(await get('viewer', '/api/skills'), [entry]);
    await request('viewer', 'PUT', api + '/claude', pin(2, v2), 409);
    await request('viewer', 'PUT', api + '/claude', pin(2, v2, 1));
    await get('viewer', resource + '/source', 404);
    await request('viewer', 'DELETE', api + '/claude?base=1', undefined, 409);
    await request('viewer', 'DELETE', api + '/claude?base=2');
    assert.deepEqual(await get('viewer', '/api/skills'), []);
    assert.equal((await get('viewer', api)).latest_version, 3);
  });

  test(kind + ' • only the owner promotes and rolls back a recommendation, preserving drafts and individual pins', async t => {
    const { get, request, invite } = await fixture(t, kind);
    await request('owner', 'PUT', api + '?visibility=private', v1, 201);
    await invite('editor', 'editor', path);
    const promote = api + '/promotion';
    await request('editor', 'PUT', promote, pin(1, v1), 403);
    await request('owner', 'PUT', promote, pin(1, v1));
    await request('editor', 'PUT', api + '/claude', pin(1, v1));
    await request('editor', 'PUT', api, v2);
    assert.equal((await get('editor', api)).claude.promoted_version, 1);
    await request('owner', 'PUT', promote, pin(2, v2, 1));
    await request('owner', 'PUT', promote, pin(1, v1, 1), 409);
    assert.deepEqual((await get('editor', api)).claude, {
      enabled_uri: (await get('editor', '/api/skills'))[0].uri,
      enabled_version: 1, enabled_name: 'experiment-readout', promoted_version: 2, previous_version: 1,
    });
    assert.deepEqual(await get('owner', '/api/skills'), []);
    await request('owner', 'PUT', api, 'A draft with no frontmatter');
    await request('owner', 'PUT', promote, pin(3, 'A draft with no frontmatter', 2), 400);
    await request('owner', 'PUT', promote, pin(1, v1, 2));
    const result = await get('editor', api);
    assert.deepEqual([result.latest_version, result.claude.promoted_version, result.claude.previous_version], [3, 1, 2]);
    await request('editor', 'DELETE', promote + '?base=1', undefined, 403);
    await request('owner', 'DELETE', promote + '?base=1');
    assert.equal((await get('editor', api)).claude.promoted_version, null);
    assert.equal((await get('editor', api)).claude.enabled_version, 1);
    assert.deepEqual(await get('owner', api + '/runs'), []);
  });

  test(kind + ' • pins follow moves, lose access immediately, and never reactivate after a revoked grant or trash', async t => {
    const { get, request, invite, revoke } = await fixture(t, kind);
    await request('owner', 'PUT', api + '?visibility=private', v1, 201);
    await invite('commenter', 'commenter', path);
    await request('commenter', 'PUT', api + '/claude', pin(1, v1));
    const [entry] = await get('commenter', '/api/skills');
    const resource = '/api/skills/' + new URL(entry.uri).pathname.split('/')[1];
    const moved = 'archive/a.skill.md', next = '/api/artifacts/' + moved;
    await request('owner', 'POST', '/api/moves', { moves: [{ from: path, to: moved }] });
    assert.deepEqual(await get('commenter', resource), entry);
    await revoke('commenter', moved);
    await get('commenter', resource, 404);
    await get('commenter', resource + '/source', 404);
    await invite('commenter', 'commenter', moved);
    assert.deepEqual(await get('commenter', '/api/skills'), []);
    await request('owner', 'POST', next + '/visibility?to=public');
    await request('other', 'PUT', next + '/claude', pin(1, v1));
    await request('owner', 'PUT', next + '/claude', pin(1, v1));
    await request('owner', 'PUT', next + '?visibility=private', v2);
    await request('owner', 'POST', next + '/visibility?to=public');
    assert.deepEqual(await get('other', '/api/skills'), []);
    assert.equal((await get('owner', '/api/skills')).length, 1);
    await request('owner', 'DELETE', next);
    await request('owner', 'POST', next + '/restore');
    assert.deepEqual(await get('owner', '/api/skills'), []);
    await request('owner', 'PUT', next + '/promotion', pin(2, v2));
    await request('owner', 'DELETE', next);
    await request('owner', 'DELETE', next + '?purge=1');
    await request('owner', 'PUT', next, v1, 201);
    assert.equal((await get('owner', next)).claude.promoted_version, null);
  });

  test(kind + ' • invalid drafts, name collisions and stale forms cannot change the active skill list', async t => {
    const { get, request } = await fixture(t, kind);
    await request('owner', 'PUT', api, v1, 201);
    await request('owner', 'PUT', api + '/claude', { version: 1, sha256: hash(v1) }, 400);
    await request('owner', 'PUT', api + '/claude', { version: 1, base_version: 0 }, 400);
    await request('owner', 'PUT', api + '/claude', pin(2, v1), 404);
    await request('ci', 'PUT', api + '/claude', pin(1, v1), 403);
    await request(null, 'PUT', api + '/claude', pin(1, v1), 401);
    const selected = await request('owner', 'PUT', api + '/claude', pin(1, v1));
    assert.deepEqual(await request('owner', 'PUT', api + '/claude', pin(1, v1, 1)), selected);
    const original = await get('owner', '/api/skills');
    const second = '/api/artifacts/another.skill.md';
    await request('owner', 'PUT', second, v2, 201);
    await request('owner', 'PUT', second + '/claude', pin(1, v2), 409);
    await request('other', 'PUT', second + '/claude', pin(1, v2));
    const prompt = '/api/artifacts/test.prompt.md';
    await request('owner', 'PUT', prompt, v1, 201);
    await request('owner', 'PUT', prompt + '/claude', pin(1, v1), 400);
    await request('owner', 'PUT', prompt + '/promotion', pin(1, v1), 400);
    const draft = (name, description = 'Test a release.') => `---\nname: ${name}\ndescription: ${description}\n---\nRun tests.`;
    let version = 1;
    for (const [body, status] of [
      ['# No YAML', 400], ['---\nname: release\ndescription: Review\n---\n', 400],
      [draft('publish-analysis'), 409], [draft('address-feedback'), 409],
      [draft('anthropic-skills'), 400], [draft('Bad--Name'), 400], [draft('x'.repeat(65)), 400],
      [draft('release', '""'), 400], [draft('release', 'true'), 400], [draft('release', 'A'.repeat(1025)), 400],
      [draft('release', 'A --- B'), 400], [draft('release', '&anchor test'), 400],
      [draft('release', 'Review\nmetadata: ' + 'a'.repeat(33_000)), 400],
    ]) {
      await request('owner', 'PUT', api, body);
      await request('owner', 'PUT', api + '/claude', pin(++version, body, 1), status);
    }
    assert.deepEqual(await get('owner', '/api/skills'), original);
    assert.equal((await get('owner', api)).latest_version, version);
  });

  test(kind + ' • team membership and audience changes invalidate only pins that lost access', async t => {
    const { get, request } = await fixture(t, kind);
    await request('admin', 'POST', '/api/teams', { name: 'launch', maintainers: ['owner'], members: ['viewer'] }, 201);
    await request('owner', 'PUT', api + '?visibility=team&team=launch', v1, 201);
    const enable = user => request(user, 'PUT', api + '/claude', pin(1, v1));
    const owner = await enable('owner'), admin = await enable('admin');
    await enable('viewer');
    await request('other', 'PUT', api + '/claude', pin(1, v1), 404);
    await request('owner', 'DELETE', '/api/teams/launch/members/viewer');
    await request('owner', 'PUT', '/api/teams/launch/members/viewer');
    assert.deepEqual(await get('viewer', '/api/skills'), []);
    await enable('viewer');
    await request('owner', 'POST', api + '/visibility?to=public');
    await enable('other');
    await request('owner', 'POST', api + '/visibility?to=team');
    assert.deepEqual(await get('other', '/api/skills'), []);
    assert.equal((await get('admin', '/api/skills'))[0].uri, admin.enabled_uri);
    assert.equal((await get('viewer', '/api/skills')).length, 1);
    await request('owner', 'DELETE', '/api/teams/launch');
    await request('owner', 'POST', api + '/visibility?to=public');
    assert.deepEqual(await get('viewer', '/api/skills'), []);
    assert.deepEqual(await get('admin', '/api/skills'), []);
    assert.equal((await get('owner', '/api/skills'))[0].uri, owner.enabled_uri);
  });

  test(kind + ' • private recording checks the active identity, comment rights and verified output, including on retry', async t => {
    const { get, request, invite, revoke } = await fixture(t, kind);
    await request('owner', 'PUT', api + '?visibility=private', v1, 201);
    await invite('viewer', 'viewer', path);
    const { enabled_uri: skill_uri } = await request('viewer', 'PUT', api + '/claude', pin(1, v1));
    const body = '<p>Ship</p>', name = 'ship.html', output = '/api/artifacts/' + name;
    await request('viewer', 'PUT', output, body, 201);
    const output_page = { name, version: 1, sha256: hash(body) };
    const input = { skill_uri, output_page };
    const record = (data, status) => request('viewer', 'POST', '/api/skills/runs', data, status);
    await record(input, 403);
    await request('owner', 'POST', '/api/skills/runs', input, 404);
    await invite('viewer', 'commenter', path);
    await record({ ...input, output_page: { name, version: 1 } }, 400);
    await record({ ...input, output_page: { ...output_page, sha256: hash('other') } }, 409);
    await record({ ...input, skill_uri: skill_uri.replace('/v1/', '/v2/') }, 404);
    await record({ ...input, visibility: 'shared' }, 400);
    await record({ ...input, trace: { name: 'trace', content: 'sensitive' } }, 400);
    await request('owner', 'PUT', '/api/artifacts/theirs.html', body, 201);
    await record({ ...input, output_page: { ...output_page, name: 'theirs.html' } }, 403);
    assert.deepEqual(await get('viewer', api + '/runs'), []);
    // Claude Code tells the model the skill's folder, without the file name.
    const folder = skill_uri.slice(0, -'/SKILL.md'.length);
    for (const uri of [folder.replace('/v1/', '/v2/'), folder + '/README.md', folder + '/', folder.slice(0, -1)]) {
      await record({ ...input, skill_uri: uri }, 404);
    }
    const first = await record({ ...input, skill_uri: folder }, 201);
    assert.equal(first.visibility, 'private');
    assert.equal((await record(input, 200)).id, first.id);
    assert.deepEqual(await get('owner', api + '/runs'), []);
    await revoke('viewer', path);
    await record(input, 404);
    await get('viewer', '/api/runs/' + first.id, 404);
    await invite('viewer', 'commenter', path);
    await record(input, 404);
    const next = await request('viewer', 'PUT', api + '/claude', pin(1, v1));
    assert.notEqual(next.enabled_uri, skill_uri);
    const retry = { ...input, skill_uri: next.enabled_uri };
    assert.equal((await record(retry, 200)).id, first.id);
    await request('viewer', 'POST', '/api/runs/' + first.id + '/visibility', { visibility: 'shared' });
    const second = await record(retry, 201);
    assert.notEqual(second.id, first.id);
    assert.equal(second.visibility, 'private');
    assert.deepEqual((await get('owner', api + '/runs')).map(r => r.id), [first.id]);
  });

  test(kind + ' • a built-in snapshot and run succeed or roll back together, even on the first use', async t => {
    const { get, request } = await fixture(t, kind);
    // An unrelated team may own the usual archive folder.
    await request('admin', 'POST', '/api/teams', { name: 'ops', maintainers: ['other'] }, 201);
    await request('admin', 'POST', '/api/folders/team?folder=mcp-skills&to=ops');
    const body = '<p>Decision</p>', name = 'decision.html';
    await request('owner', 'PUT', '/api/artifacts/' + name, body, 201);
    const input = {
      skill_uri: 'skill://html-server/builtin/v1/publish-analysis/SKILL.md',
      builtin_sha256: hash(readFileSync(new URL('../src/skills/publish-analysis/SKILL.md', import.meta.url))),
      output_page: { name, version: 1, sha256: hash(body) },
    };
    const record = (data, status) => request('owner', 'POST', '/api/skills/runs', data, status);
    await record({ ...input, builtin_sha256: hash('outdated') }, 409);
    await record({ ...input, prompt: { name: 'missing.prompt.md', version: 1 } }, 404);
    await record({ ...input, output_page: { ...input.output_page, sha256: hash('wrong') } }, 409);
    assert.deepEqual(await get('owner', '/api/artifacts?kind=skill'), []);
    const first = await record(input, 201);
    const snapshot = await get('owner', '/api/artifacts/' + first.skill.slug);
    assert.equal(snapshot.visibility, 'private');
    assert.equal(snapshot.team, null);
    await get('other', '/api/artifacts/' + first.skill.slug, 404);
    assert.equal(snapshot.versions[0].sha256, input.builtin_sha256);
    assert.deepEqual(await get(null, '/api/artifacts?kind=skill'), []);
    assert.deepEqual(await get('owner', '/api/skills'), []);
    await request('owner', 'POST', '/api/moves', { moves: [{ from: first.skill.slug, to: 'kept.skill.md' }] });
    await request('owner', 'PUT', '/api/artifacts/kept.skill.md', v1);
    const again = await record({ ...input, skill_uri: input.skill_uri.replace(/\/SKILL\.md$/, '') }, 200);
    assert.deepEqual([again.id, again.skill.slug, again.skill.version], [first.id, 'kept.skill.md', 1]);
  });
}
