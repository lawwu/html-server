// node scripts/bench-mcp.js [trials]. Each trial uses fresh server and MCP
// processes, a copy of the same SQLite fixture, real HTTP and real JSON-RPC lines.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { constants, copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const name = 'reports/retention.html', version = 100;
const target = '<h2 id="cohort">Weekly retention</h2>';
const edits = [{ old_str: target, new_str: '<h2 id="cohort">Monthly retention</h2>' }];
const size = 5 * 1024 * 1024;

function report() {
  const head = '<!doctype html><meta charset="utf-8"><title>Retention dashboard</title>\n'
    + '<meta name="category" content="reports"><p>São Paulo 📊</p>\n<script type="application/json" id="observations">[\n';
  const foot = ']</script>\n' + target + '\n<p>Source: product analytics. Revision 100</p>\n';
  // Fixed-width pseudo-random measurements, with realistic gzip compression.
  const budget = size - Buffer.byteLength(head + foot);
  let x = 73;
  const measure = () => (x = (Math.imul(1664525, x) + 1013904223) >>> 0) % 900000 + 100000;
  const rows = Array.from({ length: Math.floor(budget / 24) }, () => '[' + [measure(), measure(), measure()] + ']');
  return head + rows.join(',\n').padEnd(budget) + foot;
}

async function seed(file, html) {
  const { Store } = await import('../src/store.js');
  const store = new Store(file);
  try {
    const owner = store.userForToken(store.createUser('owner')).id;
    const token = store.createUser('agent');
    for (let i = 1; i <= 24; i++) {
      store.putVersion(owner, 'archive/summary-' + i + '.html',
        Buffer.from('<title>Retention summary ' + i + '</title><p>Monthly retention for cohort ' + i + '</p>'));
    }
    assert.equal(Buffer.byteLength(html), size);
    for (let n = 1; n <= version; n++) {
      store.putVersion(owner, name, Buffer.from(html.replace('Revision 100', 'Revision ' + String(n).padStart(3, '0'))),
        { visibility: 'private', note: 'Refresh retention dataset ' + n });
    }
    store.setCollaborator(owner, name, 'agent', 'editor');
    const first = store.addComment(owner, name, 'Change the cohort heading from weekly to monthly.', version);
    for (let n = 2; n <= 40; n++) {
      const c = store.addComment(owner, name, 'Check the axis label and units for cohort ' + n + '.', version);
      if (n % 4 === 0) store.addComment(owner, name, 'Use the same units as the table.', version, c.id);
      if (n % 5 === 0) store.resolveComment(owner, c.id, true);
    }
    assert.equal(store.comments(name, owner, version).length, 50);
    const { versions } = store.describe(name, owner);
    assert.equal(versions.length, version);
    assert.ok(versions.every(v => v.size === size));
    return { token, thread: first.id, sha256: versions.at(-1).sha256 };
  } finally { store.close(); }
}

const read = { name, find: target, limit: 500 };
const patch = { name, base_version: version, edits };
async function defaultRead(call) {
  const page = await call('get_page', { name });
  assert.equal(page.end, 200000);
  assert.equal(page.version, version);
}
const workflows = {
  async 'Default list'(call) {
    const pages = await call('list_pages', {});
    assert.equal(pages.length, 25);
    assert.ok(pages.some(p => p.name === name && p.title));
  },
  async 'List pages'(call) {
    const pages = await call('list_pages', { compact: true });
    assert.equal(pages.length, 25);
    assert.ok(pages.some(p => p.name === name));
  },
  async 'Default search'(call) {
    const { results } = await call('search_pages', { query: 'retention' });
    assert.equal(results.length, 10);
    assert.ok(results.some(p => p.name === name && p.snippet));
  },
  async 'Search pages'(call) {
    const { results } = await call('search_pages', { query: 'retention', compact: true });
    assert.equal(results.length, 10);
    assert.ok(results.some(p => p.name === name));
  },
  async 'Recent history'(call) {
    const { versions } = await call('page_history', { name, limit: 5 });
    assert.deepEqual(versions.slice(-5).map(v => v.version), [96, 97, 98, 99, 100]);
  },
  'Default read': defaultRead,
  'Text only read': defaultRead,
  async 'Find and read range'(call) {
    const page = await call('get_page', read);
    const next = await call('get_page', { name, version: page.version, offset: page.match, limit: target.length });
    assert.equal(next.html, target);
  },
  async 'Check unchanged source'(call, { sha256 }) {
    const page = await call('get_page', { name, if_sha256: sha256 });
    if (page.sha256) assert.equal(page.sha256, sha256);
    else assert.ok(page.html);
    assert.equal(page.version, version);
  },
  async 'Find, preview, patch'(call) {
    const { match } = await call('get_page', read);
    const { preview } = await call('patch_page', { ...patch, dry_run: true });
    assert.equal(preview[0].offset, match);
    assert.equal((await call('patch_page', patch)).version, version + 1);
  },
  async 'Read base and publish'(call, { replacement }) {
    const base = await call('get_page', { name, metadata_only: true });
    const saved = await call('publish_page', { name, html: replacement, base_version: base.version });
    assert.equal(saved.version, version + 1);
    assert.equal(saved.visibility, 'private');
  },
  async 'Review and mark read'(call) {
    const [pending] = await call('list_pages', { scope: 'review', compact: true });
    assert.equal(pending.name, name);
    const page = await call('get_page', { ...read, version: pending.version });
    assert.ok(page.html.includes(target));
    const marked = await call('mark_reviewed', { name, version: page.version });
    assert.equal(marked.reviewed_version, version);
  },
  async 'Triage feedback'(call) {
    const feedback = JSON.stringify(await call('get_open_feedback', { name, version, limit: 50, compact: true }));
    assert.match(feedback, /weekly to monthly/);
    assert.match(feedback, /cohort 39/);
  },
  async 'Fix thread and verify'(call, { thread }) {
    const args = { name, version, thread_id: thread };
    const feedback = JSON.stringify(await call('get_open_feedback', { ...args, limit: 50, compact: true }));
    assert.match(feedback, /weekly to monthly/);
    const page = await call('get_page', read);
    const fix = { ...patch, base_version: page.version };
    await call('patch_page', { ...fix, dry_run: true });
    const saved = await call('patch_page', fix);
    assert.equal(saved.version, version + 1);
    const reply = await call('add_comment', { name, body: 'Corrected the heading in v101.',
      reply_to: thread });
    const comments = await call('list_comments', args);
    assert.ok(comments.some(c => c.reply_to === thread && c.id === reply.id));
  },
};

