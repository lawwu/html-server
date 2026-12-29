// The formulas of a sheet: reading them, working them out, and rewriting them when rows and
// columns move. Runs in the browser (the sheet editor and a published sheet) and on the
// server (reading a sheet's values for agents), so it imports nothing.
//
// A cell holds a number, a string, true or false. A string starting with "=" is a formula;
// one starting with "'" is the text after it. Dates are numbers, days since 1899-12-30, as
// Excel and Google Sheets count them, shown as dates by the cell's format.

export const MAX_ROWS = 10000, MAX_COLS = 702; // A to ZZ
export const ERRORS = ['#DIV/0!', '#N/A', '#NAME?', '#NULL!', '#NUM!', '#REF!', '#VALUE!', '#CYCLE!', '#SPILL!', '#ERROR!'];

/** What a formula that can't be worked out gives: a code to show in the cell, and why. */
export class CellError {
  constructor(code, message = '') { this.code = code; this.message = message; }
  toString() { return this.code; }
}
const err = (code, message) => new CellError(code, message);
const isErr = (v) => v instanceof CellError;
class Thrown extends Error { constructor(error) { super(error.message); this.error = error; } }
const fail = (code, message) => { throw new Thrown(err(code, message)); };

// --- addresses -------------------------------------------------------------------------
export function colName(c) {
  let s = '';
  for (let n = c + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
export function colIndex(name) {
  let n = 0;
  for (const ch of name.toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}
export const cellName = (r, c) => colName(c) + (r + 1);
/** 'B3' as { r: 2, c: 1 }, or null if it isn't a cell of a sheet. */
export function parseCell(name) {
  const m = /^\$?([A-Za-z]{1,3})\$?([1-9]\d{0,6})$/.exec(name);
  if (!m) return null;
  const r = Number(m[2]) - 1, c = colIndex(m[1]);
  return r < MAX_ROWS && c < MAX_COLS ? { r, c } : null;
}
/** 'A1:B3', 'A1', 'B:B' or '2:4' as { r1, c1, r2, c2 }, or null. */
export function parseRange(text) {
  const [a, b = a, more] = String(text).replace(/\$/g, '').split(':');
  if (more !== undefined) return null;
  if (/^[A-Za-z]{1,3}$/.test(a) && /^[A-Za-z]{1,3}$/.test(b) && text.includes(':')) return box(0, colIndex(a), MAX_ROWS - 1, colIndex(b));
  if (/^\d+$/.test(a) && /^\d+$/.test(b) && text.includes(':')) return box(Number(a) - 1, 0, Number(b) - 1, MAX_COLS - 1);
  const p = parseCell(a), q = parseCell(b);
  return p && q ? box(p.r, p.c, q.r, q.c) : null;
}
function box(r1, c1, r2, c2) {
  const b = { r1: Math.min(r1, r2), c1: Math.min(c1, c2), r2: Math.max(r1, r2), c2: Math.max(c1, c2) };
  return b.r1 >= 0 && b.c1 >= 0 && b.r2 < MAX_ROWS && b.c2 < MAX_COLS ? b : null;
}
export const rangeName = ({ r1, c1, r2, c2 }) => (r1 === r2 && c1 === c2 ? cellName(r1, c1) : `${cellName(r1, c1)}:${cellName(r2, c2)}`);
export const quoteSheet = (name) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !parseCell(name) ? name : `'${name.replace(/'/g, "''")}'`);

// --- dates -----------------------------------------------------------------------------
const DAY = 86400000, EPOCH = Date.UTC(1899, 11, 30);
export const dateSerial = (y, m, d) => {
  const t = new Date(Date.UTC(2000, 0, 1));
  t.setUTCFullYear(y, m - 1, d);
  return Math.round((t.getTime() - EPOCH) / DAY);
};
const serialDate = (n) => new Date(EPOCH + Math.round(n * DAY));
const DATE_RE = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/;
function parseDate(text) {
  let m = DATE_RE.exec(text), y, mo, d;
  if (m) [y, mo, d] = [+m[1], +m[2], +m[3]];
  else if ((m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text))) [mo, d, y] = [+m[1], +m[2], +m[3]];
  else return null;
  const n = dateSerial(y, mo, d), back = serialDate(n);
  if (back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  const time = m[4] ? (+m[4] * 3600 + +m[5] * 60 + +(m[6] || 0)) / 86400 : 0;
  return time < 1 ? { value: n + time, number: m[4] ? 'datetime' : 'date' } : null;
}

/**
 * What someone typed in a cell, as { value, format }: '1,200' is a number, '12%' is 0.12 shown
 * as a percentage, '2026-03-01' is a date. `value` is null for nothing.
 */
export function parseInput(text) {
  const t = String(text).trim();
  if (t === '') return { value: null };
  if (t[0] === '=' && t.length > 1) return { value: t };
  if (text[0] === "'") return { value: text };
  if (/^(true|false)$/i.test(t)) return { value: t.toLowerCase() === 'true' };
  const m = /^([-+]?)\s*([$€£¥]?)\s*([-+]?)(\d{1,3}(?:,\d{3})+|\d+|(?=\.\d))(\.\d*)?(e[-+]?\d+)?\s*(%?)$/i.exec(t);
  if (m && !(m[1] && m[3])) {
    let n = Number(`${m[4].replace(/,/g, '') || 0}${m[5] || ''}${m[6] || ''}`);
    if (Number.isFinite(n)) {
      if (m[1] === '-' || m[3] === '-') n = -n;
      if (m[7]) return { value: Number((n / 100).toPrecision(15)), format: { number: 'percent', decimals: Math.max(0, (m[5] || '').length - 1) } };
      if (m[2]) return { value: n, format: { number: 'currency', currency: { $: 'USD', '€': 'EUR', '£': 'GBP', '¥': 'JPY' }[m[2]] } };
      return m[4].includes(',') ? { value: n, format: { number: 'number', decimals: Math.max(0, (m[5] || '').length - 1) } } : { value: n };
    }
  }
  const date = parseDate(t);
  if (date) return { value: date.value, format: { number: date.number } };
  return { value: text };
}

/** A cell's value as it is edited: what, typed, would give it back. */
export function editText(value, format) {
  if (value == null) return '';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') {
    if (format?.number === 'percent') return `${Number((value * 100).toPrecision(15))}%`;
    if (format?.number === 'date' || format?.number === 'datetime') return formatPattern(value, format.number === 'date' || Number.isInteger(value) ? 'yyyy-mm-dd' : 'yyyy-mm-dd hh:mm:ss');
    return String(value);
  }
  if (value[0] === '=' || value[0] === "'") return value;
  const typed = parseInput(value).value;
  return typed === value ? value : `'${value}`;
}

// --- showing values --------------------------------------------------------------------
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const pad = (n, w = 2) => String(n).padStart(w, '0');
const clampDecimals = (d, or) => (Number.isInteger(d) && d >= 0 && d <= 10 ? d : or);
function grouped(n, decimals, commas = true) {
  const s = Math.abs(roundTo(n, decimals)).toFixed(decimals);
  if (s.includes('e')) return String(n);
  const [i, f] = s.split('.');
  const out = (commas ? i.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : i) + (f ? `.${f}` : '');
  return (n < 0 && /[1-9]/.test(s) ? '-' : '') + out;
}
function roundTo(n, d) {
  if (!Number.isFinite(n)) return n;
  const s = Math.abs(n) < 1e21 ? Number(`${Math.round(Number(`${Math.abs(n)}e${d}`))}e${-d}`) : Math.abs(n);
  return Number.isNaN(s) ? n : Math.sign(n) * s;
}

/** A number written by a pattern, as TEXT() takes them: '0.00', '#,##0', '0%', 'yyyy-mm-dd', 'mmm d'. */
export function formatPattern(n, pattern) {
  if (/[ymdhs]/i.test(pattern.replace(/"[^"]*"/g, '')) && !/[0#]/.test(pattern)) {
    const d = serialDate(n), twelve = /am\/pm/i.test(pattern), h = d.getUTCHours();
    let afterHour = false;
    return pattern.replace(/"([^"]*)"|am\/pm|y+|m+|d+|h+|s+/gi, (t, quoted) => {
      if (quoted !== undefined) return quoted;
      const k = t[0].toLowerCase(), w = t.length;
      if (k === 'a') return h < 12 ? 'AM' : 'PM';
      if (k === 'h') { afterHour = true; const v = twelve ? h % 12 || 12 : h; return w > 1 ? pad(v) : String(v); }
      if (k === 's') return w > 1 ? pad(d.getUTCSeconds()) : String(d.getUTCSeconds());
      if (k === 'm' && afterHour) { afterHour = false; return w > 1 ? pad(d.getUTCMinutes()) : String(d.getUTCMinutes()); }
      if (k === 'y') return w > 2 ? pad(d.getUTCFullYear(), 4) : pad(d.getUTCFullYear() % 100);
      const [value, names] = k === 'm' ? [d.getUTCMonth() + 1, MONTHS] : [d.getUTCDate(), DAYS];
      const name = names[k === 'm' ? d.getUTCMonth() : d.getUTCDay()];
      return w === 1 ? String(value) : w === 2 ? pad(value) : w === 3 ? name.slice(0, 3) : name;
    });
  }
  const m = /[#0][#0,]*(\.[0#]+)?/.exec(pattern);
  if (!m) return pattern;
  const percent = pattern.includes('%');
  const places = m[1] ? m[1].length - 1 : 0, least = m[1] ? (m[1].match(/0/g) ?? []).length : 0;
  let s = grouped(Math.abs(percent ? n * 100 : n), places, m[0].includes(','));
  if (places > least) s = s.replace(new RegExp(`0{1,${places - least}}$`), '').replace(/\.$/, '');
  const whole = (m[0].split('.')[0].match(/0/g) ?? []).length;
  if (!m[0].includes(',')) { const [i, f] = s.split('.'); s = i.padStart(whole, '0') + (f ? `.${f}` : ''); }
  return `${n < 0 && /[1-9]/.test(s) ? '-' : ''}${pattern.slice(0, m.index)}${s}${pattern.slice(m.index + m[0].length)}`.replace(/"/g, '');
}

export const SYMBOLS = { USD: '$', EUR: '€', GBP: '£', JPY: '¥', INR: '₹', CNY: 'CN¥', KRW: '₩', CAD: 'CA$', AUD: 'A$', CHF: 'CHF ' };
export const CURRENCIES = Object.keys(SYMBOLS);

/** A worked-out value as its cell shows it. */
export function display(value, format = {}) {
  if (value == null) return '';
  if (isErr(value)) return value.code;
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value !== 'number') return String(value);
  switch (format?.number) {
    case 'number': return grouped(value, clampDecimals(format.decimals, 2));
    case 'currency': {
      const s = grouped(value, clampDecimals(format.decimals, format.currency === 'JPY' || format.currency === 'KRW' ? 0 : 2));
      return `${s[0] === '-' ? '-' : ''}${SYMBOLS[format.currency] ?? '$'}${s.replace('-', '')}`;
    }
    case 'percent': return `${grouped(value * 100, clampDecimals(format.decimals, 0))}%`;
    case 'date': return formatPattern(value, 'yyyy-mm-dd');
    case 'datetime': return formatPattern(value, 'yyyy-mm-dd hh:mm');
    default: {
      if (format?.decimals != null) return grouped(value, clampDecimals(format.decimals, 0), false);
      const s = String(Number(value.toPrecision(12)));
      return s.length > 14 && !s.includes('e') && Math.abs(value) >= 1e12 ? value.toExponential(5) : s;
    }
  }
}

