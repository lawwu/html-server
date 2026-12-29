// A document in its editor (/pages/<name> in a tab, or /review/<name>?doc=1): its modes and
// tools, and the comments and suggestions beside the text. The text itself is
// public/document-editor.js, built from src/document-editor.js, and the page around it
// public/live-editor.js. The server decides what each person may do (src/live-documents.js).
import { singleAction } from './async-state.js';
import { createEditor, keyName, safeUrl } from './document-editor.js';
import { ask } from './ask.js';
import { when } from './comments.js';
import { $, avatar, colorOf, el, form, liveEditor, saveFile } from './live-editor.js';

const page = liveEditor('document');
const { auth, api, json, say } = page;
const named = !!document.title && document.title !== 'Document';
let chosen = null; // the mode someone picked, kept while they may use it

// --- people ------------------------------------------------------------------------------
let people = {}; // user id -> name
const palette = document.head.appendChild(el('style'));
/** Each person's suggestions in their colour: a mark's id starts with whose it is. */
function meet(more) {
  const before = Object.keys(people).length;
  people = { ...people, ...more };
  if (Object.keys(people).length === before) return;
  palette.textContent = Object.entries(people).filter(([id]) => /^\d+$/.test(id)).map(([id, name]) => `[data-s^="${id}."]{--who:${colorOf(name)}}`).join('\n');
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
  send: page.changed,
  changed({ doc, selection }) { if (doc) drawSoon(); if (selection) { toolsSoon(); caretSoon(); } },
});

let frame = 0, toolFrame = 0;
const drawSoon = () => { frame ||= requestAnimationFrame(() => { frame = 0; draw(); }); };
const toolsSoon = () => { toolFrame ||= requestAnimationFrame(() => { toolFrame = 0; drawTools(); }); };

// --- the connection ----------------------------------------------------------------------
const content = {
  pending: () => editor.pending(),
  settled: () => (page.can.suggest ? 'Saved' : ''),
  size: () => `${editor.words().toLocaleString()} words`,
  saveKey: keyName('Mod-s'), apart: 'Suggestions wait outside it.',
  saveNote: 'Versions are also made as you go. Name one to find it later. Suggestions still waiting are not part of it.',
  allowed, people: meet, comments: () => loadComments(),
  lost: (why) => page.keep(why, editor.pendingText().trim()),
  peers() { lastCaret = ''; caretSoon(); },
  presence(id, peer, at) {
    const ok = peer && Number.isSafeInteger(at?.a) && Number.isSafeInteger(at?.h) && at.a >= 0 && at.h >= 0;
    editor.setCaret(id, ok ? { from: at.a, to: at.h, name: peer.name, color: colorOf(peer.name) } : null);
  },
  saved() { for (const again of waitingPictures.splice(0)) again(); },
  forget() {
    comments = []; draft = null; active = null; people = {};
    editor.setComments([]); editor.setMode('viewing'); editor.read({ type: 'doc', content: [{ type: 'paragraph' }] });
  },
};

function allowed(first) {
  const { can } = page;
  const modes = can.edit ? ['editing', 'suggesting', 'viewing'] : can.suggest ? ['suggesting', 'viewing'] : ['viewing'];
  $('doc-tools').hidden = !can.suggest;
  $('doc-mode').hidden = !can.suggest;
  for (const b of $('doc-mode').querySelectorAll('[data-mode]')) b.parentElement.hidden = !modes.includes(b.dataset.mode);
  setMode(modes.includes(chosen) ? chosen : modes[0]);
  if (first) {
    if (can.edit && !location.hash) editor.focus();
    loadComments();
  }
  draw(); drawTools();
}

// --- where this person is, for the others --------------------------------------------------
let caretTimer = null, lastCaret = '';
function caretSoon() {
  caretTimer ||= setTimeout(() => {
    caretTimer = null;
    const at = page.synced && page.can.suggest ? editor.caret() : null, text = JSON.stringify(at);
    if (text === lastCaret || !page.peers.size) return;
    lastCaret = text;
    page.presence(at);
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
    b.disabled = name === 'comment' ? !page.can.suggest : viewing || (name === 'undo' && !s.canUndo) || (name === 'redo' && !s.canRedo);
  }
  $('doc-block').value = s.block; $('doc-block').disabled = viewing;
  $('doc-table').hidden = !s.table || viewing;
  const top = page.can.suggest && !draft ? editor.selectionTop() : null, body = document.querySelector('.doc-body');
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
  const owner = !!page.meta?.can_move;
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
    if (page.meta?.can_move) addImage(file); else say('Only the document’s owner can upload images to it');
  }, true);
}

