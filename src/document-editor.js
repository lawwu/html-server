// The editor of a document, for the browser: what is typed, shown and suggested. The page
// around it (public/document.js) owns the connection, the comments and the menus. Built with
// ProseMirror into public/document-editor.js by scripts/build-document-editor.js.
import { collab, getVersion, receiveTransaction, sendableSteps } from 'prosemirror-collab';
import { baseKeymap, chainCommands, exitCode, lift, setBlockType, toggleMark, wrapIn } from 'prosemirror-commands';
import { history, redo, undo } from 'prosemirror-history';
import { InputRule, inputRules, textblockTypeInputRule, wrappingInputRule } from 'prosemirror-inputrules';
import { keymap } from 'prosemirror-keymap';
import { Node, Slice } from 'prosemirror-model';
import { liftListItem, sinkListItem, splitListItem, wrapInList } from 'prosemirror-schema-list';
import { EditorState, NodeSelection, Plugin, PluginKey, Selection, TextSelection } from 'prosemirror-state';
import { addColumnAfter, addRowAfter, deleteColumn, deleteRow, deleteTable, goToNextCell, isInTable, tableEditing } from 'prosemirror-tables';
import { AddMarkStep, RemoveMarkStep, ReplaceStep, Step } from 'prosemirror-transform';
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import { FORMATS, safeUrl, schema } from './document-schema.js';
import {
  cleaned, idParts, inTable, settle, suggestBlock, suggestBreak, suggestDelete, suggestFormat, suggestReplace, suggestions, withoutSuggestions,
} from './document-suggest.js';

export { safeUrl };
const { nodes: N, marks: M } = schema;
const extras = new PluginKey('extras');
const mac = /Mac|iP(hone|ad|od)/.test(navigator.platform);
/** "Mod-b" as this keyboard writes it. */
export const keyName = (k) => k.split('-').map((p) => ({ Mod: mac ? '⌘' : 'Ctrl', Alt: mac ? '⌥' : 'Alt', Shift: mac ? '⇧' : 'Shift' }[p] ?? p.toUpperCase())).join(mac ? '' : '+');

/** Where a comment's words are: by its mark, or for one made elsewhere by the words themselves. */
function rangesOf(doc, comments) {
  const out = new Map();
  doc.descendants((n, pos) => {
    if (n.isInline) for (const m of n.marks) if (m.type === M.cmt && comments.has(m.attrs.id)) {
      const r = out.get(m.attrs.id);
      if (r) r.to = pos + n.nodeSize; else out.set(m.attrs.id, { from: pos, to: pos + n.nodeSize });
    }
  });
  let text = null, at;
  for (const [id, c] of comments) {
    if (out.has(id) || !c.anchor?.quote) continue;
    if (text == null) {
      text = ''; at = [];
      doc.descendants((n, pos) => {
        if (n.isTextblock && text) { text += '\n'; at.push(pos); }
        if (n.isText) { for (let i = 0; i < n.text.length; i++) at.push(pos + i); text += n.text; }
      });
    }
    const { quote, prefix = '', suffix = '' } = c.anchor;
    let best = -1, score = -1;
    for (let i = text.indexOf(quote); i >= 0; i = text.indexOf(quote, i + 1)) {
      const s = (prefix && text.slice(0, i).endsWith(prefix.slice(-12)) ? 2 : 0) + (suffix && text.startsWith(suffix.slice(0, 12), i + quote.length) ? 2 : 0);
      if (s > score) { best = i; score = s; }
    }
    if (best >= 0) out.set(id, { from: at[best], to: at[best + quote.length - 1] + 1 });
  }
  return out;
}

/**
 * `mount`: where it goes. `changed(what)`: called after anything it shows changes. `send()`:
 * there are changes to send. `image(src)` → a URL for a file of this server's. `hint(text)`:
 * something to tell the person. `ask`: { link(), comment() }, the page's own dialogs.
 */
