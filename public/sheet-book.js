// A sheet's workbook: what is in its tabs, and every change that can be made to it. The
// server (src/live-sheets.js) and the editor (public/sheet.js) apply the same steps with the
// same code, so their copies stay the same; the editor also moves its own steps over other
// people's (`over`) and undoes them (`undoOf`).
//
// A book is { title, description, category, sheets: [{ id, name, cells, formats, widths, frozen, charts }] }
// and is never changed in place. cells: Map 'B3' -> number, string, true or false (a string
// starting with "=" is a formula). formats: Map 'B3' -> { number, decimals, currency, bold, ... }.
// Steps, each with the id of its `sheet`:
//   {op: 'cells', sheet, set: {B3: value or null}}     {op: 'formats', sheet, set: {B3: format or null}}
//   {op: 'chart', sheet, id, set: chart or null}: { type, range, title, at, width, height, stacked, by_row }
//   {op: 'insert' | 'remove', sheet, axis: 'row' | 'col', at, count}
//   {op: 'widths', sheet, set: {B: pixels or null}}    {op: 'freeze', sheet, rows, cols}
//   {op: 'addSheet', sheet, name, at}   {op: 'removeSheet', sheet}   {op: 'renameSheet', sheet, name}
//   {op: 'moveSheet', sheet, at}        {op: 'title', title}         {op: 'book', book} (the server's alone)
import { CURRENCIES, MAX_COLS, MAX_ROWS, cellName, colIndex, colName, isFormula, parseCell, parseRange, rangeName, refsIn, renameInFormula, shiftFormula } from './sheet-formulas.js';

export const MAX_SHEETS = 50, MAX_TEXT = 20000, MAX_FROZEN = 20, MAX_CHARTS = 30;
export const CHART_TYPES = ['column', 'bar', 'line', 'area', 'pie', 'scatter'], CHART_SIZE = { width: 480, height: 300 };
/** The largest book, as JSON: a page's content is at most 1 MB, and markup in it takes more room. */
export const MAX_BOOK_CHARS = 900 * 1024;
const NUMBERS = ['number', 'currency', 'percent', 'date', 'datetime', 'text'], ALIGNS = ['left', 'center', 'right'];
const HEX = /^#[0-9a-f]{6}$/i, COL = /^[A-Z]{1,2}$/;

export class SheetError extends Error {}
const bad = (message) => { throw new SheetError(message); };
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const quoted = (v) => JSON.stringify(String(v).slice(0, 40));