// --- reading a formula -----------------------------------------------------------------
const TOKEN_RE = new RegExp([
  '(?<space>\\s+)',
  '(?<string>"(?:[^"]|"")*")',
  `(?<error>#(?:DIV/0!|N/A|NAME\\?|NULL!|NUM!|REF!|VALUE!|CYCLE!|SPILL!|ERROR!))`,
  "(?<ref>(?:(?:'(?:[^']|'')+'|[A-Za-z_][A-Za-z0-9_]*)!)?(?:\\$?[A-Za-z]{1,3}\\$?[1-9]\\d*(?::\\$?[A-Za-z]{1,3}\\$?[1-9]\\d*)?|\\$?[A-Za-z]{1,3}:\\$?[A-Za-z]{1,3}|\\$?[1-9]\\d*:\\$?[1-9]\\d*)(?![A-Za-z0-9_(.]))",
  '(?<number>(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][-+]?\\d+)?)',
  '(?<name>[A-Za-z_][A-Za-z0-9_.]*)',
  '(?<op><=|>=|<>|[-+*/^&=<>%(),{};])',
].join('|'), 'y');

function tokenize(formula) {
  const out = [];
  TOKEN_RE.lastIndex = 1; // after the "="
  while (TOKEN_RE.lastIndex < formula.length) {
    const at = TOKEN_RE.lastIndex, m = TOKEN_RE.exec(formula);
    if (!m) fail('#ERROR!', `can't read this formula at "${formula.slice(at, at + 12)}"`);
    const [type, text] = Object.entries(m.groups).find(([, v]) => v !== undefined);
    out.push({ type, text, at });
  }
  return out;
}

function splitRef(text) {
  const bang = text.lastIndexOf('!');
  const sheet = bang < 0 ? null : text[0] === "'" ? text.slice(1, bang - 1).replace(/''/g, "'") : text.slice(0, bang);
  return { sheet, range: text.slice(bang + 1), prefix: text.slice(0, bang + 1) };
}

const BINARY = { '=': 1, '<>': 1, '<': 1, '>': 1, '<=': 1, '>=': 1, '&': 2, '+': 3, '-': 3, '*': 4, '/': 4, '^': 6 };
function parse(formula) {
  const tokens = tokenize(formula).filter((t) => t.type !== 'space');
  let i = 0, depth = 0;
  const is = (text) => tokens[i]?.type === 'op' && tokens[i].text === text;
  const need = (text) => { if (!is(text)) fail('#ERROR!', tokens[i] ? `expected "${text}" before "${tokens[i].text}"` : `a "${text}" is missing at the end`); i++; };
  function expression(least = 0) {
    if (++depth > 200) fail('#ERROR!', 'this formula is nested too deeply');
    let left = prefix();
    for (;;) {
      if (is('%')) { i++; left = { t: 'percent', a: left }; continue; }
      const op = tokens[i]?.type === 'op' ? tokens[i].text : null, power = BINARY[op];
      if (!power || power < least) break;
      i++;
      left = { t: 'binary', op, a: left, b: expression(power + 1) };
    }
    depth--;
    return left;
  }
  function prefix() {
    const t = tokens[i++];
    if (!t) return fail('#ERROR!', 'this formula ends too soon');
    if (t.type === 'number') return { t: 'value', v: Number(t.text) };
    if (t.type === 'string') return { t: 'value', v: t.text.slice(1, -1).replace(/""/g, '"') };
    if (t.type === 'error') return { t: 'value', v: err(t.text) };
    if (t.type === 'ref') {
      const { sheet, range } = splitRef(t.text), at = parseRange(range);
      return at ? { t: 'ref', sheet, ...at, single: !range.includes(':') } : { t: 'value', v: err('#REF!', `${range} is outside the sheet`) };
    }
    if (t.type === 'name') {
      const name = t.text.toUpperCase();
      if (!is('(')) {
        if (name === 'TRUE' || name === 'FALSE') return { t: 'value', v: name === 'TRUE' };
        return fail('#NAME?', `there is nothing named ${t.text}. Put text in "quotes"`);
      }
      i++;
      const args = [];
      if (!is(')')) for (;;) {
        args.push(is(',') || is(')') || is(';') ? { t: 'value', v: null } : expression());
        if (is(',') || is(';')) { i++; continue; }
        break;
      }
      need(')');
      if (!Object.hasOwn(FUNCTIONS, name)) fail('#NAME?', `there is no function named ${t.text}`);
      const [least, most] = FUNCTIONS[name].args;
      if (args.length < least || args.length > most) fail('#N/A', `${name} takes ${least === most ? least : most === Infinity ? `at least ${least}` : `${least} to ${most}`} argument${most === 1 ? '' : 's'}, not ${args.length}`);
      return { t: 'call', name, args };
    }
    if (t.text === '(') { const e = expression(); need(')'); return e; }
    // Excel and Google Sheets read -2^2 as (-2)^2.
    if (t.text === '-' || t.text === '+') return { t: 'unary', op: t.text, a: expression(7) };
    if (t.text === '{') {
      const rows = [[]];
      if (!is('}')) for (;;) {
        const v = expression(1);
        const constant = v.t === 'unary' && v.a.t === 'value' && typeof v.a.v === 'number' ? (v.op === '-' ? -v.a.v : v.a.v) : v.t === 'value' ? v.v : fail('#ERROR!', 'a list in { } holds only numbers and text');
        rows.at(-1).push(constant);
        if (is(',')) { i++; continue; }
        if (is(';')) { i++; rows.push([]); continue; }
        break;
      }
      need('}');
      if (rows.some((r) => r.length !== rows[0].length)) fail('#ERROR!', 'the rows of a list in { } must be the same length');
      return { t: 'array', rows };
    }
    return fail('#ERROR!', `"${t.text}" isn't expected here`);
  }
  const ast = expression();
  if (i < tokens.length) fail('#ERROR!', `"${tokens[i].text}" isn't expected here`);
  return ast;
}

