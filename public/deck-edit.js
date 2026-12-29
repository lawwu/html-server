// The slide editor (/review/<name>?edit=deck): type on the slide itself, and add, reorder and
// delete slides beside it. A trusted site page. The deck is a typed page's content
// (types/slides.json); saving publishes it as the page's next version, through the same API
// an agent uses. Slides are drawn by the deck's own code (slide-draw.js, slide.css) inside
// shadow roots, so the site's styles don't touch them.
import { drawSlide, deckSlides, okImage } from './slide-draw.js';
import { cleanDeck, getPath, setPath, typedCell } from './deck-model.js';
import { noteDrafts } from './note-drafts.js';
import { openingAddress } from './page-address.js';
import { browserSignIn } from './signin.js';
import { latestRequest, singleAction } from './async-state.js';

const auth = browserSignIn(), SLUG = document.body.dataset.slug;
const API = `/api/artifacts/${encodeURIComponent(SLUG)}`;
const $ = (id) => document.getElementById(id);
const loading = latestRequest();
const saving = singleAction(sync);
let meta = null, drafts = null, deck = null, base = null, original = '';
let at = 0, selected = '', editable = false;
let undo = [], redo = [], typedAt = 0;

// --- drawing ----------------------------------------------------------------------------
const styles = new CSSStyleSheet(), editing = new CSSStyleSheet();
editing.replaceSync(`
  :host { display: block; position: relative; overflow: hidden; }
  [data-path] { outline: 2px solid transparent; outline-offset: 6px; border-radius: 3px; min-width: 1ch; }
  .can-edit [data-path] { cursor: text; }
  .can-edit [data-path]:hover { outline-color: var(--line); }
  .can-edit [data-path]:focus { outline-color: var(--accent); }
  .can-edit [data-path]:empty::before { content: attr(data-hint); color: var(--mute); opacity: .75; }
  .can-edit :is(th, td)[data-path] { outline-offset: -3px; }
  .can-edit img { cursor: pointer; } .can-edit img:focus { outline: 3px solid var(--accent); outline-offset: 4px; }`);
const ready = fetch('/_static/slide.css').then((r) => r.text()).then((css) => styles.replace(css));
const surface = (host) => { const root = host.attachShadow({ mode: 'open' }); root.adoptedStyleSheets = [styles, editing]; return root; };
const stage = surface($('deck-stage'));

const HINTS = { kicker: 'Label', title: 'Title', subtitle: 'Subtitle', text: 'Text', stat: '42%', quote: 'Quote', source: 'Who said it', code: 'Code', author: 'Author', date: 'Date', caption: 'Caption', bullets: 'Point' };
const hintFor = (path) => { const parts = path.split('.'); return HINTS[parts.at(-1)] ?? HINTS[parts.at(-2)] ?? ''; };
const labelFor = (path) => {
  const parts = path.split('.').map((p) => (/^\d+$/.test(p) ? String(Number(p) + 1) : p === 'kicker' ? 'label' : p === 'stat' ? 'big number' : p));
  return parts.join(' ').replace(/^\w/, (c) => c.toUpperCase());
};

const slides = () => deckSlides(deck);
const slide = () => (at === 0 ? deck : deck.slides[at - 1]); // the title slide is the deck's own title, subtitle, author and date

function drawInto(root, i, editableSlide) {
  const all = slides(), section = drawSlide(all[i], i, all.length, { editing: editableSlide });
  section.classList.add('on');
  section.classList.toggle('can-edit', editableSlide);
  root.replaceChildren(section);
  return section;
}