// --- checking what comes in ----------------------------------------------------------------
function cellValue(v, where) {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : bad(`${where} is not a number a cell can hold`);
  if (typeof v !== 'string') return bad(`${where} must be a number, text, true, false or null. A formula is text starting with "="`);
  if (v.length > MAX_TEXT) return bad(`${where} is longer than ${MAX_TEXT.toLocaleString('en')} characters`);
  return v === '' ? null : v;
}
const FORMAT = {
  number: (v) => NUMBERS.includes(v) || `one of ${NUMBERS.join(', ')}`,
  decimals: (v) => (Number.isInteger(v) && v >= 0 && v <= 10) || 'a whole number from 0 to 10',
  currency: (v) => CURRENCIES.includes(v) || `one of ${CURRENCIES.join(', ')}`,
  align: (v) => ALIGNS.includes(v) || `one of ${ALIGNS.join(', ')}`,
  color: (v) => (typeof v === 'string' && HEX.test(v)) || 'a colour such as #1a7f37',
  fill: (v) => (typeof v === 'string' && HEX.test(v)) || 'a colour such as #fff3bf',
};
for (const k of ['bold', 'italic', 'underline', 'strike']) FORMAT[k] = (v) => typeof v === 'boolean' || 'true or false';
/** A format with only what it may hold, its keys in one order, or null if that is nothing. */
function cellFormat(f, where) {
  if (f == null) return null;
  if (!isObject(f)) return bad(`${where} must be an object such as {"bold": true}`);
  const out = {};
  for (const k of Object.keys(f)) if (!Object.hasOwn(FORMAT, k)) bad(`${where}.${k.slice(0, 40)} is not a format; there are ${Object.keys(FORMAT).join(', ')}`);
  for (const [k, ok] of Object.entries(FORMAT)) {
    const v = f[k];
    if (v == null || v === false) continue;
    const said = ok(v);
    if (said !== true) bad(`${where}.${k} must be ${said}`);
    out[k] = typeof v === 'string' && v[0] === '#' ? v.toLowerCase() : v;
  }
  return Object.keys(out).length ? out : null;
}
const address = (name) => (/^[A-Z]{1,2}[1-9]\d*$/.test(name) && parseCell(name) ? name : bad(`${quoted(name)} is not a cell: they run from A1 to ${cellName(MAX_ROWS - 1, MAX_COLS - 1)}`));
const width = (v, where) => (v === null || (Number.isInteger(v) && v >= 24 && v <= 1000) ? v : bad(`${where} must be 24 to 1000 pixels`));
const frozenCount = (n) => (Number.isInteger(n) && n >= 0 && n <= MAX_FROZEN ? n : bad(`freeze 0 to ${MAX_FROZEN} rows or columns`));
/** The parts of a chart's range, "A1:A9,D1:D9": [{ sheet, r1, c1, r2, c2 }]. Null if it isn't one. */
export function chartAreas(range) {
  if (typeof range !== 'string' || range.length > 500) return null;
  const text = `=${range}`, refs = refsIn(text);
  let rest = '', from = 1;
  for (const f of refs) { rest += text.slice(from, f.at); from = f.end; }
  return refs.length && refs.length <= 20 && (rest + text.slice(from)).replace(/\s/g, '') === ','.repeat(refs.length - 1) ? refs.map(({ sheet, r1, c1, r2, c2 }) => ({ sheet, r1, c1, r2, c2 })) : null;
}
const CHART = ['type', 'range', 'title', 'at', 'width', 'height', 'stacked', 'by_row'];
/** A chart with only what it may hold, or null. */
function chartOf(v, where) {
  if (v === null) return null;
  if (!isObject(v)) return bad(`${where} must be an object such as {"type": "column", "range": "A1:B5"}`);
  for (const k of Object.keys(v)) if (k !== 'id' && !CHART.includes(k)) bad(`${where}.${k.slice(0, 40)} is not part of a chart; there are ${CHART.join(', ')}`);
  const type = v.type ?? 'column';
  if (!CHART_TYPES.includes(type)) bad(`${where}.type must be one of ${CHART_TYPES.join(', ')}`);
  if (v.range !== '#REF!' && !chartAreas(v.range)) bad(`${where}.range must be cells such as A1:B5, or A1:A5,D1:D5`);
  if (v.title != null && (typeof v.title !== 'string' || v.title.length > 200)) bad(`${where}.title must be text of at most 200 characters`);
  for (const k of ['stacked', 'by_row']) if (v[k] != null && typeof v[k] !== 'boolean') bad(`${where}.${k} must be true or false`);
  const size = (k, least, most) => { const n = v[k] ?? CHART_SIZE[k]; return Number.isInteger(n) && n >= least && n <= most ? n : bad(`${where}.${k} must be ${least} to ${most} pixels`); };
  return { type, range: v.range.trim(), ...(v.title?.trim() ? { title: v.title.trim() } : {}), at: address(v.at ?? 'A1'), width: size('width', 160, 2000), height: size('height', 120, 1500), ...(v.stacked ? { stacked: true } : {}), ...(v.by_row ? { by_row: true } : {}) };
}
const chartId = (id) => (typeof id === 'string' && /^[\w-]{1,24}$/.test(id) ? id : bad('a chart needs an id of 1 to 24 letters and digits'));
/** A chart's range passed through a change made to formulas; the parts whose cells are gone drop out. */
function chartRange(range, fn) {
  if (range === '#REF!') return range;
  const refs = refsIn(`=${range}`).map((f) => fn(`=${`=${range}`.slice(f.at, f.end)}`).slice(1)).filter((f) => !f.includes('#REF!'));
  return refs.length ? refs.join(',') : '#REF!';
}
function sheetName(name) {
  if (typeof name !== 'string' || !name.trim() || name.length > 60) return bad('a tab needs a name of 1 to 60 characters');
  return /[\x00-\x1f!]/.test(name) || /^'|'$/.test(name.trim()) ? bad('a tab\'s name can\'t hold "!" or start or end with an apostrophe') : name.trim();
}
const nameTaken = (sheets, name, but) => sheets.some((s) => s.id !== but && s.name.toLowerCase() === name.toLowerCase());
const text = (v, most) => (typeof v === 'string' ? v.slice(0, most) : '');