const parsed = new Map();
function read(formula) {
  let p = parsed.get(formula);
  if (!p) {
    try {
      const ast = parse(formula), refs = [];
      (function walk(n) {
        if (n.t === 'ref') refs.push(n);
        for (const k of [n.a, n.b, ...(n.args ?? [])]) if (k) walk(k);
      })(ast);
      p = { ast, refs };
    } catch (e) {
      if (!(e instanceof Thrown)) throw e;
      p = { error: e.error, refs: [] };
    }
    if (parsed.size > 20000) parsed.clear();
    parsed.set(formula, p);
  }
  return p;
}
export const isFormula = (v) => typeof v === 'string' && v[0] === '=' && v.length > 1;

/** The formula with each reference passed through `fn({ sheet, range, prefix })`, which gives the text to put there. */
function mapRefs(formula, fn) {
  let tokens;
  try { tokens = tokenize(formula); } catch { return formula; }
  return '=' + tokens.map((t) => (t.type === 'ref' ? fn(splitRef(t.text), t.text) : t.text)).join('');
}
/** A formula with each function's name passed through `fn`. Null if it can't be read as one. */
export function mapFunctions(formula, fn) {
  if (read(formula).error?.code === '#ERROR!') return null;
  const tokens = tokenize(formula);
  return '=' + tokens.map((t, i) => (t.type === 'name' && tokens.slice(i + 1).find((x) => x.type !== 'space')?.text === '(' ? fn(t.text.toUpperCase()) : t.text)).join('');
}
/** The references in a formula being typed: [{ sheet, r1, c1, r2, c2, at, end }], as far as it can be read. */
export function refsIn(formula) {
  const out = [];
  if (!isFormula(formula)) return out;
  TOKEN_RE.lastIndex = 1;
  while (TOKEN_RE.lastIndex < formula.length) {
    const at = TOKEN_RE.lastIndex, m = TOKEN_RE.exec(formula);
    if (!m) break;
    if (!m.groups.ref) continue;
    const { sheet, range } = splitRef(m[0]), box = parseRange(range);
    if (box) out.push({ sheet, ...box, at, end: at + m[0].length });
  }
  return out;
}
const REF_PART = /(\$?)([A-Za-z]{1,3})?(\$?)(\d+)?/;
const partsOf = (range) => range.split(':').map((p) => { const [, a, col, b, row] = REF_PART.exec(p); return { colAbs: col ? a : '', col: col ? colIndex(col) : null, rowAbs: col ? b : a || b, row: row ? Number(row) - 1 : null }; });
const joinParts = (parts) => parts.map((p) => (p.col == null ? '' : p.colAbs + colName(p.col)) + (p.row == null ? '' : p.rowAbs + (p.row + 1))).join(':');

/** A formula copied `dr` rows down and `dc` columns right: references without a $ move with it. */
export function moveFormula(formula, dr, dc) {
  return mapRefs(formula, ({ range, prefix }) => {
    const parts = partsOf(range);
    for (const p of parts) {
      if (p.row != null && !p.rowAbs) p.row += dr;
      if (p.col != null && !p.colAbs) p.col += dc;
      if (p.row < 0 || p.col < 0 || p.row >= MAX_ROWS || p.col >= MAX_COLS) return '#REF!';
    }
    return prefix + joinParts(parts);
  });
}

/**
 * A formula after rows or columns are inserted (`count` > 0) or removed (< 0) at `at` in
 * `sheet`. `home` is the sheet the formula is in, which a reference without a sheet means.
 */
export function shiftFormula(formula, { sheet, home, axis, at, count }) {
  const same = (a, b) => a.toLowerCase() === b.toLowerCase();
  return mapRefs(formula, (ref, text) => {
    if (!same(ref.sheet ?? home, sheet)) return text;
    const parts = partsOf(ref.range);
    if (parts[0][axis] == null) return text; // a whole column doesn't notice rows, nor a row columns
    let lo = parts[0][axis], hi = parts.at(-1)[axis];
    const flipped = lo > hi;
    if (flipped) [lo, hi] = [hi, lo];
    if (count > 0) { if (lo >= at) lo += count; if (hi >= at) hi += count; }
    else {
      const end = at - count; // the first one kept after those removed
      if (lo >= at && hi < end) return '#REF!';
      lo = lo >= end ? lo + count : Math.min(lo, at);
      hi = hi >= end ? hi + count : hi >= at ? at - 1 : hi;
    }
    if (hi >= (axis === 'row' ? MAX_ROWS : MAX_COLS)) return '#REF!';
    if (flipped) [lo, hi] = [hi, lo];
    parts[0][axis] = lo;
    parts.at(-1)[axis] = parts.length > 1 ? hi : lo;
    return ref.prefix + joinParts(parts);
  });
}

/** A formula after a sheet is renamed, or removed (`to` null). */
export function renameInFormula(formula, from, to) {
  return mapRefs(formula, (ref, text) => (ref.sheet == null || ref.sheet.toLowerCase() !== from.toLowerCase() ? text
    : to == null ? '#REF!' : `${quoteSheet(to)}!${ref.range}`));
}

