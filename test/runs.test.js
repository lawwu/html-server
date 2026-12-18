// Contributions go through the same public routes as browser, CLI and MCP uploads.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { seed } from '../scripts/runs-demo/seed.js';
import { backend, testDatabase } from './fixture.js';
import { fixture } from './page-fixture.js';

if (!process.env.TEST_WRANGLER) test(backend + ' • upgrading preserves existing notes, with explicit owner promotion and durable version pins', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'html-run-upgrade-')), db = await testDatabase(dir);
  let store = db.open();
  t.after(async () => { await store.close(); await db.drop(); rmSync(dir, { recursive: true, force: true }); });
  const owner = store.userForToken(store.createUser('writer')).id;
  const editor = store.userForToken(store.createUser('contributor')).id;
  const slug = 'old/SKILL.md';
  const old = Buffer.from('# Existing note');
  store.putVersion(owner, slug, old, { kind: 'markdown', visibility: 'private' });
  const page = store.describe(slug, owner);
  store.setCollaborator(owner, slug, 'contributor', 'editor');
  store.putVersion(owner, 'other.html', Buffer.from('<h1>Regular page</h1>'));
  store.db.exec('DROP TABLE run_files');
  store.db.exec('DROP TABLE agent_runs');
  store.db.exec('ALTER TABLE artifacts DROP COLUMN kind');
  await store.close();
  store = db.open();
  assert.equal(store.describe(slug, owner).kind, 'markdown');
  assert.equal(store.describe(slug, owner).share_url, page.share_url);
  assert.equal(store.describe('other.html', null).kind, 'html');
  assert.throws(() => store.putVersion(editor, slug, old, { kind: 'skill' }), { status: 409 });
  store.putVersion(owner, slug, Buffer.from('# Use as a skill'), { kind: 'skill', base: 1 });
  const run = store.runs.add(editor, slug, { version: 1, trace: { name: 'agent.txt', content: 'read' } });
  await store.close();
  store = db.open();
  assert.equal(store.describe(slug, owner).kind, 'skill');
  assert.deepEqual(store.readVersion(store.find(slug), 1).source, old);
  assert.equal(store.runs.get(run.id, editor).skill.version, 1);
  assert.deepEqual(store.runs.list(slug, owner), []);
});

if (!process.env.TEST_WRANGLER) test(backend + ' • guest run reads leave private attachments out of shared results', async (t) => {
  const { store, tokens } = await fixture(t, backend);
  const owner = store.userForToken(tokens.owner).id;
  const slug = 'translate.prompt.md';
  store.putVersion(owner, slug, 'Translate to Français.', { visibility: 'public' });
  const run = store.runs.add(owner, slug, {
    version: 1, visibility: 'shared', trace: { name: 'events.txt', content: 'private' },
    outputs: [{ name: 'translation.txt', content: 'Bonjour' }],
  });
  const guest = store.runs.get(run.id);
  assert.equal(guest.trace, undefined);
  assert.deepEqual(store.runs.list(slug), [guest]);
  assert.throws(() => store.runs.file(run.id, 0), { status: 404 });
  assert.equal(Buffer.from(store.runs.file(run.id, 1).data).toString(), 'Bonjour');
});

if (!process.env.TEST_WRANGLER) test(backend + ' • demo pairs both versions of each prompt and skill with traceable outputs', async (t) => {
  const { store } = await fixture(t, backend);
  const { token, samples } = await seed(store);
  const owner = store.userForToken(token);
  assert.equal(samples.length, 3);
  for (const kind of ['prompt', 'skill']) {
    const pages = store.list(null, { kind });
    assert.equal(pages.length, 3);
    for (const page of pages) {
      assert.equal(page.latest_version, 2);
      const runs = store.runs.list(page.slug);
      assert.deepEqual(runs.map((r) => `${r.skill.version}/${r.prompt.version}`).sort(), ['1/1', '1/2', '2/1', '2/2']);
      for (const r of runs) {
        assert.ok(r.trace.shared);
        assert.equal(r.outputs.length, 2);
      }
    }
  }
  assert.equal(store.runs.list('experiments/SKILL.md', owner.id).length, 5);
  assert.equal(store.runs.list('results/onboarding.html').length, 2);
});