// Sample each process's OS high water mark. Count HTTP bytes including request
// lines, headers, and compressed bodies on the server's loopback sockets.
const peak = () => +(process.resourceUsage().maxRSS / 1024).toFixed(1);
async function serve(file) {
  const { Store } = await import('../src/store.js');
  const { makeServer } = await import('../src/server.js');
  const store = new Store(file), server = makeServer(store);
  const sockets = [];
  let requests = 0;
  server.on('connection', socket => sockets.push(socket));
  server.on('request', () => requests++);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  process.on('message', () => process.send({
    requests, up: sockets.reduce((n, s) => n + s.bytesRead, 0),
    down: sockets.reduce((n, s) => n + s.bytesWritten, 0), serverMiB: peak(),
  }));
  process.send('http://127.0.0.1:' + server.address().port);
}

async function trial(dir, label, fixture) {
  const file = join(dir, 'trial.db');
  copyFileSync(join(dir, 'seed.db'), file, constants.COPYFILE_FICLONE);
  const start = (args, env = {}) => fork(import.meta.filename, args, {
    env: { ...process.env, HTML_SERVER_HOME: dir, ...env }, stdio: ['pipe', 'pipe', 'inherit', 'ipc'],
  });
  const stats = async child => {
    const response = once(child, 'message');
    child.send('stats');
    return (await response)[0];
  };
  const server = start(['server', file]);
  let client;
  try {
    const [url] = await once(server, 'message');
    client = start(['mcp'], { HTML_SERVER_URL: url, HTML_SERVER_TOKEN: fixture.token,
      HTML_SERVER_MCP_TEXT_ONLY: label === 'Text only read' ? '1' : '0' });
    const lines = createInterface({ input: client.stdout })[Symbol.asyncIterator]();
    // The same script runs on earlier revisions. Only use options advertised
    // by the implementation being measured.
    client.stdin.write('{"jsonrpc":"2.0","id":0,"method":"tools/list"}\n');
    const catalog = (await lines.next()).value;
    const schemas = new Map(JSON.parse(catalog).result.tools.map(t => [t.name, t.inputSchema.properties]));
    let id = 0, output = 0, input = 0, rpcBytes = 0;
    const call = async (tool, args) => {
      args = Object.fromEntries(Object.entries(args).filter(([key]) => Object.hasOwn(schemas.get(tool), key)));
      const msg = JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name: tool, arguments: args } });
      client.stdin.write(msg + '\n');
      const { value } = await lines.next();
      const { result } = JSON.parse(value);
      const text = result.content[0].text;
      if (result.isError) throw new Error(text);
      input += msg.length;
      output += text.length;
      rpcBytes += Buffer.byteLength(value) + 1;
      return result.structuredContent ?? JSON.parse(text);
    };
    await call('server_info', {}); // initialize stdio, fetch and keep-alive outside the timed interval
    const before = await stats(server);
    input = output = rpcBytes = 0;
    const t = performance.now();
    await workflows[label](call, fixture);
    const ms = +(performance.now() - t).toFixed(2);
    const after = await stats(server);
    for (const key of ['requests', 'up', 'down']) after[key] -= before[key];
    return { ...after, bytes: after.up + after.down, rpcBytes, tokensIn: Math.ceil(input / 4),
      tokensOut: Math.ceil(output / 4), mcpMiB: await stats(client), ms };
  } finally {
    await Promise.all([client, server].filter(Boolean).map(async child => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }));
    rmSync(file, { force: true });
  }
}

async function benchmark(trials) {
  assert.ok(Number.isSafeInteger(trials) && trials > 0 && trials % 2, 'give an odd number of trials');
  const dir = mkdtempSync(join(tmpdir(), 'html-server-bench-'));
  try {
    const html = report();
    const fixture = await seed(join(dir, 'seed.db'), html);
    fixture.replacement = html.replace(target, edits[0].new_str);
    const results = {};
    for (const label of Object.keys(workflows)) {
      const rows = [];
      for (let i = 0; i < trials; i++) rows.push(await trial(dir, label, fixture));
      results[label] = Object.fromEntries(Object.keys(rows[0]).map(key =>
        [key, rows.map(row => row[key]).sort((a, b) => a - b)[Math.floor(trials / 2)]]));
    }
    console.log(JSON.stringify({ node: process.version, trials, results }, null, 2));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

if (process.argv[2] === 'server') await serve(process.argv[3]);
else if (process.argv[2] === 'mcp') {
  const { serveStdio } = await import('../src/mcp.js');
  process.on('message', () => process.send(peak()));
  serveStdio();
} else await benchmark(Number(process.argv[2] ?? 3));
