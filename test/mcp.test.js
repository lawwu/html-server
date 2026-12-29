// The MCP server, run as a real separate process the way Claude Desktop or Claude
// Code starts it, talking to a real server.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { parse as parseYaml } from 'yaml';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { handle, TOOLS } from '../src/mcp.js';
import { makeServer } from '../src/server.js';
import { testDatabase } from './fixture.js';
import { BUILTIN_TYPE_NAMES, REPORT_DEFINITION, REPORT_DEFINITION_V2, REPORT_TEMPLATE, REPORT_TEMPLATE_V2 } from './type-fixture.js';

const CLI = new URL('../src/cli.js', import.meta.url).pathname;
let dir, db, store, server, url, token, mcp, next = 1;
const waiting = new Map();

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'html-server-mcp-'));
  db = await testDatabase(dir, 's');
  store = db.open();
  token = store.createUser('agent');
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${server.address().port}`;
  mcp = launch(token);
});

function launch(token) {
  const child = spawn(process.execPath, [CLI, 'mcp'], {
    env: { ...process.env, HTML_SERVER_HOME: join(dir, 'home'), HTML_SERVER_URL: url, HTML_SERVER_TOKEN: token },
  });
  let buf = '';
  child.stdout.setEncoding('utf8').on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const msg = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiting.get(msg.id)?.(msg);
      waiting.delete(msg.id);
    }
  });
  return child;
}
async function stopMcp() {
  mcp.stdin.end();
  await new Promise((r) => mcp.on('exit', r)); // closes cleanly when the client hangs up
}
after(async () => {
  await stopMcp();
  await new Promise((r) => server.close(r));
  await store.close();
  await db.drop();
  rmSync(dir, { recursive: true, force: true });
});

function rpc(method, params, client = mcp) {
  const id = next++;
  return new Promise((resolve) => {
    waiting.set(id, resolve);
    client.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
const call = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
function data(r) {
  assert.ok(!r.isError, r.content[0].text);
  return r.structuredContent ?? JSON.parse(r.content[0].text);
}

// Observe the real HTTP cost, including anything discarded before the MCP reply.
// Use identity encoding so a repetitive CSV or old prompt cannot hide in gzip.
function transfers(t) {
  const log = [];
  const record = (req, res) => {
    delete req.headers['accept-encoding'];
    const { socket, method } = req, start = socket.bytesWritten;
    const { pathname, searchParams } = new URL(req.url, url);
    res.once('finish', () => log.push({ method, pathname, query: searchParams,
      sent: Number(req.headers['content-length'] ?? 0), received: socket.bytesWritten - start }));
  };
  server.prependListener('request', record);
  t.after(() => server.off('request', record));
  return log;
}

const folder = (contents) => Object.entries(contents).map(([path, content]) => ({ path, base64: Buffer.from(content).toString('base64') }));

test('search_pages accepts the response from a server without paging or expansions', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => Response.json({ count: 0, results: [] }));
  const result = await TOOLS.find((tool) => tool.name === 'search_pages').run({ query: 'trip' });
  assert.equal(result.count, 0);
  assert.deepEqual(result.results, []);
});

test('MCP distinguishes unsupported reads from writes that may already have committed', async (t) => {
  const previous = process.env.HTML_SERVER_TOKEN;
  process.env.HTML_SERVER_TOKEN = token;
  t.after(() => {
    if (previous === undefined) delete process.env.HTML_SERVER_TOKEN;
    else process.env.HTML_SERVER_TOKEN = previous;
  });
  const mock = t.mock.method(globalThis, 'fetch', async () => new Response('<html>Login</html>'));
  const failure = async (name, args) => {
    const count = mock.mock.callCount();
    const { result } = await handle({ id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(mock.mock.callCount(), count + 1, 'no blind retry');
    assert.equal(result.isError, true);
    return result.structuredContent;
  };
  const name = 'r.html';
  assert.equal((await failure('list_bundle_files', { name })).code, 'invalid_response');
  mock.mock.mockImplementation(async () => Response.json({ error: 'no route' }, { status: 404 }));
  assert.match((await failure('list_bundle_files', { name })).recovery, /upgrade/);

  const args = { name, base_version: 1, changes: [{ op: 'add', path: 'x.js', text: 'x' }] };
  for (const [reply, status] of [
    [async () => { throw new Error('offline'); }],
    [async () => ({ status: 200, ok: true, async text() { throw new Error('terminated'); } }), 200],
    [async () => new Response('{"broken":', { status: 502, headers: { 'content-type': 'application/json' } }), 502],
    [async () => Response.json({ name, base_version: 1, version: 2, url: '/pages/r.html', changed: [] })],
  ]) {
    mock.mock.mockImplementation(reply);
    const error = await failure('apply_bundle_changes', args);
    assert.equal(error.status, status);
    assert.match(error.recovery, /list_bundle_files.*page_history/);
  }
});

const protocol = '2026-07-28';
const modern = (method, params = {}, revision = protocol) => rpc(method, { ...params, _meta: {
  'io.modelcontextprotocol/protocolVersion': revision,
  'io.modelcontextprotocol/clientInfo': { name: 'Test host', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
} });

test('stdio discovery serves two complete built-ins without creating pages or runs and still speaks legacy MCP', async () => {
  const { result } = await modern('server/discover');
  assert.ok(result?.supportedVersions.includes(protocol));
  assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'html-server');
  assert.ok(result.capabilities.resources && result.capabilities.tools);
  assert.deepEqual(result.capabilities.extensions['io.modelcontextprotocol/skills'], {});
  const bad = await modern('tools/list', {}, '2099-01-01');
  assert.equal(bad.error.code, -32022);
  assert.ok(bad.error.data.supported.includes(protocol));
  const { result: tools } = await modern('tools/list');
  assert.equal(tools.resultType, 'complete');
  const recording = tools.tools.filter(tool => tool.inputSchema.properties.skill_uri?.type === 'string');
  assert.deepEqual(recording.map(tool => tool.name).sort(), ['add_run', 'patch_page', 'publish_page']);
  assert.equal((await modern('tools/call', { name: 'get_evidence_guide' })).result.resultType, 'complete');
  const { result: listed } = await modern('skills/list');
  assert.deepEqual(listed.skills.map(s => s.frontmatter.name).sort(), ['address-feedback', 'publish-analysis']);
  assert.deepEqual((await modern('resources/list')).result.resources, []);
  for (const skill of listed.skills) {
    const { uri } = skill;
    assert.ok(uri.endsWith('/' + skill.frontmatter.name + '/SKILL.md'));
    const { result: metadata } = await modern('skills/get', { uri });
    const { result: read } = await modern('resources/read', { uri });
    for (const value of [result, listed, metadata, read]) {
      assert.equal(value.resultType, 'complete');
      assert.equal(value.cacheScope, 'private');
      assert.equal(value.ttlMs, 0);
    }
    assert.deepEqual(metadata.skill, skill);
    const [file] = read.contents;
    assert.equal(file.uri, uri);
    assert.ok(file.text.includes(uri), 'the recording instructions must identify the skill actually served');
    assert.equal(file.mimeType, 'text/markdown');
    assert.deepEqual(parseYaml(file.text.split('---')[1]), skill.frontmatter);
    assert.deepEqual(skill.resources, [{ uri, size: Buffer.byteLength(file.text),
      digest: 'sha256:' + createHash('sha256').update(file.text).digest('hex') }]);
  }
  for (const uri of ['file:///etc/hosts', listed.skills[0].uri + '/..', 'skill://other/foo/SKILL.md', undefined]) {
    for (const method of ['resources/read', 'skills/get']) assert.equal((await modern(method, { uri })).error.code, -32602);
  }
  assert.deepEqual(data(await call('list_pages', { kind: 'skill' })), []);
  assert.deepEqual((await rpc('ping')).result, {});
});

test('handshake and tool list', async () => {
  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.equal(init.result.serverInfo.name, 'html-server');
  assert.ok(init.result.capabilities.tools);
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'); // no reply expected
  const { tools } = (await rpc('tools/list')).result;
  for (const t of ['publish_page', 'search_pages', 'get_page', 'page_history', 'diff_versions', 'tag_pages', 'add_comment', 'feature_page', 'list_categories', 'set_page_category']) {
    assert.ok(tools.some((x) => x.name === t), t);
  }
  assert.ok(tools.every((t) => t.inputSchema?.type === 'object'));
  for (const name of ['list_bundle_files', 'read_bundle_file', 'get_open_feedback']) {
    assert.equal(tools.find((t) => t.name === name).annotations.readOnlyHint, true);
  }
  const patch = tools.find((t) => t.name === 'apply_bundle_changes');
  assert.ok(patch.inputSchema.required.includes('base_version'));
  assert.equal(patch.annotations.idempotentHint, false);
  assert.equal((await rpc('nope')).error.code, -32601);
  assert.deepEqual((await rpc('ping')).result, {});
});

test('publish (private by default), search, read, edit with base_version, history, diff', async () => {
  let r = data(await call('publish_page', { name: 'plan.html', html: '<title>Launch plan</title><p>ship it friday</p>', note: 'first' }));
  assert.equal(r.visibility, 'private');
  assert.match(r.share_url, /\/v\//);
  assert.equal((await fetch(`${url}/pages/plan.html`)).status, 404); // private: not public

  r = data(await call('publish_page', { name: 'notes.html', html: '<title>Notes</title><p>lunch</p>', public: true }));
  assert.equal(r.visibility, 'public');
  assert.match(r.url, /\/pages\/notes\.html$/);

  r = data(await call('search_pages', { query: 'lanch' })); // a typo: "launch" ranks first (title), "lunch" also matches
  assert.deepEqual(r.results.map((x) => x.name), ['plan.html', 'notes.html']);
  assert.equal(r.results[0].title_highlight, '[Launch] plan');
  assert.deepEqual([r.total, r.match, r.expanded], [2, 'all', [{ word: 'lanch', matched: ['launch', 'lunch'] }]]);
  r = data(await call('search_pages', { query: 'lunch', excerpts: 2, limit: 1, offset: 0 }));
  assert.match(r.results[0].excerpts[0], /\[lunch\]/);
  r = data(await call('search_pages', { query: 'launch quokka' })); // no page has both: those with either
  assert.deepEqual([r.match, r.results[0].name], ['any', 'plan.html']);

  const page = data(await call('get_page', { name: 'plan' }));
  assert.match(page.html, /ship it friday/);
  assert.equal(page.version, 1);
  r = data(await call('publish_page', { name: 'plan.html', html: '<title>Launch plan</title><p>ship it monday</p>', base_version: 1 }));
  assert.equal(r.visibility, 'private'); // an existing page keeps its visibility
  const stale = await call('publish_page', { name: 'plan.html', html: '<p>x</p>', base_version: 1 });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /at v2 now, but you started from v1/);

  const h = data(await call('page_history', { name: 'plan.html' }));
  assert.deepEqual(h.versions.map((v) => [v.version, v.author, v.note]), [[1, 'agent', 'first'], [2, 'agent', '']]);
  const diff = (await call('diff_versions', { name: 'plan.html' })).content[0].text;
  assert.match(diff, /-ship it friday\n\+ship it monday/);
});

test('publish_page refuses a delayed edit after purge and reports that there is no version to merge', async () => {
  const name = 'purged-edit.md', path = url + '/api/artifacts/' + name;
  const headers = { Authorization: 'Bearer ' + token };
  data(await call('publish_page', { name, markdown: '# Original', base_version: 0 }));
  data(await call('publish_page', { name, markdown: '# Updated', base_version: 1 }));
  const { version } = data(await call('get_page', { name }));
  assert.equal(version, 2);
  for (const suffix of ['', '?purge=1']) {
    assert.equal((await fetch(path + suffix, { method: 'DELETE', headers })).status, 200);
  }
  for (const made of [undefined, { model: 'test' }]) {
    const failure = await call('publish_page', { name, markdown: '# Delayed', base_version: version, made });
    assert.equal(failure.isError, true);
    const { status, code, base_version, latest_version, recovery } = failure.structuredContent;
    assert.deepEqual([status, code, base_version, latest_version], [409, 'version_conflict', 2, null]);
    assert.match(recovery, /removed|deleted/);
    assert.doesNotMatch(recovery, /diff_versions/);
    assert.equal((await fetch(path, { headers })).status, 404);
  }
});

test('publish under a name another page answers to: refused, so no second, public page appears', async () => {
  data(await call('publish_page', { name: 'report.html', html: '<title>Report</title><p>v1</p>', public: true }));
  const r = await call('publish_page', { name: 'report', html: '<title>Report</title><p>meant as v2</p>' });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /did you mean 'report\.html'\?/);
  assert.equal(store.one("SELECT COUNT(*) AS n FROM artifacts WHERE lower(slug) = 'report'").n, 0); // nothing new, public or not
  const v2 = data(await call('publish_page', { name: 'report.html', html: '<title>Report</title><p>v2</p>' }));
  assert.deepEqual([v2.published, v2.visibility], ['v2 of report.html', 'public']); // an update keeps the page's visibility
  const fresh = data(await call('publish_page', { name: 'report-notes.html', html: '<p>new</p>' }));
  assert.equal(fresh.visibility, 'private'); // a new page: private unless asked
});

test('tags, comments, featuring, listing; errors come back as tool results', async (t) => {
  const name = 'meetings.html';
  data(await call('publish_page', { name, html: '<p>Agenda</p>' }));
  const tags = data(await call('tag_pages', { pages: [name, 'missing.html'], add: ['meetings'] }));
  assert.deepEqual(tags, [{ slug: name, tags: ['meetings'] }, { slug: 'missing.html', error: 'no such artifact' }]);
  assert.deepEqual(data(await call('list_pages', { tag: 'meetings' })).map((p) => p.name), [name]);
  assert.equal(data(await call('add_comment', { name, body: 'add the agenda' })).posted, true);
  assert.equal(data(await call('list_comments', { name }))[0].body, 'add the agenda');
  for (const featured of [true, false]) {
    const denied = await call('feature_page', { name, featured });
    assert.equal(denied.isError, true);
    assert.match(denied.content[0].text, /admin only/);
  }
  const requests = transfers(t);
  assert.equal(data(await call('server_info', { include_tags: false })).signed_in_as, 'agent');
  assert.deepEqual(requests.map((r) => r.pathname), ['/api/me']);
  const missing = await call('get_page', { name: 'nope' });
  assert.equal(missing.isError, true);
  assert.match(missing.content[0].text, /no such artifact/);
  assert.equal((await rpc('tools/call', { name: 'nope', arguments: {} })).error.code, -32602);
});

test('publish a Markdown note over MCP', async () => {
  const r = data(await call('publish_page', { name: 'Ideas.md', markdown: '---\ntitle: Ideas\ntags: [brainstorm]\n---\n- [[notes]]\n', public: true }));
  assert.match(r.url, /\/pages\/Ideas\.md$/);
  const page = await (await fetch(`${url}/pages/ideas`)).text();
  assert.match(page, /<h1 class="article-title">Ideas<\/h1>/);
  assert.match(page, /<a class="wikilink" href="\/pages\/notes.html">notes<\/a>/); // resolves to the HTML page
  assert.equal((await call('publish_page', { name: 'empty.md' })).isError, true);
});

test('a trace has a new name and a private audience unless sharing is explicit', async () => {
  const name = 'trace-public.html', transcript = join(dir, 'demo.jsonl');
  const write = (content) => writeFileSync(transcript, JSON.stringify({
    type: 'user', timestamp: '2026-01-01T00:00:00Z', message: { role: 'user', content },
  }) + '\n');
  write('Public example');
  const published = data(await call('publish_trace', { name, transcript, public: true }));
  assert.equal(published.visibility, 'public');
  write('Only for the author');
  for (const options of [{}, { public: false }, { public: true }]) {
    const result = await call('publish_trace', { name, transcript, ...options });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /already exists/);
  }
  assert.equal(store.find(name).latest_version, 1);
  assert.doesNotMatch(await (await fetch(`${url}/api/artifacts/${name}/content`)).text(), /Only for the author/);
  const who = { id: store.userForToken(token).id, is_admin: 1 };
  store.createTeam(who, 'trace-team');
  store.setTeamMember(who, 'trace-team', 'agent');
  store.setFolderTeam(who, 'trace-team', 'trace-team', { teamOnly: true });
  assert.equal(data(await call('publish_trace', { name: 'trace-team/session.html', transcript })).visibility, 'private');
  assert.equal(data(await call('publish_trace', { name: 'trace-team/team.html', transcript, team: 'trace-team' })).visibility, 'team');
  const typed = (file, options) => call('create_from_type', { type: 'trace', name: 'trace-team/' + file + '.html',
    content: { title: 'Small trace', events: [{ kind: 'user', text: 'Example' }] }, ...options });
  assert.equal(data(await typed('private')).visibility, 'private');
  assert.equal(data(await typed('members', { team: 'trace-team' })).visibility, 'team');
  assert.equal(data(await typed('shared', { public: true })).visibility, 'public');
  const made = { tool: 'MCP' };
  assert.equal(data(await typed('attributed', { made })).visibility, 'private');
  assert.equal((await typed('shared', { made })).isError, true);
  assert.equal((await typed('shared', { public: false })).isError, true);
  assert.equal(store.find('trace-team/shared.html').latest_version, 1);
  store.deleteTeam(who, 'trace-team');
});

test('publish with how it was made: the prompt, model, tool and skills go with the version, and get_page gives them back', async () => {
  const made = { prompt: 'A chart of sales by region', model: 'Claude Opus 4.5', tool: 'Claude Code', skills: ['dataviz'] };
  const r = data(await call('publish_page', { name: 'made-chart.html', html: '<title>Made chart</title><p>bars</p>', public: true, made }));
  assert.match(r.published, /^v1 of made-chart\.html$/);
  assert.deepEqual(data(await call('get_page', { name: 'made-chart.html' })).made, made);
  // The next version says its own, or nothing.
  data(await call('publish_page', { name: 'made-chart.html', html: '<title>Made chart</title><p>lines</p>', base_version: 1 }));
  assert.equal(data(await call('get_page', { name: 'made-chart.html' })).made, undefined);
  assert.deepEqual(data(await call('get_page', { name: 'made-chart.html', version: 1 })).made, made);
  // A typed page too, and a field the server doesn't know is an error, not dropped.
  const deck = data(await call('create_from_type', { type: 'slides', name: 'made-deck.html', content: { title: 'Deck', slides: [{ title: 'One' }] }, made: { model: 'Claude Sonnet 4.5' } }));
  assert.match(deck.published, /^v1 of made-deck\.html$/);
  assert.deepEqual(data(await call('get_page', { name: 'made-deck.html' })).made, { model: 'Claude Sonnet 4.5' });
  assert.equal((await call('publish_page', { name: 'made-bad.html', html: '<p>x</p>', made: { cost: '1' } })).isError, true);
  assert.ok(!store.find('made-bad.html'));
  const bad = { name: 'made-deck.html', content: { title: 'Replaced', slides: [{ title: 'two' }] }, base_version: 1, made: { prompt: 'x'.repeat(8001) } };
  assert.equal((await call('update_page_content', bad)).isError, true);
  assert.equal(store.find(bad.name).latest_version, 1);
  assert.equal(data(await call('get_page_content', { name: bad.name })).content.title, 'Deck');
});

test("categories: an agent reads the site's list, publishes into one, and sorts a page published without", async () => {
  assert.deepEqual(data(await call('list_categories', {})), { categories: [] });
  store.setSiteCategories({ is_admin: true }, [{ name: 'reports', description: 'Figures and findings.' }, { name: 'guides', description: 'How to do something.' }]);
  try {
    assert.deepEqual(data(await call('list_categories', {})).categories.map((c) => [c.name, c.description, c.pages]), [['reports', 'Figures and findings.', 0], ['guides', 'How to do something.', 0]]);
    const r = data(await call('publish_page', { name: 'cat-report.html', html: '<title>Q3</title><p>figures</p>', public: true, category: 'reports' }));
    assert.equal(r.category, 'reports');
    data(await call('publish_page', { name: 'cat-howto.html', html: '<title>How to</title><p>steps</p>', public: true }));
    assert.deepEqual(data(await call('set_page_category', { name: 'cat-howto.html', category: 'guides' })), { page: 'cat-howto.html', category: 'guides', tags: ['guides'] });
    assert.deepEqual(data(await call('list_categories', {})).categories.map((c) => c.pages), [1, 1]);
    assert.deepEqual(data(await call('set_page_category', { name: 'cat-howto.html', category: '' })), { page: 'cat-howto.html', category: null, tags: [] });
    const refused = await call('publish_page', { name: 'cat-other.html', html: '<title>Other</title>', category: 'memes' });
    assert.equal(refused.isError, true);
    assert.ok(!store.find('cat-other.html'));
    const name = 'cat-refused.html';
    for (const args of [
      { html: '<p>page</p>' }, { files: [{ path: 'index.html', base64: Buffer.from('bundle').toString('base64') }] },
      { type: 'dashboard', content: { title: 'Numbers', tiles: [{ label: 'Q', value: 2 }] } },
    ]) {
      const r = await call(args.type ? 'create_from_type' : 'publish_page', { name, ...args, public: true, made: { prompt: 'example' }, category: 'memes' });
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, /categories/);
      assert.equal((await fetch(`${url}/api/artifacts/${name}`)).status, 404);
      assert.ok(!store.find(name));
    }
    assert.match(refused.content[0].text, /isn't one of this site's categories: reports, guides/);
  } finally { store.setSiteCategories({ is_admin: true }, []); }
});

test('every request a tool call makes is labelled with that tool, for the usage stats', async () => {
  store.run('DELETE FROM api_calls');
  await rpc('tools/call', { name: 'search_pages', arguments: { query: 'anything' } });
  await rpc('tools/call', { name: 'list_pages', arguments: {} });
  const rows = store.all("SELECT client, name, route FROM api_calls ORDER BY id");
  assert.deepEqual(rows.map((r) => `${r.client}/${r.name} ${r.route}`), ['mcp/search_pages /api/search', 'mcp/list_pages /api/artifacts']);
});

test('MCP publishes nested paths, moves pages, and scopes lists by folder', async () => {
  const first = data(await call('publish_page', { name: 'mcp-folder/note.md', markdown: '# Folder MCP', public: true }));
  assert.match(first.url, /\/mcp-folder\/note.md$/);
  const moved = data(await call('move_pages', { moves: [{ from: 'mcp-folder/note.md', to: 'mcp-archive/note.md' }] }));
  assert.match(moved[0].url, /\/mcp-archive\/note.md$/);
  const list = data(await call('list_pages', { folder: 'mcp-archive' }));
  assert.deepEqual(list.map((p) => p.name), ['mcp-archive/note.md']);
  const name = 'mcp-archive/site.html';
  data(await call('publish_page', { name, files: folder({ 'index.html': '<title>Site</title>', 'x.js': '1' }) }));
  const [site] = data(await call('list_pages', { folder: 'mcp-archive', sort: 'title', limit: 1, offset: 1 }));
  assert.deepEqual([site.name, site.bundled], [name, true]);
  const copy = data(await call('duplicate_page', { name: 'mcp-archive/note.md', to: 'mcp-drafts/note.md' }));
  assert.deepEqual([copy.name, copy.copied_from, copy.visibility], ['mcp-drafts/note.md', 'mcp-archive/note.md', 'private']);
  assert.match(copy.share_url, /\/v\//);
  assert.equal((await call('duplicate_page', { name: 'mcp-archive/note.md', to: 'mcp-drafts/note.md' })).isError, true);
});

test('MCP lists the comments waiting on your pages, to answer and resolve', async () => {
  data(await call('publish_page', { name: 'mcp-feedback.html', html: '<title>Feedback</title><p>draft</p>' }));
  const c = data(await call('add_comment', { name: 'mcp-feedback.html', body: 'Say why this matters' }));
  data(await call('publish_page', { name: 'mcp-feedback.html', html: '<title>Feedback</title><p>draft, and why it matters</p>' }));
  const waiting = data(await call('list_open_comments', { name: 'mcp-feedback.html' }));
  assert.equal(waiting.count, 1);
  const [one] = waiting.comments;
  assert.deepEqual([one.id, one.page, one.version, one.latest_version, one.stale, one.body, one.replies], [c.id, 'mcp-feedback.html', 1, 2, true, 'Say why this matters', []]);
  assert.match(one.url, /^http.*\/pages\/mcp-feedback\.html$/);
  assert.match(one.created, /^\d{4}-\d\d-\d\dT/);
  data(await call('add_comment', { name: 'mcp-feedback.html', body: 'Added in v2', reply_to: c.id }));
  assert.deepEqual(data(await call('list_open_comments', { name: 'mcp-feedback.html' })).comments[0].replies.map((r) => r.body), ['Added in v2']);
  data(await call('resolve_comment', { id: c.id }));
  assert.equal(data(await call('list_open_comments', {})).comments.some((x) => x.id === c.id), false);

  // A single open thread can exceed the feedback text budget before the row limit.
  const name = 'mcp-feedback.html';
  const root = data(await call('add_comment', { name, body: 'Q'.repeat(9000) }));
  for (const body of ['A', 'B']) data(await call('add_comment', { name, reply_to: root.id, body: body.repeat(9000) }));
  const a = data(await call('get_open_feedback', { name }));
  assert.ok(a.next_cursor);
  const b = data(await call('get_open_feedback', { name, cursor: a.next_cursor }));
  assert.equal(b.threads[0].continued, true);
  assert.deepEqual([a, b].flatMap((r) => r.threads[0].replies.map((reply) => reply.body[0])), ['A', 'B']);
  assert.equal(b.next_cursor, null);
});

test('returning to a page does not download earlier prompts or unrequested source', async (t) => {
  const name = 'long-running.html', prompt = 'x'.repeat(8000);
  const source = (week) => `<title>Week ${week}</title><p>${'y'.repeat(prompt.length)}</p>`;
  for (let i = 1; i <= 3; i++) {
    data(await call('publish_page', { name, html: source(i), made: { prompt } }));
  }
  const requests = transfers(t);
  const current = data(await call('get_page', { name, metadata_only: true }));
  assert.deepEqual([current.version, current.can_edit, current.html, current.made], [3, true, undefined, undefined]);
  const recent = data(await call('page_history', { name, limit: 2 }));
  const earlier = data(await call('page_history', { name, limit: 2, before: recent.next_before }));
  assert.deepEqual(recent.versions.map((v) => v.version), [2, 3]);
  assert.deepEqual(earlier.versions.map((v) => v.version), [1]);
  assert.equal(earlier.next_before, null);
  assert.ok(data(await call('get_share_link', { name })).share_url);
  const history = requests.filter((r) => r.query.get('summary') === 'history');
  assert.deepEqual(history.map((r) => [r.query.get('limit'), r.query.get('before')]), [['2', null], ['2', '2']]);
  assert.ok(requests.every((r) => r.received < prompt.length), 'no response should include a prompt or page source');
  const old = data(await call('get_page', { name, version: 2 }));
  assert.deepEqual([old.version, old.made.prompt], [2, prompt]);
  assert.equal(old.html, source(2));
  const read = requests.at(-1);
  assert.equal(read.pathname, '/api/source/' + name);
  assert.ok(read.received < Buffer.byteLength(source(2)) + 2 * prompt.length, 'source and only one attribution');
  data(await call('trash_page', { name }));
  assert.equal(data(await call('get_page', { name, metadata_only: true })).can_edit, false);
});

test('MCP reads and writes a page\'s data', async () => {
  data(await call('publish_page', { name: 'mcp-queue.html', html: '<title>Queue</title><meta name="html-server-data" content=""><p>q</p>', public: true }));
  const set = data(await call('set_page_data', { name: 'mcp-queue.html', key: 'items', value: [{ id: 1, text: 'first' }], if_rev: 0 }));
  assert.deepEqual([set.key, set.rev, set.value], ['items', 1, [{ id: 1, text: 'first' }]]);
  assert.equal((await call('set_page_data', { name: 'mcp-queue.html', key: 'items', value: [], if_rev: 0 })).isError, true);
  data(await call('set_page_data', { name: 'mcp-queue.html', key: 'label:1', value: 'good', scope: 'each' }));
  assert.deepEqual(data(await call('get_page_data', { name: 'mcp-queue.html' })).items.map((i) => i.key), ['items']);
  const labels = data(await call('get_page_data', { name: 'mcp-queue.html', scope: 'each', key: 'label:1' }));
  assert.deepEqual(labels.items.map((i) => [i.value, i.mine]), [['good', true]]);
  assert.deepEqual(data(await call('delete_page_data', { name: 'mcp-queue.html', key: 'items' })), { scope: 'shared', deleted: 1 });
  assert.equal((await call('get_page_data', { name: 'mcp-queue.html', scope: 'everyone' })).isError, true);
  // Several at once, all or none: a whiteboard's elements, say.
  const many = data(await call('set_page_data', { name: 'mcp-queue.html', items: [{ key: 'el/a', value: { type: 'text', x: 0, y: 0, text: 'A' } }, { key: 'el/b', value: { type: 'arrow', from: 'a', to: [100, 0] }, if_rev: 0 }] }));
  assert.deepEqual(many.items.map((i) => [i.key, i.rev]), [['el/a', set.rev + 1], ['el/b', set.rev + 1]]);
  assert.equal((await call('set_page_data', { name: 'mcp-queue.html', items: [{ key: 'el/c', value: 1 }, { key: 'el/a', value: 2, if_rev: 0 }] })).isError, true);
  assert.deepEqual(data(await call('get_page_data', { name: 'mcp-queue.html' })).items.map((i) => i.key), ['el/a', 'el/b']);
  assert.equal((await call('set_page_data', { name: 'mcp-queue.html', key: 'only-a-key' })).isError, true);
});

test('MCP makes a page from a type, reads its content and changes it', async () => {
  const types = data(await call('list_page_types', {}));
  assert.deepEqual(types.map((t) => t.name), BUILTIN_TYPE_NAMES);
  const content = { title: 'Weekly numbers', tiles: [{ label: 'Signups', value: 120 }] };
  const made = data(await call('create_from_type', { type: 'dashboard', name: 'mcp-dash.html', content }));
  assert.deepEqual([made.published, made.type, made.visibility], ['v1 of mcp-dash.html', 'dashboard', 'private']);
  assert.match(made.share_url, /\/v\//);
  assert.equal((await call('create_from_type', { type: 'dashboard', name: 'mcp-dash.html', content })).isError, true); // never a second v of an existing page
  const read = data(await call('get_page_content', { name: 'mcp-dash.html' }));
  assert.deepEqual([read.type, read.version, read.content], ['dashboard', 1, content]);
  const patch = await call('patch_page', { name: 'mcp-dash.html', base_version: 1, edits: [{ old_str: '120', new_str: '133' }] });
  assert.match(patch.content[0].text, /update_page_content/);
  read.content.tiles[0].value = 133;
  const next = data(await call('update_page_content', { name: 'mcp-dash.html', content: read.content, base_version: read.version, note: 'week 48' }));
  assert.deepEqual([next.published, next.visibility], ['v2 of mcp-dash.html', 'private']);
  assert.equal(next.visual_url, url + '/review/mcp-dash.html?of=visual&from=1&to=2');
  assert.equal((await call('update_page_content', { name: 'mcp-dash.html', content, base_version: 1 })).isError, true);
  const wrong = await call('create_from_type', { type: 'dashboard', name: 'mcp-bad.html', content: { tiles: [] } });
  assert.match(wrong.content[0].text, /content\.title is required/);
});

test('MCP rejects invalid argument types before publishing or modifying anything', async (t) => {
  for (const value of ['false', 'true', 0, 1, null, {}]) {
    const r = await call('publish_page', { name: 'invalid-public.html', html: '<p>Private</p>', public: value });
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /public must be boolean/);
  }
  assert.equal((await fetch(url + '/pages/invalid-public.html')).status, 404);
  assert.equal((await call('move_pages', { moves: [null] })).isError, true);
  assert.equal((await call('publish_page', { name: 'invalid-version.html', html: '<p>x</p>', base_version: '1' })).isError, true);
  assert.equal((await call('tag_pages', { pages: 'plan.html', add: ['oops'] })).isError, true);
  const requests = transfers(t);
  const edit = { name: 'a.html', base_version: 1, changes: [{ op: 'delete', path: 'file.js' }] };
  for (const bad of [{ base_version: undefined }, { changes: [] }, { changes: [{ op: 'unknown', path: 'x' }] }, { dryrun: true }]) {
    assert.equal((await call('apply_bundle_changes', { ...edit, ...bad })).isError, true);
  }
  assert.equal(requests.length, 0);
  const valid = data(await call('publish_page', { name: 'boolean-false.html', html: '<p>Private</p>', public: false }));
  assert.equal(valid.visibility, 'private');
});

test('set_page_visibility publishes without new content and can revoke public access', async () => {
  const name = 'visibility/mcp.md';
  const made = data(await call('publish_page', { name, markdown: '# Visibility' }));
  const { tools } = (await rpc('tools/list')).result;
  assert.ok(tools.some((t) => t.name === 'set_page_visibility'));
  assert.equal((await fetch(made.url)).status, 404);
  const changed = data(await call('set_page_visibility', { name, visibility: 'public' }));
  assert.equal(changed.visibility, 'public');
  assert.equal((await fetch(changed.url)).status, 200);
  assert.equal(data(await call('page_history', { name })).versions.length, 1);
  const other = store.userForToken(store.createUser('visibility-other')).id;
  store.putVersion(other, 'other-visibility.md', Buffer.from('# Other'));
  assert.equal((await call('set_page_visibility', { name: 'other-visibility.md', visibility: 'private' })).isError, true);
  assert.equal((await call('set_page_visibility', { name, visibility: 'invalid' })).isError, true);
  const hidden = data(await call('set_page_visibility', { name, visibility: 'private' }));
  assert.equal(hidden.visibility, 'private');
  assert.equal((await fetch(changed.url)).status, 404);
  assert.equal((await fetch(made.share_url)).status, 404);
  assert.equal((await fetch(hidden.share_url)).status, 200);
  assert.equal(data(await call('set_page_visibility', { name, visibility: 'private' })).share_url, hidden.share_url);
  assert.equal(data(await call('page_history', { name })).versions.length, 1);
});

test('teams over MCP: publish to a team, list teams, set team visibility', async () => {
  const me = { id: store.userForToken(token).id, is_admin: 1 };
  store.createTeam(me, 'mcp-docs');
  store.setTeamMember(me, 'mcp-docs', 'agent');
  const mate = store.createUser('mcp-mate');
  store.setTeamMember(me, 'mcp-docs', 'mcp-mate');
  assert.deepEqual(data(await call('list_teams', {})).map((t) => [t.name, t.role, t.members]), [['mcp-docs', 'member', 2]]);

  // A new page given a team is the team's alone unless it's made public.
  const made = data(await call('publish_page', { name: 'team/mcp.md', markdown: '# Team note', team: 'mcp-docs' }));
  assert.deepEqual([made.visibility, made.team], ['team', 'mcp-docs']);
  assert.match(made.note, /Only the mcp-docs team/);
  assert.equal((await fetch(`${url}/api/artifacts/team/mcp.md`)).status, 404);
  assert.equal((await fetch(`${url}/api/artifacts/team/mcp.md`, { headers: { Authorization: `Bearer ${mate}` } })).status, 200);
  assert.equal(data(await call('get_page', { name: 'team/mcp.md' })).team, 'mcp-docs');
  store.setFolderTeam(me, 'mcp-handbook', 'mcp-docs', { teamOnly: true });
  const inherited = data(await call('publish_page', { name: 'mcp-handbook/note.md', markdown: '# Inherited' }));
  assert.deepEqual([inherited.team, inherited.visibility], ['mcp-docs', 'team']);
  const typed = data(await call('create_from_type', { name: 'mcp-handbook/typed.html', type: 'dashboard', content: { title: 'Counts', tiles: [{ label: 'Notes', value: 2 }] } }));
  assert.deepEqual([typed.team, typed.visibility], ['mcp-docs', 'team']);
  const personal = data(await call('publish_page', { name: 'mcp-handbook/personal.md', markdown: '# Solo', public: false }));
  assert.equal(personal.visibility, 'private');
  const updated = data(await call('publish_page', { name: 'mcp-handbook/personal.md', markdown: '# Second version' }));
  assert.equal(updated.visibility, 'private');

  assert.equal((await call('publish_page', { name: 'team/other.md', markdown: '# x', team: 'not-mine' })).isError, true);
  const open = data(await call('publish_page', { name: 'team/open.md', markdown: '# Open', team: 'mcp-docs', public: true }));
  assert.deepEqual([open.visibility, open.team], ['public', 'mcp-docs']);

  const solo = data(await call('publish_page', { name: 'team/solo.md', markdown: '# Solo' }));
  assert.equal(solo.visibility, 'private');
  assert.equal((await call('set_page_visibility', { name: 'team/solo.md', visibility: 'team' })).isError, true); // which team?
  const shared = data(await call('set_page_visibility', { name: 'team/solo.md', visibility: 'team', team: 'mcp-docs' }));
  assert.deepEqual([shared.visibility, shared.team], ['team', 'mcp-docs']);
});

test('MCP management tools preserve source history and enforce owner/author permissions', async () => {
  const name = 'management/mcp.md';
  const markdown = '\uFEFF# Manage';
  await call('publish_page', { name, markdown });
  assert.equal(data(await call('get_page', { name })).html, markdown);
  const shared = data(await call('get_share_link', { name }));
  const rotated = data(await call('rotate_share_link', { name }));
  assert.equal((await fetch(shared.share_url)).status, 404);
  assert.equal((await fetch(rotated.share_url)).status, 200);
  const bytes = Buffer.from([0, 255, 137, 80, 78, 71]);
  assert.equal((await call('upload_asset', { name: 'mcp-asset.png', base64: bytes.toString('base64') })).isError, undefined);
  assert.deepEqual(Buffer.from(store.asset('mcp-asset.png').data), bytes);
  assert.ok(data(await call('list_assets', {})).some((a) => a.name === 'mcp-asset.png'));
  assert.equal((await call('upload_asset', { name: 'bad.png', base64: 'not base64!' })).isError, true);
  assert.equal(store.asset('bad.png'), null);
  const c = data(await call('add_comment', { name, body: 'Review me' }));
  await call('resolve_comment', { id: c.id });
  assert.equal(data(await call('list_comments', { name }))[0].resolved, true);
  await call('reopen_comment', { id: c.id });
  assert.equal(data(await call('list_comments', { name }))[0].resolved, false);
  assert.equal((await call('resolve_comment', { id: -1 })).isError, true);
  const foreignToken = store.createUser('management-mcp-other');
  const foreign = store.userForToken(foreignToken).id;
  store.putVersion(foreign, 'management-other.md', Buffer.from('# Other'));
  store.putAsset(foreign, 'foreign.png', bytes);
  const response = await fetch(`${url}/api/artifacts/management-other.md/comments`, { method: 'POST', headers: { Authorization: `Bearer ${foreignToken}` }, body: JSON.stringify({ body: 'Foreign review' }) });
  const foreignComment = await response.json();
  assert.equal((await call('resolve_comment', { id: foreignComment.id })).isError, true);
  assert.equal((await call('reopen_comment', { id: foreignComment.id })).isError, true);
  for (const tool of ['get_share_link', 'rotate_share_link', 'trash_page']) assert.equal((await call(tool, { name: 'management-other.md' })).isError, true);
  assert.equal((await call('delete_asset', { name: 'foreign.png' })).isError, true);
  assert.equal((await call('upload_asset', { name: 'foreign.png', base64: bytes.toString('base64') })).isError, true);
  await call('delete_asset', { name: 'mcp-asset.png' });
  assert.equal(store.asset('mcp-asset.png'), null);
  await call('trash_page', { name });
  assert.ok(data(await call('list_trash', {})).some((p) => p.slug === name));
  store.apply(foreign, 'management-other.md', 'trash');
  assert.ok(!data(await call('list_trash', {})).some((p) => p.slug === 'management-other.md'));
  assert.equal((await call('restore_page', { name: 'management-other.md' })).isError, true);
  assert.equal(data(await call('restore_page', { name })).state, 'active');
  assert.equal(data(await call('page_history', { name })).versions.length, 1);
  assert.equal(data(await call('get_page', { name })).visibility, 'private');
});

test('MCP treats an explicit version zero as a missing version', async () => {
  const name = 'versions/start-at-one.md';
  await call('publish_page', { name, markdown: '# First' });
  const latest = data(await call('add_comment', { name, body: 'Latest version' }));
  assert.equal(latest.version, 1);
  for (const [tool, args] of [
    ['restore_version', { version: 0 }], ['get_page', { version: 0 }],
    ['diff_versions', { from: 0 }], ['diff_versions', { to: 0 }],
    ['add_comment', { version: 0, body: 'Missing version' }],
  ]) {
    assert.equal((await call(tool, { name, ...args })).isError, true, tool);
  }
  assert.deepEqual(data(await call('list_comments', { name, version: 0 })), []);
  assert.equal(data(await call('list_comments', { name })).length, 1);
  assert.equal(data(await call('page_history', { name })).versions.length, 1);
});

test('publish_page accepts a complete folder from an agent and keeps new pages private', async () => {
  const name = 'agent-folder.html';
  const files = (values) => folder({ 'index.html': '<title>Agent site</title>', 'chart.json': values });
  const result = data(await call('publish_page', { name, files: files('[1,2]') }));
  assert.equal(result.visibility, 'private');
  assert.match(await (await fetch(result.share_url)).text(), /<base href="\/_bundle\//);
  assert.equal(result.visual_url, undefined);
  const next = data(await call('publish_page', { name, base_version: 1, files: files('[1,3]') }));
  const summary = data(await call('diff_versions', { name, files_only: true }));
  assert.equal(summary.visual_url, url + '/review/' + name + '?of=visual&from=1&to=2');
  assert.equal(next.visual_url, summary.visual_url);
  assert.deepEqual(summary.files, [{ path: 'chart.json', status: 'modified', before: 5, after: 5, kind: 'text' }]);
  assert.ok(!JSON.stringify(summary).includes(result.share_url));
  const changed = await call('diff_versions', { name, file: 'chart.json' });
  assert.match(changed.content[0].text, /-2\]\n\+3\]/);
  assert.equal((await call('diff_versions', { name, file: 'missing.css' })).isError, true);
});

test('an agent updates one chart in a multi-file dashboard over MCP', async (t) => {
  const name = 'reports/quarterly.html', path = 'charts/revenue.js';
  const html = '<title>Quarterly results</title><link rel="stylesheet" href="style.css">'
    + '<h2>Revenue</h2><div id="sales"></div><h2>Orders</h2><div id="orders"></div>'
    + '<script src="charts/revenue.js"></script><script src="charts/orders.js"></script><a href="data/export.csv">Download</a>';
  const chart = (id, values) => `for(const v of [${values}]){const bar=document.createElement("meter");bar.max=100;bar.value=v;document.getElementById("${id}").append(bar)}`;
  const original = {
    'index.html': html, [path]: chart('sales', [42, 61, 75]), 'charts/orders.js': chart('orders', [25, 37, 82]),
    'style.css': 'meter { display: block; width: 12rem }', 'data/export.csv': 'untouched,2026\n'.repeat(20000),
    'assets/mark.png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X6vkAAAAASUVORK5CYII=', 'base64'),
  };
  const page = data(await call('publish_page', { name, files: folder(original), note: 'Week one' }));
  const issue = data(await call('add_comment', { name, quote: 'Revenue', body: 'Correct the last bar to 79.' }));
  data(await call('add_comment', { name, reply_to: issue.id, body: 'Only the revenue chart needs changing.' }));
  original['index.html'] = html.replace('Quarterly results', 'Q3 results');
  data(await call('publish_page', { name, base_version: 1, html: original['index.html'], note: 'Week two heading' }));

  // A later session knows just the name. Observe everything crossing the HTTP
  // boundary for this edit, independently of what the MCP process returns.
  await stopMcp();
  mcp = launch(token);
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'returning-agent', version: '1' } });
  mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  const requests = transfers(t);
  const feedback = data(await call('get_open_feedback', { name }));
  assert.equal(feedback.threads.length, 1);
  const [thread] = feedback.threads;
  assert.deepEqual([thread.id, thread.stale, thread.anchor.quote, thread.replies.length, thread.can_resolve], [issue.id, true, 'Revenue', 1, true]);
  assert.equal(thread.review_url, `${url}/review/${name}?v=1#comment-${issue.id}`);
  const before = data(await call('list_bundle_files', { name }));
  assert.equal(before.version, 2);
  const target = before.files.find((f) => f.path === `charts/${thread.anchor.quote.toLowerCase()}.js`);
  const read = data(await call('read_bundle_file', { name, version: before.version, path: target.path }));
  assert.equal(read.sha256, target.sha256);
  const old_text = read.text.match(/\[[\d,]+\]/)[0];
  const values = JSON.parse(old_text);
  values[values.length - 1] = Number(thread.body.match(/\d+/)[0]);
  const changes = [{ op: 'edit', path: read.path, if_sha256: read.sha256, old_text, new_text: JSON.stringify(values) }];
  const args = { name: before.name, base_version: before.version, base_check: before.base_check, changes, note: 'Correct Q3 revenue' };
  const preview = data(await call('apply_bundle_changes', { ...args, dry_run: true }));
  assert.deepEqual([preview.dry_run, preview.latest_version], [true, 2]);
  const result = data(await call('apply_bundle_changes', args));
  assert.deepEqual([result.version, result.visibility, result.changed], [3, 'private', preview.changed]);
  assert.equal(result.visual_url, `${url}/review/${name}?of=visual&from=2&to=3`);
  assert.deepEqual(result.changed.map((f) => f.path), [path]);
  const after = data(await call('list_bundle_files', { name, version: result.version }));
  assert.equal(after.files.find((f) => f.path === path).sha256, result.changed[0].sha256);
  const reads = requests.filter((r) => r.method === 'GET');
  assert.ok(reads.every((r) => /^\/api\/(feedback|bundles)\//.test(r.pathname)));
  assert.deepEqual(reads.map((r) => r.query.get('path')).filter(Boolean), [path]);
  const writes = requests.filter((r) => r.method !== 'GET');
  assert.deepEqual(writes.map((r) => r.method), ['PATCH', 'PATCH']);
  const [previewBytes, upload] = writes.map((r) => r.sent);
  const total = requests.reduce((sum, r) => sum + r.sent + r.received, 0);
  assert.ok(total < original['data/export.csv'].length, 'the whole session must cost less than the unused CSV');

  // Verify both snapshots independently of what the agent saw.
  const artifact = store.find(name), corrected = { ...original, [path]: chart('sales', [42, 61, 79]) };
  const replacement = Buffer.byteLength(JSON.stringify({ files: folder(corrected) }));
  t.diagnostic(`${before.file_count} files, ${before.total_bytes} bytes. Read ${read.bytes_read} source bytes. Preview ${previewBytes} bytes. Published ${upload} JSON bytes (full replacement ${replacement}). Only ${path} changed.`);
  for (const [n, expected] of [[2, original], [3, corrected]]) {
    const manifest = n === 2 ? before : after;
    assert.deepEqual(manifest.files.map((f) => f.path), Object.keys(expected).sort());
    for (const f of manifest.files) {
      const bytes = Buffer.from(expected[f.path]);
      assert.equal(f.size, bytes.length);
      assert.equal(f.sha256, createHash('sha256').update(bytes).digest('hex'));
      assert.deepEqual(store.bundleFile(artifact.id, n, store.bundleKey(artifact, n, false), f.path, false), bytes);
    }
  }
  assert.equal(data(await call('get_share_link', { name })).share_url, page.share_url);
  assert.deepEqual(data(await call('page_history', { name })).versions.map((v) => v.note), ['Week one', 'Week two heading', args.note]);
  assert.equal(data(await call('get_open_feedback', { name })).threads[0].id, thread.id);
  data(await call('add_comment', { name, reply_to: thread.id, body: 'Corrected the last bar in v3.' }));
  data(await call('resolve_comment', { id: thread.id }));
  assert.deepEqual(data(await call('get_open_feedback', { name })).threads, []);
});

