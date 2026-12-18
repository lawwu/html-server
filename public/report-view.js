// Shared by the local explorer and the standalone HTML document. Data stays
// out of identifiers, event handlers, CSS and markup. Dynamic text and quoted
// attributes both use esc(). Column references are integer positions.
// Keep a long cell from filling the DOM with many copies of its full text.
// Filters, searches, cardinality and exports still use the complete value.
const excerpt = (s, limit = 512) => s.length <= limit ? s : s.slice(0, limit) + '…';
const esc = (s) => excerpt(String(s)).replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const intFormat = new Intl.NumberFormat('en-US');
const decimal = new Intl.NumberFormat('en-US', { maximumFractionDigits: 3 });
const smallDecimal = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 4 });
const count = (n) => intFormat.format(n);
const plural = (n, unit) => `${count(n)} ${n === 1 ? unit : unit.endsWith('copy') ? unit.slice(0, -1) + 'ies' : unit + 's'}`;
const fraction = (a, b) => b ? a / b : 0;
const pct = (a, b) => {
  if (!b) return '—';
  const p = 100 * a / b;
  return p > 0 && p < .1 ? '<0.1%' : p > 99.9 && p < 100 ? '>99.9%' : `${+p.toFixed(1)}%`;
};
const fmt = (n) => n == null || !Number.isFinite(n) ? '—'
  : (n && Math.abs(n) < .001) || Math.abs(n) >= 1e10 ? n.toExponential(3)
  : Math.abs(n) < 1 ? smallDecimal.format(n) : decimal.format(n);
const typeLabel = { integer: 'Integer', number: 'Number', boolean: 'Boolean', date: 'Date', category: 'Category', text: 'Text', empty: 'Empty' };
const isNumber = (c) => c.type === 'integer' || c.type === 'number';
const typeTag = (c) => `<span class="type ${c.type}"><i></i>${typeLabel[c.type]}</span>`;
const valueLabel = (c, v) => {
  if (v == null) return '—';
  if (c.type === 'date') return new Date(v).toISOString().replace(/T00:00:00.000Z$/, '').replace('.000Z', 'Z').replace('T', ' ');
  if (!isNumber(c)) return String(v);
  // Keep small differences visible even when both endpoints would round to
  // the same printed number, e.g. a measurement near a large offset.
  const { min, max } = c.stats || {};
  return min !== max && fmt(min) === fmt(max) ? String(v) : fmt(v);
};
const paths = {
  logo: 'M4 19v-6m5.4 6V5m5.3 14V9M20 19V3',
  lock: 'M6 10h12a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Zm2 0V7a4 4 0 0 1 8 0v3m-4 4v3',
  folder: 'M3 18V6a2 2 0 0 1 2-2h5l2.5 3H19a2 2 0 0 1 2 2v1M3 19l2.5-8H22l-2.5 8Z',
  publish: 'M12 16V3m-5 5 5-5 5 5M4 14v5a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-5',
  close: 'M6 6l12 12M6 18 18 6', arrow: 'M4 12h16m-6-6 6 6-6 6', next: 'm9 6 6 6-6 6', prev: 'm15 6-6 6 6 6',
  overview: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7Z',
  columns: 'M3 20V9h4v11zm7 0V4h4v16zm7 0V12h4v8z',
  relationships: 'M3 4v17h18M7 14h.5M12 10h.5M16 12h.5M16 5h.5M20 7h.5M8 9h.5',
  quality: 'm12 2 8 3v6c0 5-3 8-8 11-5-3-8-6-8-11V5zM8 12l3 3 5-6',
  preview: 'M3 4h18v16H3zm0 5h18M3 14h18M10 9v11',
  rows: 'M3 4h18v6H3zm0 10h18v6H3z', fields: 'M3 4h7v16H3zm11 0h7v16h-7z',
  duplicate: 'M9 8h11v13H9zM5 16H4V3h11v1',
  missing: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM8.5 12h7',
  outlier: 'M3 13h4l3-9 4 16 3-10 1.5 3H22',
  search: 'M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0ZM15.5 15.5 21 21',
  filter: 'M3 5h18l-7 8v5l-4 2v-7z', trend: 'm3 17 7-7 4 4 7-9m-6 0h6v6',
  bulb: 'M9 18h6m-5 3h4m-5-6c0-2-3-2.5-3-7a6 6 0 0 1 12 0c0 4.5-3 5-3 7z',
  check: 'm5 12 4 4L19 6', reset: 'M4 10a8 8 0 1 1 1 7M4 4v6h6',
  sort: 'M8 4v16m-4-4 4 4 4-4M16 20V4l-4 4m4-4 4 4', asc: 'M12 20V4m-6 6 6-6 6 6', desc: 'M12 4v16m-6-6 6 6 6-6',
};
export const icon = (key) => `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[key]}"/></svg>`;

function mini(c) {
  const values = c.bins || c.top.slice(0, 12);
  if (!values.length) return '<span class="muted">No values</span>';
  const max = Math.max(...values.map((v) => v.count));
  return `<span class="mini ${c.type}" aria-hidden="true">${values.map((v, i) => {
    const label = c.bins ? rangeLabel(c, v) + (c.lengths ? ' characters' : '') : v.value ?? `Value ${i + 1}`;
    const tip = `${excerpt(String(label), 96)} · ${plural(v.count, 'row')} (${pct(v.count, c.valid)})`;
    return `<i data-tip="${esc(tip)}" style="height:${v.count ? Math.max(7, 100 * v.count / max) : 0}%"></i>`;
  }).join('')}</span>`;
}

function metrics(p, canFilter) {
  const cells = p.count * p.columns.length;
  const numbers = p.columns.filter(isNumber).length;
  const tile = (glyph, label, value, caption, tab) =>
    `<button class="metric" data-tab="${tab}">
      <span>${icon(glyph)}${label}</span><strong>${count(value)}</strong><small>${caption}</small>
    </button>`;
  return `<section class="metrics" aria-label="Dataset summary">
    ${tile('rows', 'Rows', p.count, p.total !== p.count ? `of ${count(p.total)} total` : `${count(p.count - p.incomplete)} complete`, canFilter ? 'preview' : 'quality')}
    ${tile('fields', 'Columns', p.columns.length, `${numbers} numeric`, 'columns')}
    ${tile('missing', 'Missing cells', p.missing, `${esc(pct(p.missing, cells))} of all cells`, 'quality')}
    ${tile('duplicate', 'Duplicate rows', p.duplicates.extra, `${plural(p.duplicates.groups, 'group')}`, 'quality')}
    ${tile('outlier', 'Outliers', p.outliers, `across ${plural(p.affected, 'row')}`, 'quality')}
  </section>`;
}

const responsiveLabel = (label, short) => short ? `<span class="wide-label">${label}</span><span class="short-label">${short}</span>` : label;