// --- to and from a page's content ------------------------------------------------------------
const emptySheet = (id, name) => ({ id, name, cells: new Map(), formats: new Map(), widths: {}, frozen: { rows: 0, cols: 0 }, charts: {} });

/** The book a page's content holds. Tabs get ids by their place; a tab may give `rows` (lists of values) as well as `cells`. */
export function fromContent(content) {
  if (!isObject(content)) bad('content must be an object');
  const list = content.sheets ?? [];
  if (!Array.isArray(list) || list.length > MAX_SHEETS) bad(`sheets must be a list of at most ${MAX_SHEETS}`);
  const sheets = [];
  list.forEach((s, i) => {
    const at = `sheets[${i}]`;
    if (!isObject(s)) bad(`${at} must be an object`);
    let name;
    try { name = sheetName(s.name ?? `Sheet${i + 1}`); } catch (e) { bad(`${at}.name: ${e.message}`); }
    if (nameTaken(sheets, name)) bad(`${at}.name: two tabs are named ${quoted(name)}`);
    const sheet = emptySheet(`s${i + 1}`, name);
    const put = (cell, v, where) => { v = cellValue(v, where); if (v === null) sheet.cells.delete(cell); else sheet.cells.set(cell, v); };
    (s.rows ?? []).forEach((row, r) => {
      if (!Array.isArray(row)) bad(`${at}.rows[${r}] must be a list of values`);
      if (r >= MAX_ROWS || row.length > MAX_COLS) bad(`${at}.rows is larger than ${MAX_ROWS} rows by ${MAX_COLS} columns`);
      row.forEach((v, c) => put(cellName(r, c), v, `${at}.rows[${r}][${c}]`));
    });
    for (const [cell, v] of Object.entries(s.cells ?? {})) put(address(cell), v, `${at}.cells.${cell}`);
    for (const [range, f] of Object.entries(s.formats ?? {})) {
      const where = `${at}.formats[${quoted(range)}]`, box = parseRange(range), format = cellFormat(f, where);
      if (!box) bad(`${where}: that is not a range such as A1:C1`);
      const r2 = Math.min(box.r2, box.r2 === MAX_ROWS - 1 ? Math.max(box.r1, lastRow(sheet)) : box.r2);
      const c2 = box.c2 === MAX_COLS - 1 && box.c1 === 0 ? lastCol(sheet) : box.c2;
      if ((r2 - box.r1 + 1) * (c2 - box.c1 + 1) > 50000) bad(`${where} covers too many cells`);
      if (format) for (let r = box.r1; r <= r2; r++) for (let c = box.c1; c <= c2; c++) { const n = cellName(r, c); sheet.formats.set(n, cellFormat({ ...sheet.formats.get(n), ...format }, where)); }
    }
    for (const [col, w] of Object.entries(s.widths ?? {})) {
      if (!COL.test(col)) bad(`${at}.widths: ${quoted(col)} is not a column`);
      sheet.widths[col] = width(w, `${at}.widths.${col}`);
    }
    if (s.frozen != null) sheet.frozen = { rows: frozenCount(s.frozen.rows ?? 0), cols: frozenCount(s.frozen.cols ?? 0) };
    if (s.charts != null && !Array.isArray(s.charts)) bad(`${at}.charts must be a list`);
    if (s.charts?.length > MAX_CHARTS) bad(`${at}.charts: a tab has at most ${MAX_CHARTS} charts`);
    for (const [n, c] of (s.charts ?? []).entries()) {
      const where = `${at}.charts[${n}]`, chart = chartOf(c, where) ?? bad(`${where} must be an object`);
      let id = c.id;
      if (id == null) { let k = n + 1; while (Object.hasOwn(sheet.charts, `chart${k}`) || s.charts.some((x) => x?.id === `chart${k}`)) k++; id = `chart${k}`; }
      if (Object.hasOwn(sheet.charts, chartId(id))) bad(`${where}: two charts have the id ${quoted(id)}`);
      if (c.at == null) chart.at = chartPlace(sheet);
      sheet.charts[id] = chart;
    }
    sheets.push(sheet);
  });
  if (!sheets.length) sheets.push(emptySheet('s1', 'Sheet1'));
  return { title: text(content.title, 200), description: text(content.description, 400), category: text(content.category, 60), sheets };
}
/** Where a chart goes when nobody says: right of the cells, under the charts there. */
export function chartPlace(sheet) {
  const c = sheet.cells.size ? Math.min(MAX_COLS - 1, lastCol(sheet) + 2) : 0;
  let r = 1;
  for (const { at, height } of Object.values(sheet.charts)) r = Math.max(r, parseCell(at).r + Math.ceil(height / 25) + 1);
  return cellName(Math.min(MAX_ROWS - 1, r), c);
}
const lastRow = (sheet) => { let n = 0; for (const k of sheet.cells.keys()) n = Math.max(n, parseCell(k).r); return n; };
const lastCol = (sheet) => { let n = 0; for (const k of sheet.cells.keys()) n = Math.max(n, parseCell(k).c); return n; };