function drawStage() {
  const section = drawInto(stage, at, editable);
  if (editable) {
    for (const el of section.querySelectorAll('[data-path]')) {
      el.contentEditable = 'plaintext-only';
      if (el.contentEditable !== 'plaintext-only') el.contentEditable = 'true';
      el.dataset.hint = hintFor(el.dataset.path);
      // A heading, bullet or cell already says what it is, and stays one.
      if (/^(P|SPAN|PRE)$/.test(el.tagName)) { el.setAttribute('role', 'textbox'); el.setAttribute('aria-label', labelFor(el.dataset.path)); if (/^(text|code)$/.test(el.dataset.path)) el.setAttribute('aria-multiline', 'true'); }
    }
    const img = section.querySelector('img');
    if (img) { img.tabIndex = 0; img.dataset.image = ''; }
  }
  fit();
}
function fit() {
  const r = $('deck-stage').getBoundingClientRect();
  $('deck-stage').style.setProperty('--scale', String(Math.max(.1, Math.min((r.width - 32) / 1280, (r.height - 32) / 720))));
  overflow();
}
function overflow() {
  const section = stage.querySelector('.slide');
  $('deck-overflow').hidden = !section || section.scrollHeight <= section.clientHeight + 1;
}
new ResizeObserver(fit).observe($('deck-stage'));

