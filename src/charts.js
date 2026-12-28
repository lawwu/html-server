// Small server-rendered charts for /stats: plain SVG and HTML, no libraries.
// Marks follow one spec: series colours from the validated reference palette, in fixed
// order (--series-1…4, public/stats.css), thin bars with 4px rounded data ends anchored
// to the baseline, a 2px surface gap between bars and between stacked segments,
// recessive gridlines, text in text colours (never a series colour). Every mark carries
// a data-tip for the hover tooltip (public/stats.js), every chart has a table view, and
// charts with more than one series have a legend.
import { escapeHtml as esc } from './text.js';

const fmt = (n) => n.toLocaleString('en-US');

/** "Nice" round gridline values covering 0..max, about `count` of them. */
function ticks(max, count = 3) {
  if (max <= 0) return [0, 1];
  const raw = max / count, pow = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * pow).find((s) => s >= raw);
  const out = [];
  for (let v = 0; v <= max + step * 0.001; v += step) out.push(v);
  if (out.at(-1) < max) out.push(out.at(-1) + step);
  return out;
}

/** A bar whose top corners are rounded (radius r) and whose base sits flat on the baseline. */
function barPath(x, y, w, h, r) {
  if (h <= 0) return '';
  r = Math.min(r, w / 2, h);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

/** A table view of a series, collapsed under the chart. */
function tableView(caption, cols, rows, values = (r) => [r.value]) {
  const row = (r) => `<tr><td${r.date ? ` data-sort="${esc(r.date)}"` : ''}>${esc(r.label)}</td>`
    + values(r).map((n) => `<td class="num">${typeof n === 'number' ? fmt(n) : esc(n)}</td>`).join('') + '</tr>';
  return `<details class="tview"><summary>Show as table</summary><div class="scroll"><table>
<caption>${esc(caption)}</caption><thead><tr>${cols.map((c, i) => `<th${i ? ' class="num"' : ''}>${esc(c)}</th>`).join('')}</tr></thead>
<tbody>${rows.map(row).join('')}</tbody>
</table></div></details>`;
}

/**
 * Columns over time: points = [{ label, value, tip }]. `xLabels` picks which points
 * get an axis label (first, middle and last by default) so they never collide.
 */
export function columnChart(points, { title, unit, height = 180, caption = title, headline = '', width = 640 } = {}) {
  // `width`: the drawing's own width, close to the space it gets, so text keeps its size.
  const W = width, H = height, top = 8, bottom = 24, left = 34, right = 6;
  const max = Math.max(...points.map((p) => p.value), 0);
  const t = ticks(max), yMax = t.at(-1);
  const plotW = W - left - right, plotH = H - top - bottom, slot = plotW / points.length, gap = 2;
  const y = (v) => top + plotH - (v / yMax) * plotH;
  const grid = t.map((v) => `<line class="grid" x1="${left}" x2="${W - right}" y1="${y(v)}" y2="${y(v)}"/>`
    + `<text class="tick" x="${left - 6}" y="${y(v) + 3.5}" text-anchor="end">${fmt(v)}</text>`).join('');
  const marks = points.map((p, i) => {
    const x = left + i * slot + gap / 2, w = Math.max(slot - gap, 1), h = (p.value / yMax) * plotH;
    // The hit target is the whole column slot, taller than the mark itself.
    return `<g class="mark" data-tip="${esc(p.tip ?? `${p.label}: ${fmt(p.value)} ${unit}`)}">`
      + `<rect class="hit" x="${left + i * slot}" y="${top}" width="${slot}" height="${plotH}"/>`
      + `${p.value ? `<path class="bar" d="${barPath(x, y(p.value), w, h, 4)}"/>` : ''}</g>`;
  }).join('');
  const labelAt = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
  const xl = labelAt.map((i) => `<text class="tick" x="${left + i * slot + slot / 2}" y="${H - 6}" text-anchor="middle">${esc(points[i].short ?? points[i].label)}</text>`).join('');
  return `<figure class="chart">${chartHead(title, headline)}
<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(caption)}">${grid}<line class="axis" x1="${left}" x2="${W - right}" y1="${y(0)}" y2="${y(0)}"/>${marks}${xl}</svg>
${tableView(caption, ['Period', unit[0].toUpperCase() + unit.slice(1)], points)}</figure>`;
}

/** A chart's title, with its headline number on the right ("1,204 views"). */
// `control`: HTML for the right of the title in place of a headline (a period picker).
const chartHead = (title, headline, control = '') => `<figcaption><span>${esc(title)}</span>${control || (headline ? `<b>${esc(headline)}</b>` : '')}</figcaption>`;

/** The colour key for charts with more than one series. */
const legend = (series) => `<ul class="legend-row">${series.map((s, i) => `<li><i class="sw s${i + 1}"></i>${esc(s.label)}</li>`).join('')}</ul>`;

/** A retention heatmap is itself a table. Keep the three views together so a
 * change of interval uses the same snapshot and doesn't reload the usage report. */
export function cohortChart(cohorts) {
  const units = { day: 'Daily', week: 'Weekly', month: 'Monthly' };
  // Prefer a readable overview for longer ranges and a daily grid for new deployments.
  const selected = cohorts.month.length >= 4 ? 'month' : cohorts.week.length >= 2 ? 'week'
    : Object.keys(units).find((unit) => cohorts[unit].length) ?? 'day';
  const controls = `<div class="cohort-picker" role="radiogroup" aria-label="Cohort interval">${Object.entries(units).map(([unit, label]) =>
    `<label><input type="radio" class="sr-only" name="cohort" value="${unit}"${unit === selected ? ' checked' : ''}>${label}</label>`).join('')}</div>`;
  const views = Object.entries(units).map(([unit, label]) => `<div data-interval="${unit}"${unit === selected ? '' : ' hidden'}>
${cohortTable(cohorts[unit], unit, label)}</div>`).join('');
  return `<figure id="cohorts" class="chart cohorts">${chartHead('Retention by cohort', '', controls)}${views}</figure>`;
}

function cohortTable(rows, unit, label) {
  if (!rows.length) return `<p class="empty">No ${label.toLowerCase()} cohorts to show. Users appear once their first active ${unit} ends. Try another interval or a longer range.</p>`;
  const name = unit[0].toUpperCase() + unit.slice(1);
  const dates = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: unit === 'month' ? undefined : 'numeric', year: 'numeric' });
  const labels = rows.map((r) => dates.format(new Date(r.start)));
  const periods = rows.map((r, i) => unit === 'week' ? dates.formatRange(new Date(r.start), new Date(r.end)) : labels[i]);
  const percent = new Intl.NumberFormat('en-US', { style: 'percent', maximumFractionDigits: 1 });
  const cell = (count, size, offset, period = '') => {
    if (count == null) return '<td class="pending" aria-label="Period not yet complete"></td>';
    const rate = count / size, value = percent.format(rate);
    const heat = count === 0 ? 0 : Math.ceil(rate * 5);
    const tip = `${name} ${offset} · ${period || 'All eligible cohorts'} · ${fmt(count)} of ${fmt(size)} active (${value})`;
    return `<td class="mark heat-${heat}" tabindex="-1" data-sort="${rate}" data-tip="${esc(tip)}" aria-label="${fmt(count)} of ${fmt(size)} active, ${value}">${value}</td>`;
  };
  // Only cohorts old enough to have completed a column contribute to its total.
  const totals = rows.map(() => ({ users: 0, retained: 0 }));
  const body = [];
  rows.forEach((row, i) => {
    if (!row.users) return;
    const cells = rows.map((_, offset) => {
      const n = row.retained[offset];
      if (n != null) {
        totals[offset].users += row.users;
        totals[offset].retained += n;
      }
      return cell(n, row.users, offset, periods[i + offset]);
    });
    body.push(`<tr><th scope="row" data-sort="${esc(row.start)}">${esc(labels[i])}</th><td>${fmt(row.users)}</td>${cells.join('')}</tr>`);
  });
  if (body.length > 1) {
    const cells = totals.map((t, i) => cell(t.retained, t.users, i));
    body.unshift(`<tr class="combined" data-sort-fixed><th scope="row">All cohorts</th><td>${fmt(totals[0].users)}</td>${cells.join('')}</tr>`);
  }
  const scale = [0, 1, 2, 3, 4, 5].map((i) => `<i class="heat-${i}"></i>`).join('');
  const span = rows.length === 1 ? `Last full ${unit}` : `Last ${rows.length} full ${unit}s`;
  return `<p class="meta">${name} 0 is each user’s first active ${unit}. Read across to see the share who returned each ${unit}.</p>
<div class="cohort-key"><span>${span} · ${esc(dates.formatRange(new Date(rows[0].start), new Date(rows.at(-1).end)))}</span>
<span class="cohort-scale" aria-hidden="true">0%${scale}100%</span></div>
<div class="scroll cohort-scroll"><table aria-label="${label} retention by first activity">
<thead><tr><th scope="col">${unit === 'week' ? 'Week of' : 'First active'}</th><th scope="col">Users</th>${rows.map((_, i) => `<th scope="col">${name} ${i}</th>`).join('')}</tr></thead>
<tbody>${body.join('')}</tbody></table></div>
<p class="meta">${unit === 'week' ? 'Weeks start on Monday. ' : ''}A blank means that ${unit} hasn’t ended.${body.length > 1 ? ' The “All cohorts” row includes only users who reached each column.' : ''}</p>`;
}

