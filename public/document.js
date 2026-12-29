// The page around a document's editor (/pages/<name> in a tab, or /review/<name>?doc=1):
// its connection, menus, and the comments and suggestions beside the text. The text itself
// is public/document-editor.js, built from src/document-editor.js. The server decides what
// each person may do (src/live-documents.js), and public/live-page.js keeps in step with it; hiding a button here protects nothing.
import { singleAction } from './async-state.js';
import { createEditor, keyName, safeUrl } from './document-editor.js';
import { ask } from './ask.js';
import { livePage } from './live-page.js';
import { when } from './comments.js';
import { openMove } from './move.js';
import { editingAddress } from './page-address.js';
import { browserSignIn, linkToSend } from './signin.js';

const auth = browserSignIn();
const SLUG = document.body.dataset.slug;
const $ = (id) => document.getElementById(id);
const named = !!document.title && document.title !== 'Document';
const api = (tail = '') => `/api/artifacts/${encodeURIComponent(meta?.slug ?? SLUG)}${tail}`;
const el = (tag, props = {}, ...children) => {
  const { data, ...rest } = props, node = Object.assign(document.createElement(tag), rest);
  Object.assign(node.dataset, data);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
};

let meta = null, can = { edit: false, suggest: false }, user = null, version = { base: null, unsaved: false }, epoch = 0;
let opened = false, chosen = null; // the mode someone picked, kept while they may use it

async function json(path, opts = {}) {
  const r = await auth.request(path, { ...opts, headers: typeof opts.body === 'string' ? { 'Content-Type': 'application/json' } : {} });
  const data = r.headers.get('Content-Type')?.includes('json') ? await r.json() : null;
  if (!r.ok) throw Object.assign(new Error(data?.error || r.statusText), { status: r.status });
  return data;
}

let sayTimer;
function say(text) {
  const p = document.querySelector('.page-bar-status');
  p.textContent = text;
  clearTimeout(sayTimer);
  sayTimer = setTimeout(() => { p.textContent = ''; }, 5000);
}
function problem(text = '', ...more) { $('problem').hidden = !text; $('problem').replaceChildren(text, ...more); }