// --- values ----------------------------------------------------------------------------
// While a formula is worked out, a value is a scalar or a Grid: a block of cells or a list.
class Grid {
  constructor(rows, cols, at) { this.rows = rows; this.cols = cols; this.at = at; }
  static of(list) { return new Grid(list.length, list[0]?.length ?? 0, (r, c) => list[r][c] ?? null); }
  *values() { for (let r = 0; r < this.rows; r++) for (let c = 0; c < this.cols; c++) yield this.at(r, c); }
  row(r) { return Array.from({ length: this.cols }, (_, c) => this.at(r, c)); }
  list() { return Array.from({ length: this.rows }, (_, r) => this.row(r)); }
}
const gridOf = (v) => (v instanceof Grid ? v : Grid.of([[v]]));
const check = (v) => { if (isErr(v)) throw new Thrown(v); return v; };
function scalar(v) {
  if (v instanceof Grid) { if (v.rows === 1 && v.cols === 1) return check(v.at(0, 0)); return fail('#VALUE!', 'one value goes here, not a range'); }
  return check(v);
}
function num(v) {
  v = scalar(v);
  if (typeof v === 'number') return v;
  if (v == null) return 0;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const n = v.trim() === '' ? null : parseInput(v).value;
  return typeof n === 'number' ? n : fail('#VALUE!', `"${v}" isn't a number`);
}
const int = (v) => Math.trunc(num(v));
const str = (v) => display(scalar(v));
function bool(v) {
  v = scalar(v);
  if (typeof v === 'string') return /^true$/i.test(v) ? true : /^false$/i.test(v) ? false : fail('#VALUE!', `"${v}" isn't TRUE or FALSE`);
  return !!v;
}
const finite = (n) => (Number.isFinite(n) ? n : fail('#NUM!', 'the result is not a number a cell can hold'));
/** Every number among these arguments: in a range, text and blanks are passed over; given directly, text must be a number. */
function* numbers(args) {
  for (const a of args) {
    if (a instanceof Grid) { for (const v of a.values()) { check(v); if (typeof v === 'number') yield v; } }
    else if (a != null) yield num(a);
  }
}
const all = (args) => [...numbers(args)];
function* scalars(args) { for (const a of args) { if (a instanceof Grid) yield* a.values(); else yield a; } }
const some = (list, name) => (list.length ? list : fail('#DIV/0!', `${name} found no numbers`));
const sum = (list) => { let t = 0; for (const n of list) t += n; return t; };
const mean = (list) => sum(list) / list.length;
const spread = (list) => { const m = mean(list); return sum(list.map((n) => (n - m) ** 2)); };
const RANK = { number: 0, string: 1, boolean: 2 };
/** Order two values as a sheet sorts them: numbers, then text (ignoring case), then TRUE and FALSE. */
export function compare(a, b) {
  if (a == null) a = typeof b === 'string' ? '' : typeof b === 'boolean' ? false : 0;
  if (b == null) b = typeof a === 'string' ? '' : typeof a === 'boolean' ? false : 0;
  if (typeof a !== typeof b) return RANK[typeof a] - RANK[typeof b];
  if (typeof a === 'string') { a = a.toLowerCase(); b = b.toLowerCase(); }
  return a < b ? -1 : a > b ? 1 : 0;
}
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const wildcard = (s) => new RegExp(`^${s.replace(/~[*?~]|[*?]|[^*?~]+|~/g, (t) => (t === '*' ? '[\\s\\S]*' : t === '?' ? '[\\s\\S]' : escapeRe(t[0] === '~' && t.length > 1 ? t[1] : t)))}$`, 'i');
/** The test a criterion such as ">=10", "<>done" or "ap*" asks of a value. */
function criterion(c) {
  c = scalar(c);
  if (typeof c !== 'string') return (v) => (v ?? null) === c || (c === null && v === 0);
  const [, op, rest] = /^(<=|>=|<>|<|>|=)?([\s\S]*)$/.exec(c);
  const typed = parseInput(rest).value, want = typeof typed === 'string' ? rest : typed;
  if (op === undefined || op === '=' || op === '<>') {
    const re = typeof want === 'string' ? wildcard(want) : null;
    const same = (v) => (want === null ? v == null || v === '' : re ? typeof v === 'string' && re.test(v)
      : v === want || (typeof v === 'string' && parseInput(v).value === want));
    return op === '<>' ? (v) => !same(v) : same;
  }
  return (v) => v != null && !isErr(v) && typeof v === typeof want
    && { '<': (n) => n < 0, '>': (n) => n > 0, '<=': (n) => n <= 0, '>=': (n) => n >= 0 }[op](compare(v, want));
}
/** Which places in equally sized ranges meet every criterion: SUMIFS and its kind. */
function matching(pairs, like) {
  const tests = [];
  for (let i = 0; i < pairs.length; i += 2) tests.push([gridOf(pairs[i]), criterion(pairs[i + 1] ?? null)]);
  const { rows, cols } = like ?? tests[0][0];
  if (pairs.length % 2 || tests.some(([g]) => g.rows !== rows || g.cols !== cols)) fail('#VALUE!', 'the ranges must be the same size');
  const out = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) if (tests.every(([g, t]) => t(g.at(r, c)))) out.push([r, c]);
  return out;
}
const picked = (grid, places) => places.map(([r, c]) => check(grid.at(r, c))).filter((v) => typeof v === 'number');
/** SUMIF and AVERAGEIF: the range summed may be given by its first cell, sized like the one tested. */
const oneIf = (range, crit, from) => { const g = gridOf(range), f = from === undefined || from === null ? g : gridOf(from); return picked(new Grid(g.rows, g.cols, (r, c) => (r < f.rows && c < f.cols ? f.at(r, c) : null)), matching([g, crit])); };
function lookup(key, list, mode = 0) {
  const same = typeof key === 'string' && /[*?~]/.test(key) ? ((re) => (v) => typeof v === 'string' && re.test(v))(wildcard(key)) : (v) => v != null && !isErr(v) && typeof v === typeof key && compare(v, key) === 0;
  if (mode === 0) return list.findIndex(same);
  let best = -1; // the nearest at or below (1), or at or above (-1), wherever it is
  list.forEach((v, i) => {
    if (v == null || isErr(v) || typeof v !== typeof key) return;
    const d = compare(v, key);
    if ((mode > 0 ? d <= 0 : d >= 0) && (best < 0 || (mode > 0 ? compare(v, list[best]) >= 0 : compare(v, list[best]) < 0))) best = i;
  });
  return best;
}
const flat = (v) => { const g = gridOf(v); if (g.rows > 1 && g.cols > 1) fail('#VALUE!', 'one row or one column goes here'); return [...g.values()]; };
const found = (i, key) => (i < 0 ? fail('#N/A', `${str(key)} wasn't found`) : i);
const ymd = (v) => { const d = serialDate(Math.floor(num(v))); return [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()]; };
const monthsOn = (v, n) => { const [y, m, d] = ymd(v), last = new Date(Date.UTC(y, m - 1 + n + 1, 0)).getUTCDate(); return [y, m + n, Math.min(d, last), last]; };
const round = (n, d, how) => { const s = 10 ** Math.abs(d), x = Number((d >= 0 ? Math.abs(n) * s : Math.abs(n) / s).toPrecision(15)), y = how(x); return Math.sign(n) * Number((d >= 0 ? y / s : y * s).toPrecision(15)); };
const many = [1, Infinity];
const f = (args, run, more) => ({ args: Array.isArray(args) ? args : [args, args], run, ...more });
const math = (fn) => f(1, (x) => finite(fn(num(x))));
const percentile = (list, k) => { if (k < 0 || k > 1) fail('#NUM!', 'the fraction goes from 0 to 1'); const s = some(list, 'this').sort((a, b) => a - b), at = (s.length - 1) * k, lo = Math.floor(at); return s[lo] + (at - lo) * ((s[lo + 1] ?? s[lo]) - s[lo]); };

