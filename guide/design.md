# Design notes

- **Stateful workflows.** [STATE-MACHINES.md](../STATE-MACHINES.md) maps browser, domain,
  server and command workflows to their states, guards and tests. Shared browser reads
  accept only the latest response; writes ignore duplicate submissions while pending.
- **Modules keep callers small.** `public/signin.js` owns browser credentials,
  session precedence, authenticated requests and cached identity; the top bar and forms
  use it independently. `src/sync.js` owns folder discovery, reconciliation, dry runs
  and failure-aware pruning, behind a page/asset interface implemented by
  `src/sync-remote.js`; the CLI handles arguments, output and Git hook installation.
  `src/page-delivery.js` owns display modes, version rendering, surrounding content and
  asset resolution. It returns a trusted site page, sandboxed document or redirect;
  the HTTP layer applies the matching response headers. The store handles atomic moves.
  Shared domain terms are in [GLOSSARY.md](../GLOSSARY.md).
- **Viewer access.** Each operation gets a fresh `ViewerAccess` from
  `src/permissions.js`. It decides who can read, edit or receive a share link.
  Its SQL filters run before ranking, counting and pagination on both databases.
  An admin may read team pages without joining. Editing a team-only page still
  requires membership or ownership.
  Private [collaborator roles](collaborators.md) are keyed by page and user ID.
  Role changes invalidate cached decisions and immediately recheck open rooms.
  The latest version, author, review marker and current comments determine pending
  reviews. A file URL from a named render is bound to a random grant ID and the page.
  Removal invalidates the file URL even if the same user is invited again. Ordinary
  and limited links authorize renders independently.
- **Lifecycle state machine.** A page is `active`, `trashed` or `purged`. Creating versions and changing lifecycle state
  go through `transition(state, event)`, a lookup in one table, and any pair missing from
  it returns a 409 naming the allowed events, so a trashed page can't take new versions and
  an active one can't be purged by accident. Visibility (public, team or private) lives
  in a separate column.
- **Versions are immutable.** After checking access, `store.readVersion(page, n)` gives
  rendering, Markdown, comparison and restore the same source, authored path, template
  version and bundled files. Comparing file lists reads hashes and sizes. Text diffs
  fetch just the selected files. Each version keeps its SHA-256, size, author and
  optional note until purge.
- **Publishing.** Each operation prepares its inputs in the same transaction that
  appends the version and updates the page, search index, links, tags and grants.
  Unsaved live edits to the page become a version of their own first, and only once the
  publish is known to be allowed and real: a dry run or a refusal leaves them alone.
  An ordinary edit keeps the current files. A restore takes the selected version's files.
  The store returns the path, version number and audience. HTTP callers can ask for
  current metadata or the full history.
- **Pages run sandboxed** (see [The sandbox](#the-sandbox)): every page, note and
  notebook's JavaScript runs, but in an opaque origin, so it can't reach the API, your
  sign-in or another page. That's why notes carry their styles,
  fonts and scripts inline, and why the frame around HTML pages is an iframe. Hover
  previews of another page's HTML are rebuilt from an allowlist before they're shown.
- **Search** indexes each page's latest version (title; file name, aliases and tags;
  description, visible text and the prose in its scripts; for notebooks, cells and short
  outputs) in SQLite's FTS5 (or PostgreSQL's full-text search), ranked with title and file-name hits weighted above body
  text, and fuzzy: every word must match (or, when no page has them all, any of them), as a prefix (`ube` finds "uber"), as another
  form of it that a page uses (`studies` finds "study"), as the same words written together
  or apart (`backup` and "back up"), or as a close misspelling of an indexed word (`sheling`
  finds "shelling"). A misspelling is guessed only for a word of five letters or more that
  no page has and no indexed word starts with: below that length nearly every word is one
  letter from another, and a word that finds pages as typed is taken as meant. A search
  doesn't insist on the words questions are made of ("how", "the", "to"; `STOPWORDS`) when
  it has others. Pages whose title holds the whole query come first, then pages whose title
  has every word, in any sort; ranked by best match, next come pages with every word whole,
  then with the words as typed, above those found through a typo or another form; then pages
  where the words are within a few words of each other (FTS5's `NEAR`; on PostgreSQL, word
  distances in a tsquery); then bm25. The `FUZZY_*`, `TYPO_MIN_LEN`, `SPLIT_*` and
  `PROXIMITY_WORDS` constants in `src/config.js` set how close.
