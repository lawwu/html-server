# HTTP API

The full reference is the server's own **Docs** page (`/docs`, or `/docs.md`), generated
from the route table. A summary, with `A=http://127.0.0.1:8765` and
`H="Authorization: Bearer $HTML_SERVER_TOKEN"`:

## Access and page names

**Everything is public by default.** Anyone can browse, open pages, list and search without
a token. Writes need a token, and only the owner can change or delete a page (unless
[open editing](versions.md#open-editing) is on).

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
| Your own types | publish: `curl -X PUT -H "$H" -d '{"template":"<!doctype html>...","definition":{...}}' $A/api/types/templates/report.html` · read: `curl "$A/api/types/templates/report.html?template=1"` · move a page to the newest: `-d '{"content":{...},"type_version":"latest"}'` |
| Copy a page as your own · save its source | `curl -X POST -H "$H" -d '{"to":"my-plan.html"}' $A/api/artifacts/trip-plan.html/duplicate` · `curl -OJ "$A/api/artifacts/trip-plan.html/versions/1?download=1"` |
| Search | `curl "$A/api/search?q=beach+shelling"` (`&tag=`, `&folder=`, `&owner=`, `&team=`, `&limit=`, `&offset=`) · a phrase, and pages to leave out: `curl -G $A/api/search --data-urlencode 'q="packing list" -draft'` · longer passages: `&excerpts=3` · see [Narrowing a search](site.md#navigation-and-search) · 300 searches a minute from one address, 900 with a token, then a 429 with `Retry-After` |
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
| A one-time link that shows bob a new token (admin) | `curl -X POST -H "$H" $A/api/users/bob/claim`: `claim_path`, never the token. See [Tokens from a GitHub workflow](users.md#tokens-from-a-github-workflow) |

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