// --- the outline ---------------------------------------------------------------------------
let outlined = '';
function drawOutline() {
  const all = editor.headings().filter((h) => h.level <= 3), key = JSON.stringify(all);
  const title = editor.title() || (named ? page.meta?.title : '') || 'Untitled document';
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
  const mine = page.visit;
  try {
    const all = await json(api('/comments'));
    if (mine !== page.visit) return;
    comments = all.filter((c) => c.parent == null).map((c) => ({ ...c, replies: all.filter((r) => r.parent === c.id) }));
    editor.setComments(comments.filter((c) => !c.resolved_at));
    const linked = Number(/^#comment-(\d+)$/.exec(location.hash)?.[1]);
    if (linked && comments.some((c) => c.id === linked)) { if (comments.find((c) => c.id === linked).resolved_at) showResolved = true; history.replaceState(null, '', location.pathname + location.search); activate(`c${linked}`, true); }
    draw();
  } catch (e) { if (mine === page.visit) say(`Comments could not be read: ${e.message}`); }
  finally { loadingComments = false; if (again) { again = false; loadComments(); } }
}
const change = (fn) => writing.run(async () => { try { await fn(); await loadComments(); return true; } catch (e) { say(e.message); return false; } });

function startComment() {
  if (!page.can.suggest) return;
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
  if (page.can.suggest && !c.resolved_at) {
    node.append(el('div', { className: 'reply' }, ...writer({
      value: typing.get(key) ?? '', placeholder: 'Reply', action: 'Reply', changed: (t) => typing.set(key, t), cancel: () => { typing.delete(key); activate(null); },
      submit: (body) => change(async () => { await json(api('/comments'), { method: 'POST', body: JSON.stringify({ body, parent: c.id }) }); typing.delete(key); }),
    })));
  }
  if (acts.childNodes.length) node.append(acts);
  return node;
}
function suggestionCard(s) {
  const name = people[s.by] ?? 'Someone', mine = s.by === page.user;
  const node = el('article', { className: 'card suggestion', data: { s: `${s.by}.` } }, head(name, s.at / 1000), el('div', { className: 'what' }, ...summary(s)));
  node.setAttribute('aria-label', `Suggestion by ${name}`);
  if (page.can.edit) node.append(el('div', { className: 'acts' }, act('Accept', () => editor.decide([s.id], 'accept'), 'primary'), act('Reject', () => editor.decide([s.id], 'reject'))));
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
  for (const s of editor.suggestions()) out.push({ key: `s${s.id}`, pos: s.from, sig: JSON.stringify([s.added, s.removed, s.format, s.words, s.block, s.join, people[s.by], page.can.edit]), make: () => suggestionCard(s) });
  for (const c of comments) {
    if (c.resolved_at && !showResolved) continue;
    const key = `c${c.id}`, pos = c.resolved_at ? null : at.get(c.id)?.from ?? null;
    out.push({ key, pos, sig: JSON.stringify([c, active === key, pos == null, page.can.suggest]), make: () => commentCard(c, active === key) });
  }
  return out.sort((a, b) => (a.pos ?? Infinity) - (b.pos ?? Infinity) || 0);
}

let shown = [];
function draw() {
  drawOutline(); page.status();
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
  $('doc-pending').hidden = !waiting || !page.can.edit;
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
const actions = {
  async download() {
    await page.describe();
    const r = await auth.request(api(`/versions/${page.meta.latest_version}`));
    if (!r.ok) throw new Error(r.statusText);
    saveFile(await r.blob(), page.meta.slug.split('/').at(-1));
  },
  print: () => print(),
};
addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') { e.preventDefault(); page.save(); }
  else if (e.key === 'Escape' && margin.classList.contains('open') && narrow.matches && !document.querySelector('dialog[open]')) $('doc-notes').click();
});
page.start({ editor, content, actions });
