# Versions, history and review

## History and review

**Old versions** are always reachable at `/pages/<name>?v=n`. Looking at one, the title bar
(or, on the raw page, a small badge) says "v2 of 6", with links to the current version and
the history.

**History** (`/history/<name>`) lists every version with its date, author, note and
size. Each row links to that version, its changes from the previous one, and the
review page at that version. Select two versions to **Compare visually**, compare
**Visible text** (Markdown for notes, cells for notebooks), or compare **Source**.
Use `html-server history NAME` and `html-server diff NAME FROM TO` in a terminal.

**Review** (`/review/<name>`) shows the page and its comments. Drag the bottom of
the page to resize it. Use the version picker, **Show changes**, **Compare visually**,
**History** and **Make this version current** to review iterations. Anyone can read
a public page's comments. Sign in to post. On private pages, owners and invited
commenters and editors can post. The owner or an author who still has comment access
can resolve or delete a thread. Replies go one level deep. In the same browser tab, signed-in
drafts stay with the account, page, version and thread where you started them. Posting
clears that draft. If browser storage is unavailable, drafts last until you leave the page.

**Proposed updates.** For a report an agent should maintain, the owner can open
**Maintenance** in Review. [Living artifacts](living-artifacts.md) explains how the
owner reviews the evidence and compares a proposal with the current version before publishing.
**Compare published versions** opens the visual comparison. Pending proposals stay in
the owner’s scriptless preview until approval.

## Compare report claims

Choose two versions in **History** and select **Claims**, or use **Claims**
in Review. Each report needs one inline JSON manifest with stable claim IDs.
These IDs let you follow a result even when the report changes layout.

```html
<p data-claim="eligible">553 customers qualify.</p>
<script id="show-work" type="application/json">
{"version":1,"root":"eligible","claims":{
  "eligible":{"title":"Eligible customers","value":553,
    "definition":"Customers with predicted risk of at least 30%."}
}}
</script>
```

**Show your work** opens the evidence on the report. Choose **Comments** to
discuss that claim on the displayed version. Each claim has its own draft.
Follow a claim title from the comparison to the newer discussion, or to the
older one for a removed claim. Choose **Show all comments** to clear the filter.

The comparison checks values, definitions, code and inputs after applying
shared `defaults`. A claim can name other claims in `dependsOn`. If their
evidence changes while its own result stays the same, it shows **input changed**.
Run metadata appears separately. The comparison reads the author's snapshots.
It never executes the calculation or verifies its correctness.

- Run `html-server diff report.html 1 2 --claims`. Add `--json` for structured results.
- Over MCP use `get_evidence_guide` for the schema and example, `publish_page`
  with `html` and `evidence`, then `diff_versions` with `claims: true`.
  If your HTML already embeds evidence, update that manifest in place.
- Over HTTP use `GET /api/artifacts/report.html/diff?of=claims&from=1&to=2`.
  A missing, ambiguous, invalid or oversized manifest returns 422. Each side
  accepts up to 500 claims and 1,048,576 UTF-16 code units of manifest text.

Readers can inspect all embedded evidence, including files and code. Omit
secrets and sensitive rows. When writing JSON into HTML, encode literal
`<` as `\u003c` so text inside a value cannot end the script.

## Compare two designs

Start with **Compare visually** in History, Review or the HTML page menu.
From an older page the menu compares it to the current version. From the latest
it selects the previous one. Pick any **Before** and **After** version. When an agent revises
a dashboard, check the same chart at three widths, then open its stylesheet or
data file to see what changed.

- **Side by side** gives each version its own live preview. Try the same controls
  in both. **Sync scroll** keeps their vertical scroll positions together.
- **Toggle** shows the two versions in the same space. Use the Before and After
  buttons or the arrow keys to spot changes in spacing, typography and colors.
- Drag the **Slider** or use its arrow keys to check where a chart or button moved.
  Switching modes keeps both pages running.
- **Desktop** (1440 × 900), **Tablet** (768 × 1024) and **Mobile** (390 × 844) set each
  page’s viewport. **Fit** scales the previews to the space available. Choose **100%**
  to see the design at its actual size.