// --- people ------------------------------------------------------------------------------
const COLORS = ['#c2185b', '#0e7490', '#7c3aed', '#b45309', '#15803d', '#be123c', '#1d4ed8', '#a21caf'];
const colorOf = (name) => COLORS[[...String(name)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
const initials = (name) => String(name || 'G').replace(/@.*/, '').slice(0, 2).toUpperCase();
const avatar = (name) => { const s = el('span', { className: 'who', textContent: initials(name), ariaHidden: 'true' }); s.style.background = colorOf(name); return s; };
let people = {}; // user id -> name
const palette = document.head.appendChild(el('style'));
/** Each person's suggestions in their colour: a mark's id starts with whose it is. */
function meet(more) {
  const before = Object.keys(people).length;
  people = { ...people, ...more };
  if (Object.keys(people).length === before) return;
  palette.textContent = Object.entries(people).filter(([id]) => /^\d+$/.test(id)).map(([id, name]) => `[data-s^="${id}."]{--who:${colorOf(name)}}`).join('\n');
}
function who(peers) {
  const names = [...new Set([...peers.values()].map((p) => p.name))];
  $('who').hidden = !names.length;
  $('who').replaceChildren(...names.slice(0, 5).map((name) => { const a = avatar(name); a.title = name; a.ariaHidden = null; a.setAttribute('role', 'img'); a.setAttribute('aria-label', name); return a; }),
    ...(names.length > 5 ? [el('span', { className: 'who more', textContent: `+${names.length - 5}` })] : []));
}

// --- the editor --------------------------------------------------------------------------
const pictures = new Map(), waitingPictures = [];
/** One of this server's images, read as whoever is signed in. One not published yet appears when it is. */
function picture(src) {
  const name = src.replace(/^(?:\.\/|\/?assets\/)/, '').replace(/[?#].*/, '');
  if (!pictures.has(name)) {
    const load = async () => {
      const r = await auth.request(`/assets/${encodeURIComponent(decodeURIComponent(name))}`);
      if (!r.ok) throw new Error('no such image');
      return URL.createObjectURL(await r.blob());
    };
    pictures.set(name, load().catch(() => new Promise((resolve) => waitingPictures.push(() => load().then(resolve, () => {})))));
  }
  return pictures.get(name);
}
const editor = createEditor({
  mount: $('doc-sheet'), label: 'Document', image: picture, hint: say, ask: { link: linkDialog, comment: startComment },
  send: () => live.changed(),
  changed({ doc, selection }) { if (doc) drawSoon(); if (selection) { toolsSoon(); caretSoon(); } },
});

let frame = 0, toolFrame = 0;
const drawSoon = () => { frame ||= requestAnimationFrame(() => { frame = 0; draw(); }); };
const toolsSoon = () => { toolFrame ||= requestAnimationFrame(() => { toolFrame = 0; drawTools(); }); };

// --- the connection ----------------------------------------------------------------------
/** The server's document replaces this one: show what was typed and isn't in it. */
function recover(why) {
  const text = editor.pendingText().trim();
  if (!text) { if (why) say(why); return; }
  const kept = el('textarea', { value: text, readOnly: true, rows: Math.min(6, text.split('\n').length + 1), ariaLabel: 'What you typed' });
  const copy = el('button', { type: 'button', textContent: 'Copy', onclick: async () => { try { await navigator.clipboard.writeText(text); say('Copied'); } catch { kept.select(); } } });
  problem(`${why || 'This document changed while you were away.'} What you typed was not kept:`, kept, copy, ' ', el('button', { type: 'button', textContent: 'Dismiss', onclick: () => problem() }));
}

const live = livePage({ auth, editor, on: {
  peers(peers) { who(peers); lastCaret = ''; caretSoon(); },
  presence(id, peer, at) {
    const ok = peer && Number.isSafeInteger(at?.a) && Number.isSafeInteger(at?.h) && at.a >= 0 && at.h >= 0;
    editor.setCaret(id, ok ? { from: at.a, to: at.h, name: peer.name, color: colorOf(peer.name) } : null);
  },
  allowed, status, people: meet, error: say, lost: recover,
  state(m) { version = { base: m.base, unsaved: m.unsaved }; status(); },
  saved(m) {
    version = { base: m.version, unsaved: false };
    if (m.note !== 'autosaved') say(`Saved as v${m.version}${m.by ? ` by ${m.by}` : ''}`);
    for (const again of waitingPictures.splice(0)) again();
    status();
  },
  comments: () => loadComments(),
  closed: () => load(),
} });

function allowed(m) {
  can = m.can; user = m.user ?? null; version = { base: m.base, unsaved: m.unsaved };
  const modes = can.edit ? ['editing', 'suggesting', 'viewing'] : can.suggest ? ['suggesting', 'viewing'] : ['viewing'];
  $('doc-tools').hidden = !can.suggest;
  $('doc-mode').hidden = !can.suggest;
  for (const b of $('doc-mode').querySelectorAll('[data-mode]')) b.parentElement.hidden = !modes.includes(b.dataset.mode);
  setMode(modes.includes(chosen) ? chosen : modes[0]);
  if (!opened) {
    opened = true;
    if (can.edit && !location.hash) editor.focus();
    loadComments();
  }
  document.querySelector('[data-act="save"]').hidden = !can.edit;
  status(); draw(); drawTools();
}

const path = (slug) => slug.split('/').map(encodeURIComponent).join('/');

function status() {
  const { synced } = live;
  if (!opened && live.failures > 3 && $('problem').hidden) problem('This document can’t be opened for editing: the connection to the server keeps failing. ', el('a', { href: `/pages/${path(SLUG)}?raw=1`, textContent: 'Read the published version' }));
  const pending = editor.pending(), p = $('doc-status');
  const text = !opened ? '' : !synced ? (pending ? 'Offline · Keep this tab open' : 'Offline') : pending ? 'Saving…' : can.suggest ? 'Saved' : '';
  if (p.textContent !== text) p.textContent = text;
  p.classList.toggle('off', opened && !synced);
  p.title = !can.edit || version.base == null ? '' : version.unsaved
    ? `Kept as you type. v${version.base} is the latest version: the next is made a minute after the last edit, or when you press ${keyName('Mod-s')}.` : `v${version.base} has every edit. Suggestions wait outside it.`;
  $('doc-facts').textContent = [version.base && `v${version.base}`, meta && (meta.visibility === 'team' ? meta.team : meta.visibility), `${editor.words().toLocaleString()} words`].filter(Boolean).join(' · ');
}

// --- where this person is, for the others --------------------------------------------------
let caretTimer = null, lastCaret = '';
function caretSoon() {
  caretTimer ||= setTimeout(() => {
    caretTimer = null;
    const at = live.synced && can.suggest ? editor.caret() : null, text = JSON.stringify(at);
    if (text === lastCaret || !live.peers.size) return;
    lastCaret = text;
    live.presence(at);
  }, 120);
}

// --- modes and tools -----------------------------------------------------------------------
function setMode(mode) {
  const button = $('doc-mode').querySelector(`[data-mode="${mode}"]`), top = $('doc-mode').querySelector(':scope > button');
  for (const b of $('doc-mode').querySelectorAll('[data-mode]')) b.setAttribute('aria-checked', String(b === button));
  top.querySelector('svg').replaceWith(button.querySelector('svg').cloneNode(true));
  top.querySelector('span').textContent = button.querySelector('strong').textContent;
  top.setAttribute('aria-label', `Mode: ${button.querySelector('strong').textContent}`);
  document.body.dataset.mode = mode;
  if (draft && editor.mode !== mode) endComment();
  editor.setMode(mode);
  drawTools();
}
function drawTools() {
  const viewing = editor.mode === 'viewing', s = editor.state();
  for (const b of document.querySelectorAll('.doc-format [data-run]')) {
    const name = b.dataset.run;
    if (name in s) b.setAttribute('aria-pressed', String(s[name]));
    b.disabled = name === 'comment' ? !can.suggest : viewing || (name === 'undo' && !s.canUndo) || (name === 'redo' && !s.canRedo);
  }
  $('doc-block').value = s.block; $('doc-block').disabled = viewing;
  $('doc-table').hidden = !s.table || viewing;
  const top = can.suggest && !draft ? editor.selectionTop() : null, body = document.querySelector('.doc-body');
  $('doc-add').hidden = top == null;
  if (top != null) {
    const sheet = $('doc-sheet').getBoundingClientRect(), box = body.getBoundingClientRect();
    if (top < box.top || top > box.bottom) $('doc-add').hidden = true;
    else { $('doc-add').style.top = `${top - 6}px`; $('doc-add').style.left = `${Math.min(sheet.right - 18, innerWidth - 44)}px`; }
  }
}
for (const b of document.querySelectorAll('[data-key]')) b.title += ` (${keyName(b.dataset.key)})`;
// Keep the words selected while a tool is pressed.
$('doc-tools').addEventListener('mousedown', (e) => { if (e.target.closest('[data-run]')) e.preventDefault(); });
$('doc-add').addEventListener('mousedown', (e) => e.preventDefault());
$('doc-add').onclick = startComment;
$('doc-tools').addEventListener('click', (e) => {
  const name = e.target.closest('[data-run]')?.dataset.run;
  if (!name) return;
  if (name === 'link') linkDialog();
  else if (name === 'image') imageDialog();
  else if (name === 'comment') startComment();
  else editor.run(name);
});
$('doc-block').onchange = (e) => editor.run(e.target.value);
$('doc-table').onchange = (e) => { const name = e.target.value; e.target.value = ''; if (name) editor.run(name); };

/** A button and the menu under it: opens, closes, and takes the arrow keys. */
function menuOf(button, list) {
  const items = () => [...list.querySelectorAll('[role^="menuitem"]')].filter((i) => !i.hidden && !i.parentElement.hidden);
  const open = (on) => {
    list.hidden = !on; button.setAttribute('aria-expanded', String(on));
    if (on) (list.querySelector('[aria-checked="true"]') ?? items()[0])?.focus();
  };
  button.onclick = () => open(list.hidden);
  document.addEventListener('click', (e) => { if (!list.hidden && !button.parentElement.contains(e.target)) open(false); });
  list.addEventListener('click', (e) => { if (e.target.closest('[role^="menuitem"]')) open(false); });
  list.addEventListener('keydown', (e) => {
    const all = items(), at = all.indexOf(document.activeElement);
    const to = { ArrowDown: (at + 1) % all.length, ArrowUp: (at - 1 + all.length) % all.length, Home: 0, End: all.length - 1 }[e.key];
    if (e.key === 'Escape') { open(false); button.focus(); }
    else if (to != null) { e.preventDefault(); all[to]?.focus(); }
  });
}
menuOf($('page-menu-btn'), $('page-menu'));
for (const menu of document.querySelectorAll('.doc-menu')) menuOf(menu.querySelector('button'), menu.querySelector('ul'));
$('doc-mode').querySelector('ul').addEventListener('click', (e) => {
  const mode = e.target.closest('[data-mode]')?.dataset.mode;
  if (mode) { chosen = mode; setMode(mode); if (mode !== 'viewing') editor.focus(); }
});
$('doc-pending').querySelector('ul').addEventListener('click', async (e) => {
  const decision = e.target.closest('[data-all]')?.dataset.all, all = editor.suggestions();
  if (!decision || !all.length) return;
  const count = `${all.length} suggestion${all.length === 1 ? '' : 's'}`;
  if (await ask({ title: `${decision === 'accept' ? 'Accept' : 'Reject'} ${count}?`, points: [decision === 'accept' ? 'Every suggested change becomes part of the text.' : 'The text stays as it was before them.', 'Undo brings them back.'], action: decision === 'accept' ? 'Accept all' : 'Reject all' })) editor.decide(all.map((s) => s.id), decision);
});

// --- dialogs -------------------------------------------------------------------------------
/** A small form. Resolves to its fields, or null; `remove` adds a second way out. */
function form({ title, action, fields, remove, note }) {
  return new Promise((resolve) => {
    const inputs = fields.map((f) => el('input', { name: f.name, type: f.type ?? 'text', value: f.type === 'file' ? '' : f.value ?? '', placeholder: f.placeholder ?? '', accept: f.accept ?? '', autocomplete: 'off' }));
    const dialog = el('dialog', { className: 'move-dialog doc-dialog' }, el('form', { method: 'dialog' },
      el('div', { className: 'dialog-fields' }, el('h2', { id: 'doc-dialog-title', textContent: title }), ...fields.map((f, i) => el('label', {}, f.label, inputs[i])), note && el('p', { className: 'meta', textContent: note })),
      el('div', { className: 'move-buttons' }, remove && el('button', { value: 'remove', textContent: remove, formNoValidate: true }), el('button', { type: 'button', textContent: 'Cancel', onclick: () => dialog.close('') }),
        el('button', { type: 'submit', value: 'ok', className: 'primary', textContent: action }))));
    dialog.setAttribute('aria-labelledby', 'doc-dialog-title');
    // Enter in a field means the action, not Remove, which comes first.
    dialog.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches('input')) { e.preventDefault(); dialog.close('ok'); } });
    dialog.addEventListener('close', () => { dialog.remove(); resolve(dialog.returnValue ? { by: dialog.returnValue, ...Object.fromEntries(inputs.map((i) => [i.name, i.type === 'file' ? i.files[0] : i.value.trim()])) } : null); });
    document.body.append(dialog);
    dialog.showModal(); inputs[0].focus(); inputs[0].select?.();
  });
}
async function linkDialog() {
  if (editor.mode === 'viewing') return;
  const now = editor.link();
  const got = await form({ title: now.href ? 'Edit link' : 'Add a link', action: 'Apply', remove: now.href && 'Remove link', fields: [
    { name: 'href', label: 'Address', value: now.href, placeholder: 'https://… or a page’s name, like plan.md' }, ...(now.text || now.href ? [] : [{ name: 'text', label: 'Words to show' }])] });
  if (!got) { editor.focus(); return; }
  if (got.by === 'remove') { editor.setLink(''); return; }
  let href = got.href;
  if (!href) return;
  if (/^(?:www\.)|^[\w-]+(?:\.[\w-]+)*\.(?:com|org|net|io|dev|app|edu|gov|ai|co)(?:[/?#]|$)/i.test(href)) href = `https://${href}`;
  if (!safeUrl(href)) { say('That address can’t be used for a link'); return; }
  editor.setLink(safeUrl(href), got.text);
}
const IMAGE = /^image\/(png|jpe?g|gif|webp|avif)$/;
async function addImage(file, alt = '') {
  const ext = IMAGE.exec(file.type)?.[1].replace('jpeg', 'jpg');
  if (!ext) { say('Use a PNG, JPEG, GIF, WebP or AVIF image'); return; }
  const base = file.name.replace(/\.[^.]*$/, '').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'image';
  const name = `${base}-${crypto.getRandomValues(new Uint32Array(1))[0].toString(36)}.${ext}`;
  say('Uploading…');
  try { const saved = await json(`/api/assets/${encodeURIComponent(name)}`, { method: 'PUT', body: file }); editor.insertImage(saved.url, alt || base); say(''); } catch (e) { say(`Not uploaded: ${e.message}`); }
}
async function imageDialog() {
  const owner = !!meta?.can_move;
  const got = await form({ title: 'Add an image', action: 'Add', note: owner ? '' : 'Only the document’s owner can upload images to it.', fields: [
    ...(owner ? [{ name: 'file', label: 'From this device', type: 'file', accept: 'image/png,image/jpeg,image/gif,image/webp,image/avif' }] : []),
    { name: 'src', label: owner ? 'Or a web address' : 'Web address', placeholder: 'https://…' }, { name: 'alt', label: 'Describe it, for people who can’t see it' }] });
  if (!got) { editor.focus(); return; }
  if (got.file) await addImage(got.file, got.alt);
  else if (/^https?:\/\//i.test(got.src)) editor.insertImage(got.src, got.alt);
  else if (got.src) say('Use an address that starts with https://');
}
for (const [type, data] of [['paste', 'clipboardData'], ['drop', 'dataTransfer']]) {
  $('doc-sheet').addEventListener(type, (e) => {
    const file = [...e[data]?.files ?? []].find((f) => IMAGE.test(f.type));
    if (!file || (type === 'paste' && e[data].getData('text/html'))) return;
    e.preventDefault(); e.stopPropagation();
    if (editor.mode === 'viewing') return;
    if (meta?.can_move) addImage(file); else say('Only the document’s owner can upload images to it');
  }, true);
}

// --- the outline ---------------------------------------------------------------------------
let outlined = '';
function drawOutline() {
  const all = editor.headings().filter((h) => h.level <= 3), key = JSON.stringify(all);
  const title = editor.title() || (named ? meta?.title : '') || 'Untitled document';
  if (document.title !== title) { document.title = title; document.querySelector('.page-bar-title').textContent = title; }
  if (key === outlined) return;
  outlined = key;
  const top = Math.min(...all.map((h) => h.level));
  $('doc-outline').hidden = all.length < 2;
  $('doc-outline').replaceChildren(el('h2', { textContent: 'Outline' }), el('ul', {}, ...all.map((h) => el('li', { className: `l${h.level - top}` }, el('button', { type: 'button', textContent: h.text, onclick: () => editor.show(h.pos) })))));
}

// --- comments and suggestions beside the text ----------------------------------------------
let comments = [], draft = null, active = null, showResolved = false;
const cards = new Map(); // key -> { node, html key }
const typing = new Map(); // reply box text, by comment
const margin = $('doc-margin');
const writing = singleAction((pending) => margin.toggleAttribute('aria-busy', pending));

let loadingComments = false, again = false;
async function loadComments() {
  if (loadingComments) { again = true; return; }
  loadingComments = true;
  const mine = epoch;
  try {
    const all = await json(api('/comments'));
    if (mine !== epoch) return;
    comments = all.filter((c) => c.parent == null).map((c) => ({ ...c, replies: all.filter((r) => r.parent === c.id) }));
    editor.setComments(comments.filter((c) => !c.resolved_at));
    const linked = Number(/^#comment-(\d+)$/.exec(location.hash)?.[1]);
    if (linked && comments.some((c) => c.id === linked)) { if (comments.find((c) => c.id === linked).resolved_at) showResolved = true; history.replaceState(null, '', location.pathname + location.search); activate(`c${linked}`, true); }
    draw();
  } catch (e) { if (mine === epoch) say(`Comments could not be read: ${e.message}`); }
  finally { loadingComments = false; if (again) { again = false; loadComments(); } }
}
const change = (fn) => writing.run(async () => { try { await fn(); await loadComments(); return true; } catch (e) { say(e.message); return false; } });

function startComment() {
  if (!can.suggest) return;
  if (draft) { margin.querySelector('.draft textarea')?.focus(); return; }
  const anchor = editor.draftComment();
  if (!anchor) { say('Select the words to comment on first'); return; }
  draft = { ...anchor, text: '' };
  active = 'draft';
  margin.classList.add('open');
  draw();
  margin.querySelector('.draft textarea')?.focus({ preventScroll: true });
}
function endComment(id) { editor.endDraft(id); draft = null; active = id ? `c${id}` : null; editor.setActive(active); draw(); drawTools(); }

function activate(key, scroll = false) {
  active = key;
  editor.setActive(key);
  draw();
  if (!scroll || !key) return;
  const item = items().find((i) => i.key === key);
  if (item?.pos != null) editor.show(item.pos);
  cards.get(key)?.node.scrollIntoView({ block: 'nearest' });
}

const clip = (s, max = 220) => { const t = s.replace(/\s+/g, ' ').trim(); return t.length > max ? `${t.slice(0, max - 1)}…` : t; };
const FORMAT = { strong: 'bold', em: 'italic', strike: 'strikethrough', code: 'inline code', highlight: 'highlight', link: 'link' };
const BLOCK = (b) => (b?.type === 'heading' ? { 1: 'Title', 2: 'Heading', 3: 'Subheading' }[b.attrs?.level] ?? 'Small heading' : b?.type === 'paragraph' ? 'Normal text' : b?.type === 'code_block' ? 'Code' : 'Block');
/** What a suggestion does, in words. */
function summary(s) {
  const out = [], q = (text) => el('span', { className: 'words', textContent: `“${clip(text)}”` });
  const added = s.added.trim(), removed = s.removed.trim();
  const line = (verb, ...rest) => out.push(el('p', {}, el('strong', { textContent: `${verb} ` }), ...rest));
  if (added && removed) line('Replace', q(removed), el('strong', { textContent: ' with ' }), q(added));
  else if (added) line('Add', q(added));
  else if (removed) line('Delete', q(removed));
  else if (/\n/.test(s.added)) line('Add', 'a paragraph break');
  else if (s.added) line('Add', 'space');
  else if (s.removed) line('Delete', 'space');
  if (s.join && !removed) line('Join', 'with the paragraph above');
  if (s.block) line('Style', BLOCK(s.block.to));
  if (s.format.length) line('Format', `${s.format.map((f) => `${f[0] === '-' ? 'no ' : ''}${FORMAT[f.slice(1)] ?? f.slice(1)}`).join(', ')}: `, q(s.words));
  return out;
}

const ago = (seconds) => {
  const s = Date.now() / 1000 - seconds;
  return s < 60 ? 'Just now' : s < 3600 ? `${Math.floor(s / 60)} min ago` : s < 86400 ? `${Math.floor(s / 3600)} h ago` : when(seconds);
};
const head = (name, seconds, note) => el('div', { className: 'by' }, avatar(name), el('strong', { textContent: name }), el('time', { dateTime: new Date(seconds * 1000).toISOString(), title: when(seconds), textContent: ago(seconds) }), note && el('span', { className: 'tag', textContent: note }));
const act = (label, onclick, className = '') => el('button', { type: 'button', textContent: label, onclick, className });

/** The words of a new comment or reply: Enter alone starts a line, as in the text. */
function writer({ value, placeholder, action, submit, cancel, changed }) {
  const box = el('textarea', { value, placeholder, rows: 2, ariaLabel: placeholder });
  const go = act(action, async () => { const text = box.value.trim(); if (text && !writing.pending) { go.disabled = true; if (!await submit(text)) go.disabled = false; } }, 'primary');
  const size = () => { go.disabled = !box.value.trim(); box.style.height = 'auto'; box.style.height = `${Math.min(240, box.scrollHeight + 2)}px`; };
  box.oninput = () => { changed(box.value); size(); place(); };
  box.onkeydown = (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); go.click(); } else if (e.key === 'Escape') { e.stopPropagation(); cancel(); } };
  go.disabled = !value.trim();
  requestAnimationFrame(size);
  return [box, el('div', { className: 'acts' }, go, act('Cancel', cancel))];
}
const said = (c) => el('div', { className: 'said' }, head(c.author, c.created_at), el('p', { className: 'text', textContent: c.body }));

function commentCard(c, open) {
  const key = `c${c.id}`, node = el('article', { className: `card comment${c.resolved_at ? ' resolved' : ''}` });
  node.setAttribute('aria-label', `Comment by ${c.author}`);
  const lost = c.anchor?.quote && !c.resolved_at && !editor.comments().has(c.id);
  if (c.anchor?.quote && (lost || c.resolved_at)) node.append(el('blockquote', { textContent: clip(c.anchor.quote, 120) }));
  if (lost) node.append(el('p', { className: 'meta', textContent: 'These words are no longer in the document.' }));
  node.append(said(c), ...c.replies.map((r) => { const one = said(r); if (open && r.can_change) one.append(act('Delete', () => change(() => json(`/api/comments/${r.id}`, { method: 'DELETE' })), 'quiet')); return one; }));
  if (!open) { return node; }
  const acts = el('div', { className: 'acts' });
  if (c.can_change) acts.append(act(c.resolved_at ? 'Reopen' : 'Resolve', () => change(() => json(`/api/comments/${c.id}/resolve${c.resolved_at ? '?undo=1' : ''}`, { method: 'POST' }))),
    act('Delete', async () => { if (await ask({ title: 'Delete this comment?', points: [c.replies.length ? 'Its replies go with it.' : 'It can’t be brought back.'], action: 'Delete' })) change(() => json(`/api/comments/${c.id}`, { method: 'DELETE' })); }));
  if (can.suggest && !c.resolved_at) {
    node.append(el('div', { className: 'reply' }, ...writer({
      value: typing.get(key) ?? '', placeholder: 'Reply', action: 'Reply', changed: (t) => typing.set(key, t), cancel: () => { typing.delete(key); activate(null); },
      submit: (body) => change(async () => { await json(api('/comments'), { method: 'POST', body: JSON.stringify({ body, parent: c.id }) }); typing.delete(key); }),
    })));
  }
  if (acts.childNodes.length) node.append(acts);
  return node;
}
function suggestionCard(s) {
  const name = people[s.by] ?? 'Someone', mine = s.by === user;
  const node = el('article', { className: 'card suggestion', data: { s: `${s.by}.` } }, head(name, s.at / 1000), el('div', { className: 'what' }, ...summary(s)));
  node.setAttribute('aria-label', `Suggestion by ${name}`);
  if (can.edit) node.append(el('div', { className: 'acts' }, act('Accept', () => editor.decide([s.id], 'accept'), 'primary'), act('Reject', () => editor.decide([s.id], 'reject'))));
  else if (mine) node.append(el('div', { className: 'acts' }, act('Withdraw', () => editor.decide([s.id], 'reject'))));
  return node;
}

/** Everything beside the text, in the order of the text; what has no place comes last. */
function items() {
  const at = editor.comments(), out = [];
  if (draft) out.push({ key: 'draft', pos: editor.draftAt() ?? draft.from, sig: 'draft', make: () => el('article', { className: 'card comment draft', ariaLabel: 'New comment' }, el('blockquote', { textContent: clip(draft.quote, 120) }), ...writer({
    value: draft.text, placeholder: 'Comment', action: 'Comment', changed: (t) => { draft.text = t; }, cancel: () => { endComment(); editor.focus(); },
    submit: (body) => change(async () => { const { quote, prefix, suffix } = draft; const made = await json(api('/comments'), { method: 'POST', body: JSON.stringify({ body, anchor: { quote, prefix, suffix } }) }); endComment(made.id); }),
  })) });
  for (const s of editor.suggestions()) out.push({ key: `s${s.id}`, pos: s.from, sig: JSON.stringify([s.added, s.removed, s.format, s.words, s.block, s.join, people[s.by], can.edit]), make: () => suggestionCard(s) });
  for (const c of comments) {
    if (c.resolved_at && !showResolved) continue;
    const key = `c${c.id}`, pos = c.resolved_at ? null : at.get(c.id)?.from ?? null;
    out.push({ key, pos, sig: JSON.stringify([c, active === key, pos == null, can.suggest]), make: () => commentCard(c, active === key) });
  }
  return out.sort((a, b) => (a.pos ?? Infinity) - (b.pos ?? Infinity) || 0);
}

let shown = [];
function draw() {
  drawOutline(); status();
  shown = items();
  if (active && active !== 'draft' && !shown.some((i) => i.key === active)) { active = null; editor.setActive(null); }
  const keep = new Set(shown.map((i) => i.key));
  for (const [key, card] of cards) if (!keep.has(key)) { card.node.remove(); cards.delete(key); }
  let before = null;
  for (const i of shown) {
    let card = cards.get(i.key);
    if (card?.sig !== i.sig) {
      const node = i.make(), focus = card?.node.contains(document.activeElement) && document.activeElement.matches('textarea');
      node.dataset.card = i.key; node.tabIndex = -1;
      if (card) card.node.replaceWith(node);
      cards.set(i.key, card = { node, sig: i.sig });
      if (focus) node.querySelector('textarea')?.focus({ preventScroll: true });
    }
    card.node.classList.toggle('active', i.key === active);
    if ((before ? before.nextSibling : margin.firstChild) !== card.node) { if (before) before.after(card.node); else margin.prepend(card.node); }
    before = card.node;
  }
  const waiting = shown.filter((i) => i.key[0] === 's').length, open = comments.filter((c) => !c.resolved_at).length, done = comments.length - open;
  $('doc-pending').hidden = !waiting || !can.edit;
  $('doc-pending').querySelector('button span').textContent = `${waiting} suggestion${waiting === 1 ? '' : 's'}`;
  let foot = margin.querySelector('.resolved-toggle');
  if (!done) foot?.remove();
  else {
    foot ??= el('button', { type: 'button', className: 'resolved-toggle', onclick: () => { showResolved = !showResolved; draw(); } });
    foot.textContent = showResolved ? 'Hide resolved comments' : `Show ${done} resolved comment${done === 1 ? '' : 's'}`;
    margin.append(foot);
  }
  document.body.classList.toggle('has-notes', !!shown.length || !!done);
  $('doc-notes').hidden = !shown.length && !done;
  $('doc-notes').querySelector('span').textContent = String(shown.length);
  $('doc-notes').setAttribute('aria-label', `Comments and suggestions: ${shown.length}`);
  place();
}
const narrow = matchMedia('(max-width: 1100px)');
/** Put each card beside its words. The active one gets its place; the others make room. */
function place() {
  const nodes = [...margin.children];
  if (narrow.matches) { for (const n of nodes) n.style.top = ''; margin.style.height = ''; return; }
  const origin = margin.getBoundingClientRect().top, gap = 10;
  const want = shown.map((i) => ({ node: cards.get(i.key).node, top: i.pos == null ? 0 : editor.top(i.pos) - origin - 8, key: i.key })).map((w) => ({ ...w, height: w.node.offsetHeight }));
  let end = 0;
  for (const w of want) { w.y = Math.max(end, w.top); end = w.y + w.height + gap; }
  const at = want.findIndex((w) => w.key === active);
  if (at >= 0) {
    want[at].y = Math.max(0, want[at].top);
    for (let i = at - 1; i >= 0; i--) want[i].y = Math.min(want[i].y, want[i + 1].y - gap - want[i].height);
    // Cards pushed off the top come back down, and push the rest with them.
    const over = Math.min(0, want[0].y);
    if (over) for (const w of want.slice(0, at + 1)) w.y -= over;
    end = want[at].y + want[at].height + gap;
    for (const w of want.slice(at + 1)) { w.y = Math.max(end, w.top); end = w.y + w.height + gap; }
  }
  for (const w of want) w.node.style.top = `${w.y}px`;
  const foot = margin.querySelector('.resolved-toggle');
  if (foot) { foot.style.top = `${end}px`; end += foot.offsetHeight; }
  margin.style.height = `${end}px`;
}
new ResizeObserver(() => { place(); drawTools(); }).observe($('doc-sheet'));
document.querySelector('.doc-body').addEventListener('scroll', () => { if (!$('doc-add').hidden || editor.state().selected) toolsSoon(); }, { passive: true });
document.fonts?.ready.then(place);
setInterval(() => { for (const t of margin.querySelectorAll('time')) t.textContent = ago(Date.parse(t.dateTime) / 1000); }, 30000);

margin.addEventListener('click', (e) => {
  const card = e.target.closest('[data-card]');
  if (!card || e.target.closest('button, textarea, a') || String(getSelection())) return;
  if (card.dataset.card !== 'draft') activate(card.dataset.card, true);
});
margin.addEventListener('focusin', (e) => { const key = e.target.closest('[data-card]')?.dataset.card; if (key && key !== active && key !== 'draft' && e.target.matches('textarea')) activate(key); });
// The words lead to their card, too.
$('doc-sheet').addEventListener('click', (e) => {
  const s = e.target.closest('[data-s]'), c = e.target.closest('[data-comment]');
  const key = s && editor.mode !== 'viewing' ? `s${s.dataset.s}` : c ? `c${c.dataset.comment}` : null;
  if (key === active || active === 'draft') return;
  activate(key);
  if (key && narrow.matches && c) { margin.classList.add('open'); cards.get(key)?.node.scrollIntoView({ block: 'nearest' }); }
});
$('doc-notes').onclick = () => { const on = margin.classList.toggle('open'); $('doc-notes').setAttribute('aria-expanded', String(on)); };

// --- the document's menu -------------------------------------------------------------------
async function copyLink(page = meta) {
  const url = linkToSend(page ?? { visibility: 'public', url: `/pages/${path(SLUG)}` });
  try { await navigator.clipboard.writeText(url); say('Link copied'); return true; } catch { prompt('Copy this link', url); return false; }
}
const ACTIONS = {
  copy: () => copyLink(),
  share: async () => (await import('./share.js')).openShare({ slug: meta?.slug ?? SLUG, title: document.title, version: version.base ?? meta?.latest_version, api: json, copy: copyLink, changed: describe }),
  save: async () => { const got = await form({ title: 'Save a version', action: 'Save', note: 'Versions are also made as you go. Name one to find it later. Suggestions still waiting are not part of it.', fields: [{ name: 'note', label: 'What changed (optional)' }] }); if (got) saveNow(got.note); },
  download() {
    const go = async () => { const r = await auth.request(api(`/versions/${meta.latest_version}`)); if (!r.ok) throw new Error(r.statusText); return r.blob(); };
    return describe().then(go).then((blob) => { const url = URL.createObjectURL(blob); el('a', { href: url, download: (meta.slug.split('/').at(-1)) }).click(); setTimeout(() => URL.revokeObjectURL(url), 10000); });
  },
  print: () => print(),
  move: () => openMove([meta.slug], (out) => { location.href = editingAddress(out[0].slug, 'document'); }),
  async trash() {
    if (!await ask({ title: `Move “${document.title}” to the trash?`, points: ['You can restore it from there.'], action: 'Move to trash' })) return;
    const page = await json(api(), { method: 'DELETE' });
    try { sessionStorage.setItem('last-trash', JSON.stringify([page.slug, page.updated_at])); } catch { /* Restore is still available */ }
    location.replace('/account/trash');
  },
};
function saveNow(note = '') {
  if (!can.edit) return;
  if (!version.unsaved && !editor.pending()) { say(`v${version.base} already has every edit`); return; }
  if (live.synced) live.save(note); else say('Offline: save again when the connection is back');
}
document.addEventListener('click', async (e) => {
  const run = ACTIONS[e.target.closest('[data-act]')?.dataset.act];
  if (run) try { await run(); } catch (err) { say(err.message); }
});
addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') { e.preventDefault(); saveNow(); }
  else if (e.key === 'Escape' && margin.classList.contains('open') && narrow.matches && !document.querySelector('dialog[open]')) $('doc-notes').click();
});
addEventListener('beforeunload', (e) => { if (editor.pending()) { e.preventDefault(); e.returnValue = true; } });

async function describe() {
  meta = await json(`/api/artifacts/${encodeURIComponent(SLUG)}?summary=1`);
  for (const name of ['move', 'trash']) document.querySelector(`[data-act="${name}"]`).hidden = !meta.can_move;
  document.querySelector('[data-owner]').hidden = !meta.can_move;
  status();
}

/** Open it as whoever is signed in now, forgetting what anyone before could see. */
async function load() {
  const mine = ++epoch;
  problem(); live.close();
  meta = null; opened = false; can = { edit: false, suggest: false }; comments = []; draft = null; active = null; people = {};
  editor.setComments([]); editor.setMode('viewing'); editor.read({ type: 'doc', content: [{ type: 'paragraph' }] });
  $('doc-tools').hidden = true; $('signin').hidden = true;
  try {
    await describe();
    if (mine !== epoch) return;
    if (meta.kind !== 'document' || meta.synced || meta.state !== 'active') { location.replace(meta.kind === 'document' ? `/review/${path(meta.slug)}` : meta.url); return; }
    live.open(SLUG);
  } catch (e) {
    if (mine !== epoch) return;
    if (e.status === 404 || e.status === 401 || e.status === 403) {
      document.title = 'Document'; document.querySelector('.page-bar-title').textContent = 'Document';
      problem(auth.signedIn ? 'There is no such document, or this account can’t open it.' : 'There is no such document, or you need to sign in to open it.');
      $('signin').hidden = auth.signedIn || 'sso' in document.body.dataset; $('signin').open = true;
    } else { problem(`This document could not be opened: ${e.message}. `, act('Try again', load)); }
  }
}
$('save-token').onclick = () => { auth.save($('tok').value); $('tok').value = ''; };
auth.subscribe(load);
load();
