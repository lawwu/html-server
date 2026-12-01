// How a comment is drawn, for the trusted pages that show them: the review page and the
// page bar's panel. Never loaded into uploaded content.
export const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
export const when = (t) => new Date(t * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/** One comment with its replies under it. `signedIn`: show Reply, Resolve and Delete (the server decides who may). */
export function commentCard(c, replies = [], signedIn = false) {
  const acts = `<div class="acts">${c.parent ? '' : `<button data-reply=${c.id}>Reply</button><button data-resolve=${c.id} data-undo=${c.resolved_at ? 1 : 0}>${c.resolved_at ? 'Reopen' : 'Resolve'}</button>`}<button data-del=${c.id}>Delete</button></div>`;
  return `<div class="${c.parent ? 'r' : 'c'}${c.resolved_at ? ' done' : ''}"><div class="meta">${esc(c.author)} · ${when(c.created_at)}${c.resolved_at ? ' · resolved' : ''}</div>
    <div class="b">${esc(c.body)}</div>${signedIn ? acts : ''}${replies.map((r) => commentCard(r, [], signedIn)).join('')}
    ${c.parent ? '' : `<form data-replyform=${c.id} hidden><textarea placeholder="Reply"></textarea><button>Reply</button></form>`}</div>`;
}

/** The top-level comments of one version, each with its replies: the list's HTML, and how many there are and are open. */
export function commentList(all, signedIn) {
  const top = all.filter((c) => !c.parent);
  return {
    total: top.length, open: top.filter((c) => !c.resolved_at).length,
    html: top.map((c) => commentCard(c, all.filter((r) => r.parent === c.id), signedIn)).join(''),
  };
}