function schema(p) {
  return `<section class="panel schema">
    <div class="panel-head"><h2>Column profiles</h2><button class="link" data-tab="columns">Explore columns ${icon('arrow')}</button></div>
    <div class="scroll"><table aria-label="Column profiles">
      <thead><tr><th>Column</th><th>Type</th><th>${responsiveLabel('Distribution', 'Shape')}</th><th class="num">Distinct</th><th class="num">Missing</th><th></th></tr></thead>
      <tbody>${p.columns.map((c) => `<tr data-field="${c.index}">
        <th scope="row"><button class="field" title="${esc(c.name)}" data-field="${c.index}">${esc(c.name)}</button>${typeTag(c)}</th>
        <td>${typeTag(c)}</td><td>${mini(c)}</td><td class="num">${count(c.distinct)}</td>
        <td class="num ${c.missing ? 'warning' : 'muted'}">${count(c.missing)} <small>${esc(pct(c.missing, p.count))}</small></td>
        <td>${icon('next')}</td></tr>`).join('')}</tbody>
    </table></div>
  </section>`;
}

function observations(p) {
  const notes = [];
  const note = (glyph, title, text, target) => notes.push(`<button class="finding" ${target}>
    <span class="symbol ${glyph}">${icon(glyph)}</span><span><b>${esc(title)}</b>${esc(text)}</span>${icon('next')}</button>`);
  const strongest = bestPair(p);
  if (p.contrast) {
    const { category, measure, high, low } = p.contrast;
    const describe = (g) => `${fmt(g.mean)} for “${g.value}” (n = ${count(g.count)})`;
    note('trend', `${p.columns[measure].name} by ${p.columns[category].name}`,
      `The mean is ${describe(high)} and ${describe(low)}.`, `data-pair="${category},${measure}"`);
  } else if (strongest && Math.abs(strongest.r) >= .5) {
    const { x, y, r, n } = strongest;
    note('trend', `${r < 0 ? 'Negative' : 'Positive'} correlation`,
      `${p.columns[x].name} and ${p.columns[y].name} have r = ${r.toFixed(2)} across ${plural(n, 'complete pair')}.`, `data-pair="${x},${y}"`);
  }
  const most = (key) => p.columns.reduce((a, b) => b[key] > a[key] ? b : a);
  const gaps = most('missing'), tails = most('outliers');
  if (gaps.missing) note('missing', 'Missing values', `${gaps.name} is missing in ${plural(gaps.missing, 'row')} (${pct(gaps.missing, p.count)}).`, `data-field="${gaps.index}"`);
  if (tails.outliers) note('outlier', 'Unusual values', `${tails.name} has ${plural(tails.outliers, 'value')} outside the 1.5 × IQR fences (${pct(tails.outliers, tails.valid)}).`, `data-field="${tails.index}"`);
  const dominant = p.columns.filter((c) => !c.stats && c.distinct > 1 && c.top[0].count / c.valid > .5)
    .sort((a, b) => b.top[0].count / b.valid - a.top[0].count / a.valid)[0];
  if (dominant) {
    const { count: n, value } = dominant.top[0];
    note('columns', 'Concentrated values', `${value == null ? 'One value' : '“' + value + '”'} accounts for ${pct(n, dominant.valid)} of ${dominant.name} (${count(n)} of ${count(dominant.valid)} present).`, `data-field="${dominant.index}"`);
  }
  const flat = p.columns.find((c) => c.distinct === 1 && c.valid > 1);
  if (p.duplicates.extra) note('duplicate', 'Repeated records',
    `${plural(p.duplicates.repeated, 'row')} in ${plural(p.duplicates.groups, 'identical group')} account for ${plural(p.duplicates.extra, 'extra copy')}.`, 'data-tab="quality"');
  if (flat) note('fields', 'Constant column', `All ${count(flat.valid)} present values in ${flat.name} are identical.`, `data-field="${flat.index}"`);
  const key = p.columns.find((c) => c.distinct === p.count && p.count > 1);
  if (key) note('check', 'Unique values', `${key.name} has a different value in each of the ${count(p.count)} rows.`, `data-field="${key.index}"`);
  if (!p.missing && p.count) note('quality', 'Complete coverage', `All ${count(p.columns.length * p.count)} cells contain a value.`, 'data-tab="quality"');
  return `<section class="panel notes"><div class="panel-head"><h2>${icon('bulb')}Observations</h2></div>${notes.slice(0, 4).join('')}</section>`;
}

function options(columns, selected) {
  return columns.map((c) => `<option value="${c.index}"${selected === c.index ? ' selected' : ''}>${esc(c.name)}</option>`).join('');
}

function rangeLabel(c, { lo, hi, closed }) {
  if ((c.type === 'integer' || c.lengths) && lo != null && hi != null) {
    const first = Math.ceil(lo), last = closed === false ? Math.ceil(hi) - 1 : Math.floor(hi);
    if (last >= first) return first === last ? count(first) : `${count(first)} to ${count(last)}`;
  }
  if (lo == null) return `≤ ${valueLabel(c, hi)}`;
  if (hi == null) return `≥ ${valueLabel(c, lo)}`;
  if (lo === hi) return valueLabel(c, lo);
  return `${valueLabel(c, lo)} to ${closed === false ? '< ' : ''}${valueLabel(c, hi)}`;
}

function histogramView(c, canFilter) {
  const peak = Math.max(...c.bins.map((b) => b.count));
  const label = (v) => esc(valueLabel(c, v));
  const { min, max } = c.stats || c.lengths;
  return `<div class="hist ${c.type}" role="group" aria-label="Distribution of ${esc(c.name)}">
    <div class="hist-y"><span>${count(peak)}</span>${peak > 1 ? `<span>${fmt(peak / 2)}</span>` : ''}<span>0</span></div>
    <div class="bars">${c.bins.map((bin, i) => {
      const text = `${rangeLabel(c, bin)}, ${plural(bin.count, 'row')}`;
      const attrs = `aria-label="${esc(text)}" data-tip="${esc(text + ' · ' + pct(bin.count, c.valid))}"`;
      const bar = `<i style="height:${100 * bin.count / peak}%;min-height:${bin.count ? 3 : 0}px"></i>`;
      return canFilter && bin.count ? `<button data-bin="${i}" ${attrs}>${bar}</button>`
        : `<span tabindex="0" role="img" ${attrs}>${bar}</span>`;
    }).join('')}</div>
    <div class="hist-x"><span>${label(min)}</span>${c.bins.length > 1 ? `<span>${label(max)}</span>` : ''}</div>
  </div>`;
}

function binRule(c, first, last = first) {
  const { lo } = c.bins[first], { hi, closed } = c.bins[last];
  return { op: c.lengths ? 'length' : 'range', column: c.index, lo, hi, closed };
}

