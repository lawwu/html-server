// A sheet in its editor (/pages/<name> in a tab, or /review/<name>?sheet=1). The workbook and
// the changes to it are sheet-book.js, the formulas sheet-formulas.js, and live-page.js keeps
// this copy in step with the server's, which decides who may change it (src/live-sheets.js).
//
// Only the cells in view are drawn, in up to four panes (frozen rows and columns stay put
// while the rest scrolls). A cell's text is only ever set as text.
import { ask } from './ask.js';
import { livePage } from './live-page.js';
import { openMove } from './move.js';
import { MAX_FROZEN, SheetError, apply, fits, fromContent, over, readDelimited, undoOf, unpack, writeDelimited } from './sheet-book.js';
import { sheetCharts } from './sheet-charts.js';
import {
  CellError, MAX_COLS, MAX_ROWS, calculate, cellName, colName, compare, display, editText, formulaFormat, functionNames, isFormula, moveFormula, parseCell, parseInput, quoteSheet, rangeName, refsIn,
} from './sheet-formulas.js';
import { editingAddress } from './page-address.js';
import { browserSignIn, linkToSend } from './signin.js';

const auth = browserSignIn();
const SLUG = document.body.dataset.slug;
const $ = (id) => document.getElementById(id);
const el = (tag, props = {}, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children.filter((c) => c != null && c !== false)); return node; };
const path = (slug) => slug.split('/').map(encodeURIComponent).join('/');
const api = (tail = '') => `/api/artifacts/${encodeURIComponent(meta?.slug ?? SLUG)}${tail}`;
const APPLE = /Mac|iPhone|iPad/.test(navigator.platform);
const ROW = 25, HEAD_W = 46, HEAD_H = 25, WIDTH = 104, MAX_TOUCHED = 20000;

let meta = null, can = { edit: false }, version = { base: null, unsaved: false }, epoch = 0, opened = false;

async function json(url, opts = {}) {
  const r = await auth.request(url, { ...opts, headers: typeof opts.body === 'string' ? { 'Content-Type': 'application/json' } : {} });
  const data = r.headers.get('Content-Type')?.includes('json') ? await r.json() : null;
  if (!r.ok) throw Object.assign(new Error(data?.error || r.statusText), { status: r.status });
  return data;
}
let sayTimer;
function say(text) { const p = document.querySelector('.page-bar-status'); p.textContent = text; clearTimeout(sayTimer); sayTimer = setTimeout(() => { p.textContent = ''; }, 5000); }
function problem(text = '', ...more) { $('problem').hidden = !text; $('problem').replaceChildren(text, ...more); }

// --- the workbook here ---------------------------------------------------------------------
// `base` is the server's at `rev`; `waiting` the steps made here it hasn't confirmed; `book` both.
const CLIENT = [...crypto.getRandomValues(new Uint32Array(3))].map((n) => n.toString(36)).join('');
const EMPTY = { title: '', sheets: [{ id: 's1', name: 'Sheet1', cells: new Map(), formats: new Map(), widths: {}, frozen: { rows: 0, cols: 0 }, charts: {} }] };
let base = EMPTY, book = EMPTY, rev = 0, waiting = [], undone = [], done = [], values = calculate(EMPTY.sheets);
let tab = 's1'; // the tab on screen
const sheet = () => book.sheets.find((s) => s.id === tab) ?? book.sheets[0];
const index = () => book.sheets.indexOf(sheet());
const byName = (name) => book.sheets.find((s) => s.name.toLowerCase() === name.toLowerCase());

/** Steps made one after another, moved over `other`, which landed before them. */
function moveOver(steps, other, book) {
  const out = [];
  for (const step of steps) {
    const next = other ? over(step, other, book) : step;
    if (next) out.push(next);
    if (!other) continue;
    const after = over(other, step, book);
    try { book = apply(book, [step], { server: true }); } catch { /* it was dropped: nothing to move over */ }
    other = after;
  }
  return out;
}
const editor = {
  get rev() { return rev; },
  pending() {
    if (!waiting.length) return null;
    const steps = [];
    let size = 0;
    for (const s of waiting) { size += JSON.stringify(s).length; if (steps.length && (size > 500000 || steps.length >= 400)) break; steps.push(s); }
    return { client: CLIENT, steps };
  },
  reset(msg) { base = book = unpack(msg.doc); rev = msg.rev; waiting = []; done = []; undone = []; changed(); },
  read(doc) { base = book = unpack(doc); waiting = []; changed(); },
  receive(steps, clients) {
    steps.forEach((step, i) => {
      if (clients[i] === CLIENT) waiting.shift();
      else {
        waiting = moveOver(waiting, step, base);
        for (const stack of [done, undone]) for (const e of stack) e.steps = e.steps.map((s) => over(s, step, base)).filter(Boolean);
        moveSelection(step);
      }
      base = apply(base, [step], { server: true });
      rev++;
    });
    let next = base;
    waiting = waiting.filter((s) => { try { next = apply(next, [s]); return true; } catch { return false; } });
    book = next;
    changed();
  },
};

/** Make these steps here, and send them. One undo takes them all back. */
function edit(steps, { history = 'do' } = {}) {
  if (!can.edit || !steps.length) return false;
  const back = [];
  let next = book;
  try { for (const s of steps) { back.unshift(...undoOf(next, s)); next = apply(next, [s]); } } catch (e) { if (!(e instanceof SheetError)) throw e; say(`${e.message[0].toUpperCase()}${e.message.slice(1)}.`); return false; }
  const entry = { steps: back, tab, at: { ...sel } };
  if (history === 'undo') undone.push(entry); else { done.push(entry); if (done.length > 200) done.shift(); }
  if (history === 'do') undone = [];
  book = next;
  waiting.push(...steps);
  changed();
  live.changed();
  return true;
}
function undo(from, history) {
  finish();
  while (from.length) {
    const e = from.pop();
    if (!e.steps.length) continue;
    if (edit(e.steps, { history })) { if (book.sheets.some((s) => s.id === e.tab)) { tab = e.tab; select(e.at.r, e.at.c, e.at.r2, e.at.c2); } draw(); }
    return;
  }
}
const setCells = (set) => chunks('cells', set);
const setFormats = (set) => chunks('formats', set);
function chunks(op, set) {
  const all = Object.entries(set), out = [];
  for (let i = 0; i < all.length; i += 4000) out.push({ op, sheet: sheet().id, set: Object.fromEntries(all.slice(i, i + 4000)) });
  return out;
}

function changed() {
  if (!book.sheets.some((s) => s.id === tab)) { tab = book.sheets[0].id; sel = { r: 0, c: 0, r2: 0, c2: 0 }; }
  if (editing && !book.sheets.some((s) => s.id === editing.tab)) stopEditing();
  values = calculate(book.sheets);
  const title = book.title || meta?.title || 'Sheet';
  if (opened && document.title !== title) { document.title = title; document.querySelector('.page-bar-title').textContent = $('sheet-title').textContent = title; }
  layout(); drawTabs(); drawSoon();
}
// =NOW() and =TODAY() move on by themselves.
setInterval(() => { if (book.sheets.some((s) => [...s.cells.values()].some((v) => isFormula(v) && /\b(NOW|TODAY)\(/i.test(v)))) { values = calculate(book.sheets); drawSoon(); } }, 60000);

// --- where cells are -------------------------------------------------------------------------
let charts = null; // sheetCharts, below
const scroller = $('sheet-scroll'), space = $('sheet-space'), layer = $('sheet-layer');
let xs = [0], cols = 26, rows = 200, extra = { rows: 0, cols: 0 };
/** How far the grid goes: past the last cell, and further as someone scrolls or moves there. */
function layout() {
  const s = sheet(), size = values.size(index());
  const past = Object.values(s.charts).map(({ at, width, height }) => { const p = parseCell(at); return { r: p.r + Math.ceil(height / ROW) + 5, c: p.c + Math.ceil(width / 60) + 2 }; });
  rows = Math.min(MAX_ROWS, Math.max(200, size.rows + 60, extra.rows, ...past.map((p) => p.r))); cols = Math.min(MAX_COLS, Math.max(26, size.cols + 6, extra.cols, ...past.map((p) => p.c)));
  xs = [0];
  for (let c = 0; c < cols; c++) xs.push(xs[c] + (s.widths[colName(c)] ?? WIDTH));
  space.style.width = `${HEAD_W + xs[cols] + 60}px`; space.style.height = `${HEAD_H + rows * ROW + 40}px`;
}
const colAt = (x) => { let lo = 0, hi = cols - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (xs[m] <= x) lo = m; else hi = m - 1; } return lo; };
/** The cell under a point of the window; r or c is -1 over a header. */
function cellAt(e) {
  const box = layer.getBoundingClientRect(), x = e.clientX - box.left - HEAD_W, y = e.clientY - box.top - HEAD_H, { frozen: f } = sheet();
  return {
    r: y < 0 ? -1 : Math.min(rows - 1, Math.floor((y < f.rows * ROW ? y : y + scroller.scrollTop) / ROW)),
    c: x < 0 ? -1 : colAt(x < xs[f.cols] ? x : x + scroller.scrollLeft),
  };
}
/** A cell's place in the layer: where its input goes. */
function placeOf(r, c) {
  const { frozen: f } = sheet();
  return { x: HEAD_W + xs[c] - (c < f.cols ? 0 : scroller.scrollLeft), y: HEAD_H + r * ROW - (r < f.rows ? 0 : scroller.scrollTop), w: xs[c + 1] - xs[c] };
}
function reveal(r, c) {
  const { frozen: f } = sheet(), w = scroller.clientWidth - HEAD_W, h = scroller.clientHeight - HEAD_H;
  if (r >= rows || c >= cols) { extra = { rows: Math.max(extra.rows, r + 40), cols: Math.max(extra.cols, c + 6) }; layout(); }
  if (r >= f.rows) {
    if (r * ROW - scroller.scrollTop < f.rows * ROW) scroller.scrollTop = (r - f.rows) * ROW;
    else if ((r + 1) * ROW - scroller.scrollTop > h) scroller.scrollTop = (r + 1) * ROW - h;
  }
  if (c >= f.cols) {
    if (xs[c] - scroller.scrollLeft < xs[f.cols]) scroller.scrollLeft = xs[c] - xs[f.cols];
    else if (xs[c + 1] - scroller.scrollLeft > w) scroller.scrollLeft = Math.min(xs[c] - xs[f.cols], xs[c + 1] - w);
  }
}

