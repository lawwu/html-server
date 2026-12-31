// Injected into an HTML page shown inside the site's frame (/pages/<name>?embed=1), so the
// page acts as if it had the tab to itself. It runs sandboxed, in an origin of its own, so
// neither its key presses nor its links reach the tab around it by themselves:
// - ⌘K or Ctrl+K opens the site's search (public/search.js), as on every other page,
//   unless the page uses those keys itself;
// - a link the page follows (no target, or _self, _parent or _top) opens in the tab, so the
//   address, the title bar and the sidebar move with it, instead of the next page loading
//   inside this one's frame. The frame checks the click was the viewer's (pages.js FRAME_SCRIPT).
// Links to a place on the page (#section) are public/in-page-links.js's; modified clicks,
// links to a new window, downloads and other kinds of link (mailto:) are the browser's.
(() => {
  const tell = (type, data) => parent.postMessage({ htmlServer: type, ...data }, '*');
  // The toolbar asks the current document each time, including after a version switch.
  addEventListener('message', (e) => {
    if (e.source !== parent) return;
    if (e.data?.htmlServer === 'read-view') {
      const spec = document.querySelector('meta[name="html-server-view"]')?.content.trim();
      e.ports[0]?.postMessage({ spec, hash: location.hash, search: location.search });
    } else if (e.data?.htmlServer === 'set-view') {
      const { hash } = e.data;
      if (typeof hash !== 'string' || hash === location.hash || !/^(?:#|$)/.test(hash) || hash.length > 2048) return;
      // A real move to it, so :target styles and hashchange listeners follow, without a
      // Back entry of its own: the tab around has that. (Without a "#" it would reload.)
      location.replace(location.href.split('#')[0] + (hash || '#'));
      let id = location.hash.slice(1);
      try { id = decodeURIComponent(id); } catch { /* as written */ }
      if (id) document.getElementById(id)?.scrollIntoView();
    }
  });
  // The page's #place (its tab, slide or section) and ?query go in the tab's address, so that
  // can be copied. After a moment: a page may set it all the while something is dragged.
  let moved = 0;
  const place = () => { clearTimeout(moved); moved = setTimeout(() => tell('place', { hash: location.hash, search: location.search }), 50); };
  addEventListener('hashchange', place);
  addEventListener('popstate', place);
  addEventListener('html-server-address', place); // public/in-page-history.js
  addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.key !== 'k' || !(e.metaKey || e.ctrlKey)) return;
    e.preventDefault();
    tell('search');
  });
  addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    const a = e.target.closest?.('a[href], area[href]');
    if (typeof a?.href !== 'string' || a.hasAttribute('download') || a.getAttribute('href').startsWith('#')) return; // (an SVG link's href isn't a string)
    const target = (a.target || document.querySelector('base[target]')?.target || '').toLowerCase();
    if (target && !['_self', '_parent', '_top'].includes(target)) return;
    let url;
    try { url = new URL(a.href); } catch { return; }
    // A relative link inside a published site stays in its frame. Its file URL
    // identifies one snapshot; the tab keeps the page’s shareable address.
    if ((!target || target === '_self') && url.origin === new URL(document.baseURI).origin && url.pathname.startsWith('/_bundle/')) return;
    // This page again (href="" or "?embed=1") reloads in the frame, as it always did.
    if (!/^https?:$/.test(url.protocol) || url.href.split('#')[0] === location.href.split('#')[0]) return;
    e.preventDefault();
    tell('go', { href: url.href });
  });
})();

