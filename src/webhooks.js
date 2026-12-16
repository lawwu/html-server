// The site's webhooks: addresses an admin lists, each told when a page is published, a
// comment is made or a limited link is opened. The store says what happened (Store.emit),
// this says it to whoever asked: as JSON, or as the one line of text Slack, Discord and
// ntfy show. A webhook hears of public pages only, unless it was added for all of them: a
// channel shouldn't learn a private page's title because the site has a webhook.
import { createHmac, randomBytes } from 'node:crypto';
import { ApiError } from './text.js';
import { pageUrl, encodePath } from './paths.js';

export const WEBHOOK_EVENTS = ['page.published', 'comment.added', 'link.opened'];
export const WEBHOOK_FORMATS = ['json', 'slack', 'discord', 'text'];
export const WEBHOOK_SCOPES = ['public', 'all'];
export const MAX_WEBHOOKS = 20;
/** One burst (a folder synced, a site imported) tells of this many events, then says how many more there were. */
const MAX_BURST = 20;
const TIMEOUT_MS = 5000;

/** What a service's incoming webhooks take, by its address; anything else gets the whole event as JSON. */
function formatFor(url) {
  const { hostname, pathname } = new URL(url);
  if (hostname === 'hooks.slack.com') return 'slack';
  if (/(^|\.)discord(app)?\.com$/.test(hostname) && pathname.startsWith('/api/webhooks/')) return 'discord';
  if (hostname === 'ntfy.sh') return 'text';
  return 'json';
}

/** One webhook as it is kept, from what an admin sent: {url, events, scope, format, secret}. */
export function webhook(input, existing = []) {
  if (!input || typeof input !== 'object') throw new ApiError(400, 'a webhook is {"url": "https://..."}');
  let url;
  try { url = new URL(String(input.url)); } catch { throw new ApiError(400, 'a webhook needs a url'); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) throw new ApiError(400, 'a webhook url is http(s), with no user or password in it');
  const events = input.events == null ? [...WEBHOOK_EVENTS] : [...new Set(input.events)];
  if (!Array.isArray(input.events ?? []) || !events.length || events.some((e) => !WEBHOOK_EVENTS.includes(e))) throw new ApiError(400, `events are any of ${WEBHOOK_EVENTS.join(', ')}`);
  const scope = input.scope ?? 'public';
  if (!WEBHOOK_SCOPES.includes(scope)) throw new ApiError(400, `scope is ${WEBHOOK_SCOPES.join(' or ')}`);
  const format = input.format ?? formatFor(url.href);
  if (!WEBHOOK_FORMATS.includes(format)) throw new ApiError(400, `format is one of ${WEBHOOK_FORMATS.join(', ')}`);
  const secret = input.secret ?? '';
  if (typeof secret !== 'string' || secret.length > 200) throw new ApiError(400, 'secret is text, at most 200 characters');
  if (existing.length >= MAX_WEBHOOKS) throw new ApiError(409, `a site has at most ${MAX_WEBHOOKS} webhooks`);
  let id;
  do { id = randomBytes(4).toString('hex'); } while (existing.some((h) => h.id === id));
  return { id, url: url.href, events, scope, format, secret };
}

/** A webhook as the API shows it: where it goes, never its secret. */
export const webhookInfo = (h, last) => ({ id: h.id, url: h.url, events: h.events, scope: h.scope, format: h.format, signed: !!h.secret, ...(last ? { last } : {}) });

const clip = (s, max = 200) => { s = String(s ?? '').replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };

export class Webhooks {
  /** `origin`: the site's address, for the links in what is sent. `send`: fetch, for tests. */
  constructor(store, { origin, send = fetch } = {}) {
    this.store = store;
    this.origin = origin;
    this.send = send;
    this.last = new Map(); // webhook id → { at, status, error }, since this server started
    this.pending = new Set();
  }