function enableBinDrag(bars, c, apply) {
  const marks = [...bars.children];
  if (marks.length < 2) return;
  let start, dragged;
  const at = (e) => {
    const { left, width } = bars.getBoundingClientRect();
    return Math.max(0, Math.min(marks.length - 1, Math.floor((e.clientX - left) * marks.length / width)));
  };
  bars.onpointerdown = (e) => {
    if (e.button || !e.isPrimary) return;
    dragged = false;
    start = at(e);
    marks[start].setPointerCapture(e.pointerId);
  };
  bars.onpointermove = (e) => {
    if (start == null) return;
    const end = at(e);
    marks.forEach((mark, i) => mark.classList.toggle('in-range', i >= Math.min(start, end) && i <= Math.max(start, end)));
  };
  const clear = () => {
    start = null;
    marks.forEach((mark) => mark.classList.remove('in-range'));
  };
  bars.onlostpointercapture = bars.onpointercancel = clear;
  bars.onpointerup = (e) => {
    if (start == null) return;
    const end = at(e);
    if (start !== end) {
      dragged = true;
      apply(binRule(c, Math.min(start, end), Math.max(start, end)));
    }
    clear();
  };
  // One native click also follows a completed drag. Preserve keyboard clicks.
  bars.onclick = (e) => { if (dragged && e.detail) e.stopPropagation(); };
}

function ranks(c, canFilter) {
  const shown = c.top.reduce((n, t) => n + t.count, 0);
  const peak = c.top[0]?.count;
  const element = canFilter ? 'button' : 'div';
  const rows = c.top.map(({ value, count: n }, i) => {
    const label = value == null ? `Value ${i + 1}` : valueLabel(c, value);
    return `<${element} class="rank" ${canFilter ? `data-value="${i}" aria-label="${esc(label)}, ${plural(n, 'row')}"` : ''}>
      <span title="${esc(label)}">${esc(label)}</span>
      <span class="rail"><i style="width:${100 * n / peak}%"></i></span>
      <b>${count(n)}</b><small>${esc(pct(n, c.valid))}</small></${element}>`;
  });
  const more = rows.length > 12 ? `<details><summary>${plural(rows.length - 12, 'more value')}</summary>${rows.slice(12).join('')}</details>` : '';
  const rest = shown < c.valid ? `<p class="muted">${plural(c.valid - shown, 'row')} across ${plural(c.distinct - c.top.length, 'other value')}</p>` : '';
  return `<div class="ranks ${c.type}">${rows.slice(0, 12).join('')}${more}${rest}</div>`;
}