const inOrder = (map) => [...map].map(([name, v]) => ({ name, v, ...parseCell(name) })).sort((a, b) => a.r - b.r || a.c - b.c);
/** Formats as few ranges: runs along a row, then equal runs in the rows below. */
function formatRanges(formats) {
  const out = [], open = new Map();
  let run = null;
  const close = () => {
    if (!run) return;
    const key = `${run.c1}:${run.c2}:${run.json}`, above = open.get(key);
    if (above && above.r2 === run.r1 - 1) above.r2 = run.r1; else { open.set(key, run); out.push(run); }
    run = null;
  };
  for (const { r, c, v } of inOrder(formats)) {
    const json = JSON.stringify(v);
    if (run && run.r1 === r && run.c2 === c - 1 && run.json === json) { run.c2 = c; continue; }
    close();
    run = { r1: r, r2: r, c1: c, c2: c, json, v };
  }
  close();
  return Object.fromEntries(out.map((o) => [rangeName(o), o.v]));
}
/** A book as a page's content: small, in reading order, and the same for the same book. */
export function toContent(book) {
  return {
    title: book.title || 'Untitled sheet', ...(book.description ? { description: book.description } : {}), ...(book.category ? { category: book.category } : {}),
    sheets: book.sheets.map((s) => {
      const formats = formatRanges(s.formats), widths = Object.fromEntries(Object.entries(s.widths).sort(([a], [b]) => colIndex(a) - colIndex(b)));
      return {
        name: s.name, cells: Object.fromEntries(inOrder(s.cells).map(({ name, v }) => [name, v])),
        ...(Object.keys(formats).length ? { formats } : {}), ...(Object.keys(widths).length ? { widths } : {}),
        ...(s.frozen.rows || s.frozen.cols ? { frozen: s.frozen } : {}),
        ...(Object.keys(s.charts).length ? { charts: Object.entries(s.charts).map(([id, c]) => ({ id, ...c })) } : {}),
      };
    }),
  };
}
/** To and from the JSON kept and sent, which has the tabs' ids. */
export const pack = (book) => ({ ...book, sheets: book.sheets.map((s) => ({ ...s, cells: Object.fromEntries(s.cells), formats: Object.fromEntries(s.formats) })) });
export const unpack = (json) => ({ ...json, sheets: json.sheets.map((s) => ({ charts: {}, ...s, cells: new Map(Object.entries(s.cells)), formats: new Map(Object.entries(s.formats)) })) });

const sameFormat = (a, b) => a === b || JSON.stringify(a) === JSON.stringify(b);
const sameMap = (a, b, eq) => { if (a === b) return true; if (a.size !== b.size) return false; for (const [k, v] of a) if (!b.has(k) || !eq(v, b.get(k))) return false; return true; };
export function sameBook(a, b) {
  return a === b || (a.title === b.title && a.description === b.description && a.category === b.category && a.sheets.length === b.sheets.length
    && a.sheets.every((s, i) => { const t = b.sheets[i]; return s === t || (s.name === t.name && s.frozen.rows === t.frozen.rows && s.frozen.cols === t.frozen.cols
      && sameMap(s.cells, t.cells, Object.is) && sameMap(s.formats, t.formats, sameFormat) && sameMap(new Map(Object.entries(s.widths)), new Map(Object.entries(t.widths)), Object.is)
      && sameMap(new Map(Object.entries(s.charts)), new Map(Object.entries(t.charts)), sameFormat)); }));
}