  /** What one event says: null when its page is gone. */
  describe(e) {
    const s = this.store, a = s.artifactById(e.page);
    if (!a) return null;
    const origin = this.origin(), name = (id) => (id == null ? null : s.one('SELECT name FROM users WHERE id = ?', id)?.name ?? null);
    const page = { name: a.slug, title: a.title, url: origin + pageUrl(a.slug), visibility: a.visibility, owner: name(a.owner_id) };
    const base = { event: e.type, at: new Date().toISOString(), page, version: e.version };
    const title = `“${clip(a.title, 80)}”`;
    if (e.type === 'page.published') {
      const by = name(e.by);
      return { ...base, by, created: !!e.created, note: e.note || '', url: page.url,
        text: `${by ?? 'Someone'} ${e.created ? 'published' : `published v${e.version} of`} ${title}${e.note ? `: ${clip(e.note)}` : ''}` };
    }
    if (e.type === 'comment.added') {
      const c = s.one('SELECT c.id, c.body, c.parent_id, c.anchor, u.name AS author FROM comments c JOIN users u ON u.id = c.author_id WHERE c.id = ?', e.comment);
      if (!c) return null;
      const quote = c.anchor ? JSON.parse(c.anchor).quote : null;
      return { ...base, by: c.author, url: `${origin}/review/${encodePath(a.slug)}?v=${e.version}#comment-${c.parent_id ?? c.id}`,
        comment: { id: c.id, body: c.body, reply_to: c.parent_id ?? null, ...(quote ? { quote } : {}) },
        text: `${c.author} ${c.parent_id ? 'replied' : 'commented'} on ${title}${quote ? ` (“${clip(quote, 80)}”)` : ''}: ${clip(c.body)}` };
    }
    if (e.type === 'link.opened') {
      return { ...base, url: page.url, link: e.link,
        text: `A limited link to ${title}${e.link.note ? ` (${clip(e.link.note, 80)})` : ''} was opened: ${e.link.views}${e.link.max_views != null ? ` of ${e.link.max_views}` : ''} ${e.link.views === 1 && e.link.max_views == null ? 'view' : 'views'}` };
    }
    return null;
  }

  /** The store's events, as they finish (Store.emit): each to the webhooks that asked for its kind and may hear of its page. */
  handle(events) {
    const hooks = this.store.webhooks();
    if (!hooks.length) return;
    for (const hook of hooks) {
      const mine = events.filter((e) => hook.events.includes(e.type)).map((e) => this.describe(e)).filter((p) => p && (hook.scope === 'all' || p.page.visibility === 'public'));
      for (const payload of mine.slice(0, MAX_BURST)) this.deliver(hook, payload);
      if (mine.length > MAX_BURST) {
        this.deliver(hook, { event: 'burst', at: new Date().toISOString(), more: mine.length - MAX_BURST, url: this.origin(), text: `…and ${mine.length - MAX_BURST} more on ${this.origin()}` });
      }
    }
  }

  /** Send one event to one webhook. Never throws: a webhook that is down doesn't fail what was done. */
  deliver(hook, payload) {
    const line = payload.url ? `${payload.text}\n${payload.url}` : payload.text;
    const body = hook.format === 'slack' ? JSON.stringify({ text: line }) : hook.format === 'discord' ? JSON.stringify({ content: clip(line, 1900) })
      : hook.format === 'text' ? line : JSON.stringify(payload);
    const headers = {
      'Content-Type': hook.format === 'text' ? 'text/plain; charset=utf-8' : 'application/json',
      'User-Agent': 'html-server-webhook', 'X-HTML-Server-Event': payload.event,
      ...(hook.secret ? { 'X-HTML-Server-Signature': `sha256=${createHmac('sha256', hook.secret).update(body).digest('hex')}` } : {}),
    };
    const note = (status, error) => this.last.set(hook.id, { at: new Date().toISOString(), event: payload.event, status, ...(error ? { error } : {}) });
    const sent = Promise.resolve().then(() => this.send(hook.url, { method: 'POST', headers, body, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) }))
      .then((r) => { note(r.status, r.ok ? undefined : `answered ${r.status}`); return this.last.get(hook.id); },
        (e) => { note(0, e?.name === 'TimeoutError' ? 'no answer in 5 seconds' : (e?.cause?.code || e?.message || 'failed')); return this.last.get(hook.id); })
      .finally(() => this.pending.delete(sent));
    this.pending.add(sent);
    return sent;
  }

  /** Everything sent so far has been answered or given up on: for tests and for shutting down. */
  async settled() { while (this.pending.size) await Promise.allSettled([...this.pending]); }
}
