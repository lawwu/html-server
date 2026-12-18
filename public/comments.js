// How a comment is drawn, for the trusted pages that show them: the review page and the
// page bar's panel. Never loaded into uploaded content.
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const dates = new Intl.DateTimeFormat([], { dateStyle: 'medium', timeStyle: 'short' });
export const when = (t) => dates.format(t * 1000);

const clip = (s, max = 160) => { s = String(s).replace(/\s+/g, ' ').trim(); return s.length > max ? `${s.slice(0, max - 1)}…` : s; };

/** The server states permissions for each comment, including each reply. */
export function commentCard(c, replies = [], signedIn = false) {
  const reply = signedIn && !c.parent;
  const change = signedIn && c.can_change;
  const actions = [
    reply && `<button data-reply="${c.id}" aria-controls="reply-${c.id}" aria-expanded="false">Reply</button>`,
    change && !c.parent && `<button data-resolve="${c.id}" data-undo="${c.resolved_at ? 1 : 0}">${c.resolved_at ? 'Reopen' : 'Resolve'}</button>`,
    change && `<button data-del="${c.id}">Delete</button>`,
  ].filter(Boolean).join('');
  const target = c.claim && !c.parent ? ` <button type="button" data-filter="${esc(c.claim)}">${esc(c.claim)}</button>` : '';
  return `<div data-claim="${esc(c.claim || '')}" id="comment-${c.id}" tabindex="-1" class="${c.parent ? 'r' : 'c'}${c.resolved_at ? ' done' : ''}"><div class="meta">${esc(c.author)} · ${when(c.created_at)}${c.resolved_at ? ' · resolved' : ''}${target}</div>
    ${c.anchor ? `<button type="button" class="quote" data-quote="${c.id}" data-q="${esc(c.anchor.quote)}" data-p="${esc(c.anchor.prefix ?? '')}" data-s="${esc(c.anchor.suffix ?? '')}" title="Show these words on the page"><span class="sr-only">Show on the page: </span><q>${esc(clip(c.anchor.quote))}</q></button>` : ''}
    <div class="b">${esc(c.body)}</div>${actions ? `<div class="acts">${actions}</div><div class="err" role="status"></div>` : ''}
    ${replies.map((r) => commentCard(r, [], signedIn)).join('')}
    ${reply ? `<form id="reply-${c.id}" data-replyform="${c.id}" hidden><textarea aria-label="Reply to ${esc(c.author)}" placeholder="Reply"></textarea><button>Reply</button></form>` : ''}</div>`;
}

function threads(all) {
  const replies = new Map();
  for (const c of all) if (c.parent) {
    if (!replies.has(c.parent)) replies.set(c.parent, []);
    replies.get(c.parent).push(c);
  }
  return all.filter((c) => !c.parent).map((c) => ({ ...c, replies: replies.get(c.id) || [] }));
}

/** The top-level comments of one version, each with its replies: the list's HTML, and how many there are and are open. */
export function commentList(all, signedIn) {
  const top = threads(all);
  return {
    total: top.length, open: top.filter((c) => !c.resolved_at).length,
    html: top.map((c) => commentCard(c, c.replies, signedIn)).join(''),
  };
}

/** Both trusted comment surfaces use one draft per account, page, version, claim and parent.
 * The server's opaque key follows moves. Guests and blocked storage use memory only.
 * `frame`: the iframe the page is shown in, for comments on particular words: the page
 * says what its reader selected (public/in-frame.js), the next new comment quotes it, and
 * the page marks the words each comment points at. What the page sends is its own word
 * for what was selected: text to show and store, never markup. */