// --- steps -------------------------------------------------------------------------------------
const countOf = (axis) => (axis === 'row' ? MAX_ROWS : MAX_COLS);
/** Where a cell is after rows or columns go in or out: its new name, or null if it went. */
function moved(name, { op, axis, at, count }) {
  const p = parseCell(name), k = axis === 'row' ? 'r' : 'c';
  if (p[k] < at) return name;
  if (op === 'remove' && p[k] < at + count) return null;
  p[k] += op === 'insert' ? count : -count;
  return p[k] < countOf(axis) ? cellName(p.r, p.c) : null;
}
const movedCol = (col, step) => moved(`${col}1`, step)?.slice(0, -1) ?? null;
/** Where a chart is afterwards: one whose own row or column went stays where that was. */
function movedPlace(at, step) {
  const to = moved(at, step);
  if (to) return to;
  const p = parseCell(at), k = step.axis === 'row' ? 'r' : 'c';
  p[k] = step.op === 'remove' ? step.at : countOf(step.axis) - 1;
  return cellName(p.r, p.c);
}
const shifted = (formula, home, step, name) => shiftFormula(formula, { sheet: name, home, axis: step.axis, at: step.at, count: step.op === 'insert' ? step.count : -step.count });

/**
 * A book after these steps, each checked. Throws a SheetError, having changed nothing, if one
 * can't be made. `server`: whether a whole book may be put in place.
 */
