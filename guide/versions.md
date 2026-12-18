# Versions, history and review

## History and review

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
a public page's comments. Sign in to post. A comment's author and the page's owner can
resolve or delete it. Replies go one level deep. In the same browser tab, signed-in
drafts stay with the account, page, version and thread where you started them. Posting
clears that draft. If browser storage is unavailable, drafts last until you leave the page.

**Proposed updates.** For a report an agent should maintain, the owner can open
**Maintenance** in Review. [Living artifacts](living-artifacts.md) explains how the
owner reviews the evidence and compares a proposal with the current version before publishing.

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
has changed since (`v1 (now v3)`); `comments open NAME` does one page, which may be any you
can edit. Over MCP that is `list_open_comments`, so an agent can work through feedback: read
each comment, publish the fix, reply with what changed (`add_comment` with `reply_to`), then
`resolve_comment`. Over HTTP: `GET /api/comments` (`?page=`, `?since=`).

**Restore never rewrites history:** making v2 current appends a new version that's a copy
of v2, noted "restored from v2".

## Open editing

By default only a page's owner can upload new versions of it. To let any signed-in user
add versions to public pages, like a wiki:

```bash
html-server config editing open
```

`config editing owner` turns it back off; `config` shows the current setting.

- **Who can do what:** with editing open, anyone signed in can upload a new version of a
  **public, active** page, or restore an old one. Only the owner can trash or delete a
  page, change its visibility, or touch a private page. To open a page to some people
  rather than everyone, give it to a [team](teams.md): that works with editing set either way.
- **Every version records who uploaded it**, shown in the history, the review page and
  `html-server history`.
- **Nothing is ever overwritten.** A bad edit is undone by restoring the previous version.
- **To avoid stepping on someone else's edit,** upload with `--base N`, the version you
  started from (`?base=N` or `X-Base: N` over the API). If someone added a version since,
  the upload is refused with "at v5 now, but you started from v4".