test('MCP rejects stale or ambiguous edits and lets the agent merge a newer version', async () => {
  const name = 'changes.html', path = 'charts/plot.js', entry = '<title>Plot</title>';
  const files = folder({ 'index.html': entry, [path]: 'let a=3,b=3;', 'obsolete.css': 'x' });
  data(await call('publish_page', { name, files }));
  const change = { op: 'edit', path, old_text: 'a=3', new_text: 'a=5' };
  const patch = (overrides) => call('apply_bundle_changes', { name, base_version: 1, changes: [change], ...overrides });
  const ambiguous = await patch({ changes: [{ ...change, old_text: '3' }] });
  assert.equal(ambiguous.isError, true);
  assert.equal(ambiguous.structuredContent.code, 'ambiguous_match');
  const missing = await call('read_bundle_file', { name, path: 'bogus.js' });
  assert.equal(missing.structuredContent.status, 404);
  assert.match(missing.content[0].text, /list_bundle_files/);
  const first = data(await call('read_bundle_file', { name, path }));
  assert.equal(first.version, 1);
  data(await patch({ changes: [
    { op: 'replace', path, text: 'let a=3,b=7;' }, { op: 'delete', path: 'obsolete.css' }, { op: 'add', path: 'new.css', text: 'y' },
  ] }));
  const stale = await patch();
  assert.equal(stale.isError, true);
  const { code, status, base_version, latest_version } = stale.structuredContent;
  assert.deepEqual([code, status, base_version, latest_version], ['version_conflict', 409, 1, 2]);
  assert.match(stale.content[0].text, /list_bundle_files.*read_bundle_file/);
  const current = data(await call('read_bundle_file', { name, path, version: latest_version }));
  assert.equal(current.text, 'let a=3,b=7;');
  assert.equal((await patch({ base_version: 2, changes: [{ ...change, if_sha256: first.sha256 }] })).structuredContent.code, 'hash_conflict');
  assert.equal(data(await patch({ base_version: current.version, changes: [{ ...change, if_sha256: current.sha256 }] })).version, 3);
  assert.equal(data(await call('read_bundle_file', { name, path })).text, 'let a=5,b=7;');
  assert.deepEqual(data(await call('list_bundle_files', { name })).files.map((f) => f.path), [path, 'index.html', 'new.css']);
});