const stat = (label, value) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`;

function columnView(p, c, canFilter) {
  const values = c.stats, lengths = c.lengths;
  const details = lengths ? `<dl class="statistics">
    ${stat('Shortest', count(lengths.min))}${stat('Median length', fmt(lengths.median))}
    ${stat('Longest', count(lengths.max))}${stat('Mean length', fmt(lengths.mean))}</dl>`
    : !values ? '' : `<dl class="statistics">
    ${[['min', 'Minimum'], ['q1', '25th percentile'], ['median', 'Median'], ['q3', '75th percentile'], ['max', 'Maximum'],
      ...(isNumber(c) ? [['mean', 'Mean'], ['sd', 'Sample std. dev.']] : [])]
      .map(([key, label]) => stat(label, valueLabel(c, values[key]))).join('')}
    ${isNumber(c) ? stat('Outliers', count(c.outliers)) : ''}
  </dl>`;
  const missing = c.missing && canFilter ? `<button class="link" data-missing="${c.index}">Inspect missing ${icon('arrow')}</button>` : '';
  const outliers = c.outliers && canFilter ? `<button class="link" data-outliers="${c.index}">Inspect outliers ${icon('arrow')}</button>` : '';
  return `<div class="drill">
    <aside class="panel picker">
      <div class="panel-head"><h2>Columns</h2><span class="muted">${count(p.columns.length)}</span></div>
      ${p.columns.length > 12 ? '<input type="search" class="find" aria-label="Find a column" placeholder="Find a column…" autocomplete="off">' : ''}
      <div class="picker-list">${p.columns.map((item) => `<button data-field="${item.index}" aria-pressed="${item.index === c.index}">
        <span class="picker-label"><b title="${esc(item.name)}">${esc(item.name)}</b>${typeTag(item)}</span>${mini(item)}</button>`).join('')}
        <p class="muted" hidden>No matching columns</p></div>
    </aside>
    <select class="picker-select" aria-label="Selected column">${options(p.columns, c.index)}</select>
    <section class="panel detail">
      <div class="panel-head"><h2>${esc(c.name)}</h2>${typeTag(c)}
        ${canFilter ? `<button class="filter-column">${icon('filter')}Filter column</button>` : ''}
      </div>
      <dl class="statistics basics">${stat('Present', count(c.valid))}${stat('Distinct', count(c.distinct))}
        ${stat('Missing', `${count(c.missing)} (${pct(c.missing, p.count)})`)}${stat('Distinct / present', pct(c.distinct, c.valid))}</dl>
      <div class="distribution">
        <h3>${lengths ? 'Text length in characters' : values ? 'Distribution' : 'Most frequent values'}</h3>
        <p class="muted">${c.bins ? `${plural(c.bins.length, 'bin')} · ${plural(c.valid, 'present value')}` : `Ranked by frequency · ${plural(c.distinct, 'distinct value')}`}
          ${c.valid && canFilter ? ` · ${c.bins ? 'Click or drag across bars' : 'Select a value'} to filter the report` : ''}</p>
        ${c.bins ? histogramView(c, canFilter) : !c.valid ? '<p class="empty-state">No values in this column.</p>' : ranks(c, canFilter)}
      </div>
      ${details}
      ${lengths && (c.distinct < c.valid || (canFilter && c.distinct <= 12)) ? `<div class="distribution"><h3>${c.distinct < c.valid ? 'Most frequent values' : 'Values'}</h3>${ranks(c, canFilter)}</div>` : ''}
      ${isNumber(c) && values ? `<p class="method">Outlier fences · ${fmt(values.lower)} to ${fmt(values.upper)} (1.5 × IQR)</p>` : ''}
      ${missing || outliers ? `<div class="inspect">${missing}${outliers}</div>` : ''}
    </section>
  </div>`;
}

function filterLabel(columns, f) {
  if (f.op === 'duplicate') return f.group ? `Copies of row ${count(f.group)}` : 'All duplicate groups';
  if (f.op === 'incomplete') return 'Any missing cell';
  if (f.op === 'any') return 'Any outlier at selection';
  const c = columns[f.column];
  if (f.op === 'cell') return `${c.name} = ${f.value}`;
  if (f.op === 'length') return `${c.name} length ${rangeLabel(c, f)}`;
  const text = f.op === 'range' ? rangeLabel(c, f) : f.op === 'equals' ? `= ${valueLabel(c, f.value)}`
    : f.op === 'contains' ? `contains “${f.value}”` : f.op === 'outside' ? `outside ${fmt(f.lower)} to ${fmt(f.upper)}` : `is ${f.op}`;
  return `${c.name} ${text}`;
}

function showFilter(root, columns, selected, apply) {
  const dialog = document.createElement('dialog');
  dialog.className = 'popup';
  dialog.setAttribute('aria-label', 'Add filter');
  dialog.innerHTML = `<form method="dialog"><h2>Add filter</h2>
    <label>Filter by column<select name="column">${options(columns, selected)}</select></label>
    <label>Condition<select name="op"></select></label>
    <div class="criteria"></div>
    <div class="problem" role="alert"></div>
    <div class="actions"><button type="button">Cancel</button><button class="primary" type="button">Apply filter</button></div>
  </form>`;
  root.append(dialog);
  const form = dialog.querySelector('form'), input = form.elements;
  const criteria = form.querySelector('.criteria'), error = form.querySelector('.problem');
  const current = () => columns[Number(input.column.value)];
  function condition() {
    const c = current();
    const op = input.op.value;
    error.textContent = '';
    if (op === 'range') {
      const date = c.type === 'date';
      const attrs = date ? 'type="date"' : 'type="number" step="any"';
      criteria.innerHTML = `<div class="bounds">
        <label>${date ? 'From' : 'Minimum'}<input name="lo" ${attrs} placeholder="No minimum"></label>
        <label>${date ? 'Through' : 'Maximum'}<input name="hi" ${attrs} placeholder="No maximum"></label>
        </div><small>Inclusive bounds${date ? ' in UTC' : ''}. Leave either end open.</small>`;
    } else if (op === 'equals' || op === 'contains') {
      const number = isNumber(c);
      criteria.innerHTML = `<label>Value<input name="match" required autocomplete="off" ${number ? 'type="number" step="any"' : 'list="frequent-values"'}></label>
        <datalist id="frequent-values">${c.top.filter((t) => t.value.length <= 512).map((t) => `<option value="${esc(t.value)}"></option>`).join('')}</datalist>`;
    } else criteria.replaceChildren();
  }
  function fieldOptions() {
    const c = current();
    const ops = isNumber(c) ? [['range', 'Between'], ['equals', 'Equals']]
      : c.type === 'date' ? [['range', 'Date range']] : [['equals', 'Equals'], ['contains', 'Contains']];
    if (c.type === 'text') ops.reverse();
    ops.push(['missing', 'Is missing'], ['present', 'Is present']);
    input.op.replaceChildren(...ops.map(([value, text]) => new Option(text, value)));
    condition();
  }
  fieldOptions();
  input.column.onchange = fieldOptions;
  input.op.onchange = condition;
  // In script-only previews even a submit event is blocked. Filter entirely
  // in memory so this form works with no sandbox permissions for forms.
  const submit = form.querySelector('.primary');
  form.onkeydown = (e) => {
    if (e.key !== 'Enter' || e.isComposing || !e.target.matches('input')) return;
    e.preventDefault();
    submit.click();
  };
  submit.onclick = () => {
    if (!form.reportValidity()) return;
    const c = current(), op = input.op.value, filter = { column: c.index, op };
    if (op === 'range') {
      const lo = input.lo.valueAsNumber, hi = input.hi.valueAsNumber;
      if (Number.isNaN(lo) && Number.isNaN(hi)) { error.textContent = 'Enter at least one bound.'; return; }
      if (lo > hi) { error.textContent = 'The lower bound must come first.'; return; }
      if (Number.isFinite(lo)) filter.lo = lo;
      if (Number.isFinite(hi)) filter.hi = hi + (c.type === 'date' ? 86400000 - 1 : 0);
    }
    if (input.match) filter.value = isNumber(c) ? input.match.valueAsNumber
      : c.type === 'boolean' ? input.match.value.toLowerCase() : input.match.value;
    dialog.close();
    apply(filter);
  };
  form.querySelector('[type="button"]').onclick = () => dialog.close();
  dialog.onclose = () => dialog.remove();
  dialog.showModal();
}

function qualityView(p, canFilter) {
  const gaps = p.columns.filter((c) => c.missing).sort((a, b) => b.missing - a.missing);
  const numbers = p.columns.filter(isNumber).sort((a, b) => b.outliers - a.outliers);
  const d = p.duplicates;
  const link = (condition, attrs, text) => canFilter && condition ? `<button class="link" ${attrs}>${text} ${icon('arrow')}</button>` : '';
  const examples = d.examples?.map((group) => `<button class="group" data-dupes="${group[0]}">
    <span>Rows ${group.slice(0, 4).map(count).join(', ')}${group.length > 4 ? '…' : ''}</span><b>× ${count(group.length)}</b>${icon('next')}</button>`).join('');
  return `<div class="quality-grid">
    <section class="panel issues">
      <div class="panel-head"><h2>${icon('missing')}Missing values</h2>${link(p.missing, 'data-incomplete', 'View incomplete rows')}</div>
      <p><strong>${plural(p.missing, 'empty cell')}</strong> across ${plural(p.incomplete, 'row')} · ${esc(pct(p.missing, p.columns.length * p.count))} of all cells</p>
      <div class="issues-list">${gaps.map((c) => {
        const tag = canFilter ? 'button' : 'div';
        return `<${tag} class="rank" ${canFilter ? `data-missing="${c.index}" aria-label="View missing values in ${esc(c.name)}"` : ''}>
          <span title="${esc(c.name)}">${esc(c.name)}</span><span class="rail"><i style="width:${100 * c.missing / p.count}%"></i></span>
          <b>${count(c.missing)}</b><small>${esc(pct(c.missing, p.count))}</small></${tag}>`;
      }).join('') || '<p>Every cell in this selection has a value.</p>'}</div>
      <p class="muted">Nulls, blank cells and absent fields count as missing.</p>
    </section>
    <section class="panel issues">
      <div class="panel-head"><h2>${icon('duplicate')}Duplicate rows</h2>${link(d.extra, 'data-dupes', 'View duplicate rows')}</div>
      <p><strong>${plural(d.repeated, 'repeated row')}</strong> in ${plural(d.groups, 'group')} · ${plural(d.extra, 'extra copy')}</p>
      ${examples ? `<div class="issues-list">${examples}</div>` : ''}
      <p class="muted">Rows match on every field. Each group counts one original, then the extra copies.${examples && d.groups > 8 ? ' Showing the 8 largest groups.' : ''}</p>
    </section>
    <section class="panel issues outliers">
      <div class="panel-head"><h2>${icon('outlier')}Outlier detection</h2>${link(p.outliers, 'data-any-outlier', 'View affected rows')}</div>
      <p><strong>${plural(p.outliers, 'unusual value')}</strong> across ${plural(p.affected, 'row')}</p>
      ${numbers.length ? `<div class="scroll"><table aria-label="Outlier detection"><thead><tr><th>Column</th><th class="num">Lower fence</th>
        <th class="num">Median</th><th class="num">Upper fence</th><th class="num">Outliers</th><th class="num">Of present</th></tr></thead>
        <tbody>${numbers.map((c) => `<tr><th scope="row"><button class="field" data-field="${c.index}">${esc(c.name)}</button></th>
          <td class="num">${fmt(c.stats?.lower)}</td><td class="num">${fmt(c.stats?.median)}</td><td class="num">${fmt(c.stats?.upper)}</td>
          <td class="num">${link(c.outliers, `data-outliers="${c.index}" aria-label="View outliers in ${esc(c.name)}"`, count(c.outliers)) || count(c.outliers)}</td>
          <td class="num">${esc(pct(c.outliers, c.valid))}</td></tr>`).join('')}</tbody></table></div>
        <p class="muted">Values below Q1 − 1.5 × IQR or above Q3 + 1.5 × IQR are flagged. IQR is the distance from the 25th to the 75th percentile. Fences recalculate with the selection.</p>`
        : '<p class="muted">Outlier detection needs a numeric column.</p>'}
    </section>
  </div>`;
}

function previewView(p, sort) {
  const heading = (name, i) => {
    const sorted = i === sort.column;
    const direction = sort.descending ? 'descending' : 'ascending';
    return `<th scope="col"${sorted ? ` aria-sort="${direction}"` : ''}><button data-sort="${i}" aria-label="Sort by ${esc(name)}">
      <span>${esc(name)}</span>${icon(sorted ? sort.descending ? 'desc' : 'asc' : 'sort')}</button></th>`;
  };
  return `<section class="panel preview">
    <div class="panel-head"><h2>Data preview</h2><span class="muted">Select a cell to filter by its value</span></div>
    <div class="scroll"><table aria-label="Data preview"><thead><tr>${heading('Row', -1)}${p.columns.map((c) => heading(c.name, c.index)).join('')}</tr></thead>
      <tbody></tbody></table></div>
    <div class="pager">
      <span>${count(sort.offset + 1)}–${count(Math.min(p.count, sort.offset + sort.limit))} of ${plural(p.count, 'row')}</span>
      <label>Rows per page <select class="limit">${[10, 25, 50, 100].map((n) => `<option ${sort.limit === n ? 'selected' : ''}>${n}</option>`).join('')}</select></label>
      <button data-page="-1" aria-label="Previous rows" ${sort.offset ? '' : 'disabled'}>${icon('prev')}</button>
      <button data-page="1" aria-label="Next rows" ${sort.offset + sort.limit < p.count ? '' : 'disabled'}>${icon('next')}</button>
    </div>
  </section>`;
}

function previewRows(p, rows) {
  return rows.map((record, i) => `<tr><th scope="row">${count(record.row)}${record.duplicate ? `<span title="Duplicate group" aria-label="Duplicate group" role="img">${icon('duplicate')}</span>` : ''}</th>
    ${record.values.map((v, j) => {
      const outlier = record.outliers.includes(j);
      const label = v == null ? 'Missing' : String(v);
      const tip = outlier ? 'Outlier · ' + label : label;
      return `<td class="${isNumber(p.columns[j]) ? 'num' : ''}"><button data-cell="${i},${j}" data-tip="${esc(tip)}"
        class="${v == null ? 'null' : outlier ? 'unusual' : ''}">${esc(label)}</button></td>`;
    }).join('')}</tr>`).join('');
}

// Pairwise relationships -----------------------------------------------------
function bestPair(p) {
  let best;
  for (const pair of p.pairs) {
    if (pair.r == null || pair.n < 3) continue;
    if (!best || Math.abs(pair.r) > Math.abs(best.r)) best = pair;
  }
  return best;
}

const pairKey = (x, y) => `${Math.min(x, y)},${Math.max(x, y)}`;
const matrixSize = 16;
const coefficient = (r) => r == null ? '—' : r.toFixed(2).replace('-0.00', '0.00');

function matrixView(p, x, y, offset) {
  const numericFields = p.columns.filter(isNumber);
  if (numericFields.length < 2) return '';
  const pairs = new Map(p.pairs.map((pair) => [pairKey(pair.x, pair.y), pair]));
  const cell = (a, b) => {
    const key = pairKey(a.index, b.index);
    const diagonal = a === b;
    const { r, n } = diagonal ? { r: a.distinct > 1 ? 1 : null, n: a.valid } : pairs.get(key);
    const active = a.index === x && b.index === y;
    const strength = Math.round(100 * Math.abs(r));
    const color = r == null ? 'var(--soft)' : `color-mix(in srgb, ${r < 0 ? '#b54225' : '#00695d'} ${strength}%, #f7f9fa)`;
    // The two ramps reach 4.5:1 contrast with white at different strengths.
    const ink = r == null ? 'var(--sub)' : strength >= (r < 0 ? 88 : 82) ? 'white' : 'black';
    const label = `${a.name} and ${b.name}, ${r == null ? 'undefined' : 'r = ' + coefficient(r)}, ${plural(n, 'complete pair')}`;
    return `<td><button style="background:${color};color:${ink}" aria-label="${esc(label)}" data-tip="${esc(label)}"
      ${diagonal ? `data-field="${a.index}"` : `data-pair="${a.index},${b.index}" aria-pressed="${active}"`}>${coefficient(r)}</button></td>`;
  };
  // Page each dimension on very wide tables to keep the number of controls
  // bounded. Every numeric pair remains addressable.
  const size = matrixSize;
  const block = (axis) => numericFields.slice(offset[axis], offset[axis] + size);
  const pages = (axis, label) => `<label>${label} <select data-block="${axis}">${numericFields.map((_, i) => i % size ? ''
    : `<option value="${i}" ${offset[axis] === i ? 'selected' : ''}>${i + 1}–${Math.min(i + size, numericFields.length)}</option>`).join('')}</select></label>`;
  return `<section class="panel matrix">
    <div class="panel-head"><h2>Correlation matrix</h2><span class="muted">Pearson r</span></div>
    <p class="method">Select a cell to compare the two columns.</p>
    ${numericFields.length > size ? `<div class="blocks">${pages('x', 'Rows')}${pages('y', 'Columns')}</div>` : ''}
    <div class="scroll"><table aria-label="Correlation matrix">
      <thead><tr><th></th>${block('y').map((c, j) => `<th scope="col" aria-label="${esc(c.name)}" data-tip="${esc(c.name)}">${offset.y + j + 1}</th>`).join('')}</tr></thead>
      <tbody>${block('x').map((a, i) => `<tr><th scope="row"><button data-field="${a.index}" data-tip="${esc(a.name)}">
        <small>${offset.x + i + 1}</small><span>${esc(a.name)}</span></button></th>${block('y').map((b) => cell(a, b)).join('')}</tr>`).join('')}</tbody>
    </table></div>
    <div class="legend"><span>−1</span><i></i><span>0</span><i></i><span>+1</span></div>
    <p class="method">Only complete pairs count. A dash means fewer than two pairs or no variation in a column.</p>
  </section>`;
}