- **Diffs compare what a reader sees** by default: one line per paragraph, heading or list
  item for HTML; the Markdown for notes; the cells for notebooks. `?of=source` gives the
  raw source. Small diffs use an exact table of the lines the versions share; bigger ones
  Myers' diff, whose time grows with how much changed (a few edits to a 40,000-line page
  take milliseconds). Versions that differ almost everywhere get "too many changes to show"
  (a 422) rather than a diff that would hold up the server (`DIFF_MAX_*` in `src/config.js`).
  For bundles, the diff also lists file changes. It compares up to 40 supporting text
  files, 512 KiB per file per version, 1 MiB and 8,000 lines combined. Open a file
  separately in [visual review](versions.md#compare-two-designs) or use `?file=...`
  to give it the full comparison budget.
- **Page views** count each time a page is opened at `/pages/<name>`, its `/<name>` alias
  or its share link (for a framed page, when the frame loads it). The API, crawlers,
  link-preview bots, `curl`, gallery previews and visual comparisons don't count. A visitor is a hash of a
  server secret, the day, the IP address and the browser, so one person counts once per
  day and no IP address or browser string is stored. With `config track-people on`, a view
  made while signed in also keeps the viewer's user (see People under [The site](site.md)
  above), which the page's [Activity](managing-pages.md#activity) shows; deleting the user leaves their views anonymous. Behind a reverse proxy the address is
  the first in `X-Forwarded-For`, since every request comes from the proxy itself (someone
  who sets it can only count as more visitors, as by changing their browser string).
- **Searches are counted only when asked, and never by person.** The usage stats keep no
  query string. With `config track-searches on`, a table of its own keeps what was searched
  for, per day, and how often it found nothing: the day, the words (lowercase, at most 200
  characters) and two counts, with no user, address or time of day, deleted after 90 days.
  The search box searches on every letter, so the server holds each client's latest search
  in memory for 30 seconds and counts it only if nothing carried on from it
  (`src/search-log.js`); which client it was never leaves memory.
- **One resolver for names, worked out on writes.** URLs, wikilinks, Markdown links,
  backlinks and the graph all rank the pages a name may mean the same way: the exact name,
  then with `.html`, `.md` or `.ipynb`, the same ignoring case, a note's bare file name
  (shortest path first), then aliases; each reader gets the best match they can see that
  isn't trashed. Links are kept as written, with those ranked matches, and updated when a
  page is made or answers to new names, so reading a page never searches the links table.
  The graph, explorer and hover previews are worked out once per change (a revision every
  write bumps): at 2,000 notes and 300 HTML pages a note page takes about 30 ms, not 23 s.
- **One codebase, two runtimes.** The store takes any database with node:sqlite's small
  synchronous interface (node:sqlite itself, a Durable Object's SQLite, or PostgreSQL
  through `src/postgres.js`, which translates the store's SQL and brings its own search
  index), the request handler is separate from node:http, and the package's own files are
  read through one module, so the same code serves from Node or from a Cloudflare Durable
  Object.
- **Reserved names:** `api`, `v`, `review`, `pages`, `history`, `gallery`, `graph`, `stats`,
  `random`, `assets`, `docs`, `about`, `account`, `healthz`, `favicon.ico` and `robots.txt` can't be page names, because the server
  uses those paths itself (browsers ask for `/favicon.ico`, which is the site's icon, and crawlers for
  `/robots.txt`, which gets a plain 404 straight away).

Not built yet: per-version deletion, promoting a user to admin, and
per-user folders (`/alice/x.html`) if one shared namespace for names gets crowded.

## The sandbox

Every rendered page (HTML pages, notes, notebooks, old versions, share links, gallery
examples, diffs) is sent with this header by default:

```
Content-Security-Policy: sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals
```

- **The page runs in an opaque origin.** Its scripts, forms, `alert()`/`confirm()` and
  popups work, but it can't read this site's cookies or local storage (where a reviewer's
  token is saved) or call the API as the viewer, and pages can't reach each other.
  A page that keeps [page data](page-data.md) asks the site's page around it, which reads
  and writes that one page's data for it and nothing else.
- **A live page's room goes through the same frame.** The page can't open a WebSocket as
  the viewer. The site's frame around it asks for a one-use ticket to that page's room
  alone and relays what the room says. The room takes a connection only from this site's
  origin, and closes it when the viewer can no longer read the page.
- **Notes and notebooks receive public surrounding content.** Their navigation, graph,
  backlinks and hover previews exclude the viewer's private pages, since scripts in the
  document could read them. Embedded assets require access through the page itself or a
  public page, regardless of who is viewing. A private note opened with permission or its
  share link keeps its own content and authorized assets. Your private navigation remains
  available on trusted site pages such as the home page.
- **Links it opens in a new tab are not sandboxed** (`allow-popups-to-escape-sandbox`).
  A link with `target="_blank"` or a `window.open()` gets an ordinary tab, so sites like
  Jira or Google Docs load fully. Without it the new tab inherited the sandbox and such
  sites only half loaded.