// --- what is selected ------------------------------------------------------------------------
let sel = { r: 0, c: 0, r2: 0, c2: 0 }; // r, c: the active cell; r2, c2: the far corner
const boxOf = (s) => ({ r1: Math.min(s.r, s.r2), c1: Math.min(s.c, s.c2), r2: Math.max(s.r, s.r2), c2: Math.max(s.c, s.c2) });
const area = () => { const b = boxOf(sel); return b; };
const inUse = (b) => { const size = values.size(index()); return { ...b, r2: Math.min(b.r2, Math.max(b.r1, size.rows - 1)), c2: Math.min(b.c2, Math.max(b.c1, size.cols - 1)) }; };
const clampR = (r) => Math.max(0, Math.min(MAX_ROWS - 1, r)), clampC = (c) => Math.max(0, Math.min(MAX_COLS - 1, c));
function select(r, c, r2 = r, c2 = c, show = true) {
  sel = { r: clampR(r), c: clampC(c), r2: clampR(r2), c2: clampC(c2) };
  if (show) reveal(sel.r2, sel.c2);
  drawSoon(); presenceSoon();
}
/** The selection follows its cells when someone else puts rows or columns in above. */
function moveSelection(step) {
  if (step.sheet !== tab || (step.op !== 'insert' && step.op !== 'remove')) return;
  const move = (n) => (step.op === 'insert' ? (n >= step.at ? n + step.count : n) : n >= step.at + step.count ? n - step.count : Math.min(n, step.at));
  const [a, b, most] = step.axis === 'row' ? ['r', 'r2', MAX_ROWS] : ['c', 'c2', MAX_COLS];
  sel = { ...sel, [a]: Math.min(most - 1, move(sel[a])), [b]: Math.min(most - 1, move(sel[b])) };
  if (editing?.tab === tab) editing[a] = Math.min(most - 1, move(editing[a]));
}
/** Every cell of a box, as fn(r, c, name); refuses one too large to change at once. */
function each(b, fn) {
  if ((b.r2 - b.r1 + 1) * (b.c2 - b.c1 + 1) > MAX_TOUCHED) { say(`Select at most ${MAX_TOUCHED.toLocaleString()} cells to change them at once`); return false; }
  for (let r = b.r1; r <= b.r2; r++) for (let c = b.c1; c <= b.c2; c++) fn(r, c, cellName(r, c));
  return true;
}
/** Whole rows or columns selected mean their used part when a change goes to each cell. */
const target = () => { const b = area(); return b.r2 - b.r1 >= rows - 1 || b.c2 - b.c1 >= cols - 1 ? inUse(b) : b; };
const rawAt = (r, c) => sheet().cells.get(cellName(r, c));
const shownFormat = (r, c) => { const f = sheet().formats.get(cellName(r, c)) ?? {}, raw = rawAt(r, c); return f.number || !isFormula(raw) ? f : { ...formulaFormat(raw), ...f }; };
const shown = (r, c) => display(values.valueAt(index(), r, c), shownFormat(r, c));

// --- drawing ---------------------------------------------------------------------------------
const measure = document.createElement('canvas').getContext('2d');
let font = '';
const isDark = (hex) => { const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)); return r * 299 + g * 587 + b * 114 < 128000; };
const COLORS = ['#c2185b', '#0e7490', '#7c3aed', '#b45309', '#15803d', '#be123c', '#1d4ed8', '#a21caf'];
const colorOf = (name) => COLORS[[...String(name)].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % COLORS.length];
const peersAt = new Map(); // connection -> { name, tab, box }
let frame = 0;
const drawSoon = () => { frame ||= requestAnimationFrame(() => { frame = 0; draw(); }); };

function draw() {
  const s = sheet(), f = s.frozen, w = scroller.clientWidth, h = scroller.clientHeight, i = index();
  layer.style.width = `${w}px`; layer.style.height = `${h}px`;
  const fw = xs[Math.min(f.cols, cols)], fh = f.rows * ROW, bodyW = w - HEAD_W, bodyH = h - HEAD_H;
  font ||= getComputedStyle(layer).fontFamily;
  const b = area(), top = scroller.scrollTop, left = scroller.scrollLeft;
  const colRange = { frozen: [0, f.cols - 1], rest: [Math.max(f.cols, colAt(left + fw)), Math.min(cols - 1, colAt(left + bodyW))] };
  const rowRange = { frozen: [0, f.rows - 1], rest: [Math.max(f.rows, Math.floor((top + fh) / ROW)), Math.min(rows - 1, Math.floor((top + bodyH) / ROW))] };
  const out = [];
  const overlays = [{ box: b, className: 'range' }, { box: { r1: sel.r, c1: sel.c, r2: sel.r, c2: sel.c }, className: 'active' }];
  if (dragFill) overlays.push({ box: dragFill, className: 'filling' });
  for (const p of peersAt.values()) if (p.tab === tab) overlays.push({ box: p.box, className: 'peer', color: colorOf(p.name), label: p.name });
  if (editing && isFormula(input().value)) refsIn(input().value).forEach((ref, n) => { if ((ref.sheet == null ? editing.tab : byName(ref.sheet)?.id) === tab) overlays.push({ box: ref, className: 'ref', color: COLORS[n % COLORS.length] }); });
  for (const a of charts?.shown() ?? []) if ((a.sheet == null ? tab : byName(a.sheet)?.id) === tab) overlays.push({ box: a, className: 'ref', color: COLORS[6] });
  if (found.length && !$('find').hidden) for (const [k, hit] of found.entries()) if (hit.tab === tab) overlays.push({ box: { r1: hit.r, r2: hit.r, c1: hit.c, c2: hit.c }, className: k === foundAt ? 'found here' : 'found' });
  for (const rowPart of ['frozen', 'rest']) for (const colPart of ['frozen', 'rest']) {
    const [r0, r1] = rowRange[rowPart], [c0, c1] = colRange[colPart];
    if (r1 < r0 || c1 < c0) continue;
    const x = colPart === 'frozen' ? 0 : fw, y = rowPart === 'frozen' ? 0 : fh, dx = colPart === 'frozen' ? 0 : left, dy = rowPart === 'frozen' ? 0 : top;
    const pane = el('div', { className: `pane ${rowPart === 'frozen' ? 'fr' : ''} ${colPart === 'frozen' ? 'fc' : ''}` });
    pane.style.cssText = `left:${HEAD_W + x}px;top:${HEAD_H + y}px;width:${(colPart === 'frozen' ? Math.min(fw, bodyW) : bodyW - fw)}px;height:${rowPart === 'frozen' ? Math.min(fh, bodyH) : bodyH - fh}px;background-position:0 ${-((y + dy) % ROW)}px`;
    for (let c = c0; c <= c1; c++) { const line = el('i', { className: 'line', ariaHidden: 'true' }); line.style.left = `${xs[c + 1] - x - dx - 1}px`; pane.append(line); }
    for (let r = r0; r <= r1; r++) {
      const row = el('div', { className: 'row', role: 'row' });
      row.setAttribute('aria-rowindex', r + 2); row.style.top = `${r * ROW - y - dy}px`;
      // Words may run on from a cell just out of view, over empty ones.
      let from = c0;
      if (colPart === 'rest') { while (from > f.cols && c0 - from < 12 && rawAt(r, from) === undefined) from--; }
      for (let c = from; c <= c1; c++) drawCell(row, s, i, r, c, x + dx);
      if (row.childNodes.length) { pane.append(row); pane.role = 'rowgroup'; }
    }
    for (const o of overlays) {
      const { r1: a, r2: z, c1: l, c2: g } = o.box;
      if (z < r0 || a > r1 || g < c0 || l > c1) continue;
      const node = el('div', { className: `over ${o.className}`, ariaHidden: 'true' }), x0 = xs[Math.min(l, cols)], x1 = xs[Math.min(g + 1, cols)];
      node.style.cssText = `left:${x0 - x - dx - 1}px;top:${a * ROW - y - dy - 1}px;width:${x1 - x0 + 1}px;height:${(z - a + 1) * ROW + 1}px;${o.color ? `--who:${o.color}` : ''}`;
      if (o.label) node.append(el('span', { textContent: o.label, className: a === 0 ? 'below' : '' }));
      if (o.className === 'range' && can.edit && !editing && z < MAX_ROWS - 1) node.append(el('b', { className: 'handle' }));
      pane.append(node);
    }
    out.push(pane);
  }
  // The headers go last, over everything.
  const heads = el('div', { className: 'heads', role: 'row' }), sides = el('div', { className: 'sides', ariaHidden: 'true' });
  heads.setAttribute('aria-rowindex', 1);
  for (const part of ['rest', 'frozen']) {
    for (let c = colRange[part][0]; c <= colRange[part][1]; c++) {
      const node = el('div', { className: `head${part === 'frozen' ? ' fc' : ''}${c >= b.c1 && c <= b.c2 ? ' on' : ''}`, role: 'columnheader', textContent: colName(c) }, can.edit && el('i', { className: 'grip' }));
      node.setAttribute('aria-colindex', c + 2);
      node.style.cssText = `left:${xs[c] - (part === 'frozen' ? 0 : left)}px;width:${xs[c + 1] - xs[c]}px`;
      heads.append(node);
    }
    for (let r = rowRange[part][0]; r <= rowRange[part][1]; r++) {
      const node = el('div', { className: `side${part === 'frozen' ? ' fr' : ''}${r >= b.r1 && r <= b.r2 ? ' on' : ''}`, textContent: r + 1 });
      node.style.top = `${r * ROW - (part === 'frozen' ? 0 : top)}px`;
      sides.append(node);
    }
  }
  out.push(heads, sides, el('div', { className: 'corner', ariaHidden: 'true', title: 'Select the whole tab', onclick: () => { select(0, 0, rows - 1, cols - 1, false); layer.focus(); } }));
  layer.replaceChildren(...out);
  layer.setAttribute('aria-rowcount', rows + 1); layer.setAttribute('aria-colcount', cols + 1);
  drawBar(); placeInput(); charts?.draw();
}
function drawCell(row, s, i, r, c, off) {
  const name = cellName(r, c), format = s.formats.get(name), raw = s.cells.get(name), here = r === sel.r && c === sel.c;
  if (raw === undefined && !format?.fill && !here) return;
  const v = values.valueAt(i, r, c), f = shownFormat(r, c), node = el('div', { className: 'cell', role: 'gridcell' }), wide = xs[c + 1] - xs[c];
  let text = display(v, f), width = wide;
  const align = f.align ?? (typeof v === 'number' ? 'right' : typeof v === 'boolean' || v instanceof CellError ? 'center' : 'left');
  if (text) {
    measure.font = `${f.italic ? 'italic ' : ''}${f.bold ? 600 : 400} 14px ${font}`;
    const need = measure.measureText(text.slice(0, 500)).width + 13;
    if (need > wide) {
      if (typeof v === 'number') text = '#'.repeat(Math.max(2, Math.floor((wide - 12) / 9))); // never part of a number
      else if (align === 'left' && typeof v === 'string') for (let k = c + 1; k < cols && width < need && s.cells.get(cellName(r, k)) === undefined && c - k > -12; k++) width += xs[k + 1] - xs[k];
    }
  }
  node.textContent = text;
  node.style.cssText = `left:${xs[c] - off}px;width:${width - 1}px`;
  if (align !== 'left') node.style.textAlign = align;
  if (f.bold) node.style.fontWeight = 600;
  if (f.italic) node.style.fontStyle = 'italic';
  if (f.underline || f.strike) node.style.textDecoration = `${f.underline ? 'underline ' : ''}${f.strike ? 'line-through' : ''}`;
  if (f.fill) { node.style.background = f.fill; node.style.color = isDark(f.fill) ? '#ffffff' : '#1f2328'; } else if (width > wide) node.classList.add('runs');
  if (f.color) node.style.color = f.color;
  if (v instanceof CellError) { node.classList.add('bad'); node.title = v.message; }
  node.setAttribute('aria-colindex', c + 2);
  if (here) { node.id = 'active-cell'; node.setAttribute('aria-selected', 'true'); node.setAttribute('aria-label', `${name} ${text || 'empty'}${isFormula(raw) ? `, formula ${raw}` : ''}`); layer.setAttribute('aria-activedescendant', 'active-cell'); }
  row.append(node);
}
scroller.addEventListener('scroll', () => {
  if (scroller.scrollTop + scroller.clientHeight > space.offsetHeight - 80 && rows < MAX_ROWS) { extra.rows = rows + 200; layout(); }
  if (scroller.scrollLeft + scroller.clientWidth > space.offsetWidth - 80 && cols < MAX_COLS) { extra.cols = cols + 10; layout(); }
  drawSoon();
});
new ResizeObserver(drawSoon).observe(scroller);

