// PROTOTYPE · Can a reader trust last week's report until a human reviews the
// next one? This fixture and its calculations live entirely outside HTML Server.
import { readFileSync } from 'node:fs';

export const name = 'experiments/guided-setup.html';
export const spec = {
  purpose: 'Decide whether to expand the three-step setup checklist to 25% of new teams.',
  data_sources: ['activations.json — weekly [assigned, activated within 7 days] by arm', 'support.json — teams contacting support within 7 days, by week and arm'],
  instructions: 'Append the latest complete weekly cohort. Recompute cumulative rates from counts. Expand only with 6,000 teams per arm, at least 3 percentage points of activation lift, and no more than 0.50 points of extra support demand. Call out any breach and preserve the report design.',
  freshness_days: 7,
  validation_criteria: [
    'Match both exports by week.',
    'Reconcile totals and check denominators.',
    'Apply the rollout rule to both metrics.',
  ],
};

const arms = ['control', 'guided'];
const count = (n) => n.toLocaleString('en-US');
const rate = (value, digits = 1) => value.toFixed(digits) + '%';
const signed = (value, digits = 1) => (value >= 0 ? '+' : '') + value.toFixed(digits);
const read = (file) => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));

// Fixed, local inputs. The agent never interprets a server-supplied path or command.
function cohorts() {
  const rows = read('activations.json'), support = read('support.json');
  if (!rows.length || rows.length !== support.length) throw new Error('The exports cover different periods');
  return rows.map((row, i) => {
    const contacts = support.filter((r) => r.week === row.week);
    if (row.week !== i + 1 || contacts.length !== 1) throw new Error('Missing or duplicate week');
    const result = { week: row.week };
    for (const arm of arms) {
      const [total, active] = row[arm], help = contacts[0][arm];
      if (!(total > 0 && [total, active, help].every((n) => Number.isSafeInteger(n) && n >= 0 && n <= total))) {
        throw new Error('Invalid counts for ' + arm + ' in week ' + row.week);
      }
      result[arm] = { total, active, help };
    }
    return result;
  });
}

function metrics(rows) {
  const stats = {};
  for (const arm of arms) {
    const sum = (k) => rows.reduce((s, row) => s + row[arm][k], 0);
    const total = sum('total'), active = sum('active'), help = sum('help');
    stats[arm] = { total, active, help, activation: 100 * active / total, support: 100 * help / total };
  }
  const { control: a, guided: b } = stats;
  const lift = b.activation - a.activation, extra = b.support - a.support;
  const decision = extra > 0.5 ? 'Hold rollout' : Math.min(a.total, b.total) < 6000 ? 'Keep collecting' : lift >= 3 ? 'Expand to 25%' : 'Hold rollout';
  return { a, b, lift, extra, decision };
}

export function update(previous, weeks) {
  const rows = cohorts().slice(0, weeks);
  const { a, b, lift, extra, decision } = metrics(rows);
  const n = rows.length;
  const before = previous?.match(/<!-- report:week=(\d+) -->/);
  if (previous && (!before || Number(before[1]) + 1 !== n || !previous.includes('<!-- end report -->'))) {
    throw new Error('Expected one new cohort on the previous report. Check for edits before proceeding.');
  }
  const summary = `Week ${n} · Activation ${signed(lift)} pp, support ${signed(extra, 2)} pp. ${decision}.`;
  const checks = [
    `${n} consecutive weeks in both exports. Each arm has exactly one row per week.`,
    `${count(a.total + b.total)} teams. ${count(a.active)} of ${count(a.total)} activated in control and ${count(b.active)} of ${count(b.total)} in guided. All counts are in range.`,
    `Activation ${signed(lift)} pp (target +3.0 or more). Support ${signed(extra, 2)} pp (limit +0.50). ${decision}.`,
  ].map((evidence) => ({ passed: true, evidence }));
  const content = report(rows);
  const source = previous
    ? previous.replace(/<!-- report:week=\d+ -->[\s\S]*?<!-- end report -->/, () => content)
    : template.replace('<!-- content -->', content);
  return { source, summary, checks };
}