const thumbs = [];
function drawThumbs() {
  const list = $('deck-thumbs'), all = slides();
  while (thumbs.length > all.length) thumbs.pop().item.remove();
  while (thumbs.length < all.length) {
    const item = document.createElement('li'), button = document.createElement('button'), number = document.createElement('span'), host = document.createElement('span');
    button.type = 'button'; button.className = 'deck-thumb'; number.className = 'deck-n'; host.className = 'deck-mini'; host.setAttribute('aria-hidden', 'true');
    // The picture lies beside the button, which covers it: its words aren't the button's name.
    button.append(number); item.append(host, button); list.append(item);
    thumbs.push({ item, button, number, root: surface(host) });
  }
  all.forEach((_, i) => drawThumb(i));
  markThumb();
}
function drawThumb(i) {
  const t = thumbs[i], s = slides()[i];
  drawInto(t.root, i, false);
  t.number.textContent = String(i + 1);
  t.button.setAttribute('aria-label', `${i + 1}${s.title ? `: ${s.title}` : ''}`);
  t.item.draggable = editable && i > 0;
}
function markThumb() {
  thumbs.forEach((t, i) => { t.button.tabIndex = i === at ? 0 : -1; if (i === at) t.button.setAttribute('aria-current', 'true'); else t.button.removeAttribute('aria-current'); });
  thumbs[at]?.item.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
let thumbTimer;
const thumbSoon = () => { clearTimeout(thumbTimer); const i = at; thumbTimer = setTimeout(() => { if (thumbs[i]) drawThumb(i); }, 150); };

// --- what can be done to the slide shown ----------------------------------------------------
const BLOCKS = [
  ['kicker', 'Label', () => ''], ['title', 'Title', () => ''], ['subtitle', 'Subtitle', () => ''], ['text', 'Text', () => ''],
  ['bullets', 'Bullets', () => ['']], ['columns', 'Columns', () => [{ title: '', bullets: [''] }, { title: '', bullets: [''] }]],
  ['table', 'Table', () => ({ columns: ['', ''], rows: [['', ''], ['', '']] })], ['stat', 'Big number', () => ''],
  ['quote', 'Quote', () => ''], ['source', 'Source', () => ''], ['code', 'Code', () => ''], ['image', 'Image', null],
];
const TITLE_BLOCKS = [['subtitle', 'Subtitle', () => ''], ['author', 'Author', () => ''], ['date', 'Date', () => '']];
const NAMES = Object.fromEntries([...BLOCKS, ...TITLE_BLOCKS].map(([key, name]) => [key, name]));
const LAYOUTS = {
  bullets: () => ({ title: '', bullets: [''] }), text: () => ({ title: '', text: '' }),
  columns: () => ({ title: '', columns: [{ title: '', bullets: [''] }, { title: '', bullets: [''] }] }),
  table: () => ({ title: '', table: { columns: ['', ''], rows: [['', ''], ['', '']] } }),
  stat: () => ({ stat: '', title: '', text: '' }), quote: () => ({ quote: '', source: '' }), section: () => ({ kicker: '', title: '' }),
};

const tool = (label, run, { danger, name } = {}) => {
  const b = document.createElement('button');
  b.type = 'button'; b.textContent = label; b.onclick = run;
  if (name) b.setAttribute('aria-label', name);
  if (danger) b.className = 'danger';
  return b;
};
function drawTools() {
  const s = slide(), add = $('deck-add-parts'), part = $('deck-part');
  add.replaceChildren(...(at === 0 ? TITLE_BLOCKS : BLOCKS).filter(([key]) => s[key] === undefined)
    .map(([key, name, make]) => tool(name, () => (key === 'image' ? pickImage() : addBlock(key, make())), { name: `Add ${name.toLowerCase()}` })));
  const keys = selected.split('.'), top = keys[0], tools = [];
  if (selected && s[top] !== undefined) {
    if (top === 'columns') {
      const k = Number(keys[1]), c = s.columns[k];
      for (const [key, name, make] of [['title', 'heading', () => ''], ['text', 'text', () => ''], ['bullets', 'bullets', () => ['']]]) {
        if (c[key] === undefined) tools.push(tool(`+ ${name}`, () => change(() => { c[key] = make(); }, `columns.${k}.${key}${key === 'bullets' ? '.0' : ''}`)));
      }
      if (keys[2]) tools.push(tool(`Remove ${keys[2] === 'title' ? 'heading' : keys[2]}`, () => change(() => { delete c[keys[2]]; }), { danger: true }));
      if (s.columns.length < 3) tools.push(tool('+ Column', () => change(() => s.columns.push({ title: '', bullets: [''] }), `columns.${s.columns.length}.title`)));
      if (s.columns.length > 2) tools.push(tool('Remove column', () => change(() => s.columns.splice(k, 1)), { danger: true }));
    }
    if (top === 'table') {
      const t = s.table, inRows = keys[1] === 'rows', row = inRows ? Number(keys[2]) : -1, col = Number(keys.at(-1));
      if (t.rows.length < 12) tools.push(tool('+ Row', () => change(() => t.rows.splice(row + 1, 0, t.columns.map(() => '')), `table.rows.${row + 1}.${col}`)));
      if (t.columns.length < 8) tools.push(tool('+ Column', () => change(() => { t.columns.splice(col + 1, 0, ''); t.rows.forEach((r) => { while (r.length <= col) r.push(''); r.splice(col + 1, 0, ''); }); }, `table.columns.${col + 1}`)));
      if (inRows && t.rows.length > 1) tools.push(tool('Delete row', () => change(() => t.rows.splice(row, 1)), { danger: true }));
      if (t.columns.length > 1) tools.push(tool('Delete column', () => change(() => { t.columns.splice(col, 1); t.rows.forEach((r) => r.splice(col, 1)); }), { danger: true }));
    }
    if (top === 'image') {
      tools.push(tool('Replace image', pickImage));
      if (s.image.caption === undefined) tools.push(tool('+ Caption', () => change(() => { s.image.caption = ''; }, 'image.caption')));
    }
    if (!(at === 0 && top === 'title')) tools.push(tool(`Remove ${NAMES[top].toLowerCase()}`, () => change(() => { delete s[top]; }), { danger: true }));
  }
  part.replaceChildren(...tools);
  const image = s.image;
  $('deck-alt').hidden = !image;
  if (image && document.activeElement !== $('deck-alt-text')) $('deck-alt-text').value = image.alt;
  $('deck-notes-box').hidden = at === 0;
  if (document.activeElement !== $('deck-notes')) $('deck-notes').value = at === 0 ? '' : s.notes ?? '';
  $('deck-notes').readOnly = !editable;
  $('deck-tools').hidden = !editable;
}

/** Everything again, from the deck. `focus`: the part to go on typing in. */
function draw(focus) {
  at = Math.max(0, Math.min(slides().length - 1, at));
  drawStage(); drawThumbs();
  selected = '';
  drawTools();
  if (focus) focusPart(focus);
  sync();
}
function focusPart(path, end = true) {
  const el = stage.querySelector(`[data-path="${path}"]`);
  if (!el) return;
  el.focus();
  const range = document.createRange(); range.selectNodeContents(el); range.collapse(!end);
  // A selection inside a shadow root is the root's own in Chromium, the document's elsewhere.
  try { const sel = stage.getSelection?.() ?? getSelection(); sel.removeAllRanges(); sel.addRange(range); } catch { /* focus alone will do */ }
}
function go(i, { focusThumb = false } = {}) {
  at = Math.max(0, Math.min(slides().length - 1, i));
  selected = '';
  drawStage(); markThumb(); drawTools(); sync();
  if (focusThumb) thumbs[at].button.focus();
}

// --- changes, and taking them back ------------------------------------------------------------
const snapshot = () => ({ deck: JSON.stringify(deck), at });
function remember() { undo.push(snapshot()); if (undo.length > 60) undo.shift(); redo = []; typedAt = 0; }
function change(fn, focus) { remember(); fn(); draw(focus); changed(); }
/** Typing: one step back for a run of it, not for every letter. */
function typing(fn) {
  const now = Date.now();
  if (now - typedAt > 1000) remember();
  typedAt = now;
  fn(); thumbSoon(); changed();
}
function step(from, to) {
  const back = from.pop();
  if (!back) return;
  to.push(snapshot());
  deck = JSON.parse(back.deck); at = back.at; typedAt = 0;
  draw(); changed();
}
const dirty = () => editable && !!deck && JSON.stringify(deck) !== original;
let draftTimer;
function changed() {
  say(dirty() ? 'Unsaved changes' : `v${base}`); sync();
  clearTimeout(draftTimer);
  draftTimer = setTimeout(keepDraft, 300);
}
function keepDraft() {
  if (drafts && !drafts.classic(dirty() ? { base, text: JSON.stringify(deck) } : null)) say('Too large to keep a copy here · Save before you leave');
}
function sync() {
  const n = deck ? slides().length : 0;
  $('save').disabled = saving.pending || !dirty();
  $('deck-undo').disabled = !undo.length; $('deck-redo').disabled = !redo.length;
  $('deck-duplicate').disabled = $('deck-delete').disabled = !editable || at === 0;
  $('deck-delete').disabled ||= n <= 2; // a deck keeps one slide besides its title
  $('deck-up').disabled = !editable || at < 2;
  $('deck-down').disabled = !editable || at === 0 || at >= n - 1;
  $('deck-count').textContent = deck ? `Slide ${at + 1} of ${n}` : '';
}
const say = (text) => { $('status').textContent = text; };
function problem(text, ...actions) {
  const p = $('problem');
  p.hidden = !text;
  p.replaceChildren(text, ...actions.flatMap((a) => [' ', a]));
}

const addBlock = (key, value) => change(() => { slide()[key] = value; }, { bullets: 'bullets.0', columns: 'columns.0.title', table: 'table.columns.0' }[key] ?? key);
const addSlide = (made) => { change(() => { deck.slides.splice(at, 0, made); at += 1; }); const first = stage.querySelector('[data-path]'); if (first) focusPart(first.dataset.path); };
function move(from, to) {
  if (from < 1 || to < 1 || from === to || to >= slides().length) return;
  change(() => { const [s] = deck.slides.splice(from - 1, 1); deck.slides.splice(to - 1, 0, s); at = to; });
}
const duplicate = () => { if (at > 0 && deck.slides.length < 200) change(() => { deck.slides.splice(at, 0, structuredClone(slide())); at += 1; }); };
const removeSlide = () => { if (at > 0 && deck.slides.length > 1) change(() => { deck.slides.splice(at - 1, 1); }); };

// --- typing on the slide ------------------------------------------------------------------
stage.addEventListener('focusin', (e) => {
  const path = e.target.dataset?.path ?? (e.target.dataset?.image != null ? 'image' : '');
  if (!path) return;
  selected = path;
  // A number is shown with its thousands marked; edit the number itself.
  const value = getPath(slide(), path);
  if (typeof value === 'number') e.target.textContent = String(value);
  drawTools();
});
stage.addEventListener('focusout', (e) => {
  const path = e.target.dataset?.path;
  if (!path?.startsWith('table.rows.')) return;
  const value = getPath(slide(), path);
  if (typeof value === 'number') e.target.textContent = value.toLocaleString('en-US', { maximumFractionDigits: 20 });
});
stage.addEventListener('input', (e) => {
  const path = e.target.dataset?.path;
  if (!path) return;
  let text = e.target.textContent.replace(/\u00a0/g, ' ');
  // Browsers leave a line break behind in an emptied element: it would hide the hint.
  if (text === '' || text === '\n') { text = ''; e.target.replaceChildren(); }
  typing(() => setPath(slide(), path, path.startsWith('table.rows.') ? typedCell(text) : text));
  overflow();
});
const MULTILINE = /(^|\.)(text|quote|code)$/;
stage.addEventListener('keydown', (e) => {
  const path = e.target.dataset?.path;
  if (e.key === 'Escape') { e.preventDefault(); e.target.blur(); thumbs[at].button.focus(); return; }
  if (!path) return;
  const bullet = path.match(/^(.*bullets)\.(\d+)$/);
  if (bullet && e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    const items = getPath(slide(), bullet[1]), k = Number(bullet[2]);
    if (items.length < (bullet[1] === 'bullets' ? 12 : 8)) change(() => items.splice(k + 1, 0, ''), `${bullet[1]}.${k + 1}`);
  } else if (bullet && e.key === 'Backspace' && e.target.textContent === '') {
    const items = getPath(slide(), bullet[1]), k = Number(bullet[2]);
    if (items.length > 1) { e.preventDefault(); change(() => items.splice(k, 1), `${bullet[1]}.${Math.max(0, k - 1)}`); }
  } else if (e.key === 'Enter' && !MULTILINE.test(path) && !e.isComposing) {
    e.preventDefault();
    const all = [...stage.querySelectorAll('[data-path]')], next = all[all.indexOf(e.target) + 1];
    if (next) focusPart(next.dataset.path); else e.target.blur();
  }
});
// Several lines pasted into a bullet become bullets.
stage.addEventListener('paste', (e) => {
  const bullet = e.target.closest?.('[data-path]')?.dataset.path.match(/^(.*bullets)\.(\d+)$/);
  const lines = e.clipboardData?.getData('text/plain').split(/\r?\n/).map((l) => l.replace(/^\s*(?:[-*•]\s+)?/, '').trimEnd()).filter(Boolean) ?? [];
  if (!bullet || lines.length < 2) return;
  e.preventDefault();
  const items = getPath(slide(), bullet[1]), k = Number(bullet[2]), room = (bullet[1] === 'bullets' ? 12 : 8) - items.length;
  const empty = items[k] === '', added = lines.slice(0, room + (empty ? 1 : 0));
  if (!added.length) return;
  change(() => items.splice(empty ? k : k + 1, empty ? 1 : 0, ...added), `${bullet[1]}.${(empty ? k : k + 1) + added.length - 1}`);
  if (added.length < lines.length) say(`Added ${added.length} of ${lines.length} lines: a slide takes ${bullet[1] === 'bullets' ? 12 : 8} bullets`);
});
$('deck-notes').addEventListener('input', () => typing(() => { slide().notes = $('deck-notes').value; }));
$('deck-alt-text').addEventListener('input', () => typing(() => { slide().image.alt = $('deck-alt-text').value; }));

// --- images: kept in the deck, so made small enough to fit ------------------------------------
const MAX_IMAGE = 200000; // types/slides.json
const pickImage = () => $('deck-file').click();
$('deck-file').onchange = async () => {
  const file = $('deck-file').files[0], into = at;
  $('deck-file').value = '';
  if (!file) return;
  try {
    const src = await shrink(file);
    if (into !== at) return;
    problem('');
    change(() => { const s = slide(); s.image = { ...s.image, src, alt: s.image?.alt ?? '' }; });
    selected = 'image'; drawTools();
    $('deck-alt-text').focus();
  } catch { problem('That image could not be read. Choose a PNG, JPEG, GIF or WebP file.'); }
};
async function shrink(file) {
  const bitmap = await createImageBitmap(file);
  for (let width = Math.min(1600, bitmap.width); ; width = Math.round(width * .8)) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, width); canvas.height = Math.max(1, Math.round(bitmap.height * width / bitmap.width));
    const ctx = canvas.getContext('2d');
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    // PNG keeps transparency and sharp lines; a photo is far smaller as JPEG. PowerPoint opens both.
    const png = canvas.toDataURL('image/png');
    if (png.length <= MAX_IMAGE) return png;
    ctx.globalCompositeOperation = 'destination-over'; ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    const jpeg = canvas.toDataURL('image/jpeg', .85);
    if (jpeg.length <= MAX_IMAGE) return jpeg;
  }
}

