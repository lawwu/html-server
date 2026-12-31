// The command line's usage text: printed by `html-server --help` (with this machine's
// paths and server) and shown on the Docs page (with generic ones). One copy, so the two
// can't drift.
import { DEFAULT_HOST, DEFAULT_PORT, VERSION } from './config.js';

export const usage = ({ backupDir, homeDir, server = null }) => `html-server ${VERSION} — host, version, search and link HTML pages and Markdown notes

Run the server (on this machine, straight to the database):
  serve [--port ${DEFAULT_PORT}] [--host ${DEFAULT_HOST}] [--db PATH] [--sandbox-allow PERMISSION]...
                                        --sandbox-allow adds a sandbox permission for pages, e.g. allow-downloads
  create-user NAME [--admin | --claims-only] [--save]
                                        print a new user's token once (--save: also keep it for this CLI);
                                        --claims-only: a token that can only make claim links, for CI
  reset-token NAME [--save]              new token for a user who lost theirs; pages are kept
  backup [PATH] [--keep N]               snapshot the database (safe while serving); default: ${backupDir}
                                        --keep N: then delete all but the newest N backups there
  config [usernames name|email] [editing owner|open] [teams anyone|admin] [email-domains DOMAIN,...|any]
         [track-people on|off] [track-searches on|off]
                                        show or change this deployment's settings; teams: who makes teams
                                        (anyone signed in, or admins only); email-domains: where email
                                        usernames may be (any: anywhere); track-searches: count what is
                                        searched for and what found nothing, never who searched
                                        track-people records signed-in views and keeps daily API totals
                                        by account, for each page's Activity and the admin usage and
                                        retention reports (default off)
  import-sqlite PATH [--apply] [--replace-telemetry]
                                        move a SQLite database into the PostgreSQL DATABASE_URL names:
                                        a preview unless --apply; never into a database already in use

Deploy it to Cloudflare Workers instead (free tier; data in a Durable Object's SQLite):
  deploy cloudflare [--name NAME] [--user NAME]
                                        signs in to Cloudflare if needed, deploys, and on the first deploy
                                        creates the admin (--user, default your login name) and signs this
                                        CLI in. Run it again to update; data and tokens stay

Connect AI apps (Claude Desktop, Claude Code, Cursor, …) over MCP:
  mcp                                   run as an MCP server on stdin/stdout (the app starts this; see Docs)

Sign this CLI in to a server (saved, so there's nothing to add to your shell profile):
  login [--url URL] [--token TOKEN]     asks for anything missing; checks it before saving
  logout

Use a running server:
  put FILE_OR_DIR [NOTE] [--private | [--team NAME] [--team-only]] [--name PATH] [--folder FOLDER] [--base N] [--kind document|prompt|skill|markdown]
                                        Create prompts and skills from Markdown. SKILL.md and PROMPT.md are recognized automatically.
                                        upload an .html page, .md note or .ipynb notebook; it lives at /pages/<file name>.
                                        --team NAME gives the page to your team. --team-only limits reading to the team and admins.
                                        A new page can take its team from the folder.
                                        --base N requires an existing page at vN. Use --base 0 to create only.
                                        pass a folder with index.html to publish one version of a static site
  types [TYPE]                          page types (slides, dashboard, sheet, sql, trace, whiteboard, and your server's type pages): ready-made pages
                                        that draw a JSON document; with TYPE, an example of its content (--json: with its schema)
  types put NAME TEMPLATE.html TYPE.json [NOTE] [--private | [--team NAME] [--team-only]] [--base N]
                                        publish a page type of your own as a type page; TYPE.json holds its title,
                                        description, schema and example
  types get NAME [--output DIR] [--version N]
                                        write a type's template.html and type.json, to change and put back
  new TYPE NAME CONTENT.json [NOTE] [--private | [--team NAME] [--team-only]]
                                        make a page from a type; only the content is yours to write
  new trace NAME --from SESSION.jsonl [NOTE] [--title TEXT] [--private | [--team NAME] [--team-only]]
                                        a new trace from a Claude Code or Codex transcript
                                        choose a fresh name. Private unless you choose a team.
  trace SESSION.jsonl [--title TEXT]    print a transcript's trace content, to read or trim before new trace
  content get NAME | content put NAME CONTENT.json [NOTE] [--base N] [--upgrade]
                                        read a typed page's content, or give it new content as its next version;
                                        --upgrade moves a page made from a type page to the type's newest version
  runs add NAME --at N [--output FILE] [MORE_FILES...] [--trace FILE]
                                        [--agent NAME] [--model NAME] [--title TEXT] [--note TEXT] [--sha256 HASH]
                                        [--prompt NAME@N | --skill NAME@N] [--output-page NAME@N]
                                        [--shared [--share-trace]]    defaults to private. Redact secrets before uploading
          runs ls NAME [--at N] [--limit N] [--offset N]
          runs get ID [--file trace|N --output PATH]    outputs start at 1. PATH must be new
          runs visibility ID private|shared [--share-trace]
          runs rm ID                    permanently delete the run and its uploaded files
  get NAME [--output FILE] [--version N] [--json]
                                        download exact source; output files must not already exist
  trash ls | trash restore NAME        list your trash or recover a page without adding a version
  share NAME [--rotate]                 retrieve a share link; --rotate revokes the old one (owner only)
  share NAME --expires 7d [--views N] [--password TEXT] [--pin VERSION] [--for WHOM]
                                        make a limited link: one that stops working after a time (30m, 12h, 7d) or so many views,
                                        asks a password, or shows one version only
  share NAME --links | share --revoke ID
                                        list a page's limited links, or end one
  assets ls | assets put FILE [--name NAME] | assets rm NAME
                                        manage uploaded images and PDFs (rm deletes permanently)
  collaborators ls NAME | collaborators set NAME USER viewer|commenter|editor | collaborators rm NAME USER
                                        list, invite, change or remove a private page collaborator (owner only)
  reviewed NAME N                       mark the latest version N reviewed for yourself
  comments open [NAME] | comments ls NAME | comments resolve ID | comments reopen ID
           | comments add NAME TEXT [--at N] [--quote TEXT | --reply-to ID]
                                        open: the comments waiting on your pages (or on NAME), with replies;
                                        ls: all comments on a page. Add a comment or reply with add.
                                        resolve, reopen: author with comment access or page owner
  history NAME                          every version, with date, author and note
  visibility NAME public|team|private [--team NAME]
                                        change who reads a page without uploading a version (owner only); team: only
                                        its team and admins (--team gives it one). Fewer readers than before revokes old share links
  team ls | team show TEAM | team page PAGE TEAM|none
                                        your teams; one team's members; give a page of yours to a team you're in
                                        (its members may then edit it), or with none take it back
  team folder FOLDER TEAM|none [--team-only] | team adopt FOLDER
                                        make a folder a team's (an admin, or a maintainer of the team): only its
                                        members add pages there, and a new page is the team's (--team-only: and
                                        theirs alone to read). adopt: give that team your pages already in it
  team create TEAM                       regular users become the first maintainer. An admin's team starts empty.
                                        Only admins can create teams when config teams is set to admin.
  team delete TEAM                       delete a team you maintain (admins can delete any team)
  team add TEAM USER [--maintainer] | team remove TEAM USER
                                        (a maintainer of the team, or an admin) its members; --maintainer: may do this too
  made NAME [--prompt TEXT] [--model NAME] [--tool NAME] [--skill NAME]... [--trace PAGE]
                                        show or say how a page was made (put takes the same options)
  pin NAME | unpin NAME                 pin to or unpin from Featured on the home page (admin only)
  tag add TAG NAME... | tag rm TAG NAME...   tag or untag many pages at once
  tags                                  every tag in use, with counts
  categories [add NAME [DESCRIPTION] | rm NAME | set PAGE [CATEGORY]]
                                        the site's own categories: list them, change the list (admin), or put a page in one
                                        (put takes --category NAME)
  webhooks [ls] | webhooks add URL [--events LIST] [--all-pages] [--format json|slack|discord|text] [--secret TEXT]
  webhooks test ID | webhooks rm ID     tell Slack, Discord, ntfy or any address when a page is published, commented on,
                                        or opened by a limited link (admin). Public pages only, unless --all-pages
  import DIR [--private | --team NAME [--team-only]]
                                        upload every .html file in DIR (re-runnable: unchanged files are skipped;
                                        --private and --team apply to the pages it creates)
  sync DIR [--private | [--team NAME] [--team-only]] [--folder FOLDER] [--migrate-paths] [--prune] [--dry-run] [--install-hook] [--okf]
                                        upload a Markdown/Quartz/Obsidian folder (notes, notebooks, .html, images), recursively;
                                        re-runnable; --prune trashes pages whose file is gone; --install-hook re-syncs
                                        on every git commit and pull. A Quartz repo syncs content/ and its ignorePatterns;
                                        a knowledge bundle (OKF: its index.md declares okf_version, or --okf) is read as one
  mv FROM TO                            move or rename; old links and history survive
  cp FROM TO                            copy a page you can read into a new private page of your own
  ls [--kind KIND] [--scope shared|review] [--folder FOLDER] [--team NAME] [--sort updated|created|views|title]
                                        pages you can read, featured first. Use --scope shared for Shared with me
                                        or --scope review for Needs my review
  search WORDS... [--kind KIND] [--scope shared|review] [--folder FOLDER] [--tag T] [--concept-type TYPE] [--owner USER] [--team NAME] [--sort S] [--any]
         [--limit N] [--offset N] [--excerpts N] [--json]
                                        search titles, file names and text; best matches first
                                        (--sort: updated, created, views or title instead).
                                        'trip "packing list" -draft': quoted words match together, and
                                        -word leaves pages out; --any: pages with any of the words;
                                        --excerpts N: up to N longer passages from each page
  find WORDS... [--kind KIND] [--scope shared|review]  list pages that match every search term
  open NAME | review NAME               open the page, or its review page, in a browser
  diff NAME [FROM TO] [--source]        what changed (default: previous vs latest)
  diff NAME [FROM TO] --claims          compare evidence by stable claim ID
  diff NAME [FROM TO] --files           list changed files and a visual comparison link
  diff NAME [FROM TO] --file PATH       show one bundled file's changes
  restore NAME N                        make version N current again (adds a copy)
  views NAME                            page views report
  data ls NAME | data get NAME KEY | data set NAME KEY JSON | data rm NAME [KEY]   [--scope shared|each|mine]
                                        what a page keeps of what its readers do: read it, or write it (--base REV:
                                        only if it hasn't changed since); rm with no KEY empties the scope (owner)
  rm NAME [--purge]                     trash; --purge deletes for good (trash first)
  whoami
  claim-link NAME                       (admin or claims-only) a one-time link that shows NAME a new token in their browser;
                                        makes the user if needed. For CI: the guide, "Tokens from a GitHub workflow"
  --json                                structured output for get, runs, types, content, data, trash, share, assets, comments,
                                        collaborators, reviewed, ls, find, search, history, tags, diff, views and whoami
  --version                             print the version

Data lives in ${homeDir} (HTML_SERVER_HOME moves it), or in PostgreSQL when
DATABASE_URL is set to a postgres:// URI (server commands only; see the guide's PostgreSQL page).
Behind a proxy that changes the address serve sees, HTML_SERVER_PUBLIC_URL gives it.
Client commands use the server and token saved by login (or by the first serve on
this machine). HTML_SERVER_URL and HTML_SERVER_TOKEN override them for one shell.${server ? `\nCurrently: ${server}` : ''}`;