/**
 * Stacked columns over time: points = [{ date, label, short, values: { key: n } }], series =
 * [{ key, label }] bottom to top, coloured --series-1… in that fixed order. Each column's
 * tooltip lists every series; the top segment gets the rounded data end.
 */
export function stackedColumnChart(points, series, { title, unit, height = 200, caption = title, headline = '' } = {}) {
  const W = 640, H = height, top = 8, bottom = 24, left = 34, right = 6, gap = 2;
  const total = (p) => series.reduce((n, s) => n + (p.values[s.key] || 0), 0);
  const t = ticks(Math.max(...points.map(total), 0)), yMax = t.at(-1);
  const plotW = W - left - right, plotH = H - top - bottom, slot = plotW / points.length;
  const y = (v) => top + plotH - (v / yMax) * plotH;
  const grid = t.map((v) => `<line class="grid" x1="${left}" x2="${W - right}" y1="${y(v)}" y2="${y(v)}"/>`
    + `<text class="tick" x="${left - 6}" y="${y(v) + 3.5}" text-anchor="end">${fmt(v)}</text>`).join('');
  const marks = points.map((p, i) => {
    const x = left + i * slot + gap / 2, w = Math.max(slot - gap, 1);
    const shown = series.map((s, k) => ({ k, n: p.values[s.key] || 0 })).filter((s) => s.n);
    let base = 0;
    const segs = shown.map((s, j) => {
      const y0 = y(base), y1 = y(base + s.n);
      base += s.n;
      const hgt = y0 - y1 - (j ? gap : 0); // a surface gap under every segment but the first
      if (hgt <= 0) return '';
      return `<path class="seg s${s.k + 1}" d="${barPath(x, y1, w, hgt, j === shown.length - 1 ? 4 : 0)}"/>`;
    }).join('');
    const tip = `${p.short ?? p.label}: ${fmt(total(p))} ${unit}${shown.length ? ` · ${series.filter((s) => p.values[s.key]).map((s) => `${s.label} ${fmt(p.values[s.key])}`).join(', ')}` : ''}`;
    return `<g class="mark" data-tip="${esc(tip)}"><rect class="hit" x="${left + i * slot}" y="${top}" width="${slot}" height="${plotH}"/>${segs}</g>`;
  }).join('');
  const labelAt = [...new Set([0, Math.floor((points.length - 1) / 2), points.length - 1])];
  const xl = labelAt.map((i) => `<text class="tick" x="${left + i * slot + slot / 2}" y="${H - 6}" text-anchor="middle">${esc(points[i].short ?? points[i].label)}</text>`).join('');
  return `<figure class="chart">${chartHead(title, headline)}${legend(series)}
<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(caption)}">${grid}<line class="axis" x1="${left}" x2="${W - right}" y1="${y(0)}" y2="${y(0)}"/>${marks}${xl}</svg>
${tableView(caption, ['Period', ...series.map((s) => s.label), 'Total'], points, (p) => [...series.map((s) => p.values[s.key] || 0), total(p)])}</figure>`;
}

