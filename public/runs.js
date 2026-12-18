// Trusted page controls. A full URL identifies each source, run and comparison.
import { copyText } from './clipboard.js';
import { artifact, auth, formatSize, json, pageAddress, pathOf, readText, when } from './run-api.js';
import { addRun, editSource, removeRun, shareRun } from './run-forms.js';
import { download, outputs, tracePanel } from './run-files.js';
import { skillControls } from './skill-controls.js';

const $ = (id) => document.getElementById(id);
const main = document.querySelector('.run-page'), content = $('run-content'), status = $('run-status');
const maxBytes = Number(main.dataset.maxBytes), params = new URLSearchParams(location.search);
const tab = params.get('tab') || 'runs';
let page, version, path;

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}
const link = (text, href, className) => Object.assign(element('a', text, className), { href });
const action = (label, onclick, className) => Object.assign(element('button', label, className), { type: 'button', onclick });
const address = (v, section = 'runs', extra = {}) => pageAddress(page) + '?' + new URLSearchParams({
  v, ...(section === 'runs' ? {} : { tab: section }), ...extra,
});
const review = (v) => `/review/${pathOf(page.slug)}?v=${v}`;
const versionLabel = n => [`v${n}`, n === page.latest_version && 'Latest', n === page.claude?.promoted_version && 'Promoted',
  n === page.claude?.enabled_version && 'Enabled'].filter(Boolean).join(' · ');

function heading() {
  document.title = `${page.title} · v${version} · HTML Server`;
  $('page-title').textContent = page.title;
  $('page-kind').textContent = page.kind === 'skill' ? 'Skills' : 'Prompts';
  $('page-kind').href = '/?kind=' + page.kind;
  $('page-address').textContent = page.slug;
  $('page-description').textContent = version === page.latest_version ? page.description : '';
  const selected = page.versions.find((v) => v.n === version);
  $('page-byline').textContent = [selected.author, when(selected.created_at), page.visibility === 'private' && 'Private page', page.visibility === 'team' && `Team · ${page.team}`,
    selected.note].filter(Boolean).join(' · ');
  const picker = $('run-version');
  for (const v of page.versions.toReversed()) {
    picker.add(new Option(versionLabel(v.n), v.n, false, version === v.n));
  }
  picker.onchange = () => location.assign(address(picker.value, ['source', 'compare'].includes(tab) ? tab : 'runs'));
  $('run-review').href = review(version);
  for (const a of main.querySelectorAll('[data-tab]')) {
    if (a.dataset.tab === 'source') a.textContent = page.kind === 'skill' ? 'SKILL.md' : 'Prompt';
    if (a.dataset.tab === tab) a.setAttribute('aria-current', 'page');
    a.href = address(version, a.dataset.tab);
  }
  $('add-run').hidden = !page.can_comment && auth.signedIn;
  $('add-run').onclick = () => addRun({ page, version, maxBytes });
  if (page.kind === 'skill' && page.claude) skillControls($('skill-controls'), page, selected, address);
  $('run-page').hidden = false;
}

async function sourceView(compact = false) {
  const url = `${path}/versions/${version}`, source = await readText(url);
  const row = element('div', null, 'run-row'), tools = element('div', null, 'run-actions');
  const copy = action(page.kind === 'skill' ? 'Copy SKILL.md' : 'Copy prompt', async () => {
    const label = copy.textContent;
    copy.disabled = true;
    copy.textContent = await copyText(source) ? 'Copied' : 'Copy failed';
    setTimeout(() => { copy.textContent = label; copy.disabled = false; }, 1500);
  });
  tools.append(copy, download({ name: page.kind === 'skill' ? 'SKILL.md' : page.slug.split('/').at(-1), url }));
  if (page.can_edit) tools.append(action('New version', () => editSource({ kind: page.kind, page, version, source, maxBytes })));
  row.append(element('h2', `Source · v${version}`), tools);
  const pre = element('pre', source, compact ? 'run-source compact' : 'run-source');
  if (compact) pre.tabIndex = 0;
  content.append(row, pre);
}

function historyView() {
  content.append(element('h2', 'Version history'));
  const list = element('ol', null, 'version-list');
  for (const v of page.versions.toReversed()) {
    const item = element('li', null, 'run-row');
    const info = element('div'), links = element('div', null, 'run-actions');
    info.append(link(versionLabel(v.n), address(v.n)),
      element('span', v.note, 'version-note'), element('p', `${v.author} · ${when(v.created_at)} · ${formatSize(v.size)}`, 'run-hint'));
    links.append(link(`${v.run_count} run${v.run_count === 1 ? '' : 's'}`, address(v.n)), link('Source', address(v.n, 'source')));
    if (v.n > 1) links.append(link('Changes', review(v.n) + '&of=source&from=' + (v.n - 1) + '&to=' + v.n));
    item.append(info, links);
    list.append(item);
  }
  content.append(list);
}