export function apply(book, steps, { server = false } = {}) {
  let next = { ...book, sheets: [...book.sheets] };
  const mine = new Set(); // sheets copied already: safe to change
  const own = (id) => {
    const i = next.sheets.findIndex((s) => s.id === id);
    if (i < 0) bad('that tab was removed');
    if (!mine.has(id)) { const s = next.sheets[i]; next.sheets[i] = { ...s, cells: new Map(s.cells), formats: new Map(s.formats), widths: { ...s.widths }, frozen: { ...s.frozen }, charts: { ...s.charts } }; mine.add(id); }
    return next.sheets[i];
  };
  const rewrite = (fn) => { // every formula in the book, and every chart's range
    for (const { id } of next.sheets) {
      const s = next.sheets.find((x) => x.id === id);
      let changed = null;
      for (const [k, v] of s.cells) if (isFormula(v)) { const w = fn(v, s); if (w !== v) (changed ??= []).push([k, w]); }
      if (changed) { const mineNow = own(id); for (const [k, w] of changed) mineNow.cells.set(k, w); }
      for (const [k, c] of Object.entries(s.charts)) { const range = chartRange(c.range, (v) => fn(v, s)); if (range !== c.range) own(id).charts[k] = { ...c, range }; }
    }
  };
  for (const step of steps) {
    if (!isObject(step)) bad('a step must be an object');
    switch (step.op) {
      case 'cells': case 'formats': {
        if (!isObject(step.set)) bad('a step needs what to set');
        const s = own(step.sheet), map = s[step.op];
        for (const [k, raw] of Object.entries(step.set)) {
          const v = step.op === 'cells' ? cellValue(raw, address(k)) : cellFormat(raw, address(k));
          if (v === null) map.delete(k); else map.set(k, v);
        }
        break;
      }
      case 'chart': {
        const s = own(step.sheet), chart = chartOf(step.set, 'chart');
        if (chart) { if (!Object.hasOwn(s.charts, chartId(step.id)) && Object.keys(s.charts).length >= MAX_CHARTS) bad(`a tab has at most ${MAX_CHARTS} charts`); s.charts[step.id] = chart; } else delete s.charts[step.id];
        break;
      }
      case 'insert': case 'remove': {
        const { axis, at, count } = step;
        if ((axis !== 'row' && axis !== 'col') || !Number.isInteger(at) || !Number.isInteger(count) || at < 0 || count < 1 || at + count > countOf(axis)) bad('those rows or columns are outside the sheet');
        const s = own(step.sheet);
        if (step.op === 'insert') for (const k of s.cells.keys()) if (moved(k, step) === null) bad(`there is no room: a sheet has ${countOf(axis).toLocaleString('en')} ${axis === 'row' ? 'rows' : 'columns'}`);
        for (const part of ['cells', 'formats']) s[part] = new Map([...s[part]].map(([k, v]) => [moved(k, step), v]).filter(([k]) => k));
        if (axis === 'col') s.widths = Object.fromEntries(Object.entries(s.widths).map(([k, v]) => [movedCol(k, step), v]).filter(([k]) => k));
        for (const [k, c] of Object.entries(s.charts)) s.charts[k] = { ...c, at: movedPlace(c.at, step) };
        const f = axis === 'row' ? 'rows' : 'cols';
        if (at < s.frozen[f]) s.frozen[f] = step.op === 'insert' ? Math.min(MAX_FROZEN, s.frozen[f] + count) : Math.max(at, s.frozen[f] - count);
        rewrite((v, home) => shifted(v, home.name, step, s.name));
        break;
      }
      case 'widths': {
        if (!isObject(step.set)) bad('a step needs what to set');
        const s = own(step.sheet);
        for (const [k, w] of Object.entries(step.set)) { if (!COL.test(k)) bad(`${quoted(k)} is not a column`); if (width(w, k) === null) delete s.widths[k]; else s.widths[k] = w; }
        break;
      }
      case 'freeze': { const s = own(step.sheet); s.frozen = { rows: frozenCount(step.rows), cols: frozenCount(step.cols) }; break; }
      case 'addSheet': {
        const name = sheetName(step.name);
        if (typeof step.sheet !== 'string' || !/^[\w-]{1,24}$/.test(step.sheet) || next.sheets.some((s) => s.id === step.sheet)) bad('a new tab needs an id of its own');
        if (nameTaken(next.sheets, name)) bad(`there is a tab named ${quoted(name)} already`);
        if (next.sheets.length >= MAX_SHEETS) bad(`a sheet has at most ${MAX_SHEETS} tabs`);
        next.sheets.splice(Math.max(0, Math.min(next.sheets.length, Number.isInteger(step.at) ? step.at : next.sheets.length)), 0, emptySheet(step.sheet, name));
        mine.add(step.sheet);
        break;
      }
      case 'removeSheet': {
        const s = own(step.sheet);
        if (next.sheets.length === 1) bad('a sheet keeps at least one tab');
        next.sheets = next.sheets.filter((x) => x !== s);
        rewrite((v) => renameInFormula(v, s.name, null));
        break;
      }
      case 'renameSheet': {
        const s = own(step.sheet), name = sheetName(step.name), was = s.name;
        if (nameTaken(next.sheets, name, s.id)) bad(`there is a tab named ${quoted(name)} already`);
        s.name = name;
        rewrite((v) => renameInFormula(v, was, name));
        break;
      }
      case 'moveSheet': {
        const s = own(step.sheet);
        if (!Number.isInteger(step.at)) bad('say where the tab goes');
        next.sheets = next.sheets.filter((x) => x !== s);
        next.sheets.splice(Math.max(0, Math.min(next.sheets.length, step.at)), 0, s);
        break;
      }
      case 'title':
        if (typeof step.title !== 'string' || step.title.length > 200) bad('a title is at most 200 characters');
        next.title = step.title.trim();
        break;
      case 'book':
        if (!server) bad('that change can\'t be made here');
        next = unpack(step.book); next.sheets = [...next.sheets]; mine.clear();
        break;
      default: bad(`there is no step ${quoted(step.op)}`);
    }
  }
  return next;
}

/** Whether a book still fits in a page. */
export const fits = (book) => {
  let n = 0;
  for (const s of book.sheets) {
    n += Object.keys(s.charts).length ? JSON.stringify(s.charts).length : 0;
    for (const [k, v] of s.cells) { n += k.length + 5 + (typeof v === 'string' ? JSON.stringify(v).length + 2 : 12); if (n > MAX_BOOK_CHARS) return false; }
  }
  return n < MAX_BOOK_CHARS / 4 && book.sheets.every((s) => s.formats.size < 2000) ? true : new TextEncoder().encode(JSON.stringify(toContent(book)).replace(/</g, '\\u003c')).length <= MAX_BOOK_CHARS;
};

