// Single sign-on through an OIDC provider (Microsoft Entra, Okta, Google Workspace,
// Keycloak…), as rubiss-projects/agile-tools does it: the authorization code flow with PKCE,
// state and nonce, the provider found by discovery, and its ID token checked by openid-client
// (signature, issuer, audience, expiry, nonce). Nothing of the provider's is kept: the
// server reads who signed in, then runs its own session (a cookie and a row in `sessions`).
// The settings are config.js setSso; see guide/sso.md.
import { Buffer } from 'node:buffer';
import * as oidc from 'openid-client';
import { sso } from './config.js';

const LOGIN_COOKIE = 'html_server_oidc'; // the sign-in under way: state, PKCE verifier, nonce, where to go after
const SECOND_LOGIN_COOKIE = 'html_server_oidc_2';
export const SESSION_COOKIE = 'html_server_session';
const LOGIN_SECONDS = 10 * 60;

/** Locally detected failures have fixed stages and categories, never provider text. */
export class SignInError extends Error {
  constructor(stage, category, { status, cause } = {}) {
    super(category, { cause });
    Object.assign(this, { stage, category, status });
  }
}

let discovered = null; // setSso replaces the settings object, including on secret rotation

// Keep the existing POST method where offered. OIDC Discovery defaults to Basic
// when the provider omits the list. Choose before redeeming the single-use code.
const secretPost = oidc.ClientSecretPost(), secretBasic = oidc.ClientSecretBasic();
function authenticateClient(server, client, body, headers) {
  const methods = server.token_endpoint_auth_methods_supported ?? ['client_secret_basic'];
  const authenticate = methods.includes('client_secret_basic') && !methods.includes('client_secret_post') ? secretBasic : secretPost;
  return authenticate(server, client, body, headers);
}

async function configuration(s) {
  if (discovered?.settings === s) return discovered.config;
  try {
    const config = await oidc.discovery(new URL(s.issuer), s.clientId, s.clientSecret, authenticateClient,
      s.allowInsecureHttp ? { execute: [oidc.allowInsecureRequests] } : undefined);
    discovered = { settings: s, config };
    return config;
  } catch (cause) {
    throw new SignInError('discovery', 'discovery_failed', { cause });
  }
}

/** Forget the provider's metadata (tests point the same settings at a fresh fake provider). */
export const forgetProvider = () => { discovered = null; };

/** Where to send the browser back to: the setting, or this server's callback as the browser reached it. */
const redirectUri = (s, origin) => s.redirectUri || `${origin}/api/oidc/callback`;

/** Only a path on this server: never another site (an open redirect), nor the sign-in's own addresses. */
export function safeNext(next) {
  const v = String(next ?? '');
  if (!v.startsWith('/') || v.startsWith('//') || v.startsWith('/\\') || /[\u0000-\u001f]/.test(v) || v.startsWith('/api/oidc/')) return '/';
  return v.slice(0, 2000);
}

const cookie = (name, value, { maxAge, path = '/', secure }) =>
  `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure ? '; Secure' : ''}`;

