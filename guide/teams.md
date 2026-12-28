# Teams

A team is a group of users that a page can belong to. Its members can add versions to
the page, and a page can be set so that only they and admins read it. A page still has one owner,
and belongs to at most one team.

```bash
html-server team create docs                     # as a regular user on a server with open team creation
html-server team add docs alice --maintainer     # a maintainer also adds and removes members
html-server team add docs bob                    # alice can run this too
html-server put runbook.html --team docs --team-only   # only the team (and admins) read it; its members edit it
html-server put guide.html --team docs                 # everyone reads it, the team edits it
html-server team page plan.html docs             # give a page you own to a team you're in (none: take it back)
html-server visibility plan.html team            # public | team | private
html-server teams                                # the teams you're in; `team show docs` lists members
```

## Page visibility and permissions

**Who makes a team.** By default, a regular user can create a team and becomes its first
maintainer. To restrict creation to admins on a Node server, run the following command.

```bash
html-server config teams admin      # `config teams anyone` turns it back; `config` shows the setting
```

On Cloudflare, set the Worker binding `HTML_SERVER_TEAM_CREATION` to `admin`
before deploying. See the [Cloudflare guide](cloudflare.md#team-creation).

Team names are first come, first served, like page names, so a refused name tells you a
team of that name exists. An admin's own `team create` starts with no members, since
admins make teams for other people. A team is deleted by one of its maintainers or an
admin (`team delete docs`).

| Visibility | Who reads the page | Who adds versions |
| --- | --- | --- |
| `public` | Everyone | The owner, the page's team if it has one, and any signed-in user under [open editing](versions.md#open-editing) |
| `team` | The owner, the team's members, and admins | The owner and the team's members |
| `private` | The owner and [named collaborators](collaborators.md) | The owner and invited editors |

- **The owner keeps control.** Only the owner trashes, deletes or moves a page, changes
  its visibility or its team, and rotates its share link. A page can only be given to a
  team its owner is in.
- **Admins read every team's pages**, since they could add themselves to any team
  anyway. Reading is all: they don't edit a page unless they own it or are in its team.
  On private pages admins and team members need their own invitation. The invitation
  only applies while the page is active and private.
- **A team's own pages stay out of sight** of everyone else: lists, search, the explorer,
  the graph, backlinks, tags and stats leave them out, and their address answers 404.
- **In a browser,** a tab sends no token, so members open a `team` page by its share
  link, which the API gives them as well as the owner (`share_url`). With
  [single sign-on](sso.md) the page's own address works for them too. The home
  page lists public pages whoever asks; `/?team=docs` lists a team's pages as you may
  read them, and the Account page links there.
- **Share links.** A `team` page's share link opens it for anyone who has it, like a
  private page's. Because members can see it, it is replaced whenever fewer people
  should read the page: when the page becomes `team` or `private`, when it changes team,
  and for every `team` page of a team that someone leaves or is removed from, or whose
  member's account is deleted (an admin's account: every `team` page).
- **Leaving and deleting.** A team can't be called `none`. A member can leave (`team remove docs bob`, as bob); pages
  they own stay the team's until they take them back. Deleting a team (`team delete`, one of
  its maintainers or an admin) keeps its pages: the `team` ones become private, the rest lose their team.
- **Files.** A `team` page shows its owner's images and PDFs to the team's members, as a
  public page shows them to everyone.
- **Sync and import:** `sync DIR --team docs [--team-only]` and `import` set the team on
  pages they create; pages that exist keep their setting.
- **Over HTTP:** `?team=NAME` or `X-Team` on an upload, `X-Visibility: team`,
  `POST /api/artifacts/<name>/team?to=NAME`, and `/api/teams` for teams and members
  (the Docs page lists each route). **Over MCP:** `list_teams`, and `team` on
  `publish_page` and `create_from_type`: a new page is then the team's alone unless the
  call also says `public: true`.

## Team stats

The **Your teams** tab of [Stats](site.md#usage-and-activity) shows what happened to a team's
pages over the last 90 days, or the period you pick. If you're in several teams, choose one
at the top. `/stats?team=docs#your-teams` opens on a team, and the Account page links there.

- **At a glance:** how many of the team's pages were opened, visits, versions published and
  how many members published them, and comments from people other than the page's owner.
- **Needs attention:** open threads where someone other than the page's owner has the last
  word, pages at least 3 days old that nobody but their owner has opened, and pages with 5
  or more visits and no new version or freshness check in 90 days.
- **Every page:** its owner, visits, comments, latest version, and when it was last updated
  and last opened.

Only the team's members and admins can open the report, and they all see the same numbers.
Admins can pick any team on the server, including teams they aren't in.
Pages set to `private` are left out, because the team can't read them. The report never says
who opened a page or how many signed-in readers did, since in a small team that could show
who it was. A page's owner is left out of its visits only where the server knows who they
are, as in [Your pages](site.md#usage-and-activity).

As JSON: `GET /api/stats/teams/docs` (`?days=365` or `?days=all`).

## Team folders

A folder can be a team's, so that its members are the only ones who add pages there:

```bash
html-server team folder handbook docs            # an admin, or a maintainer of docs
html-server team folder handbook/internal docs --team-only   # new pages there start as the team's alone
html-server put runbook.html --folder handbook   # a member: the page is the docs team's, with no --team
html-server team adopt handbook                  # give the team your pages that were already there
html-server team folder handbook none            # take the folder back
```

- **Making pages there is the team's.** Only its members create a page in the folder or
  move one into it, admins included. Folders inside follow it, unless one is given to a
  team of its own.
- **A page made there starts as the team's**, so its members can edit it; in a
  `--team-only` folder it also starts readable by the team alone. The uploader can say
  otherwise (`--team`, `--private`, `X-Visibility`). Choosing a different team keeps the
  team-only default. Clearing the team leaves a new page private unless visibility is explicit.
- **Who reads a page is still the page's own setting.** A folder never changes a page's
  readers: pages already there are untouched, and a page moved in or out keeps its team
  and visibility. `team adopt` gives the team your own pages in the folder that have no
  team, wherever that folder’s team governs. Their visibility stays the same.
- **Claiming a folder.** A maintainer can assign a folder to their team when they own every
  page in its subtree, including pages in the trash. If another publisher owns a page there,
  ask an admin to assign the folder. With open team creation the folder must also contain at
  least one active page. With admin-only creation a maintainer may claim an empty folder.
  A maintainer can change the default visibility on a folder already assigned to their team,
  even before its first upload. Replacing another team's assignment or assigning a folder
  inside another team's folder also requires maintaining that team. Admins can assign any folder.
- The folder's page says whose it is, and `team show` lists a team's folders. Over HTTP:
  `POST /api/folders/team?folder=handbook&to=docs` (`&team_only=1`; `&to=` takes it back)
  and `POST /api/folders/adopt?folder=handbook`.

Team membership is kept here, not read from your identity provider: with single
sign-on, groups from the provider are not mapped to teams.