// `lazy` functions are given their arguments unread, as functions, so IF works out only the side it takes.
const FUNCTIONS = {
  SUM: f(many, (...a) => sum(numbers(a))),
  AVERAGE: f(many, (...a) => mean(some(all(a), 'AVERAGE'))),
  MIN: f(many, (...a) => all(a).reduce((x, y) => Math.min(x, y), Infinity)),
  MAX: f(many, (...a) => all(a).reduce((x, y) => Math.max(x, y), -Infinity)),
  COUNT: f(many, (...a) => { let n = 0; for (const v of scalars(a)) if (typeof v === 'number') n++; return n; }),
  COUNTA: f(many, (...a) => { let n = 0; for (const v of scalars(a)) if (v != null) n++; return n; }),
  COUNTBLANK: f(1, (a) => { let n = 0; for (const v of gridOf(a).values()) if (v == null || v === '') n++; return n; }),
  COUNTUNIQUE: f(many, (...a) => new Set([...scalars(a)].filter((v) => v != null).map((v) => typeof v + String(v))).size),
  PRODUCT: f(many, (...a) => all(a).reduce((x, y) => x * y, 1)),
  MEDIAN: f(many, (...a) => percentile(all(a), 0.5)),
  MODE: f(many, (...a) => { const n = new Map(); for (const v of numbers(a)) n.set(v, (n.get(v) ?? 0) + 1); const top = [...n].reduce((x, y) => (y[1] > x[1] ? y : x), [0, 1]); return top[1] > 1 ? top[0] : fail('#N/A', 'no number is there twice'); }),
  STDEV: f(many, (...a) => { const l = all(a); return l.length > 1 ? Math.sqrt(spread(l) / (l.length - 1)) : fail('#DIV/0!', 'STDEV needs two numbers'); }),
  STDEVP: f(many, (...a) => { const l = some(all(a), 'STDEVP'); return Math.sqrt(spread(l) / l.length); }),
  VAR: f(many, (...a) => { const l = all(a); return l.length > 1 ? spread(l) / (l.length - 1) : fail('#DIV/0!', 'VAR needs two numbers'); }),
  VARP: f(many, (...a) => { const l = some(all(a), 'VARP'); return spread(l) / l.length; }),
  PERCENTILE: f(2, (a, k) => percentile(all([a]), num(k))),
  QUARTILE: f(2, (a, q) => percentile(all([a]), int(q) / 4)),
  LARGE: f(2, (a, k) => all([a]).sort((x, y) => y - x)[int(k) - 1] ?? fail('#NUM!', 'there are fewer numbers than that')),
  SMALL: f(2, (a, k) => all([a]).sort((x, y) => x - y)[int(k) - 1] ?? fail('#NUM!', 'there are fewer numbers than that')),
  RANK: f([2, 3], (v, a, up = false) => { const n = num(v), l = all([a]); return l.includes(n) ? 1 + l.filter((x) => (bool(up) ? x < n : x > n)).length : fail('#N/A', `${n} isn't in the range`); }),
  CORREL: f(2, (a, b) => { const x = flat(a), y = flat(b), p = x.map((v, i) => [v, y[i]]).filter((q) => q.every((v) => typeof v === 'number')); const mx = mean(p.map((q) => q[0])), my = mean(p.map((q) => q[1])); const d = Math.sqrt(sum(p.map((q) => (q[0] - mx) ** 2)) * sum(p.map((q) => (q[1] - my) ** 2))); return d ? sum(p.map((q) => (q[0] - mx) * (q[1] - my))) / d : fail('#DIV/0!', 'the values do not vary'); }),
  SUMIF: f([2, 3], (r, c, s) => sum(oneIf(r, c, s))),
  AVERAGEIF: f([2, 3], (r, c, s) => mean(some(oneIf(r, c, s), 'AVERAGEIF'))),
  COUNTIF: f(2, (r, c) => matching([r, c]).length),
  SUMIFS: f([3, Infinity], (s, ...p) => sum(picked(gridOf(s), matching(p, gridOf(s))))),
  AVERAGEIFS: f([3, Infinity], (s, ...p) => mean(some(picked(gridOf(s), matching(p, gridOf(s))), 'AVERAGEIFS'))),
  COUNTIFS: f([2, Infinity], (...p) => matching(p).length),
  MINIFS: f([3, Infinity], (s, ...p) => { const l = picked(gridOf(s), matching(p, gridOf(s))); return l.length ? l.reduce((x, y) => Math.min(x, y)) : 0; }),
  MAXIFS: f([3, Infinity], (s, ...p) => { const l = picked(gridOf(s), matching(p, gridOf(s))); return l.length ? l.reduce((x, y) => Math.max(x, y)) : 0; }),
  SUMPRODUCT: f(many, (...a) => { const g = a.map(gridOf); if (g.some((x) => x.rows !== g[0].rows || x.cols !== g[0].cols)) fail('#VALUE!', 'the ranges must be the same size'); let t = 0; for (let r = 0; r < g[0].rows; r++) for (let c = 0; c < g[0].cols; c++) t += g.reduce((p, x) => { const v = check(x.at(r, c)); return p * (typeof v === 'number' ? v : typeof v === 'boolean' && a.length === 1 ? +v : 0); }, 1); return t; }),

  ABS: math(Math.abs), SIGN: math(Math.sign), SQRT: f(1, (x) => (num(x) < 0 ? fail('#NUM!', 'no square root of a negative number') : Math.sqrt(num(x)))),
  EXP: math(Math.exp), LN: f(1, (x) => (num(x) > 0 ? Math.log(num(x)) : fail('#NUM!', 'LN needs a number above 0'))),
  LOG10: f(1, (x) => (num(x) > 0 ? Math.log10(num(x)) : fail('#NUM!', 'LOG10 needs a number above 0'))),
  LOG: f([1, 2], (x, b = 10) => (num(x) > 0 && num(b) > 0 && num(b) !== 1 ? Math.log(num(x)) / Math.log(num(b)) : fail('#NUM!', 'LOG needs numbers above 0'))),
  SIN: math(Math.sin), COS: math(Math.cos), TAN: math(Math.tan), ASIN: math(Math.asin), ACOS: math(Math.acos), ATAN: math(Math.atan),
  ATAN2: f(2, (x, y) => Math.atan2(num(y), num(x))), RADIANS: math((x) => (x * Math.PI) / 180), DEGREES: math((x) => (x * 180) / Math.PI), PI: f(0, () => Math.PI),
  POWER: f(2, (x, y) => finite(num(x) ** num(y))),
  MOD: f(2, (x, y) => { const [a, b] = [num(x), num(y)]; return b ? a - b * Math.floor(a / b) : fail('#DIV/0!', 'dividing by zero'); }),
  QUOTIENT: f(2, (x, y) => (num(y) ? Math.trunc(num(x) / num(y)) : fail('#DIV/0!', 'dividing by zero'))),
  INT: math(Math.floor), TRUNC: f([1, 2], (x, d = 0) => round(num(x), int(d), Math.floor)),
  ROUND: f([1, 2], (x, d = 0) => round(num(x), int(d), Math.round)),
  ROUNDUP: f([1, 2], (x, d = 0) => round(num(x), int(d), Math.ceil)),
  ROUNDDOWN: f([1, 2], (x, d = 0) => round(num(x), int(d), Math.floor)),
  MROUND: f(2, (x, m) => (num(m) ? Math.round(num(x) / num(m)) * num(m) : 0)),
  CEILING: f([1, 2], (x, m = 1) => (num(m) ? Number((Math.ceil(Number((num(x) / num(m)).toPrecision(15))) * num(m)).toPrecision(15)) : 0)),
  FLOOR: f([1, 2], (x, m = 1) => (num(m) ? Number((Math.floor(Number((num(x) / num(m)).toPrecision(15))) * num(m)).toPrecision(15)) : 0)),
  EVEN: math((x) => Math.sign(x) * 2 * Math.ceil(Math.abs(x) / 2)), ODD: math((x) => (x === 0 ? 1 : Math.sign(x) * (2 * Math.ceil((Math.abs(x) - 1) / 2) + 1))),
  FACT: f(1, (x) => { let t = 1; const n = int(x); if (n < 0) fail('#NUM!', 'FACT needs 0 or more'); if (n > 170) fail('#NUM!', 'too large'); for (let i = 2; i <= n; i++) t *= i; return t; }),
  COMBIN: f(2, (n, k) => { const [a, b] = [int(n), int(k)]; if (b < 0 || b > a) fail('#NUM!', 'COMBIN(n, k) needs 0 ≤ k ≤ n'); let t = 1; for (let i = 1; i <= Math.min(b, a - b); i++) t = (t * (a - i + 1)) / i; return finite(Math.round(t)); }),
  GCD: f(many, (...a) => all(a).reduce((x, y) => { [x, y] = [Math.abs(Math.trunc(x)), Math.abs(Math.trunc(y))]; while (y) [x, y] = [y, x % y]; return x; }, 0)),
  LCM: f(many, (...a) => all(a).reduce((x, y) => (x && y ? Math.abs(x * y) / FUNCTIONS.GCD.run(x, y) : 0), 1)),

  IF: f([2, 3], (c, yes, no) => (bool(c()) ? yes() : no ? no() : false), { lazy: true }),
  IFS: f([2, Infinity], (...a) => { for (let i = 0; i + 1 < a.length; i += 2) if (bool(a[i]())) return a[i + 1](); return fail('#N/A', 'no condition was true'); }, { lazy: true }),
  SWITCH: f([3, Infinity], (v, ...a) => { const key = scalar(v()); let i = 0; for (; i + 1 < a.length; i += 2) { const k = scalar(a[i]()); if (typeof (k ?? 0) === typeof (key ?? 0) && compare(k, key) === 0) return a[i + 1](); } return i < a.length ? a[i]() : fail('#N/A', 'no case matched'); }, { lazy: true }),
  IFERROR: f([1, 2], (v, or) => { try { const x = v(); return x instanceof Grid ? (x.rows * x.cols === 1 ? check(x.at(0, 0)) : x) : check(x); } catch (e) { if (!(e instanceof Thrown)) throw e; return or ? or() : null; } }, { lazy: true }),
  IFNA: f(2, (v, or) => { try { return scalar(v()); } catch (e) { if (!(e instanceof Thrown) || e.error.code !== '#N/A') throw e; return or(); } }, { lazy: true }),
  AND: f(many, (...a) => [...scalars(a)].filter((v) => v != null && !(typeof v === 'string' && a.length === 1)).every(bool)),
  OR: f(many, (...a) => [...scalars(a)].filter((v) => v != null && !(typeof v === 'string' && a.length === 1)).some(bool)),
  XOR: f(many, (...a) => [...scalars(a)].filter((v) => v != null).filter(bool).length % 2 === 1),
  NOT: f(1, (v) => !bool(v)), TRUE: f(0, () => true), FALSE: f(0, () => false), NA: f(0, () => fail('#N/A', 'marked as not available')),
  ISBLANK: f(1, (v) => (v instanceof Grid ? v.at(0, 0) : v) == null, { raw: true }),
  ISNUMBER: f(1, (v) => typeof (v instanceof Grid ? v.at(0, 0) : v) === 'number', { raw: true }),
  ISTEXT: f(1, (v) => typeof (v instanceof Grid ? v.at(0, 0) : v) === 'string', { raw: true }),
  ISLOGICAL: f(1, (v) => typeof (v instanceof Grid ? v.at(0, 0) : v) === 'boolean', { raw: true }),
  ISERROR: f(1, (v) => isErr(v instanceof Grid ? v.at(0, 0) : v), { raw: true }),
  ISNA: f(1, (v) => (v instanceof Grid ? v.at(0, 0) : v)?.code === '#N/A', { raw: true }),
  ISEVEN: f(1, (v) => int(v) % 2 === 0), ISODD: f(1, (v) => int(v) % 2 !== 0),

  CONCATENATE: f(many, (...a) => [...scalars(a)].map(str).join('')), CONCAT: f(many, (...a) => [...scalars(a)].map(str).join('')),
  TEXTJOIN: f([3, Infinity], (by, skip, ...a) => { const s = [...scalars(a)].map(str); return (bool(skip) ? s.filter((x) => x !== '') : s).join(str(by)); }),
  JOIN: f([2, Infinity], (by, ...a) => [...scalars(a)].map(str).join(str(by))),
  LEN: f(1, (s) => str(s).length), UPPER: f(1, (s) => str(s).toUpperCase()), LOWER: f(1, (s) => str(s).toLowerCase()),
  PROPER: f(1, (s) => str(s).toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (_, a, b) => a + b.toUpperCase())),
  TRIM: f(1, (s) => str(s).trim().replace(/ +/g, ' ')), CLEAN: f(1, (s) => str(s).replace(/[\x00-\x1f]/g, '')),
  LEFT: f([1, 2], (s, n = 1) => str(s).slice(0, Math.max(0, int(n)))), RIGHT: f([1, 2], (s, n = 1) => { const t = str(s); return t.slice(Math.max(0, t.length - Math.max(0, int(n)))); }),
  MID: f(3, (s, at, n) => (int(at) < 1 ? fail('#VALUE!', 'MID counts from 1') : str(s).slice(int(at) - 1, int(at) - 1 + Math.max(0, int(n))))),
  FIND: f([2, 3], (x, s, at = 1) => { const i = str(s).indexOf(str(x), int(at) - 1); return i < 0 ? fail('#VALUE!', `"${str(x)}" isn't in the text`) : i + 1; }),
  SEARCH: f([2, 3], (x, s, at = 1) => { const i = str(s).toLowerCase().indexOf(str(x).toLowerCase(), int(at) - 1); return i < 0 ? fail('#VALUE!', `"${str(x)}" isn't in the text`) : i + 1; }),
  SUBSTITUTE: f([3, 4], (s, a, b, n) => { const [t, x, y] = [str(s), str(a), str(b)]; if (!x) return t; if (n == null) return t.split(x).join(y); let i = -1; for (let k = 0; k < int(n); k++) { i = t.indexOf(x, i + 1); if (i < 0) return t; } return i < 0 ? t : t.slice(0, i) + y + t.slice(i + x.length); }),
  REPLACE: f(4, (s, at, n, w) => { const t = str(s), i = int(at) - 1; return t.slice(0, i) + str(w) + t.slice(i + int(n)); }),
  REPT: f(2, (s, n) => (str(s).length * int(n) > 32767 ? fail('#VALUE!', 'the text would be too long') : str(s).repeat(Math.max(0, int(n))))),
  EXACT: f(2, (a, b) => str(a) === str(b)), VALUE: f(1, (s) => num(s)), N: f(1, (v) => { v = scalar(v); return typeof v === 'number' ? v : v === true ? 1 : 0; }),
  T: f(1, (v) => { v = scalar(v); return typeof v === 'string' ? v : ''; }),
  TEXT: f(2, (v, p) => { v = scalar(v); return typeof v === 'string' && typeof parseInput(v).value !== 'number' ? v : formatPattern(num(v), str(p)); }),
  CHAR: f(1, (n) => { const i = int(n); return i > 0 && i < 0x110000 ? String.fromCodePoint(i) : fail('#VALUE!', 'no such character'); }), CODE: f(1, (s) => str(s).codePointAt(0) ?? fail('#VALUE!', 'the text is empty')),

  VLOOKUP: f([3, 4], (key, table, n, near = true) => { const g = gridOf(table), c = int(n) - 1; if (c < 0 || c >= g.cols) fail('#REF!', `the table has ${g.cols} columns`); const k = scalar(key); return g.at(found(lookup(k, Array.from({ length: g.rows }, (_, r) => g.at(r, 0)), bool(near) ? 1 : 0), k), c); }),
  HLOOKUP: f([3, 4], (key, table, n, near = true) => { const g = gridOf(table), r = int(n) - 1; if (r < 0 || r >= g.rows) fail('#REF!', `the table has ${g.rows} rows`); const k = scalar(key); return g.at(r, found(lookup(k, g.row(0), bool(near) ? 1 : 0), k)); }),
  XLOOKUP: f([3, 5], (key, keys, from, or, mode = 0) => {
    const k = scalar(key), i = lookup(k, flat(keys), -int(mode)), g = gridOf(from);
    if (i < 0) return or ?? found(i, k);
    return gridOf(keys).cols > 1 ? new Grid(g.rows, 1, (r) => g.at(r, i)) : new Grid(1, g.cols, (_, c) => g.at(i, c));
  }),
  MATCH: f([2, 3], (key, list, mode = 1) => { const k = scalar(key); return found(lookup(k, flat(list), Math.sign(int(mode))), k) + 1; }),
  INDEX: f([2, 3], (range, a, b) => {
    const g = gridOf(range);
    let r = int(a), c = b == null ? (g.cols === 1 ? 1 : 0) : int(b);
    if (b == null && g.rows === 1 && g.cols > 1) [r, c] = [1, r]; // one row: the number is a column
    if (r < 0 || c < 0 || r > g.rows || c > g.cols) fail('#REF!', `the range has ${g.rows} rows and ${g.cols} columns`);
    return new Grid(r ? 1 : g.rows, c ? 1 : g.cols, (i, j) => g.at(r ? r - 1 : i, c ? c - 1 : j));
  }),
  CHOOSE: f([2, Infinity], (n, ...a) => (a[int(n()) - 1] ?? (() => fail('#VALUE!', 'no choice has that number')))(), { lazy: true }),
  ROWS: f(1, (g) => gridOf(g).rows), COLUMNS: f(1, (g) => gridOf(g).cols),
  FILTER: f([2, Infinity], (g, ...tests) => { g = gridOf(g); const t = tests.map(flat), down = t[0].length === g.rows; if (t.some((x) => x.length !== (down ? g.rows : g.cols))) fail('#VALUE!', 'each condition must be as long as the range'); const keep = t[0].map((_, i) => i).filter((i) => t.every((x) => x[i] != null && bool(x[i]))); if (!keep.length) fail('#N/A', 'nothing matched'); return down ? new Grid(keep.length, g.cols, (r, c) => g.at(keep[r], c)) : new Grid(g.rows, keep.length, (r, c) => g.at(r, keep[c])); }),
  UNIQUE: f(1, (g) => { const seen = new Set(); return Grid.of(gridOf(g).list().filter((r) => { const k = JSON.stringify(r.map((v) => (isErr(v) ? v.code : v))); return !seen.has(k) && seen.add(k); })); }),
  SORT: f([1, 3], (g, by = 1, up = true) => { const c = int(by) - 1, d = bool(up) ? 1 : -1; g = gridOf(g); if (c < 0 || c >= g.cols) fail('#REF!', `the range has ${g.cols} columns`); return Grid.of(g.list().sort((a, b) => (a[c] == null) - (b[c] == null) || d * compare(check(a[c]), check(b[c])))); }),
  TRANSPOSE: f(1, (g) => { g = gridOf(g); return new Grid(g.cols, g.rows, (r, c) => g.at(c, r)); }),

  DATE: f(3, (y, m, d) => dateSerial(int(y), int(m), int(d)), { number: 'date' }),
  TODAY: f(0, (now) => Math.floor(now), { clock: true, number: 'date' }), NOW: f(0, (now) => now, { clock: true, number: 'datetime' }),
  YEAR: f(1, (d) => ymd(d)[0]), MONTH: f(1, (d) => ymd(d)[1]), DAY: f(1, (d) => ymd(d)[2]),
  HOUR: f(1, (d) => serialDate(num(d)).getUTCHours()), MINUTE: f(1, (d) => serialDate(num(d)).getUTCMinutes()), SECOND: f(1, (d) => serialDate(num(d)).getUTCSeconds()),
  TIME: f(3, (h, m, s) => (((int(h) * 3600 + int(m) * 60 + int(s)) / 86400) % 1)),
  WEEKDAY: f([1, 2], (d, type = 1) => { const w = serialDate(Math.floor(num(d))).getUTCDay(); return int(type) === 1 ? w + 1 : int(type) === 2 ? w || 7 : (w + 6) % 7; }),
  WEEKNUM: f(1, (d) => { const [y] = ymd(d), jan1 = dateSerial(y, 1, 1); return Math.floor((Math.floor(num(d)) - jan1 + serialDate(jan1).getUTCDay()) / 7) + 1; }),
  ISOWEEKNUM: f(1, (d) => { const n = Math.floor(num(d)), thursday = n - ((serialDate(n).getUTCDay() + 6) % 7) + 3; return Math.floor((thursday - dateSerial(serialDate(thursday).getUTCFullYear(), 1, 1)) / 7) + 1; }),
  EDATE: f(2, (d, n) => { const [y, m, day] = monthsOn(d, int(n)); return dateSerial(y, m, day); }, { number: 'date' }),
  EOMONTH: f(2, (d, n) => { const [y, m, , last] = monthsOn(d, int(n)); return dateSerial(y, m, last); }, { number: 'date' }),
  DAYS: f(2, (end, start) => Math.floor(num(end)) - Math.floor(num(start))),
  DATEDIF: f(3, (a, b, unit) => { const [y1, m1, d1] = ymd(a), [y2, m2, d2] = ymd(b), days = Math.floor(num(b)) - Math.floor(num(a)); if (days < 0) fail('#NUM!', 'the end is before the start'); const months = (y2 - y1) * 12 + m2 - m1 - (d2 < d1 ? 1 : 0); const u = str(unit).toUpperCase(); return u === 'D' ? days : u === 'M' ? months : u === 'Y' ? Math.floor(months / 12) : fail('#NUM!', 'the unit is "D", "M" or "Y"'); }),
  DATEVALUE: f(1, (s) => Math.floor(parseDate(str(s).trim())?.value ?? fail('#VALUE!', `"${str(s)}" isn't a date`)), { number: 'date' }),
  NETWORKDAYS: f([2, 3], (a, b, off) => { let [s, e] = [Math.floor(num(a)), Math.floor(num(b))]; const sign = s > e ? -1 : 1; if (s > e) [s, e] = [e, s]; if (e - s > 200000) fail('#NUM!', 'too far apart'); const skip = new Set(off == null ? [] : all([off])); let n = 0; for (let d = s; d <= e; d++) if (![0, 6].includes(serialDate(d).getUTCDay()) && !skip.has(d)) n++; return n * sign; }),
  WORKDAY: f([2, 3], (a, n, off) => { let d = Math.floor(num(a)), left = Math.abs(int(n)); const step = Math.sign(int(n)); if (left > 100000) fail('#NUM!', 'too far'); const skip = new Set(off == null ? [] : all([off])); while (left) { d += step; if (![0, 6].includes(serialDate(d).getUTCDay()) && !skip.has(d)) left--; } return d; }, { number: 'date' }),

  PMT: f([3, 5], (rate, n, pv, fv = 0, type = 0) => { const [r, k, p, q, t] = [num(rate), num(n), num(pv), num(fv), num(type)]; if (!k) fail('#NUM!', 'the number of payments is 0'); if (!r) return -(p + q) / k; const g = (1 + r) ** k; return finite((-r * (p * g + q)) / ((1 + r * t) * (g - 1))); }),
  FV: f([3, 5], (rate, n, pmt, pv = 0, type = 0) => { const [r, k, m, p, t] = [num(rate), num(n), num(pmt), num(pv), num(type)]; if (!r) return -(p + m * k); const g = (1 + r) ** k; return finite(-(p * g + (m * (1 + r * t) * (g - 1)) / r)); }),
  PV: f([3, 5], (rate, n, pmt, fv = 0, type = 0) => { const [r, k, m, q, t] = [num(rate), num(n), num(pmt), num(fv), num(type)]; if (!r) return -(q + m * k); const g = (1 + r) ** k; return finite(-(q + (m * (1 + r * t) * (g - 1)) / r) / g); }),
  NPV: f([2, Infinity], (rate, ...a) => { const r = num(rate); return finite(sum(all(a).map((v, i) => v / (1 + r) ** (i + 1)))); }),
  IRR: f([1, 2], (a) => {
    const l = all([a]), at = (r) => sum(l.map((v, i) => v / (1 + r) ** i));
    if (!l.some((v) => v > 0) || !l.some((v) => v < 0)) fail('#NUM!', 'IRR needs money going out and coming in');
    let lo = -0.9999, hi = 1;
    while (at(lo) * at(hi) > 0 && hi < 1e6) hi *= 2;
    if (at(lo) * at(hi) > 0) fail('#NUM!', 'no rate was found');
    for (let i = 0; i < 200; i++) { const m = (lo + hi) / 2; if (at(lo) * at(m) <= 0) hi = m; else lo = m; }
    return (lo + hi) / 2;
  }),
};
/** The functions a formula may call, in alphabetical order. */
export const functionNames = Object.keys(FUNCTIONS).sort();