const sheetOf = (book, id) => book.sheets.find((s) => s.id === id);
/** The cells and formats that differ, as steps from `a` to `b`; both have the same tabs. */
function differences(a, b) {
  const steps = [];
  for (const t of b.sheets) {
    const s = sheetOf(a, t.id);
    if (!s || s === t) continue;
    for (const [part, eq] of [['cells', Object.is], ['formats', sameFormat]]) {
      if (s[part] === t[part]) continue;
      const set = {};
      for (const [k, v] of t[part]) if (!eq(s[part].get(k), v)) set[k] = v;
      for (const k of s[part].keys()) if (!t[part].has(k)) set[k] = null;
      if (Object.keys(set).length) steps.push({ op: part, sheet: t.id, set });
    }
    const set = {};
    for (const k of new Set([...Object.keys(s.widths), ...Object.keys(t.widths)])) if (s.widths[k] !== t.widths[k]) set[k] = t.widths[k] ?? null;
    if (Object.keys(set).length) steps.push({ op: 'widths', sheet: t.id, set });
    for (const k of new Set([...Object.keys(s.charts), ...Object.keys(t.charts)])) if (!sameFormat(s.charts[k], t.charts[k])) steps.push({ op: 'chart', sheet: t.id, id: k, set: t.charts[k] ?? null });
    if (s.frozen.rows !== t.frozen.rows || s.frozen.cols !== t.frozen.cols) steps.push({ op: 'freeze', sheet: t.id, ...t.frozen });
  }
  return steps;
}

/** The steps that take `book` back to what it was before `step`. */
export function undoOf(book, step) {
  const was = (part) => { const s = sheetOf(book, step.sheet); return { op: step.op, sheet: step.sheet, set: Object.fromEntries(Object.keys(step.set).map((k) => [k, (part === 'widths' ? s.widths[k] : s[part].get(k)) ?? null])) }; };
  // Undo what the step did to the shape, then put back whatever that alone doesn't.
  const back = (first) => [...first, ...differences(apply(apply(book, [step]), first), book)];
  switch (step.op) {
    case 'cells': case 'formats': case 'widths': return [was(step.op)];
    case 'chart': return [{ ...step, set: sheetOf(book, step.sheet).charts[step.id] ?? null }];
    case 'insert': return back([{ ...step, op: 'remove' }]);
    case 'remove': return back([{ ...step, op: 'insert' }]);
    case 'freeze': return [{ op: 'freeze', sheet: step.sheet, ...sheetOf(book, step.sheet).frozen }];
    case 'addSheet': return [{ op: 'removeSheet', sheet: step.sheet }];
    case 'removeSheet': return back([{ op: 'addSheet', sheet: step.sheet, name: sheetOf(book, step.sheet).name, at: book.sheets.findIndex((s) => s.id === step.sheet) }]);
    case 'renameSheet': return back([{ op: 'renameSheet', sheet: step.sheet, name: sheetOf(book, step.sheet).name }]);
    case 'moveSheet': return [{ op: 'moveSheet', sheet: step.sheet, at: book.sheets.findIndex((s) => s.id === step.sheet) }];
    case 'title': return [{ op: 'title', title: book.title }];
    default: return [];
  }
}

/**
 * A step moved over one that landed first: someone typing in B5 while a row goes in above
 * is typing in B6. `book` is the book `other` was applied to. Null if nothing is left of it.
 */
