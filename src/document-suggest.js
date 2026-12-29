// Suggestions: changes to a document kept in it beside the text they would change, until
// someone who may edit accepts or rejects them.
//
//   ins  words or a block added          del  words or a block to take out
//   fmt  formatting added or taken off   blk  a block of another type before
//   brk  a block to join to the one before it; a para_break inside ins splits one
//
// A suggestion's id says whose it is and when it was made ("<user id>.<ms, base 36>.<random>"),
// so its pieces are one suggestion wherever they are. What a person suggesting may do is one
// rule the server checks on every change (`onlySuggests`): with that person's suggestions
// rejected, the document is what it was before.
import { Fragment, Slice } from 'prosemirror-model';
import { Transform, canSplit } from 'prosemirror-transform';
import { FORMATS, isSuggestion, schema } from './document-schema.js';

const { marks: M, nodes: N } = schema;
const ID = /^(\d+)\.([0-9a-z]+)\.[0-9a-z]+$/;

export const newId = (user, at = Date.now()) => `${user}.${at.toString(36)}.${Math.random().toString(36).slice(2, 8) || '0'}`;
/** Whose a suggestion is and when it was made: { by, at }, or null for an id not of this form. */
export function idParts(id) {
  const m = ID.exec(id);
  return m && { by: Number(m[1]), at: parseInt(m[2], 36) };
}
const byOf = (mark) => idParts(mark.attrs.id)?.by;
const mine = (node, type, user) => node.marks.find((m) => m.type === type && byOf(m) === user);

// --- accepting and rejecting -------------------------------------------------------------

/** Delete the node at `pos`, and any parent it was all of. A document keeps one empty paragraph. */
function deleteNode(tr, pos) {
  let $pos = tr.doc.resolve(pos), from = pos, to = pos + $pos.nodeAfter.nodeSize;
  while ($pos.depth && $pos.parent.childCount === 1) {
    from = $pos.before(); to = $pos.after();
    $pos = tr.doc.resolve(from);
  }
  if (!$pos.depth && $pos.parent.childCount === 1) tr.replaceWith(from, to, N.paragraph.create());
  else if ($pos.parent.type === N.list_item && $pos.index() === 0 && $pos.parent.maybeChild(1)?.type !== N.paragraph) tr.replaceWith(from, to, N.paragraph.create());
  else tr.delete(from, to);
}

/** Split the block at an accepted para_break, as Enter would have. */
function splitAt(tr, pos) {
  tr.delete(pos, pos + 1);
  const $pos = tr.doc.resolve(pos), block = $pos.parent;
  const after = block.type === N.heading && $pos.parentOffset === block.content.size ? N.paragraph : block.type;
  const own = { type: after, attrs: after === block.type ? block.attrs : null };
  const item = $pos.depth > 1 && $pos.node(-1).type === N.list_item && $pos.index(-1) === 0 ? $pos.node(-1) : null;
  const deep = item && [{ type: item.type, attrs: { checked: item.attrs.checked == null ? null : false } }, own];
  if (deep && canSplit(tr.doc, pos, 2, deep)) tr.split(pos, 2, deep);
  else if (canSplit(tr.doc, pos, 1, [own])) tr.split(pos, 1, [own]);
  else { tr.insert(pos, schema.text(' ')); return; }
  // The new block is new: what was suggested of the old one stays with the old one.
  const at = tr.mapping.maps.at(-1).map(pos, 1), $new = tr.doc.resolve(at);
  for (const m of $new.parent.marks) if (m.type === M.brk || m.type === M.blk) tr.removeNodeMark($new.before(), m);
}

/** Join the block at `pos` to the text before it. */
function joinBack(tr, pos) {
  let end = null, stop = false;
  tr.doc.nodesBetween(0, pos, (node, at) => {
    if (at >= pos) return false;
    if (node.isTextblock) { end = at + 1 + node.content.size; stop = false; return false; }
    if (node.isAtom || node.type === N.table) { stop = true; return false; }
    return true;
  });
  if (end != null && !stop) tr.delete(end, pos + 1);
}

/**
 * Settle suggestions in `tr`: `decide(mark)` says 'accept', 'reject' or nothing (leave it).
 * Last to first, so a change never moves the ones still to come; joins go after, since the
 * block one joins to may itself have been taken out.
 */
