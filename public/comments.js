// How a comment is drawn, for the trusted pages that show them: the review page and the
// page bar's panel. Never loaded into uploaded content.
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const when = (t) => new Date(t * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/** The server states permissions for each comment, including each reply. */
export function commentCard(c, replies = [], signedIn = false) {
  const reply = signedIn && !c.parent;
  const change = signedIn && c.can_change;
  const actions = [
    reply && `<button data-reply="${c.id}" aria-controls="reply-${c.id}" aria-expanded="false">Reply</button>`,
    change && !c.parent && `<button data-resolve="${c.id}" data-undo="${c.resolved_at ? 1 : 0}">${c.resolved_at ? 'Reopen' : 'Resolve'}</button>`,
    change && `<button data-del="${c.id}">Delete</button>`,
  ].filter(Boolean).join('');
  return `<div id="comment-${c.id}" tabindex="-1" class="${c.parent ? 'r' : 'c'}${c.resolved_at ? ' done' : ''}"><div class="meta">${esc(c.author)} · ${when(c.created_at)}${c.resolved_at ? ' · resolved' : ''}</div>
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

/** Both trusted comment surfaces use one draft per account, page, version and parent.
 * The server's opaque key follows moves. Guests and blocked storage use memory only. */
export function commentForms(auth, api, act) {
  const form = document.getElementById('new'), body = document.getElementById('body'), list = document.getElementById('list');
  const memory = new Map();
  let scope;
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
  function context(page, version) {
    const prefix = page && 'comment:' + (page.draft_key || 'guest') + ':' + version + ':';
    if (scope?.prefix === prefix) return;
    scope = page ? { prefix, version, slug: page.slug, persistent: !!page.draft_key, token: auth.token } : null;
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
    const field = f.querySelector('textarea'), text = field.value;
    run(parent, async (current) => {
      const sent = key(parent);
      await api('/api/artifacts/' + encodeURIComponent(current.slug) + '/comments', {
        method: 'POST', body: JSON.stringify({ body: text, version: current.version, parent }),
      });
      if (read(sent, true) === text) save(sent, '', true);
      if (scope === current && field.value === text) field.value = '';
    });
  };
  list.onclick = (e) => {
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
  return { context, restore, error };
}

/** The preview uses readable comment data and ordinary Review links. Never export
 * the page's share URL, including a share link pasted into the discussion itself. */
export function openFeedback(page, version, all) {
  const open = threads(all).filter((c) => !c.resolved_at);
  if (!open.length) return '';
  const path = location.origin + '/review/' + page.slug.split('/').map(encodeURIComponent).join('/');
  const lines = [page.title + ' (' + page.slug + ')', 'Reviewing v' + version + ' · Current v' + page.latest_version];
  for (const c of open) {
    lines.push('', 'Thread #' + c.id + ' · v' + c.version + (c.version < page.latest_version ? ' · stale' : ''),
      path + '?v=' + c.version + '#comment-' + c.id, c.author + ' — ' + c.body);
    for (const r of c.replies) lines.push('Reply #' + r.id + ' · ' + r.author + ' — ' + r.body);
  }
  return lines.join('\n').replace(/\/v\/[\w-]{16,}(?![\w-])/g, '[share link omitted]');
}