// --- the bar above and the tabs below -----------------------------------------------------------
const bar = $('formula-input'), cellInput = $('cell-input');
function drawBar() {
  const b = area(), f = sheet().formats.get(cellName(sel.r, sel.c)) ?? {}, v = values.valueAt(index(), sel.r, sel.c);
  if (document.activeElement !== $('cell-name')) $('cell-name').value = editing ? cellName(editing.r, editing.c) : b.r1 === b.r2 && b.c1 === b.c2 ? cellName(sel.r, sel.c) : rangeName(b);
  if (!editing) bar.value = editText(rawAt(sel.r, sel.c), f);
  bar.readOnly = !can.edit;
  $('why').textContent = !editing && v instanceof CellError ? v.message : ''; $('why').hidden = !$('why').textContent;
  for (const button of document.querySelectorAll('.doc-format [data-run]')) {
    const run = button.dataset.run;
    if (['bold', 'italic', 'strike'].includes(run)) button.setAttribute('aria-pressed', String(!!f[run]));
    else if (['left', 'center', 'right'].includes(run)) button.setAttribute('aria-pressed', String(f.align === run));
    button.disabled = !can.edit || (run === 'undo' && !done.some((e) => e.steps.length)) || (run === 'redo' && !undone.some((e) => e.steps.length));
  }
  $('number-format').value = f.number ?? '';
  if (!/^#/.test(f.color ?? '')) $('text-color').style.removeProperty('--ink'); else $('text-color').style.setProperty('--ink', f.color);
  if (!f.fill) $('fill-color').style.removeProperty('--ink'); else $('fill-color').style.setProperty('--ink', f.fill);
  drawSummary(b);
}
/** What the selected numbers add up to. */
function drawSummary(b) {
  const nums = [], i = index(), u = inUse(b);
  let filled = 0;
  if (b.r1 !== b.r2 || b.c1 !== b.c2) for (let r = u.r1; r <= u.r2; r++) for (let c = u.c1; c <= u.c2; c++) { const v = values.valueAt(i, r, c); if (v != null) filled++; if (typeof v === 'number') nums.push(v); }
  const f = nums.length ? shownFormat(sel.r, sel.c) : {}, show = (n) => display(n, ['currency', 'number', 'percent'].includes(f.number) ? f : {});
  const sum = nums.reduce((a, n) => a + n, 0);
  $('summary').textContent = nums.length > 1 ? `Sum ${show(sum)} · Average ${show(sum / nums.length)} · Count ${filled}` : filled > 1 ? `Count ${filled}` : '';
}
let tabsDrawn = '';
function drawTabs() {
  const key = JSON.stringify([book.sheets.map((s) => [s.id, s.name]), sheet().id, can.edit]);
  if (key === tabsDrawn) return;
  tabsDrawn = key;
  const focused = $('tabs').contains(document.activeElement);
  $('tabs').replaceChildren(...book.sheets.map((s) => {
    const on = s === sheet(), b = el('button', { type: 'button', role: 'tab', id: `tab-${s.id}`, textContent: s.name, tabIndex: on ? 0 : -1, onclick: () => openTab(s.id), ondblclick: () => renameTab() });
    b.setAttribute('aria-selected', String(on)); b.setAttribute('aria-controls', 'sheet-layer');
    return b;
  }));
  if (focused) $('tabs').querySelector('[aria-selected="true"]').focus();
  $('tab-menu').hidden = $('add-tab').hidden = !can.edit;
  layer.setAttribute('aria-label', `${sheet().name} cells`);
}
const places = new Map(); // where each tab was left
function openTab(id) {
  if (id === tab) return;
  // Mid-formula, another tab is a place to point at.
  if (editing && !isFormula(input().value) && input().value !== '=') finish();
  places.set(tab, { sel, top: scroller.scrollTop, left: scroller.scrollLeft });
  tab = id; extra = { rows: 0, cols: 0 };
  const was = places.get(id);
  sel = was?.sel ?? { r: 0, c: 0, r2: 0, c2: 0 };
  layout(); drawTabs();
  scroller.scrollTop = was?.top ?? 0; scroller.scrollLeft = was?.left ?? 0;
  if (editing) input().focus();
  drawSoon(); presenceSoon();
}
$('tabs').addEventListener('keydown', (e) => {
  const at = index(), to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: book.sheets.length - 1 }[e.key];
  if (to != null && book.sheets[to]) { e.preventDefault(); openTab(book.sheets[to].id); $('tabs').children[to].focus(); }
});
const newId = () => `t${[...crypto.getRandomValues(new Uint32Array(2))].map((n) => n.toString(36)).join('')}`;
function freshName(from) { from = from.replace(/[!\x00-\x1f]/g, ' ').replace(/^'+|'+$/g, '').trim().slice(0, 50) || 'Sheet'; let name = from; for (let n = 2; byName(name); n++) name = `${from} ${n}`; return name; }
/** The steps that make a tab, and its id. */
function tabSteps(name, { cells = {}, formats = {}, widths = {}, frozen, charts: drawings = {} } = {}, at = index() + 1) {
  const id = newId(), steps = [{ op: 'addSheet', sheet: id, name, at }];
  const make = (op, set) => { const all = Object.entries(set); for (let i = 0; i < all.length; i += 4000) steps.push({ op, sheet: id, set: Object.fromEntries(all.slice(i, i + 4000)) }); };
  make('cells', cells); make('formats', formats);
  if (Object.keys(widths).length) steps.push({ op: 'widths', sheet: id, set: widths });
  if (frozen?.rows || frozen?.cols) steps.push({ op: 'freeze', sheet: id, ...frozen });
  for (const [k, set] of Object.entries(drawings)) steps.push({ op: 'chart', sheet: id, id: k, set });
  return { id, steps };
}
function addTab(name, what, at) {
  finish();
  const { id, steps } = tabSteps(name, what, at);
  if (edit(steps)) openTab(id);
}
$('add-tab').onclick = () => { let n = book.sheets.length + 1; while (byName(`Sheet${n}`)) n++; addTab(`Sheet${n}`, {}, book.sheets.length); layer.focus(); };
async function renameTab() {
  if (!can.edit) return;
  finish();
  const s = sheet(), name = await askText('Rename tab', 'Name', s.name, 'Rename');
  if (name && name !== s.name) edit([{ op: 'renameSheet', sheet: s.id, name }]);
}
const TAB_RUNS = {
  rename: renameTab,
  duplicate() { const s = sheet(); addTab(freshName(`Copy of ${s.name}`), { cells: Object.fromEntries(s.cells), formats: Object.fromEntries(s.formats), widths: s.widths, frozen: s.frozen, charts: s.charts }); },
  left() { edit([{ op: 'moveSheet', sheet: sheet().id, at: Math.max(0, index() - 1) }]); },
  right() { edit([{ op: 'moveSheet', sheet: sheet().id, at: index() + 1 }]); },
  delete() { const { name, id } = sheet(); if (edit([{ op: 'removeSheet', sheet: id }])) say(`“${name}” was deleted. Undo brings it back.`); },
};

