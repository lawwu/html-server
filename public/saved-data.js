// What a page has saved, for whoever is reading it: what only they see, what others see under
// their name, and what everyone shares (page data's scopes mine, each and shared). They can
// delete their own. Trusted site UI, on the pages that frame a page with
// <meta name="html-server-data">; the page inside can neither open nor read this.
import { pageDataCall } from './data-bridge.js';
import { browserSignIn } from './signin.js';

const auth = browserSignIn();
const SHOWN = 20; // rows a section lists before "and N more"
const BATCH = 100; // deletes the API takes at once
const el = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
};
const preview = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
};
const when = (t) => new Date(t * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });

/** Load the page again as it is shown now. A script's own reload reads as coming from the
 * site, which gets the site's frame unless the address asks for the page bar. */
function again() {
  const url = new URL(location.href);
  if (!document.body.classList.contains('bar-page') || url.searchParams.has('bar')) return location.reload();
  url.searchParams.set('bar', '1');
  location.replace(url.href);
}

function open(slug, title) {
  if (document.querySelector('dialog.saved-dialog')) return;
  const ask = (args) => pageDataCall(slug, null, args);
  const body = el('div', {}, el('p', { className: 'meta', textContent: 'Loading…' }));
  const status = el('p', { className: 'meta' });
  status.setAttribute('role', 'status');
  const remove = el('button', { type: 'button', className: 'danger', textContent: 'Delete all of mine', hidden: true });
  const reload = el('button', { type: 'button', textContent: 'Reload page', hidden: true, onclick: again });
  const close = el('button', { type: 'button', textContent: 'Close', onclick: () => dialog.close() });
  const heading = el('h2', { id: 'saved-title', textContent: 'Saved data' });
  const dialog = el('dialog', { className: 'move-dialog link-dialog saved-dialog' }, heading,
    el('p', { className: 'meta', textContent: `What “${title}” has saved, and who can see it.` }),
    body, status, el('div', { className: 'move-buttons' }, remove, reload, close));
  dialog.setAttribute('aria-labelledby', 'saved-title');
  let own = [], busy = false;

  function section(name, who, items, { deletable = false, empty = 'Nothing saved.' } = {}) {
    const rows = items.slice(0, SHOWN).map((item) => {
      const by = deletable ? '' : `${item.by || 'a guest'} · `;
      const row = el('li', {}, el('div', {}, el('code', { textContent: item.key }), ` ${preview(item.value)}`,
        el('small', { textContent: `${by}${when(item.updated_at)}` })));
      if (deletable) {
        const button = el('button', { type: 'button', textContent: 'Delete', onclick: () => erase([item]) });
        button.setAttribute('aria-label', `Delete ${item.key}`);
        row.append(button);
      }
      return row;
    });
    if (items.length > SHOWN) rows.push(el('li', { className: 'meta', textContent: `and ${items.length - SHOWN} more` }));
    return el('section', {}, el('h3', { textContent: name }), el('p', { className: 'meta', textContent: who }),
      el('ul', { className: 'link-list' }, ...(rows.length ? rows : [el('li', { className: 'meta', textContent: empty })])));
  }

  async function load() {
    const mineOf = async () => {
      try { return await ask({ op: 'list', scope: 'mine' }); } catch (e) {
        if (e.status === 401 && !auth.signedIn) return []; // a browser that can't keep an id keeps nothing
        throw e;
      }
    };
    const [mine, each, shared] = await Promise.all([mineOf(), ask({ op: 'list', scope: 'each' }), ask({ op: 'list', scope: 'shared' })]);
    const named = each.filter((i) => i.mine), others = each.length - named.length;
    own = [...mine.map((i) => ({ ...i, scope: 'mine' })), ...named.map((i) => ({ ...i, scope: 'each' }))];
    body.replaceChildren(
      section('Personal', `Other readers can’t see this${auth.signedIn ? '' : ', and it stays with this browser'}. `
        + 'Whoever can edit the page could change it to read what you saved.', own.filter((i) => i.scope === 'mine'), { deletable: true }),
      section('Yours, seen by everyone', `Everyone who can open this page sees these${auth.signedIn ? ' with your name' : ''}. Other readers can’t change them.`
        + (others ? ` Other readers have saved ${others} of their own.` : ''), own.filter((i) => i.scope === 'each'), { deletable: true }),
      section('Shared', 'One copy that everyone who can open this page sees.', shared),
    );
    remove.hidden = !own.length;
  }

  async function run(fn) {
    if (busy) return;
    busy = true; status.textContent = '';
    dialog.setAttribute('aria-busy', 'true');
    try { await fn(); } catch (e) { status.textContent = e.message; }
    finally { busy = false; dialog.removeAttribute('aria-busy'); }
  }

  const erase = (items) => run(async () => {
    for (const scope of ['mine', 'each']) {
      const keys = items.filter((i) => i.scope === scope).map((i) => ({ key: i.key, delete: true }));
      for (let at = 0; at < keys.length; at += BATCH) await ask({ op: 'setMany', scope, items: keys.slice(at, at + BATCH) });
    }
    reload.hidden = false;
    await load();
    // The open page still holds what it read earlier.
    status.textContent = 'Deleted. Reload the page to see the change.';
    reload.focus();
  });
  remove.onclick = () => { if (confirm('Delete everything you saved on this page? This can’t be undone.')) erase(own); };

  // Another account's data must not stay on show.
  const unsubscribe = auth.subscribe(() => dialog.close());
  dialog.addEventListener('close', () => { unsubscribe(); dialog.remove(); });
  document.body.append(dialog);
  dialog.showModal();
  run(async () => { try { await load(); } catch (e) { body.replaceChildren(); throw e; } });
}

document.addEventListener('click', (e) => {
  const button = e.target.closest('[data-saved-data]');
  if (button) open(button.dataset.savedData, button.dataset.title);
});