- **Changed files** lists added, modified and removed files in a published folder.
  Open a text file to see changes in CSS, JavaScript, JSON and other formats.
  Binary and oversized files show their sizes. With ten or more changes, filter by
  path or status. Try `added css`.
- Comments and restore apply to **After**. Swap versions to review the other one.
  **Show page** opens the After version for selecting text to comment on.

**Copy link** keeps the pair, mode and viewport. For example,
`/review/dashboard.html?of=visual&from=1&to=3&mode=slider&viewport=mobile`
opens the mobile slider. The recipient needs access to the page’s history.
[Named viewers, commenters and editors](collaborators.md) can compare published
versions and individual bundle files. A share link alone provides no history access.
**Mark reviewed** applies to the After version when that version is current.
The previews run in separate sandboxes and each loads its own version’s bundled
files. External content can change. Previews have no connection to the server’s
live page data or rooms and do not count as views.

For large generated sites, start with `html-server diff dashboard.html 1 3 --files`
to get a link and a list of changes. Then inspect one file with
`html-server diff dashboard.html 1 3 --file css/site.css`. Over MCP, `publish_page`,
`apply_bundle_changes`, `update_page_content` and `publish_page_type` return a `visual_url` when they add
a version to an existing page. Use `diff_versions` with `files_only: true` for the
summary or `file: "css/site.css"` for a file’s diff.

## Comments and feedback

**Comments on particular words.** Select words on the page, under the page bar or on the
review page, and the comment box says **About “…”**: the comment is then about those words
(× drops them). The page marks each open comment's words; click marked words to go to the
comment, or a comment's quote to scroll the page to its words. When a later version no longer
has them, the quote stays on the comment and is shown struck through. Over HTTP and MCP a new
comment takes `quote` (up to 1,000 characters), and listed comments carry it. Marking needs a
browser with the CSS Custom Highlight API; words that run across two blocks with no space
between them are matched as if joined.

**Copy open feedback** previews unresolved threads and replies from all versions.
It marks older threads as stale. Choose **Copy text** to copy the preview. Each link
opens Review on the original revision and thread. A recipient still needs permission
to read the page. Check the text before sharing it.

An agent can use [`get_open_feedback`](mcp-maintenance.md) on a readable page.
It includes the anchor, replies, original Review link, and whether the agent can
resolve each thread. Its `since` filter includes activity on older threads.

**Comments waiting on you.** `html-server comments open` lists the open comments on your own
pages, newest first, each with its replies, the version it was made on and whether the page
has changed since (`v1 (now v3)`). Use `comments open NAME` on one page you
can edit or a private page [shared with you by name](collaborators.md). Over MCP that is `list_open_comments`, so an agent can work through feedback: read
each comment, publish the fix, reply with what changed (`add_comment` with `reply_to`), then
`resolve_comment`. Over HTTP: `GET /api/comments` (`?page=`, `?since=`).

**Restore never rewrites history:** making v2 current appends a new version that's a copy
of v2, noted "restored from v2".

## Open editing

Owners, team members on team or public pages, and editors on private pages can
upload versions. The following command lets any signed-in user add versions to public pages.

```bash
html-server config editing open
```

`config editing owner` turns it back off; `config` shows the current setting.

- **Who can do what:** with editing open, anyone signed in can upload a new version of a
  **public, active** page, or restore an old one. Only the owner can trash or delete a
  page or change its visibility. The setting leaves [teams](teams.md) and
  [named access to private pages](collaborators.md) unchanged.
- **Every version records who uploaded it**, shown in the history, the review page and
  `html-server history`.
- **Nothing is ever overwritten.** A bad edit is undone by restoring the previous version.
- **To avoid stepping on someone else's edit,** upload with `--base N`, the version you
  started from (`?base=N` or `X-Base: N` over the API). A positive base requires an
  existing page at that version. If the page is gone or the version changed, the
  server returns 409. Use `--base 0` to require a new page.
