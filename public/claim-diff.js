// Trusted review renderer. Every value, including the claim title, is untrusted text.
const labels = { sampleSize: 'Sample size', dependsOn: 'Depends on', computedAt: 'Computed at', gitCommit: 'Git commit' };
function add(parent, tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  parent.append(node);
  return node;
}

// Emphasize aligned edits to prose, such as a changed cutoff in a long definition.
// Keep the exact numbers and their units as written by the report author.
function cells(row, before, after) {
  const values = [before, after];
  const parts = values.map(s => (s ?? '—').split(/(\s+)/));
  const aligned = parts[0].length === parts[1].length && parts[0].length > 4;
  const edits = aligned && parts[0].filter((word, i) => word !== parts[1][i]).length;
  for (const side of [0, 1]) {
    const cell = add(row, 'td');
    if (!edits || edits > parts[0].length / 4) cell.textContent = values[side] ?? '—';
    else parts[side].forEach((word, i) => {
      if (word !== parts[1 - side][i]) add(cell, 'mark', word);
      else cell.append(word);
    });
  }
}

function rows(parent, fields, pair) {
  if (!fields.length) return;
  const table = add(parent, 'table');
  const head = add(add(table, 'thead'), 'tr');
  for (const title of ['Field', 'v' + pair.from, 'v' + pair.to]) add(head, 'th', title).scope = 'col';
  const body = add(table, 'tbody');
  for (const { field, before, after, delta } of fields) {
    const row = add(body, 'tr');
    add(row, 'th', labels[field] || field[0].toUpperCase() + field.slice(1)).scope = 'row';
    cells(row, before, after);
    if (delta != null) add(row.lastChild, 'small', ' (' + (delta > 0 ? '+' : '') + delta + ')');
    if (before === after) add(row.lastChild, 'small', ' (underlying content changed)');
  }
}

export function renderClaims(host, diff, path) {
  const { from, to, changes, run, root } = diff;
  host.replaceChildren();
  const direct = changes.filter(c => c.status !== 'input changed').length;
  const impact = changes.length - direct;
  const summary = [];
  if (direct) summary.push(direct + (direct === 1 ? ' claim changed' : ' claims changed'));
  if (impact) summary.push(impact + (impact === 1 ? ' claim has' : ' claims have') + ' changed inputs');
  add(host, 'h2', summary.join(' · ') || (root.before === root.after ? 'No claim changes' : 'Main claim changed'));
  const context = [];
  if (root.sameFingerprint != null) context.push(root.sameFingerprint ? 'Same input fingerprint' : 'Input fingerprint changed');
  if (root.sampleSize != null) context.push('Sample size ' + root.sampleSize.toLocaleString('en-US'));
  if (context.length) add(host, 'p', context.join(' · '));
  if (root.before !== root.after) add(host, 'p', 'Main claim changed from ' + root.before + ' to ' + root.after + '.');
  const titles = new Map(changes.map(item => [item.id, item.title]));
  changes.sort((a, b) => Number(b.id === root.after) - Number(a.id === root.after));
  let indirect;
  for (const item of changes) {
    const inputOnly = item.status === 'input changed' && impact > 2;
    if (inputOnly && !indirect) {
      indirect = add(host, 'details');
      add(indirect, 'summary', 'Unchanged claims with changed inputs (' + impact + ')');
    }
    const section = add(inputOnly ? indirect : host, 'article');
    const version = item.status === 'removed' ? from : to;
    const heading = add(section, 'h3');
    const link = add(heading, 'a', item.title);
    link.href = '/review/' + path + '?v=' + version + '&claim=' + encodeURIComponent(item.id) + '#comments';
    add(heading, 'small', item.id + ' · ' + item.status);
    if (item.unchanged != null) add(section, 'p', 'Unchanged result · ' + item.unchanged);
    rows(section, item.fields, diff);
    if (item.inputs.length) add(section, 'p', 'Changed inputs · ' + item.inputs.map(id => titles.get(id)).join(', ')).className = 'meta';
    if (item.files.length) add(section, 'p', 'Updated files · ' + item.files.join(', ')).className = 'meta';
  }
  if (changes.length) add(host, 'p', 'Long values are shortened. Open Source for the complete changes.').className = 'meta';
  if (run.length) {
    const details = add(host, 'details');
    add(details, 'summary', 'Run metadata (' + run.length + ')');
    for (const item of run) {
      add(details, 'h3', item.title);
      rows(details, item.fields, diff);
    }
  }
}
