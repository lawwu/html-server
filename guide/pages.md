# What you can host

Every page, whatever its kind, gets versions, search, tags, comments, views, the graph,
featuring and a stable URL: `/pages/<file name>`, with the extension optional
(`/pages/trip-plan` finds `trip-plan.html`).

[Prompts and skills](prompts-and-skills.md) are Markdown pages that also collect runs,
so you can compare agent outputs across versions.

## Explore a dataset

Drop a **CSV, JSON or Parquet** file on the home page or **Artifacts**, or choose **Analyze data → Try sample data**
to explore 1,284 synthetic bike trips. A worker in your browser reads the file and computes
the profile. There’s no sign-in step to explore or download. If you drop several datasets,
switch between them using the file menu. They stay out of the ordinary upload queue.

- Hover over a bar for its count and share of present values. Select a column to inspect
  its distribution, distinct values and missing cells. Click a value or drag across histogram
  bars to narrow the report. Free text has a length histogram.
- Open an observation to check its calculation. **Relationships** shows Pearson correlations
  for complete numeric pairs. Choose two columns for a scatterplot, means by group or joint
  counts. Drag a rectangle in a scatterplot to filter both axes. With more than 1,500 pairs
  the plot samples points, but calculations and filters use every matching row. Group
  comparisons in **Observations** require at least five rows and 5% of the selection per
  group. They describe differences in the data without testing statistical significance.
- **Data quality** counts nulls, blanks and absent fields as missing. Exact duplicates
  match on every parsed cell. The duplicate count excludes the first row in each group.
  Outliers fall more than 1.5 interquartile ranges beyond the first or third quartile.
- **Data preview** sorts the entire selection. Search looks across all columns and combines
  with your other filters in every view. **Reset filters** restores the full dataset.

**Publish report** starts with a private summary of the current selection. **Preview** opens
the generated HTML in a sandbox. **Download HTML** saves it locally. The summary includes
column names, frequency counts without text labels, distributions, correlations and exact
numeric and date statistics. Check the report name, column names, small groups and extrema
for sensitive information before sharing. The summary leaves out source rows, text values,
filter terms and individual scatter points.

Choose **Include raw data** to let readers search, filter and extract all columns of the
selected rows. Only the generated HTML is published. It uses the usual page sandbox,
version history, access controls and upload size limit. Publishing another version keeps
earlier versions and existing share links available. On a private report, all
[named collaborators](collaborators.md) can read every published version,
including any rows it contains. Only the owner and invited editors can add versions.

