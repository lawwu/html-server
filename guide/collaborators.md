# Named collaborators

Use named access when someone should sign in to read, review or edit **one private artifact**.
The owner can remove one person without disturbing anyone else or changing a link.

## Invite or remove someone

1. Sign in as the owner and open **Review** for the page. The command `html-server review plans/brief.md` opens it in a browser. The browser needs its own sign-in.
2. Choose **Share**, enter an existing username and select **Can read** (viewer), **Can comment** (commenter) or **Can edit** (editor). An HTML page's bar has **Share** too. Matching people appear as you type: every account for an admin, and otherwise your teammates, owners of pages you can read and people you have invited before. Anyone else can be invited by their full username, which is the whole email address on servers with email usernames.
3. Choose **Invite**. The page appears in that person's **Shared with me** immediately. They get a [notification](notifications.md) on the site. No account is created and no email is sent. **Copy link for invited people** gives you an ordinary URL that requires access.
4. To change a role or remove someone, return to **Share** and use the controls beside their name.

**Share links are independent.** Anyone with a working [share link](managing-pages.md#limited-links)
can still open it after you remove them. Rotate the ordinary link or revoke an individual
limited link if needed. A server that requires [single sign-on](sso.md) still requires it.

## Find and review pages

Choose a view in **Artifacts** or your account menu. The default library is public.

- **Shared with me** (`/?scope=shared`) lists active private pages with an invitation for
  your account. Your own pages, team membership and visits through links do not count.
- **Needs my review** (`/?scope=review`) shows the invitations where you are a commenter
  or editor, someone else published the current version, and you have yet to review it.

To finish a review, choose **Mark reviewed** on the current version or leave a comment or
reply on it. Simply reading the page leaves it pending. Replies belong to their thread's
version. If your last comment or reply disappears, the page returns to your queue unless
you also marked it reviewed. Resolving a thread keeps the comment. A new version by
someone else puts the page back in your queue. Each person has a separate queue.

## Permission matrix

The following rules apply to an **active private page** in the browser, HTTP API, CLI and MCP.
A link alone allows a render within its limits. Other users include administrators without
an invitation, members of an associated team, and guests.

| Action | Owner | Viewer | Commenter | Editor | Link alone | Other users |
| --- | :---: | :---: | :---: | :---: | :---: | :---: |
| Render the page, previews and past versions | Yes | Yes | Yes | Yes | Within limits | No |
| Load its authorized assets and versioned bundle files | Yes | Yes | Yes | Yes | Within limits | No |
| Discover in lists, search, tags, folders, graph and statistics | Yes | Yes | Yes | Yes | No | No |
| Read metadata and source, view history, compare renders and inspect bundle diffs | Yes | Yes | Yes | Yes | No | No |
| Read comments, replies and open threads | Yes | Yes | Yes | Yes | No | No |
| Pin for yourself, heart or make a private copy | Yes | Yes | Yes | Yes | No | No |
| See the page in Shared with me | No | Yes | Yes | Yes | No | No |
| Post comments and replies | Yes | No | Yes | Yes | No | No |
| Resolve, reopen or delete comments | Any | No | Own | Own | No | No |
| See pending versions and mark reviewed | No | No | Yes | Yes | No | No |
| Publish a version, patch or replace a bundle, or restore a version | Yes | No | No | Yes | No | No |
| Edit a live Markdown note, change tags, category or version attribution | Yes | No | No | Yes | No | No |
| Save personal page data (`mine`) | Yes | If enabled | If enabled | If enabled | No | No |
| Write page data others see | Yes | No | No | If enabled | No | No |
| Change the sync source, rename, move or view detailed traffic | Yes | No | No | No | No | No |
| See or change collaborators, retrieve or rotate a share link, manage limited links | Yes | No | No | No | No | No |
| Manage maintenance instructions, see a pending proposal or approve or reject it | Yes | No | No | No | No | No |
| Change visibility or team, trash, recover or purge | Yes | No | No | No | No | No |
| Feature or unfeature | Admin only | No | No | No | No | No |

- **Mark reviewed** applies to the published version. It has no effect on a pending
  [maintenance proposal](living-artifacts.md). Only the owner can approve it. The
  resulting version enters the queue like any other new version. A restricted
  maintenance key cannot invite people, read the roster or mark a page reviewed.
- A grant covers the page's history, including versions published before the invitation.
  It gives no access to sibling pages, unrelated assets or the owner's credentials.
  A limited link can be pinned to one version. Viewing rendered content always allows a
  recipient to save what they see.
- Only top-level comments have a resolution state. Deleting one removes its replies.
  Downgrading an author to viewer or removing them stops further changes to their comments.
- An editor can reuse files already authorized for this page. Only the uploader changes
  or deletes an uploaded asset. [Page data](page-data.md) keeps its per-reader isolation
  and write policy. The live editor excludes synced notes.
- An invitation follows the page and the user through moves, name changes and token resets.
  Changing the role preserves review status. Revoking it invalidates its file URLs and ends
  live access. Reinviting creates a new grant. Comments remain part of their versions.
  Previously downloaded copies remain with the recipient.

### Other audiences and lifecycle

Named roles apply only while the page is active and private. Making it public, changing it to
team visibility or trashing it suspends the roles. Returning to active private status restores
the remaining invitations. An owner can list or remove suspended invitations through the
API, CLI or MCP. Purging the page or deleting the account removes its invitations.

| Page state | Readers | Who can comment | Who can add or restore versions |
| --- | --- | --- | --- |
| Public | Everyone allowed into the server | Signed-in users | Owner, the page's team and any signed-in user under [open editing](versions.md#open-editing) |
| Team | Owner, [team](teams.md) members and site admins | Signed-in readers | Owner and team members |
| Trashed | Owner for metadata, source and history | Nobody | Restore the page first |
| Purged | Nobody | Nobody | Nobody |

Only the owner controls visibility, the team, moves, trash and share-link rotation.
Existing team links remain available to team readers. Changing the audience can still
rotate links under the [existing team rules](teams.md#page-visibility-and-permissions).
The owner can moderate any thread. Other authors need current comment access.

## CLI and MCP

```sh
# Owner
html-server collaborators set plans/brief.md alex commenter
html-server collaborators ls plans/brief.md --json
html-server collaborators set plans/brief.md alex editor

# Alex
html-server ls --scope shared
html-server search launch --scope review --json
html-server review plans/brief.md
html-server comments add plans/brief.md "Checked the dates" --at 3
html-server reviewed plans/brief.md 3

# Owner
html-server collaborators rm plans/brief.md alex
```

MCP offers `set_collaborator` with `{"name":"plans/brief.md","user":"alex","role":"commenter"}`,
`list_collaborators` with the page name and `revoke_collaborator` with the page name and user.
Pass `scope` as `shared` or `review` to `list_pages` and `search_pages`. Call `mark_reviewed`
with the exact name and version you read. A stale version returns a conflict.

For [targeted bundle changes](mcp-maintenance.md), all named roles can inspect
files and read open feedback. An editor can preview and apply changes. Pass
the manifest’s `base_check` with `base_version` to catch a replaced invitation
as well as a change of version. Recheck the manifest after a conflict.

## HTTP API

Use a bearer token or the site's authenticated session. Use the exact page name for writes.
For an example page `plans/brief.md`, let `P` be `/api/artifacts/plans/brief.md`.

| Request | Result |
| --- | --- |
| `GET P/collaborators` | Owner sees an array of `{name, role}` records |
| `GET P/invitees?q=al` | Owner sees up to 8 matching usernames to invite, from the people described above |
| `PUT P/collaborators` with `{"name":"alex","role":"viewer"}` | Add or update one account, returning its username and role |
| `DELETE P/collaborators?name=alex` | Remove only Alex, returning `{"revoked":"alex"}` |
| `POST P/reviewed` with `{"version":3}` | Mark v3 reviewed for the caller if it is still current |
| `GET /api/artifacts?scope=shared` | The caller's invitations |
| `GET /api/search?q=launch&scope=review` | Matching pages pending review for the caller |

Lists and search include `role` and `needs_review`. The page description includes
`can_comment`, `can_edit`, `can_move` and `can_manage_collaborators`, and `open_editing`
on a public page that any signed-in user may edit. Comments carry
`can_change`. A private collaborator never receives the owner's `share_url`.
A missing sign-in for a personal view returns 401. Unreadable pages return 404 on read.
An action outside the reader's role returns 403. An upload to an unavailable name
can return 409 without revealing its owner. Unknown usernames return 404. Claims-only
accounts cannot accept page roles.
