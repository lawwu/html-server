// Single sign-on through an OIDC provider, against a fake one that does what Entra, Okta or
// Keycloak do: discovery, the authorize redirect, the code exchange with PKCE, an RS256 ID
// token, its keys, and RP-initiated sign-out. Nothing leaves this machine.
//   node --test test/sso.test.js
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { format } from 'node:util';
import { setPublicUrl, setSso, sso } from '../src/config.js';
import { makeServer } from '../src/server.js';
import { forgetProvider } from '../src/sso.js';
import { fakeProvider } from './fake-oidc.js';
import { testDatabase } from './fixture.js';

let dir, db, store, server, base, admin, idp, issuer;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'artifacts-'));
  db = await testDatabase(dir);
  store = db.open();
  admin = store.createUser('admin', true);
  idp = await fakeProvider();
  issuer = idp.issuer;
  forgetProvider();
  setSso({ OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'html-server', OIDC_CLIENT_SECRET: 'shh', OIDC_ALLOW_INSECURE_HTTP: 'true',
    OIDC_ADMIN_EMAILS: 'boss@example.com', OIDC_ADMIN_CLAIM: 'roles', OIDC_ADMIN_CLAIM_VALUES: 'HtmlServer.Admin' });
  server = makeServer(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterEach(async () => {
  setSso({});
  forgetProvider();
  await new Promise((r) => server.close(r));
  await idp.close();
  await store.close();
  await db.drop();
  rmSync(dir, { recursive: true, force: true });
});

const PAGE = { Accept: 'text/html', 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Site': 'none' }; // a browser opening an address
const OWN = { 'Sec-Fetch-Site': 'same-origin', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' }; // this site's own scripts
const cookieOf = (r, name) => r.headers.getSetCookie().find((c) => c.startsWith(`${name}=`))?.split(';')[0];

/**
 * A request to the server with exactly these headers, as a browser sends them. Not fetch:
 * Node's fetch sets Sec-Fetch-Mode itself, so it can't play a browser opening a page.
 * Answers like fetch's Response (status, headers.get, headers.getSetCookie, text, json).
 */
function send(method, url, headers = {}, body = '') {
  return new Promise((resolve, reject) => {
    const req = request(url, { method, headers: { ...headers, ...(body ? { 'Content-Length': Buffer.byteLength(body) } : {}) } }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: { get: (n) => res.headers[n.toLowerCase()] ?? null, getSetCookie: () => res.headers['set-cookie'] || [] },
        text: async () => data, json: async () => JSON.parse(data), clone() { return this; },
      }));
    });
    req.on('error', reject);
    req.end(body || undefined);
  });
}
const get = (path, headers = {}) => send('GET', path.startsWith('http') ? path : base + path, headers);
const post = (path, headers = {}) => send('POST', base + path, headers);

function captureLog(t) {
  const lines = [];
  for (const method of ['error', 'warn', 'log']) t.mock.method(console, method, (...args) => lines.push(format(...args)));
  // Keep the access log's status and request ID, ignoring only the elapsed time.
  t.mock.method(console, 'info', (line) => lines.push(line.replace(/ \d+ms(?= |$)/, '')));
  return lines;
}

/** A failed request gets one JSON event and a query-free access line with the same ID. */
function checkFailure(lines, response, expected, route = 'callback') {
  const requestId = response.headers.get('x-request-id');
  assert.match(requestId, /^[0-9a-f-]{36}$/);
  assert.equal(lines.length, 2);
  const [json, access] = lines.splice(0);
  const event = JSON.parse(json);
  assert.equal(new Date(event.timestamp).toISOString(), event.timestamp);
  assert.deepEqual(event, {
    event: 'oidc_sign_in_failed', timestamp: event.timestamp, requestId, status: response.status, ...expected,
  });
  assert.equal(access, `GET /api/oidc/${route} ${response.status} requestId=${requestId}`);
  return requestId;
}

/** Follow the sign-in redirects up to the callback. */
async function startSignIn(who, path = '/') {
  const first = await get(path, PAGE);
  assert.equal(first.status, 302, `${path} sends you to sign in`);
  const login = await get(first.headers.get('location'), PAGE);
  assert.equal(login.status, 302);
  const started = cookieOf(login, 'html_server_oidc');
  idp.st.next = who;
  const back = await fetch(login.headers.get('location'), { redirect: 'manual' }); // the provider's sign-in, then back
  return { callback: back.headers.get('location'), cookie: started };
}

/** Sign in as `who` (OIDC claims) the way a browser does, starting from `path`. Returns { session, landed }. */
async function signIn(who, path = '/') {
  const { callback, cookie } = await startSignIn(who, path);
  const done = await get(callback, { ...PAGE, 'Sec-Fetch-Site': 'cross-site', cookie });
  assert.equal(done.status, 302, `the callback: ${await done.clone().text()}`);
  return { session: cookieOf(done, 'html_server_session'), landed: done.headers.get('location'), done };
}

test('SSO: nothing without signing in; a browser is sent to sign in, and an API token still works', async () => {
  const page = await get('/stats?weeks=4', PAGE);
  assert.equal(page.status, 302);
  assert.equal(page.headers.get('location'), '/api/oidc/login?next=%2Fstats%3Fweeks%3D4');
  for (const path of ['/', '/api/artifacts', '/api/search?q=x', '/docs', '/about', '/gallery', '/api/me']) {
    assert.equal((await get(path)).status, 401, path); // not a browser opening a page: a 401
  }
  store.putVersion(store.userForToken(admin).id, 'note.md', Buffer.from('# Note'));
  assert.equal((await get('/pages/note.md', PAGE)).status, 302);
  const share = store.exact('note.md', store.userForToken(admin).id).share_id;
  assert.equal((await get(`/v/${share}`, PAGE)).status, 302); // share links need a sign-in too
  for (const path of ['/healthz', '/_static/style.css', '/api/cli']) assert.equal((await get(path)).status, 200, path);
  assert.equal((await get('/api/cli/html-server.tgz')).status, 302); // the command line: npm can't sign in to fetch it
  assert.equal((await get('/api/artifacts', { Authorization: `Bearer ${admin}` })).status, 200); // the CLI, MCP and scripts
});

