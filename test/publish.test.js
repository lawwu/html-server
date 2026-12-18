import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ClientError } from '../src/client.js';
import { publisher } from '../src/publish.js';

// A server before team folders ignores new_visibility. Model only what it
// understands, including the fact that visibility can change an existing page.
test('older servers keep existing pages public and create new pages privately for MCP', async () => {
  const pages = new Map([['report.html', 'public']]);
  const publish = publisher('mcp', async (method, path) => {
    const url = new URL(path, 'http://localhost');
    const slug = decodeURIComponent(url.pathname.split('/').at(-1));
    if (method === 'GET') {
      if (!pages.has(slug)) throw new ClientError('no such artifact', 404);
      return { slug };
    }
    const visibility = url.searchParams.get('visibility') ?? pages.get(slug) ?? 'public';
    pages.set(slug, visibility);
    return { slug, visibility };
  });
  assert.equal((await publish.page('report.html', 'update')).visibility, 'public');
  assert.equal((await publish.page('docs/new.md', '# New')).visibility, 'private');
  const files = [{ path: 'index.html', base64: 'eA==' }];
  assert.equal((await publish.page('team.html', { files }, { team: 'design' })).visibility, 'team');
});

test('an inconclusive lookup stops an MCP upload before any write', async () => {
  for (const failure of [new ClientError('unavailable', 503), new ClientError('offline'), new ClientError('sign in', 401)]) {
    const requests = [];
    const publish = publisher('mcp', async (method) => { requests.push(method); throw failure; });
    await assert.rejects(publish.page('report.html', 'update'), (e) => e === failure);
    assert.deepEqual(requests, ['GET']);
  }
  const invalid = publisher('mcp', async () => '<html>Sign in</html>');
  await assert.rejects(invalid.page('report.html', 'update'), /could not check the page name/);
});

test('a refused metadata write never falls back to a plain upload', async () => {
  for (const client of ['cli', 'mcp']) {
    const requests = [];
    const publish = publisher(client, async (method, path) => {
      requests.push([method, path.split('?')[0]]);
      throw new ClientError('unknown route', 404);
    });
    await assert.rejects(publish.page('reports/q4.html', 'page', { category: '' }), /unknown route/);
    await assert.rejects(publish.fromType('session.html', 'trace', { events: [] }, { made: { model: 'demo' } }), /unknown route/);
    assert.deepEqual(requests, [['PUT', '/api/publish/reports%2Fq4.html'], ['POST', '/api/publish/session.html']]);
  }
});

test('a failed typed content check stops MCP before it sends an update', async () => {
  const seen = [];
  const publish = publisher('mcp', async (method, path) => {
    seen.push([method, path]);
    throw new ClientError('not a typed page', 404);
  });
  await assert.rejects(publish.updateContent('plain.html', { title: 'New' }), /not a typed page/);
  assert.deepEqual(seen, [['GET', '/api/artifacts/plain.html/content?summary=1']]);
});