function chart(rows) {
  const x = (i) => 42 + i * 89;
  const y = (value) => 190 - (value - 40) * 15;
  const series = (arm) => {
    const points = rows.map((row, i) => [x(i), y(100 * row[arm].active / row[arm].total).toFixed(1)]);
    return `<g class="${arm}"><polyline points="${points.join(' ')}" fill="none" stroke="currentColor" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/>
      ${points.map(([cx, cy]) => `<circle cx="${cx}" cy="${cy}" r="4.8" fill="currentColor" stroke="white" stroke-width="2"/>`).join('')}</g>`;
  };
  return `<svg viewBox="0 0 536 228" role="img" aria-label="Weekly activation rates by arm. Exact numbers in the table below.">
    ${[40, 45, 50].map((tick) => `<path d="M42 ${y(tick)} H510" stroke="#dbe3df" stroke-dasharray="4 3"/><text x="0" y="${y(tick) + 4}">${tick}%</text>`).join(' ')}
    <rect x="${x(rows.length - 1) - 23}" y="16" width="46" height="181" rx="6" fill="#eef4ef"/>
    ${series('control')}${series('guided')}
    ${rows.map((r, i) => `<text text-anchor="middle" x="${x(i)}" y="219">W${r.week}</text>`).join(' ')}
  </svg>`;
}

function report(rows) {
  const { a, b, lift, extra, decision } = metrics(rows);
  const times = rows.length;
  const breach = extra > 0.5, last = rows.at(-1).guided;
  const reason = breach
    ? `${count(last.help)} guided teams contacted support in week ${times} (${rate(100 * last.help / last.total)}). Investigate their tickets before expanding access.`
    : decision === 'Keep collecting' ? `Support remains within the limit. We need ${count(6000 - Math.min(a.total, b.total))} more teams per arm to decide.` : 'Review the rollout criteria with the product team.';
  const kpi = (title, value, caption, alert = false) =>
    `<div><dt>${title}</dt><dd${alert ? ' class="alert"' : ''}>${value}</dd><dd>${caption}</dd></div>`;
  return `<!-- report:week=${times} -->
<header>
  <div class="issue"><span>EXP 014 &nbsp; / &nbsp; Onboarding</span> <span>Week ${times} &nbsp; · &nbsp; Sample data</span></div>
  <h1>Guided setup</h1>
  <p>Does a shorter checklist help more teams activate in their first seven days?</p>
</header>
<dl class="metrics">
  ${kpi('Teams enrolled', count(a.total + b.total), count(a.total) + ' control · ' + count(b.total) + ' guided')}
  ${kpi('Activation lift', signed(lift) + ' <small>pp</small>', rate(a.activation) + ' → ' + rate(b.activation))}
  ${kpi('Support increase', signed(extra, 2) + ' <small>pp</small>', rate(a.support, 2) + ' → ' + rate(b.support, 2), breach)}
</dl>
<section class="analysis">
  <div>
    <h2>Weekly activation</h2>
    <div class="key"><span class="guided">Guided · 3 steps</span> <span class="control">Control · 6 steps</span></div>
    ${chart(rows)}
  </div>
  <aside class="${breach ? 'breach' : ''}">
    <div class="eyebrow">Rollout decision</div>
    <h2>${decision}</h2>
    <p>${reason}</p>
    <ul>
      <li>${Math.min(a.total, b.total) >= 6000 ? '✓' : '…'} 6,000 teams per arm</li>
      <li>${lift >= 3 ? '✓' : '…'} Activation lift ≥ 3.0 pp</li>
      <li${breach ? ' class="alert"' : ''}>${breach ? '✕' : '✓'} Support increase ≤ 0.50 pp</li>
    </ul>
  </aside>
</section>
<section class="cohorts">
  <h2>Cohort breakdown</h2>
  <p>Activated teams / assigned teams, with the share who contacted support.</p>
  <div class="scroll"><table><thead>
    <tr><th>Week</th><th>Control</th><th>Guided</th><th>Lift</th><th>Support · A / B</th></tr></thead><tbody>
    ${rows.map((row) => {
      const { a, b, lift } = metrics([row]);
      return `<tr><th>${row.week}</th><td>${a.active} / ${a.total}</td><td>${b.active} / ${b.total}</td><td>${signed(lift)} pp</td><td>${rate(a.support)} / ${rate(b.support)}</td></tr>`;
    }).join('\n    ')}
  </tbody></table></div>
  <p class="foot">A = control. B = guided. Differences are in percentage points (pp). The rollout rule uses cumulative rates, weighted by team count. These are fictional cohorts.</p>
</section>
<!-- end report -->`;
}

