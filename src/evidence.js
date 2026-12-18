// Authoring, page delivery and claim comparison share the same evidence markup.
// Plain uploads (including reports with their own inline manifest) stay byte-for-byte as supplied.
import { createHash } from 'node:crypto';
import { fileText } from './files.js';
import { pageTags } from './page-markup.js';

const schema = JSON.parse(fileText('public/show-work.schema.json'));
const idPattern = new RegExp(schema.$defs.id.pattern);
const input = '[1,0,0,0,0]';
const sample = {
  version: 1,
  root: 'pilot',
  defaults: {
    source: { name: 'synthetic.json', fingerprint: 'sha256:' + createHash('sha256').update(input).digest('hex') },
    sampleSize: 5,
    artifacts: [{ label: 'Synthetic outcomes', file: 'synthetic.json' }],
  },
  claims: {
    pilot: { kind: 'recommendation', title: 'Retention pilot', definition: 'Test outreach with a control group before expanding it.', dependsOn: ['churn'] },
    churn: {
      kind: 'metric', title: 'Churn rate', value: '20%',
      definition: 'Share of starting customers who canceled within 30 days.',
      code: { language: 'python', text: 'import json\nfrom pathlib import Path\nflags = json.loads(Path("synthetic.json").read_text())\ncanceled, customers = sum(flags), len(flags)\nrate = canceled / customers\nprint(canceled, customers, f"{rate:.1%}")' },
      filters: ['Active at the start of the period'],
      transformations: ['Average one binary cancellation flag per customer.'],
      assumptions: ['Each customer has 30 days of follow-up. Five synthetic records cannot establish an effect of outreach.'],
    },
  },
  files: { 'synthetic.json': input },
};

const markup = '<p data-claim="pilot">Test retention outreach with a control group.</p>\n'
  + '<strong data-claim="churn">20% churn</strong>';

// Keep the rule visible even when a client skips the guide or edits inline HTML.
const calculationGuidance = 'For each new or revised calculation, include runnable SQL or Python that reads the upstream data and produces the claim. Never hardcode observed counts, rates or totals in formulas.';
const replayGuidance = 'Before publishing, verify the exact evidence code on the source and on a changed copy. Check that the affected outputs change. Use only the real run to update the report, dependent claims, sample size, fingerprint and timestamp.';

const steps = [
  'When creating or revising an analytical HTML report, add evidence by default where the analysis supports it. Respect requests to omit it.',
  'Give each chart, table, headline metric and recommendation a stable data-claim="id" on its HTML element. Use a literal container in the markup, even for a chart drawn by JavaScript. Use the same ID as a key in evidence.claims. Give each claim a title and definition.',
  'Set root to the main recommendation. Its dependsOn lists supporting claim IDs. Follow the calculation back to the data. Keep the graph acyclic. Intermediate claims need no visible element.',
  calculationGuidance,
  'Make code.text self-contained against the named files or tables. Shared defaults.code must produce every result that inherits it. dependsOn records lineage only. The viewer does not run code or refresh value and result snapshots.',
  'Derive numerators, denominators and weights from records. For pooled rates, divide summed events by summed exposure. Calculate differences before rounding for display. Document fixed parameters separately.',
  replayGuidance,
  'If inputs are unavailable, explain what could not be verified and request the missing source before changing a number. Inspect any supplied code before running it locally.',
  'Record the real source name and fingerprint (SHA-256 of the exact input bytes), sampleSize, SQL or Python code, filters, transformations, assumptions, computedAt with time zone, gitCommit, environment and upstream artifacts. Put shared fields in defaults. A claim replaces a whole field.',
  'Use only verified details. Omit unavailable fields. Keep secrets, private links and sensitive rows out of the manifest. Readers can inspect all of it. The example uses synthetic data.',
  'For a new report, pass html and the evidence object together to publish_page. HTML Server serializes the JSON before report scripts and adds the controls. No viewer script is needed. To plot from the same numbers, store JSON in each claim’s result field and read JSON.parse(document.getElementById("show-work").textContent).claims in the report. Check the review URL and use add_comment with claim and version for feedback.',
  'For edits, read get_page first. If truncated, use get_page with find and patch_page for precise edits, or obtain the full source. Preserve stable IDs and update the existing inline manifest, or remove it before passing evidence separately. Use the exact name and base_version you read. Keep visibility unchanged.',
];