// A second tab mustn't replace the first tab's verifier or have it cleared by the
// first callback. Bound the number of cookies. The prefix only selects a slot:
// openid-client still checks the entire random state against the selected cookie.
const loginCookieName = (state) => state?.startsWith('2.') ? SECOND_LOGIN_COOKIE : LOGIN_COOKIE;
const cookieValue = (header, name) => String(header || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`))?.[1];

/** Start signing in: the provider's sign-in address, and the cookie that holds this sign-in's secrets. */
export async function startLogin(origin, next, cookieHeader) {
  const s = sso();
  const config = await configuration(s);
  const verifier = oidc.randomPKCECodeVerifier();
  const second = cookieValue(cookieHeader, LOGIN_COOKIE) && !cookieValue(cookieHeader, SECOND_LOGIN_COOKIE);
  const state = (second ? '2.' : '') + oidc.randomState(), nonce = oidc.randomNonce();
  const url = oidc.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri(s, origin), response_type: 'code', scope: s.scopes, state, nonce,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
  });
  const expiresAt = Date.now() + LOGIN_SECONDS * 1000;
  const value = Buffer.from(JSON.stringify({ state, verifier, nonce, next: safeNext(next), expiresAt })).toString('base64url');
  return { url: url.href, cookie: cookie(loginCookieName(state), value, { maxAge: LOGIN_SECONDS, path: '/api/oidc', secure: origin.startsWith('https:') }) };
}

function loginCookie(cookieHeader, state) {
  const raw = cookieValue(cookieHeader, loginCookieName(state));
  // A browser normally drops an expired cookie. Absence alone can't tell us why.
  if (raw === undefined) throw new SignInError('cookie', 'cookie_missing', { status: 400 });
  let started;
  try {
    const bytes = Buffer.from(raw, 'base64url');
    if (bytes.toString('base64url') === raw) started = JSON.parse(bytes.toString('utf8'));
  } catch { /* malformed */ }
  // Accept in-flight sign-ins from before the cookie carried a deadline.
  if (!['state', 'verifier', 'nonce'].every((key) => typeof started?.[key] === 'string' && started[key])
      || (started.next !== undefined && typeof started.next !== 'string')
      || (started.expiresAt !== undefined && !Number.isSafeInteger(started.expiresAt))) {
    throw new SignInError('cookie', 'cookie_invalid', { status: 400 });
  }
  if (started.expiresAt !== undefined && started.expiresAt <= Date.now()) throw new SignInError('cookie', 'cookie_expired', { status: 400 });
  return started;
}

/**
 * Back from the provider: check the answer against this browser's sign-in (state, PKCE, nonce)
 * and the ID token, and say who signed in: { issuer, sub, email, emailVerified, username,
 * admin, next }. Throws { status: 400 } when the sign-in didn't start in this browser.
 */
export async function finishLogin(origin, callbackUrl, cookieHeader) {
  const s = sso();
  const callback = new URL(callbackUrl);
  const started = loginCookie(cookieHeader, callback.searchParams.get('state'));
  const config = await configuration(s);
  // The token request repeats the redirect address the provider was given, taken from this URL.
  const current = new URL(redirectUri(s, origin));
  current.search = callback.search;
  const tokens = await oidc.authorizationCodeGrant(config, current, {
    pkceCodeVerifier: started.verifier, expectedState: started.state, expectedNonce: started.nonce, idTokenExpected: true,
  });
  const claims = tokens.claims();
  const issuer = claims.iss;
  const sub = claims.sub;
  if (!issuer || !sub) throw new SignInError('id_token', 'identity_missing', { status: 502 });
  const email = typeof claims.email === 'string' ? claims.email : null;
  const values = (v) => (Array.isArray(v) ? v : v == null ? [] : [v]).map(String);
  // An email the provider says isn't verified (email_verified: false) never makes an admin:
  // on some providers people choose their own. Entra sends no such claim; prefer a role there.
  const admin = (email && claims.email_verified !== false && s.adminEmails.includes(email.toLowerCase()))
    || (s.adminClaim && values(claims[s.adminClaim]).some((v) => s.adminClaimValues.includes(v)));
  return {
    issuer, sub, email, emailVerified: claims.email_verified, admin: !!admin, next: safeNext(started.next),
    username: [claims.preferred_username, email, claims.name].find((v) => typeof v === 'string' && v) || '',
  };
}

/** Clear the sign-in cookie (after the callback, whatever happened). */
export const clearLoginCookie = (secure, state) => cookie(loginCookieName(state), '', { maxAge: 0, path: '/api/oidc', secure });

export const sessionCookie = (id, hours, secure) => cookie(SESSION_COOKIE, id, { maxAge: Math.round(hours * 3600), secure });
export const clearSessionCookie = (secure) => cookie(SESSION_COOKIE, '', { maxAge: 0, secure });

/** Where to send someone signing out: the provider's own sign-out (RP-initiated logout), if it has one, then back here. */
export async function logoutUrl(origin) {
  const s = sso();
  const back = s.postLogoutRedirectUri || `${origin}/`;
  try {
    const config = await configuration(s);
    if (config.serverMetadata().end_session_endpoint) {
      return oidc.buildEndSessionUrl(config, { client_id: s.clientId, post_logout_redirect_uri: back }).href;
    }
  } catch { /* the provider is unreachable: signed out here all the same */ }
  return back;
}
