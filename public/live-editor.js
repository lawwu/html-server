// The page around an editor of a live page (src/live-pages.js): who may do what, signing in,
// the status, who else is here, the menus, and copying, sharing, saving, moving and trashing
// the page. A document's (document.js) and a sheet's (sheet.js) supply the content and their
// own actions. The server draws the matching HTML (liveEditorPage in src/pages.js) and
// decides what each person may do: hiding a button here protects nothing.
import { ask } from './ask.js';
import { rememberTrashed } from './last-trash.js';
import { livePage } from './live-page.js';
import { openMove } from './move.js';
import { editingAddress, encodePath, kindLabel } from './page-address.js';
import { browserSignIn, linkToSend } from './signin.js';

export const $ = (id) => document.getElementById(id);
export const el = (tag, { data, ...props } = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props);
  Object.assign(node.dataset, data);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
};

export const COLORS = ['#c2185b', '#0e7490', '#7c3aed', '#b45309', '#15803d', '#be123c', '#1d4ed8', '#a21caf'];
export const colorOf = (name) => COLORS[[...String(name)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
const initials = (name) => String(name || 'G').replace(/@.*/, '').slice(0, 2).toUpperCase();
/** Someone's initials in their colour. `alone`: their name isn't written beside it. */
export function avatar(name, alone = false) {
  const s = el('span', { className: 'who', textContent: initials(name), ...(alone ? { title: name, role: 'img', ariaLabel: name } : { ariaHidden: 'true' }) });
  s.style.background = colorOf(name);
  return s;
}

/** A small form. Resolves to its fields, or null; `remove` adds a second way out. */
export function form({ title, action, fields, remove, note }) {
  return new Promise((resolve) => {
    const inputs = fields.map((f) => el('input', { name: f.name, type: f.type ?? 'text', value: f.type === 'file' ? '' : f.value ?? '', placeholder: f.placeholder ?? '', accept: f.accept ?? '', autocomplete: 'off', ...(f.maxLength ? { maxLength: f.maxLength } : {}) }));
    const dialog = el('dialog', { className: 'move-dialog doc-dialog' }, el('form', { method: 'dialog' },
      el('div', { className: 'dialog-fields' }, el('h2', { id: 'doc-dialog-title', textContent: title }), ...fields.map((f, i) => el('label', {}, f.label, inputs[i])), note && el('p', { className: 'meta', textContent: note })),
      el('div', { className: 'move-buttons' }, remove && el('button', { value: 'remove', textContent: remove, formNoValidate: true }), el('button', { type: 'button', textContent: 'Cancel', onclick: () => dialog.close('') }),
        el('button', { type: 'submit', value: 'ok', className: 'primary', textContent: action }))));
    dialog.setAttribute('aria-labelledby', 'doc-dialog-title');
    // Enter in a field means the action, not Remove, which comes first; while composing (Japanese, say) it only ends that.
    dialog.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing && e.target.matches('input')) { e.preventDefault(); dialog.close('ok'); } });
    dialog.addEventListener('close', () => { dialog.remove(); resolve(dialog.returnValue ? { by: dialog.returnValue, ...Object.fromEntries(inputs.map((i) => [i.name, i.type === 'file' ? i.files[0] : i.value.trim()])) } : null); });
    document.body.append(dialog);
    dialog.showModal(); inputs[0].focus(); inputs[0].select?.();
  });
}