test('MCP continues a filtered manifest and a UTF-8 file at byte offsets', async () => {
  const name = 'pages-of-files.html', path = 'nested/x ?&#+.js', text = '\ufeff💡=1;\r\n界';
  const files = folder({ [path]: text, 'index.html': 'Entry', 'nested/y.css': 'x' });
  data(await call('publish_page', { name, files }));
  const first = data(await call('list_bundle_files', { name, prefix: 'nested/', limit: 1 }));
  assert.deepEqual([first.total, first.file_count, first.files[0].path, first.next_offset], [2, 3, path, 1]);
  const next = data(await call('list_bundle_files', { name, version: first.version, prefix: 'nested/', offset: first.next_offset }));
  assert.deepEqual([next.files[0].path, next.next_offset], ['nested/y.css', null]);
  let offset = 0, received = '';
  do {
    const part = data(await call('read_bundle_file', { name, version: first.version, path, offset, limit: 4 }));
    assert.equal(part.encoding, 'utf8');
    assert.ok(part.bytes_read > 0 && part.bytes_read <= 4);
    if (part.next_offset != null) assert.equal(part.next_offset, offset + part.bytes_read);
    received += part.text;
    offset = part.next_offset;
  } while (offset != null);
  assert.equal(received, text);
});

test('MCP publishes a page type of its own, makes a page from it and upgrades it', async () => {
  const made = data(await call('publish_page_type', { name: 'types/report.html', template: REPORT_TEMPLATE, definition: REPORT_DEFINITION }));
  assert.deepEqual([made.published, made.type, made.visibility], ['v1 of types/report.html', 'types/report.html', 'private']);
  assert.deepEqual(data(await call('list_page_types', {})).map((t) => t.name), [...BUILTIN_TYPE_NAMES, 'types/report.html']);
  assert.equal(data(await call('get_page_type', { name: 'types/report.html', template: true })).template, REPORT_TEMPLATE);
  const page = data(await call('create_from_type', { type: 'types/report.html', name: 'mcp-week.html', content: REPORT_DEFINITION.example }));
  assert.equal(page.type, 'types/report.html');
  assert.equal(data(await call('publish_page_type', { name: 'types/report.html', template: REPORT_TEMPLATE_V2, definition: REPORT_DEFINITION_V2, base_version: 1 })).published, 'v2 of types/report.html');
  assert.equal(data(await call('get_page_content', { name: 'mcp-week.html' })).type_version, 1);
  const up = data(await call('update_page_content', { name: 'mcp-week.html', content: REPORT_DEFINITION_V2.example, upgrade: true }));
  assert.deepEqual([up.published, up.type_version], ['v2 of mcp-week.html', 2]);
  const wrong = await call('publish_page_type', { name: 'types/bad.html', template: '<p>no slots</p>', definition: REPORT_DEFINITION });
  assert.match(wrong.content[0].text, /must hold the content/);
});