// --- typing in a cell -------------------------------------------------------------------------
let editing = null; // { tab, r, c, quick, bar, span }: quick: arrows leave the cell; span: the reference being pointed at
const input = () => (editing?.bar ? bar : cellInput);
function startEditing({ text, quick = false, inBar = false } = {}) {
  if (!can.edit) { if (opened) say('You can read this sheet, not change it'); return; }
  editing = { tab, r: sel.r, c: sel.c, quick, bar: inBar };
  const value = text ?? editText(rawAt(sel.r, sel.c), sheet().formats.get(cellName(sel.r, sel.c)));
  cellInput.value = value; if (!inBar || text != null) bar.value = value;
  cellInput.hidden = false;
  sel = { ...sel, r2: sel.r, c2: sel.c };
  reveal(sel.r, sel.c); placeInput();
  if (!inBar) { cellInput.focus(); cellInput.setSelectionRange(value.length, value.length); }
  drawSoon(); suggest(); presenceSoon();
}
function placeInput() {
  if (!editing) return;
  const on = editing.tab === tab;
  cellInput.classList.toggle('away', !on);
  if (!on) return;
  const { x, y, w } = placeOf(editing.r, editing.c), f = shownFormat(editing.r, editing.c);
  measure.font = `400 14px ${font}`;
  const lines = cellInput.value.split('\n'), need = Math.max(...lines.map((l) => measure.measureText(l).width)) + 26;
  cellInput.style.cssText = `left:${x - 1}px;top:${y - 1}px;width:${Math.min(Math.max(w + 1, need), Math.max(w + 1, scroller.clientWidth - x))}px;height:${Math.max(ROW + 1, lines.length * 20 + 6)}px;${f.bold ? 'font-weight:600' : ''}`;
  $('names').style.left = `${Math.max(4, Math.min(x, scroller.clientWidth - 200))}px`; $('names').style.top = `${editing.bar ? 0 : y + ROW + 2}px`;
}
function stopEditing() { editing = null; cellInput.hidden = true; cellInput.value = ''; $('names').hidden = true; drawSoon(); }
/** Keep what was typed. Returns false if the cell wasn't being edited. */
function finish() {
  if (!editing) return false;
  const { tab: home, r, c } = editing, text = input().value;
  if (home !== tab) { const e = editing; editing = null; openTab(home); editing = e; }
  stopEditing();
  sel = { r, c, r2: r, c2: c };
  const name = cellName(r, c), old = sheet().formats.get(name), was = rawAt(r, c);
  if (text === editText(was, old)) return true;
  let { value, format } = parseInput(text);
  if (isFormula(value)) value = closeBrackets(value);
  if (old?.number === 'text' && !isFormula(value) && value !== null) { value = editText(text) === text ? text : `'${text}`; format = undefined; }
  if (typeof value === 'number' && old?.number === 'percent' && !format) value = Number((value / 100).toPrecision(15)); // 12 in a % cell is 12%
  const steps = setCells({ [name]: value });
  if (format && !old?.number) steps.push(...setFormats({ [name]: { ...old, ...format } }));
  edit(steps);
  return true;
}
/** =SUM(A1:A3 is taken as =SUM(A1:A3). */
function closeBrackets(formula) {
  let open = 0, quote = '';
  for (const ch of formula) { if (quote) { if (ch === quote) quote = ''; } else if (ch === '"' || ch === "'") quote = ch; else if (ch === '(') open++; else if (ch === ')') open--; }
  return !quote && open > 0 && open < 20 ? formula + ')'.repeat(open) : formula;
}
function typed(e) {
  if (!editing) return;
  editing.span = null;
  if (e.target === bar) cellInput.value = bar.value; else bar.value = cellInput.value;
  placeInput(); drawSoon(); suggest();
}
cellInput.addEventListener('input', typed);
bar.addEventListener('input', typed);
bar.addEventListener('focus', () => { if (!editing && can.edit) startEditing({ inBar: true }); else if (editing) { bar.value = cellInput.value; editing.bar = true; } });
cellInput.addEventListener('focus', () => { if (editing) editing.bar = false; });
function editKeys(e) {
  if (!editing || e.isComposing) return;
  const names = !$('names').hidden, list = [...$('names').children], at = list.findIndex((n) => n.getAttribute('aria-selected') === 'true');
  if (names && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) { e.preventDefault(); list[at].setAttribute('aria-selected', 'false'); list[(at + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length].setAttribute('aria-selected', 'true'); return; }
  if (names && (e.key === 'Tab' || e.key === 'Enter') && !e.shiftKey) { e.preventDefault(); takeName(list[at].textContent); return; }
  if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (names) { $('names').hidden = true; return; } const home = editing.tab; editing = editing && { ...editing }; stopEditing(); if (home !== tab) openTab(home); layer.focus(); return; }
  if (e.key === 'Enter' && (e.altKey || (e.shiftKey && !editing.quick && e.metaKey))) { e.preventDefault(); insertText('\n'); return; }
  if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); finish(); step(e.key === 'Enter' ? (e.shiftKey ? -1 : 1) : 0, e.key === 'Tab' ? (e.shiftKey ? -1 : 1) : 0); layer.focus(); return; }
  if (e.key === 'F2') { e.preventDefault(); editing.quick = !editing.quick; return; }
  const arrow = ARROWS[e.key];
  if (arrow && editing.quick && !editing.bar) {
    // Typing over a cell: arrows leave it. In a formula where a cell can go, they point at one.
    if (isFormula(cellInput.value) || cellInput.value === '=') { if (canPoint()) { e.preventDefault(); const p = editing.span?.at ?? { r: editing.r, c: editing.c }; point(clampR(p.r + arrow[0]), clampC(p.c + arrow[1])); } return; }
    e.preventDefault(); finish(); step(...arrow); layer.focus();
  }
}
cellInput.addEventListener('keydown', editKeys);
bar.addEventListener('keydown', editKeys);
function insertText(text) { const i = input(); i.setRangeText(text, i.selectionStart, i.selectionEnd, 'end'); i.dispatchEvent(new Event('input')); }

