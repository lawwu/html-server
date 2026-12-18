// Compare the author-supplied JSON in two authorized snapshots. Never run a report
// or fetch a referenced resource. An unavailable comparison is distinct from no changes.
import { validateEvidence } from './evidence.js';
import { ApiError } from './text.js';

const fields = ['value', 'result', 'sampleSize', 'definition', 'filters', 'source', 'title', 'kind', 'code',
  'transformations', 'assumptions', 'dependsOn', 'artifacts'];
const runFields = ['computedAt', 'gitCommit', 'environment'];

function readManifest(bytes, version) {
  const unavailable = reason => { throw new ApiError(422, 'Cannot compare claims. v' + version + ' ' + reason + '.'); };
  const html = bytes.toString('utf8');
  if (!html.includes('show-work')) unavailable('has no Show your work evidence');
  let data;
  // Ignore markup quoted inside another script, a comment or a raw text element.
  const tags = /<!--[\s\S]*?-->|<(script|style|textarea|title)\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/\1\s*>|<[a-z][\w:-]*(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
  for (const [, tag, attrs, content] of html.matchAll(tags)) {
    if (tag?.toLowerCase() !== 'script') continue;
    const values = new Map();
    let duplicate = false;
    for (const [, key, a, b, c] of attrs.matchAll(/\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      const name = key.toLowerCase();
      if (values.has(name) && (name === 'id' || name === 'type')) duplicate = true;
      if (name === 'id' && values.get(name) === 'show-work') unavailable('has ambiguous evidence');
      values.set(name, a ?? b ?? c ?? '');
    }
    if (values.get('id') !== 'show-work') continue;
    if (data !== undefined || duplicate || values.get('type') !== 'application/json' || values.has('src')) unavailable('has ambiguous evidence');
    if (content.length > 1_048_576) unavailable('has an evidence manifest over the comparison limit');
    data = content;
  }
  if (!data) unavailable('has no Show your work evidence');
  let manifest;
  try {
    manifest = JSON.parse(data);
    if (Object.keys(manifest.claims).length > 500) unavailable('has more than 500 claims');
    validateEvidence(manifest);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    unavailable('has invalid Show your work evidence');
  }
  const { claims, defaults, files = {} } = manifest;
  const items = new Map();
  let budget = 4_194_304;
  for (const [id, raw] of Object.entries(claims)) {
    const item = { ...defaults, ...raw };
    const values = new Map();
    for (const field of [...fields, ...runFields]) {
      if (item[field] === undefined) continue;
      let encoded;
      try { encoded = stable(item[field]); } catch { unavailable('has excessively nested evidence'); }
      budget -= encoded.length;
      if (budget < 0) unavailable('has too much expanded evidence to compare');
      values.set(field, encoded);
    }
    items.set(id, { item, values });
  }
  return { items, files, root: manifest.root ?? Object.keys(claims)[0] };
}

// Object order is immaterial. Preserve the order of result arrays and instructions.
function stable(value, depth = 0) {
  if (depth > 64) throw new Error('too deep');
  if (Array.isArray(value)) return '[' + value.map(v => stable(v, depth + 1)).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + stable(value[k], depth + 1)).join(',') + '}';
  }
  return JSON.stringify(value);
}

const clip = s => s.length > 400 ? s.slice(0, 399) + '…' : s;
function display(record, field) {
  const value = record?.item[field];
  if (value === undefined) return null;
  if (field === 'source') return clip(value.name + ' · ' + value.fingerprint);
  if (field === 'code') return clip(value.language + '\n' + value.text);
  if (field === 'artifacts') return clip(value.map(a => a.label + ' · ' + (a.file || a.href)).join('\n'));
  if (typeof value === 'string') return clip(value);
  return clip(record.values.get(field));
}

// Compare small records one key at a time. Keep arbitrary arrays and large
// results as snapshots. A string such as "30%" has no implied numeric units.
function difference(field, before, after) {
  function row(name, a, b, left, right) {
    const result = { field: name, before: left, after: right };
    if ([a, b].every(Number.isSafeInteger) && Number.isSafeInteger(b - a)) result.delta = b - a;
    return result;
  }
  const a = before?.item[field], b = after?.item[field];
  const record = v => v && typeof v === 'object' && !Array.isArray(v);
  if (field === 'result' && record(a) && record(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    if (keys.size <= 32) {
      const rows = [];
      for (const key of keys) {
        const left = Object.hasOwn(a, key) ? stable(a[key]) : null;
        const right = Object.hasOwn(b, key) ? stable(b[key]) : null;
        if (left !== right) rows.push(row('result.' + clip(key), a[key], b[key], left && clip(left), right && clip(right)));
      }
      return rows;
    }
  }
  return [row(field, a, b, display(before, field), display(after, field))];
}

export function compareClaims(before, after) {
  const from = before.n, to = after.n;
  const a = readManifest(before.source, from);
  const b = readManifest(after.source, to);
  const changes = [], run = [], dependents = new Map();
  // Compare a shared file once, separately from the labels and links that
  // reference it. A changed script does not mean every reported value changed.
  const changedFiles = new Set();
  for (const path of Object.keys(b.files)) {
    if (Object.hasOwn(a.files, path) && a.files[path] !== b.files[path]) changedFiles.add(path);
  }
  const fileInputs = new Map();
  for (const [id, { item }] of b.items) {
    const files = (item.artifacts || []).map(link => link.file).filter(name => changedFiles.has(name));
    if (files.length) fileInputs.set(id, [...new Set(files)].map(clip));
    for (const input of item.dependsOn ?? []) {
      if (!dependents.has(input)) dependents.set(input, []);
      dependents.get(input).push(id);
    }
  }
  for (const id of new Set([...b.items.keys(), ...a.items.keys()])) {
    const before = a.items.get(id), after = b.items.get(id);
    const title = clip((after || before).item.title);
    const differences = keys => keys.filter(k => before?.values.get(k) !== after?.values.get(k))
      .flatMap(field => difference(field, before, after));
    const changed = differences(fields);
    if (changed.length) {
      const status = !before ? 'added' : !after ? 'removed' : 'changed';
      changes.push({ id, title, status, fields: changed });
    }
    if (before && after) {
      const metadata = differences(runFields);
      if (metadata.length) run.push({ id, title, fields: metadata });
    }
  }
  // Propagate through the new graph once. Never imply a dependent result
  // itself changed when only one of its inputs did.
  const affected = new Set([...changes.map(c => c.id), ...fileInputs.keys()]);
  for (const id of affected) for (const child of dependents.get(id) || []) affected.add(child);
  const changedIds = new Set(changes.map(c => c.id));
  for (const id of affected) {
    if (changedIds.has(id)) continue;
    const record = b.items.get(id);
    changes.push({ id, title: clip(record.item.title), status: 'input changed', fields: [],
      unchanged: display(record, 'value') ?? display(record, 'result') });
  }
  for (const change of changes) {
    change.files = fileInputs.get(change.id) ?? [];
    change.inputs = (b.items.get(change.id)?.item.dependsOn || []).filter(id => affected.has(id));
  }
  const root = { before: a.root, after: b.root };
  if (a.root === b.root) {
    const before = a.items.get(a.root).item, after = b.items.get(b.root).item;
    if (before.source && after.source) root.sameFingerprint = before.source.fingerprint === after.source.fingerprint;
    if (before.sampleSize === after.sampleSize && after.sampleSize != null) root.sampleSize = after.sampleSize;
  }
  return { from, to, changes, run, root };
}