In **Publish report**, check **Include finding as evidence** to keep the
displayed calculation and sample size with the report. **Columns** uses
the selected column’s missing count. **Relationships** uses the selected
numeric pair’s correlation when defined. Check the proposed metric before
publishing. A summary still excludes row labels and search terms. The
[Claims comparison](versions.md#compare-report-claims) can follow the same
metric across versions.

Use UTF-8 text and a header row for CSV. JSON accepts arrays of records, rows or values, equal-length
column arrays, a wrapped array of records and JSON Lines (`.jsonl` or `.ndjson`).
Nested fields display as JSON. Dates use ISO format and zone-less timestamps use UTC.
Local limits are 64 MiB per file, 128 MiB of uncompressed Parquet column data, 500,000
rows, 256 columns and 5 million cells. The Parquet reader ships with HTML Server.

## Publish a folder as one site

Choose **Upload → Publish a folder** in the browser, or pass the folder to the CLI. The folder needs an `index.html` at its root. Stylesheets, scripts, images, fonts, data files, and nested pages keep their relative paths. Use relative URLs in the build (for example, `./assets/main.js`). An address starting with `/` points to the server root.

```bash
html-server put ./dist "First dashboard" --name reports/dashboard.html
html-server put ./dist "Update the chart" --name reports/dashboard.html --base 1
```

The first command publishes one page at `/reports/dashboard.html`. The second creates v2 at the same address. Opening `/reports/dashboard.html?v=1` still loads the original chart. Restoring v1 also restores its files. Publishing a complete folder replaces its file list for the new version. Uploading just an updated entry page keeps the files from the preceding version. Without `--name`, a directory named `dist` publishes as `dist.html`.

Publish the built output. The server serves static files, with the same sandbox and visibility settings as other pages. A folder upload accepts up to 512 files within the server's existing request limit (16 MiB on Node, about 1.9 MiB on Cloudflare, including base64 and JSON). The browser and CLI skip hidden entries and `node_modules`. The CLI also skips symlinks inside the folder.

HTTP clients can send `PUT /api/bundles/<name>.html` with a body like `{"files":[{"path":"index.html","base64":"PHA+SGk8L3A+"}]}`. MCP clients can pass the same `files` array to `publish_page` with the published page name.

Use [targeted file changes](mcp-maintenance.md) to keep unmentioned files. Over
HTTP, `PATCH /api/bundles/<name>.html` takes a required `base_version` and an
array of `changes`. The entire batch commits as one version or leaves the page untouched.

## Rich links and embeds

Paste a public page URL into a chat or document that supports link previews to show its title and description. The server reads descriptions from HTML metadata, Markdown frontmatter, or notebook metadata. A URL with `?v=1` describes that version.

To embed a public page in another site, open the page, choose **Latest version** or **Fixed at vN**, then select **Copy embed**. Paste the copied iframe into the destination. Latest follows future publishes. Fixed keeps the selected version, including its bundled files. These public sharing controls apply to deployments that allow anonymous reads.

## Folders and moving pages

Publish under any non-reserved folder, including nested folders:

```bash
html-server put report.html --folder research
html-server put report.html --name research/experiments/report.html
html-server mv research/report.html archive/report.html
html-server mv archive/report.html research/    # keep the file name
html-server cp research/report.html drafts/      # a private copy of your own, at v1
html-server ls --folder research
html-server sync ~/notes --folder research
```

A nested page opens at `/research/report.html`; `/pages/research/report.html` also
works. A page in a folder keeps its file extension in its name (`research/report.html`;
`research/report` is refused), so no page's name can read as another page's route:
`/api/artifacts/plan/comments` is always `plan`'s comments. Reading still forgives the
extension (`/research/report` opens `research/report.html`), and a top-level name may
leave it off. `/research/` is an automatic contents page with subfolders, search,
sorting, and grid/list views. It shows direct children by default; **Include
subfolders** shows descendants, and searches always include them. Folder names also
become links in the explorer and breadcrumbs. The home page still shows all pages. The
home page and folders show 24 cards at a time, featured pages first, with **Previous** and
**Next** under them (`?page=2`); those keep the search, tag, order and layout, and a new
search or order starts again at page 1. The line above the cards counts every page or match
you can see, and says which page this is.

Use **Move…** on a page (through its review screen), or **Select → Move…** for a
selection. The dialog previews destination addresses and lets you choose or type a
folder. Only owners may move pages. A bulk move either succeeds entirely or changes
nothing. Occupied addresses are never overwritten; moves keep the file extension (a
page named without one, like `trip-plan`, takes `.html` into a folder).
Folders are inferred from their pages. An explicit team assignment also gives an empty folder a contents page for its members and admins.

Moves keep versions, comments, tags, view counts, visibility and share links. Old
page addresses redirect to the latest address, including version query parameters.
Old addresses remain reserved until the page is permanently deleted. Publish later
edits to the current address: writes to an old address are refused. Moves appear in
History separately from content versions. Each version retains its original base
address for relative links; restoring a version preserves that base too. An HTML page
shown away from where it was written (after a move, or through a share link) gets a
`<base>` at that address, and its links to `#sections` still stay on the page. HTML
with its own `<base>` keeps that explicit setting.

Sync tracks the source file separately from the published address. If you rename a
file or move a directory locally, sync moves matching pages, preserves their
history and redirects the old URLs. A page you moved independently on the server
keeps its chosen address. A move alone adds no content version, except for the
existing case-only rename behavior. See [how sync matches files](sync.md#sync-changes-and-install-hooks).

Syncing the same vault from another checkout or folder keeps the pages an older sync made with flat
names, as long as the page was synced from that file's path and you can edit it; any
other page that happens to have the flat name is left alone. Existing flat sync
addresses can be migrated explicitly:

```bash
html-server sync ~/notes --migrate-paths --dry-run
html-server sync ~/notes --migrate-paths
```

Migration uses the current local folder structure (and optional `--folder`), so it
also resets earlier server-side moves to that structure. Ordinary sync preserves
them. Assets keep their existing `/assets/<name>` addresses. Folder pages obey page
visibility; sharing one private page does not share its folder or siblings. Custom
folder introductions are not part of this first version.

For HTTP clients, use `POST /api/moves` with
`{"moves":[{"from":"report.html","to":"research/report.html"}]}`.
`GET /api/folders` lists visible folders, and `GET /api/artifacts?folder=research`
filters pages recursively (`&recursive=0` for direct children). MCP supports folder
paths in `publish_page`, folder filters in search/list, and the `move_pages` tool.

## HTML pages

Any single-file HTML page: reports, explainers, dashboards, small tools. A page's
JavaScript runs, in a sandbox that keeps it away from the API and your sign-in.

**Opened from a link outside the site** (typed, bookmarked, shared in chat or email, or a link
inside another page), or from a card on the home page, a page is shown on its own under the
**page bar**: one slim bar of the site's, then the page as it was written, with the rest of
the window to itself. **Opened from the site's other links** (the sidebar, search, backlinks, the
graph), or with `?frame=1`, it sits
in the site's frame: the top bar and sidebar, a title bar with its
tags, history, comments, **Copy HTML** and "full page ↗", then the page itself in its own
design, then its local graph and backlinks. The frame grows to the page's full height, so
the whole thing scrolls as one page: natively with [responsive
iframes](https://developer.chrome.com/blog/responsive-iframes) (`frame-sizing:
content-height`; the server adds the page's opt-in meta tag) where the browser has them,
otherwise by a small script that reports the page's height. Pages built to fill the window
(100vh or `height: 100%` layouts, `overflow: hidden`) stay at window height, as does any
page with `<meta name="html-server-frame" content="window">`. ⌘K inside the page opens
search, as on every page (unless the page uses those keys itself), and a link it follows
opens in the tab, so the address, title bar and sidebar go with it; links to a new tab or
window, and ⌘-clicks, are the browser's as always.

Only browser tabs get the frame or the page bar. Iframes, gallery previews, the review page, curl and
other clients get the page itself, as does `?raw=1`, and neither the frame nor the bar is counted as a view:
the page loading inside it is.
The server tells a link on its own pages from any other by the browser's `Sec-Fetch-Site`
header, so the address stays the same either way: copying it from a framed page shares the
page on its own.
A gallery preview runs the page's scripts and nothing more, whatever `--sandbox-allow`
adds: a card can't open windows, show alerts or send the gallery's tab elsewhere.

### Links to a tab

The address bar follows the tab, slide or section open in an HTML page, so the address, or
**Copy link**, brings a reader to the same one. Review links (`/review/report.html#costs`) and
share links open it too. Nothing is needed in the page if it does any of these:

- keeps its tab in the address as `#costs` or `#tab=costs`, with links, `location.hash` or `history`;
- keeps it in the query as `?tab=costs`. Review shows the page without its query;
- never touches the address, but has tabs the server can recognise: `role="tab"`, `data-tab`, a
  class such as `tab`, `tab-btn` or `tablinks`, or radio buttons in a group named for tabs. Their
  name in the address is the panel they open (`href`, `aria-controls`, `data-tab`, or the name in
  `onclick="show('costs')"`), else their `id` or their text.

For any other kind, set `location.hash` when a tab opens, and read it on startup and on
`hashchange`. `#comments` and `#main-content` belong to the site, so give a tab another name.
`?raw=1` is the page as written, with only the address it keeps itself.

### Copy this view

**Copy this view** in the page menu or frame copies a link to the version
on screen, including the state declared by the author. The link grants no
access. A recipient still needs permission to read a restricted page.

```html
<meta name="html-server-view" content="threshold,cost">
```

Use `#threshold=0.70&cost=2` for this example. Read the fragment on startup
and on `hashchange`, and update it as controls change. Set `content="anchor"`
instead for a section such as `#rule-7`. Under the page bar and in the
frame, opted-in pages receive the filtered fragment and the server's version and embed parameters. Declare up to 16
comma-separated keys without spaces. Start each key with an ASCII letter and
use up to 40 letters, digits, underscores or dashes in total. Examples inside
comments, scripts and templates leave the page's own query and fragment intact.
Each value or anchor can contain up to 160 ASCII letters,
digits, dots, underscores and dashes. Keep secrets out of URLs.

**Remix** opens a source editor from a gallery example’s frame or a standalone
HTML page. Choose **Preview HTML** to run the edited page in a sandbox that
can still make external requests. **Save private copy** requires a new name.
It records the source version or example digest in the version note. Review
that note before sharing the copy. For a bundled site, **Duplicate…** preserves
the other files too.

**Gallery cards** take their text and first tag from the page:

```html
<meta name="description" content="One sentence for the card.">
<meta name="category" content="data-viz">
```

**The page bar** has the page's name, whose it is, **Comments** and **Share**. The name opens
a menu: when it was last edited and which version is on show, **Copy link** (a private page's
owner gets its share link), **Download**, **Open in site** (the frame), **Page alone**
(`?raw=1`: the page with nothing of the site's, as a share link, an embed and curl get it) and
**History**. **[Activity](managing-pages.md#activity)** shows who has viewed the page. Admins get **Feature** or **Stop featuring**. The page's owner gets
**Rename or move…** and **Move to trash**. Anyone signed in can choose **Pin for me**
to add a personal pin. **Duplicate…** makes a private copy starting at v1 for any
signed-in reader (`html-server cp FROM TO`, or `duplicate_page` over MCP). **Comments**
opens that version's comments beside the page, to read, add, reply to and resolve without
leaving it; sign in there with a token, as on the review page. An old version says "v2 of 6 ·
see current" in the bar. The bar is the site's own page and the page under it stays
sandboxed, so nothing in the bar (your sign-in, the menu, the comments) is in the page's reach.
On a phone the bar keeps its buttons as icons. A page that keeps data also has
**[Saved data](page-data.md#what-readers-see)**: what it saved that is only yours, and what others see.

**Share**, here and in Review, shows who can open the page and what each may do, then **Copy link**. A private
page's owner sees everyone invited, whether a share link opens it, and how many limited
links still work. The owner invites people there, changes their
roles and removes them, and **Limited links…** is there too. The owner
can switch the page between private, team and public, or **Reset** the share link so the
old one stops working. Each asks first. A team page lists its members. Someone invited to a private page sees only the owner and their own role.

**Contents sidebar.** Opened on its own (under the page bar, `?raw=1`, or a share link), a page with at least
3 `<h2>`/`<h3>` headings gets a table of contents: pinned in the left margin when there's
room (a centred, readable-width article), otherwise a "Contents" button. It highlights the
section you're reading, and headings without an `id` get one. It's added only at display
time (`public/toc.js`, in a shadow root so styles can't clash); stored versions, source,
diffs and search never include it. `<meta name="toc" content="off">` turns it off for a
page, `?toc=0` for one view, and pages with their own `<nav class="toc">` are left alone.

## Markdown notes

Upload a `.md` file and the server renders it as a page of the site, laid out like a
Quartz page: breadcrumbs, date and reading time, tag pills, then the note, with a right
sidebar holding a live local graph, the table of contents and **backlinks** (every page
linking here, Markdown or HTML).

- **Frontmatter** sets the title, `tags`, `description` and `aliases` (`draft: true` or
  `publish: false` keeps a note out of `sync`). Without a title, the first `# heading` or
  the file name is used.
- **`[[Wikilinks]]`** (`[[Note]]`, `[[Note|text]]`, `[[Note#Heading]]`) resolve by name to
  notes, notebooks **or** HTML pages, ignoring case. A page in the trash, or one the reader
  can't see, never takes a link: the next page with that name does. A link to a page that
  doesn't exist yet is drawn faded, as in Quartz. Ordinary Markdown links to other pages
  count too, relative paths included: in a synced folder, `../finance/profile.md#savings`
  goes to the page made of that file, as it does on GitHub or in an editor.
- **Obsidian/Quartz callouts** (`> [!warning] Title`, foldable with `-` or `+`),
  `==highlights==`, task lists, tables, and code blocks with syntax highlighting.
- **Images and PDFs** are assets, embedded with `![[diagram.png]]`, `![[diagram.png|800]]`
  or `![](img/diagram.png)` (uploaded by `sync`, or `PUT /api/assets/<name>`). Images over
  3 MB link instead of embedding. An asset is shown to whoever uploaded it and to anyone
  who can see one of the uploader's pages that shows it, a private note's share link
  included. Only the owner or an editor who already has access may authorize an asset
  reference; naming a private file in someone else's public page does not publish it.
  Owner-authorized references in readable historical versions continue to grant access.
- **Copy markdown** copies the note's source. Diffs show the Markdown; frontmatter tags
  follow the note, and tags you add by hand stay.
- **Edit** (beside Copy markdown, on the current version) opens the note's Markdown beside
  a preview that follows what you type, drawn by the server as the saved note would be.
  Everyone with the editor open edits the same text at once: you see each other's typing
  as it happens, a caret with a name for each of the others, and who's there in the header.
  The browser keeps a recovery copy on this device until the server confirms the draft
  was saved. **Saved on this device** means some typing still needs to reach the server.
  Keep the tab open if browser storage is unavailable. When you reconnect, changes
  to the same draft and version are sent automatically. If someone replaced the note
  or you closed the tab offline, compare the local text with the current note before
  restoring it, copying it elsewhere or discarding it.
  **Save as new version** (or ⌘S) makes the next version of everyone's changes, with a line
  on what changed. A draft nobody has touched for two minutes is saved as a version on its
  own, noted "autosaved". If a version is made some other way meanwhile (an upload, `put`,
  an agent), a draft with no changes takes it in; one with changes says so and offers to
  start from it, and saving over it is refused, as an upload from an older version is.
  Whoever may add versions may edit: the owner, a member of the page's team, or anyone
  signed in under [open editing](versions.md#open-editing); others who can read the note
  watch. A note kept in step with a folder by `sync` is edited in its folder, and a
  notebook in Jupyter, so neither has the link. If the server can't be reached live (a
  proxy that drops WebSockets), the editor works on your text alone, as before.

## Jupyter notebooks

Upload an `.ipynb` and it becomes a page like a note, rendered from the notebook as saved:

- **Markdown cells** render as notes do: wikilinks, callouts, headings in the contents
  sidebar, backlinks, and pasted (`attachment:`) images.
- **Code cells** are highlighted (Python, JavaScript/TypeScript, shell, SQL and R; other
  languages plain), with their `In [n]` prompts. The meta line shows the kernel and
  number of code cells.
- **Saved outputs:** printed text, `Out [n]` results, HTML (pandas tables; charts like
  Plotly or Bokeh whose JavaScript is in the output), PNG/JPEG/SVG images, Markdown, JSON,
  and errors (tracebacks without their terminal colours).
- **Title, tags and description** come from a first raw cell of YAML frontmatter (as
  Quarto and Jupytext write it), or the notebook's metadata, else the first `#` heading.
- **Search** covers Markdown cells, code and short text outputs; **diffs** compare cells,
  not JSON; **Copy notebook** copies the `.ipynb`. Notebook formats 3 and 4 are read.
- **Nothing runs:** there's no kernel. Widgets that need one (ipywidgets) show their saved
  fallback, outputs that load their library from the web when the page opens may not draw
  inside the sandbox, and LaTeX shows as text.
