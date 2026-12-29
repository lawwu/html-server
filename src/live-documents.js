// Documents: what makes a Markdown page of kind "document" live (src/live-pages.js), and the
// suggestions the API and agents make and decide in one.
//
// The text is a tree (src/document-schema.js). Unlike a note's (src/live-notes.js), its room
// checks what each person may do on every change: an editor may change anything, someone who
// may comment only suggests (onlySuggests), and a viewer is sent the text without
// suggestions, never the suggestions. A version is the Markdown with every suggestion
// rejected; suggestions wait in the draft.
import { Fragment, Node, Slice } from 'prosemirror-model';
import { Step, Transform } from 'prosemirror-transform';
import { bring } from './document-merge.js';
import { fromMarkdown, toMarkdown } from './document-markdown.js';
import { schema } from './document-schema.js';
import { idParts, inTable, onlySuggests, settle, suggestDelete, suggestReplace, suggestions, withoutSuggestions } from './document-suggest.js';
import { ACTIVE } from './lifecycle.js';
import { livePages } from './live-pages.js';
import { ApiError } from './text.js';


const MAX_DOC_BYTES = 2 * 1024 * 1024;
const { nodes: N, marks: M } = schema;
export const isDocument = (a) => !!a && a.kind === 'document' && a.state === ACTIVE && !a.source;
const localImages = (doc) => { const out = new Set(); doc.descendants((n) => { if (n.type === N.image && !/^https?:/i.test(n.attrs.src)) out.add(n.attrs.src); }); return out; };
const plains = new WeakMap();
const plain = (doc) => { if (!plains.has(doc)) plains.set(doc, withoutSuggestions(doc)); return plains.get(doc); };
const changed = (tr) => ({ value: tr.doc, steps: tr.steps.map((s) => s.toJSON()) });

export const documentKind = {
  name: 'document',
  owns: isDocument,
  open: (source) => fromMarkdown(source.toString('utf8')),
  source: (doc) => toMarkdown(plain(doc)),
  same: (a, b) => plain(a).eq(plain(b)) || toMarkdown(plain(a)) === toMarkdown(plain(b)),
  pack: (doc) => doc.toJSON(),
  unpack: (json) => Node.fromJSON(schema, json),
  reader: (doc) => plain(doc).toJSON(),
  authors: (doc) => suggestions(doc).map((s) => s.by).filter(Boolean),
  merge(doc, published) { const tr = new Transform(doc); return bring(tr, published) ? changed(tr) : null; },
  apply(doc, steps, { user, can }) {
    const tr = new Transform(doc);
    for (const s of steps) tr.step(Step.fromJSON(schema, s));
    tr.doc.check();
    // A suggestion that can't be rejected or accepted would leave the document unable to be read or saved.
    plain(tr.doc).check();
    if (/"(?:fmt|blk)"/.test(JSON.stringify(steps))) settle(new Transform(tr.doc), (m) => (m.type === M.cmt ? null : 'accept')).doc.check();
    if (tr.doc.content.size > MAX_DOC_BYTES) throw new ApiError(413, 'This document is too long to edit here.');
    if (!can.edit) {
      if (!onlySuggests(doc, tr.doc, user)) throw new ApiError(403, 'You can suggest changes to this document, not make them.');
      // An image here is one of its owner's files: suggesting may not put one on the page.
      const had = localImages(doc);
      if ([...localImages(tr.doc)].some((src) => !had.has(src))) throw new ApiError(403, 'Only someone who can edit this document can add an uploaded image.');
    }
    return changed(tr);
  },
};