function pairView(p, x, y, offset, canFilter) {
  const choices = canFilter ? p.columns : p.columns.filter(isNumber);
  if (choices.length < 2) return `<div class="panel empty-state"><h2>No pairs to compare</h2>
    <p>${canFilter ? 'Add another column to the dataset to explore relationships.' : 'Summary reports compare pairs of numeric columns.'}</p></div>`;
  const matrix = matrixView(p, x, y, offset);
  return `<div class="relations ${matrix ? '' : 'single'}">${matrix}
    <section class="panel compare">
      <div class="panel-head"><h2>Pairwise relationship</h2></div>
      <div class="axes">
        <label>X axis<select class="x-axis">${options(choices, x)}</select></label>
        <label>Y axis<select class="y-axis">${options(choices, y)}</select></label>
      </div>
      <div class="pair-chart"></div>
    </section>
  </div>`;
}

export function jointPlot(a, b, pair, compact = false) {
  const { n, points, grid } = pair;
  const position = (v, { min, max }) => {
    if (max === min) return 50;
    const d = Number.isFinite(max - min) ? 1 : 2;
    return (v / d - min / d) / (max / d - min / d) * 100;
  };
  const tick = (c, v) => esc(valueLabel(c, v));
  const caption = `${a.name} and ${b.name}, ${plural(n, 'complete pair')}`;
  let marks = '';
  if (points) {
    const radius = compact ? 2 : n > 300 ? 3 : 4.5;
    const every = compact ? Math.ceil(points.length / 400) : 1;
    for (let i = 0; i < points.length; i += every) {
      const [x, y, row] = points[i];
      const tip = compact ? '' : `data-tip="Row ${count(row)} · ${tick(a, x)}, ${tick(b, y)}"`;
      marks += `<circle cx="${position(x, a.stats)}%" cy="${100 - position(y, b.stats)}%" r="${radius}" ${tip}/>`;
    }
  } else if (grid) {
    const max = Math.max(...grid.flat()), step = 100 / grid.length;
    grid.forEach((row, y) => row.forEach((v, x) => {
      if (!v) return;
      marks += `<rect x="${step * x}%" y="${100 - step * (y + 1)}%" width="${step}%" height="${step}%"
        opacity="${.18 + .82 * Math.sqrt(v / max)}" data-tip="${plural(v, 'row')} in this bin"/>`;
    }));
  }
  const ticks = (c) => {
    const { min, max } = c.stats;
    if (min === max) return `<span>${tick(c, min)}</span>`;
    return `<span>${tick(c, min)}</span>${!compact && isNumber(c) ? `<span>${tick(c, min / 2 + max / 2)}</span>` : ''}<span>${tick(c, max)}</span>`;
  };
  return `<div class="scatter ${compact ? 'compact' : ''}">
    <div class="y-ticks">${ticks(b)}</div>
    <div class="plot"><svg class="dots ${points && !compact ? 'brushable' : ''}" role="img" aria-label="${esc(caption)}">${marks}</svg>
      <div class="brush" hidden></div></div>
    <div class="x-ticks">${ticks(a)}</div>
  </div>`;
}

