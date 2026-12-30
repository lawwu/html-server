# HTTP API

The full reference is the server's own **Use the API** page (`/docs/api`, or `/docs/api.md`), generated
from the route table. A summary, with `A=http://127.0.0.1:8765` and
`H="Authorization: Bearer $HTML_SERVER_TOKEN"`:

## Access and page names

Public pages are readable by everyone allowed into the server. Authenticated reads
also include your own pages, [team pages](teams.md) you may read and private pages
[shared with you by name](collaborators.md). See the [permission matrix](collaborators.md#permission-matrix)
for writes. Use `?scope=shared` or `?scope=review` on lists and search to narrow results
before counts and pagination.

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

## Requests with curl

| Do | curl |
| --- | --- |
| Upload, or add a new version | `curl -T trip-plan.html -H "$H" $A/api/artifacts/` (curl adds the file name because the URL ends in `/`; `.md` and `.ipynb` work the same) |
| Add a version note | add `-H "X-Note: drop rental car"` |
| Upload under a different name | `curl -T page.html -H "$H" $A/api/artifacts/other-name.html` |
| Upload as private | add `-H "X-Visibility: private"` |
| Upload for a team | add `-H "X-Team: docs"` (its members edit it), and `-H "X-Visibility: team"` so only they and admins read it |
| View | `$A/pages/trip-plan` · an old version: `?v=1` · the page alone: `?raw=1` |
| Page data | `curl "$A/api/artifacts/rsvp.html/data?scope=each"` · `curl -X PUT -H "$H" -d '{"scope":"shared","key":"numbers","value":{"signups":4812}}' $A/api/artifacts/dashboard.html/data` |
| Page types | `curl $A/api/types` · make or change: `curl -X PUT -H "$H" -d '{"type":"slides","content":{...}}' $A/api/artifacts/deck.html/content` · read: `curl $A/api/artifacts/deck.html/content` · with files beside it: `-d '{"type":"trace","content":{...},"files":[{"path":"details/0.json","text":"{...}"}]}'` |
| Sheet cells | read: `curl -H "$H" "$A/api/artifacts/costs.html/cells?sheet=Items&range=A1:D20"` · change: `curl -X POST -H "$H" -d '{"cells":{"B2":40}}' $A/api/artifacts/costs.html/cells` ([Sheets](sheets.md#agents)) · as Excel: `curl -OJ -H "$H" "$A/api/artifacts/costs.html/content?format=xlsx"` |
| Your own types | publish: `curl -X PUT -H "$H" -d '{"template":"<!doctype html>...","definition":{...}}' $A/api/types/templates/report.html` · read: `curl "$A/api/types/templates/report.html?template=1"` · move a page to the newest: `-d '{"content":{...},"type_version":"latest"}'` |
| Copy a page as your own · save its source | `curl -X POST -H "$H" -d '{"to":"my-plan.html"}' $A/api/artifacts/trip-plan.html/duplicate` · `curl -OJ "$A/api/artifacts/trip-plan.html/versions/1?download=1"` |
| Search | `curl "$A/api/search?q=beach+shelling"` (`&tag=`, `&folder=`, `&owner=`, `&team=`, `&limit=`, `&offset=`) · a phrase, and pages to leave out: `curl -G $A/api/search --data-urlencode 'q="packing list" -draft'` · longer passages: `&excerpts=3` · see [Narrowing a search](site.md#navigation-and-search) · 300 searches a minute from one address, 900 with a token, then a 429 with `Retry-After` |
| List | `curl $A/api/artifacts` · `?q=`, `&owner=alice`, `&category=`, `&limit=` (up to 500) and `&offset=` for the next ones |
| Metadata and version history | `curl $A/api/artifacts/trip-plan.html` · `?summary=1` for metadata, `?summary=version&v=2` for one attribution, `?summary=history&limit=5&before=20` for recent notes before v20 |
| List versioned files | `curl -H "$H" "$A/api/bundles/reports/quarterly.html?v=2&prefix=charts/"` · `limit` and `offset` page through paths |
| Read one file | `curl -H "$H" "$A/api/bundles/reports/quarterly.html?v=2&path=charts%2Frevenue.js&offset=0&limit=4096"` · returns JSON with text or base64 |
| Publish a batch | `curl -X PATCH -H "$H" -H "Content-Type: application/json" --data-binary @changes.json "$A/api/bundles/reports/quarterly.html"` · use the [MCP example](mcp-maintenance.md) without `name`, which is in the URL |
| Inspect open feedback | `curl -H "$H" "$A/api/feedback/reports/quarterly.html?limit=5"` · optional `version`, `since` and `cursor` |
| Source of version n | `curl $A/api/artifacts/trip-plan.html/versions/2` |
| What changed | `curl $A/api/artifacts/trip-plan.html/diff` (previous vs latest) · `?from=1&to=3` · `?of=source` |
| Changed files | `curl -H "$H" "$A/api/artifacts/dashboard.html/diff?from=1&to=3&of=files"` · `?file=css/site.css` for one changed file |
| Compare visually in the browser | `/review/dashboard.html?of=visual&from=1&to=3&mode=slider&viewport=mobile` |
| Make an old version current | `curl -X POST -H "$H" $A/api/artifacts/trip-plan.html/versions/2/restore` |
| Make private or public | `curl -X POST -H "$H" "$A/api/artifacts/trip-plan.html/visibility?to=private"` |
| List named collaborators | `GET /api/artifacts/trip-plan.html/collaborators` |
| Invite or change a role | `PUT /api/artifacts/trip-plan.html/collaborators` with `{"name":"bob","role":"commenter"}` |
| Remove one account | `DELETE /api/artifacts/trip-plan.html/collaborators?name=bob` |
| Mark the current version reviewed | `POST /api/artifacts/trip-plan.html/reviewed` with `{"version":2}` |
| Share by link | send the owner-only `share_url` (`/v/<random id>`); `?v=n` works there too |
| Revoke a share link | `curl -X POST -H "$H" $A/api/artifacts/trip-plan.html/share` returns a replacement; the old link stops working |
| Tag | `POST /api/tags` with `{"pages": [...], "add": [...], "remove": [...]}` |
| Feature or unfeature (admin) | `POST /api/artifacts/<name>/pin` to pin a page · `DELETE /api/artifacts/<name>/pin` to unpin it |
| Feature or unfeature a selection (admin) | `POST /api/pins` with `{"pages":["a.html","b.md"],"pinned":true}` or `false` for `pinned`. Send 1 to 100 exact names. Each entry in `results` gives the page’s status or error in selection order. |
| Pin or unpin for yourself | `POST /api/artifacts/<name>/my-pin` · `DELETE /api/artifacts/<name>/my-pin` |
| Images and PDFs for notes | `curl -T diagram.png -H "$H" $A/api/assets/` · served at `/assets/diagram.png` to those who may see it · yours: `curl -H "$H" $A/api/assets` |
| Comments | `curl $A/api/artifacts/trip-plan.html/comments` · waiting on your pages: `curl -H "$H" $A/api/comments` · add: `curl -X POST -H "$H" -d '{"body":"..."}' $A/api/artifacts/trip-plan.html/comments` |
| Who viewed a page | `curl -H "$H" $A/api/artifacts/trip-plan.html/activity` |
| Page views (owner) | `curl -H "$H" $A/api/artifacts/trip-plan.html/views` |
| Graph, stats | `curl $A/api/graph` · `curl $A/api/stats` |
| Trash, restore, purge | `curl -X DELETE -H "$H" $A/api/artifacts/trip-plan.html` · `POST …/restore` · `DELETE …?purge=1` (trashed only) |
| Your trash | `curl -H "$H" "$A/api/artifacts?state=trashed"` |
| Who am I · replace your token | `curl -H "$H" $A/api/me` · `curl -X POST -H "$H" $A/api/me/token` |
| Users (admin) | `POST /api/users` `{"name":"bob"}` · `GET /api/users` · `POST /api/users/bob/token` · `DELETE /api/users/bob` (deletes their pages too) |
| A one-time link that shows bob a new token (admin) | `curl -X POST -H "$H" $A/api/users/bob/claim`: `claim_path`, never the token. See [Tokens from a GitHub workflow](users.md#tokens-from-a-github-workflow) |

Every GET route also answers **HEAD** (`curl -I`, link checkers, uptime monitors) with the
same status and headers and no body; HEAD requests don't count as views.

Pass options as headers with `curl -T`: curl only appends the file name when the URL ends
in `/`, so `.../api/artifacts/?note=x` arrives without a name and gets a 400 that explains
this. Query parameters work when the name is spelled out in the URL.

Use `?summary=1` on a page upload to return the current metadata without `versions`,
`moves` or `made`. The same option works for bundles, types, typed content, publishing
with metadata, copies, version restores and approved updates. Without it the response
still includes the full history.
On a typed content read, `?summary=1` returns just the page name, type and version numbers.

Errors include a JSON `error` message and can include `details`. For example, a
stale base returns HTTP 409 with
`"details":{"code":"version_conflict","base_version":2,"latest_version":3}`.
List the current files and compare changes before editing again. Pass the manifest's
optional `base_check` with `base_version` to detect a replaced page or changes to sharing.
See [conflict recovery](mcp-maintenance.md#feedback-and-recovery).

Owners receive the page's `share_url`. Only the owner receives it for a private
page. Team members and admins also receive it for team-only pages. Managing
invitations leaves links intact. Making a public page private revokes its previous
share link, including access to old versions. Fetch the new owner metadata to
share it again. Owners can also rotate a private page's
link with `POST /api/artifacts/<name>/share`. After upgrading from an older version, rotate
links for private pages that were previously public, since their metadata may have exposed
the old capability.

## Pages as Markdown for agents

Any page comes as Markdown when asked: `Accept: text/markdown` (preferred over `text/html`)
or `?format=md` on its address or its share link. A note is its own source; a notebook is
its Markdown and code cells; an HTML page is what a reader sees, with its headings, lists,
links (made whole), tables and code, and without its scripts, styles and drawings. Who may
read the page may read its Markdown, and `?v=n` asks for an old version. HTML answers carry
`Link: <...?format=md>; rel="alternate"; type="text/markdown"`.

```sh
curl -H "Accept: text/markdown" $A/pages/trip-plan.html
curl "$A/pages/trip-plan.html?format=md&v=2"
curl "$A/api/artifacts/trip-plan.html/versions/2?format=md"
```

The version API reads Markdown without counting a page view. For an earlier HTML version,
the heading comes from that version's source and relative links use the address where it
was written, even after a move. Omit `?format=md` to read the original bytes.

`/llms.txt` ([llmstxt.org](https://llmstxt.org)) lists the pages you may read, newest
first and up to 500, each linked as Markdown, and says where the API is. Send a token to
see your own pages there too. Over MCP, `get_page` with `"markdown": true` returns the
Markdown in place of the HTML source.

## Check an upload before sending its contents

Send `POST /api/upload-plan` with your usual sharing options and up to 100 paths.
This example checks a new or existing page without sending the file or reserving
the name.

```sh
curl -H "$H" -H 'Content-Type: application/json' \
  -d '{"files":[{"kind":"page","path":"reports/weekly.html"}]}' \
  "$A/api/upload-plan?visibility=private"
```

Each entry in `results` corresponds to the file at the same position. Look for an
error on each row. For a page or bundle, check `path`, `base` (zero for a new page),
`next_version`, `visibility` and `team`. The available kinds are `page`, `bundle` and
`asset`. An asset shows whether it will replace a file and who can see it now.

Send the returned `check` as `X-Upload-Plan` on the corresponding page, bundle or asset
PUT with the same credentials, destination and sharing choices. The server checks
the destination again when saving. If it changed, get another preview and review it
before retrying. Each file is a separate write.

## Publish content and metadata together

Use `PUT /api/publish/<name>` to create or append, or `POST` to require an unused name.
Start the body with one JSON line (up to 64 KiB) followed by a line feed. Set `kind`
to `page`, `bundle` or `content` and optionally include `category` and `made`. Follow
the line feed with the usual raw page bytes, bundle JSON or typed content JSON.
For example, this shell command creates a page with attribution.

```sh
{ printf '%s\n' '{"kind":"page","made":{"model":"Example"}}'
  cat trip-plan.html
} | curl -X POST -H "$H" --data-binary @- "$A/api/publish/trip-plan.html"
```

If either the metadata or the content is invalid, the entire write fails. Update
the server before using a newer CLI or MCP client to publish with these fields.
Plain uploads still use their existing routes.