export function settle(tr, decide) {
  const found = [];
  tr.doc.descendants((node, pos) => { if (node.marks.some((m) => isSuggestion(m) && decide(m))) found.push([node, pos]); });
  const joins = [];
  for (const [node, pos] of found.reverse()) {
    const end = pos + node.nodeSize, inline = node.isInline;
    const decided = node.marks.filter(isSuggestion).map((m) => [m, decide(m)]).filter(([, d]) => d);
    if (decided.some(([m, d]) => (m.type === M.ins && d === 'reject') || (m.type === M.del && d === 'accept'))) {
      if (inline) tr.delete(pos, end); else deleteNode(tr, pos);
      continue;
    }
    for (const [m, d] of decided.reverse()) {
      if (m.type === M.blk && d === 'reject') {
        const type = N[m.attrs.was?.type];
        const now = tr.doc.nodeAt(pos);
        if (type?.isTextblock) tr.setNodeMarkup(pos, type, m.attrs.was.attrs, m.removeFromSet(now.marks));
        continue;
      }
      if (m.type === M.brk && d === 'accept') { joins.push([tr.steps.length, pos, m]); continue; }
      if (inline) tr.removeMark(pos, end, m); else tr.removeNodeMark(pos, m);
      if (m.type === M.fmt && d === 'reject') {
        if (m.attrs.add) tr.removeMark(pos, end, schema.markFromJSON(m.attrs.add).type);
        if (m.attrs.remove) tr.addMark(pos, end, schema.markFromJSON(m.attrs.remove));
      }
    }
    if (node.type === N.para_break && !tr.doc.nodeAt(pos).marks.some((m) => m.type === M.ins)) splitAt(tr, pos);
  }
  for (const [step, at, m] of joins) {
    const { pos, deletedAfter } = tr.mapping.slice(step).mapResult(at, 1);
    const node = deletedAfter ? null : tr.doc.nodeAt(pos);
    if (!node || !m.isInSet(node.marks)) continue;
    tr.removeNodeMark(pos, m);
    joinBack(tr, pos);
  }
  return tr;
}

/** The document with every suggestion rejected: what a version, and a reader, is given. */
export const withoutSuggestions = (doc) => settle(new Transform(doc), (m) => (m.type === M.cmt ? null : 'reject')).doc;

const theirs = (doc, user) => {
  const tr = settle(new Transform(doc), (m) => (byOf(m) === user ? 'reject' : null));
  return tr.removeMark(0, tr.doc.content.size, M.cmt).doc;
};
/** Whether `after` differs from `before` only in what `user` suggests, and in where comments are. */
export const onlySuggests = (before, after, user) => theirs(before, user).eq(theirs(after, user));

/** The suggestions in a document, in order: { id, by, at, added, removed, format, block, join, from, to }. */
export function suggestions(doc) {
  const out = new Map();
  doc.descendants((node, pos) => {
    for (const m of node.marks) {
      if (!isSuggestion(m)) continue;
      const { id } = m.attrs;
      let s = out.get(id);
      if (!s) out.set(id, s = { id, ...idParts(id), added: '', removed: '', format: [], block: null, join: false, from: pos, to: pos, last: pos });
      const text = node.isInline ? node.isText ? node.text : node.type.spec.leafText?.(node) || `[${node.type.name === 'image' ? node.attrs.alt || 'image' : 'markup'}]`
        : node.isTextblock || !node.isLeaf ? node.textBetween(0, node.content.size, '\n', '') : node.type.name === 'horizontal_rule' ? '———' : node.attrs.source || '';
      const gap = s.last < pos && (s.added || s.removed) && !node.isInline ? '\n' : '';
      if (m.type === M.ins) s.added += gap + text;
      else if (m.type === M.del) s.removed += gap + text;
      else if (m.type === M.brk) s.join = true;
      else if (m.type === M.blk) s.block = { from: m.attrs.was, to: { type: node.type.name, attrs: node.attrs } };
      else {
        for (const [k, sign] of [['add', '+'], ['remove', '-']]) {
          const label = m.attrs[k] && sign + m.attrs[k].type;
          if (label && !s.format.includes(label)) s.format.push(label);
        }
        s.words = (s.words || '') + text;
      }
      s.last = s.to = pos + node.nodeSize;
    }
  });
  return [...out.values()].map(({ last, ...s }) => s);
}