export function over(step, other, book) {
  const name = other.sheet && sheetOf(book, other.sheet)?.name;
  const formulas = (fn) => (step.op === 'chart' && step.set ? { ...step, set: { ...step.set, range: chartRange(step.set.range, fn) } } : step.op !== 'cells' ? step : { ...step, set: Object.fromEntries(Object.entries(step.set).map(([k, v]) => [k, isFormula(v) ? fn(v) : v])) });
  switch (other.op) {
    case 'insert': case 'remove': {
      const home = sheetOf(book, step.sheet)?.name ?? '';
      let s = formulas((v) => shifted(v, home, other, name));
      if (step.sheet !== other.sheet) return s;
      if (s.op === 'cells' || s.op === 'formats') {
        const set = Object.fromEntries(Object.entries(s.set).map(([k, v]) => [moved(k, other), v]).filter(([k]) => k));
        return Object.keys(set).length ? { ...s, set } : null;
      }
      if (s.op === 'chart') return s.set ? { ...s, set: { ...s.set, at: movedPlace(s.set.at, other) } } : s;
      if (s.op === 'widths' && other.axis === 'col') return { ...s, set: Object.fromEntries(Object.entries(s.set).map(([k, v]) => [movedCol(k, other), v]).filter(([k]) => k)) };
      if ((s.op === 'insert' || s.op === 'remove') && s.axis === other.axis) {
        const { at, count } = other;
        if (other.op === 'insert') return s.at >= at ? { ...s, at: s.at + count } : s.op === 'remove' && s.at + s.count > at ? { ...s, count: s.at + s.count > at ? at - s.at : s.count } : s;
        if (s.op === 'insert') return { ...s, at: s.at > at ? Math.max(at, s.at - count) : s.at };
        const end = Math.max(at, s.at + s.count > at + count ? s.at + s.count - count : Math.min(s.at + s.count, at)), from = s.at > at ? Math.max(at, s.at - count) : s.at;
        s = { ...s, at: from, count: end - from };
        return s.count > 0 ? s : null;
      }
      return s;
    }
    case 'removeSheet': return step.sheet === other.sheet ? null : formulas((v) => renameInFormula(v, name, null));
    case 'renameSheet': return formulas((v) => renameInFormula(v, name, other.name));
    case 'book': return step.sheet && step.op !== 'addSheet' && !other.book.sheets.some((s) => s.id === step.sheet) ? null : step;
    default: return step;
  }
}

/** The steps from a live book to a version published elsewhere: its cells where the tabs are the same, or all of it. */
export function toPublished(book, published) {
  if (sameBook(book, published)) return [];
  const steps = [], ids = new Map(book.sheets.map((s) => [s.name.toLowerCase(), s.id])), used = new Set(book.sheets.map((s) => s.id));
  const fresh = () => { let i = 1; while (used.has(`s${i}`)) i++; used.add(`s${i}`); return `s${i}`; };
  const target = { ...published, sheets: published.sheets.map((s) => ({ ...s, id: ids.get(s.name.toLowerCase()) ?? fresh() })) };
  const sameTabs = target.sheets.length === book.sheets.length && target.sheets.every((s, i) => s.id === book.sheets[i].id && s.name === book.sheets[i].name);
  if (!sameTabs || target.description !== book.description || target.category !== book.category) return [{ op: 'book', book: pack(target) }];
  if (target.title !== book.title) steps.push({ op: 'title', title: target.title });
  return [...steps, ...differences(book, target)];
}

// --- comma- and tab-separated text --------------------------------------------------------------
/** Rows of fields from CSV or pasted cells. The separator is a tab if there is one outside quotes, or the commonest of , and ;. */
export function readDelimited(input, separator) {
  const s = input.replace(/^\uFEFF/, '');
  if (!separator) {
    const bare = s.slice(0, 20000).replace(/"(?:[^"]|"")*"/g, ''), n = (ch) => bare.split(ch).length;
    separator = n('\t') > 1 ? '\t' : n(';') > n(',') ? ';' : ',';
  }
  const rows = [[]];
  let field = '', inQuotes = false, i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (inQuotes) {
      if (ch !== '"') field += ch;
      else if (s[i + 1] === '"') { field += '"'; i++; }
      else inQuotes = false;
    } else if (ch === '"' && field === '') inQuotes = true;
    else if (ch === separator) { rows.at(-1).push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && s[i + 1] === '\n') i++; rows.at(-1).push(field); field = ''; rows.push([]); }
    else field += ch;
    i++;
  }
  if (field !== '' || rows.at(-1).length) rows.at(-1).push(field); else rows.pop();
  return rows;
}
export const writeDelimited = (rows, separator = ',') => rows.map((row) => row.map((v) => (v.includes(separator) || /["\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v)).join(separator)).join(separator === ',' ? '\r\n' : '\n');
export { colName };
