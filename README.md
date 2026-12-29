# HTML Server

Host, version, search and link **HTML pages, Markdown notes and Jupyter notebooks** in one
place. Browse folders in the sidebar, search with ⌘K or Ctrl+K, and follow links using
hover previews, backlinks and a graph inspired by [Quartz](https://quartz.jzhao.xyz).

Push a file and it becomes a page, and every push is a new version you can view, diff and
restore. Publish from the command line, from Claude and other AI apps over MCP, or with
curl, or sync a whole notes repo on every git commit. Pages can be public, team-only or
private. Invite individual readers, commenters and editors to a private page.

It runs on Node.js 24 or newer, on Node's built-in SQLite, with three runtime dependencies
(`marked` for Markdown, `yaml` for sync exclusions and `openid-client` for single sign-on);
on [PostgreSQL](guide/postgresql.md) if you'd rather keep the data there; or on Cloudflare Workers
with one command.

```bash
npm install -g github:lawwu/html-server#latest   # puts `html-server` on your PATH
html-server serve                                # first run: makes you an admin and signs the CLI in
html-server put page.html "first draft"          # → http://127.0.0.1:8765/pages/page.html
```

Every running server documents itself at **`/docs`**, with a page for
[connecting an agent over MCP](https://lawwu.github.io/html-server/docs/mcp.html) (`/docs/mcp`) and one for
[the HTTP API](https://lawwu.github.io/html-server/docs/api.html) (`/docs/api`). The guide is there
too, and ⌘K searches all of it. `/docs.md` is the reference as Markdown. Those pages, the guide below, the
changelog and the example gallery are also online at
**[lawwu.github.io/html-server](https://lawwu.github.io/html-server/)**, drawn by HTML Server
itself (see [The docs site](guide/development.md#the-docs-site)).

**Try a [living artifact](guide/living-artifacts.md).** From this checkout, run
`npm run demo:living` and open the printed link. Let a local MCP client refresh an
overdue experiment report, compare its recommendation with the live page, then
approve or reject it. The demo uses synthetic data and a temporary in-memory server.

## Documentation

The guide is in [`guide/`](guide), one page per topic. The same pages are on the
[docs site](https://lawwu.github.io/html-server/), with a sidebar, hover previews and a
contents list for each.

**Start here**

- [Install and run](guide/install.md): install the command line, start a server, sign in from another machine.
- [Publishing](guide/publishing.md): the four ways in: the browser, the CLI, AI apps over MCP, and curl.
- [Maintaining a published folder over MCP](guide/mcp-maintenance.md) covers reviewing feedback and publishing a change to one file.
- [What you can host](guide/pages.md): HTML pages, Markdown notes, Jupyter notebooks, static folders; folders and moving pages.
- [Documents](guide/documents.md) are written together in the browser, with comments and Editing, Suggesting and Viewing modes.
- [Sheets](guide/sheets.md) are spreadsheets with formulas across tabs that people and agents edit together, live.
- [Prompts, skills and runs](guide/prompts-and-skills.md) lets you attach agent traces and outputs to exact versions and compare results. Try the local examples with `npm run demo:runs`.
- [Skills over MCP](guide/prompts-and-skills.md#skills-over-mcp) covers enabling an exact version in Claude Code, recording results and promoting a version for readers.
- [Explore a dataset](guide/pages.md#explore-a-dataset) locally from CSV, JSON or Parquet.

**Using it**

- [The site](guide/site.md): the explorer, search, your menu and recent pages, hover previews, backlinks, stats and the page bar.
- [Versions, history and review](guide/versions.md) covers visual comparison, bundled file changes, comments, restore and open editing.
- [Living artifacts](guide/living-artifacts.md) covers maintenance plans, agent access, verification and owner review.
- [Page types](guide/page-types.md): slide decks and dashboards published as a small JSON document.
- [SQL workspaces](guide/sql-workspace.md) let readers query CSV, JSON and Parquet in their browser and turn results into charts.
- [Page data](guide/page-data.md): pages that keep what their readers do: votes, sign-ups, checklists.
- [Agent traces](guide/traces.md): a coding agent's session, from its transcript, as a page to read and share.
- [Whiteboards](guide/whiteboard.md): Excalidraw boards people draw on together, live; agents write them as page data.
- [Slides](guide/slides.md): edit a deck in the browser, present it, and download it as PowerPoint.
- [Syncing a folder or Quartz repo](guide/sync.md): keep a notes folder published on every git commit.
- [Knowledge bundles](guide/okf.md): browse an [Open Knowledge Format](https://okf.md/) bundle, such as a data catalog, by type, folder and link.
- [Managing pages](guide/managing-pages.md): trash, share links, downloads, assets, comments and visibility from the CLI and MCP.

**People and access**

- [Notifications](guide/notifications.md) covers the bell: which events you hear of, and read and unread.
- [Named collaborators](guide/collaborators.md) covers invitations, Shared with me, Needs my review and the [permission matrix](guide/collaborators.md#permission-matrix).
- [Users and admins](guide/users.md): tokens, roles, and handing out tokens from a GitHub workflow.
- [Teams](guide/teams.md): groups of users who edit a page together, pages only a team reads, and team folders.
- [Single sign-on](guide/sso.md): sign in through your identity provider (OIDC), with Microsoft Entra walked through.

**Running a server**

- [Docker](guide/docker.md): the image, its volume and its settings.
- [Deploy to Cloudflare](guide/cloudflare.md): one command to Workers, with the data in a Durable Object.
- [PostgreSQL](guide/postgresql.md): keep the data in PostgreSQL instead of SQLite, and move an existing database over.
- [Running a server](guide/operations.md): backups and updating, reverse proxies, replacing an existing page service.

**Reference**

- [HTTP API](guide/api.md): the routes, with curl examples. Every server also lists them at `/docs`.
- [Design notes](guide/design.md): why it is built this way, the sandbox pages run in, and what each source file does.
- [Development](guide/development.md): the docs site, the checks to run, versioning and what 1.0 will promise.
- [Changelog](CHANGELOG.md) · [Glossary](GLOSSARY.md) · [State machines](STATE-MACHINES.md)

## License

MIT, see [`LICENSE`](LICENSE). The reader layout draws on [Quartz](https://github.com/jackyzha0/quartz)
(MIT). See `public/NOTICE.txt` for design and icon credits. The
fonts are under the SIL Open Font License (licences in `public/fonts`).
The explain-diff gallery page follows Geoffrey Litt's explain-diff format,
and the featured page summarizes and links to Thariq Shihipar's article; both are credited
on the pages, and neither copies the original. The Effective HTML examples follow the skills
of [plannotator/effective-html](https://github.com/plannotator/effective-html) (MIT), and
the Claude Code ones draw on the Claude Code docs; each page links to what it used.