**Adding permissions.** `serve --sandbox-allow` adds a permission for every page on that
server, and can be repeated. It applies to that server process only; other servers and
other runs keep the default.

```bash
html-server serve --sandbox-allow allow-downloads
html-server serve --sandbox-allow allow-downloads --sandbox-allow allow-top-navigation-by-user-activation
```

Values are the sandbox's own `allow-*` tokens (`allow-downloads`, `allow-forms`,
`allow-modals`, `allow-orientation-lock`, `allow-pointer-lock`, `allow-popups`,
`allow-popups-to-escape-sandbox`, `allow-presentation`, `allow-same-origin`,
`allow-scripts`, `allow-storage-access-by-user-activation`, `allow-top-navigation`,
`allow-top-navigation-by-user-activation`, `allow-top-navigation-to-custom-protocols`).
Anything else stops the server at startup with an error listing them. What the common
ones change:

- **`allow-downloads`:** a page can save files (`<a download>`, generated CSVs).
  Reasonable for trusted pages.
- **`allow-top-navigation-by-user-activation`:** a link the reader clicks can replace the
  whole tab. `allow-top-navigation` lets a page do it without a click, which a hostile
  page can use to send readers elsewhere.
- **`allow-same-origin`: avoid it.** Together with `allow-scripts`, which every page has,
  it puts each page's scripts in this site's origin: they can read the token a reviewer
  saved in the browser, call the API as that reviewer (edit, delete, comment), read
  other pages, and remove their own sandbox. The server prints a warning when it's used.
  Only consider it on a server whose every page you wrote and trust.

## Files