// Comments on particular words. The page around this one keeps the comments; this page
// only tells it what the reader selected, and marks the words comments point at:
// - a selection is sent as { quote, prefix, suffix }: the text, and a little from either
//   side of it, which tells one occurrence from another;
// - 'quotes' from the page around is the list to mark, 'show-quote' one to scroll to. A
//   click on marked words tells the page around which comment that is.
// Words are marked with the CSS Custom Highlight API, so the page's own elements are never
// touched; a browser without it still sends selections.
(() => {
  const tell = (type, data) => parent.postMessage({ htmlServer: type, ...data }, '*');
  const CONTEXT = 32, QUOTE_MAX = 1000, TEXT_MAX = 4_000_000;
  const squash = (s) => String(s ?? '').replace(/\s+/g, ' ');
  let index = null; // the page's text, whitespace runs as one space: { text, nodes, starts, raw }
  const invalidate = () => { index = null; };
  /** Every text node a reader sees, joined; `raw[i]` is where character i of `text` is in that join. */
  function build() {
    const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode: (n) => (n.parentElement?.closest('script, style, noscript, template, textarea') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    const nodes = [], starts = [], raw = [];
    let text = '', total = 0, space = true;
    for (let n = walker.nextNode(); n && total < TEXT_MAX; n = walker.nextNode()) {
      nodes.push(n); starts.push(total);
      const v = n.nodeValue;
      for (let i = 0; i < v.length; i++) {
        const blank = /\s/.test(v[i]);
        if (!(blank && space)) { text += blank ? ' ' : v[i]; raw.push(total + i); }
        space = blank;
      }
      total += v.length;
    }
    raw.push(total);
    return { text, nodes, starts, raw };
  }
  const page = () => (index ??= build());
  /** A place in the joined text as (text node, offset). */
  function at(rawOffset, end) {
    const { nodes, starts } = page();
    let lo = 0, hi = nodes.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= rawOffset) lo = mid; else hi = mid - 1; }
    // The end of a range belongs to the node the text ends in, not the start of the next.
    if (end && lo > 0 && starts[lo] === rawOffset) lo -= 1;
    return [nodes[lo], Math.min(rawOffset - starts[lo], nodes[lo].nodeValue.length)];
  }
  /** Where a place in the document (a range's start or end) is in the squashed text. */
  function squashed(node, offset) {
    const { nodes, starts, raw } = page();
    const total = raw[raw.length - 1];
    let target, i = node.nodeType === Node.TEXT_NODE ? nodes.indexOf(node) : -1;
    if (i !== -1) target = starts[i] + offset;
    else {
      // Between elements (or in text that isn't shown): the first text at or after it.
      const probe = document.createRange();
      probe.setStart(node, offset); probe.collapse(true);
      let lo = 0, hi = nodes.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (probe.comparePoint(nodes[mid], 0) >= 0) hi = mid; else lo = mid + 1; }
      target = lo < nodes.length ? starts[lo] : total;
    }
    let lo = 0, hi = raw.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (raw[mid] < target) lo = mid + 1; else hi = mid; }
    return lo;
  }
  /** The range of the page an anchor points at, or null when its words aren't here (any more). */
  function locate(anchor) {
    const quote = squash(anchor?.quote).trim();
    if (!quote) return null;
    const { text, raw } = page();
    const prefix = squash(anchor.prefix), suffix = squash(anchor.suffix);
    let best = -1, bestScore = -1;
    for (let i = text.indexOf(quote); i !== -1 && bestScore < 2; i = text.indexOf(quote, i + 1)) {
      const score = (prefix && text.slice(0, i).endsWith(prefix.trimStart()) ? 1 : 0) + (suffix && text.slice(i + quote.length).startsWith(suffix.trimEnd()) ? 1 : 0);
      if (score > bestScore) { best = i; bestScore = score; }
    }
    if (best === -1) return null;
    const range = document.createRange();
    range.setStart(...at(raw[best]));
    range.setEnd(...at(raw[best + quote.length - 1] + 1, true));
    return range;
  }

  // What the reader selected, a moment after they stop.
  let timer = 0, sent = '';
  document.addEventListener('selectionchange', () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      const sel = getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) { sent = ''; return; }
      const range = sel.getRangeAt(0);
      invalidate(); // the page may have changed since the last look
      const a = squashed(range.startContainer, range.startOffset), b = squashed(range.endContainer, range.endOffset);
      if (b <= a) return;
      const { text } = page();
      const lead = text.slice(a, b).length - text.slice(a, b).trimStart().length;
      const start = a + lead, quote = text.slice(start, Math.min(b, start + QUOTE_MAX)).trimEnd();
      if (!quote || quote === sent) return;
      sent = quote;
      tell('selection', { quote, prefix: text.slice(Math.max(0, start - CONTEXT), start), suffix: text.slice(start + quote.length, start + quote.length + CONTEXT) });
    }, 250);
  });

  // Marking what comments point at.
  const can = typeof Highlight === 'function' && !!CSS.highlights;
  let marks = []; // { id, range }
  function style() {
    if (document.querySelector('style[data-html-server-quotes]')) return;
    const s = document.createElement('style');
    s.dataset.htmlServerQuotes = '';
    s.textContent = '::highlight(html-server-quote){background-color:#ffe9a8;color:#1b1b1b}::highlight(html-server-quote-shown){background-color:#ffb84d;color:#1b1b1b}';
    (document.head ?? document.documentElement).append(s);
  }
  function mark(list) {
    invalidate();
    marks = [];
    for (const q of Array.isArray(list) ? list.slice(0, 500) : []) {
      const range = locate(q);
      if (range) marks.push({ id: q.id, range });
    }
    if (can) { style(); CSS.highlights.set('html-server-quote', new Highlight(...marks.map((m) => m.range))); }
    tell('quotes-found', { ids: marks.map((m) => m.id) });
  }
  let fade = 0;
  function show(anchor) {
    invalidate();
    const range = marks.find((m) => m.id === anchor?.id)?.range ?? locate(anchor);
    if (!range) return tell('quote-missing', { id: anchor?.id });
    const el = range.startContainer.parentElement;
    el?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    if (!can) return;
    style();
    CSS.highlights.set('html-server-quote-shown', new Highlight(range));
    clearTimeout(fade);
    fade = setTimeout(() => CSS.highlights.delete('html-server-quote-shown'), 2500);
  }
  addEventListener('message', (e) => {
    if (e.source !== parent) return;
    if (e.data?.htmlServer === 'quotes') mark(e.data.list);
    else if (e.data?.htmlServer === 'show-quote') show(e.data.anchor);
  });
  addEventListener('click', (e) => {
    if (!marks.length || !getSelection()?.isCollapsed || e.target.closest?.('a[href], button, input, textarea, select, summary, label')) return;
    const p = document.caretPositionFromPoint?.(e.clientX, e.clientY);
    const [node, offset] = p ? [p.offsetNode, p.offset] : (() => { const r = document.caretRangeFromPoint?.(e.clientX, e.clientY); return r ? [r.startContainer, r.startOffset] : []; })();
    if (!node) return;
    const hit = marks.find((m) => { try { return m.range.isPointInRange(node, offset); } catch { return false; } });
    if (hit) tell('quote-click', { id: hit.id });
  });
  tell('quotes-ready');
})();