export function createEditor({ mount, label, changed, send, image, hint, ask }) {
  let user = null, can = { edit: false, suggest: false }, mode = 'viewing', lastKey = '';
  let comments = new Map(), ranges = new Map(), active = null;
  const suggesting = () => mode === 'suggesting';

  // --- suggesting instead of changing ---------------------------------------------------
  const raw = (tr) => tr.setMeta('raw', true);
  /** The same change as a suggestion: each step's old words marked to go, its new ones marked as added. */
  function asSuggestion(tr, state) {
    const out = raw(state.tr);
    let caret = null, dropped = false;
    tr.steps.forEach((step, i) => {
      const back = tr.mapping.slice(0, i).invert();
      const at = (pos, side) => out.mapping.map(back.map(pos, side), side);
      if (step instanceof ReplaceStep && !step.structure) {
        const from = at(step.from, -1), to = Math.max(from, at(step.to, 1)), steps = out.steps.length;
        caret = suggestReplace(out, from, to, step.slice, user);
        if (!step.slice.content.size && lastKey === 'Delete') caret = out.mapping.slice(steps).map(to);
      } else if (step instanceof AddMarkStep || step instanceof RemoveMarkStep) {
        if (FORMATS.includes(step.mark.type.name)) suggestFormat(out, at(step.from, 1), at(step.to, -1), step.mark, step instanceof AddMarkStep, user);
        else if (step.mark.type === M.cmt) out.step(step);
      } else dropped = true;
    });
    if (caret != null) out.setSelection(Selection.near(out.doc.resolve(Math.min(caret, out.doc.content.size)), -1));
    if (dropped) hint('That change can’t be suggested. Switch to Editing to make it.');
    if (tr.storedMarksSet) out.setStoredMarks(tr.storedMarks);
    if (tr.scrolledIntoView) out.scrollIntoView();
    return out;
  }
  function dispatch(tr) {
    const own = !tr.getMeta('raw') && !tr.getMeta('history$') && !tr.getMeta('collab$');
    if (tr.docChanged && own) {
      if (mode === 'viewing') return;
      if (suggesting()) tr = asSuggestion(tr, this.state);
    }
    const next = this.state.apply(tr);
    if (tr.docChanged) ranges = rangesOf(next.doc, comments); // before it is drawn
    this.updateState(next);
    if (tr.docChanged) {
      if (!reader.dom.hidden) refreshReader();
      if (sendableSteps(this.state)) send();
    }
    changed({ doc: tr.docChanged, selection: tr.selectionSet || tr.docChanged || tr.storedMarksSet });
  }
  const suggest = (make) => (state, go) => { if (go) { const tr = raw(state.tr); make(tr); go(tr.scrollIntoView()); } return true; };
  /** A command of its own for Suggesting, and one for Editing. */
  const either = (edit, whenSuggesting) => (state, go, view) => (suggesting() ? whenSuggesting(state, go, view) : edit(state, go, view));
  const caretAt = (tr, pos) => tr.setSelection(Selection.near(tr.doc.resolve(Math.max(0, Math.min(pos, tr.doc.content.size))), -1));

  const enter = suggest((tr) => {
    const { from, to, empty } = tr.selection;
    const steps = tr.steps.length;
    if (!empty) suggestDelete(tr, from, to, user);
    caretAt(tr, suggestBreak(tr, empty ? from : Math.min(tr.mapping.slice(steps).map(to), tr.doc.content.size), user));
  });
  /** Backspace at the start of a block, or Delete at its end: suggest joining it to its neighbour. */
  const join = (dir) => (state, go) => {
    const { $from, empty } = state.selection;
    if (!empty) return false;
    if (!$from.parent.isTextblock || (dir < 0 ? $from.parentOffset : $from.parentOffset < $from.parent.content.size)) return false;
    if (inTable($from)) return true;
    let other = null;
    if (dir < 0) state.doc.nodesBetween(0, $from.before(), (n, pos) => { if (pos < $from.before() && (n.isTextblock || (n.isBlock && n.isAtom) || n.type === N.table)) { other = { n, pos }; return false; } return true; });
    else state.doc.nodesBetween($from.after(), state.doc.content.size, (n, pos) => { if (!other && pos >= $from.after() && (n.isTextblock || (n.isBlock && n.isAtom) || n.type === N.table)) { other = { n, pos }; return false; } return !other; });
    if (!other || !go) return true;
    const tr = raw(state.tr), { n, pos } = other, end = pos + n.nodeSize;
    if (!n.isTextblock) suggestDelete(tr, pos, end, user);
    else {
      suggestDelete(tr, dir < 0 ? end - 1 : $from.pos, dir < 0 ? $from.pos : pos + 1, user);
      caretAt(tr, tr.mapping.map(dir < 0 ? end - 1 : pos + 1));
    }
    go(tr.scrollIntoView());
    return true;
  };
  const cannot = (what) => () => { hint(`${what} can’t be suggested yet. Switch to Editing to change them.`); return true; };

  const breakLine = (state, go) => { if (go) go(state.tr.replaceSelectionWith(N.hard_break.create()).scrollIntoView()); return true; };
  const block = (type, attrs) => either(setBlockType(type, attrs), (state, go) => {
    if (!go) return true;
    const tr = raw(state.tr);
    let refused = false;
    state.doc.nodesBetween(state.selection.from, state.selection.to, (n, pos) => {
      if (n.isTextblock && !suggestBlock(tr, pos, type, attrs, user)) refused = true;
      return !n.isTextblock;
    });
    if (refused) hint('That can’t be suggested here.');
    go(tr.scrollIntoView());
    return true;
  });
  const inList = (state, type) => { const { $from } = state.selection; for (let d = $from.depth; d; d--) if ($from.node(d).type === N.list_item) return !type || $from.node(d - 1).type === type; return false; };
  const list = (type, attrs) => either((state, go, view) => {
    if (inList(state, type)) return liftListItem(N.list_item)(state, go);
    if (!inList(state)) return wrapInList(type, attrs)(state, go);
    const { $from } = state.selection;
    for (let d = $from.depth; d; d--) if ($from.node(d).type === N.list_item) { if (go) go(state.tr.setNodeMarkup($from.before(d - 1), type, attrs)); return true; }
    return !!view;
  }, cannot('Lists'));
  const checklist = either((state, go, view) => {
    if (!inList(state)) { if (!wrapInList(N.bullet_list)(state, go)) return false; return go ? checklist(view.state, go, view) : true; }
    const tr = state.tr;
    state.doc.nodesBetween(state.selection.from, state.selection.to, (n, pos) => { if (n.type === N.list_item) tr.setNodeAttribute(pos, 'checked', n.attrs.checked == null ? false : null); });
    if (go) go(tr);
    return true;
  }, cannot('Checklists'));
  const quote = either((state, go) => {
    const { $from } = state.selection;
    for (let d = $from.depth; d; d--) if ($from.node(d).type === N.blockquote) return lift(state, go);
    return wrapIn(N.blockquote)(state, go);
  }, cannot('Quotes'));
  const tables = (cmd) => either(cmd, cannot('Tables'));
  const newTable = either((state, go) => {
    const cell = (type) => type.create(null, N.paragraph.create());
    const row = (type) => N.table_row.create(null, [cell(type), cell(type), cell(type)]);
    if (inTable(state.selection.$from)) return false;
    if (go) {
      const tr = state.tr.replaceSelectionWith(N.table.create(null, [row(N.table_header), row(N.table_cell), row(N.table_cell)]));
      go(tr.setSelection(TextSelection.near(tr.doc.resolve(tr.mapping.map(state.selection.from, -1) + 1))).scrollIntoView());
    }
    return true;
  }, cannot('Tables'));
  const rule = (state, go) => { if (go) go(state.tr.replaceSelectionWith(N.horizontal_rule.create()).scrollIntoView()); return true; };

  const COMMANDS = {
    undo, redo, strong: toggleMark(M.strong), em: toggleMark(M.em), strike: toggleMark(M.strike), code: toggleMark(M.code), highlight: toggleMark(M.highlight),
    paragraph: block(N.paragraph), h1: block(N.heading, { level: 1 }), h2: block(N.heading, { level: 2 }), h3: block(N.heading, { level: 3 }), h4: block(N.heading, { level: 4 }),
    codeblock: either(setBlockType(N.code_block), cannot('Code blocks')), bullets: list(N.bullet_list), numbers: list(N.ordered_list), checklist, quote,
    table: newTable, rowAfter: tables(addRowAfter), columnAfter: tables(addColumnAfter), deleteRow: tables(deleteRow), deleteColumn: tables(deleteColumn), deleteTable: tables(deleteTable), rule,
  };

  const keys = {
    'Mod-z': undo, 'Shift-Mod-z': redo, 'Mod-y': redo, 'Mod-b': COMMANDS.strong, 'Mod-i': COMMANDS.em, 'Mod-Shift-x': COMMANDS.strike, 'Mod-e': COMMANDS.code, 'Mod-Shift-h': COMMANDS.highlight,
    'Mod-k': () => { ask.link(); return true; }, 'Mod-Alt-m': () => { ask.comment(); return true; },
    'Mod-Alt-0': COMMANDS.paragraph, 'Mod-Alt-1': COMMANDS.h1, 'Mod-Alt-2': COMMANDS.h2, 'Mod-Alt-3': COMMANDS.h3, 'Mod-Alt-4': COMMANDS.h4,
    'Mod-Shift-7': COMMANDS.numbers, 'Mod-Shift-8': COMMANDS.bullets, 'Mod-Shift-9': COMMANDS.checklist,
    'Shift-Enter': chainCommands((s, go) => (s.selection.$from.parent.type === N.code_block ? exitCode(s, go) : false), breakLine),
    Enter: either(chainCommands((s, go) => (inTable(s.selection.$from) ? breakLine(s, go) : false), (s, go) => {
      const { $from } = s.selection;
      for (let d = $from.depth; d; d--) if ($from.node(d).type === N.list_item) return splitListItem(N.list_item, { checked: $from.node(d).attrs.checked == null ? null : false })(s, go);
      return false;
    }), enter),
    Backspace: (s, go) => (suggesting() ? join(-1)(s, go) : false), Delete: (s, go) => (suggesting() ? join(1)(s, go) : false),
    'Mod-Backspace': (s, go) => (suggesting() ? join(-1)(s, go) : false),
    Tab: (s, go, v) => {
      if (inTable(s.selection.$from)) {
        if (goToNextCell(1)(s, go)) return true;
        if (suggesting()) return true;
        addRowAfter(s, go); return goToNextCell(1)(v.state, go);
      }
      return inList(s) ? either((a, b) => sinkListItem(N.list_item)(a, b) || true, cannot('Lists'))(s, go) : false;
    },
    'Shift-Tab': (s, go) => (inTable(s.selection.$from) ? goToNextCell(-1)(s, go) || true : inList(s) ? either((a, b) => liftListItem(N.list_item)(a, b), cannot('Lists'))(s, go) : false),
  };

  const rules = inputRules({ rules: [
    textblockTypeInputRule(/^(#{1,6})\s$/, N.heading, (m) => ({ level: m[1].length })),
    textblockTypeInputRule(/^```([\w-]*)\s$/, N.code_block, (m) => ({ lang: m[1] })),
    wrappingInputRule(/^\s*([-+*])\s$/, N.bullet_list),
    wrappingInputRule(/^(\d+)\.\s$/, N.ordered_list, (m) => ({ start: Number(m[1]) }), (m, node) => node.childCount + node.attrs.start === Number(m[1])),
    wrappingInputRule(/^\s*>\s$/, N.blockquote),
    new InputRule(/^\[([ x]?)\]\s$/, (state, m, from, to) => {
      const $from = state.doc.resolve(from), d = $from.depth - 1;
      return d > 0 && $from.node(d).type === N.list_item ? state.tr.delete(from, to).setNodeAttribute($from.before(d), 'checked', m[1] === 'x') : null;
    }),
    new InputRule(/^---$/, (state, _, from) => {
      const $from = state.doc.resolve(from);
      return $from.depth === 1 ? state.tr.replaceWith($from.before(), $from.after(), [N.horizontal_rule.create(), N.paragraph.create()]) : null;
    }),
  ] });
  const typing = rules.props.handleTextInput;
  rules.props.handleTextInput = function handleTextInput(...args) { return suggesting() ? false : typing.apply(this, args); };

  // --- what is drawn over the text ------------------------------------------------------
  const carets = new Map(); // room id -> { from, to, name, color, moved }: its name shows each time it moves
  let moves = 0;
  function drawn(state) {
    const out = [];
    for (const [id, r] of ranges) if (r.to > r.from) out.push(Decoration.inline(r.from, r.to, { class: `cmt${active === `c${id}` ? ' active' : ''}`, 'data-comment': String(id) }));
    const { draft } = extras.getState(state);
    if (draft) out.push(Decoration.inline(draft.from, draft.to, { class: 'cmt active' }));
    const size = state.doc.content.size;
    for (const [id, c] of carets) {
      const [from, to] = [Math.min(c.from, size), Math.min(c.to, size)];
      if (from !== to) out.push(Decoration.inline(Math.min(from, to), Math.max(from, to), { style: `background:color-mix(in srgb, ${c.color} 22%, transparent)` }));
      out.push(Decoration.widget(to, () => {
        const el = document.createElement('span');
        el.className = 'peer-caret'; el.style.setProperty('--who', c.color);
        el.append(Object.assign(document.createElement('span'), { textContent: c.name }));
        return el;
      }, { key: `${id}:${c.moved}`, side: 10, ignoreSelection: true }));
    }
    const { doc } = state;
    if (doc.childCount === 1 && doc.firstChild.type === N.paragraph && !doc.firstChild.content.size) out.push(Decoration.node(0, doc.firstChild.nodeSize, { class: 'empty', 'data-hint': 'Start writing. Type # and a space for a heading.' }));
    return DecorationSet.create(doc, out);
  }
  const extra = new Plugin({
    key: extras,
    state: {
      init: () => ({ draft: null }),
      apply(tr, value) {
        const set = tr.getMeta(extras);
        for (const c of tr.docChanged ? carets.values() : []) { c.from = tr.mapping.map(c.from); c.to = tr.mapping.map(c.to); }
        if (set) return { ...value, ...set };
        const d = value.draft;
        return tr.docChanged && d ? { draft: { from: tr.mapping.map(d.from, 1), to: tr.mapping.map(d.to, -1) } } : value;
      },
    },
    props: { decorations: drawn },
  });

  // An image of this server's is fetched as whoever is reading: a private one has no address of its own.
  const imageView = (node) => {
    const dom = document.createElement('img');
    dom.alt = node.attrs.alt; dom.referrerPolicy = 'no-referrer';
    if (node.attrs.title) dom.title = node.attrs.title;
    if (/^https?:/i.test(node.attrs.src)) dom.src = node.attrs.src;
    else image(node.attrs.src).then((url) => { dom.src = url; }, () => { dom.classList.add('missing'); });
    return { dom };
  };
  const shared = {
    nodeViews: { image: imageView },
    attributes: { class: 'doc-text', role: 'textbox', 'aria-multiline': 'true', 'aria-label': label },
    handleClickOn(v, pos, node, nodePos, event) {
      const link = event.target.closest?.('a[href]');
      if (link && (v === reader || event.metaKey || event.ctrlKey)) { const url = safeUrl(link.getAttribute('href')); if (url) window.open(url, '_blank', 'noopener'); return true; }
      return false;
    },
  };

  const empty = () => N.doc.create(null, N.paragraph.create());
  const fresh = (doc, version = 0) => EditorState.create({ doc, plugins: [
    rules, keymap(keys), keymap(baseKeymap), history(), collab({ version, clientID: Math.random().toString(36).slice(2) + Date.now().toString(36) }), tableEditing(), extra,
  ] });
  const view = new EditorView(mount, {
    ...shared, state: fresh(empty()), dispatchTransaction: dispatch, editable: () => mode !== 'viewing',
    handleDOMEvents: {
      keydown: (_, e) => { lastKey = e.key; return false; },
      mousedown(v, e) {
        const li = e.target.closest?.('li.task');
        if (!li || e.clientX > li.getBoundingClientRect().left) return false;
        if (mode !== 'editing') { if (suggesting()) hint('Checking a box can’t be suggested. Switch to Editing to do it.'); return true; }
        const $pos = v.state.doc.resolve(v.posAtDOM(li, 0));
        for (let d = $pos.depth; d; d--) if ($pos.node(d).type === N.list_item) { v.dispatch(v.state.tr.setNodeAttribute($pos.before(d), 'checked', !$pos.node(d).attrs.checked)); break; }
        e.preventDefault();
        return true;
      },
    },
    transformPasted: (slice) => new Slice(cleaned(slice.content), slice.openStart, slice.openEnd),
    clipboardTextSerializer: (slice) => slice.content.textBetween(0, slice.content.size, '\n\n', (n) => n.type.spec.leafText?.(n) ?? ''),
  });
  // Viewing: the text as it is without suggestions, in a view of its own that nothing edits.
  const reader = new EditorView(mount, { ...shared, state: EditorState.create({ doc: empty() }), editable: () => false, attributes: { class: 'doc-text', 'aria-label': label } });
  reader.dom.hidden = true;
  const showReader = (doc) => reader.updateState(EditorState.create({ doc, plugins: [new Plugin({ props: { decorations: (s) => DecorationSet.create(s.doc, [...rangesOf(s.doc, comments)].map(([id, r]) => Decoration.inline(r.from, r.to, { class: `cmt${active === `c${id}` ? ' active' : ''}`, 'data-comment': String(id) }))) } })] }));
  let refreshing = false;
  function refreshReader() {
    if (refreshing || !can.suggest) return;
    refreshing = true;
    requestAnimationFrame(() => { refreshing = false; if (!reader.dom.hidden) showReader(withoutSuggestions(view.state.doc)); });
  }
  const shown = () => (reader.dom.hidden ? view : reader);
  const redraw = () => { view.dispatch(raw(view.state.tr)); if (!reader.dom.hidden) showReader(reader.state.doc); };

  const markActive = (type) => {
    const { from, to, empty: none, $from } = view.state.selection;
    return none ? !!type.isInSet(view.state.storedMarks || $from.marks()) : view.state.doc.rangeHasMark(from, to, type);
  };

  return {
    /** Start from the server's document. */
    reset(msg) {
      ({ user, can } = msg);
      const doc = Node.fromJSON(schema, msg.doc);
      ranges = rangesOf(doc, comments);
      view.updateState(fresh(doc, msg.rev));
      if (!reader.dom.hidden) refreshReader();
      changed({ doc: true, selection: true });
    },
    /** A reader's: the text, without the rest. */
    read(doc) { can = { edit: false, suggest: false }; showReader(Node.fromJSON(schema, doc)); changed({ doc: true, selection: true }); },
    receive(steps, clients) { view.dispatch(receiveTransaction(view.state, steps.map((s) => Step.fromJSON(schema, s)), clients, { mapSelectionBackward: true })); },
    /** What the server hasn't confirmed: { rev, client, steps }, or null. */
    pending() { const s = sendableSteps(view.state); return s && { rev: s.version, client: s.clientID, steps: s.steps.map((x) => x.toJSON()) }; },
    /** The words typed in changes the server hasn't confirmed. */
    pendingText() { return (sendableSteps(view.state)?.steps ?? []).map((s) => (s instanceof ReplaceStep ? s.slice.content.textBetween(0, s.slice.content.size, '\n', '') : '')).join(''); },
    get rev() { return getVersion(view.state); },
    get mode() { return mode; },
    setMode(next) {
      mode = next;
      const reading = next === 'viewing';
      view.dom.hidden = reading; reader.dom.hidden = !reading;
      if (reading) refreshReader();
      view.setProps({ editable: () => !reading });
      changed({ doc: true, selection: true });
    },
    focus() { view.focus(); },
    run(name) { const ok = COMMANDS[name](view.state, view.dispatch.bind(view), view); view.focus(); return ok; },
    /** What the toolbar shows as on. */
    state() {
      const { $from } = view.state.selection, on = {};
      for (const name of ['strong', 'em', 'strike', 'code', 'highlight', 'link']) on[name] = markActive(M[name]);
      const { type, attrs } = $from.parent;
      return {
        ...on, block: type === N.heading ? `h${Math.min(4, attrs.level)}` : type === N.code_block ? 'codeblock' : 'paragraph',
        bullets: inList(view.state, N.bullet_list), numbers: inList(view.state, N.ordered_list), table: isInTable(view.state),
        canUndo: undo(view.state), canRedo: redo(view.state), selected: !view.state.selection.empty,
      };
    },
    link() { const { $from, from, to } = view.state.selection; let href = ''; const m = M.link.isInSet($from.marks()) || M.link.isInSet($from.nodeAfter?.marks ?? []); if (m) ({ href } = m.attrs); return { href, text: view.state.doc.textBetween(from, to, ' ') }; },
    setLink(href, text) {
      let { from, to } = view.state.selection;
      const { $from, empty: none } = view.state.selection;
      let { tr } = view.state;
      const here = none && (M.link.isInSet($from.marks()) || M.link.isInSet($from.nodeAfter?.marks ?? []));
      if (here) { // the whole of the link the caret is in
        $from.parent.forEach((n, off) => { const a = $from.start() + off; if (here.isInSet(n.marks) && a <= from && a + n.nodeSize >= from) { [from, to] = [Math.min(from, a), Math.max(to, a + n.nodeSize)]; } });
      } else if (none && href) { tr = tr.insert(from, schema.text(text || href, [M.link.create({ href })])); view.dispatch(tr); view.focus(); return; }
      view.dispatch(href ? tr.addMark(from, to, M.link.create({ href })) : tr.removeMark(from, to, M.link));
      view.focus();
    },
    insertImage(src, alt) { view.dispatch(view.state.tr.replaceSelectionWith(N.image.create({ src, alt })).scrollIntoView()); view.focus(); },

    title() { let t = ''; shown().state.doc.descendants((n) => { if (!t && n.type === N.heading) t = n.textContent; return !t && !n.isTextblock; }); return t; },
    headings() { const out = []; shown().state.doc.forEach((n, pos) => { if (n.type === N.heading && n.textContent.trim()) out.push({ level: n.attrs.level, text: n.textContent, pos }); }); return out; },
    words() { const { doc } = shown().state; return (doc.textBetween(0, doc.content.size, ' ', ' ').match(/[\p{L}\p{N}][\p{L}\p{N}'’.-]*/gu) ?? []).length; },
    show(pos) { const dom = shown().nodeDOM(pos); (dom?.nodeType === 1 ? dom : dom?.parentElement)?.scrollIntoView({ block: 'center', behavior: 'smooth' }); },

    suggestions: () => (mode === 'viewing' || !can.suggest ? [] : suggestions(view.state.doc)),
    whose: idParts,
    decide(ids, decision) {
      const want = new Set(ids), tr = raw(view.state.tr);
      settle(tr, (m) => (want.has(m.attrs.id) ? decision : null));
      if (tr.docChanged) view.dispatch(tr);
    },

    setComments(list) { comments = new Map(list.map((c) => [c.id, c])); ranges = rangesOf(view.state.doc, comments); redraw(); },
    /** Where comments are: id -> { from, to }. */
    comments: () => (reader.dom.hidden ? ranges : rangesOf(reader.state.doc, comments)),
    setActive(id) { if (active !== id) { active = id; redraw(); } },
    /** Hold the selected words for a comment being written; gives how to find them again. */
    draftComment() {
      const v = shown(), { from, to, empty: none } = v.state.selection;
      if (none || v.state.selection instanceof NodeSelection) return null;
      const { doc } = v.state, text = (a, b) => doc.textBetween(Math.max(0, a), Math.min(doc.content.size, b), '\n', '');
      if (!text(from, to).trim()) return null;
      if (v === view) view.dispatch(raw(view.state.tr.setMeta(extras, { draft: { from, to } })));
      return { from, quote: text(from, to).slice(0, 1000), prefix: text(from - 40, from).slice(-40), suffix: text(to, to + 40).slice(0, 40) };
    },
    draftAt: () => extras.getState(view.state).draft?.from ?? null,
    /** The comment was posted (or, with no id, given up). */
    endDraft(id) {
      const { draft } = extras.getState(view.state);
      const tr = raw(view.state.tr.setMeta(extras, { draft: null }));
      if (id && draft && draft.to > draft.from && can.suggest) tr.addMark(draft.from, draft.to, M.cmt.create({ id })).setMeta('addToHistory', false);
      view.dispatch(tr);
    },

    /** Where the caret is, in the document as the others have it: before what is still to be sent. */
    caret() {
      if (mode === 'viewing' || !view.hasFocus()) return null;
      const steps = sendableSteps(view.state)?.steps ?? [], back = (pos) => steps.reduceRight((p, s) => s.getMap().invert().map(p), pos);
      const { anchor, head } = view.state.selection;
      return { a: back(anchor), h: back(head) };
    },
    setCaret(id, c) { if (c) carets.set(id, { ...c, moved: ++moves }); else carets.delete(id); redraw(); },
    clearCarets() { carets.clear(); redraw(); },
    /** How far down the page a place in the text is, in pixels of the window. */
    top(pos) { const v = shown(); try { return v.coordsAtPos(Math.min(pos, v.state.doc.content.size)).top; } catch { return 0; } },
    get dom() { return shown().dom; },
    selectionTop() { const v = shown(); return v.state.selection.empty ? null : v.coordsAtPos(v.state.selection.from).top; },
  };
}