test('get_page keeps complete characters with an older server that slices within a pair', async t => {
  const name = 'old-slices.html', text = 'X💡a';
  const page = { slug: name, url: '/' + name, latest_version: 1, title: 'Earlier', updated_at: 1 };
  const mock = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.ok(url.endsWith('/api/source/' + name));
    const { offset, limit } = JSON.parse(init.body);
    const html = text.slice(offset, offset + limit);
    return Response.json({ page, version: 1, sha256: createHash('sha256').update(text).digest('hex'),
      offset, end: offset + html.length, total: text.length, html, truncated: true });
  });
  const read = offset => TOOLS.find(t => t.name === 'get_page').run({ name, offset, limit: 2 });
  const first = await read(0), next = await read(first.end);
  assert.deepEqual([first.html, first.end, next.html, next.end], ['X', 1, '💡', 3]);
  await assert.rejects(() => read(2), /offset splits/);
  assert.equal(mock.mock.callCount(), 3);
});

test('get_page falls back to safe local ranges only when the server lacks the read route', async t => {
  const page = { slug: 'legacy.html', url: '/legacy.html', latest_version: 2, title: 'Latest', updated_at: 1 };
  let error = 'no route', downloads = 0;
  t.mock.method(globalThis, 'fetch', async url => {
    if (url.includes('/api/source/')) return Response.json({ error }, { status: 404 });
    if (url.endsWith('/versions/1')) {
      downloads++;
      return new Response('X💡a', { headers: { 'Content-Type': 'text/plain' } });
    }
    return Response.json(page);
  });
  const tool = TOOLS.find(t => t.name === 'get_page');
  const read = () => tool.run({ name: page.slug, version: 1, limit: 2 });
  const first = await read();
  assert.deepEqual([first.html, first.end, first.total, first.version], ['X', 1, 4, 1]);
  error = 'no such version';
  await assert.rejects(read, /no such version/);
  assert.equal(downloads, 1);
});