/** The suggestions in a store's documents, without a browser: for the API and agents. */
export function documentSuggestions(store) {
  const pages = livePages(store);
  function live(slug, viewer, need) {
    const { a, d, can } = pages.page(slug, viewer, documentKind);
    if (!d) throw new ApiError(400, `'${a.slug}' is not a document: suggestions are made on pages of kind document`);
    if (need && !can[need]) throw new ApiError(403, need === 'edit' ? 'only editors decide suggestions' : 'you need comment access to suggest changes to this document');
    if (!can.suggest) throw new ApiError(403, 'you need comment access to see suggestions');
    return { a, d, can };
  }
  const listed = (d, viewer) => suggestions(d.value).map(({ from, to, by, at, block, ...s }) => {
    const $from = d.value.resolve(from), near = $from.parent.isTextblock ? $from.parent : d.value.nodeAt(from);
    return { ...s, author: pages.nameFor(by, viewer), yours: by === viewer, created_at: at / 1000, ...(block ? { block: { from: block.from?.type, to: block.to.type } } : {}), context: near?.textContent.slice(0, 200) ?? '' };
  });

  return {
    /** The suggestions waiting on a document. */
    list(slug, viewer) { const { a, d } = live(slug, viewer); const out = listed(d, viewer); pages.release(d); return { name: a.slug, version: d.base, suggestions: out }; },

    /** Suggest edits as `user`: [{ find, replace }], each `find` words that appear once. All or none. */
    suggest(slug, user, edits) {
      const { a, d, can } = live(slug, user, 'suggest');
      if (!Array.isArray(edits) || !edits.length || edits.length > 50) throw new ApiError(400, 'edits must be 1–50 {"find", "replace"}');
      const tr = new Transform(d.value), before = new Set(suggestions(d.value).map((s) => s.id));
      const had = localImages(d.value);
      edits.forEach((e, i) => {
        if (typeof e?.find !== 'string' || !e.find || typeof e.replace !== 'string') throw new ApiError(400, `edits[${i}] needs "find" (words in the document) and "replace" (Markdown; empty to delete them)`);
        suggestEdit(tr, e, `edits[${i}]`, user);
      });
      if (!can.edit && [...localImages(tr.doc)].some((src) => !had.has(src))) throw new ApiError(403, 'only someone who can edit this document can add an uploaded image');
      if (!onlySuggests(d.value, tr.doc, user)) throw new ApiError(409, 'those edits could not be made as suggestions');
      pages.commit(d, changed(tr), 'api', { by: user });
      const out = listed(d, user).filter((s) => !before.has(s.id));
      pages.release(d);
      return { name: a.slug, version: d.base, suggestions: out };
    },

    /** Accept or reject suggestions by id, or 'all'. Anyone may take their own back. */
    decide(slug, user, ids, decision) {
      if (!['accept', 'reject'].includes(decision)) throw new ApiError(400, 'decision must be accept or reject');
      const { a, d, can } = live(slug, user);
      const waiting = suggestions(d.value);
      const chosen = ids === 'all' ? waiting.map((s) => s.id) : ids;
      if (!Array.isArray(chosen) || !chosen.length) throw new ApiError(ids === 'all' ? 409 : 400, ids === 'all' ? 'no suggestions are waiting' : 'ids must be a list of suggestion ids, or "all"');
      for (const id of chosen) if (!waiting.some((s) => s.id === id)) throw new ApiError(404, `no suggestion ${String(id).slice(0, 60)} is waiting`);
      if (!can.edit && !(decision === 'reject' && chosen.every((id) => idParts(id)?.by === user))) throw new ApiError(403, 'only editors decide other people\'s suggestions');
      const want = new Set(chosen), tr = new Transform(d.value);
      settle(tr, (m) => (want.has(m.attrs.id) ? decision : null));
      pages.commit(d, changed(tr), 'api', { by: user, edits: can.edit });
      const left = suggestions(d.value).length;
      pages.release(d);
      return { name: a.slug, decided: chosen.length, decision, waiting: left };
    },
  };
}

/** Where words are in a document, reading past what is only suggested: [from, to] in one text block. */
function locate(doc, needle, where) {
  const found = [];
  doc.descendants((node, pos) => {
    if (node.marks.some((m) => m.type === M.ins)) return false;
    if (!node.isTextblock) return true;
    let text = '';
    const at = [];
    node.forEach((n, offset) => {
      if (n.marks.some((m) => m.type === M.ins)) return;
      const s = n.isText ? n.text : '\n';
      for (let i = 0; i < s.length; i++) at.push(pos + 1 + offset + i);
      text += s;
    });
    for (let i = text.indexOf(needle); i >= 0; i = text.indexOf(needle, i + 1)) found.push({ from: at[i], to: at[i + needle.length - 1] + 1, whole: needle === text, pos, node });
    return false;
  });
  if (found.length > 1) throw new ApiError(409, `${where}.find appears ${found.length} times: give more of the words around it`);
  return found[0];
}

function suggestEdit(tr, { find, replace }, where, user) {
  const plain = fromMarkdown(find);
  // Agents quote the Markdown they read; the words are the same without it.
  const hit = locate(tr.doc, find, where) ?? locate(tr.doc, plain.childCount === 1 ? plain.textContent : find, where);
  if (!hit) throw new ApiError(404, `${where}.find is not in the document, or runs over more than one paragraph: quote words from one`);
  let { from, to } = hit;
  if (!replace) {
    if (hit.whole && !inTable(tr.doc.resolve(from)) && tr.doc.resolve(hit.pos).parent.type !== N.list_item) suggestDelete(tr, hit.pos, hit.pos + hit.node.nodeSize, user);
    else suggestDelete(tr, from, to, user);
    return;
  }
  // Only what differs, by whole words: "the cat sat" → "the dog sat" suggests one word.
  if (tr.doc.textBetween(from, to) === find) {
    const a = find.split(/(\s+)/), b = replace.split(/(\s+)/);
    let start = 0, end = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    from += a.slice(0, start).join('').length;
    to -= end ? a.slice(-end).join('').length : 0;
    replace = b.slice(start, b.length - end).join('');
  }
  if (from === to && !replace) return;
  let slice = Slice.empty;
  const gap = /^(\s*)([\s\S]*?)(\s*)$/.exec(replace);
  if (hit.node.type === N.code_block || !gap[2]) slice = replace ? new Slice(Fragment.from(schema.text(replace)), 0, 0) : slice;
  else {
    const doc = fromMarkdown(gap[2]), paragraphs = [];
    doc.forEach((n) => paragraphs.push(n));
    const inline = paragraphs[0].type === N.paragraph;
    const text = (s) => (s ? Fragment.from(schema.text(s)) : Fragment.empty);
    if (inline && paragraphs.length === 1) slice = new Slice(text(gap[1].replace(/\s+/g, ' ')).append(paragraphs[0].content).append(text(gap[3].replace(/\s+/g, ' '))), 0, 0);
    // "\n\nMore" starts a paragraph of its own.
    else slice = new Slice(doc.content, 0, 0);
    if (inline && /\n\s*\n/.test(gap[1]) && paragraphs.every((p) => p.type === N.paragraph)) slice = new Slice(Fragment.from(N.paragraph.create()).append(doc.content), 0, 0);
  }
  suggestReplace(tr, from, to, slice, user);
}