// --- making them ---------------------------------------------------------------------------

const tablePart = (type) => [N.table_row, N.table_cell, N.table_header].includes(type);

/** This person's suggestion touching either end of a range, which a change there carries on. */
function touching(doc, from, to, user) {
  for (const node of [doc.resolve(from).nodeBefore, doc.resolve(to).nodeAfter]) {
    const m = node?.isInline && (mine(node, M.ins, user) || mine(node, M.del, user));
    if (m) return m.attrs.id;
  }
  return null;
}

const plain = (marks) => marks.filter((m) => FORMATS.includes(m.type.name));
const inserted = (fragment, mark) => {
  const out = [];
  fragment.forEach((n) => out.push(n.isInline ? n.mark(mark.addToSet(plain(n.marks))) : n.type.create(n.attrs, cleaned(n.content), [])));
  return Fragment.from(out);
};
/** Content free of suggestions and comments: what is pasted is new wherever it was copied from. */
export function cleaned(fragment) {
  const out = [];
  fragment.forEach((n) => { if (n.type !== N.para_break) out.push(n.isText ? n.mark(plain(n.marks)) : n.type.create(n.attrs, cleaned(n.content), n.isInline ? plain(n.marks) : [])); });
  return Fragment.from(out);
}

/** Suggest taking out everything between two places. What this person had only suggested adding goes at once. */
export function suggestDelete(tr, from, to, user, id = touching(tr.doc, from, to, user) ?? newId(user)) {
  const ops = [], del = M.del.create({ id });
  let joined = false;
  tr.doc.nodesBetween(from, to, (node, pos) => {
    const end = pos + node.nodeSize;
    if (node.isInline) {
      const a = Math.max(from, pos), b = Math.min(to, end);
      if (mine(node, M.ins, user)) ops.push(() => tr.delete(a, b));
      else if (!mine(node, M.del, user)) ops.push(() => tr.addMark(a, b, del));
      return false;
    }
    if (tablePart(node.type) || tablePart(tr.doc.resolve(pos).parent.type)) return true;
    if (pos >= from && end <= to) {
      if (mine(node, M.ins, user)) ops.push(() => deleteNode(tr, pos));
      else if (!mine(node, M.del, user)) ops.push(() => tr.addNodeMark(pos, del));
      return false;
    }
    if (node.isTextblock && pos >= from && !joined) {
      joined = true;
      if (!mine(node, M.brk, user)) ops.push(() => tr.addNodeMark(pos, M.brk.create({ id })));
    }
    return true;
  });
  for (const op of ops.reverse()) op();
  return id;
}

/**
 * Suggest replacing a range with a slice: the old words stay, marked to go, and the new ones
 * follow them. Returns where the caret belongs.
 */
export function suggestReplace(tr, from, to, slice, user) {
  const $from = tr.doc.resolve(from), id = touching(tr.doc, from, to, user) ?? newId(user);
  const start = tr.steps.length;
  let at = $from.sameParent(tr.doc.resolve(to)) ? to : Math.min(to, $from.parent.isTextblock ? $from.end() : from);
  if (to > from) suggestDelete(tr, from, to, user, id);
  if (!slice.content.size) return tr.mapping.slice(start).map(from, -1);
  at = tr.mapping.slice(start).map(at);
  const ins = M.ins.create({ id }), blocks = [];
  let inline = null;
  slice.content.forEach((n) => (n.isInline ? inline ??= slice.content : blocks.push(n)));
  if (!inline && blocks.every((b) => b.type === N.paragraph)) {
    inline = Fragment.empty;
    blocks.forEach((b, i) => { inline = inline.append(i ? Fragment.from(N.para_break.create()).append(b.content) : b.content); });
  } else if (!inline && blocks.length === 1 && blocks[0].isTextblock && slice.openStart) inline = blocks[0].content;
  const $at = tr.doc.resolve(at);
  if (inline && $at.parent.isTextblock) {
    let content;
    if ($at.parent.type === N.code_block || $at.parent.type.spec.code) content = Fragment.from(schema.text(inline.textBetween(0, inline.size, '\n', (n) => n.type.spec.leafText?.(n) ?? ''), [ins]));
    else if (inTable($at)) content = inserted(Fragment.from(children(inline).map((n) => (n.type === N.para_break ? N.hard_break.create() : n))), ins);
    else content = inserted(inline, ins);
    tr.insert(at, content);
    return at + content.size;
  }
  const whole = inline ? [N.paragraph.create(null, inline)] : blocks.flatMap((b) => (b.type === N.list_item ? [N.bullet_list.create(null, b)] : tablePart(b.type) ? [] : [b]));
  if (!whole.length) return at;
  const spot = $at.depth ? $at.after(1) : at;
  const content = Fragment.from(whole.map((b) => b.type.create(b.attrs, cleaned(b.content), [ins])));
  tr.insert(spot, content);
  return spot + content.size - 1;
}
const children = (fragment) => { const out = []; fragment.forEach((n) => out.push(n)); return out; };
export const inTable = ($pos) => { for (let d = $pos.depth; d; d--) if ($pos.node(d).type === N.table) return true; return false; };