test('MCP still converts raw HTML when an older server ignores the Markdown format', async (t) => {
  const page = { slug: 'legacy.html', url: '/legacy.html', latest_version: 2, title: 'Latest', updated_at: 1 };
  t.mock.method(globalThis, 'fetch', async (url) => String(url).includes('/versions/')
    ? new Response('<title>Earlier</title><p>Old text</p>', { headers: { 'Content-Type': 'text/plain' } })
    : Response.json(page));
  const result = await TOOLS.find((tool) => tool.name === 'get_page').run({ name: page.slug, version: 1, markdown: true });
  assert.equal(result.markdown, '# Earlier\n\nOld text\n');
});

test('MCP Markdown stops at a whole character before transferring the preview', async t => {
  const name = 'large-preview.md', start = '# Preview\n\n'.padEnd(199999, 'a');
  const text = start + '💡' + 'x'.repeat(800000);
  store.putVersion(store.userForToken(token).id, name, Buffer.from(text));
  const requests = transfers(t);
  const result = data(await call('get_page', { name, markdown: true }));
  assert.deepEqual([result.markdown.length, result.markdown.isWellFormed(), result.truncated], [start.length, true, true]);
  assert.ok(requests.length > 0 && requests.every(r => r.received < 210000), 'only the preview should cross the network');
});

test('MCP Markdown uses the requested version after a move without recording a view', async () => {
  const owner = store.userForToken(token).id;
  const from = 'draft/plan.html', name = 'done/plan.html';
  const html = '<title>First</title><p><a href="details.html">See details</a></p>';
  await call('publish_page', { name: from, html });
  store.movePages(owner, [{ from, to: name }]);
  await call('publish_page', { name, html: '<title>Second</title><p>New plan</p>', base_version: 1 });
  const result = data(await call('get_page', { name, version: 1, markdown: true }));
  assert.equal(result.version, 1);
  assert.equal(result.latest_version, 2);
  assert.equal(result.markdown, `# First\n\n[See details](${url}/draft/details.html)\n`);
  assert.equal(data(await call('get_page', { name, version: 1 })).html, html);
  assert.equal(store.views(owner, name).views, 0);
});

test('MCP requests compact receipts and checks a name only for the older visibility fallback', async (t) => {
  const requests = transfers(t);
  const name = 'compat.html', html = '<title>Compatibility</title>';
  const files = [{ path: 'index.html', base64: Buffer.from(html).toString('base64') }];
  const put = (args) => call('publish_page', { name, ...args });
  assert.equal((await put({ html, files })).isError, true);
  assert.equal(data(await put({ html, public: true })).visibility, 'public');
  assert.equal(data(await put({ files, base_version: 1, made: { tool: 'MCP' } })).visibility, 'public');
  assert.equal(data(await put({ html, base_version: 2, category: '' })).visibility, 'public');
  assert.equal(data(await put({ html, base_version: 3 })).published, 'v4 of compat.html');
  assert.deepEqual(requests.map((r) => [r.method, r.pathname, r.query.get('summary')]), [
    ['PUT', '/api/artifacts/compat.html', '1'],
    ['PUT', '/api/publish/compat.html', '1'],
    ['PUT', '/api/publish/compat.html', '1'],
    ['GET', '/api/artifacts/compat.html', '1'],
    ['PUT', '/api/artifacts/compat.html', '1'],
  ]);
});

