# Working on HTML Server

A Node server (ES modules, no build step, no framework) that hosts, versions, searches and links
HTML pages and Markdown notes. SQLite by default; the same store runs on PostgreSQL and on
Cloudflare Durable Objects.

## Commands

```sh
npm ci                                  # Node 24 or later; CI and the Docker image use 26
npm test                                # about 1.5 minutes
node --test test/graph.test.js          # one file
npx playwright install chromium         # once, before the browser tests
npm run test:browser                    # needed after changing public/ or page markup
npm run site                            # builds _site/ and fails on a broken docs link
uvx zizmor .github/                     # after changing a workflow
npm run -s bench -- --sizes=1000 --iterations=5 --cases=gallery,note,edit-open
```

`npm test` skips the PostgreSQL tests unless `TEST_DATABASE_URL` names an expendable database.
There is no linter or formatter: match the code around the change.

`npm start` uses the real library in `~/.html-server`. For a trial, point `HTML_SERVER_HOME`
at an empty temporary folder.

## Where things are

- `src/server.js`: routes and handlers. `src/store.js`: data and permissions. `src/pages.js`: markup.
- `public/`: browser code, served as it is. `types/`: page types. `gallery/`: example pages.
- `guide/`: user docs. `guide/development.md` covers checks, releases and what counts as a
  breaking change. `GLOSSARY.md` and `STATE-MACHINES.md` define the terms.
- `bench/README.md` and `docs/performance.md`: how speed is measured, and what was already tried.

## Rules

- Don't edit generated files. `public/document-editor.js` comes from
  `node scripts/build-document-editor.js`, `public/parquet-reader.js` from
  `node scripts/build-parquet.js`.
- SQL has to work on SQLite, PostgreSQL and Durable Objects, which allow at most 100 bound
  values per statement.
- Reads go through the viewer's permissions (`src/permissions.js`). A change that touches
  visibility must drop the cached snapshots: see `Store.changed`.
- Workflows name exact action versions, and `.github/workflows/actions.lock` records their
  commits. Run `gh actions-lock` after changing a `uses:` line.
- Job names in `.github/workflows/test.yml` are required checks. Renaming one blocks merging.
- Add user-visible changes to "Unreleased" in `CHANGELOG.md`.