function describeRun(run, full = false) {
  const box = element('div', null, 'run-info');
  const heading = element(full ? 'h2' : 'h3');
  const href = address(run[page.kind].version, 'runs', { run: run.id });
  heading.append(full ? run.title : link(run.title, href));
  const row = element('div', null, 'run-row');
  row.append(heading, element('span', run.visibility === 'private' ? 'Private' : 'Shared', 'run-access ' + run.visibility));
  const byline = element('p', [run.author, run.agent, run.model, when(run.created_at)].filter(Boolean).join(' · '), 'run-byline');
  const pins = element('div', null, 'run-pins-list');
  for (const type of ['skill', 'prompt']) {
    const pin = run[type];
    if (!pin) continue;
    const name = type === 'skill' ? 'Skill' : 'Prompt';
    pins.append(link(`${name} · ${pin.slug} v${pin.version}`, pin.url));
  }
  box.append(row, byline, pins);
  if (run.note) box.append(element('p', run.note, 'run-note'));
  if (!full) {
    const links = element('div', null, 'run-actions');
    links.append(link('Open run →', href));
    if (run.trace) links.append(link('View trace', href + '&trace=1'));
    const count = run.outputs.length + Number(!!run.output_page);
    if (count > 1) links.append(element('span', `${count} outputs`, 'run-hint'));
    box.append(links);
  }
  return box;
}

async function detail(id) {
  if (!/^[a-f0-9]{24}$/.test(id)) throw new Error('Invalid run address.');
  const run = await json('/api/runs/' + id);
  if (run[page.kind]?.slug !== page.slug || run[page.kind].version !== version) {
    throw new Error('This run does not belong to this page version.');
  }
  const row = element('div', null, 'run-row'), tools = element('div', null, 'run-actions');
  tools.append(link('Compare with…', address(version, 'compare', { right: run.id })));
  if (run.can_share) tools.append(action('Sharing', () => shareRun(run)));
  if (run.can_delete) tools.append(action('Delete run', () => removeRun(run, address(version))));
  row.append(link(`← Runs for v${version}`, address(version)), tools);
  const article = element('article', null, 'run-detail');
  article.append(describeRun(run, true), outputs(run, true));
  if (run.trace) article.append(tracePanel(run.trace, params.get('trace') === '1'));
  content.append(row, article);
}