test('named collaborators get scoped MCP results and current per-page permissions', async () => {
  const owner = store.userForToken(store.createUser('mcp-host')).id;
  const name = 'team/itinerary.md', user = 'agent', page = { name };
  const own = 'my-plan.md', invite = { name: own, user: 'mcp-host' };
  const published = data(await call('publish_page', { name: own, markdown: '# Itinerary' }));
  assert.equal((await call('set_collaborator', { ...invite, role: 'admin' })).isError, true);
  assert.deepEqual(data(await call('set_collaborator', { ...invite, role: 'viewer' })), { name: invite.user, role: 'viewer' });
  assert.deepEqual(data(await call('list_collaborators', { name: own })), [{ name: invite.user, role: 'viewer' }]);
  assert.deepEqual(data(await call('revoke_collaborator', invite)), { revoked: invite.user });
  assert.equal(data(await call('get_share_link', { name: own })).share_url, published.share_url);
  store.putVersion(owner, name, Buffer.from('# Itinerary'), { visibility: 'private' });
  store.setCollaborator(owner, name, user, 'viewer');
  const shared = data(await call('list_pages', { scope: 'shared' }));
  assert.deepEqual(shared.map((p) => [p.name, p.role, p.needs_review]), [[name, 'viewer', false]]);
  const view = data(await call('get_page', page));
  assert.equal(view.can_comment, false);
  assert.equal(view.can_manage_collaborators, false);
  assert.equal(view.can_edit, false);
  for (const [tool, args] of [['list_collaborators', page], ['set_collaborator', { name, user: 'mcp-host', role: 'viewer' }],
    ['publish_page', { name, markdown: '# New' }], ['add_comment', { name, body: 'No' }], ['mark_reviewed', { name, version: 1 }]]) {
    assert.equal((await call(tool, args)).isError, true, tool);
  }
  store.setCollaborator(owner, name, user, 'commenter');
  const pending = data(await call('search_pages', { scope: 'review', query: 'Itinerary' }));
  assert.deepEqual(pending.results.map((p) => [p.name, p.role, p.needs_review]), [[name, 'commenter', true]]);
  assert.equal(data(await call('mark_reviewed', { name, version: 1 })).reviewed_version, 1);
  assert.deepEqual(data(await call('list_pages', { scope: 'review' })), []);
  const c = data(await call('add_comment', { name, body: 'Read it' }));
  assert.equal(data(await call('list_comments', page))[0].can_change, true);
  store.setCollaborator(owner, name, user, 'editor');
  const edit = data(await call('publish_page', { name, markdown: '# Itinerary v2', base_version: 1 }));
  assert.match(edit.published, /v2/);
  assert.ok(!('share_url' in edit));
  assert.equal(data(await call('diff_versions', { name, files_only: true })).visual_url, url + '/review/' + name + '?of=visual&from=1&to=2');
  assert.equal(data(await call('get_page', { name, markdown: true })).can_edit, true);
  assert.equal((await call('rotate_share_link', page)).isError, true);
  store.revokeCollaborator(owner, name, user);
  assert.equal((await call('resolve_comment', { id: c.id })).isError, true);
  assert.equal((await call('get_page', page)).isError, true);
  assert.equal((await call('diff_versions', { name, files_only: true })).isError, true);
  assert.deepEqual(data(await call('list_pages', { scope: 'shared' })), []);
});

test('MCP checks named access again for targeted changes, feedback and metadata reads', async () => {
  const name = 'private/forecast.html', user = 'agent';
  const owner = store.userForToken(store.createUser('mcp-publisher')).id;
  const entry = Buffer.from('<title>Forecast</title><script src="app.js"></script>');
  store.putVersion(owner, name, entry, {
    visibility: 'private', bundle: new Map([['index.html', entry], ['app.js', Buffer.from('show(5)')]]),
  });
  const site = store.describe(name, owner, { summary: true });
  const grant = (role) => store.setCollaborator(owner, name, user, role);
  grant('commenter');
  const comment = data(await call('add_comment', { name, body: 'Check the forecast' }));
  const first = data(await call('list_bundle_files', { name }));
  assert.equal(first.can_edit, false);
  const read = { name, path: 'app.js', version: 1 };
  assert.equal(data(await call('read_bundle_file', read)).text, 'show(5)');
  const patch = { name, base_version: 1, changes: [{ op: 'edit', path: read.path, old_text: 'show(5)', new_text: 'show(6)' }] };
  assert.equal((await call('apply_bundle_changes', patch)).isError, true);
  grant('editor');
  const manifest = data(await call('list_bundle_files', { name }));
  assert.equal(manifest.can_edit, true);
  patch.base_check = manifest.base_check;
  assert.equal(data(await call('apply_bundle_changes', { ...patch, dry_run: true })).dry_run, true);
  grant('viewer');
  assert.equal((await call('apply_bundle_changes', patch)).isError, true);
  const meta = data(await call('get_page', { name, metadata_only: true }));
  assert.deepEqual([meta.role, meta.can_edit, meta.can_comment, meta.can_manage_collaborators], ['viewer', false, false, false]);
  const feedback = data(await call('get_open_feedback', { name }));
  assert.deepEqual([feedback.threads[0].id, feedback.threads[0].can_resolve], [comment.id, false]);
  grant('editor');
  const next = data(await call('apply_bundle_changes', patch));
  assert.equal(next.version, 2);
  assert.ok(!JSON.stringify(next).includes(site.share_url.slice(3)));
  assert.equal(store.describe(name, owner).share_url, site.share_url);
  const history = { name, version: 1, markdown: true };
  const prior = data(await call('get_page', history));
  assert.deepEqual([prior.version, prior.latest_version, prior.role, prior.can_edit], [1, 2, 'editor', true]);
  assert.match(prior.markdown, /Forecast/);
  assert.ok(!JSON.stringify(prior).includes(site.share_url.slice(3)));
  store.revokeCollaborator(owner, name, user);
  for (const [tool, args] of [['list_bundle_files', { name }], ['read_bundle_file', read], ['get_open_feedback', { name }],
    ['get_page', { name, metadata_only: true }], ['get_page', history], ['apply_bundle_changes', { ...patch, base_version: 2 }]]) {
    assert.equal((await call(tool, args)).isError, true, tool);
  }
});

test('a restricted stdio client discovers a private report, reads all its source and requests human review', async (t) => {
  const name = 'metrics/weekly.html', owner = store.userForToken(token).id;
  const source = '<!--'.padEnd(199999, ' ') + '📊--><p>Week one</p>';
  const spec = { purpose: 'Track visits', data_sources: ['Visits export'], instructions: 'Update totals',
    freshness_days: 7, validation_criteria: ['Totals match'] };
  store.putVersion(owner, name, Buffer.from(source), { visibility: 'private' });
  const plan = data(await call('set_maintenance', { name, spec }));
  assert.equal(plan.freshness.status, 'unverified');
  const client = launch(store.maintenanceToken(owner).token);
  t.after(async () => {
    client.stdin.end();
    await new Promise((resolve) => client.once('exit', resolve));
  });
  const agent = (method, params) => rpc(method, params, client);
  const tool = async (name, args = {}) => (await agent('tools/call', { name, arguments: args })).result;
  assert.match((await agent('initialize', {})).result.instructions, /Never publish or approve/);
  const discovery = (await agent('server/discover', {})).result;
  assert.match(discovery.instructions, /Never publish or approve/);
  assert.deepEqual(discovery.capabilities, { tools: {} });
  for (const method of ['skills/list', 'skills/get', 'resources/read']) {
    assert.equal((await agent(method, {})).error.code, -32601);
  }
  assert.deepEqual((await agent('tools/list')).result.tools.map((v) => v.name), ['list_stale_pages', 'get_maintenance', 'propose_update']);
  for (const forbidden of ['publish_page', 'set_maintenance', 'approve_update', 'list_bundle_files', 'read_bundle_file', 'apply_bundle_changes', 'get_open_feedback']) {
    assert.equal((await agent('tools/call', { name: forbidden })).error.code, -32602);
  }
  assert.equal(data(await tool('list_stale_pages')).pages[0].name, name);
  const first = data(await tool('get_maintenance', { name }));
  assert.equal(first.spec_revision, plan.spec_revision);
  assert.deepEqual(first.spec, spec);
  assert.equal(first.format, 'html');
  assert.equal(first.next_source_offset, 199999);
  assert.equal(first.source.isWellFormed(), true);
  const requests = transfers(t);
  const last = data(await tool('get_maintenance', { name, source_offset: first.next_source_offset }));
  assert.equal(last.next_source_offset, null);
  assert.equal(first.source + last.source, source);
  assert.ok(requests.length === 1 && requests[0].received < 8192, 'the final chunk should not download the earlier source');
  assert.equal((await tool('get_maintenance', { name, source_offset: first.next_source_offset + 1 })).isError, true);
  assert.equal((await tool('get_maintenance', { name, source_offset: -1 })).isError, true);
  const proposal = { name, base_version: first.base_version, spec_revision: first.spec_revision,
    source: '<p>Week two</p>', checks: [{ passed: true, evidence: '235 match' }], summary: 'Week two totals' };
  const stale = await tool('propose_update', { ...proposal, base_version: 2 });
  assert.equal(stale.isError, true);
  assert.equal(stale.structuredContent.status, 409);
  assert.match(stale.structuredContent.recovery, /get_maintenance/);
  const pending = data(await tool('propose_update', proposal));
  assert.equal(pending.status, 'pending');
  assert.match((await tool('propose_update', proposal)).structuredContent.recovery, /pending review/);
  assert.equal(pending.review_url, url + '/review/' + name + '?proposal=' + pending.proposal_id);
  assert.equal(data(await tool('list_stale_pages')).pages[0].review_url, pending.review_url);
  assert.equal(data(await call('page_history', { name })).versions.length, 1);
  const { submitted_at } = data(await tool('get_maintenance', { name })).pending;
  store.maintenance.decide(owner, name, { decision: 'approve', proposal_id: pending.proposal_id });
  assert.deepEqual(data(await tool('list_stale_pages')).pages, []);
  const current = data(await call('get_page', { name }));
  assert.equal(current.visibility, 'private');
  assert.equal(current.freshness.status, 'fresh');
  assert.equal(current.freshness.verified_at, submitted_at);
  assert.equal(current.verified_at, submitted_at);
  assert.equal(data(await call('get_page', { name, metadata_only: true })).freshness.status, 'fresh');
  assert.equal(data(await call('page_history', { name, limit: 1 })).versions[0].verified_at, submitted_at);
  assert.equal(data(await call('page_history', { name })).versions[1].verified_at, submitted_at);
  assert.equal(data(await call('get_page', { name, version: 1 })).freshness, undefined);
  await call('publish_page', { name, html: '<p>Week three</p>', base_version: 2 });
  const earlier = data(await call('get_page', { name, version: 2 }));
  assert.equal(earlier.verified_at, submitted_at);
  assert.equal(earlier.freshness, undefined);
  assert.equal(data(await call('get_page', { name })).verified_at, undefined);
});