function enableBrush(plot, a, b, apply, hideTip) {
  const svg = plot.querySelector('.brushable'), brush = plot.querySelector('.brush');
  let start;
  function at(e) {
    const rect = svg.getBoundingClientRect();
    const fraction = (n) => Math.max(0, Math.min(1, n));
    return { x: fraction((e.clientX - rect.left) / rect.width), y: fraction((e.clientY - rect.top) / rect.height) };
  }
  svg.onpointerdown = (e) => {
    if (e.button || !e.isPrimary) return;
    start = at(e);
    svg.setPointerCapture(e.pointerId);
  };
  svg.onpointermove = (e) => {
    if (!start) return;
    hideTip();
    const { x, y } = at(e);
    brush.hidden = false;
    Object.assign(brush.style, {
      left: `${100 * Math.min(x, start.x)}%`, top: `${100 * Math.min(y, start.y)}%`,
      width: `${100 * Math.abs(x - start.x)}%`, height: `${100 * Math.abs(y - start.y)}%`,
    });
  };
  const cancel = () => { start = null; brush.hidden = true; };
  svg.onpointercancel = cancel;
  svg.onlostpointercapture = cancel;
  svg.onpointerup = (e) => {
    if (!start) return;
    const end = at(e), from = start;
    cancel();
    if (Math.abs(end.x - from.x) < .01 || Math.abs(end.y - from.y) < .01) return;
    const rule = (c, l, r) => {
      const { min, max } = c.stats;
      const val = (v) => v === 1 ? max : Number.isFinite(max - min) ? min + v * (max - min) : (1 - v) * min + v * max;
      return { column: c.index, op: 'range', lo: val(Math.min(l, r)), hi: val(Math.max(l, r)) };
    };
    apply(rule(a, from.x, end.x), rule(b, 1 - from.y, 1 - end.y));
  };
}

function pairChart(p, a, b, pair) {
  if (!pair?.n) return '<p class="empty-state">No complete pairs in this selection.</p>';
  const { n, r, points, grid } = pair;
  if (pair.kind === 'groups') {
    const measure = p.columns[pair.measure];
    const means = pair.groups.map((g) => g.mean);
    const min = Math.min(...means, 0), max = Math.max(...means, 0);
    const position = (v) => 100 * fraction(v - min, max - min);
    return `<p class="method">Mean ${esc(measure.name)} by ${esc(p.columns[pair.category].name)} · ${plural(n, 'complete pair')}. Up to 12 most frequent groups.</p>
      <div class="group-means">${pair.groups.map((g, i) => `<button class="rank category" data-group="${i}" aria-label="${esc(g.value)}, ${plural(g.count, 'row')}">
        <span title="${esc(g.value)}">${esc(g.value)} <small>(${count(g.count)})</small></span><span class="rail"><i style="margin-left:${position(Math.min(g.mean, 0))}%;width:${Math.abs(position(g.mean) - position(0))}%"></i></span>
        <b>${esc(valueLabel(measure, g.mean))}</b></button>`).join('')}</div>`;
  }
  if (pair.kind === 'cross') {
    const max = Math.max(1, ...pair.counts.flat());
    return `<p class="method">Joint counts · ${plural(n, 'complete pair')}. Up to 10 most frequent values per column. Select a count to filter both columns.</p>
      <div class="scroll"><table class="cross" aria-label="Joint counts">
        <thead><tr><th></th>${pair.xs.map((v) => `<th scope="col" title="${esc(v)}">${esc(v)}</th>`).join('')}</tr></thead>
        <tbody>${pair.ys.map((v, j) => `<tr><th scope="row" title="${esc(v)}">${esc(v)}</th>${pair.counts[j].map((m, i) =>
          `<td><button data-cross="${i},${j}" style="background:color-mix(in srgb, var(--teal) ${40 * m / max}%, var(--surface))"
          aria-label="${esc(pair.xs[i])} and ${esc(v)}, ${plural(m, 'row')}" ${m ? '' : 'disabled'}>${count(m)}</button></td>`).join('')}</tr>`).join('')}</tbody>
      </table></div>`;
  }
  const description = points ? (points.length < n ? `${count(points.length)} evenly sampled points. ` : '') + 'Drag a rectangle to filter both axes.'
    : grid ? 'Shading shows joint counts in a 12 × 12 grid.' : 'This summary contains the coefficient and complete-pair count for this pair.';
  return `<div class="pair-caption"><span>${plural(n, 'complete pair')}</span>
      ${isNumber(a) && isNumber(b) ? `<b>Pearson r = ${coefficient(r)}</b>` : ''}</div>
    ${points || grid ? jointPlot(a, b, pair) : ''}
    <p class="method">${description}</p>`;
}

