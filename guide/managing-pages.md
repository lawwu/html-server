# Managing pages

## Restore from Trash

From the page menu, choose **Move to trash**. On the Trash page, choose **Undo**
to bring it back immediately. To come back later, sign in and open **Trash** in
your account menu. **Restore** brings a page back at its original address with
the same access, history, comments and share link. Only the page owner sees it in Trash.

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
html-server comments add research/report.html "Please check this date" --quote "June 5"
html-server comments resolve 42
html-server comments reopen 42
```

Downloads preserve source content and refuse to overwrite an existing file. Trash
recovery does not create a version. Rotating a share link invalidates the previous
link; deleting an asset is permanent and breaks references to it. Server permissions
apply to every operation.

`--json` emits a single JSON value on stdout for `get`, `types`, `content`, `data`, `trash`, `share`, `assets`,
`comments`, `collaborators`, `reviewed`, `ls`, `find`, `search`, `history`, `tags`, `diff`, `views`, and `whoami`.
Errors go to stderr with a nonzero exit. `get --json` returns `{name, version, source}`;
`diff --json` returns `{name, diff}`. With `--files --json` it returns
`{name, from, to, bundled, files, visual_url}`. With `get --output FILE --json`, the source is
also written to the file. `views` already uses JSON by default.

MCP exposes `list_trash`, `restore_page`, `trash_page`, `get_share_link`,
`rotate_share_link`, `list_assets`, `upload_asset`, `delete_asset`, `list_open_comments`,
`resolve_comment` and `reopen_comment`. Use `get_open_feedback` for outstanding threads
on one page or `list_comments` for the entire discussion. `get_page` reads the entry
source. For a [published folder](mcp-maintenance.md), use `list_bundle_files`,
`read_bundle_file` and `apply_bundle_changes`. `upload_asset` takes a file name and standard base64 bytes, so the
MCP server does not need access to the client's filesystem. MCP results are already
structured; no JSON flag is needed.

## Named access

Choose **Share** in Review or the page bar to invite a viewer, commenter or editor to a private page.
The [permissions guide](collaborators.md) covers the browser, CLI, MCP and API, including
how to remove a single user and how **Needs my review** works.

## Activity

**Activity** in a page's menu shows when the page was created, its total viewers and total
views, and who viewed it: each person's name, how often they opened it and when last. It is
also a button in Review and in the site's frame, and a link under a note's title.

- **Names need `track-people` on.** An admin runs `html-server config track-people on`; views
  from before that have no name. Names also need sign-in through SSO: with token sign-in a
  browser opens most pages anonymously.
- **Who sees names:** anyone signed in who can open the page. On a private page only the owner
  sees them, because they would show who else is invited. Everyone else gets the totals.
- **Total viewers** counts each signed-in person once. A viewer without a name can't be
  recognized the next day, so they count again on each day they come back.
- The owner's own views are included, and marked. Crawlers, previews and tools don't count.

As JSON it is `GET /api/artifacts/<name>/activity`, which names the 200 latest viewers.
`html-server views NAME` still gives a page's owner its views by day, version and link.

## Limited links

A page's share link (`/v/<id>`) works until it is rotated. A **limited link** is a separate
link that ends by itself. Make one from the page menu (**Limited links…**) or the review
page, from the terminal, or over MCP (`create_share_link`):

```sh
html-server share trip-plan.html --expires 7d --views 20 --password "boarding" --for "Sam"
html-server share trip-plan.html --links          # what's out, with views used
html-server share --revoke 12
```

Give at least one limit: `--expires` (`30m`, `12h`, `7d`, at most 365 days), `--views`
(opens in a browser; crawlers and previews don't count), or `--password` (asked on a small
page; ten tries a minute). `--pin VERSION` keeps the link on one version. `--for` is a note
for you. Only the page's owner makes and revokes them, up to 50 a page. An expired, used-up
or revoked link answers **410 Gone**. Rotating the page's share link, or making the page
private, ends its limited links too. Over HTTP: `POST /api/artifacts/<name>/links`
(`{"expires_in": "7d", "max_views": 20, "password": "...", "version": 3, "note": "..."}`),
`GET` the same to list, `DELETE /api/links/<id>` to revoke.

A published folder's files are addressed by the page's own share link, so a browser that
already loaded them can keep loading those exact files after its limited link ends.

## Change page visibility

In a browser, open **Share** on the page and choose **Private**, a team or **Public**. From a terminal,
make an existing private page public without uploading it again:

```sh
html-server visibility research/report.html public
```

Use `private` to hide it again and revoke its old share links, or `team` so that only
the page's [team](teams.md) reads it (`--team NAME` gives it one). Only the owner can
change visibility; content and version history stay unchanged. Single sign-on
requirements still apply to public pages.

With MCP, call `set_page_visibility` with
`{"name":"research/report.html","visibility":"public"}` (or `"team"`, with `"team"` naming
one of yours if the page has none; or `"private"`).