async function browse() {
  const offset = Number(params.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid offset.');
  const runs = await json(`${path}/runs?version=${version}&limit=13&offset=${offset}`);
  if (!runs.length && !offset) {
    const empty = element('div', null, 'run-empty');
    const instructions = $('add-run').hidden ? 'Runs shared with you will appear here.'
      : 'Add an output, an agent trace, or both. Runs start private.';
    empty.append(element('h2', `No runs for v${version} yet`),
      element('p', instructions));
    content.append(empty);
    await sourceView(true);
  } else if (!runs.length) {
    content.append(link('Back to all runs', address(version)));
  } else {
    const grid = element('div', null, 'run-grid');
    for (const run of runs.slice(0, 12)) {
      const card = element('article', null, 'run-card');
      card.append(outputs(run), describeRun(run));
      grid.append(card);
    }
    content.append(element('h2', `Runs for v${version}`), grid);
  }
  const pager = element('div', null, 'run-actions');
  if (offset) pager.append(link('← Newer runs', address(version, 'runs', { offset: Math.max(0, offset - 12) })));
  if (runs.length > 12) pager.append(link('Older runs →', address(version, 'runs', { offset: offset + 12 })));
  content.append(pager);
}

async function compare() {
  // Choose the current version on the right. Prefer a different source on the
  // left, and pin both IDs in the URL so a new upload won't move the comparison.
  const rows = await json(`${path}/runs`);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const number = (r) => r[page.kind].version;
  const pinned = async (id) => {
    if (!id) return null;
    if (!/^[a-f0-9]{24}$/.test(id)) throw new Error('Invalid run address.');
    const r = byId.get(id) ?? await json('/api/runs/' + id);
    if (r[page.kind]?.slug !== page.slug) throw new Error('Choose two runs of this page.');
    byId.set(id, r);
    return r;
  };
  // A busy version can fill the entire first page. Use the visible counts to
  // fetch just the missing example, without paging through unrelated runs.
  const versions = page.versions.filter((v) => v.run_count).map((v) => v.n);
  const example = async (n) => {
    if (n == null) return;
    const found = rows.find((r) => number(r) === n);
    if (found || !versions.includes(n)) return found;
    const [run] = await json(`${path}/runs?version=${n}&limit=1`);
    if (run) byId.set(run.id, run);
    return run;
  };
  // The promotion and installation controls must describe the result on
  // the right. Never substitute an unrelated output for an untested draft.
  const skill = page.kind === 'skill';
  const right = await pinned(params.get('right')) ?? await example(version) ?? (skill ? null : rows[0]);
  if (skill && !right) {
    const empty = element('div', null, 'run-empty');
    empty.append(element('h2', `No runs for v${version} yet`), element('p', 'Select a version with runs to compare outputs.'));
    if (rows.length) empty.append(link(`Compare runs for v${number(rows[0])}`, address(number(rows[0]), 'compare')));
    content.append(empty);
    return;
  }
  const current = right && number(right);
  const other = versions.findLast((n) => n < current) ?? versions.find((n) => n > current);
  const left = await pinned(params.get('left')) ?? await example(other) ?? rows.find((r) => r.id !== right?.id);
  if (!left || !right || left.id === right.id) {
    const empty = element('div', null, 'run-empty');
    empty.append(element('h2', 'Choose two different runs'), element('p', 'You can compare runs of the same version or see how changing the source affected the output.'));
    content.append(empty);
    return;
  }
  const url = (l, r) => address(skill ? number(byId.get(r)) : version, 'compare', { left: l, right: r });
  if (skill && current !== version) {
    location.replace(url(left.id, right.id));
    return;
  }
  history.replaceState(null, '', url(left.id, right.id));
  const grid = element('div', null, 'run-compare');
  const controls = [];
  for (const run of [left, right]) {
    const column = element('div'), control = element('select');
    control.setAttribute('aria-label', run === left ? 'Left run' : 'Right run');
    control.onchange = () => {
      const id = control.value;
      const swap = id === (run === left ? right : left).id;
      location.assign(swap ? url(right.id, left.id) : run === left ? url(id, right.id) : url(left.id, id));
    };
    controls.push([control, run.id]);
    const article = element('article', null, 'run-card');
    article.append(outputs(run), describeRun(run));
    column.append(control, article);
    grid.append(column);
  }
  const options = () => {
    for (const [control, id] of controls) {
      control.replaceChildren(...Array.from(byId.values(), (r) =>
        new Option(`v${number(r)} · ${r.title} · ${r.author}`, r.id, false, id === r.id)));
    }
  };
  options();
  content.append(element('h2', 'Compare runs'), grid);
  if (rows.length === 50) {
    let offset = rows.length;
    const more = action('Load older runs', async () => {
      more.disabled = true;
      try {
        const next = await json(`${path}/runs?offset=${offset}`);
        offset += next.length;
        for (const run of next) byId.set(run.id, run);
        options();
        if (next.length < 50) more.remove();
      } catch (err) { status.textContent = err.message; }
      finally { more.disabled = false; }
    });
    content.append(more);
  }
  const from = number(left), to = number(right);
  if (from === to) {
    content.append(element('p', `Both runs used v${from} of this ${page.kind}.`));
    return;
  }
  content.append(element('h2', `Source changes · v${from} → v${to}`));
  const diff = await readText(`${path}/diff?of=source&from=${from}&to=${to}`);
  const lines = diff.split('\n').slice(2);
  const pre = element('pre', null, 'run-source run-diff');
  for (const line of lines.slice(0, 500)) {
    pre.append(element('span', line + '\n', line.startsWith('+') ? 'added' : line.startsWith('-') ? 'removed' : ''));
  }
  if (pre.childElementCount) content.append(pre);
  else content.append(element('p', 'The source text is identical.'));
  if (lines.length > 500) content.append(element('p', 'Showing the first 500 lines. Open Review for the full comparison.', 'run-hint'));
  content.append(link('Review changes →', review(to) + `&of=source&from=${from}&to=${to}`));
}

async function load() {
  page = await json(artifact(main.dataset.slug));
  if (!['skill', 'prompt'].includes(page.kind) || page.state !== 'active') throw new Error('This page is not an active prompt or skill.');
  path = artifact(page.slug);
  version = params.has('v') ? Number(params.get('v')) : page.claude?.promoted_version ?? page.latest_version;
  if (!page.versions.some((v) => v.n === version)) throw new Error('This version is unavailable. Check the page address.');
  heading();
  status.textContent = '';
  if (tab === 'source') await sourceView();
  else if (tab === 'history') historyView();
  else if (tab === 'compare') await compare();
  else if (params.has('run')) await detail(params.get('run'));
  else await browse();
}

// A saved token can change in another tab. Clear the previous account's
// source, attachments and pending forms before authorizing a new view.
const openedWith = auth.token;
function checkAccount() {
  if (auth.token === openedWith) return;
  // A guest signing in during a successful submission is already navigating
  // to the new run. Don't replace that destination with the old page.
  if (!openedWith && document.querySelector('dialog.run-dialog form[aria-busy="true"]')) return;
  main.replaceChildren();
  document.querySelector('dialog.run-dialog')?.close();
  document.title = 'Runs';
  location.reload();
}
auth.subscribe(checkAccount);
addEventListener('pageshow', checkAccount);

$('run-signin').onsubmit = async (e) => {
  e.preventDefault();
  const token = e.target.elements.token.value.trim();
  try {
    await json('/api/me', { token });
    auth.save(token);
    location.reload();
  } catch (err) { status.textContent = err.message; }
};
load().catch((err) => {
  status.textContent = err.status === 404 ? 'Page or run unavailable. Check the address and your access.' : err.message;
  if (!auth.session && (err.status === 401 || !auth.signedIn && err.status === 404)) $('run-signin').hidden = false;
});