/** Suggest a paragraph break. In a table or code there is only a new line. */
export function suggestBreak(tr, pos, user) {
  const $pos = tr.doc.resolve(pos);
  const node = $pos.parent.type === N.code_block ? schema.text('\n') : inTable($pos) ? N.hard_break.create() : N.para_break.create();
  const ins = M.ins.create({ id: touching(tr.doc, pos, pos, user) ?? newId(user) });
  tr.insert(pos, node.mark([ins]));
  return pos + 1;
}

/** Suggest formatting: `mark` put on the words between two places, or with `add` false taken off them. */
export function suggestFormat(tr, from, to, mark, add, user, id = newId(user)) {
  const ops = [];
  tr.doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isInline) return node.type !== N.code_block;
    const a = Math.max(from, pos), b = Math.min(to, pos + node.nodeSize);
    const has = node.marks.find((m) => m.type === mark.type);
    if (add ? has?.eq(mark) : !has) return false;
    ops.push(() => {
      if (!mine(node, M.ins, user)) {
        const before = node.marks.find((m) => m.type === M.fmt && byOf(m) === user && [m.attrs.add?.type, m.attrs.remove?.type].includes(mark.type.name));
        // What was there before this person's first change to it: undone, nothing is left to suggest.
        const was = before ? before.attrs.remove : has?.toJSON() ?? null, now = add ? mark.toJSON() : null;
        if (before) tr.removeMark(a, b, before);
        if (JSON.stringify(was) !== JSON.stringify(now)) tr.addMark(a, b, M.fmt.create({ id: before?.attrs.id ?? id, add: now, remove: was }));
      }
      if (add) tr.addMark(a, b, mark); else tr.removeMark(a, b, mark.type);
    });
    return false;
  });
  for (const op of ops.reverse()) op();
  return tr;
}

/** Suggest another type for the text block at `pos`: a heading, a paragraph. False if someone else already has. */
export function suggestBlock(tr, pos, type, attrs, user, id = newId(user)) {
  const node = tr.doc.nodeAt(pos), next = type.create(attrs);
  if (!node?.isTextblock || node.type === N.code_block || type === N.code_block) return false;
  const $pos = tr.doc.resolve(pos);
  if (!$pos.parent.type.allowsMarkType(M.blk) || !$pos.parent.canReplaceWith($pos.index(), $pos.index() + 1, type)) return false;
  if (node.hasMarkup(type, next.attrs, node.marks)) return true;
  const old = node.marks.find((m) => m.type === M.blk);
  if (old && byOf(old) !== user) return false;
  let { marks } = node;
  if (!mine(node, M.ins, user)) {
    const was = old?.attrs.was ?? { type: node.type.name, attrs: node.attrs };
    if (old) marks = old.removeFromSet(marks);
    if (was.type !== type.name || JSON.stringify(was.attrs) !== JSON.stringify(next.attrs)) marks = M.blk.create({ id: old?.attrs.id ?? id, was }).addToSet(marks);
  }
  tr.setNodeMarkup(pos, type, next.attrs, marks);
  return true;
}

export const emptySlice = Slice.empty;
