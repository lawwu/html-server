// Bringing a live document to a version published elsewhere (an agent, the CLI, a restore)
// without starting it over: only what differs changes, so the suggestions and comments on
// the rest stay where they are, and everyone's caret with them.
import { schema } from './document-schema.js';
import { withoutSuggestions } from './document-suggest.js';

const { nodes: N, marks: M } = schema;
const has = (node, type) => node.marks.some((m) => m.type === type);
const plainMarks = (node) => {
  let marks = node.marks.filter((m) => ![M.ins, M.del, M.cmt, M.fmt].includes(m.type));
  for (const m of node.marks.filter((x) => x.type === M.fmt).reverse()) {
    if (m.attrs.add) marks = marks.filter((x) => x.type.name !== m.attrs.add.type);
    if (m.attrs.remove) marks = schema.markFromJSON(m.attrs.remove).addToSet(marks);
  }
  return marks;
};

/** A node as it is with its suggestions rejected, or null for one that is only suggested. */
function base(node) {
  if (has(node, M.ins)) return null;
  if (node.isText) return node.mark(plainMarks(node));
  const was = node.marks.find((m) => m.type === M.blk)?.attrs.was;
  const kids = [];
  node.forEach((c) => { const b = base(c); if (b) kids.push(b); });
  return (was ? N[was.type] : node.type).create(was ? was.attrs : node.attrs, kids, node.isInline ? plainMarks(node) : []);
}

/** The pairs of equal items two lists share, in order. Long stretches that differ are not compared. */
function matches(a, b) {
  const out = [];
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) { out.push([start, start]); start++; }
  const tail = [];
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) tail.unshift([--endA, --endB]);
  const n = endA - start, m = endB - start;
  if (n && m && n * m <= 1e6) {
    const len = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) len[i][j] = a[start + i] === b[start + j] ? len[i + 1][j + 1] + 1 : Math.max(len[i + 1][j], len[i][j + 1]);
    for (let i = 0, j = 0; i < n && j < m;) {
      if (a[start + i] === b[start + j]) out.push([start + i++, start + j++]);
      else if (len[i + 1][j] >= len[i][j + 1]) i++; else j++;
    }
  }
  return [...out, ...tail];
}

function children(tr, node, inside, target) {
  const live = [], key = (n) => JSON.stringify(n.toJSON());
  node.forEach((child, offset) => { const b = base(child); if (b) live.push({ child, pos: inside + offset, key: key(b) }); });
  const next = [];
  target.forEach((child) => next.push(child));
  const same = [[-1, -1], ...matches(live.map((l) => l.key), next.map(key)), [live.length, next.length]];
  // Last to first: a change never moves the places still to come.
  for (let k = same.length - 1; k; k--) {
    const [a, b] = same[k - 1], [a2, b2] = same[k];
    const old = live.slice(a + 1, a2), fresh = next.slice(b + 1, b2);
    if (old.length === fresh.length && old.every((o, i) => base(o.child).type === fresh[i].type && !fresh[i].isLeaf)) {
      for (let i = old.length - 1; i >= 0; i--) change(tr, old[i], fresh[i]);
      continue;
    }
    const after = old.length ? old.at(-1) : live[a];
    if (fresh.length) tr.insert(after ? after.pos + after.child.nodeSize : inside, fresh);
    for (const o of old.reverse()) tr.delete(o.pos, o.pos + o.child.nodeSize);
  }
}

function change(tr, { child, pos }, target) {
  if (child.isTextblock) words(tr, child, pos + 1, target); else children(tr, child, pos + 1, target);
  if (!target.hasMarkup(child.type, child.attrs, target.marks)) tr.setNodeMarkup(pos, target.type, target.attrs, child.marks.filter((m) => m.type !== M.blk));
}

/** One stretch of a text block, from the first difference to the last. */
function words(tr, node, inside, target) {
  const units = (parent, from, plain) => {
    const out = [];
    parent.forEach((n, offset) => {
      const b = plain ? n : base(n);
      if (!b) return;
      const mark = JSON.stringify(b.marks);
      if (n.isText) for (let i = 0; i < n.text.length; i++) out.push([n.text[i] + mark, from + offset + i]);
      else out.push([JSON.stringify(b.toJSON()), from + offset]);
    });
    return out;
  };
  const a = units(node, inside), b = units(target, 0, true);
  const low = (u) => u && /^[\udc00-\udfff]/.test(u[0]);
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start][0] === b[start][0]) start++;
  if (start && (low(a[start]) || low(b[start]))) start--; // never half of a character
  while (endA > start && endB > start && a[endA - 1][0] === b[endB - 1][0]) { endA--; endB--; }
  if (low(a[endA]) || low(b[endB])) { endA++; endB++; }
  if (start === endA && start === endB) return;
  const from = start < a.length ? a[start][1] : a.length ? a.at(-1)[1] + 1 : inside;
  // What someone suggested adding in the stretch goes with it; beside it, it stays.
  const to = endA > start ? a[endA - 1][1] + 1 : from;
  tr.replaceWith(from, to, target.content.cut(start, endB));
}

/** Change `tr`'s document so that, its suggestions rejected, it is `target`. */
export function bring(tr, target) {
  const steps = tr.steps.length;
  try {
    children(tr, tr.doc, 0, target);
    tr.doc.check();
  } catch { /* a shape it can't be brought to piece by piece */ }
  if (!withoutSuggestions(tr.doc).content.eq(target.content)) tr.replaceWith(0, tr.doc.content.size, target.content);
  if (tr.doc.attrs.front !== target.attrs.front) tr.setDocAttribute('front', target.attrs.front);
  return tr.steps.length > steps;
}
