// Talking to a running server, for the CLI's client commands and the MCP server:
// which server, as whom, and one request helper. Env vars win, then the login saved
// in credentials.json, then the local default.
import { AsyncLocalStorage } from 'node:async_hooks';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { CREDENTIALS_FILE, FALLBACK_URL, HOME_DIR } from './config.js';

export function readCredentials() {
  try { return JSON.parse(readFileSync(CREDENTIALS_FILE, 'utf8')); } catch { return {}; }
}
export const creds = readCredentials();
export const SERVER = (process.env.HTML_SERVER_URL || creds.url || FALLBACK_URL).replace(/\/+$/, '');
export const token = () => (process.env.HTML_SERVER_TOKEN || creds.token || '').trim();

export function saveCredentials(url, tok) {
  mkdirSync(HOME_DIR, { recursive: true, mode: 0o700 });
  writeFileSync(CREDENTIALS_FILE, JSON.stringify({ url, token: tok }, null, 2) + '\n', { mode: 0o600 });
  chmodSync(CREDENTIALS_FILE, 0o600);
}

/**
 * Who is calling, sent with every request as X-HTML-Server-Client so the server's
 * usage stats can tell the CLI from MCP from everything else: "cli/<command>" for the
 * whole of a CLI run, or "mcp/<tool>" for the requests one MCP tool call makes
 * (withClient, scoped to that call, since an MCP server may run calls side by side).
 */
let defaultClient = '';
const callScope = new AsyncLocalStorage();
export const setClient = (label) => { defaultClient = label; };
export const withClient = (label, fn) => callScope.run(label, fn);
const clientLabel = () => callScope.getStore() || defaultClient;

/** A mistake the user can fix (bad input, not signed in, server unreachable): one line, no stack. */
export class ClientError extends Error {
  constructor(message, status, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

export function versionNumber(value) {
  const n = Number(value);
  if (!/^\d+$/.test(String(value)) || !Number.isSafeInteger(n) || n < 1) throw new ClientError('version must be a positive integer');
  return n;
}

/**
 * Call the API. Returns parsed JSON or text, or a download with the exact bytes and media type.
 * `auth: 'required'` fails early, with a hint, when there's no token.
 */
export async function api(method, path, { body, auth = 'optional', json = false, download = false, uploadCheck } = {}) {
  const t = token();
  if (auth === 'required' && !t) throw new ClientError('not signed in: run `html-server login` (or set HTML_SERVER_TOKEN)');
  let r;
  try {
    r = await fetch(SERVER + path, {
      method, body, headers: {
        ...(t ? { Authorization: `Bearer ${t}` } : {}),
        ...(json ? { 'Content-Type': 'application/json' } : {}),
        ...(uploadCheck ? { 'X-Upload-Plan': uploadCheck } : {}),
        ...(clientLabel() ? { 'X-HTML-Server-Client': clientLabel() } : {}),
      },
    });
  } catch {
    throw new ClientError(`can't reach ${SERVER} (is the server running?)`, undefined, { code: 'transport_error' });
  }
  let text, data;
  try {
    if (r.ok && download) return { bytes: Buffer.from(await r.arrayBuffer()), type: r.headers.get('content-type'), headers: r.headers };
    text = await r.text();
    data = r.headers.get('content-type')?.includes('json') ? JSON.parse(text) : null;
  } catch {
    throw new ClientError(`could not read the server response (HTTP ${r.status})`, r.status, { code: 'invalid_response' });
  }
  if (!r.ok) throw new ClientError(data?.error || `HTTP ${r.status}`, r.status, data?.details);
  return data ?? text;
}
