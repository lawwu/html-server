# Publishing: the browser, CLI, AI apps, curl

## The browser

Press **Upload** on the home page, or drop files anywhere on it: HTML
pages, Markdown notes and notebooks, and the images and PDFs notes embed. Pick a folder (on
a folder's own page it starts there), add a version note, and tick **Private** if a page
should be. A file you already have becomes a new version. Each name comes from its file,
with spaces as dashes (`Trip Plan.html` becomes `Trip-Plan.html`), and can be changed before
uploading. The first time, paste your token; the browser keeps it for this site, as it does
for comments, until you press **Sign out** in the top bar. Nothing to install, so it suits a server running in [Docker](docker.md) or on
[Cloudflare](cloudflare.md). Use **Publish a folder** to upload one prebuilt static site as a single version. Use `sync` to keep a collection of separate pages in step with a local folder.

## The CLI

When `put` includes a prompt, model, tool, skill, trace or category, the server saves
the page and those details in one transaction. A validation failure leaves the previous
version untouched. MCP uses the same rule for plain pages, bundles and typed content.
Upgrade the server before using these options with a newer client. Plain uploads still
use the original endpoints.

```bash
html-server put trip-plan.html "drop the rental car"   # a page; the note goes with the version
html-server put weekly-review.md                         # a Markdown note
html-server put analysis.ipynb --private                 # a notebook, private
html-server sync ~/github/my-garden --install-hook       # a folder or Quartz repo, on every commit
```

`put` prints the page's link and its review link. `--base N` refuses the upload if
someone added a version after vN (see [Open editing](versions.md#open-editing)).

## Claude and other AI apps (MCP)

`html-server mcp` runs HTML Server as an MCP server;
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

Tools: `publish_page` (HTML, Markdown or a notebook; with `made`, [how it was made](site.md#how-a-page-was-made), and `category`, one of the site's [categories](site.md#browse-and-organize-pages) from `list_categories`), `search_pages`, `list_pages`,
`get_page`, `page_history`, `diff_versions`, `restore_version`, `list_comments`,
`add_comment`, `tag_pages`, `move_pages`, `duplicate_page`, `feature_page`, `list_teams`, `server_info`, for [page data](page-data.md) `get_page_data`, `set_page_data` and `delete_page_data`, and for [page types](page-types.md) `list_page_types`, `create_from_type`, `get_page_content`, `update_page_content`, `publish_page_type` and `get_page_type`, and `publish_trace` to make an [agent trace](traces.md) from a Claude Code or Codex transcript on the machine the MCP server runs on. **Only `public: true` publishes a new MCP page publicly.** A new page with a named or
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

## curl

`curl -T trip-plan.html -H "Authorization: Bearer $HTML_SERVER_TOKEN" $A/api/artifacts/`.
See [HTTP API](api.md).