function tooltips(root) {
  const tip = root.querySelector('.tooltip');
  function show(e) {
    const el = e.target.closest('[data-tip]');
    if (!el) return;
    if (tip.textContent !== el.dataset.tip) tip.textContent = el.dataset.tip;
    tip.hidden = false;
    const rect = e.clientX == null && el.getBoundingClientRect();
    const x = e.clientX ?? rect.left + rect.width / 2, y = e.clientY ?? rect.top;
    tip.style.left = `${Math.min(innerWidth - tip.offsetWidth - 8, Math.max(8, x - tip.offsetWidth / 2))}px`;
    const top = y < tip.offsetHeight + 22 ? y + 18 : y - tip.offsetHeight - 12;
    tip.style.top = `${Math.max(4, Math.min(top, innerHeight - tip.offsetHeight - 4))}px`;
  }
  const hide = () => { tip.hidden = true; };
  for (const event of ['pointerover', 'pointermove', 'focusin']) root.addEventListener(event, show);
  for (const event of ['pointerout', 'focusout', 'click', 'keydown']) root.addEventListener(event, hide);
  return hide;
}

export function mountReport(root, { name, profile, mode = 'local', run, onBusy = () => {} }) {
  const canFilter = mode !== 'summary';
  const tabs = { overview: 'Overview', columns: 'Columns', relationships: 'Relationships', quality: 'Data quality' };
  const short = { relationships: 'Relations', quality: 'Quality', preview: 'Preview' };
  if (canFilter) tabs.preview = 'Data preview';
  let p = profile, tab = 'overview', selected = 0, filters = [], search = '', revision = 0;
  const sort = { column: -1, descending: false, limit: 25, offset: 0 };
  const initial = bestPair(p) || p.pairs[0];
  let x = initial?.x ?? 0, y = initial?.y ?? 1;
  const offset = { x: 0, y: 0 };
  function followPair() {
    const numbers = p.columns.filter(isNumber);
    for (const [axis, index] of Object.entries({ x, y })) {
      const i = numbers.findIndex((c) => c.index === index);
      if (i >= 0) offset[axis] = i - i % matrixSize;
    }
  }
  followPair();
  let visibleRows, debounce, plotted;
  const el = (selector) => root.querySelector(selector);
  root.className = 'report';
  root.innerHTML = `<div class="headline">
    <div class="file-name"><h1>${esc(name)}</h1><span class="filetype">${mode === 'local' ? esc(name.split('.').at(-1).toUpperCase()) : canFilter ? 'Rows included' : 'Summary only'}</span></div>
    <span class="selection" role="status"></span>
    ${canFilter ? `<button class="filter">${icon('filter')}Add filter</button>` : ''}
  </div>
  <nav aria-label="Report sections">${Object.entries(tabs).map(([key, label]) =>
    `<button data-tab="${key}" aria-label="${label}">${icon(key)}${responsiveLabel(label, short[key])}</button>`).join('')}</nav>
  <div class="filterbar" hidden></div>
  <div class="searchbar" hidden><label>${icon('search')}<input type="search" placeholder="Search all rows…" aria-label="Search rows" autocomplete="off"></label>
    <span class="muted">Search applies to every view</span></div>
  <div class="problem" role="alert"></div>
  <div class="content"></div>
  <div class="tooltip" role="tooltip" hidden></div>`;
  const content = el('.content'), hideTip = tooltips(root);
  const scrollContainer = mode === 'local' ? root.parentElement : document.scrollingElement;
  root.addEventListener('scroll', hideTip, true);
  if (mode === 'local') scrollContainer.onscroll = hideTip;
  else document.addEventListener('scroll', hideTip);

  async function drawPlot(target, i, j, compact = false) {
    if (!target) return;
    const a = p.columns[i], b = p.columns[j];
    try {
      let pair;
      if (canFilter) pair = await run('pair', { x: i, y: j });
      else {
        pair = p.pairs.find((v) => v.x === Math.min(i, j) && v.y === Math.max(i, j));
        if (i > j && pair?.grid) pair = { ...pair, grid: pair.grid[0].map((_, k) => pair.grid.map((row) => row[k])) };
      }
      if (!target.isConnected) return;
      if (compact) {
        if (!pair?.points && !pair?.grid) return;
        target.innerHTML = `<button class="feature panel" data-pair="${i},${j}">
          <span><b>${esc(a.name)} × ${esc(b.name)}</b>${icon('arrow')}</span>
          ${jointPlot(a, b, pair, true)}
          <span><small>${plural(pair.n, 'complete pair')}</small><b>r = ${coefficient(pair.r)}</b></span></button>`;
        return;
      }
      plotted = pair;
      target.innerHTML = pairChart(p, a, b, pair);
      if (pair?.points && pair.n) enableBrush(target, a, b, apply, hideTip);
    } catch (e) { if (target.isConnected) el('.problem').textContent = e.message; }
  }

  async function drawPreview() {
    const scroll = el('.preview .scroll');
    const left = scroll?.scrollLeft || 0;
    content.innerHTML = previewView(p, sort);
    const body = el('.preview tbody');
    try {
      const rows = await run('preview', sort);
      if (!body.isConnected) return;
      visibleRows = rows;
      body.innerHTML = previewRows(p, rows);
      el('.preview .scroll').scrollLeft = left;
    } catch (e) { if (body.isConnected) el('.problem').textContent = e.message; }
  }

  function render() {
    hideTip();
    const c = p.columns[selected];
    for (const button of root.querySelectorAll('nav button')) {
      if (button.dataset.tab === tab) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    el('.selection').textContent = filters.length || search ? `${count(p.count)} of ${plural(p.total, 'row')}` : plural(p.count, 'row');
    const bar = el('.filterbar');
    bar.hidden = !filters.length && !search;
    el('.searchbar').hidden = tab !== 'preview';
    el('.searchbar input').value = search;
    bar.innerHTML = filters.map((f, i) => {
      const label = esc(filterLabel(p.columns, f));
      return `<button class="chip" data-remove="${i}" aria-label="Remove ${label}"><span title="${label}">${label}</span>${icon('close')}</button>`;
    }).join('') + (search ? `<button class="chip" data-clear-search><span>Search “${esc(search)}”</span>${icon('close')}</button>` : '')
      + `<button class="link" data-reset>${icon('reset')}Reset filters</button>`;
    if (!p.count) {
      content.innerHTML = `<div class="panel empty-state"><h2>No matching rows</h2><p>Remove a filter or try another search.</p><button data-reset>Show all rows</button></div>`;
    } else if (tab === 'overview') {
      content.innerHTML = metrics(p, canFilter) + `<div class="overview">${schema(p)}<div class="findings"><div class="highlight"></div>${observations(p)}</div></div>`;
      const best = bestPair(p);
      if (best) drawPlot(el('.highlight'), best.x, best.y, true);
    } else if (tab === 'columns') {
      content.innerHTML = columnView(p, c, canFilter);
      if (canFilter && c.bins) enableBinDrag(el('.bars'), c, apply);
      const list = el('.picker-list'), current = el('.picker-list [aria-pressed="true"]');
      list.scrollTop = current.offsetTop - list.offsetTop - list.clientHeight / 2 + current.offsetHeight / 2;
      const finder = el('.picker .find');
      if (finder) finder.oninput = () => {
        const q = finder.value.trim().toLowerCase();
        let matches = 0;
        for (const button of list.querySelectorAll('button')) {
          button.hidden = !p.columns[button.dataset.field].name.toLowerCase().includes(q);
          if (!button.hidden) matches++;
        }
        list.querySelector('p').hidden = !!matches;
        list.scrollTop = 0;
      };
    } else if (tab === 'relationships') {
      content.innerHTML = pairView(p, x, y, offset, canFilter);
      const active = el('.matrix [aria-pressed="true"]');
      if (active) {
        const scroller = el('.matrix .scroll');
        const cell = active.getBoundingClientRect(), box = scroller.getBoundingClientRect();
        const labels = el('.matrix th').offsetWidth;
        scroller.scrollLeft = cell.left - box.left - (box.width + labels - cell.width) / 2;
        scroller.scrollTop = cell.top - box.top - (box.height - cell.height) / 2;
      }
      drawPlot(el('.pair-chart'), x, y);
    } else if (tab === 'preview') drawPreview();
    else if (tab === 'quality') content.innerHTML = qualityView(p, canFilter);
  }

  async function refresh() {
    clearTimeout(debounce);
    sort.offset = 0;
    const version = ++revision;
    el('.problem').textContent = '';
    content.setAttribute('aria-busy', 'true');
    onBusy(true);
    let ready = 0;
    try {
      const next = await run('select', { filters, search });
      if (version !== revision || !root.isConnected) return;
      p = next;
      render();
      ready = p.count;
    } catch (e) {
      if (version === revision) el('.problem').textContent = e.message;
    } finally {
      if (version === revision) {
        content.removeAttribute('aria-busy');
        // A failed selection must never publish stale or partially updated data.
        onBusy(false, ready);
      }
    }
  }

  function navigate(to) {
    if (!Object.hasOwn(tabs, to)) return;
    tab = to;
    render();
    scrollContainer.scrollTop = 0;
    el('nav [aria-current]').scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  function apply(...rules) {
    filters.push(...rules);
    refresh();
  }

  el('.searchbar input').oninput = (e) => {
    search = e.target.value;
    clearTimeout(debounce);
    revision++;
    onBusy(true);
    debounce = setTimeout(refresh, 125);
  };
  root.addEventListener('change', (e) => {
    if (e.target.matches('.picker-select')) {
      selected = Number(e.target.value);
      navigate('columns');
      el('.picker-select').focus({ preventScroll: true });
    } else if (e.target.matches('.limit')) {
      sort.limit = Number(e.target.value);
      sort.offset = 0;
      drawPreview();
    } else if (e.target.matches('.x-axis, .y-axis')) {
      const value = Number(e.target.value);
      const isX = e.target.matches('.x-axis');
      if (isX ? value === y : value === x) [x, y] = [y, x];
      else if (isX) x = value;
      else y = value;
      followPair();
      render();
      el(isX ? '.x-axis' : '.y-axis').focus({ preventScroll: true });
    } else if (e.target.dataset.block) {
      offset[e.target.dataset.block] = Number(e.target.value);
      render();
      el(`[data-block="${e.target.dataset.block}"]`).focus({ preventScroll: true });
    }
  });

  root.addEventListener('click', (e) => {
    const button = e.target.closest('button, tr[data-field]');
    if (!button) return;
    const d = button.dataset, c = p.columns[selected];
    if (d.tab) return navigate(d.tab);
    if (d.pair) {
      [x, y] = d.pair.split(',').map(Number);
      followPair();
      navigate('relationships');
      el('.matrix [aria-pressed="true"], .x-axis')?.focus({ preventScroll: true });
      return;
    }
    if (d.field != null) {
      selected = Number(d.field);
      navigate('columns');
      const picker = el('.picker-select');
      (picker.offsetWidth ? picker : el('.picker-list [aria-pressed="true"]')).focus({ preventScroll: true });
      return;
    }
    if (!canFilter) return;
    if (d.group != null) return apply({ op: 'equals', column: plotted.category, value: plotted.groups[d.group].value });
    if (d.cross) {
      const [i, j] = d.cross.split(',').map(Number);
      return apply({ op: 'equals', column: x, value: plotted.xs[i] }, { op: 'equals', column: y, value: plotted.ys[j] });
    }
    // Freeze the current fences before filtering. The new profile will have
    // its own quartiles, but the chip must keep pointing to the original set.
    const outlierRule = (c) => ({ op: 'outside', column: c.index, lower: c.stats.lower, upper: c.stats.upper });
    let inspect;
    if ('dupes' in d) inspect = { op: 'duplicate', group: Number(d.dupes) || null };
    if ('incomplete' in d) inspect = { op: 'incomplete' };
    if ('missing' in d) inspect = { op: 'missing', column: Number(d.missing) };
    if ('outliers' in d) inspect = outlierRule(p.columns[d.outliers]);
    if ('anyOutlier' in d) inspect = { op: 'any', rules: p.columns.filter((c) => c.outliers).map(outlierRule) };
    if (inspect) {
      tab = 'preview';
      scrollContainer.scrollTop = 0;
      return apply(inspect);
    }
    if (button.matches('.filter, .filter-column')) return showFilter(root, p.columns, selected, apply);
    if (d.sort != null) {
      sort.descending = sort.column === Number(d.sort) && !sort.descending;
      sort.column = Number(d.sort);
      sort.offset = 0;
      drawPreview();
      el(`[data-sort="${sort.column}"]`).focus({ preventScroll: true });
      return;
    }
    if (d.page != null) {
      sort.offset += Number(d.page) * sort.limit;
      return drawPreview();
    }
    if (d.cell != null) {
      const [i, column] = d.cell.split(',').map(Number);
      const value = visibleRows[i].values[column];
      return apply(value == null ? { op: 'missing', column } : { op: 'cell', column, value });
    }
    if (d.bin != null) apply(binRule(c, d.bin));
    else if (d.value != null) apply({ op: 'equals', column: selected, value: c.top[d.value].value });
    else if (d.remove != null) { filters.splice(Number(d.remove), 1); refresh(); }
    else if ('clearSearch' in d) { search = ''; refresh(); }
    else if ('reset' in d) { filters = []; search = ''; refresh(); }
  });

  render();
  // Export only facts available in the summary. Never pass a source row,
  // category label, search term or filter rule to the evidence generator.
  return function selectedFinding() {
    const column = p.columns[selected];
    if (tab === 'columns') {
      return { measure: 'missing', columns: [column.name], n: p.count, result: column.missing };
    }
    const pair = tab === 'relationships'
      ? p.pairs.find(v => v.x === Math.min(x, y) && v.y === Math.max(x, y))
      : bestPair(p);
    if (tab !== 'quality' && tab !== 'preview' && pair && Number.isFinite(pair.r)) {
      return { measure: 'pearson', columns: [p.columns[pair.x].name, p.columns[pair.y].name].sort(), n: pair.n, result: pair.r };
    }
    return { measure: 'duplicates', columns: [], n: p.count, result: p.duplicates.extra };
  };
}
