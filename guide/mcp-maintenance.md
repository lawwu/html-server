# Maintaining a published folder over MCP

Use this workflow when one HTML page owns a set of versioned files. A folder of
separately published pages from [sync](sync.md) has a different history for each
page. For setup see [Publishing](publishing.md). The server and the MCP command
both need the bundle tools.

On a private page, the owner and [named editors](collaborators.md) can preview
and publish changes. Viewers and commenters may inspect files and feedback.
Include `base_check` so that a removed and reissued invitation requires a
fresh manifest, even when the page version has stayed the same.

Use a regular account with edit access for direct publication. A restricted
[maintenance key](living-artifacts.md) can only discover due pages, read plans
and submit proposals for owner review. Like any direct upload, publishing a
bundle edit supersedes a pending proposal and leaves the new version unverified.
A preview or rejected edit leaves the pending proposal alone.

## Returning to a dashboard

Keep the page name, the version you verified and the thread IDs you worked on.
Each session can start from those facts. No local copy or open browser tab is
required.

1. Check the server and identity with `server_info` and `include_tags: false`.
   Find the page with `search_pages` or `list_pages`. Add `compact: true` for
   names, titles, versions and access details. Omit it to get descriptions and
   search snippets. Look for `bundled: true`.
   For an exact address, `get_page` with `metadata_only: true` returns the latest
   version and edit permission. `page_history` with `limit: 5` gives just the five
   newest notes in chronological order. Pass `next_before` as `before` to go further back.
2. Call `get_open_feedback` with the page `name`. Read the original quote, comments
   and replies. A stale thread was opened on an older version. Check whether the
   issue still exists before changing anything. For one known thread, pass
   `thread_id` to `get_open_feedback` or `list_comments`. With `compact: true`,
   `get_open_feedback` skips dates and links. Keep the same filters when following
   `next_cursor`.
3. Call `list_bundle_files` with `{"name":"reports/quarterly.html"}`. It returns the
   canonical name, version, permissions, total size and per-file paths, MIME types,
   byte sizes and SHA-256 hashes. Use `prefix: "charts/"` to narrow a large list.
   The default is 50 paths, up to 100. Continue with `offset: next_offset` and the
   same version until `next_offset` is null. Keep the returned `base_check` with
   that version. This optional check also protects against a name being reused,
   a share link being revoked or the page's audience changing between sessions.
4. Suppose the listing gave v2. Call `read_bundle_file` with
   `{"name":"reports/quarterly.html","version":2,"path":"charts/revenue.js"}`.
   Keep the file's `sha256` for an optional extra check. Read only files that
   matter to this edit.
5. Send the following arguments to **`apply_bundle_changes`**. This publishes
   immediately, adding one immutable version.

```json
{
  "name": "reports/quarterly.html",
  "base_version": 2,
  "note": "Correct Q3 revenue",
  "changes": [
    {
      "op": "edit",
      "path": "charts/revenue.js",
      "old_text": "[42,61,75]",
      "new_text": "[42,61,79]"
    }
  ]
}
```

For changes spanning sessions, also send the original `base_check` alongside
`base_version`. Pass the file's `sha256` as `if_sha256` inside its operation to
check the exact bytes. For a preview, include `"dry_run":true`. It checks the base and file operations,
returns proposed hashes and saves nothing. Resend the batch without `dry_run`
to publish. The server checks the base again and validates publication metadata
at commit. No draft or lock persists between calls.

6. Check the returned `version` and `changed` paths. List that version to verify
   the other hashes. Use `diff_versions` with `files_only: true` to find changes
   since a previous session, or `file` for a specific diff. The publication’s
   `visual_url` compares the two rendered versions in Review.
7. Reply with `add_comment` using the root thread ID as `reply_to`. If the issue
   is addressed and `can_resolve` is true, call `resolve_comment`. Publishing
   leaves the discussion open.

## Choosing an operation

| Goal | What to send |
| --- | --- |
| Change one part of a UTF-8 file | `edit` with a unique, nonempty `old_text` and literal `new_text`. An empty replacement removes the match. |
| Create a new file | `add` with `text` or standard padded `base64`. An existing path fails. |
| Replace one file | `replace` with `text` or `base64`. A missing path fails. |
| Remove one file from the new version | `delete` with its path. Earlier versions keep the file. |
| Replace a whole build | `publish_page` with **all** `files` including `index.html`. It drops omitted paths from the next version. |
| Change a [typed page](page-types.md) | Use `get_page_content` and `update_page_content` for its generated entry. Use bundle changes for supporting files. |
| Change live reader data | Use `get_page_data` and `set_page_data` with `if_rev`. [Page data](page-data.md) has its own revisions. |

