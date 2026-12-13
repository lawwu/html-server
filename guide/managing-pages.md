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
the page's [team](teams.md) reads it (`--team NAME` gives it one). Only the owner can
change visibility; content and version history stay unchanged. Single sign-on
requirements still apply to public pages.

With MCP, call `set_page_visibility` with
`{"name":"research/report.html","visibility":"public"}` (or `"team"`, with `"team"` naming
one of yours if the page has none; or `"private"`).