| File | What |
| --- | --- |
| `src/cli.js` | The `html-server` command (`html-server --help`); its usage text is in `src/usage.js` |
| `src/server.js` | HTTP routes (the table that also generates the Docs page) and their handlers |
| `src/page-delivery.js` | Display modes, version rendering, asset resolution and the boundary between trusted site pages and sandboxed documents |
| `src/store.js` | Database operations, schema upgrades, atomic publication and moves |
| `src/version.js` | Version source, authored path, template pin, Markdown and bundled files |
| `src/permissions.js` | Page permissions, visibility filters and metadata for one viewer |
| `src/postgres.js` | Optional PostgreSQL storage: the store's SQL translated, PostgreSQL's full-text search, connection settings |
| `src/import-sqlite.js` | `html-server import-sqlite`: a SQLite database moved into PostgreSQL, checked table by table |
| `src/pages.js` | Server-rendered pages: the site frame, home, notes, history, stats, graph, docs, review, diffs |
| `src/markdown.js` | Markdown notes: frontmatter, wikilinks, callouts, rendering |
| `src/notebook.js` | Jupyter notebooks: parsing, rendering cells and outputs |
| `src/highlight.js` | Syntax highlighting for code in notes and notebooks |
| `src/skills.js`, `src/mcp-skills.js` and `src/skills/` | Skill pins, promotions, MCP discovery, private recording and built-in instructions |
| `src/mcp.js` | The MCP server and its tools |
| `src/bundle.js` | Validation of published folders, byte ranges for file reads and operations on one version's files |
| `src/rate-limit.js` | How many requests a minute one client may make (`/api/search`), and which address a request counts under behind a proxy |
| `src/search-log.js` | Which searches are counted for the search stats: typing in the search box as the search it ends on |
| `src/rooms.js` | Rooms, the live channel of a page: tickets, presence, page data changes as they land; on Node through `ws`, on Cloudflare through `cloudflare/rooms.js` |
| `src/live-notes.js` | Markdown notes edited by several people at once: the Yjs document in a note's room, its draft, saving it as a version |
| `src/live-pages.js`, `public/live-page.js` | Pages whose content several people change at once, whatever it is: revisions, keeping up after a drop, the draft, making versions. A kind of page says how its content is read, changed and written |
| `src/live-documents.js` | Documents as such a kind: what each role may change, and suggestions made and decided through the API |
| `src/document-schema.js`, `src/document-suggest.js`, `src/document-markdown.js`, `src/document-merge.js` | A document's text as a ProseMirror tree: its shape, suggestions, to and from Markdown, and bringing in a version published elsewhere |
| `public/live-editor.js` | The page around a live page's editor, for every kind: who may do what, sign-in, status, who else is here, menus, and copying, sharing, saving, moving and trashing. `liveEditorPage` in `src/pages.js` draws its HTML |
| `src/document-editor.js`, `public/document.js` | The document editor, built into `public/document-editor.js`, and what is its own around it: toolbar, modes, comments and suggestions beside the text |
| `src/live-sheets.js`, `src/sheet-table.js` | Sheets as such a kind, their cells for the API and agents, and the table of values a version is |
| `public/sheet-book.js`, `public/sheet-formulas.js` | A workbook, the steps that change it, undo and rebasing, and the formulas. The server and the browser run the same files |
| `public/sheet.js`, `public/sheet-charts.js` | The sheet editor: draws the cells in view, typing, pointing, the clipboard and files; and moving, sizing and changing charts |
| `public/sheet-chart.js` | What a chart shows and its drawing, as SVG. The editor and a version's page draw the same |
| `public/sheet-xlsx.js` | Reads and writes Excel files, zip and XML included, in the browser and on the server |
| `src/vendor.js` | Serves browser libraries from `node_modules` (`/_static/vendor/`): Yjs, its imports rewritten, for the note editor (`public/edit.js`); Excalidraw's UMD build, its fonts and chunks, and React 18, for the whiteboard type. Sent with `Access-Control-Allow-Origin: *`, since sandboxed pages load them from an opaque origin |
| `src/client.js` | How the CLI and MCP reach a server: saved login, one request helper |
| `src/sync.js`, `src/sync-remote.js` | Folder reconciliation and its HTTP adapter; structured results/events keep output and exit status in the CLI |
| `public/page-address.js` | Where a page opens for one reader, at a version, to read or edit, and what each kind is called. The server and the browser share it |
| `public/activity.js` | The Activity dialog: when a page was made and who has viewed it, on every trusted page that shows one |
| `public/signin.js`, `public/session.js`, `public/recent.js` | Shared browser sign-in, the menu at the top right, and the recent pages lists |
| `src/text.js` | HTML to text, fuzzy matching (the same similarity measure as Python's difflib), search queries, line diffs |
| `src/lifecycle.js` | The active → trashed → purged state machine |
| `src/files.js` | Reads the package's own files: from disk under Node, from the deploy bundle on Cloudflare |
| `src/deploy.js` | `html-server deploy cloudflare` |
| `src/config.js` | Every tunable constant, with the reason for its value |
| `cloudflare/`, `wrangler.toml` | The Cloudflare Worker and Durable Object, its SQLite adapter, its upload limit, and the file bundler |
| `public/` | Browser code and styles: search, previews, graphs, the contents sidebar, frame sizing, copy buttons, the upload dialog (`upload.js`); `fonts/` with their licences |
| `gallery/` | The example pages shown at `/gallery` |
| `types/` | The page types: each one's template (`slides.html`) and its schema and example (`slides.json`); `src/types.js` reads them and writes a page from content, and `src/built-in-types.js` holds what only the server's own types do: draw their body, be a kind of page, and download as another program's file |
| `test/` | `npm test`: units, the HTTP API end to end with a fresh database per test, the CLI, MCP, Markdown, notebooks, the Cloudflare and PostgreSQL adapters and the docs site; `fixture.js` runs them on SQLite, or on PostgreSQL with `TEST_DATABASE_URL` |
| `src/guide.js` | The guide at `/docs/guide/<name>`, and the search over all the docs |
| `scripts/build-site.js` | The docs site: the README, this guide, the Docs page, the changelog and the gallery as static pages (`npm run site`) |
| `Dockerfile`, `.dockerignore` | The [Docker image](docker.md): Debian 13 and Node 26, the PostgreSQL driver built in, data in `/data` |
| `scripts/docker-smoke.sh` | Checks a built image on SQLite and PostgreSQL before it's published (`scripts/docker-smoke.sh IMAGE`) |
| `.github/workflows/` | `test.yml` runs the full suite on SQLite with Node 26, repeats database tests on PostgreSQL and checks the browser on every pull request and push to `main`. `pages.yml` tests, builds and publishes the docs site on every push to `main`. `latest.yml`: moves the `latest` tag to each release; `docker.yml`: builds, checks and publishes the Docker image for each release; `actions.yml`: checks the workflows against `actions.lock` and runs zizmor, on every pull request and push to `main`; `dependabot-auto-merge.yml`: merges Dependabot's npm and Actions patch and minor updates once the required checks pass (`test.yml`'s Node 26, and `actions.yml`'s Actions lock and zizmor), while majors and the Docker base image wait for a person |
| `.github/dependabot.yml` | Weekly Dependabot updates for npm, GitHub Actions and the Docker base image, one pull request each, for versions at least 7 days old |
| `CHANGELOG.md` | What each release changed |
| `~/.html-server/` | Your data (`artifacts.db`), the CLI's login (`credentials.json`), backups and the sync log. Not in the repo |