test('get_page transfers only the requested text and keeps UTF-16 offsets on character boundaries', async (t) => {
  const name = 'ranges/unicode.html';
  const prefix = 'X💡a'.padEnd(199999, 'x');
  const source = (prefix + '💡find me💡').padEnd(1024 * 1024, 'y');
  store.putVersion(store.userForToken(token).id, name, Buffer.from(source), { visibility: 'private' });
  const requests = transfers(t);
  const get = args => call('get_page', { name, version: 1, ...args });
  const read = async args => data(await get(args));
  const first = await read({ limit: 2 });
  const next = await read({ offset: first.end, limit: 2 });
  const last = await read({ offset: next.end, limit: 1 });
  assert.deepEqual([first.end, next.end, last.end, last.total], [1, 3, 4, source.length]);
  const bytes = Buffer.concat([first, next, last].map(part => Buffer.from(part.html, 'utf8')));
  assert.equal(bytes.toString('utf8'), 'X💡a');

  // Both edges of the centered context would otherwise land inside an emoji.
  const hit = await read({ find: 'find me', limit: 9 });
  assert.equal(hit.match, prefix.length + 2);
  assert.equal(hit.html, source.slice(hit.offset, hit.end));
  assert.ok(hit.html.isWellFormed() && hit.html.includes('find me') && hit.html.length <= 9);
  assert.equal((await read({ find: '💡', offset: 3, limit: 2 })).match, prefix.length);
  const eof = await read({ offset: source.length, limit: 2 });
  assert.deepEqual([eof.offset, eof.end, eof.html], [source.length, source.length, '']);
  assert.ok(requests.length > 0 && requests.every(r => r.received < 8192), 'no small read or search should download a full version');
  for (const args of [{ offset: 2 }, { offset: 2, find: 'a' }, { offset: 1, limit: 1 },
    { offset: source.length + 1 }, { find: 'not here' }, { find: '💡', limit: 1 }]) {
    assert.equal((await get(args)).isError, true, JSON.stringify(args));
  }
  const full = await read({});
  assert.deepEqual([full.end, full.truncated, full.html.isWellFormed()], [prefix.length, true, true]);
  assert.equal((await read({ offset: full.end, limit: 2 })).html, '💡');
});

test('read ranges and patch past the MCP limit, atomically, with stale and exact-name guards', async () => {
  const name = 'long-review.html';
  const start = '<p>draft</p>' + 'x'.repeat(201000);
  const original = start + '<p>change me</p>💡';
  const first = data(await call('publish_page', { name, html: original }));
  assert.equal(first.visibility, 'private');
  const read = async extra => data(await call('get_page', { name, ...extra }));
  assert.equal((await read()).truncated, true);
  const hit = await read({ find: 'change me', limit: 40 });
  assert.equal(hit.match, start.length + 3);
  assert.equal(hit.html, original.slice(hit.offset, hit.end));
  assert.equal((await read({ offset: hit.match, limit: 9 })).html, 'change me');
  for (const extra of [{ markdown: true }, { metadata_only: true }]) {
    assert.equal((await call('get_page', { name, ...extra, find: 'draft' })).isError, true);
  }
  const edits = [{ old_str: 'change me', new_str: '$& replacement' }, { old_str: 'draft', new_str: 'ready' }];
  const patch = extra => call('patch_page', { name, base_version: 1, edits, ...extra });
  for (const bad of [{ name: 'long-review' }, { base_version: 0 }, { edits: [] }, { dryrun: true },
    { edits: [edits[0], { old_str: 'absent', new_str: '' }] },
    { edits: [{ old_str: 'xx', new_str: '' }] },
    { edits: [{ old_str: '', new_str: 'first' }] }]) {
    assert.equal((await patch(bad)).isError, true);
  }
  assert.equal(data(await patch({ dry_run: true })).preview[0].offset, hit.match);
  assert.equal((await read()).latest_version, 1);
  const saved = data(await patch({ note: 'small correction' }));
  assert.equal(saved.version, 2);
  assert.equal(saved.visibility, 'private');
  assert.match(saved.visual_url, /from=1&to=2/);
  assert.equal((await patch({})).isError, true);
  assert.equal((await read({ version: 1, offset: hit.match })).html, 'change me</p>💡');
  assert.equal((await read({ offset: hit.match })).html, '$& replacement</p>💡');
  assert.equal((await read({ limit: 12 })).html, '<p>ready</p>');
});

test('MCP patches the full bike report without changing any of its 1,284 rows', async t => {
  const { readFileSync } = await import('node:fs');
  const { sampleData } = await import('../public/analysis.js');
  const { readDataset } = await import('../public/dataset.js');
  const { createProfile } = await import('../public/profile.js');
  const { reportFile } = await import('../public/report-file.js');
  const engine = createProfile(await readDataset(sampleData()));
  assert.equal(engine.select().count, 1284);
  // The browser loads its template files over HTTP. Here use the same local files.
  const template = t.mock.method(globalThis, 'fetch', url => new Response(readFileSync(url), {
    headers: { 'Content-Type': url.pathname.endsWith('.css') ? 'text/css' : 'text/javascript' },
  }));
  const name = 'bike.html', snapshot = engine.snapshot({ includeRows: true });
  const html = await (await reportFile(name, snapshot)).text();
  template.mock.restore();
  await call('publish_page', { name, html });
  const partial = data(await call('get_page', { name }));
  assert.equal(partial.truncated, true);
  assert.equal(partial.total, html.length);
  const title = '<title>bike</title>';
  const read = data(await call('get_page', { name, find: title, limit: 100 }));
  assert.ok(read.html.includes(title));
  const args = { name, base_version: read.version, edits: [{ old_str: title, new_str: '<title>Bike trips</title>' }] };
  assert.equal(data(await call('patch_page', { ...args, dry_run: true })).dry_run, true);
  assert.equal(data(await call('patch_page', args)).version, 2);
  assert.ok(store.readVersion(store.find(name), 2).source.equals(Buffer.from(html.replace(title, args.edits[0].new_str))));
});