function binary(op, a, b) {
  a = check(a); b = check(b);
  switch (op) {
    case '+': return num(a) + num(b);
    case '-': return num(a) - num(b);
    case '*': return finite(num(a) * num(b));
    case '/': { const d = num(b), n = num(a); return d === 0 ? fail('#DIV/0!', 'dividing by zero') : finite(n / d); }
    case '^': return finite(num(a) ** num(b));
    case '&': return str(a) + str(b);
    default: {
      const n = compare(a, b);
      return { '=': n === 0, '<>': n !== 0, '<': n < 0, '>': n > 0, '<=': n <= 0, '>=': n >= 0 }[op];
    }
  }
}
const caught = (fn) => { try { return fn(); } catch (e) { return e instanceof Thrown ? e.error : err('#ERROR!', 'this formula could not be worked out'); } };
/** Apply to two values, or cell by cell where either is a range: (A1:A9>5)*B1:B9. */
function broadcast(a, b, fn) {
  if (!(a instanceof Grid) && !(b instanceof Grid)) return fn(a, b);
  const [x, y] = [gridOf(a), gridOf(b)], rows = Math.max(x.rows, y.rows), cols = Math.max(x.cols, y.cols);
  if ([x, y].some((g) => (g.rows !== rows && g.rows !== 1) || (g.cols !== cols && g.cols !== 1))) fail('#VALUE!', 'the ranges must be the same size');
  if (rows === 1 && cols === 1) return fn(x.at(0, 0), y.at(0, 0));
  return Grid.of(Array.from({ length: rows }, (_, r) => Array.from({ length: cols }, (_, c) => caught(() => fn(x.at(x.rows === 1 ? 0 : r, x.cols === 1 ? 0 : c), y.at(y.rows === 1 ? 0 : r, y.cols === 1 ? 0 : c))))));
}

