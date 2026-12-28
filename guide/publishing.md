# Publishing: the browser, CLI, AI apps, curl

## The browser

Press **Upload** or drop files onto the home page. Choose HTML pages, Markdown
notes, notebooks, images or PDFs. **Publish a folder** uploads a prebuilt static
site as one version. To keep separate pages in sync with a local folder, use `sync`.

Drop a CSV, JSON or Parquet file to [explore a dataset](pages.md#explore-a-dataset) locally.
You can preview or save the report before choosing whether to publish it.

Sign in or paste your token. The browser saves a successful sign-in for this site
until you sign out. Each page shows its full path, whether it will be new or add
a version, and who can read it. Spaces become dashes. Change the name, folder
or sharing settings to update the preview. Existing pages keep their visibility
by default. New pages inherit the folder's default.

Images and PDFs keep their file names and are replaced in place. The audience
shown for each file reflects the pages that already reference it. When you upload
both, the files go first. A new page can also grant its readers access to the
files it embeds.

If the version or audience changes before a file is saved, review its updated row
and choose **Upload** again. Successes stay in the list with links to the saved
revision and its review. Only unfinished files are sent again. If another tab changes
the signed-in account, a request already sent can finish. Upload stops before the
next file so you can review the remaining destinations and sharing.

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

`put` prints the page's link and its review link. `--base N` requires the page to
still exist at version N. Use `--base 0` to create a new page only. Without a base,
`put` can create or update a page (see [Open editing](versions.md#open-editing)).

## Claude and other AI apps (MCP)

For Claude Code, see [Skills over MCP](prompts-and-skills.md#skills-over-mcp) to use the built-in report and review workflows or enable your own skills.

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

See **Docs → MCP → Tools** (`/docs/mcp#tools`) for the full list, grouped by task.

- Use `search_pages` or `list_pages` to find a page. For `bundled: true` follow
  [Maintaining a published folder over MCP](mcp-maintenance.md). Use
  `list_bundle_files`, `read_bundle_file` and `apply_bundle_changes` to change one
  file without sending the rest. Use `get_open_feedback` to check unresolved threads.
- Use `publish_page` for HTML, Markdown, notebooks and static folders. Include
  [how it was made](site.md#how-a-page-was-made) with `made` and choose a
  [category](site.md#browse-and-organize-pages) from `list_categories` with `category`.
- Use `create_from_type` for [page types](page-types.md) and `get_page_data` or
  `set_page_data` for [page data](page-data.md).
- Use `publish_trace` to make an [agent trace](traces.md) from a Claude Code or Codex
  transcript on the machine running the MCP server.

**Only `public: true` publishes a new MCP page publicly.** A new page with a named or
inherited team defaults to team visibility, except that a [trace](traces.md) stays
private unless you explicitly name a team or make it public. Other new pages are private. To keep a new
page owner-private in a team folder, pass `public: false` and omit `team`. A new version of
an existing page keeps that page's visibility (`public: true` makes it public).
For a standalone page, call `get_page`, then `publish_page` with `base_version`
and the exact name `get_page` gave. If someone else has published since that
version, read their changes and merge. A near match (`report` while `report.html`
exists) is refused with the name it may mean.

For compatibility with older servers, `publish_page` may check the exact name before
sending a page or folder. If the server cannot confirm whether the name exists,
the tool stops before uploading. With `made` or `category`, the server checks the
name as part of the write and the client skips that preliminary read.

**Coding agents** can also just use the CLI: a line in your `CLAUDE.md` (or a skill) saying
"publish HTML pages with `html-server put`" is enough. Decide there which kinds of content
the agent may publish publicly, and which only with `--private`.

## curl

`curl -T trip-plan.html -H "Authorization: Bearer $HTML_SERVER_TOKEN" $A/api/artifacts/`.
See [HTTP API](api.md).