test('SSO: signing in, back where you started, as an account made the first time', async () => {
  const { session, landed, done } = await signIn({ sub: 'u-123', email: 'Ann.Lee@Example.com', email_verified: true, preferred_username: 'ann.lee@example.com' }, '/stats?weeks=4');
  assert.equal(landed, '/stats?weeks=4');
  assert.match(done.headers.getSetCookie().find((c) => c.startsWith('html_server_session=')), /^html_server_session=[\w-]{43}; Path=\/; Max-Age=43200; HttpOnly; SameSite=Lax$/);
  // What the provider was asked: the code flow, PKCE, this server's callback, a state and a nonce.
  const a = idp.st.authorize;
  assert.deepEqual([a.response_type, a.client_id, a.redirect_uri, a.scope, a.code_challenge_method], ['code', 'html-server', `${base}/api/oidc/callback`, 'openid profile email', 'S256']);
  assert.ok(a.state && a.nonce && a.code_challenge);
  const u = store.listUsers().find((x) => x.name === 'ann-lee');
  assert.deepEqual([u.sso, u.is_admin], [true, false]);
  // Signed in: pages, and the page tells its scripts as whom.
  const home = await get('/', { ...PAGE, cookie: session });
  assert.equal(home.status, 200);
  assert.match(await home.text(), /<body data-sso-user="ann-lee" /);
  assert.deepEqual(await (await get('/api/me', { ...OWN, cookie: session })).json(), { name: 'ann-lee', is_admin: false });
});

test('SSO: partial or blank configuration is refused without disabling an existing sign-in gate', async () => {
  const configured = sso();
  const required = ['OIDC_ISSUER', 'OIDC_CLIENT_ID', 'OIDC_CLIENT_SECRET'];
  const complete = { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'html-server', OIDC_CLIENT_SECRET: 'never-print-this-secret' };
  for (const key of required) {
    for (const value of [undefined, '', '   ']) {
      const env = { ...complete, [key]: value };
      if (value === undefined) delete env[key];
      assert.throws(() => setSso(env), (e) => e.message.includes(key) && !e.message.includes(complete.OIDC_CLIENT_SECRET));
      assert.equal(sso(), configured);
      assert.equal((await get('/api/artifacts')).status, 401);
    }
  }
  assert.throws(() => setSso({ OIDC_ISSUER: '' }), /OIDC_ISSUER/);
  setSso({}); // only an absent configuration disables SSO
  assert.equal(sso(), null);
});

test('SSO: custom scopes still request an ID token without adding optional scopes', async () => {
  setSso({ OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'html-server', OIDC_CLIENT_SECRET: 'shh', OIDC_ALLOW_INSECURE_HTTP: 'true',
    OIDC_SCOPES: 'email, groups' });
  const { session } = await signIn({ sub: 'custom-scopes' });
  assert.ok(session);
  assert.equal(idp.st.authorize.scope, 'openid email groups');
});

test('SSO: honor token endpoint authentication methods, including the discovery default', async () => {
  for (const [methods, expected] of [
    [['client_secret_basic'], 'client_secret_basic'],
    [undefined, 'client_secret_basic'],
    [['client_secret_post'], 'client_secret_post'],
    [['client_secret_basic', 'client_secret_post'], 'client_secret_post'],
  ]) {
    idp.st.authMethods = methods;
    forgetProvider();
    assert.ok((await signIn({ sub: 'client-auth' })).session);
    assert.equal(idp.st.authMethod, expected);
  }
});

test('SSO: replacing a client secret takes effect without changing the issuer or client ID', async (t) => {
  const settings = { OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'html-server', OIDC_ALLOW_INSECURE_HTTP: 'true' };
  setSso({ ...settings, OIDC_CLIENT_SECRET: 'expired-client-secret' });
  const { callback, cookie } = await startSignIn({ sub: 'client-rotation' });
  const lines = captureLog(t);
  const failed = await get(callback, { ...PAGE, cookie });
  assert.equal(failed.status, 502);
  checkFailure(lines, failed, {
    stage: 'token_exchange', category: 'provider_error', providerError: 'invalid_client', providerStatus: 401,
    oidcError: 'ResponseBodyError', oidcCode: 'OAUTH_RESPONSE_BODY_ERROR',
  });
  setSso({ ...settings, OIDC_CLIENT_SECRET: 'shh' });
  assert.ok((await signIn({ sub: 'client-rotation' })).session);
  assert.deepEqual(lines, ['GET / 302', 'GET /api/oidc/login 302', 'GET /api/oidc/callback 302']);
});

test('SSO: usage attributes session requests and token rotation, but never rejected credentials', async () => {
  const { session } = await signIn({ sub: 'usage-person', email: 'usage-person@example.com' });
  const user = store.one("SELECT id FROM users WHERE name = 'usage-person'");
  store.run('DELETE FROM api_calls');
  const last = () => ({ ...store.one('SELECT user_id, status, client FROM api_calls ORDER BY id DESC LIMIT 1') });
  assert.equal((await get('/api/me', { ...OWN, cookie: session })).status, 200);
  assert.deepEqual(last(), { user_id: user.id, status: 200, client: 'browser' });
  // A valid identity denied admin access still owns that error in the People stats.
  assert.equal((await get('/api/users', { ...OWN, cookie: session })).status, 403);
  assert.equal(last().user_id, user.id);
  const token = store.resetToken('usage-person');
  assert.equal((await post('/api/me/token', { Authorization: `Bearer ${token}` })).status, 200);
  assert.equal(last().user_id, user.id); // authentication happened before the token was replaced
  for (const headers of [
    { ...OWN, cookie: session, Authorization: `Bearer ${token}` }, // invalid token takes precedence
    { ...OWN, cookie: session, Origin: 'null' }, // a sandboxed page
    { ...OWN, cookie: session, 'Sec-Fetch-Site': 'cross-site' },
  ]) {
    assert.equal((await get('/api/me', headers)).status, 401);
    assert.equal(last().user_id, null);
  }
  const stale = store.resetToken('usage-person');
  store.run('UPDATE users SET last_sso_at = ? WHERE id = ?', Date.now() / 1000 - 31 * 86400, user.id);
  assert.equal((await get('/api/me', { Authorization: `Bearer ${stale}` })).status, 401);
  assert.equal(last().user_id, null);
  const person = store.personActivity('usage-person');
  assert.equal(person.totals.calls, 3);
  assert.equal(person.totals.browser, 2);
  assert.equal(person.totals.errors, 1);
});