// --- working a workbook out --------------------------------------------------------------
/**
 * The values of a workbook's cells. `sheets`: [{ name, cells: Map 'B3' -> value }], as
 * src and browser hold them. Everything is worked out again after a change (each formula is
 * read once and kept), in an order that needs no deep recursion, so a long running total is fine.
 *   const book = calculate(sheets); book.value(0, 'B3')
 */
export function calculate(sheets, { now = Date.now() - new Date().getTimezoneOffset() * 60000 } = {}) {
  const clock = (now - EPOCH) / DAY;
  const byName = new Map(sheets.map((s, i) => [s.name.toLowerCase(), i]));
  const data = sheets.map((s) => {
    const values = new Map(), formulas = new Map();
    let rows = 0, cols = 0;
    for (const [name, raw] of s.cells) {
      const at = parseCell(name);
      if (!at || raw == null) continue;
      const key = at.r * MAX_COLS + at.c;
      rows = Math.max(rows, at.r + 1); cols = Math.max(cols, at.c + 1);
      if (isFormula(raw)) formulas.set(key, read(raw));
      else values.set(key, typeof raw === 'string' && raw[0] === "'" ? raw.slice(1) : raw);
    }
    return { values, formulas, rows, cols };
  });
  const sheetOf = (ref, home) => (ref.sheet == null ? home : byName.get(ref.sheet.toLowerCase()) ?? -1);

  function evaluate(n, home) {
    switch (n.t) {
      case 'value': return check(n.v);
      case 'array': return Grid.of(n.rows);
      case 'percent': return broadcast(evaluate(n.a, home), null, (a) => num(a) / 100);
      case 'unary': return broadcast(evaluate(n.a, home), null, (a) => (n.op === '-' ? -num(a) : check(a)));
      case 'binary': return broadcast(evaluate(n.a, home), evaluate(n.b, home), (a, b) => binary(n.op, a, b));
      case 'ref': {
        const at = sheetOf(n, home);
        if (at < 0) return fail('#REF!', `there is no sheet named ${n.sheet}`);
        const { values, rows, cols } = data[at];
        if (n.single) return check(values.get(n.r1 * MAX_COLS + n.c1) ?? null);
        // A whole column or row reaches as far as the sheet's cells do.
        const r2 = n.r2 === MAX_ROWS - 1 ? Math.max(n.r1, rows - 1) : n.r2, c2 = n.c2 === MAX_COLS - 1 ? Math.max(n.c1, cols - 1) : n.c2;
        return new Grid(r2 - n.r1 + 1, c2 - n.c1 + 1, (r, c) => values.get((n.r1 + r) * MAX_COLS + n.c1 + c) ?? null);
      }
      case 'call': {
        const fn = FUNCTIONS[n.name];
        if (fn.clock) return fn.run(clock);
        if (fn.lazy) return fn.run(...n.args.map((a) => () => evaluate(a, home)));
        if (fn.raw) return fn.run(...n.args.map((a) => caught(() => evaluate(a, home))));
        return fn.run(...n.args.map((a) => evaluate(a, home)));
      }
      default: throw new Error(`unknown node ${n.t}`);
    }
  }
  function settle(s, key, formula) {
    data[s].values.set(key, formula.error ?? caught(() => {
      let v = evaluate(formula.ast, s);
      if (v instanceof Grid) { if (v.rows * v.cols !== 1) fail('#SPILL!', 'this gives several values, and a cell shows one. Use it inside another function, such as SUM or TEXTJOIN'); v = check(v.at(0, 0)); }
      return typeof v === 'number' ? finite(v) : v ?? 0;
    }));
  }

  // Each formula after the ones it reads: depth first, with a stack of its own.
  const lists = data.map((d) => [...d.formulas.keys()].sort((a, b) => a - b));
  const firstAtLeast = (list, key) => { let lo = 0, hi = list.length; while (lo < hi) { const m = (lo + hi) >> 1; if (list[m] < key) lo = m + 1; else hi = m; } return lo; };
  function* needs(s, formula) {
    for (const ref of formula.refs) {
      const at = sheetOf(ref, s);
      if (at < 0) continue;
      if (ref.single) { const k = ref.r1 * MAX_COLS + ref.c1; if (data[at].formulas.has(k)) yield [at, k]; continue; }
      const list = lists[at];
      for (let i = firstAtLeast(list, ref.r1 * MAX_COLS); i < list.length && list[i] < (ref.r2 + 1) * MAX_COLS; i++) {
        const c = list[i] % MAX_COLS;
        if (c >= ref.c1 && c <= ref.c2) yield [at, list[i]];
      }
    }
  }
  const state = data.map(() => new Map()); // key -> 1 being worked out, 2 done
  for (let s0 = 0; s0 < data.length; s0++) for (const k0 of lists[s0]) {
    if (state[s0].has(k0)) continue;
    const stack = [{ s: s0, k: k0, next: needs(s0, data[s0].formulas.get(k0)) }];
    state[s0].set(k0, 1);
    while (stack.length) {
      const top = stack.at(-1), { value, done } = top.next.next();
      if (!done) {
        const [s, k] = value, seen = state[s].get(k);
        if (seen === 1) { for (let i = stack.length - 1; i >= 0; i--) { stack[i].cycle = true; if (stack[i].s === s && stack[i].k === k) break; } }
        else if (!seen) { state[s].set(k, 1); stack.push({ s, k, next: needs(s, data[s].formulas.get(k)) }); }
        continue;
      }
      stack.pop();
      if (top.cycle) data[top.s].values.set(top.k, err('#CYCLE!', 'this formula depends on its own cell'));
      else settle(top.s, top.k, data[top.s].formulas.get(top.k));
      state[top.s].set(top.k, 2);
    }
  }
  const at = (s, name) => { const p = parseCell(name); return p ? data[s]?.values.get(p.r * MAX_COLS + p.c) ?? null : null; };
  return {
    value: at,
    valueAt: (s, r, c) => data[s]?.values.get(r * MAX_COLS + c) ?? null,
    /** The rows and columns the sheet's cells reach. */
    size: (s) => ({ rows: data[s]?.rows ?? 0, cols: data[s]?.cols ?? 0 }),
  };
}

/** The number format a formula's result reads best in where its cell has none: a date for =TODAY(). */
export function formulaFormat(formula) {
  const { ast } = read(formula);
  const number = ast?.t === 'call' ? FUNCTIONS[ast.name].number : null;
  return number ? { number } : undefined;
}
