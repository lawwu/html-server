// Page delivery owns the composition and privacy boundary of a displayed page.
// Input supplies viewer lookup and display preferences, never req/res.
// Output is explicitly a trusted site page, a sandboxed artifact, or a redirect.
import { fileText } from './files.js';
import { freshnessStrip } from '../public/freshness.js';
import { isInstruction, MAX_INLINE_BYTES, TOC_MIN_HEADINGS } from './config.js';
import { ACTIVE } from './lifecycle.js';
import { isDocument } from './live-documents.js';
import { isSheet } from './live-sheets.js';
import { barPage, diffPage, documentPage, exampleFramePage, historyPage, htmlFramePage, isStaticSite, notePage, remixPrompt, runPage, sheetPage } from './pages.js';
import { exampleHtml, examples } from './examples.js';
import { evidenceScript } from './evidence.js';
import { viewDeclaration } from './page-markup.js';
import { ASSET_RE, assetName, pageHref, parseFrontmatter, publishedRoot, renderMarkdown, safeDecode } from './markdown.js';
import { bundleInfo, concept, frontmatter } from './okf.js';
import { encodePath, isPagePath, pageUrl, parentPath } from './paths.js';
import { isNote, isNotebook, parseNotebook, renderNotebook } from './notebook.js';
import { asksViewer, keepsData, keepsRoom, noteHeader } from './store.js';
import { ApiError, decodeEntities, escapeHtml, extractText, metaContent } from './text.js';
import { typedContent } from './types.js';

export class PageDelivery {
  #store; #origin; #query; #document; #fromSite; #viewerId; #visit; #theme; #sidebar; #sso; #search; #password; #via = null;

  constructor(store, { origin, query = '', document = false, fromSite = false, viewer = null, visit = null, theme, sidebar, sso = false, password } = {}) {
    this.#password = password;
    this.#store = store;
    this.#origin = origin;
    this.#query = new URLSearchParams(query);
    this.#search = query ? (String(query).startsWith('?') ? String(query) : `?${query}`) : '';
    this.#document = document;
    this.#fromSite = fromSite;
    this.#viewerId = viewer;
    this.#visit = visit;
    this.#theme = theme;
    this.#sidebar = sidebar;
    this.#sso = sso;
  }