const template = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="description" content="Weekly results for the guided setup onboarding experiment.">
<meta name="category" content="experiments">
<meta name="toc" content="off">
<title>Guided setup · Weekly experiment</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#fbfbf8;color:#132f30;font:16px/1.5 system-ui,sans-serif;font-variant-numeric:tabular-nums}
main{max-width:1060px;padding:clamp(26px,5vw,58px) clamp(20px,5vw,58px);margin:auto}
.issue,.eyebrow{font:600 12px/1.4 ui-monospace,monospace;text-transform:uppercase;letter-spacing:.09em}
.issue{display:flex;gap:.5rem;flex-wrap:wrap;justify-content:space-between;color:#33605a}
h1{margin:22px 0 6px;font:normal clamp(44px,6vw,72px)/1.04 Georgia,serif;letter-spacing:-.055em}
h2{margin:0;letter-spacing:-.04em;font:600 21px/1.25 system-ui,sans-serif}
p{margin:6px 0 0;color:#465e5d}
header p{font-size:clamp(16px,2vw,19px)}
.metrics{display:grid;grid-template-columns:repeat(3,1fr);gap:1rem;padding:23px 0;margin:32px 0;border-block:1px solid #cbd6ce}
.metrics div+div{border-left:1px solid #dce3de;padding-left:clamp(12px,3vw,32px)}
dt{font-size:14px;font-weight:600}
dd{margin:0;color:#096154;font-size:clamp(28px,4.1vw,44px);font-weight:550;letter-spacing:-.055em;line-height:1.4}
dd small{font-size:.54em;letter-spacing:-.02em}
dd+dd{font-size:13px;letter-spacing:0;color:#4e6560;font-weight:400}
.analysis{display:grid;grid-template-columns:1.8fr 1fr;gap:clamp(20px,4vw,44px);align-items:start}
.key{display:flex;gap:16px;flex-wrap:wrap;margin-top:10px;font-size:13px;font-weight:550}
.key span::before{content:"";display:inline-block;width:10px;height:10px;background:currentColor;border-radius:100%;margin-right:6px}
svg{width:100%;height:auto;margin-top:10px}
svg text{fill:#526460;font:13px system-ui,sans-serif}
.guided{color:#007360}.control{color:#536976}
aside{background:#e5efe8;border-radius:6px;padding:22px 24px;color:#115746}
aside.breach{background:#faeadf;color:#913814}
aside h2{margin-top:10px;color:#172e2e;font:normal clamp(26px,3vw,34px)/1.12 Georgia,serif;letter-spacing:-.045em}
aside p,li{color:#314744;font-size:14px}
ul{padding:12px 0 0;margin:14px 0 0;border-top:1px solid #23372529;list-style:none}
li{margin-top:3px}
.alert{color:#a03913;font-weight:650}
.cohorts{margin-top:32px;padding-top:25px;border-top:1px solid #cbd6ce}
.cohorts p{font-size:14px}.scroll{overflow:auto}
table{border-collapse:collapse;width:100%;margin-top:12px;font-size:14px}
td,th{white-space:nowrap;text-align:right;padding:10px 6px;border-bottom:1px solid #dce3de}
th:first-child{text-align:left}tbody tr:last-child{background:#ecf2ee}
.foot{padding-top:12px}
@media(max-width:720px){
  .analysis{grid-template-columns:1fr}aside{grid-row:1}
  .metrics{margin:22px 0;grid-template-columns:1fr 1fr;gap:12px}
  .metrics div:first-child{grid-column:1/-1}.metrics div+div{border:0;padding:0}
  dt{font-size:13px}.issue,.eyebrow{font-size:11px}
}
</style></head>
<body><main>
<!-- content -->
</main></body></html>`;