/** Hand the browser a file to keep. */
export function saveFile(blob, name) {
  const url = URL.createObjectURL(blob);
  el('a', { href: url, download: name }).click();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

/** A button and the menu under it: opens, closes, and takes the arrow keys. */
function menuOf(button, list, opening) {
  const items = () => [...list.querySelectorAll('[role^="menuitem"]')].filter((i) => !i.hidden && !i.parentElement.hidden);
  const open = (on) => {
    list.hidden = !on; button.setAttribute('aria-expanded', String(on));
    if (on) (list.querySelector('[aria-checked="true"]') ?? items()[0])?.focus();
  };
  button.onclick = () => { if (list.hidden) opening?.(); open(list.hidden); };
  document.addEventListener('click', (e) => { if (!list.hidden && !button.parentElement.contains(e.target)) open(false); });
  list.addEventListener('click', (e) => { if (e.target.closest('[role^="menuitem"]')) open(false); });
  list.addEventListener('keydown', (e) => {
    const all = items(), at = all.indexOf(document.activeElement);
    const to = { ArrowDown: at + 1, ArrowRight: at + 1, ArrowUp: at - 1, ArrowLeft: at - 1, Home: 0, End: all.length - 1 }[e.key];
    if (e.key === 'Escape') { e.stopPropagation(); open(false); button.focus(); }
    else if (to != null) { e.preventDefault(); all[(to + all.length) % all.length]?.focus(); }
  });
}

/**
 * The page around a live page of this kind. Usable at once for messages and requests;
 * `start` opens it, once the editor is ready.
 */
export function liveEditor(kind) {
  const auth = browserSignIn(), slug = document.body.dataset.slug, label = kindLabel(kind), word = label.toLowerCase();
  const NOBODY = { edit: false, suggest: false };
  let live = null, content = null, epoch = 0, sayTimer;

  async function json(path, opts = {}) {
    const r = await auth.request(path, { ...opts, headers: typeof opts.body === 'string' ? { 'Content-Type': 'application/json' } : {} });
    const data = r.headers.get('Content-Type')?.includes('json') ? await r.json() : null;
    if (!r.ok) throw Object.assign(new Error(data?.error || r.statusText), { status: r.status });
    return data;
  }
  function say(text) {
    const p = document.querySelector('.page-bar-status');
    p.textContent = text;
    clearTimeout(sayTimer);
    sayTimer = setTimeout(() => { p.textContent = ''; }, 5000);
  }
  function problem(text = '', ...more) { $('problem').hidden = !text; $('problem').replaceChildren(text, ...more); }

  const page = {
    auth, json, say, problem,
    /** What the server says of the page (null until it has), what this person may do, the latest version. */
    meta: null, can: NOBODY, user: null, version: { base: null, unsaved: false },
    /** Whether the content is here. `visit` changes when someone else signs in. */
    opened: false, get visit() { return epoch; },
    get synced() { return !!live?.synced; },
    get peers() { return live?.peers ?? new Map(); },
    api: (tail = '') => `/api/artifacts/${encodeURIComponent(page.meta?.slug ?? slug)}${tail}`,
    /** This person changed something: send it. */
    changed: () => live?.changed(),
    presence: (at) => live?.presence(at),
    status, describe, save, start,
    /** The server's copy replaced what was typed here: `text` is what isn't in it. */
    keep(why, text) {
      if (!text) { if (why) say(why); return; }
      const kept = el('textarea', { value: text, readOnly: true, rows: Math.min(6, text.split('\n').length + 1), ariaLabel: 'What you typed' });
      const copy = async () => { try { await navigator.clipboard.writeText(text); say('Copied'); } catch { kept.select(); } };
      problem(`${why || `This ${word} changed while you were away.`} What you typed was not kept:`, kept, el('button', { type: 'button', textContent: 'Copy', onclick: copy }), ' ', el('button', { type: 'button', textContent: 'Dismiss', onclick: () => problem() }));
    },
  };

  function status() {
    if (!live) return;
    const { opened, can, version, meta } = page, { synced } = live;
    if (!opened && live.failures > 3 && $('problem').hidden) problem(`This ${word} can’t be opened for editing: the connection to the server keeps failing. `, el('a', { href: `/pages/${encodePath(slug)}?raw=1`, textContent: 'Read the published version' }));
    const pending = content.pending(), p = $('doc-status');
    const text = !opened ? '' : !synced ? (pending ? 'Offline · Keep this tab open' : 'Offline') : pending ? 'Saving…' : content.settled();
    if (p.textContent !== text) p.textContent = text;
    p.classList.toggle('off', opened && !synced);
    p.title = !can.edit || version.base == null ? '' : version.unsaved
      ? `Kept as you type. v${version.base} is the latest version: the next is made a minute after the last edit${content.saveKey ? `, or when you press ${content.saveKey}` : ''}.`
      : `v${version.base} has every edit.${content.apart ? ` ${content.apart}` : ''}`;
    $('doc-facts').textContent = [version.base && `v${version.base}`, meta && (meta.visibility === 'team' ? meta.team : meta.visibility), content.size()].filter(Boolean).join(' · ');
  }

  function save(note = '') {
    const { can, version } = page;
    if (!can.edit) return;
    if (!version.unsaved && !content.pending()) { say(`v${version.base} already has every edit`); return; }
    if (live.synced) live.save(note); else say('Offline: save again when the connection is back');
  }

  async function describe() {
    page.meta = await json(`/api/artifacts/${encodeURIComponent(slug)}?summary=1`);
    for (const name of ['move', 'trash']) document.querySelector(`[data-act="${name}"]`).hidden = !page.meta.can_move;
    document.querySelector('[data-owner]').hidden = !page.meta.can_move;
    status();
  }

  async function copyLink(of = page.meta) {
    const url = linkToSend(of ?? { visibility: 'public', url: `/pages/${encodePath(slug)}` });
    try { await navigator.clipboard.writeText(url); say('Link copied'); return true; } catch { prompt('Copy this link', url); return false; }
  }
  const ACTIONS = {
    copy: () => copyLink(),
    share: async () => (await import('./share.js')).openShare({ slug: page.meta?.slug ?? slug, title: document.title, version: page.version.base ?? page.meta?.latest_version, api: json, copy: copyLink, changed: describe }),
    save: async () => {
      const got = await form({ title: 'Save a version', action: 'Save', note: content.saveNote, fields: [{ name: 'note', label: 'What changed (optional)', maxLength: 200 }] });
      if (got) save(got.note);
    },
    move: () => openMove([page.meta.slug], (out) => { location.href = editingAddress(out[0].slug, kind); }),
    async trash() {
      if (!await ask({ title: `Move “${document.title}” to the trash?`, points: ['You can restore it from there.'], action: 'Move to trash' })) return;
      rememberTrashed(await json(page.api(), { method: 'DELETE' }));
      location.replace('/account/trash');
    },
  };

  function who(peers) {
    const names = [...new Set([...peers.values()].map((p) => p.name))];
    $('who').hidden = !names.length;
    $('who').replaceChildren(...names.slice(0, 5).map((name) => avatar(name, true)),
      ...(names.length > 5 ? [el('span', { className: 'who more', textContent: `+${names.length - 5}` })] : []));
  }

  /** Open it as whoever is signed in now, forgetting what anyone before could see. */
  async function load() {
    const mine = ++epoch;
    problem(); live.close();
    Object.assign(page, { meta: null, opened: false, can: NOBODY, user: null });
    content.forget();
    $('doc-tools').hidden = $('signin').hidden = true;
    try {
      await describe();
      if (mine !== epoch) return;
      const { meta } = page;
      if (meta.kind !== kind || meta.synced || meta.state !== 'active') { location.replace(meta.kind === kind ? `/review/${encodePath(meta.slug)}` : meta.url); return; }
      live.open(slug);
    } catch (e) {
      if (mine !== epoch) return;
      if ([401, 403, 404].includes(e.status)) {
        document.title = document.querySelector('.page-bar-title').textContent = label;
        problem(auth.signedIn ? `There is no such ${word}, or this account can’t open it.` : `There is no such ${word}, or you need to sign in to open it.`);
        $('signin').hidden = auth.signedIn || 'sso' in document.body.dataset; $('signin').open = true;
      } else problem(`This ${word} could not be opened: ${e.message}. `, el('button', { type: 'button', textContent: 'Try again', onclick: load }));
    }
  }

  /**
   * Open the page. `editor` is what livePage needs of it. `content` says the rest:
   *   pending()        whether changes here are waiting for the server
   *   settled(), size()   the status when none are, and how much there is ("120 words")
   *   allowed(first)   page.can is known, or has changed: show what this person may do
   *   forget()         someone else may be signed in now: drop what is shown
   *   lost(why)        the server's copy is about to replace changes: page.keep them
   *   presence(id, peer, at), and if it needs them peers(), people(map), saved(), comments()
   *   saveKey, saveNote, apart   words for saving, and for what a version leaves out
   * `actions`: what its own menu items do, by their data-act. `opening`: run before a menu opens.
   */
  function start({ editor, content: given, actions = {}, opening }) {
    content = given;
    live = livePage({ auth, editor, on: {
      peers(peers) { who(peers); content.peers?.(); },
      presence: content.presence, people: (map) => content.people?.(map), comments: () => content.comments?.(), lost: content.lost,
      status, error: say, closed: load,
      allowed(m) {
        const first = !page.opened;
        Object.assign(page, { can: m.can, user: m.user ?? null, version: { base: m.base, unsaved: m.unsaved }, opened: true });
        for (const b of document.querySelectorAll('[data-edits]')) b.hidden = !m.can.edit;
        content.allowed(first);
        status();
      },
      state(m) { page.version = { base: m.base, unsaved: m.unsaved }; status(); },
      saved(m) {
        page.version = { base: m.version, unsaved: false };
        if (m.note !== 'autosaved') say(`Saved as v${m.version}${m.by ? ` by ${m.by}` : ''}`);
        content.saved?.();
        status();
      },
    } });
    menuOf($('page-menu-btn'), $('page-menu'), opening);
    for (const menu of document.querySelectorAll('.doc-menu')) menuOf(menu.querySelector('button'), menu.querySelector('ul'), opening);
    const run = { ...ACTIONS, ...actions };
    document.addEventListener('click', async (e) => {
      const act = run[e.target.closest('[data-act]')?.dataset.act];
      if (act) try { await act(); } catch (err) { say(err.message); }
    });
    addEventListener('beforeunload', (e) => { if (content.pending()) { e.preventDefault(); e.returnValue = true; } });
    $('save-token').onclick = () => { auth.save($('tok').value); $('tok').value = ''; };
    auth.subscribe(load);
    load();
  }
  return page;
}