/** A small trend line under a headline number: one series, 2px line over a faint area. */
export function sparkline(values, { label = '' } = {}) {
  if (!values.length) return '';
  const W = 120, H = 32, max = Math.max(...values, 1);
  const pt = (v, i) => [(i / Math.max(values.length - 1, 1)) * W, H - 2 - (v / max) * (H - 4)];
  const line = values.map((v, i) => pt(v, i).map((n) => n.toFixed(1)).join(',')).join(' ');
  return `<svg class="spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${esc(label)}">`
    + `<polygon class="spark-area" points="0,${H} ${line} ${W},${H}"/><polyline class="spark-line" points="${line}"/></svg>`;
}

/** A headline card: the number, its label, an optional note, change and sparkline. */
export function heroTile(value, label, { sub = '', delta = null, vs = 'previous 30 days', spark = '' } = {}) {
  const change = delta == null ? '' : `<span class="delta ${delta > 0 ? 'up' : delta < 0 ? 'down' : 'flat'}">`
    + `${delta > 0 ? '▲' : delta < 0 ? '▼' : '–'} ${Math.abs(delta)}%<span class="vs"> vs ${esc(vs)}</span></span>`;
  return `<div class="hero-tile"><span class="ht-label">${esc(label)}</span><b>${typeof value === 'number' ? fmt(value) : esc(value)}</b>`
    + `${change}${sub ? `<small>${esc(sub)}</small>` : ''}${spark}</div>`;
}

/**
 * Ranked horizontal bars: rows = [{ label, value, href, tip }] (`tip`: the hover text, if not
 * "label: value unit"). Labels and values in text colours. `id` names the figure; `control`, see chartHead.
 */
export function barList(rows, { title, unit, empty = 'Nothing yet.', headline = '', id = '', control = '' } = {}) {
  const figure = `<figure class="chart"${id ? ` id="${esc(id)}"` : ''}>${chartHead(title, headline, control)}`;
  if (!rows.length) return `${figure}<p class="empty">${esc(empty)}</p></figure>`;
  const max = Math.max(...rows.map((r) => r.value));
  const items = rows.map((r) => `<li class="mark" data-tip="${esc(r.tip ?? `${r.label}: ${fmt(r.value)} ${unit}`)}">
  <span class="bl-label">${r.href ? `<a href="${esc(r.href)}">${esc(r.label)}</a>` : esc(r.label)}</span>
  <span class="bl-track"><span class="bl-bar" style="width:${Math.max((r.value / max) * 100, 1.5).toFixed(1)}%"></span></span>
  <span class="bl-value">${fmt(r.value)}</span></li>`).join('');
  return `${figure}<ol class="barlist">${items}</ol>
${tableView(title, ['Name', unit[0].toUpperCase() + unit.slice(1)], rows)}</figure>`;
}