for (const kind of process.env.TEST_WRANGLER ? ['workerd'] : [backend, 'durable']) {
  test(kind + ' • prompts and skills are discoverable, versioned pages with a stable kind', async (t) => {
    const { request, get } = await fixture(t, kind);
    const put = (path, text, status = 201) => request('owner', 'PUT', '/api/artifacts/' + path, text, status);
    const source = '---\nname: experiment-readout\ndescription: A launch decision\n---\nReview the experiment.';
    const skill = await put('experiments/SKILL.md', source);
    assert.equal(skill.kind, 'skill');
    assert.equal(skill.title, 'experiment-readout');
    assert.equal((await put('launch.md?kind=prompt', 'Review the experiment.')).kind, 'prompt');
    assert.equal((await put('plan.md', '# Experiment')).kind, 'markdown');
    await put('notes.md', '---\nkind: prompt\n---\n# Experiment notes');
    await put('sample.prompt.md?visibility=private', '# Experiment review');
    const names = (rows) => rows.map((row) => row.slug).sort();
    assert.deepEqual(names(await get(null, '/api/artifacts?kind=prompt')), ['launch.md', 'notes.md']);
    assert.deepEqual(names((await get('owner', '/api/search?q=experiment&kind=prompt')).results), ['launch.md', 'notes.md', 'sample.prompt.md']);
    assert.deepEqual(names((await get(null, '/api/search?q=experiment&kind=skill')).results), [skill.slug]);
    await request('owner', 'POST', '/api/moves', { moves: [{ from: skill.slug, to: 'experiment.md' }] });
    const edit = await put('experiment.md?base=1', '# New decision', 200);
    assert.deepEqual([edit.kind, edit.latest_version], ['skill', 2]);
    await put('experiment.md?kind=prompt', '# Wrong type', 409);
    await put('launch.html?kind=skill', '# Wrong format', 400);
    await put('bad.md?kind=typo', 'prompt', 400);
    await get(null, '/api/artifacts?kind=unknown', 400);
    const restored = await request('owner', 'POST', '/api/artifacts/experiment.md/versions/1/restore');
    assert.deepEqual([restored.kind, restored.latest_version], ['skill', 3]);
    assert.equal(await get(null, '/api/artifacts/experiment.md/versions/3'), source);
  });

  test(kind + ' • artifact views show type, keep filters and open the pinned run view in a trusted shell', async (t) => {
    const { request, get } = await fixture(t, kind);
    const source = '---\nname: experiment\ntags: [report]\n---\n# Readout\n<script>window.bad=1</script>';
    await request('owner', 'PUT', '/api/artifacts/report/SKILL.md', source, 201);
    await request('owner', 'PUT', '/api/artifacts/report/SKILL.md', '# v2');
    await request('other', 'PUT', '/api/artifacts/prompt.md', '---\ntags: [other]\n---\n# Readout', 201);
    const gallery = await get(null, '/?kind=prompt');
    assert.match(gallery, /href="\/\?kind=skill"/);
    assert.match(gallery, /data-kind="prompt"/);
    assert.match(gallery, /name="kind" value="prompt"/);
    assert.doesNotMatch(gallery, /data-slug="report\/SKILL.md"/);
    const cards = await get(null, '/?kind=skill&fragment=1');
    assert.match(cards, /data-slug="report\/SKILL.md"/);
    assert.doesNotMatch(cards, /data-slug="prompt.md"/);
    const document = { 'Sec-Fetch-Dest': 'document' };
    const html = await get(null, '/report/SKILL.md?v=1', 200, document);
    assert.match(html, /\/_static\/runs.js/);
    assert.match(html, /Add run/);
    assert.doesNotMatch(html, /<script>window.bad/);
    for (const param of ['raw', 'embed', 'preview']) {
      assert.doesNotMatch(await get(null, '/report/SKILL.md?v=1&' + param + '=1', 200, document), /\/_static\/runs.js/);
    }
  });

  test(kind + ' • a contributor pins a run to exact versions, including old ones, independently of edits and moves', async (t) => {
    const { request, get } = await fixture(t, kind);
    const skill = '/api/artifacts/report.skill.md', prompt = '/api/artifacts/review.prompt.md';
    await request('owner', 'PUT', skill, '# Report', 201);
    await request('owner', 'PUT', skill, '# Report with charts');
    await request('other', 'PUT', prompt, 'Should we ship?', 201);
    const trace = '{"tool":"read","path":"results.csv"}\n{"tool":"write"}\n';
    const run = await request('other', 'POST', skill + '/runs', {
      version: 1, prompt: { name: 'review.prompt.md', version: 1 }, title: 'Onboarding review', agent: 'Codex', model: 'model-x',
      trace: { name: 'events.jsonl', content: trace },
      outputs: [{ name: 'report.html', content: '<h1>Hold</h1>' }, { name: 'notes.txt', base64: 'aGVsbG8=' }],
    }, 201);
    assert.deepEqual([run.author, run.visibility, run.skill.version, run.prompt.version, run.agent, run.model],
      ['other', 'private', 1, 1, 'Codex', 'model-x']);
    assert.equal(run.skill.url, '/pages/report.skill.md?v=1');
    assert.equal(run.prompt.url, '/pages/review.prompt.md?v=1');
    assert.equal((await get('other', skill)).latest_version, 2);
    assert.deepEqual((await get('other', skill)).versions.map((v) => v.run_count), [1, 0]);
    assert.deepEqual((await get('owner', skill)).versions.map((v) => v.run_count), [0, 0]);
    assert.equal((await get('other', '/api/artifacts?kind=prompt'))[0].run_count, 1);
    assert.equal((await get(null, '/api/artifacts?kind=prompt'))[0].run_count, 0);
    assert.equal((await get('other', '/api/search?q=report&kind=skill')).results[0].run_count, 0);
    assert.equal(await get('other', run.trace.url), trace);
    assert.equal(await get('other', run.outputs[0].url), '<h1>Hold</h1>');
    assert.equal(await get('other', run.outputs[1].url), 'hello');
    assert.deepEqual(await get('other', skill + '/runs?version=2'), []);
    assert.deepEqual(await get('other', skill + '/runs?version=1'), [run]);
    assert.deepEqual(await get('other', prompt + '/runs'), [run]);
    assert.deepEqual(await get('other', '/api/runs/' + run.id), run);
    await request('other', 'PUT', prompt, 'What evidence supports the launch?');
    await request('owner', 'POST', skill + '/versions/1/restore');
    assert.deepEqual(await get('other', skill + '/runs?version=3'), []);
    await request('owner', 'POST', '/api/moves', { moves: [{ from: 'report.skill.md', to: 'tools/report.md' }] });
    const [moved] = await get('other', prompt + '/runs?version=1');
    assert.equal(moved.skill.url, '/tools/report.md?v=1');
    assert.equal(moved.id, run.id);
    await request('other', 'DELETE', '/api/runs/' + run.id);
    assert.deepEqual(await get('other', prompt + '/runs'), []);
    await get('other', run.trace.url, 404);
  });

  test(kind + ' • shared outputs and traces have separate, revocable access, including direct downloads', async (t) => {
    const { request, get } = await fixture(t, kind);
    const page = '/api/artifacts/write.prompt.md';
    await request('owner', 'PUT', page, 'Write a newsletter', 201);
    const body = { version: 1, trace: { name: 'secret.jsonl', content: '{"token":"sensitive"}' },
      outputs: [{ name: 'L’été.html', content: '<script>parent.alert(1)</script>' }] };
    await request(null, 'POST', page + '/runs', body, 401);
    await request('ci', 'POST', page + '/runs', body, 403);
    const run = await request('other', 'POST', page + '/runs', body, 201);
    const path = '/api/runs/' + run.id;
    const share = (visibility, share_trace) => request('other', 'POST', path + '/visibility', { visibility, share_trace });
    for (const viewer of ['owner', 'admin', null]) {
      assert.deepEqual(await get(viewer, page + '/runs'), []);
      await get(viewer, path, 404);
      await get(viewer, run.outputs[0].url, 404);
      await get(viewer, run.trace.url, 404);
      await request(viewer, 'DELETE', path, undefined, viewer ? 404 : 401);
    }
    await share('shared');
    const visible = await get(null, path);
    assert.equal(visible.can_delete, false);
    assert.ok(!Object.hasOwn(visible, 'trace'));
    assert.ok(!JSON.stringify(await get('owner', page + '/runs')).includes('secret'));
    assert.equal(await get(null, visible.outputs[0].url), body.outputs[0].content);
    const headers = await request(null, 'HEAD', visible.outputs[0].url);
    assert.match(headers.get('content-disposition'), /^attachment; .*L%E2%80%99%C3%A9t%C3%A9\.html/);
    assert.match(headers.get('cache-control'), /no-store/);
    assert.match(headers.get('content-security-policy'), /sandbox/);
    assert.equal(headers.get('x-content-type-options'), 'nosniff');
    await get('owner', run.trace.url, 404);
    await get('owner', path + '/outputs/0', 404);
    await request('admin', 'DELETE', path, undefined, 403);
    await request('owner', 'POST', path + '/visibility', { visibility: 'shared', share_trace: true }, 403);
    await share('shared', true);
    assert.equal(await get(null, (await get(null, path)).trace.url), body.trace.content);
    await share('shared', false);
    await get(null, run.trace.url, 404);
    await share('private');
    await get(null, run.outputs[0].url, 404);
    await share('shared');
    await request('owner', 'DELETE', path);
    await get('other', run.trace.url, 404);
  });

  test(kind + ' • every pinned page controls access, including after revocation, trash and purge', async (t) => {
    const { request, get, invite, revoke } = await fixture(t, kind);
    const skill = '/api/artifacts/edit.skill.md', prompt = '/api/artifacts/edit.prompt.md', output = '/api/artifacts/out.html';
    const privatePage = await request('owner', 'PUT', skill + '?visibility=private', '# Edit', 201);
    await request('other', 'PUT', prompt, 'Improve the copy', 201);
    await request('commenter', 'PUT', output, '<h1>Result</h1>', 201);
    await request('commenter', 'PUT', output, 'v2');
    const input = { version: 1, visibility: 'shared', skill: { name: 'edit.skill.md', version: 1 },
      output_page: { name: 'out.html', version: 1 }, trace: { name: 'log', content: 'hello' }, share_trace: true };
    const add = (user, status) => request(user, 'POST', prompt + '/runs', input, status);
    await add('other', 404);
    await invite('viewer', 'viewer', 'edit.skill.md');
    await invite('commenter', 'commenter', 'edit.skill.md');
    await add('viewer', 403);
    await add('owner', 403); // cannot claim someone else's published output
    const run = await add('commenter', 201);
    assert.equal(run.output_page.url, '/pages/out.html?v=1');
    assert.ok(!JSON.stringify(run).includes(privatePage.share_url));
    assert.deepEqual(await get(null, prompt + '/runs'), []);
    assert.deepEqual(await get('other', output + '/runs'), []);
    assert.deepEqual(await get('viewer', output + '/runs?version=2'), []);
    assert.equal((await get('viewer', output + '/runs?version=1'))[0].id, run.id);
    await get(null, run.trace.url + '?from=' + privatePage.share_url.split('/').pop(), 404);
    await revoke('viewer', 'edit.skill.md');
    await get('viewer', run.trace.url, 404);
    await get('viewer', skill + '/runs', 404);
    await request('commenter', 'POST', output + '/visibility?to=private');
    await get('owner', run.trace.url, 404);
    await request('commenter', 'POST', output + '/visibility?to=public');
    await request('owner', 'DELETE', skill);
    await get('owner', run.trace.url, 404);
    await request('owner', 'POST', skill + '/restore');
    assert.equal(await get('owner', run.trace.url), 'hello');
    await request('owner', 'DELETE', skill);
    await request('owner', 'DELETE', skill + '?purge=1');
    await request('owner', 'PUT', skill, '# Different page', 201);
    assert.deepEqual(await get('commenter', prompt + '/runs'), []);
    await get('commenter', run.trace.url, 404);
    assert.equal(await get(null, output + '/versions/1'), '<h1>Result</h1>');
  });

  test(kind + ' • a shared run follows current team membership on every linked page and file', async (t) => {
    const { request, get } = await fixture(t, kind);
    await request('admin', 'POST', '/api/teams', { name: 'docs', maintainers: ['owner'], members: ['editor', 'viewer'] }, 201);
    const skill = '/api/artifacts/team-guide/SKILL.md', prompt = '/api/artifacts/publish.prompt.md';
    await request('owner', 'PUT', skill + '?team=docs&visibility=team', '# Publish docs', 201);
    await request('owner', 'PUT', prompt, 'Polish the notes.', 201);
    const run = await request('editor', 'POST', skill + '/runs', {
      version: 1, prompt: { name: 'publish.prompt.md', version: 1 }, visibility: 'shared', share_trace: true,
      outputs: [{ name: 'draft.md', content: 'Revised' }], trace: { name: 'steps.txt', content: 'Read' },
    }, 201);
    const count = async (u) => (await get(u, prompt)).run_count;
    assert.equal(await count(null), 0);
    assert.equal(await count('other'), 0);
    assert.equal(await count('viewer'), 1);
    assert.equal(await get('viewer', run.trace.url), 'Read');
    assert.equal(await get('viewer', run.outputs[0].url), 'Revised');
    await request('owner', 'DELETE', '/api/teams/docs/members/viewer');
    assert.equal(await count('viewer'), 0);
    assert.deepEqual(await get('viewer', prompt + '/runs'), []);
    for (const path of ['/api/runs/' + run.id, run.trace.url, run.outputs[0].url]) await get('viewer', path, 404);
    assert.equal(await count('admin'), 1);
    await request('owner', 'DELETE', '/api/teams/docs/members/editor');
    await get('editor', run.outputs[0].url, 404);
    await request('editor', 'DELETE', '/api/runs/' + run.id);
    assert.equal(await count('owner'), 0);
  });

  test(kind + ' • invalid pages, versions, files or sharing requests leave no partial runs', async (t) => {
    const { request, get } = await fixture(t, kind);
    const page = '/api/artifacts/report.prompt.md';
    await request('owner', 'PUT', page, '# Report', 201);
    await request('owner', 'PUT', '/api/artifacts/note.md', '# Note', 201);
    const output = { name: 'report.txt', content: 'decide' };
    const valid = { version: 1, outputs: [output] };
    const post = (body, status = 400) => request('owner', 'POST', page + '/runs', body, status);
    await request('owner', 'POST', '/api/artifacts/note.md/runs', valid, 400);
    for (const version of [undefined, null, '1', 0, -1, 1.5]) await post({ ...valid, version });
    await post({ ...valid, version: 2 }, 404);
    await post({ ...valid, skill: { name: 'note.md', version: 1 } });
    await post({ ...valid, prompt: { name: 'report.prompt.md', version: 1 } });
    await post({ version: 1 });
    await post({ version: 1, trace: { name: 'exe', base64: '/w==' } });
    await post({ version: 1, trace: output, visibility: 'shared' });
    await post({ ...valid, visibility: 'shared', share_trace: true });
    await post({ ...valid, visibility: 'public' });
    await post({ ...valid, share_trace: 'false' });
    for (const file of [output, null, {}, { name: 'file', base64: 'bad!' }, { ...output, name: '../oops' },
      { ...output, name: 'bad\nheader' }, { ...output, base64: 'AQ==' }, { ...output, content: '' }]) {
      await post({ ...valid, outputs: [output, file] });
    }
    assert.deepEqual(await get('owner', page + '/runs'), []);
    await get('owner', page + '/runs?version=0', 404);
    await get('owner', page + '/runs?version=latest', 400);
    const onlyTrace = await post({ version: 1, trace: output }, 201);
    assert.deepEqual(onlyTrace.outputs, []);
    assert.equal(await get('owner', onlyTrace.trace.url), output.content);
  });

  test(kind + ' • a hidden trace name never becomes the title of a shared output page', async (t) => {
    const { request, get, invite, revoke } = await fixture(t, kind);
    const skill = '/api/artifacts/write.skill.md';
    await request('owner', 'PUT', skill + '?visibility=private', '# Write', 201);
    await request('commenter', 'PUT', '/api/artifacts/paper.md', '# Paper', 201);
    await invite('commenter', 'commenter', 'write.skill.md');
    const run = await request('commenter', 'POST', skill + '/runs', { version: 1,
      trace: { name: 'confidential.log', content: 'sensitive' }, output_page: { name: 'paper.md', version: 1 } }, 201);
    const path = '/api/runs/' + run.id;
    await request('commenter', 'POST', path + '/visibility', { visibility: 'shared' });
    assert.doesNotMatch(JSON.stringify(await get('owner', path)), /confidential|sensitive/);
    await invite('commenter', 'viewer', 'write.skill.md');
    await request('commenter', 'POST', path + '/visibility', { visibility: 'private' });
    await request('commenter', 'POST', path + '/visibility', { visibility: 'shared' }, 403);
    await revoke('commenter', 'write.skill.md');
    await request('commenter', 'DELETE', path);
    await get('commenter', run.trace.url, 404);
  });

  test(kind + ' • a saved source fingerprint prevents attaching to a replacement page at the same address', async (t) => {
    const { request, get } = await fixture(t, kind);
    const page = '/api/artifacts/replace.prompt.md';
    await request('owner', 'PUT', page, 'Original prompt', 201);
    const [{ sha256 }] = (await get('other', page)).versions;
    const body = { version: 1, sha256, outputs: [{ name: 'result', content: 'Hello' }] };
    await request('owner', 'PUT', page, 'An update');
    await request('other', 'POST', page + '/runs', body, 201);
    await request('owner', 'DELETE', page);
    await request('owner', 'DELETE', page + '?purge=1');
    await request('owner', 'PUT', page, 'Different prompt', 201);
    await request('other', 'POST', page + '/runs', body, 409);
    assert.deepEqual(await get('other', page + '/runs'), []);
  });
}