export function commentForms(auth, api, act, { frame = () => null } = {}) {
  const form = document.getElementById('new'), body = document.getElementById('body'), list = document.getElementById('list');
  const quoting = document.getElementById('quoting'), quoteText = document.getElementById('quote-text');
  const memory = new Map();
  let scope, anchor = null, marked = [];
  const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : '');
  function quote(next) {
    anchor = next;
    if (!quoting) return;
    quoting.hidden = !anchor;
    quoteText.textContent = anchor ? clip(anchor.quote, 240) : '';
  }
  const toFrame = (message) => frame()?.contentWindow?.postMessage(message, '*');
  /** The comments whose words the page should mark: the open ones that point somewhere. */
  function mark(all) {
    marked = all.filter((c) => c.anchor && !c.parent && !c.resolved_at).map((c) => ({ id: c.id, ...c.anchor }));
    toFrame({ htmlServer: 'quotes', list: marked });
  }
  addEventListener('message', (e) => {
    const f = frame(), d = e.data;
    if (!f || e.source !== f.contentWindow || typeof d?.htmlServer !== 'string') return;
    if (d.htmlServer === 'selection' && quoting && !form.hidden) {
      const q = text(d.quote, 1000);
      if (q.trim()) quote({ quote: q, prefix: text(d.prefix, 64), suffix: text(d.suffix, 64) });
    } else if (d.htmlServer === 'quotes-ready') toFrame({ htmlServer: 'quotes', list: marked });
    else if (d.htmlServer === 'quotes-found' && Array.isArray(d.ids)) {
      // A comment whose words this version of the page no longer has says so.
      for (const b of list.querySelectorAll('[data-quote]')) b.classList.toggle('gone', !d.ids.includes(Number(b.dataset.quote)) && marked.some((m) => m.id === Number(b.dataset.quote)));
    } else if (d.htmlServer === 'quote-click') {
      const card = document.getElementById('comment-' + Number(d.id));
      if (card && list.contains(card)) { document.dispatchEvent(new CustomEvent('comment-shown', { detail: Number(d.id) })); card.focus({ preventScroll: true }); card.scrollIntoView({ block: 'center' }); }
    }
  });
  document.getElementById('quote-clear')?.addEventListener('click', () => { quote(null); body.focus(); });
  function read(key, persistent) {
    if (memory.has(key)) return memory.get(key);
    if (persistent) try { return sessionStorage.getItem(key) || ''; } catch { /* this visit */ }
    return '';
  }
  function save(key, value, persistent) {
    memory.set(key, value);
    if (persistent) try {
      if (value) sessionStorage.setItem(key, value); else sessionStorage.removeItem(key);
    } catch { /* this visit */ }
  }
  const key = (parent) => scope.prefix + (parent || 0);
  const input = (e) => {
    if (scope && e.target.tagName === 'TEXTAREA') save(key(e.target.form.dataset.replyform), e.target.value, scope.persistent);
  };
  form.addEventListener('input', input);
  list.addEventListener('input', input);
  function toggle(id, open) {
    const reply = document.getElementById('reply-' + id);
    reply.hidden = !open;
    list.querySelector('[data-reply="' + id + '"]').setAttribute('aria-expanded', String(open));
    return reply.querySelector('textarea');
  }
  function restore() {
    if (!scope) return;
    for (const f of list.querySelectorAll('[data-replyform]')) {
      const id = f.dataset.replyform, value = read(key(id), scope.persistent);
      if (value) toggle(id, true).value = value;
    }
  }
  function context(page, version, claim = null) {
    if (auth.signedIn && !page?.can_comment) page = null;
    const prefix = page && 'comment:' + (page.draft_key || 'guest') + ':' + version + ':' + (claim ? 'claim:' + claim + ':' : '');
    if (scope?.prefix === prefix) return;
    // A replacement frame may announce itself before the new comments arrive.
    marked = [];
    quote(null);
    scope = page ? { prefix, version, claim, slug: page.slug, persistent: !!page.draft_key, token: auth.token } : null;
    body.value = scope ? read(key(0), scope.persistent) : '';
    restore();
  }
  function error(message, id) {
    const target = document.getElementById('comment-' + id)?.querySelector(':scope > .err');
    (target || document.getElementById('err')).textContent = message;
  }
  function run(id, fn) {
    const current = scope;
    if (!current) return;
    act(async () => {
      error('', id);
      if (!auth.signedIn || !current.persistent || current.token !== auth.token) throw new Error('Sign in to comment.');
      await fn(current);
    }, id);
  }
  form.onsubmit = list.onsubmit = (e) => {
    e.preventDefault();
    const f = e.target, parent = Number(f.dataset.replyform) || undefined;
    const field = f.querySelector('textarea'), text = field.value, about = parent ? undefined : anchor ?? undefined;
    run(parent, async (current) => {
      const sent = key(parent);
      await api('/api/artifacts/' + encodeURIComponent(current.slug) + '/comments', {
        method: 'POST', body: JSON.stringify({ body: text, version: current.version, parent, anchor: about, claim: parent ? undefined : current.claim || undefined }),
      });
      if (read(sent, true) === text) save(sent, '', true);
      if (scope === current && field.value === text) field.value = '';
      if (about && anchor === about) quote(null);
    });
  };
  list.onclick = (e) => {
    const shown = e.target.closest('[data-quote]');
    if (shown) return toFrame({ htmlServer: 'show-quote', anchor: { id: Number(shown.dataset.quote), quote: shown.dataset.q, prefix: shown.dataset.p, suffix: shown.dataset.s } });
    const d = e.target.dataset;
    if (d.reply) {
      const open = document.getElementById('reply-' + d.reply).hidden;
      const field = toggle(d.reply, open);
      if (open) field.focus();
    }
    if (d.resolve) run(d.resolve, () => api('/api/comments/' + d.resolve + '/resolve' + (d.undo === '1' ? '?undo=1' : ''), { method: 'POST' }));
    if (d.del && confirm(e.target.closest('.r') ? 'Delete this reply?' : 'Delete this comment and its replies?')) {
      run(d.del, () => api('/api/comments/' + d.del, { method: 'DELETE' }));
    }
  };
  return { context, restore, error, mark };
}

/** The preview uses readable comment data and ordinary Review links. Never export
 * the page's share URL, including a share link pasted into the discussion itself. */
export function openFeedback(page, version, all) {
  const open = threads(all).filter((c) => !c.resolved_at);
  if (!open.length) return '';
  const path = location.origin + '/review/' + page.slug.split('/').map(encodeURIComponent).join('/');
  const lines = [page.title + ' (' + page.slug + ')', 'Reviewing v' + version + ' · Current v' + page.latest_version];
  for (const c of open) {
    lines.push('', 'Thread #' + c.id + ' · v' + c.version + (c.claim ? ' · Claim ' + c.claim : '') + (c.version < page.latest_version ? ' · stale' : ''),
      path + '?v=' + c.version + '#comment-' + c.id, c.author + ' — ' + c.body);
    for (const r of c.replies) lines.push('Reply #' + r.id + ' · ' + r.author + ' — ' + r.body);
  }
  return lines.join('\n').replace(/\/v\/[\w-]{16,}(?![\w-])/g, '[share link omitted]');
}
