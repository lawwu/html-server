# HTML Server

Host, version, search and link **HTML pages, Markdown notes and Jupyter notebooks** in one
place, with a site that looks and works like [Quartz](https://quartz.jzhao.xyz): a sidebar
explorer, ⌘K search, hover previews, backlinks and a graph of how everything links.

Push a file and it becomes a page, and every push is a new version you can view, diff and
restore. Publish from the command line, from Claude and other AI apps over MCP, or with
curl, or sync a whole notes repo on every git commit. Everything is public unless you mark
it private, and a page's URL is its file name.

It runs on Node.js 24 or newer, on Node's built-in SQLite, with three runtime dependencies
(`marked` for Markdown, `yaml` for sync exclusions and `openid-client` for single sign-on);
on [PostgreSQL](#postgresql) if you'd rather keep the data there; or on Cloudflare Workers
with one command.

```bash
npm install -g github:lawwu/html-server#latest   # puts `html-server` on your PATH
html-server serve                                # first run: makes you an admin and signs the CLI in
html-server put page.html "first draft"          # → http://127.0.0.1:8765/pages/page.html
```

Every running server documents itself at **`/docs`**: the command line, MCP and the HTTP
API on one page (the same page as Markdown at `/docs.md`). That page, this README, the
changelog and the example gallery are also online at
**[lawwu.github.io/html-server](https://lawwu.github.io/html-server/)**, drawn by HTML Server
itself (see [The docs site](#the-docs-site)).

## Contents

- [Install and run](#install-and-run)
- [Publishing: the browser, CLI, AI apps, curl](#publishing-the-browser-cli-ai-apps-curl)
- [What you can host](#what-you-can-host): [HTML pages](#html-pages), [Markdown notes](#markdown-notes), [Jupyter notebooks](#jupyter-notebooks), [page types](#page-types), [page data](#page-data), [syncing a folder or Quartz repo](#syncing-a-folder-or-quartz-repo)
- [The site](#the-site)
- [Versions, history and review](#versions-history-and-review)
- [Users and admins](#users-and-admins), [teams](#teams)
- [Single sign-on](#single-sign-on)
- [Docker](#docker)
- [Deploy to Cloudflare](#deploy-to-cloudflare)
- [PostgreSQL](#postgresql)
- [Backups and updating](#backups-and-updating)
- [Behind a reverse proxy](#behind-a-reverse-proxy)
- [Replacing an existing page service](#replacing-an-existing-page-service)
- [HTTP API](#http-api)
- [Design notes](#design-notes) · [The sandbox](#the-sandbox) · [Files](#files) · [The docs site](#the-docs-site) · [Versioning](#versioning) · [License](#license)

## Install and run

```bash
npm install -g github:lawwu/html-server#latest
```

From a clone, `npm link` does the same. `#latest` is the newest release; without it you get
the newest commit on `main`, which includes Dependabot's updates as soon as they merge,
before any release (see [Versioning](#versioning)).

**From your own server,** with no GitHub access needed: every server offers the command line
it runs, as an npm package (`GET /api/cli` says where), so people install it from the
server they use:

```bash
npm install -g https://YOUR-SERVER/api/cli/html-server.tgz
```

That gets the version the server runs, and `html-server login` says when the two no
longer match, after the server is upgraded, with the same command to catch up. npm still
fetches the package's dependencies (`marked`, `yaml`, `openid-client`) from your npm
registry or its mirror. The served package leaves out the optional PostgreSQL driver: a
server on PostgreSQL installs from GitHub or runs the [Docker image](#docker). The address
works without signing in, with [single sign-on](#single-sign-on) on too, since npm can't
sign in and it's the same MIT code as here; the **Account** page and `/docs` show the
command with your server's address. A server on Cloudflare can't offer it (the Worker
has no copy of its own code to pack), and `/api/cli` gives the GitHub command instead.

**On the machine that runs the server**, start it:

```bash
html-server serve
```

The first time, with an empty database, it creates an admin named after your computer
account and signs the CLI in, so `html-server put page.html` works right away. Nothing
goes in your shell profile. The server binds to 127.0.0.1 by default; pass
`--host 0.0.0.0` only behind something like Tailscale. Its data lives in
`~/.html-server/artifacts.db` (`HTML_SERVER_HOME` moves the folder, `--db` uses another
file), outside the code, so reinstalling can't lose it. Or set `DATABASE_URL` to keep it
in [PostgreSQL](#postgresql).

**On any other machine,** or as another user, sign in once:

```bash
html-server login
```

It asks for the server's URL and your token (typing is hidden), checks them and saves
them to `~/.html-server/credentials.json`, readable only by you. `html-server logout`
forgets them. For scripts and CI, `login --url URL --token TOKEN` skips the questions,
or `HTML_SERVER_URL` and `HTML_SERVER_TOKEN` override the saved login for one shell.

`html-server --help` lists every command, and `html-server help sync` (or
`sync --help`) shows one. Rather not install Node? Run the [Docker image](#docker). Rather
not run a server? [Deploy to Cloudflare](#deploy-to-cloudflare).
In Claude Code, `.claude/launch.json` has an `html-server` entry that starts it in the
browser pane.

## Publishing: the browser, CLI, AI apps, curl

**The browser.** Press **Upload** on the home page, or drop files anywhere on it: HTML
pages, Markdown notes and notebooks, and the images and PDFs notes embed. Pick a folder (on
a folder's own page it starts there), add a version note, and tick **Private** if a page
should be. A file you already have becomes a new version. Each name comes from its file,
with spaces as dashes (`Trip Plan.html` becomes `Trip-Plan.html`), and can be changed before
uploading. The first time, paste your token; the browser keeps it for this site, as it does
for comments, until you press **Sign out** in the top bar. Nothing to install, so it suits a server running in [Docker](#docker) or on
[Cloudflare](#deploy-to-cloudflare). Use **Publish a folder** to upload one prebuilt static site as a single version. Use `sync` to keep a collection of separate pages in step with a local folder.

**The CLI:**

```bash
html-server put trip-plan.html "drop the rental car"   # a page; the note goes with the version
html-server put weekly-review.md                         # a Markdown note
html-server put analysis.ipynb --private                 # a notebook, private
html-server sync ~/github/my-garden --install-hook       # a folder or Quartz repo, on every commit
```

`put` prints the page's link and its review link. `--base N` refuses the upload if
someone added a version after vN (see [Open editing](#open-editing)).

**Claude and other AI apps (MCP).** `html-server mcp` runs HTML Server as an MCP server;
apps start it themselves and it uses the same login as the CLI, so sign in (or run the
first `serve`) once beforehand.

```bash
claude mcp add html-server -- html-server mcp
```

For Claude Desktop (Settings → Developer → Edit Config, then restart the app), use full
paths, because apps don't see your shell's PATH:

```json
{
  "mcpServers": {
    "html-server": { "command": "/opt/homebrew/bin/node", "args": ["/Users/you/github/html-server/src/cli.js", "mcp"] }
  }
}
```

Tools: `publish_page` (HTML, Markdown or a notebook), `search_pages`, `list_pages`,
`get_page`, `page_history`, `diff_versions`, `restore_version`, `list_comments`,
`add_comment`, `tag_pages`, `move_pages`, `duplicate_page`, `feature_page`, `list_teams`, `server_info`, for [page data](#page-data) `get_page_data`, `set_page_data` and `delete_page_data`, and for [page types](#page-types) `list_page_types`, `create_from_type`, `get_page_content` and `update_page_content`. **Only `public: true` publishes a new MCP page publicly.** A new page with a named or
inherited team defaults to team visibility. Other new pages are private. To keep a new
page owner-private in a team folder, pass `public: false` and omit `team`. A new version of
an existing page keeps that page's visibility (`public: true` makes it public). Editing goes
`get_page`, then `publish_page` with `base_version` under the exact name `get_page` gave, so
two agents can't silently overwrite each other; a name that only finds another page
(`report` while `report.html` exists) is refused with the name it may mean, rather than
becoming a second page.

**Coding agents** can also just use the CLI: a line in your `CLAUDE.md` (or a skill) saying
"publish HTML pages with `html-server put`" is enough. Decide there which kinds of content
the agent may publish publicly, and which only with `--private`.

**curl** works too: `curl -T trip-plan.html -H "Authorization: Bearer $HTML_SERVER_TOKEN" $A/api/artifacts/`.
See [HTTP API](#http-api).

## What you can host

Every page, whatever its kind, gets versions, search, tags, comments, views, the graph,
featuring and a stable URL: `/pages/<file name>`, with the extension optional
(`/pages/trip-plan` finds `trip-plan.html`).

### Publish a folder as one site

Choose **Upload → Publish a folder** in the browser, or pass the folder to the CLI. The folder needs an `index.html` at its root. Stylesheets, scripts, images, fonts, data files, and nested pages keep their relative paths. Use relative URLs in the build (for example, `./assets/main.js`). An address starting with `/` points to the server root.

```bash
html-server put ./dist "First dashboard" --name reports/dashboard.html
html-server put ./dist "Update the chart" --name reports/dashboard.html --base 1
```

The first command publishes one page at `/reports/dashboard.html`. The second creates v2 at the same address. Opening `/reports/dashboard.html?v=1` still loads the original chart. Restoring v1 also restores its files. Publishing a complete folder replaces its file list for the new version. Uploading just an updated entry page keeps the files from the preceding version. Without `--name`, a directory named `dist` publishes as `dist.html`.

Publish the built output. The server serves static files, with the same sandbox and visibility settings as other pages. A folder upload accepts up to 512 files within the server's existing request limit (16 MiB on Node, about 1.9 MiB on Cloudflare, including base64 and JSON). The browser and CLI skip hidden entries and `node_modules`. The CLI also skips symlinks inside the folder.

HTTP clients can send `PUT /api/bundles/<name>.html` with a body like `{"files":[{"path":"index.html","base64":"PHA+SGk8L3A+"}]}`. MCP clients can pass the same `files` array to `publish_page` with the published page name.

### Rich links and embeds

Paste a public page URL into a chat or document that supports link previews to show its title and description. The server reads descriptions from HTML metadata, Markdown frontmatter, or notebook metadata. A URL with `?v=1` describes that version.

To embed a public page in another site, open the page, choose **Latest version** or **Fixed at vN**, then select **Copy embed**. Paste the copied iframe into the destination. Latest follows future publishes. Fixed keeps the selected version, including its bundled files. These public sharing controls apply to deployments that allow anonymous reads.

### Folders and moving pages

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
home page and folders show 48 cards at a time, featured pages first, with **Previous** and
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

Sync tracks the original source file separately from the published address, so a
server-side move survives subsequent syncs and pruning. Renaming a file locally is
not automatic rename detection: sync treats that as a new source file. Syncing the same
vault from another checkout or folder keeps the pages an older sync made with flat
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

### HTML pages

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

**Gallery cards** take their text and first tag from the page:

```html
<meta name="description" content="One sentence for the card.">
<meta name="category" content="data-viz">
```

**The page bar** has the page's name, whose it is, **Comments** and **Share**. The name opens
a menu: when it was last edited and which version is on show, **Copy link** (a private page's
owner gets its share link), **Download**, **Open in site** (the frame), **Page alone**
(`?raw=1`: the page with nothing of the site's, as a share link, an embed and curl get it) and
**History**. The page's owner, signed in, also gets **Feature**, **Rename or move…** and
**Move to trash**, and anyone signed in gets **Duplicate…**: a private copy of their own to
change, starting at v1 (`html-server cp FROM TO`, or `duplicate_page` over MCP). **Comments**
opens that version's comments beside the page, to read, add, reply to and resolve without
leaving it; sign in there with a token, as on the review page. An old version says "v2 of 6 ·
see current" in the bar. The bar is the site's own page and the page under it stays
sandboxed, so nothing in the bar (your sign-in, the menu, the comments) is in the page's reach.
On a phone the bar keeps its buttons as icons.

**Contents sidebar.** Opened on its own (under the page bar, `?raw=1`, or a share link), a page with at least
3 `<h2>`/`<h3>` headings gets a table of contents: pinned in the left margin when there's
room (a centred, readable-width article), otherwise a "Contents" button. It highlights the
section you're reading, and headings without an `id` get one. It's added only at display
time (`public/toc.js`, in a shadow root so styles can't clash); stored versions, source,
diffs and search never include it. `<meta name="toc" content="off">` turns it off for a
page, `?toc=0` for one view, and pages with their own `<nav class="toc">` are left alone.

### Markdown notes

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
  **Save as new version** (or ⌘S) takes a line on what changed. It never overwrites: if
  someone saved while you were editing, the save is refused, your text stays where it is,
  and **Load the current version** lets you carry your changes over by hand. What you typed
  survives a reload of that tab. Whoever may add versions may edit: the owner, or anyone
  signed in under [open editing](#open-editing). A note kept in step with a folder by
  `sync` is edited in its folder, and a notebook in Jupyter, so neither has the link.

### Jupyter notebooks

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

### Page types

A page type is a ready-made page that draws a small JSON document, its **content**. You
(or an agent) write only the content; the server writes the page from the type's template.
A deck or a dashboard is then a few kilobytes of JSON instead of a whole HTML page, every
one looks the same, and changing it sends only the new content. Two ship with HTML Server:

- **`slides`**: a deck shown one slide at a time, scaled to the window. ← → (or space, or a
  swipe) to move, **N** for speaker notes, `#3` in the address for slide 3, and one slide
  per page when printed or saved as PDF. A slide draws what it's given: `kicker`, `title`,
  `subtitle`, `text`, `bullets`, `columns`, `stat` (one big number), `quote` with `source`,
  `code`, `table`, `image`, and `notes` for the speaker.
- **`dashboard`**: headline `tiles` (a value, its change, and whether that's good), bar and
  line `charts` (up to four series, each with a table of its values underneath), sortable
  `tables`, `notes`, and the `sources` behind the numbers.

```bash
html-server types                                  # the types
html-server types slides > deck.json               # an example of its content, to change
html-server new slides talks/q3-review.html deck.json "first cut" --private
html-server content get talks/q3-review.html > deck.json
html-server content put talks/q3-review.html deck.json "add the ask" --base 1
```

A typed page is an HTML page like any other: it has versions, comments, tags, search (by
its content), a share link, and the same sandbox. Each version is the type's template as it
was then with that version's content set into it, so an old version looks as it did, and a
page picks up a newer template the next time its content changes. **Show changes** and
`diff` compare the content, a value to a line. Content a type doesn't draw (a misspelt
property, a string where a number goes) is refused with the place it's at, and nothing in
the content is ever drawn as markup. A page keeps its type; `title`, `description` (or
`subtitle`) and `category` become the page's title, card text and tag. Content is at most
1 MB. Over MCP: `list_page_types`, `create_from_type`, `get_page_content` and
`update_page_content`; over HTTP, `GET /api/types` and `/api/artifacts/<name>/content`.
Use `GET` to read, `POST` to create only if the name is free, and `PUT` to publish or update. Each type's example is in the gallery
(`/gallery/type-slides.html`, `/gallery/type-dashboard.html`).

### Page data

An HTML page can keep what its readers do on it: a vote, a name on a sign-up sheet, the
steps someone has ticked, a label on each item of a review queue. The page says so with one
tag, and gets `window.htmlServer.data`:

```html
<meta name="html-server-data" content="">
<button id="yes">I'm coming</button> <ul id="going"></ul>
<script>
const data = window.htmlServer.data;
async function draw() {
  const all = await data.get('rsvp', { scope: 'each' });          // every reader's own answer
  document.getElementById('going').replaceChildren(...all.filter((r) => r.value).map((r) =>
    Object.assign(document.createElement('li'), { textContent: r.by + (r.mine ? ' (you)' : '') })));
}
document.getElementById('yes').onclick = () => data.set('rsvp', true, { scope: 'each' }).then(draw);
if (data.available) draw();
</script>
```

Three scopes, by who a value belongs to:

| Scope | What it is | For |
|---|---|---|
| `mine` (the default) | One value a key for each reader, read only by them | Ticked steps, a draft, preferences |
| `each` | One value a key for each reader, read by everyone, with whose it is (`by`, and `mine` on your own) | Votes, sign-ups, labels: nobody can change another's |
| `shared` | One value a key, read and written by everyone | A list everyone adds to, numbers an agent feeds the page |

`data.get(key, { scope })` gives `{ value, rev, updated_at, by }` or null (in `each`, a list
of every reader's); `data.list({ scope })` every key; `data.set(key, value, { scope })`
takes any JSON; `data.delete(key, { scope })` removes your own. For a `shared` value that
several people change, pass `{ ifRev: item.rev }` (`0`: only if it isn't there) and the write
is refused if someone changed it since, so nobody's addition is lost.
`htmlServer.viewer()` gives `{ name }` for a signed-in reader, else null.

**Who may write.** Anyone who can read the page reads its data. `mine` is open to every
reader, signed in or not (a browser that isn't keeps an id of its own). `each` and `shared`
take a signed-in reader, and every write records who made it. A page can change that in its
tag: `content="shared-write=anyone"` lets guests write them too (anyone on the internet, on
a public server: there is no rate limit), and `content="shared-write=owner"` keeps `shared`
for the owner, so readers answer in `each` and only the owner or their agent sets what the
page shows. The owner can always write, and empty a scope. A page without the tag takes
data only from its owner.

**Where it works.** The page is sandboxed and holds no credential: it asks the site's page
around it, which calls the API as the viewer for that page alone. So data works under the
page bar and in the site's frame; on its own (`?raw=1`), by a share link or embedded on
another site, `data.available` is false and every call rejects: say so in the page. Data
belongs to the page, not to a version: it survives new versions and a move, isn't copied by
**Duplicate**, and goes when the page is purged. A value is at most 64 KB as JSON; a page
keeps 1,000 shared keys, 100 for each reader, and 5 MB in all, measured in UTF-8 bytes.
Deleting an account removes its `mine` and `each` entries across pages.

**From outside the page:** an agent or a script reads what people answered and feeds a page
without publishing a version.

```bash
html-server data ls rsvp.html --scope each           # who answered what
html-server data set dashboard.html numbers '{"signups": 4812}'
html-server data get dashboard.html numbers
html-server data rm rsvp.html --scope each           # the owner empties a scope
```

Over MCP: `get_page_data`, `set_page_data` and `delete_page_data`; over HTTP, `GET`, `PUT`
and `DELETE /api/artifacts/<name>/data`.

**An example to start from:** `/gallery/page-data-team-lunch.html` uses all three scopes in
one page: a poll (`each`), a list everyone adds to (`shared`, with `ifRev`) and a checklist
of your own (`mine`). The gallery's examples aren't pages of yours, so there it runs on
sample answers and says so; `html-server put gallery/page-data-team-lunch.html` (from a
clone, or save it from the gallery) and open it on your server to keep real ones.

### Syncing a folder or Quartz repo

`sync` uploads a Quartz repo, an Obsidian vault or any folder of notes, notebooks, HTML
pages and images, one way:

```bash
html-server sync ~/github/my-garden --dry-run        # see what would happen
html-server sync ~/github/my-garden --prune          # upload new and changed files; trash deleted ones
html-server sync ~/github/my-garden --install-hook   # re-sync on every git commit and pull
```

- **A Quartz repo is recognised** by its `quartz.config.yaml` (or `.ts`) next to
  `content/`. Sync then reads `content/` and honours the config's `ignorePatterns`. Any
  other folder is read as is, skipping hidden folders (`.obsidian`, `.git`,
  `.ipynb_checkpoints`). File and directory symlinks are skipped, including links inside
  the selected folder. YAML block and inline exclusion lists are supported; invalid
  exclusions abort before uploads or pruning. TypeScript configs must use a literal list
  of quoted strings for `ignorePatterns` and are never executed.
- **Pages keep their folders:** `plugins/Backlinks.md` becomes `/plugins/Backlinks.md`.
  `/plugins/` automatically lists the folder's pages and subfolders. Existing synced
  pages keep their old addresses until you run `sync DIR --migrate-paths`; the old URLs
  then redirect. A folder's `index.md` remains a regular note in the listing, and
  `[[features]]` links to `features/index.md`, as it did when sync named it `features.md`.
- **Assets need unique file names across the folder.** `a/chart.png` and `b/chart.png`
  both publish as `chart.png`. Sync refuses such collisions before uploading, moving or
  pruning anything, including in `--dry-run`; it names both files so you can rename one.
  Names differing only in case or in spaces replaced by dashes also collide.
- **`[[Wikilinks]]` resolve the way Quartz does:** `[[Backlinks]]` finds the note named
  Backlinks wherever it lives (the shortest path wins if several do), `[[plugins/Backlinks]]`
  goes exactly there, `aliases` work, and `[[tags/plugin/emitter]]` goes to that tag.
  Nested tags (`plugin/emitter`) become `plugin-emitter`.
- **Re-runnable:** unchanged files are skipped, changed ones become new versions, and
  drafts stay out. In a git checkout, each new version's note is the commit message that
  last touched the file.
- **`--prune`** trashes pages that came from this folder but whose file is gone (they can
  be restored), however many the folder has; pages uploaded any other way are never
  touched. An existing empty source folder can be pruned too. A file renamed only in case (`Notes.md` → `notes.md`) renames its page.
- **`--install-hook`** adds `post-commit` and `post-merge` hooks, so every commit and every
  `git pull` re-syncs in the background (with `--prune`); output goes to
  `~/.html-server/sync.log`. Delete the hook files to stop. An existing hook of your own is
  left alone, and you're shown the line to add.

The repo stays where you write; the server keeps a versioned, searchable, linked copy.
Tested against Quartz's own documentation: 111 notes and 15 images, every wikilink
resolving.

## The site

The pages the server draws borrow Quartz's default theme (MIT): its colours, its
typefaces (Schibsted Grotesk, Source Sans 3, IBM Plex Mono, served from this server under
the SIL Open Font License, licences in `public/fonts`) and its three-column layout.

- **Top bar** on every page: the title, the running version (linking to its release), the
  site's sections (Pages, Graph, Stats, Gallery, Docs, About), search, a light/dark switch,
  and who you're signed in as, with **Sign out**. It's on the review page too.
- **Left sidebar** under it on every page: an **explorer** of your folders and pages. Every
  page has the same frame, so nothing shifts as you move between them. The button at the
  top bar's left hides it and
  brings it back, and the choice is kept like light/dark; the top bar stays either way. An
  HTML page in the frame takes the whole width beside it (all of it when it's hidden). On a
  phone it collapses above the page.
- **About** (`/about`): why HTML, from Thariq Shihipar's essay [The unreasonable
  effectiveness of HTML](https://claude.dev/blog/using-claude-code-the-unreasonable-effectiveness-of-html/);
  why a server for it; and the eight skills of [effective-html](https://github.com/plannotator/effective-html)
  (agent skills for HTML artifacts), each with its examples in the gallery, one on data or
  machine learning and one on Claude Code. Each of those examples names its skill at the top.
- **A random page:** `/random` opens a random page you can see (there's no link to it;
  bookmark it). `/random?folder=research` or `/random?category=trips` picks one in a
  folder or with a tag, and `?not=NAME` skips a page.
- **Search from anywhere:** ⌘K, Ctrl+K or `/` opens a search box with live results;
  arrows move, Enter opens. ⌘Enter, Ctrl+Enter, ⌘-click or a middle click opens a result in a
  new tab, an HTML page on its own (under the page bar) rather than in the frame. Inside an HTML page in the frame, ⌘K and Ctrl+K do too. On
  the home page the same keys go to its own search box, which filters the cards instead,
  keeping each card's live preview as it is rather than loading it again. Search is typo-tolerant (including in the start of a longer word:
  "gardn" finds "gardening"), finds other forms of a word ("studies" finds "study"), ranks
  title matches first and marks the matched words. It also covers text a page writes
  with JavaScript, tags and aliases. From the terminal: `html-server search WORDS`
  (`--tag`, `--json`).
- **Hover previews:** point at a link to another page here to see it: a note or notebook
  rendered, an HTML page as its title, tags and opening text.
- **Graph view:** on notes and pages, a live local graph of the pages linked to or from
  this one (drag, zoom, hover for neighbours, click to open); its expand button opens the
  graph of every page over the current one.
- **Light and dark:** follows the system unless you pick one with the switch.

**Pages** (`/`) shows every page as a card with a live preview, filterable by tag chips,
with live search; the grid/list toggle switches to one compact row per page (remembered in
that browser; `?view=list` puts it in a link). Previews don't count as views.

**Sort** the pages by **Recently updated** (the default), **Newest**, **Most viewed** or
**Title A–Z** with the menu beside the layout toggle; while searching, **Best match** is
the default. The choice is remembered in that browser and `?sort=views` puts it in a link.
Featured pages stay on top whatever the order, and so, in a search, do pages whose title
has the words: searching `ACC-18` by **Recently updated** still puts the ACC-18 ticket
first, then the newer pages that mention it. The same works elsewhere:
`html-server ls --sort views`, `html-server search WORDS --sort updated`, `?sort=` on
`/api/artifacts` and `/api/search`, and the MCP `list_pages` and `search_pages` tools.

**Featured pages** are pinned to the top: their own section on the home page, first in
`html-server ls` (marked `[featured]`) and in lists over the API, in the order they were
pinned. Pin with `html-server pin NAME` (`unpin` to undo), or press **Select** on the home
page, tick pages and press **Feature** (**Unfeature** to undo). A page's owner or an admin
can pin it.

**Tags** label pages. Manual tagging permits at most 20 tags per page. An HTML page's `category` and a note's or
notebook's frontmatter tags are added automatically, and the chips filter by tag. To tag many pages at once, press
**Select**, tick the pages, type a tag, and press Add tag or Remove tag; or
`html-server tag add trips plan.html notes.md` (`tag rm` to remove, `tags` to list them).
Pages you can't edit are listed and skipped.

**Graph** (`/graph`) is the full graph page: pages as dots sized by their links, links as
arrows, and tags as small rings joined to their pages, so pages that share a tag cluster
(switch them off with **Tags**); unconnected pages wait on an outer ring. **Fit** and
**Full screen** are in the corner. `/graph?page=<name>` shows one page's neighbourhood.
Links are read from each page's latest version: wikilinks, `/pages/x`, `/x` or a relative
`x.html`. What each one means is worked out when pages change, the same way for the graph,
backlinks and a note's links, and each reader sees the links to pages they can see.

**Stats** (`/stats`): views over the last 30 days (with a trend line and the change from the
30 days before), pages, versions and visitors; views per day and uploads per week; the
popular and most edited pages, pages per tag, and recent uploads, all counted over the pages
you can see. Hover any bar for its value, or open "Show as table". **Popular** ranks pages by
visits over the last 2 weeks, or the period picked beside it (1 week to a year, or all time;
`?weeks=` takes any number up to 520). A visit counts each visitor once a day per page, so
reloading a page while you edit it doesn't make it popular; hover a page for its views too.

**API and MCP usage**, for admins, at the bottom of `/stats` (and as JSON at
`/api/stats/usage`): API calls over the last 30 days by kind of client (MCP tools, the
CLI, browsers, other HTTP such as curl and scripts), per day, the most used MCP tools and
CLI commands, the busiest routes and the error rate. The page uses the admin token your
browser saved (or asks for one). The CLI and MCP label their requests with an
`X-HTML-Server-Client` header (`cli/<command>`, `mcp/<tool>`), since MCP runs on your
machine and calls the API like any client. Pick 30 days, 90 days, 1 year or all time; longer
periods show weekly or monthly bars. Each `/api` request is kept for 90 days as its route's
pattern, client, status and user (never its query string, body or token), then folded into
daily totals per client, tool or command and route, which are kept for good: the long-run
numbers stay, only who made each call goes. MCP calls
that fail on your machine before reaching the server (not signed in, server down) aren't
counted.

**People**, in the same section: each signed-in user's API calls (split by kind of client),
errors, the pages they viewed, and when they were last seen, busiest first, over the period
picked. A name opens that person's activity: their totals, the pages they viewed (most recent
first) and the MCP tools and CLI commands they used most; as JSON,
`/api/stats/usage/people/NAME`. A page the admin can't see themselves (someone else's private
page, or one in the trash) is counted there but not named. Who viewed which pages is recorded
only once it's turned on:

```bash
html-server config track-people on
```

From then on a view made while signed in also records who made it, kept as long as the view
(for good), and each person's API calls are kept as daily totals once their details pass the
90 days. Anonymous visitors stay anonymous. Each user's Account page says that it's on.
`config track-people off` stops recording; what was recorded stays.

**Gallery** (`/gallery`) shows the example pages that ship in this package's `gallery/`
folder, read-only, so every install has them and they never mix with your own. In a browser
tab an example opened from its card shows on its own, with nothing of the site's around it; opened from the sidebar or
search, or with `?frame=1`, it sits in the site's frame.
Sixteen of them show the skills of [effective-html](https://github.com/plannotator/effective-html),
two per skill: filter by **Effective HTML**, or open them from the table on **About**. To make
one your own, copy it and `html-server put` it.

**Docs** (`/docs`, also `/api`): the command line, MCP and the HTTP API on one page, built
from the CLI's own usage text, the MCP tool definitions and the route table, so it stays
current. It's Markdown, with **Copy markdown**, and at `/docs.md` as is.

## Versions, history and review

**Old versions** are always reachable at `/pages/<name>?v=n`. Looking at one, the title bar
(or, on the raw page, a small badge) says "v2 of 6", with links to the current version and
the history.

**History** (`/history/<name>`): every version, newest first, with its date, author, note
and size. Each row links to that version, its changes from the previous one, and the
review page at that version. **Compare** diffs any two versions side by side: by visible
text (for notes and notebooks, the Markdown and cells), or the raw source. In the
terminal: `html-server history NAME` and `html-server diff NAME FROM TO`.

**Review** (`/review/<name>`): the page at the top (drag its bottom edge to resize) and its
comments for that version underneath, with a version picker, **Show changes**, **History**
(the same table and Compare, in place) and **Make this version current**. Anyone can read
a public page's comments; commenting needs a token, pasted once and saved in that browser
only. The review page asks for changes and history with that token, so a private page's
work there too, and shows changes sandboxed, like the page. A comment's author or the
page's owner can resolve or delete it; replies go one level deep.

**Comments waiting on you.** `html-server comments open` lists the open comments on your own
pages, newest first, each with its replies, the version it was made on and whether the page
has changed since (`v1 (now v3)`); `comments open NAME` does one page, which may be any you
can edit. Over MCP that is `list_open_comments`, so an agent can work through feedback: read
each comment, publish the fix, reply with what changed (`add_comment` with `reply_to`), then
`resolve_comment`. Over HTTP: `GET /api/comments` (`?page=`, `?since=`).

**Restore never rewrites history:** making v2 current appends a new version that's a copy
of v2, noted "restored from v2".

### Open editing

By default only a page's owner can upload new versions of it. To let any signed-in user
add versions to public pages, like a wiki:

```bash
html-server config editing open
```

`config editing owner` turns it back off; `config` shows the current setting.

- **Who can do what:** with editing open, anyone signed in can upload a new version of a
  **public, active** page, or restore an old one. Only the owner can trash or delete a
  page, change its visibility, or touch a private page. To open a page to some people
  rather than everyone, give it to a [team](#teams): that works with editing set either way.
- **Every version records who uploaded it**, shown in the history, the review page and
  `html-server history`.
- **Nothing is ever overwritten.** A bad edit is undone by restoring the previous version.
- **To avoid stepping on someone else's edit,** upload with `--base N`, the version you
  started from (`?base=N` or `X-Base: N` over the API). If someone added a version since,
  the upload is refused with "at v5 now, but you started from v4".

## Users and admins

Every user has one bearer token. It's shown once, at creation or reset, and the server
stores only its hash.

| Who | Can |
| --- | --- |
| Anyone (no token) | Browse, search and read public pages, their history and their comments |
| User | Upload pages, then change, trash or delete **their own**; comment; rotate their own token. Add versions to the pages of the [teams](#teams) they're in, and read the ones only those teams can. Under open editing, also add versions to anyone's public pages |
| Admin | Everything a user can, plus create, list and delete users and reset their tokens, and make and delete teams and change their members. An admin can read every team's own pages, in the team or not, but not edit them, and can't read anyone's private pages |
| Claims-only | Make [claim links](#tokens-from-a-github-workflow) for new and ordinary users, and replace its own token. Nothing else: no pages, no reading, no user management, and no links for admins or other claims-only users. For CI: `create-user ci-bot --claims-only`, or `"claims_only": true` |
| Shell access to the server | `html-server create-user NAME [--admin]` and `reset-token NAME`, with no token needed: how the first admin is made, and how a lost admin token is recovered |

**Signing in.** There are no passwords or login screen; the token is the credential.
- **The CLI** keeps it in `~/.html-server/credentials.json` after `login` (or after the
  first `serve` on the server's own machine).
- **curl, scripts and agents** send it as `Authorization: Bearer <token>`.
- **In a browser,** reading needs no sign-in. To upload, comment or change pages, paste the
  token once: into **Upload** or **Select** on the home page, or **Sign in to comment** on
  a review page. It's kept in that browser's storage for this site only, out of reach of
  the sandboxed pages. While it's there the top bar says who you're signed in as, with
  **Sign out** to forget it. The token
  still works everywhere else; to stop it working, replace it (`POST /api/me/token`).

**A new user:** an admin runs `html-server create-user bob` (on the server) or
`POST /api/users`, and sends bob the token over a private channel; bob runs
`html-server login` once. **A lost token:** an admin runs `POST /api/users/NAME/token`, or
anyone with shell access runs `reset-token NAME`; the user's pages are kept. If a token
leaks, `POST /api/me/token` replaces it.

### Tokens from a GitHub workflow

People can get their own token by running a workflow in a GitHub repo, signed in as
themselves: no admin hands it over, and it never appears in the job's log. The workflow asks
the server for a **claim link** for the GitHub login that started the run
(`POST /api/users/NAME/claim`), which makes that user if there isn't one. It
writes the link to the run's summary. The person opens it and presses **Show my token**; the
server then makes the token and shows it once, with **Sign in here** for that browser and
`html-server login` for the CLI. The link works once, for 15 minutes (`CLAIM_LINK_MINUTES`
in `src/config.js`). A new link replaces an unused one, and the person's old token works
until they use it. Opening the address doesn't use it up (the button does), so a chat app's
link preview can't. An admin can make one by hand with `html-server claim-link NAME`.

Put this in each deployment's **private** repo, as `.github/workflows/html-server-token.yml`,
with an [environment](https://docs.github.com/actions/deployment/targeting-different-environments)
holding the server's address (a variable, `HTML_SERVER_URL`) and a **claims-only** token (a
secret, `HTML_SERVER_CLAIMS_TOKEN`), made on the server with
`html-server create-user github-ci --claims-only` (or `docker exec html-server html-server …`).
For several deployments, add one file per deployment, each
naming its own environment.

```yaml
name: Get my html-server token
on: workflow_dispatch
permissions: {}
jobs:
  link:
    runs-on: ubuntu-latest
    environment: html-server
    steps:
      - name: Make a one-time link
        env:
          SERVER: ${{ vars.HTML_SERVER_URL }}
          CLAIMS_TOKEN: ${{ secrets.HTML_SERVER_CLAIMS_TOKEN }}
          ACTOR: ${{ github.actor }}
          RUNNER: ${{ github.triggering_actor }}
        run: |
          if [ "$ACTOR" != "$RUNNER" ]; then
            echo "::error::Start a new run yourself: re-running someone else's run makes a link for them."
            exit 1
          fi
          # Two steps, not curl | jq: GitHub runs this without pipefail, so a refusal would pass.
          reply=$(curl -fsS -X POST -H "Authorization: Bearer $CLAIMS_TOKEN" "$SERVER/api/users/$ACTOR/claim")
          path=$(jq -er .claim_path <<< "$reply")
          {
            echo "### Your html-server token"
            echo
            echo "[Open this link]($SERVER$path) within 15 minutes and press **Show my token**. It works once."
          } >> "$GITHUB_STEP_SUMMARY"
```

- **Who can get a token:** anyone who can run workflows in that repo (write access). The
  username is their GitHub login, lowercased (with GitHub sign-in on an email server, their
  GitHub email; below).
- **Keep the repo private.** Without GitHub sign-in, anyone who can read the run can open the
  link before its owner does. If that happens, the owner sees "used or expired" and runs it
  again, and opening the new link replaces the token the other person saw. With GitHub
  sign-in, the link is useless to anyone else.
- **Values go through `env`,** never pasted into the script, so a login can't inject shell
  commands, and GitHub masks the secret in the log.
- **The claims-only token is the secret to guard.** It can't publish, read or manage users,
  and it can't make links for admins, but it can make a link for any ordinary user, and
  whoever opens that link gets the account. If it may have leaked, replace it
  (`POST /api/me/token` with it, or `reset-token github-ci` on the server). An admin's token
  works here too, but would put an admin's powers in CI. With GitHub sign-in on, a link it
  makes is good only for the GitHub account it names, so a leaked token can't hand anyone
  else an account.

#### GitHub sign-in: the link works only for its owner (recommended)

Without it, a claim link works for whoever opens it first. With a **GitHub OAuth app** set up
on the server, the link is for a GitHub account, and the claim page asks the person to
**Continue with GitHub**. Only someone signed in to GitHub as that account gets the token;
anyone else sees "This link isn't for you", and the link stays good for its owner. Reading
the run's log then gets an attacker nothing.

1. **Make the app**, one per deployment, under your organization (Org settings → Developer
   settings → OAuth Apps → New OAuth App) or your own account:
   - *Application name:* what people see when GitHub asks them to authorize it, like `HTML Server (prod)`.
   - *Homepage URL:* the server's address.
   - *Authorization callback URL:* the server's address plus `/api/claim/callback`, exactly,
     e.g. `https://html.example.com/api/claim/callback`.
   - Leave *Enable Device Flow* off. Register it, copy the **Client ID**, and generate a
     **client secret** (shown once).
2. **Give both to the server** as `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET`: in Docker's
   `--env-file`, the service's environment, or the Worker's secrets (`npx wrangler secret put`).
   `serve` says `claim links: GitHub sign-in` when they're set. `GITHUB_CALLBACK_URL` overrides
   the callback if the server can't tell its own address behind a proxy; `GITHUB_URL` and
   `GITHUB_API_URL` point it at GitHub Enterprise Server.
3. Nothing else in GitHub: the workflow above works unchanged.

What happens:

- **Who it is.** The server asks GitHub for the person's login, numeric id and email
  addresses (the `user:email` permission, which GitHub asks them to allow once), and revokes
  GitHub's token straight after. Nothing else is read, and nothing of GitHub's is kept.
- **One account per GitHub account.** An account is tied to the GitHub account's numeric id,
  which never changes, so a renamed login or a changed email is still the same account here,
  and its token is replaced, not added to. An account made before, not yet tied to GitHub, is
  taken over by the GitHub account of the same name; an admin's or a claims-only account never is.
- **Email usernames.** On a server with `config usernames email`, the username is the person's
  GitHub email: verified, at an allowed domain (`config email-domains company.com`), their
  primary one if it qualifies. If it changes on GitHub, their account here is renamed to it
  the next time they claim a token, with their pages. An address that already belongs to
  another account is refused, not merged; ask an admin.
- **The way back must be in the same browser.** The sign-in starts with a cookie that only
  the browser that pressed **Continue with GitHub** has, so a link to the callback sent to
  someone else does nothing.
- **Your server needn't be public.** GitHub sends the person's browser back to it; GitHub
  never connects to it. The server does need to reach `github.com` (and `api.github.com`).

For local testing, make a separate app with the callback `http://localhost:8765/api/claim/callback`.

Admin is a user-management role only: admins can't edit, delete or see other people's
private pages. A new admin is made by an existing admin (`"admin": true` when creating) or
from the shell. There's no admin UI and no way yet to promote an existing user; user
management goes through the API.

**Usernames: handles or emails, per deployment.** By default usernames are short handles
(`alice`). For a deployment where they should be email addresses, run
`html-server config usernames email` once; new users must then be valid addresses
(trimmed and lowercased). Because pages are public by default, **email addresses are
masked for anyone not signed in** (`bob@…`); turn that off with `MASK_EMAILS_FOR_ANONYMOUS`
in `src/config.js`.

## Single sign-on

With single sign-on (SSO) through your company's identity provider, nobody gets in without
signing in: every page, the gallery, search, share links and the API need a sign-in in the
browser or an API token. People sign in once in the browser, and make their own API token
(for the CLI, MCP and scripts) on their **Account** page. It works with any OpenID Connect
(OIDC) provider: Microsoft Entra ID, Okta, Google Workspace, Auth0, Keycloak. It's off unless
you set it up, and modelled on [agile-tools](https://github.com/rubiss-projects/agile-tools)' SSO.

**Set it up:** register html-server with the provider as a web app using the authorization code
flow (not SAML), with the redirect URI `https://YOUR-SERVER/api/oidc/callback`, then give the
server:

| Setting | |
| --- | --- |
| `OIDC_ISSUER` | The provider's issuer URL (Entra: `https://login.microsoftonline.com/<tenant-id>/v2.0`) |
| `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | The app's ID and secret |
| `OIDC_ADMIN_EMAILS` | Optional: who becomes an admin on first sign-in, e.g. `you@company.com`. Never by an email the provider says is unverified (`email_verified: false`); where people choose their own email, use a role instead |
| `OIDC_ADMIN_CLAIM`, `OIDC_ADMIN_CLAIM_VALUES` | Optional: the same from a role or group the provider sends, e.g. `roles` and `HtmlServer.Admin` |
| `OIDC_REDIRECT_URI` | Optional: the callback, if the server can't tell its own address behind a proxy |
| `OIDC_POST_LOGOUT_REDIRECT_URI` | Optional: where signing out ends up (default: the server's `/`) |
| `OIDC_SCOPES` | Optional: default `openid profile email` |
| `OIDC_SESSION_HOURS` | Optional: how long a browser stays signed in, default 12 |
| `OIDC_TOKEN_IDLE_DAYS` | Optional: an SSO user's API token stops working after this many days without signing in, default 30 (`0`: never) |

`serve` says `single sign-on: <issuer>` when it's on. In Docker, put these in the `--env-file`;
on Cloudflare, set them as the Worker's secrets.
If any of the three required settings is present, all three must be nonblank; otherwise
startup fails with the missing setting names. Unset all three to disable single sign-on.

**Microsoft Entra ID, step by step:**

1. *App registrations → New registration* (not *Enterprise applications*, which offers SAML):
   single tenant; redirect URI, platform **Web**: `https://YOUR-SERVER/api/oidc/callback`.
   Add `https://YOUR-SERVER/` as a second redirect URI, for after signing out.
2. *Certificates & secrets → New client secret*. Entra's secrets expire (two years at most):
   note when, and replace it before then.
3. *Token configuration → Add optional claim → ID → email*, so the ID token carries the email.
4. *App roles → Create app role*, e.g. `HtmlServer.Admin` (allowed member types: users/groups),
   then assign it in *Enterprise applications → html-server → Users and groups*. Prefer app
   roles to group claims: groups arrive as opaque ids, and stop arriving past 200 groups.
5. *Enterprise applications → html-server → Properties → Assignment required: Yes*, and assign
   the people or groups who may use html-server. Otherwise everyone in the tenant can sign in.
6. On the server: `OIDC_ISSUER=https://login.microsoftonline.com/<tenant-id>/v2.0` (your tenant
   id, not `common`), `OIDC_CLIENT_ID` (the *Application (client) ID*), `OIDC_CLIENT_SECRET`,
   `OIDC_ADMIN_CLAIM=roles`, `OIDC_ADMIN_CLAIM_VALUES=HtmlServer.Admin`. Optionally
   `html-server config usernames email` and `config email-domains company.com`, so usernames
   are work email addresses.

The server has to reach the provider (`login.microsoftonline.com`); the provider never
connects to the server, so it can stay private.

**How it works:**

- **Signing in** is the authorization code flow with PKCE, a state and a nonce, through
  [openid-client](https://github.com/panva/openid-client): the provider is found by discovery
  and its ID token checked (signature, issuer, audience, expiry, nonce). Opening any page sends
  you to the provider and back to that page. Nothing of the provider's is kept: the server
  runs its own session, an HttpOnly, `SameSite=Lax` cookie whose id the database keeps only as
  a hash, for `OIDC_SESSION_HOURS`.
- **Accounts** are found by the provider's id for the person (its issuer and `sub`), which
  never changes. The first sign-in makes the account: with email usernames, their verified
  email (an existing account of that email, made before SSO, is taken over); otherwise a
  handle from their username or email (`ann.lee@company.com` → `ann-lee`; `ann-lee-2` if
  taken). Admins are decided then, from `OIDC_ADMIN_EMAILS` or the claim, and never changed
  by a later sign-in, so the provider's claims changing can't silently promote or demote
  anyone; change roles with the API. With email usernames, an account follows the
  provider's email if it changes.
- **The command line:** **Account** shows how to install it from this server
  (`npm install -g https://YOUR-SERVER/api/cli/html-server.tgz`), so nobody needs GitHub.
- **API tokens:** one per person, made on **Account** (shown once; a new one replaces the
  old). An SSO user's token stops working if they haven't signed in for
  `OIDC_TOKEN_IDLE_DAYS`, so people removed from the provider lose API access too; signing in
  again brings it back. Accounts that don't sign in through SSO (the first admin, claims-only
  accounts, service accounts made with `create-user`) keep their tokens as before.
- **Uploaded pages can't act as the viewer.** They're sandboxed, so their requests come from an
  opaque origin: the server ignores the session cookie on any request from another origin
  (except opening a page from a link), and on any change that doesn't come from this site's
  own pages. A page's own files go by its share link (`?from=<share id>`, which the server
  adds to a note's images and to an HTML page's `/assets/` links), since its own requests
  carry no sign-in; not signed in, a file comes only through the page whose link that is.
  The browser tests check this with a hostile page.
- **A token has to work.** A request with an `Authorization` header is let in only if its
  token is good (and a claims-only token only where it may go), never for having the header.
- **Signing out** (**Sign out** in the top bar, or on Account) ends the session, and the
  provider's too where it offers that (`end_session_endpoint`).
- **Still open without signing in:** `/healthz`, the site's own stylesheets and fonts,
  [claim links](#tokens-from-a-github-workflow), which carry their own proof, and the
  command line's package (`/api/cli`).
- **Behind a proxy** that changes the address the server sees (it rewrites `Host`, or
  terminates TLS without sending `X-Forwarded-Proto`), set `HTML_SERVER_PUBLIC_URL` (see
  [Behind a reverse proxy](#behind-a-reverse-proxy)); `OIDC_REDIRECT_URI`'s address counts as
  the public one when that's set instead. Otherwise a signed-in browser's changes look as if
  they came from another site, and are refused.
- **Signed in, the browser needs no token:** a token saved in it from before (the claim
  page's **Sign in here**) is forgotten, so it can't stand in for the session once it's been
  replaced.

## Docker

Each release is also an image, **`ghcr.io/lawwu/html-server`**, on Debian 13 (trixie) and
Node 24, for amd64 and arm64, with the PostgreSQL driver built in. Its tags are the
version (`0.17.1`), the minor line (`0.17`) and `latest`, the newest release.

```bash
docker run -d --name html-server --restart unless-stopped \
  -p 127.0.0.1:8765:8765 -v html-server:/data ghcr.io/lawwu/html-server:0.17.1
```

- **Data** lives in the `/data` volume: the database, backups, and the login of the CLI
  inside the container. The server runs as the image's `node` user (uid 1000), so a
  folder mounted there instead of a volume must be writable by it.
- **The first start** on an empty volume makes an admin named `node` and signs the
  container's CLI in. For yourself, make an admin, then paste its token into **Upload** on
  the home page, or sign your own CLI in with it:
  ```bash
  docker exec html-server html-server create-user alice --admin   # prints the token once
  html-server login                                               # http://127.0.0.1:8765 and that token
  ```
- **The port.** Inside its container the server listens on every interface, so `-p` can
  reach it; `-p 127.0.0.1:8765:8765` then publishes it to this machine only, like
  `serve`'s default. Publish it more widely only behind something like Tailscale.
- **Other commands** run in the container: `docker exec html-server html-server backup --keep 14`
  writes to `/data/backups`. Arguments after the image name replace the default
  `serve --host 0.0.0.0`, so to change how it serves, give the whole command:
  `… ghcr.io/lawwu/html-server:0.17.1 serve --host 0.0.0.0 --sandbox-allow allow-downloads`.
- **[PostgreSQL](#postgresql):** add `-e DATABASE_URL=…`, or `--env-file` to keep the
  password out of your shell history. The data is then in PostgreSQL, not in `/data`.
- **Time zone.** Stats count days in the container's time zone, UTC unless you add
  `-e TZ=America/Los_Angeles`.
- **Health.** The image checks `/healthz` itself, so `docker ps` shows `healthy`.
- **Behind a reverse proxy** (an ingress, a load balancer): see
  [Behind a reverse proxy](#behind-a-reverse-proxy).
- **Updating:** back up, pull the new tag, and start a new container on the same volume;
  the database upgrades in place on startup:
  ```bash
  docker exec html-server html-server backup
  docker pull ghcr.io/lawwu/html-server:X.Y.Z
  docker rm -f html-server   # then the docker run above, with the new tag
  ```

`.github/workflows/docker.yml` builds the image from each release tag, runs it on both
architectures with SQLite and with PostgreSQL (`scripts/docker-smoke.sh`), and only then
publishes it. To build your own: `docker build -t html-server .` in a clone.

## Deploy to Cloudflare

HTML Server runs anywhere Node 24 runs. It can also run on **Cloudflare Workers**, with no
server to look after: one command from a clone of the repo (Node 24 and a Cloudflare
account; the free plan is fine):

```bash
html-server deploy cloudflare
```

That signs you in to Cloudflare if needed (Wrangler, Cloudflare's CLI, opens the browser;
you approve there), deploys, and on the first deploy creates the admin (your login name,
or `--user NAME`) with a fresh token, stores it as the Worker's `ADMIN_TOKEN` secret, and
signs this CLI in to the new URL. Run it again to deploy a new version: data, users and
tokens stay. (If it can't read the Worker's secrets to tell a first deploy from a later
one, it stops there rather than replace the admin token.) `--name NAME` deploys a
second, separate server. Everything else (the CLI,
MCP, the API, `sync`) works the same against the `https://….workers.dev` URL; on another
machine, `html-server login --url URL`.

How it fits: a Worker hands every request to one Durable Object that keeps the whole
database in its built-in SQLite (with the same full-text search) and runs the same request
handler as `serve`. The Cloudflare parts are only `cloudflare/` and `wrangler.toml`; the
rest of the code doesn't depend on Cloudflare.

- **Limit:** a Durable Object's SQLite holds up to 2 MB per row, so on Cloudflare each
  upload (a page version, notebook or image) is limited to 1.9 MB, with a clear error
  over it, before the rest of a bigger upload is read. The Node server takes 16 MB.
- **Dates** are formatted in UTC there.
- **Your own domain:** add `routes` to `wrangler.toml` (Cloudflare's docs: Custom Domains).
- **Try it locally first:** `npm run cf:dev` runs it in Cloudflare's local runtime.
- **Moving data:** `sync` and `import` re-upload a folder to any server, so moving between
  a Node server and Cloudflare is a re-sync.

If first-deploy token verification fails, the CLI preserves its existing sign-in and exits
with an error. The new token is kept privately in `HTML_SERVER_HOME/deploy-credentials.json`
(default `~/.html-server/deploy-credentials.json`) for recovery; that file is removed after
successful verification. No token is replaced when secret discovery fails.

## PostgreSQL

SQLite is the default and needs nothing. To keep the data in PostgreSQL instead (a
managed database, say, with its own backups), set `DATABASE_URL` for the server and
its server-side commands:

```bash
export DATABASE_URL='postgres://html_server:PASSWORD@db.example.com:5432/html_server'
html-server serve
html-server create-user alice --admin --save   # PostgreSQL starts with no users
```

- **Install.** The driver, `pg-native`, is an optional dependency that builds against
  libpq, so install libpq and a C toolchain first (`brew install libpq`, or
  `apt-get install libpq-dev build-essential`). npm 11 and newer run a dependency's build
  only when allowed: `npm install -g github:lawwu/html-server#latest --allow-scripts=libpq`.
  Without the driver, SQLite works as before and `DATABASE_URL` stops with an error that
  says what to install.
- **The database:** PostgreSQL 13 or newer, built with ICU (most are), UTF-8, and a user
  that may create tables, a collation and a function in its schema. The server makes
  everything it needs on startup and upgrades it in place, as with SQLite. CI tests
  PostgreSQL 16.
- **`DATABASE_URL`** must be a `postgres://` or `postgresql://` URI; set but empty, or
  given with `--db`, is an error rather than a quiet fallback to SQLite. It's passed to
  libpq as written (with `connect_timeout=10` added if it has none), so `sslmode` and other
  options work. Each statement may run 30 s and wait 10 s for a lock. The startup line
  says which host and database, never the user or password.
- **First run** doesn't make an admin as it does on SQLite: an empty database may be
  waiting for data to be moved in (below). Or create one with `create-user NAME --admin --save`.
- **Moving a SQLite server's data in:** stop the old server (or use a fresh
  `html-server backup`), then, with `DATABASE_URL` set,

  ```bash
  html-server import-sqlite ~/.html-server/artifacts.db            # a preview: checks, imports nothing
  html-server import-sqlite ~/.html-server/artifacts.db --apply    # then the real thing
  ```

  The preview opens the file read-only, checks its integrity, and works on a private
  snapshot that takes this release's upgrades (the file itself is never written). It
  refuses pages whose addresses the server now reserves (such as `healthz`), names
  PostgreSQL would count as one (`Café.html` and `CAFÉ.html`), and text holding a NUL
  character, listing each so you can fix it first. It never imports into a database
  already in use: one with pages, users or settings of its own. Usage records from people
  trying the new server first are refused too, unless you add `--replace-telemetry`.
  `--apply` copies everything (users and their token hashes, page ids and addresses, moves,
  every version byte for byte, files and who may see them, comments and replies, visibility, tags, aliases,
  views and usage, settings) in one transaction, rebuilds search, links and file
  references, and checks each table against the snapshot by row count and SHA-256.
  Anything wrong and none of it is kept. Two things to know: the tables a preview or a
  failed run creates stay (empty) in the database, and a finished import can't be run
  again over its own result, since the database is then in use.
- **Search** works the same way (prefixes, other forms of a word, typos, titles first),
  on PostgreSQL's full-text search: the first 32,768 characters of each page's title,
  name and text are indexed, with accents folded, and the whole text kept for snippets
  and previews. Ranking uses `ts_rank`, not bm25, so pages that match equally well may
  come in another order.
- **Names compare as the database compares them.** SQLite's `NOCASE` folds only ASCII
  letters' case; PostgreSQL's ICU collation folds every letter's case and treats a name
  written with composed and decomposed accents as one. So `Café.html` and `CAFÉ.html`
  are one page name on PostgreSQL and two on SQLite. Finding pages, moves (each move in a
  batch is checked again as it lands), old addresses and backlinks all follow the
  database's rule.
- **A dropped connection** (the database restarted or failed over, or something between
  them closed an idle connection) is opened again by the next query. The query that found
  it gone is run again if it only reads; a change fails once (it may have been made), and
  so does anything in a transaction, which the database rolls back.
- **Limits of this first version:** queries run synchronously, as with SQLite, so each
  one holds up the server while it travels to the database and back; that's fine for one
  person or a team, not for heavy traffic. Run **one** server process per database: it
  keeps caches that assume it's the only writer, so several replicas aren't safe. An
  asynchronous store would lift both; it's separate work.
- **Backups:** `html-server backup` copies SQLite files, so with PostgreSQL it stops and
  points you to `pg_dump` (`pg_dump --format=custom "$DATABASE_URL" > html-server.dump`,
  restored with `pg_restore`) or your provider's snapshots.
- **Health checks:** `GET /healthz` (or `HEAD`) answers `{"status":"ok"}` once the
  database answers, and a 503 otherwise, for load balancers and uptime monitors. Any
  backend has it; probes aren't counted as API use.
- **Tests** run against PostgreSQL with `TEST_DATABASE_URL` set to a database the tests
  may create schemas in (each test gets its own): `TEST_DATABASE_URL='postgres:///hs_test?host=/tmp' npm test`.

## Backups and updating

**Back up** with one command. It's safe while the server is running (SQLite takes a
consistent snapshot without writing to the live file), and the copy is checked before it
reports success:

```bash
html-server backup                  # → ~/.html-server/backups/artifacts-<date-time>.db
html-server backup /mnt/nas/        # or any folder or file path; never overwrites
html-server backup --keep 14        # then keep only the newest 14 in the backups folder
```

Backups are readable only by you, and `--keep` deletes only its own timestamped files. For
a nightly backup, run `html-server backup --keep 14` from cron or launchd. **Restore** by
stopping the server, copying a backup over `~/.html-server/artifacts.db`, and starting it
again. On [PostgreSQL](#postgresql), back up with `pg_dump` instead.

**Update a deployment:**

1. `html-server backup`
2. `npm install -g github:lawwu/html-server#vX.Y.Z` (or `git checkout vX.Y.Z` in an
   `npm link`ed clone; `html-server deploy cloudflare` again for Cloudflare; for Docker,
   see [Docker](#docker)).
3. Restart the server with the same flags. On startup it upgrades the database in place;
   so far every change has only added columns and tables.
4. `html-server --version`, then open a few pages.

To roll back, reinstall the previous tag and restart. Older versions ignore columns they
don't know about. Restore the backup only if the data itself went wrong.

## Behind a reverse proxy

Most deployments sit behind something that terminates HTTPS: nginx, Caddy, a cloud load
balancer, a Kubernetes ingress. The server works out its own address from each request's
`Host` header and `X-Forwarded-Proto`, which is right when the proxy passes both on. When it
doesn't (it sends its own backend host name, or drops the scheme), tell the server its
public address:

```bash
HTML_SERVER_PUBLIC_URL=https://pages.company.com html-server serve --host 127.0.0.1
```

It's used for the addresses the server writes (claim links, the install command on
**Account** and `/docs`, sign-in and sign-out) and, with single sign-on, to recognize the
site's own pages when a signed-in browser makes a change. Only its scheme, host and port
count. `X-Forwarded-Host` is never used: anyone can send it, and a cache in front could keep
a page written for an address of their choosing. Page views count each client by the first
address in `X-Forwarded-For`.

## Replacing an existing page service

If pages are already being served at `/pages/{slug}` by another service, this server can
take over without breaking any links:

1. **Import the existing pages.** Each keeps its file name, so `/pages/showstopper-timeline`
   serves `showstopper-timeline.html` exactly as before. Re-running is safe: unchanged
   files are skipped and changed ones become new versions.

   ```bash
   html-server import /path/to/current/pages
   ```

2. **Try it on a spare port with a backup database** while the current service keeps
   running, and check a few old links:

   ```bash
   review_home=$(mktemp -d)
   html-server backup "$review_home/artifacts.db"
   HTML_SERVER_HOME="$review_home" html-server serve --host 127.0.0.1 --port 8766
   ```

3. **Switch over.** Stop the current service, then start this one on the same host and
   port, e.g. `html-server serve --host 0.0.0.0 --port 8080` (or `--host 127.0.0.1` behind
   a reverse proxy; the proxy config doesn't change).

Pages are rendered sandboxed, so a page that relied on reading cookies or local storage,
or on calling its old service's API, will need a look. Plain HTML, CSS and JavaScript pages
behave the same.

## HTTP API

The full reference is the server's own **Docs** page (`/docs`, or `/docs.md`), generated
from the route table. A summary, with `A=http://127.0.0.1:8765` and
`H="Authorization: Bearer $HTML_SERVER_TOKEN"`:

**Everything is public by default.** Anyone can browse, open pages, list and search without
a token. Writes need a token, and only the owner can change or delete a page (unless
[open editing](#open-editing) is on).

**The URL is the file name.** `curl -T trip-plan.html $A/api/artifacts/` serves the page at
`$A/pages/trip-plan.html`; `$A/pages/trip-plan` works too, and so does the short alias
`$A/trip-plan.html`. Names are shared across the whole server: the first user to upload a
name owns it, and a second user gets a 409. Names may use letters of any script
(`Über-uns.md`, `日本語メモ.md`).

**Changes take a page's exact name.** Reading forgives case and a missing extension;
uploading, trashing, restoring, purging, tagging, featuring and changing visibility don't,
so a near miss can't land on some other page: `DELETE $A/api/artifacts/trip-plan` is a 404
that says `did you mean 'trip-plan.html'?`, and uploading a new `trip-plan` while
`trip-plan.html` exists is a 409 that says the same.

| Do | curl |
| --- | --- |
| Upload, or add a new version | `curl -T trip-plan.html -H "$H" $A/api/artifacts/` (curl adds the file name because the URL ends in `/`; `.md` and `.ipynb` work the same) |
| Add a version note | add `-H "X-Note: drop rental car"` |
| Upload under a different name | `curl -T page.html -H "$H" $A/api/artifacts/other-name.html` |
| Upload as private | add `-H "X-Visibility: private"` |
| Upload for a team | add `-H "X-Team: docs"` (its members edit it), and `-H "X-Visibility: team"` so only they and admins read it |
| View | `$A/pages/trip-plan` · an old version: `?v=1` · the page alone: `?raw=1` |
| Page data | `curl "$A/api/artifacts/rsvp.html/data?scope=each"` · `curl -X PUT -H "$H" -d '{"scope":"shared","key":"numbers","value":{"signups":4812}}' $A/api/artifacts/dashboard.html/data` |
| Page types | `curl $A/api/types` · make or change: `curl -X PUT -H "$H" -d '{"type":"slides","content":{...}}' $A/api/artifacts/deck.html/content` · read: `curl $A/api/artifacts/deck.html/content` |
| Copy a page as your own · save its source | `curl -X POST -H "$H" -d '{"to":"my-plan.html"}' $A/api/artifacts/trip-plan.html/duplicate` · `curl -OJ "$A/api/artifacts/trip-plan.html/versions/1?download=1"` |
| Search | `curl "$A/api/search?q=beach+shelling"` (`&tag=`, `&limit=`) |
| List | `curl $A/api/artifacts` · `?q=`, `&owner=alice`, `&category=`, `&limit=` (up to 500) and `&offset=` for the next ones |
| Metadata and version history | `curl $A/api/artifacts/trip-plan.html` |
| Source of version n | `curl $A/api/artifacts/trip-plan.html/versions/2` |
| What changed | `curl $A/api/artifacts/trip-plan.html/diff` (previous vs latest) · `?from=1&to=3` · `?of=source` |
| Make an old version current | `curl -X POST -H "$H" $A/api/artifacts/trip-plan.html/versions/2/restore` |
| Make private or public | `curl -X POST -H "$H" "$A/api/artifacts/trip-plan.html/visibility?to=private"` |
| Share a private page | send the owner-only `share_url` (`/v/<random id>`); `?v=n` works there too |
| Revoke a share link | `curl -X POST -H "$H" $A/api/artifacts/trip-plan.html/share` returns a replacement; the old link stops working |
| Tag or feature | `POST /api/tags` with `{"pages": [...], "add": [...], "remove": [...]}` · `POST /api/artifacts/<name>/pin` |
| Images and PDFs for notes | `curl -T diagram.png -H "$H" $A/api/assets/` · served at `/assets/diagram.png` to those who may see it · yours: `curl -H "$H" $A/api/assets` |
| Comments | `curl $A/api/artifacts/trip-plan.html/comments` · waiting on your pages: `curl -H "$H" $A/api/comments` · add: `curl -X POST -H "$H" -d '{"body":"..."}' $A/api/artifacts/trip-plan.html/comments` |
| Page views (owner) | `curl -H "$H" $A/api/artifacts/trip-plan.html/views` |
| Graph, stats | `curl $A/api/graph` · `curl $A/api/stats` |
| Trash, restore, purge | `curl -X DELETE -H "$H" $A/api/artifacts/trip-plan.html` · `POST …/restore` · `DELETE …?purge=1` (trashed only) |
| Your trash | `curl -H "$H" "$A/api/artifacts?state=trashed"` |
| Who am I · replace your token | `curl -H "$H" $A/api/me` · `curl -X POST -H "$H" $A/api/me/token` |
| Users (admin) | `POST /api/users` `{"name":"bob"}` · `GET /api/users` · `POST /api/users/bob/token` · `DELETE /api/users/bob` (deletes their pages too) |
| A one-time link that shows bob a new token (admin) | `curl -X POST -H "$H" $A/api/users/bob/claim`: `claim_path`, never the token. See [Tokens from a GitHub workflow](#tokens-from-a-github-workflow) |

Every GET route also answers **HEAD** (`curl -I`, link checkers, uptime monitors) with the
same status and headers and no body; HEAD requests don't count as views.

Pass options as headers with `curl -T`: curl only appends the file name when the URL ends
in `/`, so `.../api/artifacts/?note=x` arrives without a name and gets a 400 that explains
this. Query parameters work when the name is spelled out in the URL. Errors are JSON:
`{"error": "..."}`.

Share capabilities appear only in responses authenticated as the page's owner. Making a
public page private revokes its previous share link, including access to old versions;
fetch the new owner metadata to share it again. Owners can also rotate a private page's
link with `POST /api/artifacts/<name>/share`. After upgrading from an older version, rotate
links for private pages that were previously public, since their metadata may have exposed
the old capability.

### Teams

A team is a group of users that a page can belong to. Its members can add versions to
the page, and a page can be set so that only they and admins read it. A page still has one owner,
and belongs to at most one team.

```bash
html-server team create docs                     # an admin makes the team
html-server team add docs alice --maintainer     # a maintainer also adds and removes members
html-server team add docs bob                    # alice can run this too
html-server put runbook.html --team docs --team-only   # only the team (and admins) read it; its members edit it
html-server put guide.html --team docs                 # everyone reads it, the team edits it
html-server team page plan.html docs             # give a page you own to a team you're in (none: take it back)
html-server visibility plan.html team            # public | team | private
html-server teams                                # the teams you're in; `team show docs` lists members
```

| Visibility | Who reads the page | Who adds versions |
| --- | --- | --- |
| `public` | Everyone | The owner, the page's team if it has one, and any signed-in user under [open editing](#open-editing) |
| `team` | The owner, the team's members, and admins | The owner and the team's members |
| `private` | The owner | The owner |

- **The owner keeps control.** Only the owner trashes, deletes or moves a page, changes
  its visibility or its team, and rotates its share link. A page can only be given to a
  team its owner is in.
- **Admins read every team's pages**, since they could add themselves to any team
  anyway. Reading is all: they don't edit a page unless they own it or are in its team.
  Private pages stay their owners' alone.
- **A team's own pages stay out of sight** of everyone else: lists, search, the explorer,
  the graph, backlinks, tags and stats leave them out, and their address answers 404.
- **In a browser,** a tab sends no token, so members open a `team` page by its share
  link, which the API gives them as well as the owner (`share_url`). With
  [single sign-on](#single-sign-on) the page's own address works for them too. The home
  page lists public pages whoever asks; `/?team=docs` lists a team's pages as you may
  read them, and the Account page links there.
- **Share links.** A `team` page's share link opens it for anyone who has it, like a
  private page's. Because members can see it, it is replaced whenever fewer people
  should read the page: when the page becomes `team` or `private`, when it changes team,
  and for every `team` page of a team that someone leaves or is removed from, or whose
  member's account is deleted (an admin's account: every `team` page).
- **Leaving and deleting.** A team can't be called `none`. A member can leave (`team remove docs bob`, as bob); pages
  they own stay the team's until they take them back. Deleting a team (`team delete`, an
  admin) keeps its pages: the `team` ones become private, the rest lose their team.
- **Files.** A `team` page shows its owner's images and PDFs to the team's members, as a
  public page shows them to everyone.
- **Sync and import:** `sync DIR --team docs [--team-only]` and `import` set the team on
  pages they create; pages that exist keep their setting.
- **Over HTTP:** `?team=NAME` or `X-Team` on an upload, `X-Visibility: team`,
  `POST /api/artifacts/<name>/team?to=NAME`, and `/api/teams` for teams and members
  (the Docs page lists each route). **Over MCP:** `list_teams`, and `team` on
  `publish_page` and `create_from_type`: a new page is then the team's alone unless the
  call also says `public: true`.

#### Team folders

A folder can be a team's, so that its members are the only ones who add pages there:

```bash
html-server team folder handbook docs            # an admin, or a maintainer of docs
html-server team folder handbook/internal docs --team-only   # new pages there start as the team's alone
html-server put runbook.html --folder handbook   # a member: the page is the docs team's, with no --team
html-server team adopt handbook                  # give the team your pages that were already there
html-server team folder handbook none            # take the folder back
```

- **Making pages there is the team's.** Only its members create a page in the folder or
  move one into it, admins included. Folders inside follow it, unless one is given to a
  team of its own.
- **A page made there starts as the team's**, so its members can edit it; in a
  `--team-only` folder it also starts readable by the team alone. The uploader can say
  otherwise (`--team`, `--private`, `X-Visibility`). Choosing a different team keeps the
  team-only default. Clearing the team leaves a new page private unless visibility is explicit.
- **Who reads a page is still the page's own setting.** A folder never changes a page's
  readers: pages already there are untouched, and a page moved in or out keeps its team
  and visibility. `team adopt` gives the team your own pages in the folder that have no
  team, wherever that folder’s team governs. Their visibility stays the same.
- **Who gives a folder to a team:** an admin; or a maintainer of the team, when nobody
  outside the team has pages in the folder. Replacing another team’s assignment or
  assigning a folder inside another team’s folder also requires maintaining that team.
- The folder's page says whose it is, and `team show` lists a team's folders. Over HTTP:
  `POST /api/folders/team?folder=handbook&to=docs` (`&team_only=1`; `&to=` takes it back)
  and `POST /api/folders/adopt?folder=handbook`.

Team membership is kept here, not read from your identity provider: with single
sign-on, groups from the provider are not mapped to teams.

## Manage pages from the CLI and MCP

```sh
html-server trash ls --json
html-server trash restore research/report.html
html-server share research/report.html
html-server share research/report.html --rotate
html-server get research/report.html --output report.html --version 1
html-server assets ls --json
html-server assets put chart.png
html-server assets rm chart.png
html-server comments open                     # open comments on your pages
html-server comments ls research/report.html --json
html-server comments resolve 42
html-server comments reopen 42
```

Downloads preserve source content and refuse to overwrite an existing file. Trash
recovery does not create a version. Rotating a share link invalidates the previous
link; deleting an asset is permanent and breaks references to it. Server permissions
apply to every operation.

`--json` emits a single JSON value on stdout for `get`, `types`, `content`, `data`, `trash`, `share`, `assets`,
`comments`, `ls`, `find`, `search`, `history`, `tags`, `diff`, `views`, and `whoami`.
Errors go to stderr with a nonzero exit. `get --json` returns `{name, version, source}`;
`diff --json` returns `{name, diff}`. With `get --output FILE --json`, the source is
also written to the file. `views` already uses JSON by default.

MCP exposes `list_trash`, `restore_page`, `trash_page`, `get_share_link`,
`rotate_share_link`, `list_assets`, `upload_asset`, `delete_asset`, `list_open_comments`,
`resolve_comment` and `reopen_comment`. Use the existing `get_page` and `list_comments` to read source
and discussions. `upload_asset` takes a file name and standard base64 bytes, so the
MCP server does not need access to the client's filesystem. MCP results are already
structured; no JSON flag is needed.

## Change page visibility

Make an existing private page public without uploading it again:

```sh
html-server visibility research/report.html public
```

Use `private` to hide it again and revoke its old share links, or `team` so that only
the page's [team](#teams) reads it (`--team NAME` gives it one). Only the owner can
change visibility; content and version history stay unchanged. Single sign-on
requirements still apply to public pages.

With MCP, call `set_page_visibility` with
`{"name":"research/report.html","visibility":"public"}` (or `"team"`, with `"team"` naming
one of yours if the page has none; or `"private"`).

## Design notes

- **Stateful workflows.** [STATE-MACHINES.md](STATE-MACHINES.md) maps browser, domain,
  server and command workflows to their states, guards and tests. Shared browser reads
  accept only the latest response; writes ignore duplicate submissions while pending.
- **Three deep modules keep callers small.** `public/signin.js` owns browser credentials,
  session precedence, authenticated requests and cached identity; the top bar and forms
  use it independently. `src/sync.js` owns folder discovery, reconciliation, dry runs
  and failure-aware pruning, behind a page/asset interface implemented by
  `src/sync-remote.js`; the CLI handles arguments, output and Git hook installation.
  `src/page-delivery.js` owns display modes, version rendering, surrounding content and
  asset resolution. It returns a trusted site page, sandboxed document or redirect;
  the HTTP layer applies the matching response headers. Store still owns authorization,
  version creation and atomic moves. Shared domain terms are in [GLOSSARY.md](GLOSSARY.md).
- **Lifecycle state machine.** A page is `active`, `trashed` or `purged`. Creating versions and changing lifecycle state
  go through `transition(state, event)`, a lookup in one table, and any pair missing from
  it returns a 409 naming the allowed events, so a trashed page can't take new versions and
  an active one can't be purged by accident. Visibility (public or private) is a separate
  column, not a state.
- **Versions are immutable** and keep a sha256, size, author and optional note. Nothing is
  overwritten except by purge.
- **Pages run sandboxed** (see [The sandbox](#the-sandbox)): every page, note and
  notebook's JavaScript runs, but in an opaque origin, so it can't reach the API, your
  sign-in or another page. That's why notes carry their styles,
  fonts and scripts inline, and why the frame around HTML pages is an iframe. Hover
  previews of another page's HTML are rebuilt from an allowlist before they're shown.
- **Search** indexes each page's latest version (title; file name, aliases and tags;
  description, visible text and the prose in its scripts; for notebooks, cells and short
  outputs) in SQLite's FTS5 (or PostgreSQL's full-text search), ranked with title and file-name hits weighted above body
  text, and fuzzy: every word must match, as a prefix (`ube` finds "uber"), as another
  form of it that a page uses (`studies` finds "study"), or as a close misspelling of an
  indexed word (`sheling` finds "shelling"). Pages whose title holds the whole query come
  first, then pages whose title has every word, in any sort; ranked by best match, pages
  with the words as typed come next, above those found through a typo. The `FUZZY_*` constants in `src/config.js` set how close.
- **Diffs compare what a reader sees** by default: one line per paragraph, heading or list
  item for HTML; the Markdown for notes; the cells for notebooks. `?of=source` gives the
  raw source. Small diffs use an exact table of the lines the versions share; bigger ones
  Myers' diff, whose time grows with how much changed (a few edits to a 40,000-line page
  take milliseconds). Versions that differ almost everywhere get "too many changes to show"
  (a 422) rather than a diff that would hold up the server (`DIFF_MAX_*` in `src/config.js`).
- **Page views** count each time a page is opened at `/pages/<name>`, its `/<name>` alias
  or its share link (for a framed page, when the frame loads it). The API, crawlers,
  link-preview bots, `curl` and gallery previews don't count. A visitor is a hash of a
  server secret, the day, the IP address and the browser, so one person counts once per
  day and no IP address or browser string is stored. With `config track-people on`, a view
  made while signed in also keeps the viewer's user (see People under [The site](#the-site)
  above); deleting the user leaves their views anonymous. Behind a reverse proxy the address is
  the first in `X-Forwarded-For`, since every request comes from the proxy itself (someone
  who sets it can only count as more visitors, as by changing their browser string).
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
  uses those paths itself (browsers ask for `/favicon.ico` and crawlers for `/robots.txt`;
  both get a plain 404 straight away).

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
  A page that keeps [page data](#page-data) asks the site's page around it, which reads
  and writes that one page's data for it and nothing else.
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
| `src/store.js` | All database access, with the schema and its in-place upgrades |
| `src/postgres.js` | Optional PostgreSQL storage: the store's SQL translated, PostgreSQL's full-text search, connection settings |
| `src/import-sqlite.js` | `html-server import-sqlite`: a SQLite database moved into PostgreSQL, checked table by table |
| `src/pages.js` | Server-rendered pages: the site frame, home, notes, history, stats, graph, docs, review, diffs |
| `src/markdown.js` | Markdown notes: frontmatter, wikilinks, callouts, rendering |
| `src/notebook.js` | Jupyter notebooks: parsing, rendering cells and outputs |
| `src/highlight.js` | Syntax highlighting for code in notes and notebooks |
| `src/mcp.js` | The MCP server and its tools |
| `src/client.js` | How the CLI and MCP reach a server: saved login, one request helper |
| `src/sync.js`, `src/sync-remote.js` | Folder reconciliation and its HTTP adapter; structured results/events keep output and exit status in the CLI |
| `public/signin.js`, `public/session.js` | Shared browser sign-in and its top bar presentation |
| `src/text.js` | HTML to text, fuzzy matching (the same similarity measure as Python's difflib), search queries, line diffs |
| `src/lifecycle.js` | The active → trashed → purged state machine |
| `src/files.js` | Reads the package's own files: from disk under Node, from the deploy bundle on Cloudflare |
| `src/deploy.js` | `html-server deploy cloudflare` |
| `src/config.js` | Every tunable constant, with the reason for its value |
| `cloudflare/`, `wrangler.toml` | The Cloudflare Worker and Durable Object, its SQLite adapter, its upload limit, and the file bundler |
| `public/` | Browser code and styles: search, previews, graphs, the contents sidebar, frame sizing, copy buttons, the upload dialog (`upload.js`); `fonts/` with their licences |
| `gallery/` | The example pages shown at `/gallery` |
| `types/` | The page types: each one's template (`slides.html`) and its schema and example (`slides.json`); `src/types.js` reads them and writes a page from content |
| `test/` | `npm test`: units, the HTTP API end to end with a fresh database per test, the CLI, MCP, Markdown, notebooks, the Cloudflare and PostgreSQL adapters and the docs site; `fixture.js` runs them on SQLite, or on PostgreSQL with `TEST_DATABASE_URL` |
| `scripts/build-site.js` | The docs site: this README, the Docs page, the changelog and the gallery as static pages (`npm run site`) |
| `Dockerfile`, `.dockerignore` | The [Docker image](#docker): Debian 13 and Node 24, the PostgreSQL driver built in, data in `/data` |
| `scripts/docker-smoke.sh` | Checks a built image on SQLite and PostgreSQL before it's published (`scripts/docker-smoke.sh IMAGE`) |
| `.github/workflows/` | `test.yml`: `npm test` on Node 24 on every pull request and push to `main`, on SQLite and again on PostgreSQL; `pages.yml`: the docs site, on every push to `main`; `latest.yml`: moves the `latest` tag to each release; `docker.yml`: builds, checks and publishes the Docker image for each release; `actions.yml`: checks the workflows against `actions.lock` and runs zizmor, on every pull request and push to `main`; `dependabot-auto-merge.yml`: merges Dependabot's npm and Actions patch and minor updates once the required checks pass (`test.yml`'s Node 24, and `actions.yml`'s Actions lock and zizmor), while majors and the Docker base image wait for a person |
| `.github/dependabot.yml` | Weekly Dependabot updates for npm, GitHub Actions and the Docker base image, one pull request each, for versions at least 7 days old |
| `CHANGELOG.md` | What each release changed |
| `~/.html-server/` | Your data (`artifacts.db`), the CLI's login (`credentials.json`), backups and the sync log. Not in the repo |

## The docs site

The Docs page, this README, the changelog and the example gallery are a static site on
GitHub Pages, **https://lawwu.github.io/html-server/**, drawn by HTML Server itself
rather than kept as a second copy of the docs:

```bash
npm run site                       # → _site/
python3 -m http.server -d _site    # or any static server; then http://localhost:8000
```

`scripts/build-site.js` asks the server's own request handler for each page, in-process
with a throwaway database holding `README.md` and `CHANGELOG.md` as notes, and saves what
it answers: the README is a note, with its explorer, local graph, contents and backlinks,
and the Docs page is built from the code as on every server. Links are made relative, so
the site works under any path. What needs a running server is left out: ⌘K search, page
versions, history and comments, the Pages, Graph and Stats sections, and the gallery's
search, filters and layouts. Hover previews, the local graph, **Copy markdown** and
light/dark work as on a server, since what they need is in the page. Then every link is
checked for static HTML `href`/`src`/`action` attributes, CSS URLs and generated graph/preview
data, including fragment targets. Missing destinations fail the build. Links constructed
only by an example's JavaScript are not statically checked.

`.github/workflows/pages.yml` builds and publishes the site on every push to `main`; it
needs **Settings → Pages → Source: GitHub Actions**. GitHub Pages can't send the sandbox
header (see [The sandbox](#the-sandbox)), so there the notes and example pages run like
any other page of the site: fine for this repo's own pages, not for anyone else's.

## Development checks

Run `npm ci && npm test` for the Node suite. For real-browser isolation, navigation, focus
and 375px accessibility checks, run `npx playwright install chromium` followed by
`npm run test:browser`. Browser tests create their own temporary home, database and loopback
server and stop them afterward. `PLAYWRIGHT_EXECUTABLE_PATH` optionally selects an installed
Chromium executable. Example metadata and bytes are a single process snapshot; restart a
development server after editing the bundled gallery.

**The workflows** (`.github/workflows/`) name exact action versions, and
`.github/workflows/actions.lock` records each one's commit, so a release tag moved to other
code later can't change what runs. After changing a workflow, relock with GitHub's
[gh-actions-lock](https://github.com/github/gh-actions-lock) and check it with
[zizmor](https://docs.zizmor.sh), as CI does (`.github/workflows/actions.yml`):

```bash
gh extension install github/gh-actions-lock   # once
gh actions-lock                               # pin new or changed actions
uvx zizmor .github/                           # security lint for the workflows
```

Relocking rewrites each `uses:` line it pins and drops a comment at the end of that line,
so keep comments (zizmor's `# zizmor: ignore[...]` among them) on lines of their own.
Dependabot's weekly update of the actions updates the lock file too.

## Versioning

Releases are git tags, `vX.Y.Z`, following semantic versioning; [`CHANGELOG.md`](CHANGELOG.md)
says what each one changed, and `html-server --version` says which one you're on. Install a
specific release with `npm install -g github:lawwu/html-server#vX.Y.Z`, or the newest with
`#latest` (what the install commands in this README use); without the `#…` you get the
latest `main`, which takes Dependabot's automatic updates as soon as they merge, before any
release.

### Stability

While the version is 0.x, any minor release may break things, and the changelog says so
when one does. From 1.0.0, these are the public interface, and breaking any of them needs
a major version:

- **Page addresses:** `/pages/<name>`, the short alias `/<name>`, folder addresses
  (`/research/report.html`, `/research/`), and redirects from a moved page's old address.
  People link to and bookmark these, so they matter most.
- **The HTTP API** as documented at `/docs`: routes, parameters, status codes and response
  fields. New fields may be added at any time, so read responses by key.
- **The `html-server` command line:** commands, flags, and what `sync` does with a folder.
- **The MCP tools:** names, inputs and results, with the same allowance for added fields.
- **Your data:** every 1.x release upgrades the database in place on startup, and a backup
  from any 1.x release restores into a later one.
- **Deploying:** a Cloudflare deployment made with `html-server deploy cloudflare` keeps
  working when redeployed with a later 1.x release.
- **Reserved names:** the list under [Design notes](#design-notes). A new name that takes
  an address from pages or folders would be a breaking change.

Not part of the interface, and free to change in any release:

- the site's HTML, CSS, layout and JavaScript (what pages look like, not their addresses);
- the gallery's example pages;
- API fields and routes that `/docs` doesn't document;
- the SQLite tables and columns: use the API or a backup, not the database directly;
- the code under `src/`, which is internal (the package publishes only the
  `html-server` command; nothing is exported to import).

Before 1.0: so far, each new site route (most recently `account`, in 0.16.0) has taken a
name that pages and folders could otherwise use. That has to stop before the reserved
names can be promised, either by moving new routes under a prefix the server already owns
or by settling the full list.

To cut a release, add its notes to the changelog's "Unreleased" section, then:

```bash
npm version minor          # or patch / major: bumps package.json, commits, tags
git push --follow-tags
```

Pushing the tag moves `latest` to it (`.github/workflows/latest.yml`, which points it at
the highest `vX.Y.Z`, so a patch to an older version doesn't move it back). Existing installs
update only when the install is re-run. To move it by hand, run that workflow from the
Actions tab, or:

```bash
git tag -fa latest -m "Moving tag: the newest release (currently vX.Y.Z)" "vX.Y.Z^{commit}"
git push -f origin refs/tags/latest
```

## License

MIT, see [`LICENSE`](LICENSE). The site's look follows [Quartz](https://github.com/jackyzha0/quartz)'s
default theme (MIT). The fonts are under the SIL Open Font License (licences in
`public/fonts`). The explain-diff gallery page follows Geoffrey Litt's explain-diff format,
and the featured page summarizes and links to Thariq Shihipar's article; both are credited
on the pages, and neither copies the original. The Effective HTML examples follow the skills
of [plannotator/effective-html](https://github.com/plannotator/effective-html) (MIT), and
the Claude Code ones draw on the Claude Code docs; each page links to what it used.
