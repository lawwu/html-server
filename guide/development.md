# Development

## The docs site

The Docs page, the README, this guide, the changelog and the example gallery are a static site on
GitHub Pages, **https://lawwu.github.io/html-server/**, drawn by HTML Server itself
rather than kept as a second copy of the docs:

```bash
npm run site                       # → _site/
python3 -m http.server -d _site    # or any static server; then http://localhost:8000
```

`scripts/build-site.js` asks the server's own request handler for each page, in-process
with a throwaway database holding `README.md`, `CHANGELOG.md` and every `guide/*.md` as
notes, and saves what it answers: the README is the home page and each guide page a note
beside it, with the explorer, local graph, contents and backlinks,
and the Docs page is built from the code as on every server. Links are made relative, so
the site works under any path. What needs a running server is left out: ⌘K search, page
versions, history and comments, the Pages and Stats sections, and the gallery's
search, filters and layouts. Hover previews, the local graph, **Copy markdown** and
light/dark work as on a server, since what they need is in the page. Then every link is
checked for static HTML `href`/`src`/`action` attributes, CSS URLs and generated graph/preview
data, including fragment targets. Missing destinations fail the build. Links constructed
only by an example's JavaScript are not statically checked.

`.github/workflows/pages.yml` builds and publishes the site on every push to `main`; it
needs **Settings → Pages → Source: GitHub Actions**. GitHub Pages can't send the sandbox
header (see [The sandbox](design.md#the-sandbox)), so there the notes and example pages run like
any other page of the site: fine for this repo's own pages, not for anyone else's.

## Development checks

Run `npm ci && npm test` for the Node suite. For real-browser isolation, navigation, focus
and 375px accessibility checks, run `npx playwright install chromium` followed by
`npm run test:browser`. Page editing and review (`test/browser.check.js`) run alongside
library navigation and uploads (`test/library.check.js`), single sign-on and data analysis.
Each file starts and cleans up its own Chromium instance, temporary home, database and
loopback server. `PLAYWRIGHT_EXECUTABLE_PATH` optionally selects an installed Chromium
executable. Restart the development server after editing the bundled gallery because
each process takes a snapshot of example metadata and content at startup.

The [permission matrix](collaborators.md#permission-matrix) runs through the HTTP
server on SQLite or PostgreSQL and the Durable Object SQLite adapter. To also exercise
the compiled Worker, set `TEST_WRANGLER` to a local Wrangler executable. Each test uses
its own temporary project, database and admin token.

```sh
node --test test/collaborators.test.js
TEST_DATABASE_URL="$LOCAL_TEST_DATABASE" REQUIRE_POSTGRES=1 node --test test/collaborators.test.js test/import-sqlite.test.js
TEST_WRANGLER="$(command -v wrangler)" node --test test/collaborators.test.js
```

`test/profile.test.js` checks file parsing and calculations. `test/analysis.check.js` covers
the browser workflow, network requests, sandbox and report contents. After updating the
Parquet dependencies, run `node scripts/build-parquet.js` to rebuild `public/parquet-reader.js`.
The reader and its notices ship with the site, so serving reports needs no build step or CDN.
After changing `src/document-*.js` or updating ProseMirror, run
`node scripts/build-document-editor.js` to rebuild `public/document-editor.js` in the same
way. `test/live-documents.test.js` fails while it is out of date.

For the [SQL workspace](sql-workspace.md), `node --test test/sql-workspace.check.js`
uses a real browser and a temporary server to import files, run queries and publish two
versions. This separate check downloads the pinned runtime from `cdn.jsdelivr.net`
and extensions from `extensions.duckdb.org`. It defaults to Chromium. Set
`SQL_WORKSPACE_BROWSER=firefox` or `SQL_WORKSPACE_BROWSER=webkit` to check
another installed Playwright browser.

**The workflows** (`.github/workflows/`) name exact action versions, and
`.github/workflows/actions.lock` records each one's commit, so a release tag moved to other
code later can't change what runs. After changing a workflow, relock with GitHub's
[gh-actions-lock](https://github.com/github/gh-actions-lock) and check it with
[zizmor](https://docs.zizmor.sh), as CI does (`.github/workflows/actions.yml`):

```bash
gh extension install github/gh-actions-lock   # once
gh actions-lock                               # pin new or changed actions
uvx zizmor .github/                           # security lint for the workflows
```

Relocking rewrites each `uses:` line it pins and drops a comment at the end of that line,
so keep comments (zizmor's `# zizmor: ignore[...]` among them) on lines of their own.
Dependabot's weekly update of the actions updates the lock file too.

## Performance checks

Run `npm run -s bench -- --sizes=100 --iterations=5 --cases=gallery,list,note,local`
for a quick check. The [benchmark guide](https://github.com/lawwu/html-server/blob/main/bench/README.md)
covers larger libraries, PostgreSQL, Cloudflare, browser actions and concurrent requests.
The [performance audit](https://github.com/lawwu/html-server/blob/main/docs/performance.md)
shows how to compare results and where time and memory go.

## Versioning

Releases are git tags, `vX.Y.Z`, following semantic versioning; [`CHANGELOG.md`](../CHANGELOG.md)
says what each one changed, and `html-server --version` says which one you're on. Install a
specific release with `npm install -g github:lawwu/html-server#vX.Y.Z`, or the newest with
`#latest` (what the install commands in the README use); without the `#…` you get the
latest `main`, which takes Dependabot's automatic updates as soon as they merge, before any
release.

### Stability

While the version is 0.x, any minor release may break things, and the changelog says so
when one does. From 1.0.0, these are the public interface, and breaking any of them needs
a major version:

- **Page addresses:** `/pages/<name>`, the short alias `/<name>`, folder addresses
  (`/research/report.html`, `/research/`), and redirects from a moved page's old address.
  People link to and bookmark these, so they matter most.
- **The HTTP API** as documented at `/docs`: routes, parameters, status codes and response
  fields. New fields may be added at any time, so read responses by key.
- **The `html-server` command line:** commands, flags, and what `sync` does with a folder.
- **The MCP tools:** names, inputs and results, with the same allowance for added fields.
- **Your data:** every 1.x release upgrades the database in place on startup, and a backup
  from any 1.x release restores into a later one.
- **Deploying:** a Cloudflare deployment made with `html-server deploy cloudflare` keeps
  working when redeployed with a later 1.x release.
- **Reserved names:** the list under [Design notes](design.md). A new name that takes
  an address from pages or folders would be a breaking change.

Not part of the interface, and free to change in any release:

- the site's HTML, CSS, layout and JavaScript (what pages look like, not their addresses);
- the gallery's example pages;
- API fields and routes that `/docs` doesn't document;
- the SQLite tables and columns: use the API or a backup, not the database directly;
- the code under `src/`, which is internal (the package publishes only the
  `html-server` command; nothing is exported to import).

Before 1.0: so far, each new site route (most recently `account`, in 0.16.0) has taken a
name that pages and folders could otherwise use. That has to stop before the reserved
names can be promised, either by moving new routes under a prefix the server already owns
or by settling the full list.

To cut a release, add its notes to the changelog's "Unreleased" section, then:

```bash
npm version minor          # or patch / major: bumps package.json, commits, tags
git push --follow-tags
```

Pushing the tag moves `latest` to it (`.github/workflows/latest.yml`, which points it at
the highest `vX.Y.Z`, so a patch to an older version doesn't move it back). Existing installs
update only when the install is re-run. To move it by hand, run that workflow from the
Actions tab, or:

```bash
git tag -fa latest -m "Moving tag: the newest release (currently vX.Y.Z)" "vX.Y.Z^{commit}"
git push -f origin refs/tags/latest
```