export function evidenceGuide() {
  return {
    steps, schema,
    example: {
      name: 'retention-pilot.html',
      html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Retention pilot</title></head><body>\n${markup}\n</body></html>`,
      evidence: sample,
    },
  };
}

function script(manifest) {
  // Prevent a code sample or file from ending the JSON script element.
  const json = JSON.stringify(manifest).replaceAll('<', '\\u003c');
  return `<script id="show-work" type="application/json">\n${json}\n</script>`;
}

const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const nonempty = v => typeof v === 'string' && v.trim().length > 0;
function check(condition, message) {
  if (!condition) throw new Error('Invalid evidence: ' + message);
}

// Check v1 fields and graph references before issuing a publish request.
function checkFields(item, name, files) {
  check(object(item), name + ' must be an object');
  for (const field of ['filters', 'transformations', 'assumptions', 'dependsOn']) {
    if (field in item) check(Array.isArray(item[field]) && item[field].every(nonempty), name + '.' + field + ' must be an array of strings');
  }
  for (const field of ['title', 'definition', 'gitCommit', 'environment']) {
    if (field in item) check(nonempty(item[field]), name + '.' + field + ' must be a string');
  }
  if ('computedAt' in item) {
    const time = item.computedAt;
    check(nonempty(time) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(time)
      && Number.isFinite(Date.parse(time)), name + '.computedAt needs a date-time with a time zone');
  }
  if ('kind' in item) check(schema.$defs.evidence.properties.kind.enum.includes(item.kind), name + '.kind is unknown');
  if ('value' in item) check(['string', 'number'].includes(typeof item.value), name + '.value must be a string or number');
  if ('sampleSize' in item) check(Number.isSafeInteger(item.sampleSize) && item.sampleSize >= 0, name + '.sampleSize must be a nonnegative integer');
  if ('source' in item) check(nonempty(item.source?.name) && nonempty(item.source?.fingerprint), name + '.source needs name and fingerprint');
  if ('code' in item) check(['python', 'sql'].includes(item.code?.language) && nonempty(item.code.text), name + '.code needs language (sql or python) and text');
  if ('artifacts' in item) {
    check(Array.isArray(item.artifacts), name + '.artifacts must be an array');
    for (const link of item.artifacts) {
      check(nonempty(link?.label) && ('file' in link) !== ('href' in link), name + '.artifacts entries need label and either href or file');
      if ('file' in link) check(nonempty(link.file) && Object.hasOwn(files, link.file), name + ' references a missing file');
      else check(nonempty(link.href) && ['https:', 'http:'].includes(URL.parse(link.href, 'https://example.invalid/')?.protocol), name + ' needs an HTTP(S) or relative link');
    }
  }
}

export function validateEvidence(manifest) {
  check(manifest?.version === 1 && object(manifest.claims) && Object.keys(manifest.claims).length, 'provide version 1 and a nonempty claims object');
  const { claims, defaults = {}, files = {}, root } = manifest;
  check(object(files) && Object.values(files).every(v => typeof v === 'string'), 'files must map names to text');
  checkFields(defaults, 'defaults', files);
  if (root !== undefined) check(nonempty(root) && Object.hasOwn(claims, root), 'root must name an existing claim');
  const visiting = new Set(), visited = new Set();
  function visit(id) {
    if (visited.has(id)) return;
    check(!visiting.has(id), 'dependency cycle at ' + id);
    check(idPattern.test(id) && Object.hasOwn(claims, id), 'unknown or invalid claim ID ' + id);
    visiting.add(id);
    const item = claims[id];
    check(nonempty(item?.title) && nonempty(item.definition), id + ' needs title and definition');
    checkFields(item, id, files);
    const deps = item.dependsOn ?? defaults.dependsOn ?? [];
    check(new Set(deps).size === deps.length, id + ' has duplicate dependencies');
    deps.forEach(visit);
    visiting.delete(id);
    visited.add(id);
  }
  Object.keys(claims).forEach(visit);
}

// Only a single inline JSON script is unambiguous. Delivery can quietly skip
// unsuitable markup while a comparison explains why it cannot use the report.
export function evidenceScript(html) {
  if (!html.includes('show-work')) return null;
  let script = null;
  for (const tag of pageTags(html)) {
    if (tag.name !== 'script') continue;
    const values = new Map();
    let duplicate = false;
    for (const [name, value] of tag.attributes) {
      if (values.has(name) && (name === 'id' || name === 'type')) duplicate = true;
      if (name === 'id' && values.get(name) === 'show-work') return { ambiguous: true };
      values.set(name, value);
    }
    if (values.get('id') !== 'show-work') continue;
    if (script || duplicate || values.get('type') !== 'application/json' || values.has('src')) return { ambiguous: true };
    script = { content: tag.content };
  }
  return script;
}

export function withEvidence(html, manifest) {
  check(typeof html === 'string' && html.trim(), 'provide a single HTML document');
  validateEvidence(manifest);
  const { claims } = manifest;

  // Check literal start tags without rewriting the author's document. Skip examples
  // in comments, strings and raw text. A claim used only as an input needs no marker.
  let bound = false, at;
  for (const tag of pageTags(html)) {
    // A report's own script may plot directly from the manifest.
    const isScript = tag.name === 'script';
    if (isScript || tag.closing) at ??= tag.index;
    if (tag.closing || (!isScript && tag.content != null)) continue;
    for (const [key, value] of tag.attributes) {
      if (isScript) {
        check(key !== 'id' || value !== 'show-work', 'the HTML already has a show-work script. Update it inline or remove it before passing evidence.');
      } else if (key === 'data-claim') {
        check(Object.hasOwn(claims, value), 'no claim for data-claim="' + value + '"');
        bound = true;
      }
    }
  }
  check(bound, 'mark the reported values with data-claim="id" in the HTML');
  const tag = script(manifest) + '\n';
  return at == null ? html + '\n' + tag : html.slice(0, at) + tag + html.slice(at);
}