// Pointing at cells while writing a formula.
function canPoint() {
  const i = input(), before = i.value.slice(0, i.selectionStart);
  return i.value[0] === '=' && (!!editing.span || /[=+\-*/^&(,<>:;]\s*$/.test(before));
}
function point(r, c, r2 = r, c2 = c) {
  const i = input(), span = editing.span ?? { start: i.selectionStart, end: i.selectionEnd };
  const text = (tab === editing.tab ? '' : `${quoteSheet(sheet().name)}!`) + rangeName(boxOf({ r, c, r2, c2 }));
  i.setRangeText(text, span.start, span.end, 'end');
  (i === bar ? cellInput : bar).value = i.value;
  editing.span = { start: span.start, end: span.start + text.length, at: { r: r2, c: c2 } };
  $('names').hidden = true;
  reveal(r2, c2); placeInput(); drawSoon();
}

// The functions whose names start with what is typed.
function suggest() {
  const i = input(), before = i.value.slice(0, i.selectionStart), m = i.value[0] === '=' && /(?:^=|[^A-Za-z0-9_.$!'"])([A-Za-z][A-Za-z0-9.]*)$/.exec(before);
  const quotes = (before.match(/"/g) ?? []).length % 2, hits = m && !quotes && !/^[A-Za-z]{1,3}\d/.test(m[1]) ? functionNames.filter((n) => n.startsWith(m[1].toUpperCase())).slice(0, 8) : [];
  $('names').hidden = !hits.length || (hits.length === 1 && hits[0] === m[1].toUpperCase());
  $('names').replaceChildren(...hits.map((n, k) => { const li = el('li', { role: 'option', textContent: n, onpointerdown: (e) => { e.preventDefault(); takeName(n); } }); li.setAttribute('aria-selected', String(k === 0)); return li; }));
  placeInput();
}
function takeName(name) {
  const i = input(), end = i.selectionStart, start = end - /[A-Za-z0-9.]*$/.exec(i.value.slice(0, end))[0].length;
  i.setRangeText(`${name}(`, start, end, 'end'); i.dispatchEvent(new Event('input')); i.focus();
}

// --- keys on the grid ---------------------------------------------------------------------------
const ARROWS = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
function step(dr, dc) {
  const b = area();
  // Tab and Enter go round a selected range.
  if ((b.r1 !== b.r2 || b.c1 !== b.c2) && !editing && (dr === 0 || dc === 0) && step.around) {
    let { r, c } = sel;
    r += dr; c += dc;
    if (c > b.c2) { c = b.c1; r++; } if (c < b.c1) { c = b.c2; r--; } if (r > b.r2) { r = b.r1; if (dr) c = c === b.c2 ? b.c1 : c + 1; } if (r < b.r1) { r = b.r2; if (dr) c = c === b.c1 ? b.c2 : c - 1; }
    sel = { r, c, r2: r === b.r1 ? b.r2 : b.r1, c2: c === b.c1 ? b.c2 : b.c1 };
    if (boxOf(sel).r1 !== b.r1 || boxOf(sel).r2 !== b.r2 || boxOf(sel).c1 !== b.c1 || boxOf(sel).c2 !== b.c2) select(r, c); else drawSoon();
    return;
  }
  select(sel.r + dr, sel.c + dc);
}
/** Where Ctrl and an arrow go: the edge of the block of cells, or the next one after a gap. */
function jump(r, c, [dr, dc]) {
  const has = (y, x) => y >= 0 && x >= 0 && y < rows && x < cols && rawAt(y, x) !== undefined, inside = (y, x) => y >= 0 && x >= 0 && y < rows && x < cols;
  const block = has(r, c) && has(r + dr, c + dc);
  let y = r + dr, x = c + dc;
  if (!inside(y, x)) return [r, c];
  while (inside(y + dr, x + dc) && (block ? has(y + dr, x + dc) : !has(y, x))) { y += dr; x += dc; }
  return [y, x];
}
layer.addEventListener('keydown', (e) => {
  if (e.target !== layer || e.isComposing) return;
  const mod = APPLE ? e.metaKey : e.ctrlKey, key = e.key.length === 1 ? e.key.toLowerCase() : e.key, arrow = ARROWS[key];
  const go = (r, c) => { if (e.shiftKey) select(sel.r, sel.c, r, c); else select(r, c); };
  if (arrow) { e.preventDefault(); const [r, c] = e.shiftKey ? [sel.r2, sel.c2] : [sel.r, sel.c]; if (mod) go(...jump(r, c, arrow)); else go(clampR(r + arrow[0]), clampC(c + arrow[1])); return; }
  const used = values.size(index()), page = Math.max(1, Math.floor((scroller.clientHeight - HEAD_H) / ROW) - 2);
  const at = e.shiftKey ? [sel.r2, sel.c2] : [sel.r, sel.c];
  const run = {
    Tab: () => { step.around = true; step(0, e.shiftKey ? -1 : 1); step.around = false; },
    Enter: () => { const b = area(); if (b.r1 === b.r2 && b.c1 === b.c2) startEditing(); else { step.around = true; step(e.shiftKey ? -1 : 1, 0); step.around = false; } },
    F2: () => startEditing(), Delete: clear, Backspace: clear,
    Escape: () => { if (!$('find').hidden) closeFind(); else select(sel.r, sel.c); },
    Home: () => go(mod ? 0 : at[0], 0), End: () => go(mod ? Math.max(0, used.rows - 1) : at[0], Math.max(0, used.cols - 1)),
    PageDown: () => go(clampR(at[0] + page), at[1]), PageUp: () => go(clampR(at[0] - page), at[1]),
  }[key];
  if (run) {
    if (key === 'Tab' && !can.edit) return; // a reader tabs on past the grid
    e.preventDefault(); run(); return;
  }
  const chord = mod && !e.altKey && { b: () => RUNS.bold(), i: () => RUNS.italic(), u: () => format({ underline: !activeFormat().underline }), a: () => select(0, 0, Math.max(0, used.rows - 1), Math.max(0, used.cols - 1), false), d: () => fillWithin('row'), r: () => fillWithin('col') }[key];
  if (chord) { e.preventDefault(); chord(); return; }
  if (e.key === ' ' && (e.shiftKey || e.ctrlKey)) { e.preventDefault(); if (e.shiftKey) select(sel.r, 0, sel.r2, cols - 1, false); else select(0, sel.c, rows - 1, sel.c2, false); return; }
  // Anything else typed starts the cell over; the character itself lands in its input.
  if (!e.metaKey && !e.ctrlKey && (e.key.length === 1 || e.key === 'Process' || e.key === 'Dead')) startEditing({ text: '', quick: true });
});
addEventListener('keydown', (e) => {
  const mod = e.metaKey || e.ctrlKey, key = e.key.toLowerCase();
  if (!mod || e.altKey || document.querySelector('dialog[open]')) return;
  if (key === 's' && !e.shiftKey) { e.preventDefault(); finish(); saveNow(); }
  else if (key === 'f' && !e.shiftKey) { e.preventDefault(); openFind(); }
  else if ((key === 'z' || key === 'y') && !editing && !/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName)) { e.preventDefault(); if (key === 'y' || e.shiftKey) undo(undone, 'redo'); else undo(done, 'undo'); }
});

// --- the mouse -------------------------------------------------------------------------------------
let drag = null, dragFill = null;
layer.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || e.target.closest('.corner')) return;
  if (!editing) charts.leave();
  const at = cellAt(e);
  if (e.target.classList.contains('grip')) { e.preventDefault(); startResize(e); return; }
  if (editing && at.r >= 0 && at.c >= 0 && canPoint()) { e.preventDefault(); point(at.r, at.c); drag = { kind: 'point', at }; capture(e); return; }
  if (e.pointerType === 'touch') return; // a finger scrolls; a tap selects (click, below)
  e.preventDefault();
  finish(); layer.focus({ preventScroll: true });
  if (e.target.classList.contains('handle')) { drag = { kind: 'fill', from: area() }; capture(e); return; }
  begin(at, e.shiftKey);
  drag = { kind: at.r < 0 ? 'cols' : at.c < 0 ? 'rows' : 'cells' };
  capture(e);
});
function begin(at, extend) {
  if (at.r < 0 && at.c < 0) return;
  if (at.r < 0) select(0, extend ? sel.c : at.c, rows - 1, at.c, false);
  else if (at.c < 0) select(extend ? sel.r : at.r, 0, at.r, cols - 1, false);
  else if (extend) select(sel.r, sel.c, at.r, at.c);
  else select(at.r, at.c);
}
layer.addEventListener('click', (e) => { if (e.pointerType === 'touch' && !drag) { finish(); begin(cellAt(e), false); layer.focus({ preventScroll: true }); } });
layer.addEventListener('dblclick', (e) => {
  if (e.target.classList.contains('grip')) return;
  const at = cellAt(e);
  if (at.r >= 0 && at.c >= 0 && !editing) startEditing();
});
const capture = (e) => { layer.setPointerCapture(e.pointerId); };
let edge = null;
function dragTo(e) {
  const box = layer.getBoundingClientRect(), at = cellAt({ clientX: Math.max(box.left + HEAD_W + 1, Math.min(box.right - 2, e.clientX)), clientY: Math.max(box.top + HEAD_H + 1, Math.min(box.bottom - 2, e.clientY)) });
  // Past the edge, the sheet scrolls along.
  const dx = e.clientX > box.right - 8 ? 1 : e.clientX < box.left + HEAD_W ? -1 : 0, dy = e.clientY > box.bottom - 8 ? 1 : e.clientY < box.top + HEAD_H ? -1 : 0;
  clearTimeout(edge);
  if ((dx || dy) && drag.kind !== 'width') { scroller.scrollBy(dx * 40, dy * ROW * 2); edge = setTimeout(() => { if (drag) dragTo(e); }, 60); }
  if (drag.kind === 'cells') select(sel.r, sel.c, at.r, at.c, false);
  else if (drag.kind === 'cols') select(0, sel.c, rows - 1, at.c, false);
  else if (drag.kind === 'rows') select(sel.r, 0, at.r, cols - 1, false);
  else if (drag.kind === 'point') point(drag.at.r, drag.at.c, at.r, at.c);
  else if (drag.kind === 'fill') {
    const f = drag.from, down = Math.max(at.r - f.r2, f.r1 - at.r), across = Math.max(at.c - f.c2, f.c1 - at.c);
    dragFill = down <= 0 && across <= 0 ? null : down >= across ? { ...f, r1: Math.min(f.r1, at.r), r2: Math.max(f.r2, at.r) } : { ...f, c1: Math.min(f.c1, at.c), c2: Math.max(f.c2, at.c) };
    drawSoon();
  }
}
layer.addEventListener('pointermove', (e) => { if (!drag) return; if (drag.kind === 'width') drag.move(e); else dragTo(e); });
for (const type of ['pointerup', 'pointercancel']) layer.addEventListener(type, () => {
  clearTimeout(edge);
  const was = drag, to = dragFill;
  drag = null; dragFill = null;
  if (type === 'pointerup' && was?.kind === 'fill' && to) fill(was.from, to);
  if (type === 'pointerup' && was?.kind === 'width') was.end();
  if (was) drawSoon();
});
function startResize(e) {
  const c = Number(e.target.parentElement.getAttribute('aria-colindex')) - 2, start = e.clientX, from = xs[c + 1] - xs[c];
  let w = from;
  const twice = drag === null && startResize.last?.c === c && e.timeStamp - startResize.last.t < 400;
  startResize.last = { c, t: e.timeStamp };
  // Every selected column takes the width given to one of them.
  const b = area(), group = b.r1 === 0 && b.r2 >= rows - 1 && c >= b.c1 && c <= b.c2 ? Array.from({ length: b.c2 - b.c1 + 1 }, (_, i) => b.c1 + i) : [c];
  if (twice) { edit([{ op: 'widths', sheet: sheet().id, set: Object.fromEntries(group.map((k) => [colName(k), fitWidth(k)])) }]); return; }
  drag = { kind: 'width',
    move(ev) { w = Math.round(Math.max(24, Math.min(1000, from + ev.clientX - start))); const by = w - (xs[c + 1] - xs[c]); for (let k = c + 1; k < xs.length; k++) xs[k] += by; drawSoon(); },
    end() { if (w !== from) edit([{ op: 'widths', sheet: sheet().id, set: Object.fromEntries(group.map((k) => [colName(k), w])) }]); } };
  capture(e);
}
function fitWidth(c) {
  let w = 40;
  for (let r = 0; r < values.size(index()).rows; r++) if (rawAt(r, c) !== undefined) { const f = shownFormat(r, c); measure.font = `${f.bold ? 600 : 400} 14px ${font}`; w = Math.max(w, measure.measureText(shown(r, c)).width + 16); }
  return Math.min(500, Math.ceil(w));
}

// --- changing cells -----------------------------------------------------------------------------------
const activeFormat = () => sheet().formats.get(cellName(sel.r, sel.c)) ?? {};
function format(patch) {
  finish();
  const set = {};
  if (each(target(), (r, c, name) => { const f = { ...sheet().formats.get(name), ...patch }; for (const k of Object.keys(f)) if (f[k] == null || f[k] === false) delete f[k]; set[name] = Object.keys(f).length ? f : null; })) edit(setFormats(set));
}
function clear() {
  const set = {};
  if (!each(inUse(area()), (r, c, name) => { if (rawAt(r, c) !== undefined) set[name] = null; })) return;
  if (Object.keys(set).length) edit(setCells(set));
}
function fillWithin(axis) {
  const b = target(), one = axis === 'row' ? b.r1 === b.r2 : b.c1 === b.c2;
  if (one) { const k = axis === 'row' ? 'r1' : 'c1'; if (b[k] > 0) fill({ ...b, [k]: b[k] - 1, [axis === 'row' ? 'r2' : 'c2']: b[k] - 1 }, { ...b, [k]: b[k] - 1 }, true); }
  else fill({ ...b, [axis === 'row' ? 'r2' : 'c2']: axis === 'row' ? b.r1 : b.c1 }, b, true);
}
/** Copy `from` over the rest of `to`: formulas move along, and 1, 2 goes on as 3, 4. */
function fill(from, to, copy = false) {
  const cells = {}, formats = {}, down = to.r1 !== from.r1 || to.r2 !== from.r2, n = down ? from.r2 - from.r1 + 1 : from.c2 - from.c1 + 1;
  const series = new Map(); // by row or column across the fill: how much each cell adds
  const line = (k) => {
    if (!series.has(k)) {
      const v = Array.from({ length: n }, (_, i) => (down ? rawAt(from.r1 + i, k) : rawAt(k, from.c1 + i))), number = v.every((x) => typeof x === 'number');
      const by = n > 1 && number ? v[1] - v[0] : 0, date = n === 1 && number && /^date/.test((down ? shownFormat(from.r1, k) : shownFormat(k, from.c1)).number ?? '');
      series.set(k, copy ? null : date ? { first: v[0], by: 1 } : n > 1 && number && v.every((x, i) => i === 0 || Math.abs(x - v[i - 1] - by) < 1e-9) ? { first: v[0], by } : null);
    }
    return series.get(k);
  };
  const ok = each(to, (r, c, name) => {
    if (r >= from.r1 && r <= from.r2 && c >= from.c1 && c <= from.c2) return;
    const i = down ? r - from.r1 : c - from.c1, k = ((i % n) + n) % n, [sr, sc] = down ? [from.r1 + k, c] : [r, from.c1 + k], raw = rawAt(sr, sc), run = line(down ? c : r);
    cells[name] = run ? Number((run.first + run.by * i).toPrecision(15)) : isFormula(raw) ? moveFormula(raw, r - sr, c - sc) : raw ?? null;
    formats[name] = sheet().formats.get(cellName(sr, sc)) ?? null;
  });
  if (ok && edit([...setCells(cells), ...setFormats(formats)])) { sel = { r: from.r1, c: from.c1, r2: to.r2, c2: to.c2 }; drawSoon(); }
}
/** The block of filled cells around the active one: what to sort when one cell is selected. */
function block() {
  let { r1, c1, r2, c2 } = area();
  if (r1 !== r2 || c1 !== c2) return inUse({ r1, c1, r2, c2 });
  const some = (a, b, c, d) => { for (let r = Math.max(0, a); r <= b; r++) for (let x = Math.max(0, c); x <= d; x++) if (rawAt(r, x) !== undefined) return true; return false; };
  for (let grew = true; grew;) {
    grew = false;
    if (r1 > 0 && some(r1 - 1, r1 - 1, c1 - 1, c2 + 1)) { r1--; grew = true; }
    if (r2 < rows - 1 && some(r2 + 1, r2 + 1, c1 - 1, c2 + 1)) { r2++; grew = true; }
    if (c1 > 0 && some(r1, r2, c1 - 1, c1 - 1)) { c1--; grew = true; }
    if (c2 < cols - 1 && some(r1, r2, c2 + 1, c2 + 1)) { c2++; grew = true; }
  }
  return { r1, c1, r2, c2 };
}
function sort(direction) {
  finish();
  const b = block(), i = index(), by = Math.max(b.c1, Math.min(b.c2, sel.c)), f = sheet().frozen.rows;
  if (b.r1 < f) b.r1 = f; // frozen rows are headings
  else {
    // So is a first row of words over a column that isn't.
    const words = (r) => Array.from({ length: b.c2 - b.c1 + 1 }, (_, k) => values.valueAt(i, r, b.c1 + k));
    if (b.r2 > b.r1 && words(b.r1).every((v) => typeof v === 'string') && (words(b.r1 + 1).some((v) => typeof v === 'number') || (sheet().formats.get(cellName(b.r1, b.c1))?.bold && !sheet().formats.get(cellName(b.r1 + 1, b.c1))?.bold))) b.r1++;
  }
  if (b.r2 <= b.r1) { say('There is nothing to sort here'); return; }
  const key = (r) => { const v = values.valueAt(i, r, by); return v instanceof CellError ? v.code : v; };
  const order = Array.from({ length: b.r2 - b.r1 + 1 }, (_, k) => b.r1 + k).map((r) => [r, key(r)])
    .sort(([a, x], [z, y]) => (x == null) - (y == null) || (x == null ? 0 : direction * compare(x, y)) || a - z).map(([r]) => r);
  const cells = {}, formats = {};
  const ok = each(b, (r, c, name) => {
    const from = order[r - b.r1];
    if (from === r) return;
    const raw = rawAt(from, c);
    cells[name] = isFormula(raw) ? moveFormula(raw, r - from, 0) : raw ?? null;
    formats[name] = sheet().formats.get(cellName(from, c)) ?? null;
  });
  if (ok && Object.keys(cells).length) edit([...setCells(cells), ...setFormats(formats)]);
  if (ok) { select(b.r1, by, b.r2, by, false); say(`Sorted ${rangeName(b)} by column ${colName(by)}`); }
}
function lines(op, axis, after = false) {
  finish();
  const b = area(), [lo, hi] = axis === 'row' ? [b.r1, b.r2] : [b.c1, b.c2], count = hi - lo + 1;
  if (count >= (axis === 'row' ? rows : cols) - 1) { say(axis === 'row' ? 'Select the rows first' : 'Select the columns first'); return; }
  if (!edit([{ op, sheet: sheet().id, axis, at: after ? hi + 1 : lo, count }])) return;
  if (op === 'insert' && after) { if (axis === 'row') select(hi + 1, sel.c); else select(sel.r, hi + 1); }
  else if (op === 'remove') select(axis === 'row' ? lo : sel.r, axis === 'row' ? sel.c : lo);
}
function decimals(by) {
  const f = activeFormat(), v = values.valueAt(index(), sel.r, sel.c);
  const now = f.decimals ?? (f.number === 'currency' || f.number === 'number' ? 2 : f.number === 'percent' ? 0 : typeof v === 'number' ? (display(v).split('.')[1] ?? '').length : 0);
  format({ decimals: Math.max(0, Math.min(10, now + by)) });
}
const RUNS = {
  undo: () => undo(done, 'undo'), redo: () => undo(undone, 'redo'),
  bold: () => format({ bold: !activeFormat().bold }), italic: () => format({ italic: !activeFormat().italic }), strike: () => format({ strike: !activeFormat().strike }),
  left: () => format({ align: activeFormat().align === 'left' ? null : 'left' }), center: () => format({ align: activeFormat().align === 'center' ? null : 'center' }), right: () => format({ align: activeFormat().align === 'right' ? null : 'right' }),
  fewer: () => decimals(-1), more: () => decimals(1),
  sortUp: () => sort(1), sortDown: () => sort(-1),
  rowAbove: () => lines('insert', 'row'), rowBelow: () => lines('insert', 'row', true), colLeft: () => lines('insert', 'col'), colRight: () => lines('insert', 'col', true),
  deleteRows: () => lines('remove', 'row'), deleteCols: () => lines('remove', 'col'),
  chart() {
    finish();
    const b = block();
    if (b.r1 === b.r2 && b.c1 === b.c2) { say('Select the cells to chart first'); return false; }
    charts.add(rangeName(b));
    return false;
  },
  freezeRows: () => freeze({ rows: sel.r + 1 }), freezeCols: () => freeze({ cols: sel.c + 1 }), unfreeze: () => freeze({ rows: 0, cols: 0 }),
  fit() { const b = area(), set = {}; for (let c = b.c1; c <= Math.min(b.c2, values.size(index()).cols - 1); c++) set[colName(c)] = fitWidth(c); if (Object.keys(set).length) edit([{ op: 'widths', sheet: sheet().id, set }]); },
  clearFormats() { finish(); const set = {}; if (each(target(), (r, c, name) => { if (sheet().formats.has(name)) set[name] = null; }) && Object.keys(set).length) edit(setFormats(set)); },
};
function freeze(to) {
  const f = { ...sheet().frozen, ...to };
  if (f.rows > MAX_FROZEN || f.cols > MAX_FROZEN) { say(`At most ${MAX_FROZEN} rows or columns can be frozen`); return; }
  finish(); if (edit([{ op: 'freeze', sheet: sheet().id, ...f }])) { scroller.scrollTop = 0; scroller.scrollLeft = 0; }
}
// --- charts --------------------------------------------------------------------------------------------
charts = sheetCharts({
  book: () => book, values: () => values, sheet, index, editable: () => can.edit, edit, finish, reveal, say, head: { x: HEAD_W, y: HEAD_H },
  place: (r, c) => { if (r >= rows || c >= cols) { extra = { rows: Math.max(extra.rows, r + 40), cols: Math.max(extra.cols, c + 6) }; layout(); } const f = sheet().frozen; return { ...placeOf(r, c), frozenRow: r < f.rows, frozenCol: c < f.cols }; },
  frozen: () => { const f = sheet().frozen; return { x: HEAD_W + xs[f.cols], y: HEAD_H + f.rows * ROW }; },
  size: () => ({ w: scroller.clientWidth, h: scroller.clientHeight }),
  /** The cell whose corner is nearest a point of the layer. */
  cellAt(x, y) {
    const f = sheet().frozen, gx = Math.max(0, x - HEAD_W + (x - HEAD_W < xs[f.cols] ? 0 : scroller.scrollLeft)), gy = Math.max(0, y - HEAD_H + (y - HEAD_H < f.rows * ROW ? 0 : scroller.scrollTop)), c = colAt(gx);
    return { r: Math.min(rows - 1, Math.round(gy / ROW)), c: Math.min(cols - 1, gx - xs[c] > (xs[c + 1] - xs[c]) / 2 ? c + 1 : c) };
  },
  range: () => rangeName(inUse(area())),
  focusGrid: () => layer.focus({ preventScroll: true }), redraw: drawSoon,
});

$('doc-tools').addEventListener('mousedown', (e) => { if (e.target.closest('[data-run]')) e.preventDefault(); });
document.addEventListener('click', (e) => {
  const run = e.target.closest('[data-run]')?.dataset.run, tabRun = e.target.closest('[data-tab]')?.dataset.tab;
  if (run && RUNS[run]() !== false) layer.focus({ preventScroll: true });
  if (tabRun) { finish(); TAB_RUNS[tabRun](); }
});
$('number-format').onchange = (e) => { const v = e.target.value; format({ number: v || null, decimals: null, currency: v === 'currency' ? activeFormat().currency ?? 'USD' : null }); layer.focus(); };
for (const [id, key] of [['text-color', 'color'], ['fill-color', 'fill']]) $(id).querySelector('ul').addEventListener('click', (e) => { const b = e.target.closest('[data-color]'); if (b) { format({ [key]: b.dataset.color || null }); layer.focus(); } });

$('cell-name').addEventListener('keydown', async (e) => {
  if (e.key === 'Escape') { layer.focus(); drawSoon(); return; }
  if (e.key !== 'Enter') return;
  const [hit] = refsIn(`=${e.target.value.trim()}`), to = hit && (hit.sheet == null ? sheet() : byName(hit.sheet));
  if (!to) { say('Type a cell or range, such as B12 or A1:C5'); return; }
  finish(); layer.focus(); openTab(to.id); select(hit.r1, hit.c1, Math.min(hit.r2, rows - 1), Math.min(hit.c2, cols - 1), false); reveal(hit.r1, hit.c1);
});
$('cell-name').addEventListener('focus', (e) => e.target.select());

/** What a cell of a file or of pasted text holds. 00123 is a code, not a number. */
const parseData = (text) => (/^0\d+$/.test(text) ? { value: text } : parseInput(text));

// --- copy and paste -----------------------------------------------------------------------------------
const CLIP = 'application/x-html-server-sheet';
const onGrid = () => document.activeElement === layer;
function copyOut(e, cut) {
  if (!onGrid()) return;
  e.preventDefault();
  const b = inUse(area()), text = [], cells = [], formats = [];
  if (!each(b, (r, c, name) => { if (c === b.c1) { text.push([]); cells.push([]); formats.push([]); } text.at(-1).push(shown(r, c)); cells.at(-1).push(rawAt(r, c) ?? null); formats.at(-1).push(sheet().formats.get(name) ?? null); })) return;
  e.clipboardData.setData('text/plain', writeDelimited(text, '\t'));
  e.clipboardData.setData(CLIP, JSON.stringify({ r: b.r1, c: b.c1, cut, cells, formats }));
  if (cut && can.edit) clear();
}
document.addEventListener('copy', (e) => copyOut(e, false));
document.addEventListener('cut', (e) => copyOut(e, true));
document.addEventListener('paste', (e) => {
  if (!onGrid()) return;
  e.preventDefault();
  if (!can.edit) { say('You can read this sheet, not change it'); return; }
  const own = e.clipboardData.getData(CLIP), b = area();
  let clip = null;
  try { clip = own ? JSON.parse(own) : null; } catch { /* the text will do */ }
  clip ??= (() => { const all = readDelimited(e.clipboardData.getData('text/plain'), '\t').map((row) => row.map(parseData)); return { typed: true, cells: all.map((row) => row.map((v) => v.value)), formats: all.map((row) => row.map((v) => v.format ?? null)) }; })();
  const h = clip.cells.length, w = Math.max(0, ...clip.cells.map((r) => r.length));
  if (!h || !w) return;
  // One block goes in as many times as the selection holds it.
  const tall = (b.r2 - b.r1 + 1) % h ? h : b.r2 - b.r1 + 1, wide = (b.c2 - b.c1 + 1) % w ? w : b.c2 - b.c1 + 1;
  const to = { r1: b.r1, c1: b.c1, r2: b.r1 + tall - 1, c2: b.c1 + wide - 1 };
  if (to.r2 >= MAX_ROWS || to.c2 >= MAX_COLS) { say('That goes past the edge of the sheet'); return; }
  const cells = {}, formats = {};
  if (!each(to, (r, c, name) => {
    const y = (r - to.r1) % h, x = (c - to.c1) % w, v = clip.cells[y][x] ?? null, f = clip.formats[y]?.[x] ?? null;
    cells[name] = isFormula(v) && !clip.typed && !clip.cut ? moveFormula(v, r - (clip.r + y), c - (clip.c + x)) : v;
    if (!clip.typed) formats[name] = f; else if (f && !sheet().formats.get(name)?.number) formats[name] = { ...sheet().formats.get(name), ...f };
  })) return;
  if (edit([...setCells(cells), ...setFormats(formats)])) select(to.r1, to.c1, to.r2, to.c2, false);
});

// --- finding ---------------------------------------------------------------------------------------------
let found = [], foundAt = 0;
function openFind() { finish(); $('find').hidden = false; $('find-text').focus(); $('find-text').select(); lookFor(); }
function closeFind() { $('find').hidden = true; layer.focus(); drawSoon(); }
function lookFor() {
  const want = $('find-text').value.trim().toLowerCase();
  found = [];
  if (want) book.sheets.forEach((s, i) => { for (const [k, raw] of s.cells) { const v = values.value(i, k); if (display(v, s.formats.get(k)).toLowerCase().includes(want) || (isFormula(raw) && raw.toLowerCase().includes(want))) { const [ref] = refsIn(`=${k}`); found.push({ tab: s.id, i, r: ref.r1, c: ref.c1 }); } } });
  found.sort((a, b) => (a.tab !== tab) - (b.tab !== tab) || a.i - b.i || a.r - b.r || a.c - b.c);
  foundAt = 0; showFound(false);
}
function showFound(go = true) {
  $('find-count').textContent = !$('find-text').value.trim() ? '' : found.length ? `${foundAt + 1} of ${found.length}` : 'Not found';
  const hit = found[foundAt];
  if (hit && go) { openTab(hit.tab); select(hit.r, hit.c); } else if (hit?.tab === tab) reveal(hit.r, hit.c);
  drawSoon();
}
const nextFound = (by) => { if (!found.length) return; if (nextFound.gone) foundAt = (foundAt + by + found.length) % found.length; nextFound.gone = true; showFound(); };
$('find-text').addEventListener('input', () => { nextFound.gone = false; lookFor(); });
$('find').addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); closeFind(); } else if (e.key === 'Enter' && e.target === $('find-text')) { e.preventDefault(); nextFound(e.shiftKey ? -1 : 1); } });
$('find').addEventListener('click', (e) => { const go = e.target.closest('[data-find]')?.dataset.find; if (go === 'close') closeFind(); else if (go) nextFound(Number(go)); });