test('search_docs answers from the server\'s own docs, with addresses that open', async () => {
  const found = data(await call('search_docs', { query: 'webhook', limit: 1 }));
  assert.equal(found.count, 1);
  assert.match(found.results[0].url, /^http:\/\/[^/]+\/docs\/guide\/operations#webhooks$/);
  assert.match(found.results[0].markdown, /^## Webhooks\n/);
});

test('MCP can compare evidence in two versions of a report', async () => {
  const { example } = data(await call('get_evidence_guide', {}));
  const name = 'claim-compare.html';
  await call('publish_page', { ...example, name });
  example.evidence.claims.churn.value = '30%';
  await call('publish_page', { ...example, name, base_version: 1 });
  const diff = data(await call('diff_versions', { name, claims: true }));
  assert.deepEqual(diff.changes.map(c => c.status), ['changed', 'input changed']);
  assert.equal(diff.changes[0].fields[0].after, '30%');
  assert.deepEqual(diff.changes[1].inputs, ['churn']);
  assert.match(diff.review_url, /of=claims&from=1&to=2/);
});

test('MCP rejects malformed evidence, duplicate manifests and broken claim links before writing', async () => {
  const example = data(await call('get_evidence_guide', {})).example;
  const name = 'invalid-evidence.html';
  for (const [change, reason] of [
    [a => { a.html = '<p>One</p>'; }, /data-claim/],
    [a => { a.html = '<!-- <p data-claim="pilot"> --><script>let example = \'<b data-claim="churn">\'</script>'; }, /data-claim/],
    [a => { a.html += '<div data-claim="missing"></div>'; }, /no claim/],
    [a => { a.html += '<script type="application/json" id="show-work">{}</script>'; }, /already has/],
    [a => { a.evidence.root = 'absent'; }, /root/],
    [a => { a.evidence.claims.churn.dependsOn = ['pilot']; }, /cycle/],
    [a => { a.evidence.claims.churn.dependsOn = ['missing']; }, /unknown/],
    [a => { a.evidence.defaults.sampleSize = -1; }, /sampleSize/],
    [a => { a.evidence.defaults.computedAt = '2026-11-15T12:00:00'; }, /time zone/],
    [a => { a.evidence.claims.churn.code.language = 'unknown'; }, /language/],
    [a => { a.evidence.files = {}; }, /missing file/],
    [a => { a.markdown = 'Other'; }, /single HTML/],
  ]) {
    const args = { ...structuredClone(example), name };
    change(args);
    const error = await call('publish_page', args);
    assert.equal(error.isError, true, reason.source);
    assert.match(error.content[0].text, reason);
  }
  assert.equal((await call('get_page', { name })).isError, true);
});

test('MCP pins runs to the source it read and only fetches trace content on request', async () => {
  const name = 'runs/decision.md';
  const published = data(await call('publish_page', { name, kind: 'prompt', markdown: 'Evaluate the results', public: true }));
  assert.deepEqual([published.kind, published.version], ['prompt', 1]);
  const prompt = data(await call('get_page', { name }));
  assert.equal(prompt.kind, 'prompt');
  assert.match(prompt.sha256, /^[a-f0-9]{64}$/);
  assert.equal(prompt.sha256, published.sha256);
  await call('publish_page', { name, base_version: 1, markdown: 'Evaluate with guardrails' });
  assert.equal(data(await call('list_pages', { kind: 'prompt' }))[0].name, name);
  assert.equal(data(await call('search_pages', { kind: 'skill', query: 'Evaluate' })).count, 0);
  const run = { name, trace: { name: 'steps.jsonl', content: '{"action":"sensitive-step"}' },
    outputs: [{ name: 'summary.md', content: 'Ship' }], agent: 'Codex' };
  assert.equal((await call('add_run', run)).isError, true);
  assert.equal((await call('add_run', { ...run, version: 1, share_trace: 'true' })).isError, true);
  assert.equal((await call('add_run', { ...run, version: 1, trace: { path: '/tmp/file' } })).isError, true);
  const added = data(await call('add_run', { ...run, version: prompt.version, sha256: prompt.sha256 }));
  assert.deepEqual([added.visibility, added.prompt.version, added.trace.shared], ['private', 1, false]);
  assert.doesNotMatch(JSON.stringify(added), /sensitive-step/);
  assert.deepEqual(data(await call('list_runs', { name, version: 2 })), []);
  assert.equal(data(await call('list_runs', { name, version: 1 }))[0].id, added.id);
  assert.equal(data(await call('get_page', { name, version: 1, limit: 1 })).run_count, 1);
  assert.equal(data(await call('get_page', { name, metadata_only: true })).run_count, 0);
  const id = added.id;
  assert.doesNotMatch(JSON.stringify(data(await call('get_run', { id }))), /sensitive-step/);
  assert.equal(data(await call('get_run', { id, file: 'trace' })).file.content, run.trace.content);
  assert.equal(data(await call('get_run', { id, file: '1', encoding: 'base64' })).file.content, 'U2hpcA==');
  const shared = data(await call('set_run_visibility', { id, visibility: 'shared' }));
  assert.equal(shared.trace.shared, false);
  assert.equal((await fetch(url + '/api/runs/' + id + '/trace')).status, 404);
  assert.equal(data(await call('delete_run', { id })).deleted, id);
  assert.equal((await call('get_run', { id })).isError, true);
});

test('bounded source, conditional check, preview, patch and pinned publish each make one request', async t => {
  const name = 'bounded-edit.html', old_str = '🌱 First', new_str = 'Second';
  const html = '<title>Progress</title>' + 'π'.repeat(220000) + old_str;
  data(await call('publish_page', { name, html }));
  const requests = transfers(t);
  const read = data(await call('get_page', { name, find: old_str, limit: 40 }));
  assert.equal(read.match, html.indexOf(old_str));
  assert.equal(read.sha256, createHash('sha256').update(html).digest('hex'));
  assert.equal(read.base_check, undefined);
  const same = data(await call('get_page', { name, if_sha256: read.sha256 }));
  assert.equal(same.unchanged, true);
  assert.equal(same.html, undefined);
  const patch = { name, edits: [{ old_str, new_str }], base_version: read.version };
  assert.equal(data(await call('patch_page', { ...patch, dry_run: true })).preview[0].offset, read.match);
  assert.equal(data(await call('patch_page', patch)).version, 2);
  const updated = data(await call('get_page', { name, if_sha256: read.sha256, offset: read.match }));
  assert.equal(updated.unchanged, false);
  assert.equal(updated.html, new_str);
  assert.equal(data(await call('publish_page', { name, html: '<p>Third</p>', base_version: updated.version })).version, 3);
  assert.deepEqual(requests.map(r => r.method), ['POST', 'POST', 'PATCH', 'PATCH', 'POST', 'PUT']);
  assert.ok(requests.every(r => r.sent + r.received < 4096));
  assert.ok(requests.at(-1).query.has('base_check'));
});

test('an invitation replaced since get_page cannot be reused to publish or patch', async () => {
  const name = 'changed-audience.html';
  const owner = store.userForToken(store.createUser('other-owner')).id;
  store.putVersion(owner, name, Buffer.from('First'), { visibility: 'private' });
  store.setCollaborator(owner, name, 'agent', 'editor');
  const page = data(await call('get_page', { name, metadata_only: true }));
  store.revokeCollaborator(owner, name, 'agent');
  store.setCollaborator(owner, name, 'agent', 'editor');
  const base = { name, base_version: page.version };
  for (const [tool, args] of [['patch_page', { edits: [{ old_str: 'First', new_str: 'Second' }] }], ['publish_page', { html: 'Second' }]]) {
    const result = await call(tool, { ...base, ...args });
    assert.equal(result.structuredContent.code, 'snapshot_conflict');
  }
  assert.equal(store.find(name).latest_version, 1);
});

test('compact discovery, targeted feedback and comment receipts keep other threads off the wire', async t => {
  const name = 'thread-triage.html';
  data(await call('publish_page', { name, html: '<title>Threadtriage</title>' }));
  const root = data(await call('add_comment', { name, body: 'Fix heading' }));
  data(await call('add_comment', { name, body: 'x'.repeat(9000) }));
  const requests = transfers(t);
  const pages = data(await call('list_pages', { compact: true, limit: 1 }));
  assert.equal(pages[0].url, undefined);
  const search = data(await call('search_pages', { compact: true, query: 'Threadtriage' }));
  assert.equal(search.results[0].name, name);
  assert.equal(search.results[0].snippet, undefined);
  const scope = { name, thread_id: root.id };
  const feedback = data(await call('get_open_feedback', { ...scope, limit: 1, compact: true }));
  assert.equal(feedback.threads[0].body, 'Fix heading');
  assert.equal(feedback.threads[0].review_url, undefined);
  assert.equal(feedback.next_cursor, null);
  const reply = data(await call('add_comment', { name, reply_to: root.id, body: 'Changed' }));
  const comments = data(await call('list_comments', scope));
  assert.deepEqual(comments.map(c => c.id), [root.id, reply.id]);
  assert.equal(requests[3].query.get('projection'), 'receipt');
  assert.ok(requests.every(r => r.received < 4096));
});

test('legacy source and guarded upload fallback requires an explicit missing route', async t => {
  const old = process.env.HTML_SERVER_TOKEN;
  process.env.HTML_SERVER_TOKEN = token;
  t.after(() => { if (old === undefined) delete process.env.HTML_SERVER_TOKEN; else process.env.HTML_SERVER_TOKEN = old; });
  const name = 'legacy-patch.html', edits = [{ old_str: '東京', new_str: '$&' }];
  const args = { name, base_version: 1, edits };
  const run = (name, args) => TOOLS.find(t => t.name === name).run(args);
  const mock = t.mock.method(globalThis, 'fetch', async (path, init) => {
    const { pathname } = new URL(path);
    if (init.method === 'PATCH' || pathname.startsWith('/api/source/')) return Response.json({ error: 'no route' }, { status: 404 });
    if (pathname === '/api/upload-plan') return Response.json({ results: [{ check: 'guard', path: name, base: 1 }] });
    if (pathname.endsWith('/versions/1')) return new Response('Hello 東京!');
    if (init.method === 'PUT') {
      assert.equal(init.headers['X-Upload-Plan'], 'guard');
      assert.equal(init.body, 'Hello $&!');
      return Response.json({ latest_version: 2, visibility: 'private' });
    }
    return Response.json({ slug: name, latest_version: 1, can_edit: true, updated_at: 1 });
  });
  assert.equal((await run('get_page', { name, find: '東京', limit: 2 })).html, '東京');
  assert.equal((await run('patch_page', args)).version, 2);
  for (const status of [403, 404, 409, 500]) {
    mock.mock.mockImplementation(async () => Response.json({ error: 'rejected' }, { status }));
    const count = mock.mock.callCount();
    await assert.rejects(run('patch_page', args), /rejected/);
    await assert.rejects(run('get_page', { name }), /rejected/);
    assert.equal(mock.mock.callCount(), count + 2);
  }
});

test('skill discovery is read-only and publication records the exact pinned skill and output once', async () => {
  const name = 'launch/guardrails.skill.md';
  const markdown = '---\r\nname: launch-check\r\ndescription: Check a launch decision.\r\n---\r\nCheck activation.\r\n';
  const first = data(await call('publish_page', { name, markdown }));
  const change = (method, suffix, payload) => fetch(url + '/api/artifacts/' + name + suffix, {
    method, headers: { Authorization: 'Bearer ' + token }, body: payload && JSON.stringify(payload),
  });
  const list = async () => (await modern('skills/list')).result.skills;
  assert.equal((await list()).length, 2);
  assert.ok((await change('PUT', '/claude', { version: 1, sha256: first.sha256, base_version: 0 })).ok);
  await call('publish_page', { name, markdown: markdown + 'Draft only.', base_version: 1 });
  const entry = (await list()).find(e => e.frontmatter.name === 'launch-check');
  const { uri } = entry;
  assert.equal((await modern('resources/read', { uri })).result.contents[0].text, markdown);
  assert.deepEqual((await modern('skills/get', { uri })).result.skill, entry);
  assert.equal((await modern('resources/read', { uri: uri.replace('/v1/', '/v2/') })).error.code, -32602);
  assert.deepEqual(data(await call('list_runs', { name })), []);
  const output = 'launch/outcome.html';
  const published = data(await call('publish_page', { name: output, html: '<p>Hold</p>', skill_uri: uri.replace(/\/SKILL\.md$/, '') })); // as Claude Code names it
  assert.ok(published.run?.id);
  const output_page = { name: output, version: 1, sha256: published.sha256 };
  const run = data(await call('get_run', { id: published.run.id }));
  assert.deepEqual([run.skill.slug, run.skill.version, run.output_page.slug, run.output_page.version], [name, 1, output, 1]);
  assert.equal(run.visibility, 'private');
  assert.equal(run.trace, undefined);
  assert.deepEqual(run.outputs, []);
  assert.equal(data(await call('add_run', { skill_uri: uri, output_page })).id, run.id);
  const edit = { name: output, base_version: 1, edits: [{ old_str: 'Hold', new_str: 'Ship' }], skill_uri: uri };
  assert.equal(data(await call('patch_page', { ...edit, dry_run: true })).run, undefined);
  assert.equal(data(await call('list_runs', { name })).length, 1);
  const patched = data(await call('patch_page', edit));
  assert.equal(patched.run.output_page.version, 2);
  assert.equal(data(await call('list_runs', { name: output, version: 2 }))[0].id, patched.run.id);
  assert.deepEqual(data(await call('list_runs', { name, version: 2 })), []);
  assert.ok((await change('DELETE', '/claude?base=1')).ok);
  for (const method of ['skills/get', 'resources/read']) assert.equal((await modern(method, { uri })).error.code, -32602);
  assert.equal((await list()).length, 2);
  assert.ok((await call('add_run', { skill_uri: uri, output_page })).isError);
  assert.equal(data(await call('list_runs', { name })).length, 2);
});

test('built-in workflows record private snapshots on success, reuse the source, and preserve a successful publish on recording failure', async () => {
  const { skills } = (await modern('skills/list')).result;
  const analysis = skills.find(s => s.frontmatter.name === 'publish-analysis');
  const feedback = skills.find(s => s.frontmatter.name === 'address-feedback');
  const { example } = data(await call('get_evidence_guide', {}));
  const bad = data(await call('publish_page', { name: 'skill-no-match.html', html: '<p>Saved</p>', skill_uri: 'skill://bogus/wrong/SKILL.md' }));
  assert.equal(bad.version, 1);
  assert.match(bad.run_error, /Do not republish/);
  assert.equal(data(await call('get_page', { name: 'skill-no-match.html' })).html, '<p>Saved</p>');
  const name = 'skill-analysis.html';
  const output = data(await call('publish_page', { ...example, name, base_version: 0, public: false, skill_uri: analysis.uri }));
  assert.equal(output.visibility, 'private');
  assert.equal(output.run?.visibility, 'private', output.run_error);
  const snapshot = data(await call('get_page', { name: output.run.skill.slug, version: output.run.skill.version }));
  assert.equal(snapshot.visibility, 'private');
  assert.equal(snapshot.html, (await modern('resources/read', { uri: analysis.uri })).result.contents[0].text);
  assert.equal(snapshot.sha256, analysis.resources[0].digest.slice(7));
  assert.equal((await fetch(url + '/api/artifacts/' + snapshot.name)).status, 404);
  const details = await fetch(url + '/api/artifacts/' + snapshot.name, { headers: { Authorization: 'Bearer ' + token } });
  assert.equal((await details.json()).versions[0].builtin, 'publish-analysis');
  const next = data(await call('publish_page', { ...example, name, skill_uri: analysis.uri.replace(/\/SKILL\.md$/, ''), base_version: 1 }));
  assert.deepEqual(next.run.skill, output.run.skill);
  assert.equal(next.run.output_page.version, 2);
  const root = data(await call('add_comment', { name, version: 2, body: 'Use sentence case in the title.' }));
  const fix = data(await call('patch_page', {
    name, base_version: 2, skill_uri: feedback.uri,
    edits: [{ old_str: '<title>Retention pilot</title>', new_str: '<title>Retention experiment</title>' }],
  }));
  assert.equal(fix.run?.output_page.version, 3, fix.run_error);
  assert.notEqual(fix.run.skill.slug, output.run.skill.slug);
  assert.equal(data(await call('get_page', { name: fix.run.skill.slug })).sha256, feedback.resources[0].digest.slice(7));
  const unresolved = data(await call('get_open_feedback', { name, thread_id: root.id }));
  assert.equal(unresolved.threads[0].id, root.id);
  const reply = data(await call('add_comment', { name, reply_to: root.id, body: 'Updated the title in v3.' }));
  assert.equal(reply.version, 2);
  const discussion = data(await call('list_comments', { name, version: 2, thread_id: root.id }));
  assert.deepEqual(discussion.map(c => c.id), [root.id, reply.id]);
  assert.equal(discussion[0].resolved, false);
  assert.equal((await modern('skills/list')).result.skills.length, 2);
});

test('an agent makes a sheet, reads its cells and changes them', async () => {
  const made = data(await call('create_from_type', { type: 'sheet', name: 'mcp-costs.html', content: { title: 'Costs', sheets: [{ name: 'Items', rows: [['Pens', 2, 10], ['Total', null, '=B1*C1']] }] } }));
  assert.equal(made.type, 'sheet');
  const changed = data(await call('edit_sheet', { name: 'mcp-costs.html', cells: { B1: 3, D2: '=1/0' }, formats: { C2: { number: 'currency', decimals: 0 } } }));
  assert.deepEqual([changed.results.D2, changed.errors[0].cell, new URL(changed.url).pathname], ['#DIV/0!', 'D2', '/review/mcp-costs.html']);
  const read = data(await call('read_sheet', { name: 'mcp-costs.html', range: 'A2:C2' }));
  assert.deepEqual([read.cells, read.formulas, read.shown], [{ A2: 'Total', C2: 30 }, { C2: '=B1*C1' }, { C2: '$30' }]);
  assert.match((await call('edit_sheet', { name: 'mcp-costs.html', sheet: 'Nope', cells: { A1: 1 } })).content[0].text, /no tab named/);
});
