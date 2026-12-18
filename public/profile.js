// The same engine runs in a local worker and in self-contained reports with
// rows. No DOM, network, credentials, file readers or persistence.
const numeric = (type) => type === 'integer' || type === 'number';
const ordered = (type) => numeric(type) || type === 'date';
const categoryLimit = 50;

function asNumber(value) {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string') return NaN;
  const text = value.trim();
  // Keep zero-padded identifiers and integers outside JS's exact range as text.
  if (!/^[+-]?(?:(?:0|[1-9]\d*)(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text)) return NaN;
  const n = Number(text);
  return !Number.isSafeInteger(n) && /^[+-]?\d+$/.test(text) ? NaN : n;
}

function asDate(value) {
  if (typeof value !== 'string') return NaN;
  const text = value.trim();
  if (!/^\d{4}-\d\d-\d\d(?:[ T]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?$/i.test(text)) return NaN;
  const day = text.slice(0, 10);
  const d = Date.parse(day);
  if (!Number.isFinite(d) || new Date(d).toISOString().slice(0, 10) !== day) return NaN;
  if (text === day) return d;
  // Zone-less timestamps have the same meaning in every reader's browser.
  return Date.parse(text.replace(' ', 'T') + (/(Z|[+-]\d\d:?\d\d)$/i.test(text) ? '' : 'Z'));
}

// Keep the parsed values where inference succeeds. If a late cell makes
// this a text column, use the original spellings from rows.
function infer(rows, index, values) {
  let count = 0, number = true, integer = true, date = true, bool = true;
  for (let i = 0; i < rows.length; i++) {
    const value = rows[i][index];
    if (value == null) { values[i] = value; continue; }
    count++;
    if (number) {
      const n = asNumber(value);
      number = Number.isFinite(n);
      integer &&= Number.isSafeInteger(n);
      if (number) values[i] = n;
    }
    bool &&= /^(true|false)$/i.test(String(value).trim());
    if (date) {
      const d = asDate(value);
      date = Number.isFinite(d);
      if (date) values[i] = d;
    }
  }
  if (!count) return 'empty';
  if (number) return integer ? 'integer' : 'number';
  if (date) return 'date';
  if (bool) return 'boolean';
  const distinct = new Set();
  for (const row of rows) if (row[index] != null && distinct.add(String(row[index])).size > categoryLimit) return 'text';
  return distinct.size < count ? 'category' : 'text';
}

function field(name, index, rows, type) {
  const values = new Array(rows.length);
  if (type === undefined) {
    type = infer(rows, index, values);
    if (ordered(type) || type === 'empty') return { name, index, type, values };
  }
  const parse = numeric(type) ? asNumber : type === 'date' ? asDate
    : type === 'boolean' ? (v) => String(v).trim().toLowerCase() : String;
  for (let i = 0; i < rows.length; i++) {
    const value = rows[i][index];
    values[i] = value == null ? value : parse(value);
  }
  return { name, index, type, values };
}

// Use a power of two to keep sums of squares and their products in range.
// The same units apply to all complete pairs within a single selection.
function unit({ min, max } = {}) {
  const size = Math.max(Math.abs(min), Math.abs(max));
  return size && (size < 1e-70 || size > 1e70) ? 2 ** Math.min(1023, Math.floor(Math.log2(size))) : 1;
}

function interpolate(a, b, p) {
  return Number.isFinite(b - a) ? a + (b - a) * p : a * (1 - p) + b * p;
}

// Linear interpolation at (n - 1) p, including for even-sized samples.
function quantile(sorted, p) {
  const pos = (sorted.length - 1) * p, i = Math.floor(pos);
  return interpolate(sorted[i], sorted[Math.ceil(pos)], pos - i);
}

function statistics(sorted) {
  const min = sorted[0], max = sorted.at(-1);
  const scale = unit({ min, max });
  const q1 = quantile(sorted, .25), q3 = quantile(sorted, .75);
  const margin = 1.5 * (q3 - q1);
  let mean = 0, squares = 0;
  for (let i = 0; i < sorted.length; i++) {
    const v = sorted[i] / scale;
    const delta = v - mean;
    mean += delta / (i + 1);
    squares += delta * (v - mean);
  }
  return {
    min, q1, median: quantile(sorted, .5), q3, max, mean: mean * scale,
    lower: q1 - margin, upper: q3 + margin, sd: sorted.length > 1 ? Math.sqrt(squares / (sorted.length - 1)) * scale : null,
  };
}

function histogram(sorted, type) {
  const min = sorted[0], max = sorted.at(-1), span = max - min;
  const discrete = type === 'integer' && span < 32;
  const n = !span ? 1 : discrete ? span + 1 : Math.min(32, Math.max(6, Math.ceil(Math.sqrt(sorted.length))));
  // All bins include their lower bound. The final one also includes the max.
  const bins = [];
  let start = 0;
  for (let i = 0; i < n; i++) {
    const closed = discrete || i === n - 1;
    const lo = discrete ? min + i : interpolate(min, max, i / n);
    const hi = discrete ? lo : closed ? max : interpolate(min, max, (i + 1) / n);
    let end = start;
    while (end < sorted.length && (closed ? sorted[end] <= hi : sorted[end] < hi)) end++;
    bins.push({ lo, hi, closed, count: end - start });
    start = end;
  }
  return bins;
}

function outside(v, { lower, upper }) {
  return v != null && (v < lower || v > upper);
}

// Count code points (including surrogate pairs) without copying the string.
function characters(text) {
  let length = 0;
  for (const ch of text) length++;
  return length;
}

// Keep ties in source order. A column of IDs can have half a million
// distinct values. Only its first few levels ever need to be displayed.
function mostFrequent(levels, limit) {
  const top = [];
  for (const [value, count] of levels) {
    if (top.length === limit && count <= top.at(-1).count) continue;
    let i = top.length;
    while (i && count > top[i - 1].count) i--;
    top.splice(i, 0, { value, count });
    if (top.length > limit) top.pop();
  }
  return top;
}

function describe({ name, index, type, values }, ids, flagged, scratch) {
  const frequencies = ordered(type) ? null : new Map();
  let missing = 0, length = 0, signedZero = false;
  for (const id of ids) {
    const v = values[id];
    if (v == null) missing++;
    else if (!frequencies) {
      scratch[length++] = v;
      if (Object.is(v, -0)) signedZero = true;
    } else {
      frequencies.set(v, (frequencies.get(v) || 0) + 1);
      if (type === 'text') scratch[length++] = characters(v);
    }
  }
  const top = frequencies ? mostFrequent(frequencies, type === 'category' ? categoryLimit : 12) : [];
  const column = { name, index, type, missing, valid: ids.length - missing, distinct: frequencies?.size || 0, top, outliers: 0 };
  if (length) {
    // Typed numeric sort normally avoids a JS call on every comparison.
    // Its default order puts -0 first, so keep the stable tie rule there.
    const sorted = scratch.subarray(0, length);
    sorted.sort(signedZero ? (a, b) => a - b : undefined);
    if (type === 'text') {
      const { min, median, max, mean } = statistics(sorted);
      column.lengths = { min, median, max, mean };
      column.bins = histogram(sorted, 'integer');
      return column;
    }
    for (let i = 0; i < sorted.length; i++) if (sorted[i] !== sorted[i - 1]) column.distinct++;
    column.bins = histogram(sorted, type);
    column.stats = statistics(sorted);
    if (numeric(type)) {
      for (const id of ids) if (outside(values[id], column.stats)) {
        column.outliers++;
        flagged.add(id);
      }
    }
  }
  return column;
}

function pearson(n, xx, yy, xy) {
  return n > 1 && xx > 0 && yy > 0 ? Math.max(-1, Math.min(1, xy / Math.sqrt(xx * yy))) : null;
}

// Pairwise deletion. Center online so large offsets don't erase the variance.
function correlate(a, b, ids, columns) {
  const scaleX = unit(columns[a.index].stats), scaleY = unit(columns[b.index].stats);
  let n = 0, meanX = 0, meanY = 0, xx = 0, yy = 0, xy = 0;
  for (const id of ids) {
    if (a.values[id] == null || b.values[id] == null) continue;
    const x = a.values[id] / scaleX, y = b.values[id] / scaleY;
    n++;
    const dx = x - meanX, dy = y - meanY;
    meanX += dx / n;
    meanY += dy / n;
    xx += dx * (x - meanX);
    yy += dy * (y - meanY);
    xy += dx * (y - meanY);
  }
  const r = pearson(n, xx, yy, xy);
  return { x: a.index, y: b.index, n, r };
}

// Columns complete on this selection all use exactly the same rows. Update
// their means and sums of squares once per row, sharing the deviations
// across the upper triangle. Preserve the operation order in correlate().
function completePairs(fields, ids, columns) {
  const width = fields.length;
  const values = fields.map(f => f.values), scales = fields.map(f => unit(columns[f.index].stats));
  const means = new Float64Array(width), squares = new Float64Array(width);
  const before = new Float64Array(width), after = new Float64Array(width);
  const products = new Float64Array(width * (width - 1) / 2);
  let n = 0;
  for (const id of ids) {
    n++;
    for (let j = 0; j < width; j++) {
      const value = values[j][id] / scales[j];
      before[j] = value - means[j];
      means[j] += before[j] / n;
      after[j] = value - means[j];
      squares[j] += before[j] * after[j];
    }
    let k = 0;
    for (let i = 0; i < width; i++) {
      const dx = before[i];
      for (let j = i + 1; j < width; j++) products[k++] += dx * after[j];
    }
  }
  const pairs = [];
  for (let i = 0; i < width; i++) for (let j = i + 1; j < width; j++) {
    const r = pearson(n, squares[i], squares[j], products[pairs.length]);
    pairs.push({ x: fields[i].index, y: fields[j].index, n, r });
  }
  return pairs;
}

function correlations(fields, ids, columns) {
  const numbers = fields.filter((f) => numeric(f.type)), pairs = [];
  const complete = numbers.filter(f => !columns[f.index].missing);
  const shared = complete.length >= 4 && completePairs(complete, ids, columns);
  if (shared && complete.length === numbers.length) return shared;
  let k = 0;
  for (let i = 0; i < numbers.length; i++) {
    for (let j = i + 1; j < numbers.length; j++) {
      const a = numbers[i], b = numbers[j];
      pairs.push(shared && !columns[a.index].missing && !columns[b.index].missing
        ? shared[k++] : correlate(a, b, ids, columns));
    }
  }
  return pairs;
}

function scatter(a, b, ids, columns) {
  const { n, r } = correlate(a, b, ids, columns);
  // Only the marks are sampled. r and n above use every complete pair.
  const points = [], size = Math.min(1500, n);
  let seen = 0;
  for (const id of ids) {
    const x = a.values[id], y = b.values[id];
    if (x == null || y == null) continue;
    if (seen++ === Math.floor(points.length * n / size)) points.push([x, y, id + 1]);
  }
  return { kind: 'scatter', n, r, points };
}

// A published summary can show a binned joint distribution, never the
// scatterplot's individual coordinates or source row identifiers.
function density(x, y, fields, ids, columns) {
  const bins = 12;
  const grid = Array.from({ length: bins }, () => Array(bins).fill(0));
  const bin = (v, { min, max }) => {
    const divisor = Number.isFinite(max - min) ? 1 : 2;
    const ratio = (v / divisor - min / divisor) / (max / divisor - min / divisor);
    return Math.min(bins - 1, Math.floor(ratio * bins));
  };
  for (const id of ids) {
    const a = fields[x].values[id], b = fields[y].values[id];
    if (a != null && b != null) grid[bin(b, columns[y].stats)][bin(a, columns[x].stats)]++;
  }
  return grid;
}

function groupMeans(category, measure, ids) {
  const levels = new Map();
  let n = 0;
  for (const id of ids) {
    const value = category.values[id], number = measure.values[id];
    if (value == null || number == null) continue;
    n++;
    let group = levels.get(value);
    if (!group) levels.set(value, group = { value, count: 0, mean: 0 });
    group.mean = interpolate(group.mean, number, 1 / ++group.count);
  }
  const groups = [...levels.values()].sort((a, b) => b.count - a.count).slice(0, 12);
  return { kind: 'groups', category: category.index, measure: measure.index, n, groups };
}

// Look for a descriptive comparison, with a minimum group size, not a
// significance test. Use the same complete pairs and means as the chart.
function groupContrast(columns, fields, ids) {
  const minimum = Math.max(5, Math.ceil(ids.length * .05));
  const measures = columns.filter((c) => numeric(c.type) && c.stats?.sd > 0);
  let best, score = .75, budget = 5_000_000;
  for (const c of columns) {
    if (c.type !== 'category' && c.type !== 'boolean') continue;
    if (c.distinct < 2 || c.distinct > 12 || c.top[1].count < minimum) continue;
    for (const m of measures) {
      // An observation needn't compare every cell of every cross-product
      // on very wide tables. The interactive pair selector always can.
      if ((budget -= ids.length) < 0) return best;
      const { groups } = groupMeans(fields[c.index], fields[m.index], ids);
      const supported = groups.filter((g) => g.count >= minimum).sort((a, b) => a.mean - b.mean);
      if (supported.length < 2) continue;
      const low = supported[0], high = supported.at(-1);
      const gap = (high.mean - low.mean) / m.stats.sd;
      if (gap > score) {
        score = gap;
        best = { category: c.index, measure: m.index, high, low };
      }
    }
  }
  return best;
}

function cross(a, b, ids) {
  const complete = ids.filter((id) => a.values[id] != null && b.values[id] != null);
  const levels = (f) => {
    const freq = new Map();
    for (const id of complete) freq.set(f.values[id], (freq.get(f.values[id]) || 0) + 1);
    return mostFrequent(freq, 10).map(({ value }) => value);
  };
  const xs = levels(a), ys = levels(b);
  const counts = ys.map(() => xs.map(() => 0));
  for (const id of complete) {
    const x = xs.indexOf(a.values[id]), y = ys.indexOf(b.values[id]);
    if (x >= 0 && y >= 0) counts[y][x]++;
  }
  return { kind: 'cross', n: complete.length, xs, ys, counts };
}

// Exact row equality includes null positions and the original scalar types.
// All supported predicates depend on cell values, so a duplicate group can
// only enter or leave a selection together.
function duplicateIndex(rows) {
  // Each leaf is an original row number. When different rows reach the
  // same leaf, branch on a column where they differ. Each path can test
  // a column at most once. The parser returns finite scalar cells or null.
  const root = { column: 0, byValue: new Map() }, groups = new Map(), groupFor = new Map();
  for (let id = 0; id < rows.length; id++) {
    const row = rows[id];
    let node = root, previous = node.byValue.get(row[node.column]);
    while (typeof previous === 'object') {
      node = previous;
      previous = node.byValue.get(row[node.column]);
    }
    if (previous === undefined) { node.byValue.set(row[node.column], id); continue; }
    // Confirm every remaining cell in its original type. Column zero
    // already matched at the root.
    const other = rows[previous];
    let column = 1;
    while (column < row.length && row[column] === other[column]) column++;
    if (column < row.length) {
      const byValue = new Map();
      byValue.set(other[column], previous);
      byValue.set(row[column], id);
      node.byValue.set(row[node.column], { column, byValue });
      continue;
    }
    if (!groups.has(previous)) {
      groups.set(previous, [previous + 1]);
      groupFor.set(previous, previous + 1);
    }
    groups.get(previous).push(id + 1);
    groupFor.set(id, previous + 1);
  }
  return { groups, groupFor };
}

function describeDuplicates(ids, groups) {
  const examples = [];
  let repeated = 0;
  for (const id of ids) {
    const group = groups.get(id);
    if (!group) continue;
    repeated += group.length;
    examples.push(group);
  }
  examples.sort((a, b) => b.length - a.length);
  return { extra: repeated - examples.length, groups: examples.length, repeated, examples: examples.slice(0, 8) };
}

function match(v, f) {
  if (f.op === 'missing') return v == null;
  if (v == null) return false;
  switch (f.op) {
    case 'present': return true;
    case 'equals': return v === f.value;
    case 'contains': return String(v).toLowerCase().includes(f.value.toLowerCase());
    case 'length': v = characters(v); // fall through to the same bin bounds
    case 'range': return (f.lo == null || v >= f.lo) && (f.hi == null || (f.closed === false ? v < f.hi : v <= f.hi));
    case 'outside': return outside(v, f);
    default: return false;
  }
}

export function createProfile({ headers, rows, types }) {
  // Infer once on the whole source. Filtering must never turn a date into
  // an empty/string column or change how existing range filters are evaluated.
  const fields = headers.map((name, i) => field(name, i, rows, types?.[i]));
  const all = rows.map((_, i) => i);
  const { groups, groupFor } = duplicateIndex(rows);
  const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  let ids, result, order;

  function accepts(id, f) {
    if (f.op === 'duplicate') return f.group == null ? groupFor.has(id) : groupFor.get(id) === f.group;
    if (f.op === 'incomplete') return rows[id].includes(null);
    if (f.op === 'cell') return rows[id][f.column] === f.value;
    if (f.op === 'any') return f.rules.some((rule) => accepts(id, rule));
    return match(fields[f.column].values[id], f);
  }

  function select({ filters = [], search = '' } = {}) {
    order = null;
    const query = search.trim().toLowerCase();
    ids = filters.length || query ? all.filter((id) => filters.every((f) => accepts(id, f))
      && (!query || rows[id].some((v) => v != null && String(v).toLowerCase().includes(query)))) : all;
    const flagged = new Set();
    // The output stores scalars and bins only. One sort buffer serves
    // every numeric, date and text column in the selection.
    const scratch = fields.some(f => ordered(f.type) || f.type === 'text') && new Float64Array(ids.length);
    const columns = fields.map((f) => describe(f, ids, flagged, scratch));
    const missing = columns.reduce((sum, c) => sum + c.missing, 0);
    const outliers = columns.reduce((sum, c) => sum + c.outliers, 0);
    let incomplete = 0;
    for (const id of ids) if (rows[id].includes(null)) incomplete++;
    const duplicates = describeDuplicates(ids, groups);
    const pairs = correlations(fields, ids, columns);
    const contrast = groupContrast(columns, fields, ids);
    result = { count: ids.length, total: rows.length, columns, missing, incomplete, outliers, affected: flagged.size, duplicates, pairs, contrast };
    return result;
  }

  function pair({ x, y }) {
    const a = fields[x], b = fields[y];
    if (ordered(a.type) && ordered(b.type)) return scatter(a, b, ids, result.columns);
    if (ordered(a.type)) return groupMeans(b, a, ids);
    if (ordered(b.type)) return groupMeans(a, b, ids);
    return cross(a, b, ids);
  }

  function preview({ column = -1, descending = false, offset = 0, limit = 25 } = {}) {
    if (order?.column !== column || order.descending !== descending) {
      const f = fields[column], sign = descending ? -1 : 1;
      const sorted = !f ? (descending ? [...ids].reverse() : ids) : [...ids].sort((i, j) => {
        const a = f.values[i], b = f.values[j];
        if (a == null || b == null) return Number(a == null) - Number(b == null);
        return sign * (ordered(f.type) ? a - b : collator.compare(a, b));
      });
      order = { column, descending, sorted };
    }
    return order.sorted.slice(offset, offset + limit).map((id) => ({
      row: id + 1, values: rows[id], duplicate: groupFor.has(id),
      outliers: result.columns.filter((c) => c.outliers && outside(fields[c.index].values[id], c.stats)).map((c) => c.index),
    }));
  }

  // Build an independent projection. Never serialize view state, search terms,
  // category labels, cached plots or a hidden preview into a summary.
  function snapshot({ includeRows = false } = {}) {
    if (includeRows === true) {
      return { table: { headers, types: fields.map((f) => f.type), rows: ids.map((id) => rows[id]) } };
    }
    const { count, missing, incomplete, outliers, affected, duplicates } = result;
    const { extra, groups, repeated } = duplicates;
    const columns = result.columns.map(({ index, name, type, missing, valid, distinct, stats, lengths, bins, top, outliers }) => ({
      index, name, type, missing, valid, distinct, stats, lengths, bins, outliers, top: top.map(({ count }) => ({ count })),
    }));
    const pairs = result.pairs.map(({ x, y, n, r }) => ({ x, y, n, r }));
    // Bound the size of the joint histograms on wide datasets. The matrix
    // still contains every numeric pair and its complete-pair count.
    const strongest = pairs.filter((p) => p.r != null).sort((a, b) => Math.abs(b.r) - Math.abs(a.r));
    for (const p of strongest.slice(0, 16)) p.grid = density(p.x, p.y, fields, ids, columns);
    return { summary: { count, total: count, missing, incomplete, outliers, affected, columns, pairs, duplicates: { extra, groups, repeated } } };
  }

  return { select, pair, preview, snapshot };
}