  named(slug) {
    if (!isPagePath(slug)) throw new ApiError(404, 'no such page');
    if (!this.#store.find(slug, { exact: true })) {
      try {
        this.#store.folder(slug, this.#viewer());
        return { kind: 'redirect', location: `/${encodePath(slug)}/${this.#search}` };
      } catch (e) { if (e.status !== 404) throw e; }
    }
    const a = this.#store.readable(slug, this.#viewer());
    const old = this.#store.oldAddress(slug);
    if (old?.artifact_id === a.id && a.state === ACTIVE) {
      return { kind: 'redirect', location: pageUrl(a.slug) + this.#search, noStore: true };
    }
    // Resolve addresses and authorize the page before parsing its version. Old
    // addresses and folders keep the original query through their redirect.
    // A document or a sheet opens in its editor, which shows each reader what they may do. An old version,
    // and a page asked for by anything but a tab, is the page that version makes.
    const editor = !this.#tab() || this.#query.has('v') || isStaticSite() ? null : isDocument(a) ? documentPage : isSheet(a) ? sheetPage : null;
    if (!editor && this.#wantsFrame() && a.state === ACTIVE && !isNote(a.slug)) return this.#frame(a);
    if (!editor && this.#wantsBar() && a.state === ACTIVE && !isNote(a.slug)) return this.#bar(a);
    const instruction = this.#tab() && a.state === ACTIVE && isInstruction(a.kind);
    // Count the version readers actually see. Raw files and explicit links keep their own version selection.
    const version = this.#int('v') ?? (instruction && a.kind === 'skill' ? this.#store.skills.status(a).promoted_version : null);
    const r = this.#store.render(slug, version, this.#viewer(), this.#preview() ? null : this.#visit);
    if (instruction) {
      const body = runPage(a.slug, { title: a.title, explorer: this.#store.explorer(this.#viewer()) });
      return this.#opened({ kind: 'site', body: this.#richLink(body, a, r.version.n, r.version.source) }, a);
    }
    if (editor) {
      const body = editor(a.slug, { title: a.title, description: a.description });
      return this.#opened({ kind: 'site', body: this.#richLink(body, a, r.version.n, r.version.source).toString('utf8') }, a);
    }
    const path = encodePath(r.page.slug);
    // The trusted shell learns which bridge to attach from the authorized
    // response, never from a message or markup supplied by a frame.
    const srcdoc = this.#query.has('srcdoc') && !isNote(a.slug);
    const bridge = srcdoc && this.#query.get('embed') === '1' && !this.#preview() ? live(r.version.source) : null;
    let body = this.#decorate(r, { current: `/pages/${path}`, history: `/history/${path}` }, slug, bridge);
    if (srcdoc) {
      // An about:srcdoc frame loses location.search. Keep gallery thumbnails
      // distinct from full renders and interactive comparisons for page types.
      const html = body.toString('utf8');
      const thumbnail = this.#preview() && !this.#query.has('compare');
      body = Buffer.from(afterBundleBase(thumbnail ? inHead(html, '<meta name="html-server-thumbnail">') : html));
    }
    const result = this.#artifact(this.#richLink(body, a, r.version.n, r.version.source));
    if (bridge?.data) result.bridge = bridge.room ? 'room' : 'data';
    return this.#opened(result, a);
  }

  shared(share) {
    // Viewer identity attributes visits only; the share itself authorizes access.
    let viewer = null;
    try { viewer = this.#viewer(); } catch { /* invalid credentials don't invalidate a share */ }
    const r = this.#store.renderShare(share, this.#int('v'), this.#preview() ? null : this.#visit, viewer, { password: this.#password });
    // Opened by a limited link: the page's files are asked for by that link, never by the page's own.
    this.#via = { page: r.page.id, key: r.via ?? r.page.share_id };
    // A share link may be private, whose history requires signing in.
    return this.#opened(this.#artifact(this.#decorate(r, { current: `/v/${encodeURIComponent(share)}` })), r.page);
  }

  example(file) {
    const body = exampleHtml(file);
    if (!body) throw new ApiError(404, 'no such example');
    if (this.#wantsFrame()) return { kind: 'site', body: exampleFramePage(examples().find((e) => e.slug === file), { explorer: this.#store.explorer(this.#viewer()) }) };
    return this.#artifact(this.#decorate({ body }, {}));
  }

  /**
   * A note as it would read with this source: for the editor's preview, never stored or
   * counted. Just the note (no navigation, backlinks or graph), sandboxed like the page.
   * Only for someone who may save it.
   */
  preview(slug, source) {
    const page = this.#store.editable(slug, this.#viewer());
    if (isNotebook(page.slug) || !isNote(page.slug)) throw new ApiError(400, 'only Markdown notes are edited here');
    return this.#artifact(this.#note(page, this.#store.readVersion(page), { source, chrome: false }));
  }

  history(slug) {
    const a = this.#store.describe(slug, this.#viewer());
    return { kind: 'site', body: historyPage(a, { explorer: this.#store.explorer(this.#viewer()), remix: this.#remix(a, a.made) }) };
  }

  /** The prompt "Make it my own" copies for a page, given how its version was made. Not for a site built as files: it has no server to ask. */
  #remix(page, made, version = page.latest_version) {
    if (isStaticSite() || !this.#origin) return '';
    const bundled = version === page.latest_version ? page.bundled : this.#store.readVersion(page, version).bundled;
    return remixPrompt({ url: new URL(pageUrl(page.slug), this.#origin).href, title: page.title, made, version, bundled });
  }

  changes(slug) {
    const of = this.#query.get('of') || 'text', file = this.#query.get('file');
    const proposal = this.#query.get('proposal');
    const result = this.#store.diff(slug, this.#viewer(), this.#int('from'), this.#int('to'), of === 'visual' || of === 'claims' ? 'files' : of, { file, proposal });
    const path = encodePath(slug);
    const back = this.#query.get('back') ? `/history/${path}` : null;
    if (result.proposed) return this.#artifact(diffPage(result, { back, source: of === 'source' }));
    const query = new URLSearchParams({ of: of === 'claims' ? 'claims' : 'visual', from: result.from, to: result.to });
    for (const key of ['mode', 'viewport', 'show', 'split', 'back']) if (this.#query.has(key)) query.set(key, this.#query.get(key));
    const visual = `/review/${path}?${query}`;
    // The review shell owns the controls. Never render uploaded markup in it.
    if (of === 'visual' || of === 'claims') return { kind: 'redirect', location: visual, noStore: true };
    return this.#artifact(diffPage(result, { back, visual, single: file != null, source: of === 'source' || file != null }));
  }

  // Untrusted source for an owner-only, scriptless srcdoc. No visit, page
  // controls, credentials, data bridge, or access to the owner's other pages.
  proposalPreview(slug, id) {
    const { page, source } = this.#store.maintenance.pending(this.#viewer(), slug, id);
    return isNote(slug) ? this.#note(page, this.#store.readVersion(page), { source, chrome: false }).toString('utf8') : source.toString('utf8');
  }

  // A sandbox has no account credentials. Give it file URLs scoped to
  // the invitation that opened the page. Existing links keep their own keys.
  #renderAccess(page, viewer) {
    const via = this.#via?.page === page.id ? this.#via.key : null;
    if (page.visibility !== 'private') return {
      assetKey: this.#sso || page.visibility === 'team' ? via ?? page.share_id : null, move: true, edit: true,
    };
    if (via) return { assetKey: via, move: false, edit: false };
    const { read, grantId, move, edit } = this.#store.access(viewer).page(page);
    if (!read) throw new ApiError(404, 'no such artifact');
    return { grantId, move, edit, fileOnly: true, assetKey: this.#store.assetKey(page, grantId, this.#sso) };
  }

  // Resolve only when needed: a standalone example needs no viewer, and malformed
  // page paths fail before authentication. HTTP remains responsible for credentials.
  #viewer() { return typeof this.#viewerId === 'function' ? this.#viewerId() : this.#viewerId; }

  #richLink(body, page, n, source) {
    if (!this.#origin || this.#sso || page.visibility !== 'public' || this.#preview() || this.#query.has('raw') || this.#query.has('embed')) return body;
    const pinned = this.#int('v') != null, note = isNote(page.slug);
    let title = page.title, description = note ? page.description : decodeEntities(page.description || '');
    if (pinned || n !== page.latest_version || !description) {
      const text = source.toString('utf8');
      const meta = note ? noteHeader(page.slug, text) : { ...extractText(text), description: decodeEntities(metaContent(text, 'description')) };
      if (pinned || n !== page.latest_version) title = meta.title || page.slug;
      description = meta.description || meta.body || title;
    }
    description = description.replace(/\s+/g, ' ').trim().slice(0, 240);
    const url = new URL(pageUrl(page.slug), this.#origin);
    if (pinned) url.searchParams.set('v', n);
    const tags = `<meta property="og:type" content="website"><meta property="og:site_name" content="HTML Server">
<meta property="og:title" content="${escapeHtml(title)}"><meta property="og:description" content="${escapeHtml(description)}">
<meta property="og:url" content="${escapeHtml(url.href)}"><meta name="twitter:card" content="summary">`;
    return inHead(body.toString(), tags);
  }

  #artifact(body) { return { kind: 'artifact', body, preview: this.#preview() }; }

  /**
   * `viewed`: the page a browser tab just opened, for its recently viewed list. Not the
   * iframe inside the bar or frame (the tab already said so), a preview, or curl.
   */
  #opened(result, page) {
    return this.#document && !this.#preview() && !this.#query.get('embed') ? { ...result, viewed: page.id } : result;
  }

  #int(name) {
    const value = this.#query.get(name);
    if (value == null || value === '') return null;
    if (!/^\d+$/.test(value)) throw new ApiError(400, `${name} must be a number`);
    return Number(value);
  }

  /**
   * A Markdown note as a page: wikilinks resolved against public pages
   * (missing ones shown as such), and "Linked from" backlinks. Title and tags come from
   * the version being shown, so an old version reads as it did.
   */
  #note(page, version, { source = version.source, chrome: wanted = true, shared = false } = {}) {
    // The caller already authorized opening this page. Its scripts can read everything
    // in this document, including navigation and preview JSON: never add private data
    // from the viewer's account. The page's own authorized assets still resolve below.
    const viewer = null;
    const text = source.toString('utf8');
    const { n, basePath } = version;
    const root = publishedRoot(basePath, page.path);
    const nb = isNotebook(page.slug) ? parseNotebook(text) : null;
    const meta = noteHeader(page.slug, text, undefined, nb);
    const access = this.#renderAccess(page, this.#via ? null : this.#viewer());
    const { assetKey, move, edit } = access;
    const opts = { ...this.#resolvers(viewer, { page, assetKey, n }), title: meta.title, path: basePath, root };
    const html = noteContent(text, nb, opts, access);
    const chrome = wanted && !this.#preview() && this.#query.get('embed') !== 'external';
    const backlinks = chrome ? this.#store.backlinks(page, viewer) : [];
    const okf = nb ? null : this.#concept(page, text, { path: basePath, root, resolve: opts.resolve });
    const linked = [...html.matchAll(/href="\/(?:pages\/)?([^"?#]+)/g)].map((m) => safeDecode(m[1])).concat(backlinks.map((b) => b.slug), okf?.linked ?? []);
    return Buffer.from(notePage({
      okf, inFrame: this.#query.get('embed') === '1',
      freshness: chrome && !this.#query.get('embed') ? this.#store.maintenance.status(page, n) : null, shared,
      slug: page.slug, chrome, latest: page.latest_version, embedPinned: this.#query.has('v'), hearts: Number(page.hearts ?? 0),
      canEmbed: page.visibility === 'public' && !this.#sso,
      title: meta.title, description: meta.description, tags: meta.tags, version: n,
      updated: n === page.latest_version ? page.updated_at : null,
      html, backlinks, previews: chrome ? this.#previews(linked, viewer) : {}, source: text,
      copyLabel: nb ? 'Copy notebook' : 'Copy markdown',
      showMove: move, editable: edit && !nb && !page.source && n === page.latest_version, // a notebook is edited in Jupyter, a synced note in its folder
      extra: nb ? [nb.kernel, `${nb.cells.filter((c) => c.type === 'code').length} code cells`].filter(Boolean).join(' · ') : '',
      theme: this.#theme,
      sidebar: this.#sidebar,
      fonts: !this.#preview(), // a card's preview is too small to need the typefaces
      remix: chrome ? this.#remix({ ...page, title: meta.title }, this.#store.madeFor(page, n, viewer), n) : '',
      path: this.#store.presentationPath(page), explorer: chrome ? this.#store.explorer(viewer) : [],
      graph: chrome ? this.#store.graph(viewer, { views: false }) : null,
    }));
  }

  /**
   * What a note's frontmatter says as a concept of a knowledge bundle (src/okf.js), ready
   * to draw above it: its type (linking to the pages of that type), the asset it describes,
   * status, trust and staleness, where it came from; for a bundle's index.md, what it says
   * of the bundle. Null for a note that says none of it. Paths in it go to the pages they
   * mean (`linked`: those pages, for their hover previews).
   */
  #concept(page, text, { path, root, resolve }) {
    const data = frontmatter(text) ?? parseFrontmatter(text).data;
    const c = concept(data, { path });
    const role = page.okf || '';
    const bundle = role === 'index' ? bundleInfo(data) : null;
    if (!c && !role) return null;
    const linked = [];
    // A path of the bundle → the page it means; a web address → itself; anything else is shown, not linked.
    const link = (value) => {
      if (/^https?:\/\//i.test(value)) return { text: value, href: value, external: true };
      const at = /^[a-z][a-z0-9+.-]*:/i.test(value) || /\s/.test(value) ? null : pageHref(value, path, root);
      const hit = at && (resolve(at.name) ?? (at.alt ? resolve(at.alt) : null));
      if (hit) linked.push(safeDecode(hit.url.replace(/^\/(?:pages\/)?/, '')));
      return { text: value, href: hit ? hit.url + at.hash : null };
    };
    const folder = root || '';
    return {
      role, bundle, linked,
      folderUrl: role === 'index' && parentPath(page.slug) ? `/${encodePath(parentPath(page.slug))}/` : null,
      ...(c ? {
        ...c,
        typeUrl: `${folder ? `/${encodePath(folder)}/` : '/'}?${new URLSearchParams({ ...(folder ? { recursive: '1' } : {}), concept_type: c.type })}`,
        resource: c.resource ? link(c.resource) : null,
        supersededBy: c.supersededBy ? link(c.supersededBy) : null,
        sources: c.sources.map((s) => ({ ...s, ...link(s.resource), label: s.title || s.id || s.resource })),
      } : {}),
    };
  }

  /**
   * How note `page` finds what it links to: `resolve` turns a link's name into the page this
   * viewer gets (the store's one resolver; null: drawn as "not written yet"); `asset` finds
   * an image or PDF that the note may show them: the note owner's own, or one that's readable
   * anyway (Store.canReadAsset). Images go in as data: URIs (a sandboxed note may not load
   * files) unless big, or `inline` is off (hover previews, which link to them instead). A
   * private note's links carry only the file credentials for this render.
   */
  #resolvers(viewer, { inline = true, page, assetKey, n = page.latest_version, targets, previewRefs } = {}) {
    const store = this.#store;
    const access = store.access(viewer);
    let refs;
    const resolve = (name) => {
      if (n === page.latest_version) targets ??= this.#store.linkTargets([page.id], viewer).get(page.id);
      // Old versions and unindexed Markdown (e.g. notebook outputs) can
      // contain different links. Always resolve those from their own text.
      const slug = targets?.has(name) ? targets.get(name) : access.linkTarget(name)?.slug;
      return slug ? { exists: true, url: pageUrl(slug) } : null;
    };
    return {
      resolve, resolveWiki: resolve,
      asset: (name) => {
        const key = assetName(name);
        refs ??= previewRefs?.(page.id) ?? store.noteAssetRefs(page);
        let a = refs.get(key);
        if (a === undefined) {
          // Earlier versions and notebook outputs can name other files.
          a = store.asset(name, { data: false });
          if (a && !store.canReadAsset(a, null, { via: page.share_id })) a = null;
          refs.set(key, a);
        }
        if (!a) return null;
        if (a.file) return a.file;
        const url = `/assets/${encodeURIComponent(a.name)}${assetKey ? `?from=${encodeURIComponent(assetKey)}` : ''}`;
        const small = inline && a.mime.startsWith('image/') && a.size <= MAX_INLINE_BYTES;
        // Ordinary links, PDFs, previews and large images only use the URL.
        // A repeated embed can share its encoding for this render.
        let src;
        a.file = {
          mime: a.mime,
          url,
          get src() {
            if (src) return src;
            const bytes = small && store.assetBytes(a);
            src = bytes ? `data:${a.mime};base64,${Buffer.from(bytes).toString('base64')}` : url;
            return src;
          },
        };
        return a.file;
      },
    };
  }

  /**
   * Hover previews for the pages a page links to: title, tags and opening text for every
   * page, and for notes the start of the note itself, rendered (Quartz shows the page).
   * The browser cleans that HTML before showing it (public/popover.js).
   */
  #previews(slugs, viewer) {
    const out = this.#store.previews(slugs, viewer);
    const notes = Object.keys(out).filter(isNote).slice(0, PREVIEW_NOTES);
    if (!notes.length) return out;
    const cache = this.#store.cached('previews', () => new Map());
    const key = slug => `${this.#sso}:${viewer ?? ''}:${slug}`;
    const missing = notes.filter(slug => !cache.has(key(slug)));
    const pages = this.#store.previewSources(missing, viewer);
    const targets = this.#store.linkTargets([...pages.values()].map(a => a.id), viewer);
    let byPage;
    const previewRefs = id => (byPage ??= this.#store.previewAssetRefs(pages)).get(id);
    for (const slug of notes) {
      const k = key(slug);
      if (!cache.has(k)) cache.set(k, this.#previewHtml(pages.get(slug), viewer, out[slug].title, targets, previewRefs));
      const html = cache.get(k);
      if (html != null) out[slug].html = html;
    }
    while (cache.size > 512) cache.delete(cache.keys().next().value);
    return out;
  }

  #previewHtml(page, viewer, title, targets, previewRefs) {
    if (!page) return null;
    try {
      const access = this.#renderAccess(page, viewer);
      const { assetKey } = access;
      const source = page.source == null ? this.#store.readVersion(page).source : Buffer.from(page.source);
      const text = source.toString('utf8');
      const path = page.base_path || page.slug;
      const opts = { ...this.#resolvers(viewer, { inline: false, page, assetKey, targets: targets.get(page.id), previewRefs }),
        title, path, root: publishedRoot(path, page.path) };
      const full = noteContent(text, isNotebook(page.slug) ? parseNotebook(text) : null, opts, access);
      if (full.length <= PREVIEW_HTML_CHARS) return full;
      // Copy the short prefix so the cache doesn't retain the entire document via a substring.
      return Buffer.from(full.slice(0, full.lastIndexOf('>', PREVIEW_HTML_CHARS) + 1)).toString('utf8');
    } catch { return null; } // text preview only
  }

  /**
   * An HTML page opened in a browser tab is shown on its own, under the page bar (see bar),
   * by default. It gets the site's frame around it (see frame) only when asked for: by
   * ?frame=1, or by following a link on one of the site's own pages (the sidebar, search,
   * backlinks; cards add ?bar=1: the browser says the navigation is same-origin; a page's own
   * links come from its sandbox, so they don't count). Never for the frame's own iframe,
   * gallery previews, the review page, curl and other clients (which send no Sec-Fetch-Dest),
   * ?bar=1 or ?raw=1.
   */
  #wantsFrame() {
    return this.#tab() && !this.#query.get('bar') && (this.#fromSite || !!this.#query.get('frame'));
  }

  /** On its own in a browser tab: the page bar over the page. ?raw=1 is the page with nothing of the site's. */
  #wantsBar() { return this.#tab() && !this.#wantsFrame(); }

  /** A browser tab asking for the page to look at: not ?raw=1, an iframe (?embed) or a card's preview. */
  #tab() { return this.#document && !this.#query.get('raw') && !this.#query.get('embed') && !this.#preview(); }

  /**
   * The frame: the sidebar and explorer, the page's title, tags and links, the page
   * itself in an iframe (where it stays sandboxed and keeps its own design), then its
   * local graph and backlinks. The view is counted when the iframe loads the page.
   */
  #frame(a) {
    const viewer = this.#viewer();
    const { n, source, bundled } = this.#store.readVersion(a, this.#int('v'));
    const backlinks = this.#store.backlinks(a, viewer);
    const frame = htmlFramePage({
      freshness: this.#store.maintenance.status(a, n),
      page: this.#store.access(viewer).summary(a), n, backlinks, query: this.#query, bundled, pinned: this.#query.has('v'), canEmbed: a.visibility === 'public' && !this.#sso, ...live(source),
      explorer: this.#store.explorer(viewer), graph: this.#store.graph(viewer, { views: false }),
      previews: this.#previews(backlinks.map((b) => b.slug), viewer),
      remix: this.#remix(a, this.#store.madeFor(a, n, viewer), n),
    });
    return this.#opened({ kind: 'site', body: this.#richLink(frame, a, n, source) }, a);
  }

  /**
   * The page bar: one slim bar of the site's (the page's name with its menu, whose it is,
   * comments, Share) over the page itself in an iframe that fills the rest of the window,
   * where it stays sandboxed. The bar is a trusted site page, so its menu and comments act
   * as the viewer; the page can't reach them. The view is counted when the iframe loads.
   */
  #bar(a) {
    const viewer = this.#viewer();
    const { n, source, bundled } = this.#store.readVersion(a, this.#int('v'));
    const made = this.#store.madeFor(a, n, viewer);
    const bar = barPage({ page: this.#store.access(viewer).summary(a), n, freshness: this.#store.maintenance.status(a, n), query: this.#query, bundled, ...live(source), made, remix: this.#remix(a, made, n), office: { slides: 'pptx', sheet: 'xlsx' }[typedContent(source)?.type] });
    return this.#opened({ kind: 'site', body: this.#richLink(bar, a, n, source) }, a);
  }

  /** Gallery cards and comparison previews skip view counts, sidebars and badges. */
  #preview() { return !!this.#query.get('preview'); }

  /**
   * What we add to a page at display time: the contents sidebar, and on an old version a
   * badge. `at`: the path the page was asked for (/pages/<at> or /<at>); none for a share link.
   */
  #decorate({ version, body = version.source, latest, page }, links, at = null, bridge = null) {
    const n = version?.n;
    const note = page && isNote(page.slug);
    const comparing = at != null && this.#preview() && this.#query.get('compare') === '1';
    let based = false;
    if (note) body = this.#note(page, version, { shared: at == null });
    else if (page) {
      // Relative links go where they went when this version was written. Shown from
      // another folder (moved since, or a share link), the page gets a <base> there.
      const written = version.basePath;
      const access = this.#renderAccess(page, at == null ? null : this.#viewer());
      const bundle = version.bundleBase(this.#sso, access.grantId);
      if (bundle) {
        body = withBundleBase(body, bundle);
        based = true;
      } else if (at == null || comparing || this.#query.has('srcdoc') || parentPath(at).toLowerCase() !== parentPath(written).toLowerCase()) {
        // A restricted page may be shown as srcdoc outside its original folder.
        const doc = withBase(body, `/pages/${encodePath(written)}${comparing || n < latest ? `?v=${n}` : ''}`);
        if (doc) { body = doc; based = true; }
      }
      if (access.assetKey) body = Buffer.from(withAssetLinks(body.toString('utf8'), access));
    }
    // A page that keeps data gets the script it asks through, wherever it's shown (its own
    // scripts count on it). Only under the page bar or in the site's frame is there anyone
    // to ask: the trusted page around it (data-bridge.js).
    if (page && !note) {
      const { data, room, viewerOnly } = bridge ?? live(body);
      if (data || room) body = withPageData(body, !this.#preview() && ['1', 'bar'].includes(this.#query.get('embed')), room, viewerOnly);
    }
    if (comparing) {
      if (based) body = withInPageLinks(body);
      return Buffer.from(injectScript(body.toString('utf8'), 'data-html-server-compare', COMPARE_SCROLL_SCRIPT));
    }
    if (this.#preview()) return body;
    if (!note && body.includes('show-work')) {
      const html = body.toString('utf8');
      if (evidenceScript(html)?.content) {
        // Only named reads get a version-pinned review address. Never embed
        // account details or review content in the sandbox.
        const review = !page ? '' : at == null ? ' data-read-only'
          : ` data-review="/review/${encodePath(page.slug)}?v=${n}"`;
        body = Buffer.from(injectScript(html, 'data-html-server-work' + review, SHOW_WORK_SCRIPT));
      }
    }
    if (this.#query.get('embed') === 'external') return based ? withInPageLinks(body) : body;
    // Under the page bar the page has the window's height and scrolls itself, so it keeps
    // its contents sidebar; the bar shows the version, and carries its links and ⌘K.
    if (this.#query.get('embed') === 'bar' && !note) {
      return withInFrame(withInPageLinks(this.#query.get('toc') === '0' ? body : withToc(body)));
    }
    // In the site's frame the title bar shows the version, and a floating contents box
    // would be pinned to the top of a frame as tall as the page: just size it.
    if (this.#query.get('embed')) return withInFrame(withInPageLinks(note ? body : withEmbedSizing(body)));
    // Notes carry their contents in the right sidebar already.
    let doc = note || this.#query.get('toc') === '0' ? body : withToc(body);
    // A share link has no trusted outer page. Include only the same safe
    // publication details, in the sandbox. Leave raw sources and embeds alone.
    if (page && !note && !this.#query.get('raw')) {
      const strip = freshnessStrip(this.#store.maintenance.status(page, n), page.slug, n, { historical: n < latest, shared: at == null });
      if (strip) doc = withFreshness(doc, strip);
    }
    if (based) doc = withInPageLinks(doc);
    if (n < latest) doc = withVersionBadge(doc, { n, latest, ...links });
    return doc;
  }

}

const TOC_SCRIPT = fileText('public/toc.js');
const VERSION_BADGE_SCRIPT = fileText('public/version-badge.js');
const SHOW_WORK_SCRIPT = fileText('public/show-work.js');
const COMPARE_SCROLL_SCRIPT = fileText('public/compare-scroll.js');
const EMBED_SIZE_SCRIPT = fileText('public/embed-size.js').replace(/^(\/\/.*\n)+/, ''); // without its header comment
const IN_PAGE_LINKS_SCRIPT = fileText('public/in-page-links.js').replace(/^(\/\/.*\n)+/, '');
const IN_FRAME_SCRIPT = fileText('public/in-frame.js').replace(/^(\/\/.*\n)+/, '');
const PAGE_DATA_SCRIPT = fileText('public/page-data.js').replace(/^(\/\/.*\n)+/, '');

/** Insert a script just before the page's last </body> (or at the end). Display-time only. */
function injectScript(html, attrs, code) {
  // A </script> inside the script would end it early; ours have none, but be safe.
  const tag = `<script ${attrs}>${code.replace(/<\/script/gi, '<\\/script')}</script>`;
  const at = html.search(/<\/body\s*>(?![\s\S]*<\/body\s*>)/i);
  return at === -1 ? html + tag : html.slice(0, at) + tag + html.slice(at);
}

function withFreshness(doc, strip) {
  const attrs = `data-freshness="${escapeHtml(strip)}"`;
  return Buffer.from(injectScript(doc.toString('utf8'), attrs, `(() => {
    const host = document.createElement('div');
    host.attachShadow({mode: 'open'}).innerHTML = '<style>:host{all:initial}section{display:flex;align-items:center;flex-wrap:wrap;gap:4px 16px;background:#f7f8f5;color:#363932;padding:10px 16px;border-bottom:1px solid #dedfd9;font:14px/1.4 system-ui;overflow-wrap:anywhere}strong{color:#385a14}section:not([data-status=fresh]) strong{color:#904008}</style>' + document.currentScript.dataset.freshness;
    if (document.body) document.body.prepend(host);
    else addEventListener('DOMContentLoaded', () => document.body.prepend(host));
  })();`));
}

/** Add the contents sidebar to a page with enough headings (see TOC_MIN_HEADINGS). */
function withToc(doc) {
  const html = doc.toString('utf8');
  if ((html.match(/<h[23][\s>]/gi) || []).length < TOC_MIN_HEADINGS) return doc;
  if (/<meta\b[^>]*name\s*=\s*["']?toc["']?[^>]*content\s*=\s*["']?off/i.test(html)) return doc;
  return Buffer.from(injectScript(html, 'data-artifact-toc-script', TOC_SCRIPT));
}

/**
 * An HTML page inside the site's frame (?embed=1): opt it in to responsive iframes
 * (Chrome's frame-sizing: content-height; the meta tag has to be in the page as served,
 * it can't be added later) and add the script that keeps the frame sized everywhere else
 * (public/embed-size.js). A page that says <meta name="html-server-frame" content="window">
 * isn't opted in: it stays at window height.
 */
function withEmbedSizing(doc) {
  let html = doc.toString('utf8');
  if (!/<meta\b[^>]*name\s*=\s*["']?html-server-frame["']?[^>]*content\s*=\s*["']?window/i.test(html)) {
    html = inHead(html, '<meta name="responsive-embedded-sizing" content="allow-origins=*">');
  }
  return Buffer.from(injectScript(html, 'data-html-server-embed', EMBED_SIZE_SCRIPT));
}

function withBundleBase(doc, prefix) {
  // Preserve an authored relative base, resolved as if the entry lived in the
  // version directory. The other files are served at their own real paths.
  const html = doc.toString('utf8');
  const authored = /<base\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(html);
  const entry = prefix + 'index.html';
  let href = entry;
  if (authored) {
    const value = authored[1] ?? authored[2] ?? authored[3];
    if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(value)) return doc;
    href = new URL(value, 'https://bundle.invalid' + entry).pathname;
  }
  return Buffer.from(inHead(html, `<base href="${escapeHtml(href)}">`));
}

// In srcdoc, speculative loaders can fetch styles and scripts relative to the
// review URL before honoring the bundle's <base>. Give the sandbox's own HTML
// parser the rest of the document only once it has parsed that base. Escape
// every '<' so uploaded text cannot end the inline script early.
function afterBundleBase(html) {
  const base = /<base href="\/_bundle\/[^"]+">/.exec(html);
  if (!base) return html;
  const end = base.index + base[0].length;
  const rest = JSON.stringify(html.slice(end)).replaceAll('<', '\\u003c');
  return html.slice(0, end) + `<script>document.currentScript.remove();document.write(${rest})</script>`;
}

/**
 * A page shown away from where it was written (moved since, or a share link): a <base> at
 * its written address, so its relative links reach the pages it was written next to (an
 * old address redirects to where that page is now). A page with a <base> of its own keeps
 * it: null.
 */
function withBase(doc, href) {
  const html = doc.toString('utf8');
  return /<base\b/i.test(html) ? null : Buffer.from(inHead(html, `<base href="${href}">`));
}

// Raw HTML and Markdown links can bypass the wikilink/image resolver. Only
// rewrite rendered attributes, leaving source, examples and site chrome alone.
function noteContent(text, nb, opts, access) {
  const html = nb ? renderNotebook(nb, opts) : renderMarkdown(text, opts);
  return access.fileOnly ? withAssetLinks(html, access, true) : html;
}

// Append a key to an authored query only when the key grants file access alone.
// Keep public, team and link renders unchanged, including existing ?from=.
function withAssetLinks(html, { assetKey, fileOnly }, attributesOnly = false) {
  const from = `from=${encodeURIComponent(assetKey)}`;
  const pattern = attributesOnly ? /(?<=\b(?:src|href)\s*=\s*["']?)\/assets\/[^"'\s?#)<>,]+(\?)?/gi
    : /(?<=["'(\s=,])\/assets\/[^"'\s?#)<>,]+(\?)?/g;
  return html.replace(pattern, (match, query, at, all) => {
    const path = query ? match.slice(0, -1) : match;
    if (!ASSET_RE.test(safeDecode(path)) || (query && (!fileOnly || all.startsWith('from=', at + match.length)))) return match;
    return `${path}?${from}${query ? '&' : ''}`;
  });
}

/**
 * window.htmlServer.data for a page that keeps data (public/page-data.js). In the <head>, so
 * the page's own scripts find it there. `bridge`: is the page going into one of the site's frames?
 */
function withPageData(doc, bridge, room = false, viewerOnly = false) {
  const code = PAGE_DATA_SCRIPT.replace(/<\/script/gi, '<\\/script');
  return Buffer.from(inHead(doc.toString('utf8'), `<script data-html-server-data="${bridge ? 1 : 0}"${room ? ` data-html-server-room="${bridge ? 1 : 0}"` : ''}${viewerOnly ? ' data-html-server-only="viewer"' : ''}>${code}</script>`));
}

/**
 * What a page asks of the site around it: page data (`data`), its live room (`room`), or only
 * who is reading it (`viewerOnly`: <meta name="html-server-viewer">). The bridge serves all three.
 * `saves`: it keeps what readers do, so the site around it offers them Saved data.
 */
function live(source) {
  const html = source.toString('utf8'), room = keepsRoom(html), saves = keepsData(html), kept = saves || room;
  return { view: viewDeclaration(html), data: kept || asksViewer(html), room, saves, viewerOnly: !kept && asksViewer(html) };
}

/** Keep links to a place on the page (#section) on the page: public/in-page-links.js. */
function withInPageLinks(doc) {
  return Buffer.from(injectScript(doc.toString('utf8'), 'data-html-server-links', IN_PAGE_LINKS_SCRIPT));
}

/** In the site's frame, ⌘K opens the site's search and links the page follows open in the tab: public/in-frame.js. */
function withInFrame(doc) {
  return Buffer.from(injectScript(doc.toString('utf8'), 'data-html-server-in-frame', IN_FRAME_SCRIPT));
}

/** A tag at the start of the <head>; with none, after the doctype, which must stay first (anything before it means quirks mode). */
function inHead(html, tag) {
  if (/<head\b[^>]*>/i.test(html)) return html.replace(/<head\b[^>]*>/i, (m) => m + tag);
  const doctype = html.match(/^(\uFEFF?\s*(?:<!--[^]*?-->\s*)*)<!doctype\b[^>]*>/i);
  return doctype ? html.slice(0, doctype[0].length) + tag + html.slice(doctype[0].length) : tag + html;
}

/** On an old version, a small badge: "v2 of 6", with links to the current version and the history. */
function withVersionBadge(doc, { n, latest, current, history }) {
  const a = (k, v) => (v == null ? '' : ` data-${k}="${String(v).replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}"`);
  const attrs = `data-artifact-version-badge${a('n', n)}${a('latest', latest)}${a('current', current)}${a('history', history)}`;
  return Buffer.from(injectScript(doc.toString('utf8'), attrs, VERSION_BADGE_SCRIPT));
}

const PREVIEW_NOTES = 40; // notes linked from one page that get a rendered preview
const PREVIEW_HTML_CHARS = 6000; // how much of each (the card shows the start)