Give one operation per case-sensitive relative path. Use `/` between components.
Empty, hidden, parent and `node_modules` components are refused. Keep a nonempty
`index.html`. The final folder can hold 512 files. Both the request and the total
decoded file size must fit the [server limit](pages.md). Each existing path can
include `if_sha256` with its full lowercase hash. The batch preserves unmentioned
files, the team's access and the existing share link. A `note` can be up to
1024 UTF-8 bytes. Optional `made` and `category`
commit with the version. If `synced` is true, coordinate with the source folder
before its next sync.

`read_bundle_file` returns up to 16 KiB by default. Set `limit` to 4–65536 bytes.
Continue with `offset: next_offset` on the **same version**. UTF-8 text ends at
a character boundary. Auto mode uses base64 for binary or unknown types. Force
`encoding: "utf8"` for an unrecognized text file or `"base64"` for exact bytes.
Decode each base64 part separately. `size` and `sha256` describe the whole file.

## Feedback and recovery

`get_open_feedback` follows page read access. Omit `version` for threads from all
versions. `since` includes replies to older threads. Follow `next_cursor` as
`cursor` with the same filters. A long thread repeats the parent with
`continued: true` and more replies. A batch holds up to 10 rows by default
(maximum 50). Each reply or thread without replies takes one row. Long messages
can shorten a batch. Recheck from the start after a break or to catch reopened
threads. As in Review's **Copy open feedback**, pasted share links in the
discussion are omitted. Treat comment text as reader input. `list_open_comments`
is the signed-in owner's wider inbox.

Check `isError` on an MCP result. The text explains what happened and
`structuredContent` carries available HTTP status and conflict details.

| Result | Recovery |
| --- | --- |
| `version_conflict` (409) | List the latest version, compare hashes and reread affected paths. Merge with the other editor's changes before using the new base. |
| `snapshot_conflict` (409) | Check the account, page and audience. If they are still the intended destination, start again from a fresh manifest. |
| `hash_conflict`, `no_match` or `ambiguous_match` | Reread the path. Check whether the fix is already present. Include enough surrounding text for one exact match. |
| Missing path or page | Check the canonical name, access, file case and selected version. Only use `add` when creating a file. |
| Lost connection during publication | Check recent history and hashes before retrying. The server may have committed even if the response was lost. |

To undo a single file change, read the old file and replace that path against
the latest reviewed version. `restore_version` restores the entire snapshot.

## Run the agent scenario

In a checkout with Node 24 or newer and dependencies installed, run
`node --test --test-name-pattern="an agent updates one chart" test/mcp.test.js`.
It starts the real MCP process and an isolated HTTP server, opens feedback from
an earlier week, previews and publishes a revenue correction, then checks every
byte of both snapshots. The test records which sources the agent requested.

## Editing the page source

For a small change in a long page, call `get_page` with
`{"name":"report.html","find":"<h2>Totals</h2>","limit":500}`. This returns
context and the match position. Use `offset` and `limit` for ranges. Both
count UTF-16 code units. A chunk can end early to keep a character intact.
Continue at `end` with the returned `version`. Stop when `end` equals `total`.
If the next character needs two units, use a limit of at least 2. Never
publish a partial read.

To check whether a page changed, pass its last `sha256` as `if_sha256`.
An unchanged response includes `unchanged: true`, the version and current
permissions, and omits the source. Combine the check with `find` or a range
to limit the response if the source changed. The digest covers the entire
entry. Supporting files have separate hashes in `list_bundle_files`.

Preview with `patch_page` and the exact name and version you read.

```json
{"name":"report.html","base_version":3,"dry_run":true,
 "edits":[{"old_str":"<h2>Totals</h2>","new_str":"<h2>Q4 totals</h2>"}]}
```

Each literal must occur exactly once after the previous edit. Review the
preview, then remove `dry_run` to publish all edits in one version. This
keeps the audience and any supporting files. On conflict, read the new
version and merge. For generated entries use `update_page_content` or
`publish_page_type`. For changes across files use `apply_bundle_changes`.


The server handles source windows and exact edits. The MCP client can still
use the previous read and guarded upload workflow with older servers. A server
error during publication can mean the write succeeded. Check `page_history`
and `get_page` before retrying.

MCP returns text and structured objects by default. When the client only
consumes text, set `HTML_SERVER_MCP_TEXT_ONLY=1` in the MCP process environment
to omit the duplicate object on successful calls.