// --- the connection ------------------------------------------------------------------------------------------
const initials = (name) => String(name || 'G').replace(/@.*/, '').slice(0, 2).toUpperCase();
function lost(why) {
  const typedIn = waiting.filter((s) => s.op === 'cells').flatMap((s) => Object.entries(s.set).filter(([, v]) => v !== null).map(([k, v]) => `${base.sheets.find((x) => x.id === s.sheet)?.name ?? 'New tab'}!${k}\t${editText(v)}`)).slice(0, 500).join('\n');
  if (!typedIn) { if (why) say(why); return; }
  const kept = el('textarea', { value: typedIn, readOnly: true, rows: 4, ariaLabel: 'What you typed' });
  problem(`${why || 'This sheet changed while you were away.'} What you typed was not kept:`, kept, el('button', { type: 'button', textContent: 'Copy', onclick: async () => { try { await navigator.clipboard.writeText(typedIn); say('Copied'); } catch { kept.select(); } } }), ' ', el('button', { type: 'button', textContent: 'Dismiss', onclick: () => problem() }));
}
const live = livePage({ auth, editor, on: {
  peers(peers) {
    const names = [...new Set([...peers.values()].map((p) => p.name))];
    $('who').hidden = !names.length;
    $('who').replaceChildren(...names.slice(0, 5).map((name) => { const s = el('span', { className: 'who', textContent: initials(name), title: name, role: 'img', ariaLabel: name }); s.style.background = colorOf(name); return s; }), ...(names.length > 5 ? [el('span', { className: 'who more', textContent: `+${names.length - 5}` })] : []));
    lastSent = ''; presenceSoon();
  },
  presence(id, peer, at) {
    const n = at?.b, ok = peer && typeof at?.t === 'string' && Array.isArray(n) && n.length === 4 && n.every((x) => Number.isSafeInteger(x) && x >= 0 && x < MAX_ROWS);
    if (ok) peersAt.set(id, { name: peer.name, tab: at.t, box: { r1: n[0], c1: n[1], r2: n[2], c2: n[3] } }); else peersAt.delete(id);
    drawSoon();
  },
  allowed(m) {
    can = m.can; version = { base: m.base, unsaved: m.unsaved };
    if (!can.edit && editing) stopEditing();
    $('doc-tools').hidden = !can.edit; $('sheet-main').hidden = false;
    document.body.classList.toggle('reading', !can.edit);
    for (const b of document.querySelectorAll('[data-edits]')) b.hidden = !can.edit;
    const first = !opened;
    opened = true; tabsDrawn = '';
    changed(); status();
    if (first) layer.focus({ preventScroll: true });
  },
  status, people() {}, error: say, lost, comments() {},
  state(m) { version = { base: m.base, unsaved: m.unsaved }; status(); },
  saved(m) { version = { base: m.version, unsaved: false }; if (m.note !== 'autosaved') say(`Saved as v${m.version}${m.by ? ` by ${m.by}` : ''}`); status(); },
  closed: () => load(),
} });
let presenceTimer = null, lastSent = '';
function presenceSoon() {
  presenceTimer ||= setTimeout(() => {
    presenceTimer = null;
    const b = area(), at = { t: tab, b: [b.r1, b.c1, b.r2, b.c2] }, text = JSON.stringify(at);
    if (text === lastSent || !live.synced || !live.peers.size) return;
    lastSent = text; live.presence(at);
  }, 120);
}
function status() {
  const { synced } = live, pending = waiting.length > 0, p = $('doc-status');
  if (!opened && live.failures > 3 && $('problem').hidden) problem('This sheet can’t be opened for editing: the connection to the server keeps failing. ', el('a', { href: `/pages/${path(SLUG)}?raw=1`, textContent: 'Read the published version' }));
  const text = !opened ? '' : !synced ? (pending ? 'Offline · Keep this tab open' : 'Offline') : pending ? 'Saving…' : can.edit ? 'Saved' : 'View only';
  if (p.textContent !== text) p.textContent = text;
  p.classList.toggle('off', opened && !synced);
  p.title = !can.edit || version.base == null ? '' : version.unsaved ? `Kept as you type. v${version.base} is the latest version: the next is made a minute after the last edit.` : `v${version.base} has every edit.`;
  $('doc-facts').textContent = [version.base && `v${version.base}`, meta && (meta.visibility === 'team' ? meta.team : meta.visibility), `${book.sheets.length} tab${book.sheets.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
}

// --- menus and dialogs ------------------------------------------------------------------------------------------
function menuOf(button, list) {
  const items = () => [...list.querySelectorAll('[role^="menuitem"]')].filter((i) => !i.hidden && !i.parentElement.hidden);
  const open = (on) => { list.hidden = !on; button.setAttribute('aria-expanded', String(on)); if (on) items()[0]?.focus(); };
  button.onclick = () => { if (list.hidden) finish(); open(list.hidden); };
  document.addEventListener('click', (e) => { if (!list.hidden && !button.parentElement.contains(e.target)) open(false); });
  list.addEventListener('click', (e) => { if (e.target.closest('[role^="menuitem"]')) open(false); });
  list.addEventListener('keydown', (e) => {
    const all = items(), at = all.indexOf(document.activeElement), to = { ArrowDown: at + 1, ArrowRight: at + 1, ArrowUp: at - 1, ArrowLeft: at - 1, Home: 0, End: all.length - 1 }[e.key];
    if (e.key === 'Escape') { e.stopPropagation(); open(false); button.focus(); } else if (to != null) { e.preventDefault(); all[(to + all.length) % all.length]?.focus(); }
  });
}
menuOf($('page-menu-btn'), $('page-menu'));
for (const menu of document.querySelectorAll('.doc-menu')) menuOf(menu.querySelector('button'), menu.querySelector('ul'));
// A right click opens the same menu of rows and columns, at the pointer.
layer.addEventListener('contextmenu', (e) => {
  if (!can.edit) return;
  e.preventDefault();
  const at = cellAt(e), b = area(), inside = (at.r < 0 || (at.r >= b.r1 && at.r <= b.r2)) && (at.c < 0 || (at.c >= b.c1 && at.c <= b.c2));
  finish(); if (!inside) begin(at, false);
  const list = $('lines-menu').querySelector('ul');
  $('lines-menu').querySelector('button').click();
  if (list.hidden) $('lines-menu').querySelector('button').click();
  list.style.cssText = `position:fixed;right:auto;left:${Math.min(e.clientX, innerWidth - 250)}px;top:${Math.max(8, Math.min(e.clientY, innerHeight - list.offsetHeight - 8))}px`;
});
$('lines-menu').querySelector('button').addEventListener('click', () => { $('lines-menu').querySelector('ul').style.cssText = ''; });

function askText(title, label, value, action) {
  return new Promise((resolve) => {
    const field = el('input', { type: 'text', value, maxLength: 200, autocomplete: 'off' });
    const dialog = el('dialog', { className: 'move-dialog doc-dialog' }, el('form', { method: 'dialog' }, el('div', { className: 'dialog-fields' }, el('h2', { id: 'ask-title', textContent: title }), el('label', {}, label, field)),
      el('div', { className: 'move-buttons' }, el('button', { type: 'button', textContent: 'Cancel', onclick: () => dialog.close('') }), el('button', { type: 'submit', value: 'ok', className: 'primary', textContent: action }))));
    dialog.setAttribute('aria-labelledby', 'ask-title');
    dialog.addEventListener('close', () => { dialog.remove(); resolve(dialog.returnValue === 'ok' ? field.value.trim() : null); });
    document.body.append(dialog); dialog.showModal(); field.select();
  });
}
const save = (blob, name) => { const url = URL.createObjectURL(blob); el('a', { href: url, download: name }).click(); setTimeout(() => URL.revokeObjectURL(url), 10000); };
async function copyLink(page = meta) {
  const url = linkToSend(page ?? { visibility: 'public', url: `/pages/${path(SLUG)}` });
  try { await navigator.clipboard.writeText(url); say('Link copied'); return true; } catch { prompt('Copy this link', url); return false; }
}
const fileName = (ext, more = '') => `${document.title}${more}.${ext}`.replace(/[\\/:*?"<>|]+/g, '-');
const ACTIONS = {
  copy: () => copyLink(),
  share: async () => (await import('./share.js')).openShare({ slug: meta?.slug ?? SLUG, title: document.title, version: version.base ?? meta?.latest_version, api: json, copy: copyLink, changed: describe }),
  save: async () => { const note = await askText('Save a version', 'What changed (optional)', '', 'Save'); if (note != null) saveNow(note); },
  title: async () => { const title = await askText('Change the title', 'Title', book.title, 'Change'); if (title && title !== book.title) edit([{ op: 'title', title }]); },
  import: () => $('csv-file').click(),
  async excel() {
    finish();
    const { XLSX_TYPE, writeXlsx } = await import('./sheet-xlsx.js');
    save(new Blob([await writeXlsx(book)], { type: XLSX_TYPE }), fileName('xlsx'));
  },
  export() {
    finish();
    const s = sheet(), { rows: n, cols: m } = values.size(index()), plain = (r, c) => { const v = values.valueAt(index(), r, c), f = shownFormat(r, c); return typeof v === 'number' && !/^date/.test(f.number ?? '') ? String(v) : display(v, f); };
    save(new Blob(['\uFEFF', writeDelimited(Array.from({ length: n }, (_, r) => Array.from({ length: m }, (_, c) => plain(r, c))))], { type: 'text/csv' }), fileName('csv', ` - ${s.name}`));
  },
  find: openFind,
  move: () => openMove([meta.slug], (out) => { location.href = editingAddress(out[0].slug, 'sheet'); }),
  async trash() {
    if (!await ask({ title: `Move “${document.title}” to the trash?`, points: ['You can restore it from there.'], action: 'Move to trash' })) return;
    const page = await json(api(), { method: 'DELETE' });
    try { sessionStorage.setItem('last-trash', JSON.stringify([page.slug, page.updated_at])); } catch { /* Restore is still available */ }
    location.replace('/account/trash');
  },
};
document.addEventListener('click', async (e) => { const run = ACTIONS[e.target.closest('[data-act]')?.dataset.act]; if (run) try { await run(); } catch (err) { say(err.message); } });
$('csv-file').onchange = (e) => { const file = e.target.files[0]; e.target.value = ''; if (file) importFile(file).catch((err) => say(err.message)); };
const main = $('sheet-main'), carriesFile = (e) => can.edit && e.dataTransfer?.types.includes('Files');
main.addEventListener('dragover', (e) => { if (carriesFile(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; main.classList.add('dropping'); } });
main.addEventListener('dragleave', (e) => { if (!main.contains(e.relatedTarget)) main.classList.remove('dropping'); });
main.addEventListener('drop', (e) => { main.classList.remove('dropping'); if (carriesFile(e)) { e.preventDefault(); if (e.dataTransfer.files[0]) importFile(e.dataTransfer.files[0]).catch((err) => say(err.message)); } });
/** A file's tabs, after the open one and in one change; in place of the only tab if that is empty. */
async function importFile(file) {
  if (/\.xls[xm]?$/i.test(file.name)) return importExcel(file);
  if (!/^text\/|^$|csv|excel/.test(file.type) || /\.(ods|numbers|xlsb)$/i.test(file.name)) { say('Import an Excel (.xlsx) or CSV file'); return; }
  if (file.size > 5e6) { say('Import a file of at most 5 MB'); return; }
  const list = readDelimited(await file.text()), cells = {}, formats = {};
  if (list.length > MAX_ROWS || list.some((r) => r.length > MAX_COLS)) { say(`A tab holds ${MAX_ROWS.toLocaleString()} rows and ${MAX_COLS} columns: that file has more`); return; }
  // A file's cells are data: one that starts with "=" stays text.
  list.forEach((row, r) => row.forEach((t, c) => { const { value, format: f } = t[0] === '=' ? { value: `'${t}` } : parseData(t); if (value !== null) cells[cellName(r, c)] = value; if (f) formats[cellName(r, c)] = f; }));
  addTab(freshName(file.name.replace(/\.[^.]*$/, '')), { cells, formats });
  layer.focus();
}
async function importExcel(file) {
  say(`Reading ${file.name}…`);
  const { MAX_XLSX_BYTES, readXlsx } = await import('./sheet-xlsx.js');
  if (file.size > MAX_XLSX_BYTES) { say(`Import a file of at most ${MAX_XLSX_BYTES / 1024 / 1024} MB`); return; }
  const { sheets, notes } = await readXlsx(await file.arrayBuffer()), many = `${sheets.length} tab${sheets.length > 1 ? 's' : ''}`;
  if (notes.length && !await ask({ title: `Import ${many} with these changes?`, points: notes.map((n) => `${n[0].toUpperCase()}${n.slice(1)}.`), action: 'Import' })) return;
  finish();
  if (!can.edit) return;
  let from = fromContent({ title: '', sheets });
  const only = book.sheets.length === 1 && !sheet().cells.size && !sheet().formats.size && !Object.keys(sheet().charts).length ? sheet() : null;
  // A name another tab has here is changed, in the file's own formulas too.
  const free = (name) => { for (let n = 1; ; n++) { const t = n > 1 ? `${name.slice(0, 55)} ${n}` : name, is = (s) => s.name.toLowerCase() === t.toLowerCase(); if (!book.sheets.some((s) => s !== only && is(s)) && (n === 1 || !from.sheets.some(is))) return t; } };
  for (const s of from.sheets) { const name = free(s.name); if (name !== s.name) from = apply(from, [{ op: 'renameSheet', sheet: s.id, name }]); }
  const at = only ? 0 : index() + 1, first = only && from.sheets.some((s) => s.name.toLowerCase() === only.name.toLowerCase()) ? [{ op: 'renameSheet', sheet: only.id, name: freshName(`${only.name} old`) }] : [];
  const tabs = from.sheets.map((s, i) => tabSteps(s.name, { cells: Object.fromEntries(s.cells), formats: Object.fromEntries(s.formats), widths: s.widths, frozen: s.frozen, charts: s.charts }, at + i));
  const steps = [...first, ...tabs.flatMap((t) => t.steps), ...(only ? [{ op: 'removeSheet', sheet: only.id }] : [])];
  if (!fits(apply(book, steps))) { say('That would make the sheet larger than 900 KB, the most one holds. Import a smaller file.'); return; }
  if (!edit(steps)) return;
  openTab(tabs[0].id);
  layer.focus();
  say(`Imported ${many}`);
};
function saveNow(note = '') {
  if (!can.edit) return;
  if (!version.unsaved && !waiting.length) { say(`v${version.base} already has every edit`); return; }
  if (live.synced) live.save(note); else say('Offline: save again when the connection is back');
}
addEventListener('beforeunload', (e) => { if (editing) finish(); if (waiting.length) { e.preventDefault(); e.returnValue = true; } });

// --- opening it --------------------------------------------------------------------------------------------------------
async function describe() {
  meta = await json(`/api/artifacts/${encodeURIComponent(SLUG)}?summary=1`);
  for (const name of ['move', 'trash']) document.querySelector(`[data-act="${name}"]`).hidden = !meta.can_move;
  document.querySelector('[data-owner]').hidden = !meta.can_move;
  status();
}
/** Open it as whoever is signed in now, forgetting what anyone before could see. */
async function load() {
  const mine = ++epoch;
  problem(); if (editing) stopEditing();
  live.close();
  meta = null; opened = false; can = { edit: false }; base = book = EMPTY; waiting = []; done = []; undone = []; peersAt.clear(); found = [];
  $('sheet-main').hidden = $('doc-tools').hidden = $('signin').hidden = true;
  try {
    await describe();
    if (mine !== epoch) return;
    if (meta.kind !== 'sheet' || meta.synced || meta.state !== 'active') { location.replace(meta.kind === 'sheet' ? `/review/${path(meta.slug)}` : meta.url); return; }
    live.open(SLUG);
  } catch (e) {
    if (mine !== epoch) return;
    if ([401, 403, 404].includes(e.status)) {
      document.title = 'Sheet'; document.querySelector('.page-bar-title').textContent = 'Sheet';
      problem(auth.signedIn ? 'There is no such sheet, or this account can’t open it.' : 'There is no such sheet, or you need to sign in to open it.');
      $('signin').hidden = auth.signedIn || 'sso' in document.body.dataset; $('signin').open = true;
    } else problem(`This sheet could not be opened: ${e.message}. `, el('button', { type: 'button', textContent: 'Try again', onclick: load }));
  }
}
$('save-token').onclick = () => { auth.save($('tok').value); $('tok').value = ''; };
auth.subscribe(load);
load();