// --- slides beside it ---------------------------------------------------------------------
const list = $('deck-thumbs');
const indexOf = (target) => thumbs.findIndex((t) => t.item === target.closest?.('li'));
list.addEventListener('click', (e) => { const i = indexOf(e.target); if (i >= 0) go(i); });
list.addEventListener('keydown', (e) => {
  const step = { ArrowUp: -1, ArrowLeft: -1, ArrowDown: 1, ArrowRight: 1 }[e.key];
  if (step && e.altKey && editable) { e.preventDefault(); move(at, at + step); thumbs[at].button.focus(); }
  else if (step) { e.preventDefault(); go(at + step, { focusThumb: true }); }
  else if (e.key === 'Home' || e.key === 'End') { e.preventDefault(); go(e.key === 'Home' ? 0 : Infinity, { focusThumb: true }); }
  else if ((e.key === 'Delete' || e.key === 'Backspace') && editable) { e.preventDefault(); removeSlide(); thumbs[at].button.focus(); }
  else if (e.key === 'Enter' && editable) { e.preventDefault(); const first = stage.querySelector('[data-path]'); if (first) focusPart(first.dataset.path); }
});
let dragging = -1;
const dropMark = (i) => thumbs.forEach((t, k) => t.item.classList.toggle('drop', k === i));
list.addEventListener('dragstart', (e) => { dragging = indexOf(e.target); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', ''); });
list.addEventListener('dragover', (e) => { const i = indexOf(e.target); if (dragging > 0 && i > 0) { e.preventDefault(); dropMark(i); } });
list.addEventListener('drop', (e) => { const i = indexOf(e.target), from = dragging; e.preventDefault(); dragging = -1; dropMark(-1); if (from > 0 && i > 0) move(from, i); });
list.addEventListener('dragend', () => { dragging = -1; dropMark(-1); });

$('deck-layouts').addEventListener('click', (e) => {
  const layout = e.target.dataset.layout;
  if (!layout) return;
  $('deck-layouts').hidePopover();
  if (deck.slides.length >= 200) { problem('A deck takes at most 200 slides.'); return; }
  addSlide(LAYOUTS[layout]());
});
$('deck-layouts').addEventListener('beforetoggle', (e) => {
  if (e.newState !== 'open') return;
  const r = $('deck-new').getBoundingClientRect();
  $('deck-layouts').style.left = `${r.left}px`; $('deck-layouts').style.top = `${r.bottom + 4}px`;
});
$('deck-duplicate').onclick = duplicate;
$('deck-delete').onclick = removeSlide;
$('deck-up').onclick = () => move(at, at - 1);
$('deck-down').onclick = () => move(at, at + 1);
$('deck-undo').onclick = () => step(undo, redo);
$('deck-redo').onclick = () => step(redo, undo);

addEventListener('keydown', (e) => {
  if (!(e.metaKey || e.ctrlKey) || e.altKey) return;
  const key = e.key.toLowerCase();
  if (key === 's') { e.preventDefault(); $('save').click(); return; }
  if (!editable || e.composedPath()[0]?.matches?.('#note, #tok')) return; // a plain field undoes its own typing
  if (key === 'z') { e.preventDefault(); if (e.shiftKey) step(redo, undo); else step(undo, redo); }
  else if (key === 'y') { e.preventDefault(); step(redo, undo); }
  else if (key === 'd') { e.preventDefault(); duplicate(); }
});

// --- loading and saving --------------------------------------------------------------------
async function json(r) {
  const data = await r.json().catch(() => null);
  if (!r.ok) throw Object.assign(new Error(data?.error || r.statusText), { status: r.status });
  return data;
}

async function load() {
  const request = loading.start();
  clearTimeout(draftTimer); clearTimeout(thumbTimer);
  // An earlier account's deck goes before another read.
  meta = deck = drafts = null; editable = false; undo = []; redo = []; at = 0; selected = '';
  stage.replaceChildren(); while (thumbs.length) thumbs.pop().item.remove();
  $('deck-tools').hidden = $('deck-notes-box').hidden = $('deck-alt').hidden = $('deck-overflow').hidden = true;
  $('title').textContent = ''; $('cancel').removeAttribute('href'); say(''); problem('');
  $('signin').hidden = auth.signedIn;
  sync();
  try {
    const [page, made] = await Promise.all([
      auth.request(`${API}?summary=1`, { signal: request.signal }).then(json),
      auth.request(`${API}/content`, { signal: request.signal }).then(json), ready]);
    if (!request.current) return;
    if (made.type !== 'slides') { problem('This page is not a slide deck.'); return; }
    meta = page; deck = made.content; base = made.version; original = JSON.stringify(deck);
    editable = !!meta.can_edit;
    if (meta.draft_key) drafts = noteDrafts(meta.draft_key, SLUG);
    document.title = `Edit: ${meta.title}`;
    $('title').textContent = meta.title;
    $('cancel').href = openingAddress(meta, { session: auth.session });
    say(`v${base}`);
    if (!editable) problem(auth.signedIn ? 'You can read this deck but not change it.' : 'Sign in to change this deck.');
    const saved = editable && drafts?.tab();
    if (saved?.text && saved.text !== original) {
      try {
        deck = JSON.parse(saved.text);
        if (saved.base === base) say('Unsaved changes from before were put back');
        else { const latest = base; base = saved.base; newer(latest); }
      } catch { deck = made.content; }
    }
    // #3 opens slide 3, as in the deck.
    at = (parseInt(location.hash.slice(1), 10) || 1) - 1;
    draw();
  } catch (e) {
    if (request.current) problem(e.status === 404 ? 'This deck is missing or private. Sign in with an account that has access.' : e.message);
  } finally { request.finish(); }
}

function newer(latest) {
  problem(`Someone saved v${latest} while you were editing v${base}. Your changes are still here.`,
    tool('Save mine as the newest', () => { base = latest; problem(''); save(); }),
    tool(`Discard mine and open v${latest}`, () => { drafts?.classic(null); original = JSON.stringify(deck); load(); }, { danger: true }));
}

const save = () => saving.run(async () => {
  const content = cleanDeck(deck, okImage), sent = JSON.stringify(deck);
  problem(''); say('Saving…');
  try {
    const query = new URLSearchParams({ base: String(base), note: $('note').value.trim() });
    const page = await json(await auth.request(`${API}/content?${query}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content }) }));
    base = page.latest_version; original = sent; $('note').value = '';
    $('title').textContent = page.title; document.title = `Edit: ${page.title}`;
    clearTimeout(draftTimer); keepDraft();
    say(dirty() ? 'Unsaved changes' : `Saved v${base}`);
  } catch (e) {
    say('Not saved');
    const now = e.status === 409 ? await auth.request(`${API}?summary=1`).then(json).catch(() => null) : null;
    if (now && now.latest_version !== base) newer(now.latest_version);
    else problem(e.message);
  }
});
$('save').onclick = () => { if (dirty()) save(); };
$('note').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('save').click(); });
addEventListener('beforeunload', (e) => { if (dirty()) { e.preventDefault(); e.returnValue = true; } });
$('save-token').onclick = () => { auth.save($('tok').value); $('tok').value = ''; };
auth.subscribe(() => load());
load();