test('SSO: the account page makes your one API token; it works for the CLI, and stops after 30 idle days', async () => {
  const { session } = await signIn({ sub: 'u-1', email: 'ann@example.com', email_verified: true });
  const page = await (await get('/account', { ...PAGE, cookie: session })).text();
  assert.match(page, /<dt>Username<\/dt><dd>ann<\/dd>[^]*stops working if you don't sign in here for 30 days[^]*Make a new token/);
  assert.doesNotMatch(page, /<h2>Users<\/h2>/); // not an admin
  assert.match(page, /You can create a team and become its first maintainer/);
  store.setTeamCreation('admin');
  const restricted = await (await get('/account', { ...PAGE, cookie: session })).text();
  assert.match(restricted, /Ask an admin to create a team/);
  assert.doesNotMatch(restricted, /become its first maintainer/);
  assert.ok(page.includes(`value="npm install -g ${base}/api/cli/html-server.tgz"`)); // the command line, from this server
  const made = await post('/api/me/token', { ...OWN, Origin: base, cookie: session });
  assert.equal(made.status, 200);
  const { token } = await made.json();
  assert.equal((await get('/api/me', { Authorization: `Bearer ${token}` })).status, 200);
  const again = (await (await post('/api/me/token', { ...OWN, Origin: base, cookie: session })).json()).token;
  assert.equal((await get('/api/me', { Authorization: `Bearer ${token}` })).status, 401); // one at a time: replaced
  // Thirty days without signing in: the token stops, and says how to fix it; signing in brings it back.
  const id = store.userForToken(again).id;
  store.run('UPDATE users SET last_sso_at = ? WHERE id = ?', Date.now() / 1000 - 31 * 86400, id);
  const stale = await get('/api/me', { Authorization: `Bearer ${again}` });
  assert.equal(stale.status, 401);
  assert.match((await stale.json()).error, /hasn't signed in for 30 days\. Sign in at http:\/\/127\.0\.0\.1:\d+\/account and it works again/);
  await signIn({ sub: 'u-1', email: 'ann@example.com', email_verified: true });
  assert.equal((await get('/api/me', { Authorization: `Bearer ${again}` })).status, 200);
  // Accounts that don't sign in through SSO (the first admin, service accounts) keep their tokens.
  assert.equal((await get('/api/me', { Authorization: `Bearer ${admin}` })).status, 200);
});

test('SSO: the session counts for this site and for opening links, never for an uploaded page, nor a change from elsewhere', async () => {
  const { session } = await signIn({ sub: 'u-1', email: 'ann@example.com' });
  const me = (headers) => get('/api/me', { cookie: session, ...headers });
  assert.equal((await me(OWN)).status, 200); // this site's own scripts
  assert.equal((await me({ ...PAGE, 'Sec-Fetch-Site': 'cross-site' })).status, 200); // a link from another site, opened
  // An uploaded page is sandboxed: its requests are cross-site, or say Origin: null.
  assert.equal((await me({ 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'cors', 'Sec-Fetch-Dest': 'empty' })).status, 401);
  assert.equal((await me({ 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'no-cors', 'Sec-Fetch-Dest': 'image' })).status, 401);
  assert.equal((await me({ ...OWN, Origin: 'null' })).status, 401);
  assert.equal((await me({ 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' })).status, 401);
  // A change has to come from this site's pages.
  const change = (headers) => post('/api/me/token', { cookie: session, ...headers });
  assert.equal((await change({ ...OWN })).status, 401); // no Origin
  assert.equal((await change({ ...OWN, Origin: 'https://evil.example' })).status, 401);
  assert.equal((await change({ 'Sec-Fetch-Site': 'cross-site', 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document', Origin: 'https://evil.example' })).status, 401); // a form posted from elsewhere
  assert.equal((await change({ ...OWN, Origin: base })).status, 200);
});

test('SSO: admins from the provider, decided once; and accounts follow the provider, not names', async () => {
  await signIn({ sub: 'boss', email: 'boss@example.com', email_verified: true }); // OIDC_ADMIN_EMAILS
  await signIn({ sub: 'r1', email: 'rita@example.com', roles: ['HtmlServer.Admin'] }); // OIDC_ADMIN_CLAIM
  await signIn({ sub: 'u2', email: 'bob@example.com', roles: ['Reader'] });
  const role = (name) => store.listUsers().find((u) => u.name === name)?.is_admin;
  assert.deepEqual([role('boss'), role('rita'), role('bob')], [true, true, false]);
  // The provider's claims changing later neither promotes nor demotes anyone.
  await signIn({ sub: 'u2', email: 'bob@example.com', roles: ['HtmlServer.Admin'] });
  await signIn({ sub: 'r1', email: 'rita@example.com', roles: [] });
  assert.deepEqual([role('rita'), role('bob')], [true, false]);
  // An admin sees the users on the account page.
  const { session } = await signIn({ sub: 'boss', email: 'boss@example.com', email_verified: true });
  const page = await (await get('/account', { ...PAGE, cookie: session })).text();
  assert.match(page, /<h2>Users<\/h2>[^]*<td>bob<\/td><td>user<\/td>[^]*<td>boss<\/td><td>admin<\/td>/);
  assert.match(page, /Teams you create with the CLI start empty/);
  // Email usernames: the provider's verified email; an unverified one can't sign in.
  store.setUsernames('email');
  await signIn({ sub: 'e1', email: 'Eve@Example.com', email_verified: true });
  assert.ok(store.listUsers().some((u) => u.name === 'eve@example.com'));
  const first = await get('/', PAGE);
  const login = await get(first.headers.get('location'), PAGE);
  idp.st.next = { sub: 'e2', email: 'mallory@example.com', email_verified: false };
  const back = await fetch(login.headers.get('location'), { redirect: 'manual' });
  const refused = await get(back.headers.get('location'), { ...PAGE, cookie: cookieOf(login, 'html_server_oidc') });
  assert.equal(refused.status, 403);
  assert.match(await refused.text(), /didn&#39;t include a verified email address/);
});

test("SSO: a sign-in has to finish in the browser that started it, and comes back only to this site", async () => {
  const first = await get('/', PAGE);
  const login = await get('/api/oidc/login?next=//evil.example/x', PAGE); // an open redirect, tried
  idp.st.next = { sub: 'u-1', email: 'ann@example.com' };
  const back = await fetch(login.headers.get('location'), { redirect: 'manual' });
  const callback = back.headers.get('location');
  // Without the sign-in's cookie (someone else's browser, or a link sent to someone): refused.
  const stranger = await get(callback, PAGE);
  assert.equal(stranger.status, 400);
  assert.match(await stranger.text(), /This sign-in didn&#39;t start in this browser/);
  // With it: in, and sent to / rather than to the other site.
  const done = await get(callback, { ...PAGE, cookie: cookieOf(login, 'html_server_oidc') });
  assert.equal(done.status, 302);
  assert.equal(done.headers.get('location'), '/');
  assert.ok(first);
  // The provider said no (the person pressed Cancel): a page that says so.
  const cancelled = await get('/api/oidc/callback?error=access_denied&error_description=The+user+cancelled', PAGE);
  assert.equal(cancelled.status, 403);
  assert.match(await cancelled.text(), /The sign-in service said: The user cancelled/);
});

test('SSO: a state mismatch explains the first 502 without revealing either state or the code', async (t) => {
  const login = await get('/api/oidc/login?next=/private-page', PAGE);
  const cookie = cookieOf(login, 'html_server_oidc');
  const lines = captureLog(t);
  const failed = await get('/api/oidc/callback?code=private-code&state=wrong-state', {
    ...PAGE, cookie, 'X-Request-ID': 'untrusted-id', Authorization: 'Bearer private-token',
  });
  assert.equal(failed.status, 502);
  assert.match(await failed.text(), /Couldn&#39;t finish signing in/);
  assert.equal(cookieOf(failed, 'html_server_oidc'), 'html_server_oidc=');
  assert.equal(failed.headers.get('cache-control'), 'no-store');
  assert.equal(failed.headers.get('referrer-policy'), 'no-referrer');
  const started = JSON.parse(Buffer.from(cookie.split('=')[1], 'base64url'));
  for (const secret of [cookie, started.state, started.nonce, started.verifier, started.next, 'private-code', 'wrong-state', 'untrusted-id', 'private-token', base]) {
    assert.ok(!lines.join('\n').includes(secret));
  }
  const firstId = checkFailure(lines, failed, {
    stage: 'authorization_response', category: 'state_mismatch', oidcError: 'ClientError', oidcCode: 'OAUTH_INVALID_RESPONSE',
  });
  // A browser retry after the callback cleared its cookie is a different request.
  const retry = await get('/api/oidc/callback?code=private-code&state=wrong-state', { ...PAGE, cookie: 'theme=light' });
  assert.equal(retry.status, 400);
  assert.match(await retry.text(), /This sign-in didn&#39;t start in this browser/);
  assert.notEqual(checkFailure(lines, retry, { stage: 'cookie', category: 'cookie_missing' }), firstId);
});

test('SSO: malformed and expired sign-in cookies are distinguishable only in the log', async (t) => {
  const login = await get('/api/oidc/login', { ...PAGE, 'X-Forwarded-Proto': 'https' });
  const cookie = cookieOf(login, 'html_server_oidc');
  assert.match(login.headers.getSetCookie()[0], /Path=\/api\/oidc; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/);
  const lines = captureLog(t);
  const callback = (cookie) => get('/api/oidc/callback?code=private-code&state=private-state',
    { ...PAGE, 'X-Forwarded-Proto': 'https', cookie });
  const partial = Buffer.from(JSON.stringify({ state: 'private-state', nonce: 'private-nonce' })).toString('base64url');
  for (const value of ['', 'malformed!', partial, cookie.split('=')[1] + '!']) {
    const bad = await callback(`theme=dark; html_server_oidc=${value}`);
    assert.equal(bad.status, 400);
    assert.match(await bad.text(), /This sign-in didn&#39;t start in this browser/);
    checkFailure(lines, bad, { stage: 'cookie', category: 'cookie_invalid' });
  }
  const later = Date.now() + 601_000;
  t.mock.method(Date, 'now', () => later);
  const expired = await callback(cookie);
  assert.equal(expired.status, 400);
  assert.match(await expired.text(), /This sign-in didn&#39;t start in this browser/);
  assert.match(expired.headers.getSetCookie()[0], /^html_server_oidc=; Path=\/api\/oidc; Max-Age=0; HttpOnly; SameSite=Lax; Secure$/);
  checkFailure(lines, expired, { stage: 'cookie', category: 'cookie_expired' });
});

test('SSO: a pending sign-in from before the upgrade can finish, but its destination must be local', async () => {
  for (const [next, expected] of [['/stats', '/stats'], ['//other.example/', '/']]) {
    const { callback, cookie } = await startSignIn({ sub: 'pending' });
    const { state, verifier, nonce } = JSON.parse(Buffer.from(cookie.split('=')[1], 'base64url'));
    const old = Buffer.from(JSON.stringify({ state, verifier, nonce, next })).toString('base64url');
    const result = await get(callback, { ...PAGE, cookie: `html_server_oidc=${old}` });
    assert.equal(result.status, 302);
    assert.equal(result.headers.get('location'), expected);
  }
});

test('SSO: a rejected grant is a provider error even when its status is 400', async (t) => {
  const { callback, cookie } = await startSignIn({ sub: 'private-subject' });
  idp.st.codes.clear(); // as if the provider already redeemed this code
  const lines = captureLog(t);
  const rejected = await get(callback, { ...PAGE, cookie });
  assert.equal(rejected.status, 400);
  assert.equal(cookieOf(rejected, 'html_server_session'), undefined);
  checkFailure(lines, rejected, {
    stage: 'token_exchange', category: 'provider_error', providerError: 'invalid_grant', providerStatus: 400,
    oidcError: 'ResponseBodyError', oidcCode: 'OAUTH_RESPONSE_BODY_ERROR',
  });
});

test('SSO: provider refusals log only recognized error codes, never descriptions or arbitrary identifiers', async (t) => {
  const lines = captureLog(t);
  for (const error of ['access_denied', 'personal_identifier', 'invalid_grant\nforged-log']) {
    const params = new URLSearchParams({ error, error_description: 'Private details about person@example.com', code: 'private-code' });
    const refused = await get(`/api/oidc/callback?${params}`, PAGE);
    assert.equal(refused.status, 403);
    assert.match(await refused.text(), /The sign-in service said: Private details about person@example.com/);
    assert.equal(cookieOf(refused, 'html_server_oidc'), 'html_server_oidc=');
    checkFailure(lines, refused, {
      stage: 'authorization_response', category: 'provider_error', ...(error === 'access_denied' ? { providerError: error } : {}),
    });
  }
});

test('SSO: ID token failures name the failed check without logging claims or tokens', async (t) => {
  const lines = captureLog(t);
  for (const [claims, category, claim, oidcCode] of [
    [{ nonce: undefined }, 'claim_missing', 'nonce', 'OAUTH_INVALID_RESPONSE'],
    [{ exp: 'unexpected' }, 'claim_invalid', 'exp', 'OAUTH_INVALID_RESPONSE'],
    [{ nonce: 'secret-nonce' }, 'claim_mismatch', 'nonce', 'OAUTH_JWT_CLAIM_COMPARISON_FAILED'],
    [{ aud: 'private-client' }, 'claim_mismatch', 'aud', 'OAUTH_JWT_CLAIM_COMPARISON_FAILED'],
    [{ iss: 'https://private-issuer.example' }, 'claim_mismatch', 'iss', 'OAUTH_JWT_CLAIM_COMPARISON_FAILED'],
    [{ exp: 1 }, 'claim_time_invalid', 'exp', 'OAUTH_JWT_TIMESTAMP_CHECK_FAILED'],
  ]) {
    const { callback, cookie } = await startSignIn({ sub: 'private-subject', email: 'person@example.com', ...claims });
    assert.deepEqual(lines.splice(0), ['GET / 302', 'GET /api/oidc/login 302']);
    const failed = await get(callback, { ...PAGE, cookie });
    assert.equal(failed.status, 502);
    assert.equal(cookieOf(failed, 'html_server_session'), undefined);
    checkFailure(lines, failed, { stage: 'id_token', category, claim, oidcError: 'ClientError', oidcCode });
  }
  const { callback, cookie } = await startSignIn({ sub: '', email: 'person@example.com' });
  assert.deepEqual(lines.splice(0), ['GET / 302', 'GET /api/oidc/login 302']);
  const unidentified = await get(callback, { ...PAGE, cookie });
  assert.equal(unidentified.status, 502);
  checkFailure(lines, unidentified, { stage: 'id_token', category: 'identity_missing' });
});

test('SSO: malformed callbacks and token responses with the same library error are actionable', async (t) => {
  const { callback, cookie } = await startSignIn({ sub: 'private-subject' });
  const lines = captureLog(t);
  const invalid = { oidcError: 'ClientError', oidcCode: 'OAUTH_INVALID_RESPONSE' };
  for (const [key, category] of [['code', 'code_missing'], ['state', 'state_missing']]) {
    const url = new URL(callback);
    url.searchParams.delete(key);
    const failed = await get(url.href, { ...PAGE, cookie });
    assert.equal(failed.status, 502);
    checkFailure(lines, failed, { stage: 'authorization_response', category, ...invalid });
  }
  const tokens = { access_token: 'secret-access-token', refresh_token: 'secret-refresh-token', token_type: 'Bearer' };
  idp.st.responses.set('/token', { status: 200, body: tokens });
  const missing = await get(callback, { ...PAGE, cookie });
  assert.equal(missing.status, 502);
  checkFailure(lines, missing, { stage: 'token_exchange', category: 'id_token_missing', ...invalid });
  idp.st.responses.set('/token', { status: 200, body: { ...tokens, id_token: 'private-malformed-jwt' } });
  const malformed = await get(callback, { ...PAGE, cookie });
  assert.equal(malformed.status, 502);
  checkFailure(lines, malformed, { stage: 'id_token', category: 'malformed_token', ...invalid });

  idp.st.responses.set('/token', { status: 401, body: {
    ...tokens, id_token: 'secret-id-token', error: 'arbitrary_private_identifier', error_description: 'secret-client-value',
  } });
  const refused = await get(callback, { ...PAGE, cookie });
  assert.equal(refused.status, 502);
  checkFailure(lines, refused, {
    stage: 'token_exchange', category: 'provider_error', providerStatus: 401,
    oidcError: 'ResponseBodyError', oidcCode: 'OAUTH_RESPONSE_BODY_ERROR',
  });
  idp.st.responses.set('/token', { status: 401, challenge: 'Basic realm="private-tenant"', body: { error: 'invalid_client' } });
  const challenge = await get(callback, { ...PAGE, cookie });
  assert.equal(challenge.status, 502);
  checkFailure(lines, challenge, {
    stage: 'token_exchange', category: 'authentication_challenge', providerStatus: 401,
    oidcError: 'WWWAuthenticateChallengeError', oidcCode: 'OAUTH_WWW_AUTHENTICATE_CHALLENGE',
  });
});

test('SSO: discovery failures on login and callback report both statuses and keep the raw cause private', async (t) => {
  const { callback, cookie } = await startSignIn({ sub: 'private-subject' });
  forgetProvider(); // e.g. the server restarted between login and callback
  const lines = captureLog(t);
  idp.st.responses.set('/.well-known/openid-configuration', { status: 503, body: { secret: 'provider-internal' } });
  const failure = {
    stage: 'discovery', category: 'unexpected_status', providerStatus: 503,
    oidcError: 'ClientError', oidcCode: 'OAUTH_RESPONSE_IS_NOT_CONFORM',
  };
  const login = await get('/api/oidc/login?next=/private-page', PAGE);
  assert.equal(login.status, 500);
  assert.deepEqual(await login.json(), { error: 'internal error' });
  checkFailure(lines, login, failure, 'login');
  const failed = await get(callback, { ...PAGE, cookie });
  assert.equal(failed.status, 502);
  assert.equal(cookieOf(failed, 'html_server_oidc'), 'html_server_oidc=');
  checkFailure(lines, failed, failure);
});

test('SSO: provider setup errors identify the bad metadata or protocol without dumping the configuration', async (t) => {
  const lines = captureLog(t);
  idp.st.responses.set('/.well-known/openid-configuration', { status: 200, body: {
    issuer: 'https://untrusted.example/private', extra: 'private-metadata',
  } });
  const mismatch = await get('/api/oidc/login', PAGE);
  assert.equal(mismatch.status, 500);
  checkFailure(lines, mismatch, {
    stage: 'discovery', category: 'metadata_mismatch', attribute: 'issuer',
    oidcError: 'ClientError', oidcCode: 'OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED',
  }, 'login');

  idp.st.responses.set('/.well-known/openid-configuration', { status: 200, body: { issuer } });
  const missing = await get('/api/oidc/login', PAGE);
  assert.equal(missing.status, 500);
  checkFailure(lines, missing, {
    stage: 'authorization_request', category: 'metadata_missing', attribute: 'authorization_endpoint',
    oidcError: 'OperationProcessingError', oidcCode: 'OAUTH_MISSING_SERVER_METADATA',
  }, 'login');

  setSso({ OIDC_ISSUER: issuer, OIDC_CLIENT_ID: 'client', OIDC_CLIENT_SECRET: 'private-secret' });
  const insecure = await get('/api/oidc/login', PAGE);
  assert.equal(insecure.status, 500);
  checkFailure(lines, insecure, {
    stage: 'discovery', category: 'https_required', oidcError: 'ClientError', oidcCode: 'OAUTH_HTTP_REQUEST_FORBIDDEN',
  }, 'login');
});

test('SSO: an unreachable provider logs a safe connection error', async (t) => {
  await idp.close();
  const lines = captureLog(t);
  const failed = await get('/api/oidc/login', PAGE);
  assert.equal(failed.status, 500);
  checkFailure(lines, failed, { stage: 'discovery', category: 'network_error', networkCode: 'ECONNREFUSED' }, 'login');
});

test('SSO: account conflicts and session storage failures never print the identity or database error', async (t) => {
  store.setUsernames('email');
  const who = { sub: 'first-account', email: 'personal@example.com', email_verified: true };
  await signIn(who);
  const conflict = await startSignIn({ ...who, sub: 'different-account' });
  const repeat = await startSignIn(who);
  const lines = captureLog(t);
  const refused = await get(conflict.callback, { ...PAGE, cookie: conflict.cookie });
  assert.equal(refused.status, 409);
  assert.match(await refused.text(), /personal@example.com belongs to another sign-in/);
  checkFailure(lines, refused, { stage: 'account', category: 'account_rejected' });

  // Force the database to reject the second session in this test's isolated store.
  store.run('CREATE UNIQUE INDEX private_constraint ON sessions (user_id)');
  const failed = await get(repeat.callback, { ...PAGE, cookie: repeat.cookie });
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: 'internal error' });
  assert.equal(cookieOf(failed, 'html_server_session'), undefined);
  checkFailure(lines, failed, { stage: 'session', category: 'internal_error' });
});

test('SSO: opening a second tab during sign-in keeps each callback bound to its own cookie and destination', async () => {
  const first = await startSignIn({ sub: 'one-person' }, '/stats');
  const login = await get('/api/oidc/login?next=/account', { ...PAGE, cookie: first.cookie });
  const second = login.headers.getSetCookie()[0].split(';')[0];
  const back = await fetch(login.headers.get('location'), { redirect: 'manual' });
  const both = `${first.cookie}; ${second}`;
  const done = await get(first.callback, { ...PAGE, cookie: both });
  assert.equal(done.status, 302);
  assert.equal(done.headers.get('location'), '/stats');
  assert.equal(cookieOf(done, 'html_server_oidc'), 'html_server_oidc=');
  assert.equal(cookieOf(done, second.split('=')[0]), undefined);
  const next = await get(back.headers.get('location'), { ...PAGE, cookie: second });
  assert.equal(next.status, 302);
  assert.equal(next.headers.get('location'), '/account');
  assert.equal(cookieOf(next, second.split('=')[0]), second.split('=')[0] + '=');
});

test('SSO: a code from another tab still fails PKCE', async (t) => {
  const first = await startSignIn({ sub: 'first' });
  const login = await get('/api/oidc/login', { ...PAGE, cookie: first.cookie });
  const second = login.headers.getSetCookie()[0].split(';')[0];
  const swapped = new URL(first.callback);
  swapped.searchParams.set('state', new URL(login.headers.get('location')).searchParams.get('state'));
  const lines = captureLog(t);
  const refused = await get(swapped.href, { ...PAGE, cookie: `${first.cookie}; ${second}` });
  assert.equal(refused.status, 400);
  assert.equal(cookieOf(refused, 'html_server_session'), undefined);
  assert.equal(cookieOf(refused, 'html_server_oidc'), undefined);
  assert.equal(cookieOf(refused, second.split('=')[0]), second.split('=')[0] + '=');
  checkFailure(lines, refused, {
    stage: 'token_exchange', category: 'provider_error', providerError: 'invalid_grant', providerStatus: 400,
    oidcError: 'ResponseBodyError', oidcCode: 'OAUTH_RESPONSE_BODY_ERROR',
  });
});

test('SSO: signing out ends the session here and at the provider', async () => {
  const { session } = await signIn({ sub: 'u-1', email: 'ann@example.com' });
  const out = await post('/api/oidc/logout', { ...OWN, Origin: base, cookie: session });
  assert.equal(out.status, 303);
  const to = new URL(out.headers.get('location'));
  assert.equal(`${to.origin}${to.pathname}`, `${issuer}/logout`);
  assert.deepEqual([to.searchParams.get('client_id'), to.searchParams.get('post_logout_redirect_uri')], ['html-server', `${base}/`]);
  assert.match(cookieOf(out, 'html_server_session'), /^html_server_session=$/);
  assert.equal((await get('/api/me', { ...OWN, cookie: session })).status, 401); // the session is gone, not just its cookie
});

test('SSO off: nothing changes', async () => {
  setSso({});
  assert.equal((await get('/api/artifacts')).status, 200);
  assert.equal((await get('/', PAGE)).status, 200);
  assert.match(await (await get('/account', PAGE)).text(), /Single sign-on isn&#39;t set up on this server|Single sign-on isn't set up on this server/);
  assert.equal((await get('/api/oidc/login', PAGE)).status, 404);
});

test('SSO: a made-up token gets nowhere; a real one still does, and a claims-only one only where it may', async () => {
  store.putVersion(store.userForToken(admin).id, 'plan.html', Buffer.from('<title>Plan</title><p>budget</p>'));
  const share = store.exact('plan.html', store.userForToken(admin).id).share_id;
  const made = { Authorization: 'Bearer not-a-token' };
  for (const path of ['/?fragment=1&q=budget', `/v/${share}`, '/api/search?q=budget', '/api/graph', '/docs']) {
    assert.equal((await get(path, made)).status, 401, path); // was: any Authorization header skipped the sign-in
    assert.equal((await get(path, { Authorization: 'Basic eDp5' })).status, 401, path);
  }
  const listed = await get('/?fragment=1&q=budget', { Authorization: `Bearer ${admin}` });
  assert.equal(listed.status, 200);
  assert.match(await listed.text(), /plan\.html/);
  const ci = store.createUser('ci', false, { claimsOnly: true });
  assert.equal((await get('/?fragment=1', { Authorization: `Bearer ${ci}` })).status, 403); // it makes claim links, and reads nothing
  assert.equal((await get('/api/me', { Authorization: `Bearer ${ci}` })).status, 200);
});

test("SSO: a page's files by its link (?from=): only through that page's share link when not signed in", async () => {
  const owner = store.userForToken(admin).id;
  store.putAsset(owner, 'chart.png', Buffer.from('png'));
  store.putVersion(owner, 'pics.html', Buffer.from('<title>Pics</title><img src="/assets/chart.png"> <img src="https://cdn.example/assets/chart.png"> <img src="/assets/chart.png?w=2">'));
  const share = store.exact('pics.html', owner).share_id;
  assert.equal((await get('/assets/chart.png')).status, 401); // not signed in
  assert.equal((await get('/assets/chart.png?from=1')).status, 404); // was 200: any ?from= let a public page's files out
  assert.equal((await get(`/assets/chart.png?from=${share}`)).status, 200);
  // The page itself carries that link, since its own requests go without the session.
  const { session } = await signIn({ sub: 'u-1', email: 'ann@example.com' });
  const page = await (await get('/pages/pics.html?raw=1', { ...OWN, cookie: session })).text();
  assert.ok(page.includes(`<img src="/assets/chart.png?from=${share}">`), page);
  assert.ok(page.includes('<img src="https://cdn.example/assets/chart.png">')); // another site's address: never the share id
  assert.ok(page.includes('<img src="/assets/chart.png?w=2">')); // a query of its own: left alone
  // Signed in, a public page's file needs no link.
  assert.equal((await get('/assets/chart.png', { ...OWN, cookie: session })).status, 200);
});

test('SSO: an email the provider says is unverified never makes an admin', async () => {
  await signIn({ sub: 'impostor', email: 'boss@example.com', email_verified: false, preferred_username: 'boss' });
  const u = store.listUsers().find((x) => x.sso);
  assert.equal(u.is_admin, false);
  await signIn({ sub: 'boss', email: 'boss@example.com', email_verified: true });
  assert.equal(store.listUsers().filter((x) => x.sso && x.is_admin).length, 1);
});

test("SSO: back after signing in to a page whose name isn't ASCII", async () => {
  const path = `/pages/${encodeURIComponent('日本語メモ.md')}`;
  const { landed, session } = await signIn({ sub: 'u-1', email: 'ann@example.com' }, path); // was a 500: Location can't hold 日本語
  assert.equal(landed, path);
  assert.ok(session);
  // However the address came (a hand-made ?next= with the name decoded), it goes back encoded.
  const login = await get(`/api/oidc/login?next=${encodeURIComponent('/pages/日本語メモ.md')}`, PAGE);
  idp.st.next = { sub: 'u-1', email: 'ann@example.com' };
  const back = await fetch(login.headers.get('location'), { redirect: 'manual' });
  const done = await get(back.headers.get('location'), { ...PAGE, cookie: cookieOf(login, 'html_server_oidc') });
  assert.equal(done.status, 302);
  assert.equal(done.headers.get('location'), path);
});

test('SSO: behind a proxy, HTML_SERVER_PUBLIC_URL is this site: its pages make changes, and its links use it', async () => {
  const { session } = await signIn({ sub: 'u-1', email: 'ann@example.com' });
  setPublicUrl({ HTML_SERVER_PUBLIC_URL: 'https://pages.example/ignored/path' });
  try {
    const change = (origin) => post('/api/me/token', { ...OWN, Origin: origin, cookie: session });
    assert.equal((await change('https://pages.example')).status, 200); // the browser's Origin: the public address
    assert.equal((await change(base)).status, 200); // and the address this request came to
    assert.equal((await change('https://evil.example')).status, 401);
    assert.equal((await (await get('/api/cli', { cookie: session, ...OWN })).json()).tarball, 'https://pages.example/api/cli/html-server.tgz');
  } finally {
    setPublicUrl({});
  }
  assert.throws(() => setPublicUrl({ HTML_SERVER_PUBLIC_URL: 'pages.example' }), /must be an address like/);
  assert.throws(() => setPublicUrl({ HTML_SERVER_PUBLIC_URL: 'ftp://pages.example' }), /must start with https:/);
  setPublicUrl({});
});

test('an SSO-protected bundle issues version file links only from an authorized page read', async () => {
  const entry = Buffer.from('<title>Internal</title>');
  const owner = store.userForToken(admin).id;
  store.putVersion(owner, 'internal.html', entry, { bundle: new Map([['index.html', entry], ['data.json', Buffer.from('[42]')]]) });
  const page = store.find('internal.html');
  const old = store.readVersion(page, 1).bundleBase(false);
  assert.equal((await fetch(base + old + 'data.json')).status, 404);
  assert.equal((await fetch(base + '/pages/internal.html')).status, 401);
  const gated = await (await fetch(base + '/pages/internal.html', { headers: { Authorization: 'Bearer ' + admin } })).text();
  assert.doesNotMatch(gated, /property="og:/);
  const prefix = gated.match(/<base href="([^"]+\/)index\.html">/)[1];
  assert.equal(await (await fetch(base + prefix + 'data.json')).text(), '[42]');
  store.rotateShare(owner, 'internal.html');
  assert.equal((await fetch(base + prefix + 'data.json')).status, 404);
});

test('SSO named grants follow the account through email changes and never authorize an embedded script', async () => {
  store.setUsernames('email');
  const login = async (sub, email) => {
    const { session } = await signIn({ sub, email, email_verified: true });
    return { ...OWN, cookie: session, Origin: base };
  };
  const owner = await login('owner', 'owner@example.com');
  const email = 'reader+test@example.com';
  const viewer = await login('reader', email);
  const slug = 'drafts/internal.html', api = '/api/artifacts/' + slug, roster = api + '/collaborators';
  const ownerId = store.one('SELECT id FROM users WHERE name = ?', 'owner@example.com').id;
  store.putAsset(ownerId, 'data.svg', Buffer.from('graphic'));
  const entry = Buffer.from('<title>Signed report</title><img src="/assets/data.svg">');
  store.putVersion(ownerId, slug, entry, { visibility: 'private',
    bundle: new Map([['index.html', entry], ['chart.json', Buffer.from('[2]')]]) });
  const { share_url } = store.describe(slug, ownerId, { summary: true });
  const invite = JSON.stringify({ name: email, role: 'commenter' });
  assert.equal((await send('PUT', base + roster, { ...owner, Origin: 'null' }, invite)).status, 401);
  assert.equal((await send('PUT', base + roster, owner, invite)).status, 200);
  const gallery = await get('/?scope=review', viewer);
  assert.equal(gallery.headers.get('cache-control'), 'private, no-store');
  assert.match(await gallery.text(), /class="card[^"]*" data-slug="drafts\/internal.html"/);
  const page = await get('/' + slug + '?embed=1', viewer);
  const html = await page.text();
  const image = html.match(/src="(\/assets\/data.svg\?from=[^"]+)"/)[1];
  const bundle = html.match(/<base href="([^"]+\/)index.html"/)[1] + 'chart.json';
  for (const secret of [email, viewer.cookie, share_url.slice(3)]) assert.ok(!html.includes(secret));
  for (const url of [api, '/api/artifacts?scope=shared', '/' + slug, '/assets/data.svg', share_url]) {
    assert.equal((await get(url, { ...viewer, Origin: 'null' })).status, 401, url);
  }
  assert.equal(await (await get(image)).text(), 'graphic');
  assert.equal(await (await get(bundle)).text(), '[2]');
  assert.equal((await send('POST', base + api + '/comments', viewer, '{"body":"Checked"}')).status, 201);
  assert.deepEqual(await (await get('/api/artifacts?scope=review', viewer)).json(), []);
  const changed = 'new+reader@example.com';
  const same = await login('reader', changed), different = await login('different', email);
  assert.equal((await (await get(api, same)).json()).role, 'commenter');
  assert.equal((await get(api, different)).status, 404);
  assert.deepEqual(await (await get(roster, owner)).json(), [{ name: changed, role: 'commenter' }]);
  assert.equal((await send('DELETE', base + roster + '?name=' + encodeURIComponent(changed), owner)).status, 200);
  for (const url of [api, image, bundle]) assert.equal((await get(url, same)).status, 404, url);
  assert.equal((await get(share_url, same)).status, 200); // SSO gate and share link are still independent
});
