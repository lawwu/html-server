# PostgreSQL

## Connect to PostgreSQL

SQLite is the default and needs nothing. To keep the data in PostgreSQL instead (a
managed database, say, with its own backups), set `DATABASE_URL` for the server and
its server-side commands:

```bash
export DATABASE_URL='postgres://html_server:PASSWORD@db.example.com:5432/html_server'
html-server serve
html-server create-user alice --admin --save   # PostgreSQL starts with no users
```

- **Install.** The driver, `pg-native`, is an optional dependency that builds against
  libpq, so install libpq and a C toolchain first (`brew install libpq`, or
  `apt-get install libpq-dev build-essential`). npm 11 and newer run a dependency's build
  only when allowed: `npm install -g github:lawwu/html-server#latest --allow-scripts=libpq`.
  Without the driver, SQLite works as before and `DATABASE_URL` stops with an error that
  says what to install.
- **The database:** PostgreSQL 15 or newer, built with ICU (most are), UTF-8, and a user
  that may create tables, a collation, functions and triggers in its schema. The server makes
  everything it needs on startup and upgrades it in place, as with SQLite. CI tests
  PostgreSQL 16 and 19.
- **`DATABASE_URL`** must be a `postgres://` or `postgresql://` URI; set but empty, or
  given with `--db`, is an error rather than a quiet fallback to SQLite. It's passed to
  libpq as written (with `connect_timeout=10` added if it has none), so `sslmode` and other
  options work. Each statement may run 30 s and wait 10 s for a lock. The startup line
  says which host and database, never the user or password.
- **First run** doesn't make an admin as it does on SQLite: an empty database may be
  waiting for data to be moved in (below). Or create one with `create-user NAME --admin --save`.

## Migrate from SQLite

- **Moving a SQLite server's data in:** stop the old server (or use a fresh
  `html-server backup`), then, with `DATABASE_URL` set,

  ```bash
  html-server import-sqlite ~/.html-server/artifacts.db            # a preview: checks, imports nothing
  html-server import-sqlite ~/.html-server/artifacts.db --apply    # then the real thing
  ```

  The preview opens the file read-only, checks its integrity, and works on a private
  snapshot that takes this release's upgrades (the file itself is never written). It
  refuses pages whose addresses the server now reserves (such as `healthz`), names
  PostgreSQL would count as one (`Café.html` and `CAFÉ.html`), and text holding a NUL
  character, listing each so you can fix it first. It never imports into a database
  already in use: one with pages, users or settings of its own. Usage records from people
  trying the new server first are refused too, unless you add `--replace-telemetry`.
  `--apply` copies everything (users and their token hashes, page ids and addresses, moves,
  every version byte for byte, files and who may see them, comments and replies, visibility, tags, aliases,
  views and usage, settings) in one transaction, rebuilds search, links and file
  references, and checks each table against the snapshot by row count and SHA-256.
  Anything wrong and none of it is kept. Two things to know: the tables a preview or a
  failed run creates stay (empty) in the database, and a finished import can't be run
  again over its own result, since the database is then in use.

  The import includes allowed email domains and site categories. If you already migrated
  with an earlier release, compare both settings with your SQLite backup and restore
  any missing values before bringing the server online. An unknown setting stops the
  import so you can check that the importer supports the source release.

## Running on PostgreSQL

- **Search** works the same way (prefixes, other forms of a word, typos, titles first),
  on PostgreSQL's full-text search: the first 131,072 characters of each page's text are
  indexed (and the first 8,192 of its title and 32,768 of its name, aliases and tags), with
  accents folded, and the whole text kept for snippets and previews. Ranking uses `ts_rank`,
  not bm25, so pages that match equally well may come in another order. Quoted phrases and
  `-word` work as on SQLite, and so does ranking pages with the words close together; phrases
  and closeness are told for a text's first 16,383 words, the positions PostgreSQL keeps.
- **Names compare as the database compares them.** SQLite's `NOCASE` folds only ASCII
  letters' case; PostgreSQL's ICU collation folds every letter's case and treats a name
  written with composed and decomposed accents as one. So `Café.html` and `CAFÉ.html`
  are one page name on PostgreSQL and two on SQLite. Finding pages, moves (each move in a
  batch is checked again as it lands), old addresses and backlinks all follow the
  database's rule.
- **A dropped connection** (the database restarted or failed over, or something between
  them closed an idle connection) is opened again by the next query. The query that found
  it gone is run again if it only reads; a change fails once (it may have been made), and
  so does anything in a transaction, which the database rolls back.
- **Limits of this first version:** queries run synchronously, as with SQLite, so each
  one holds up the server while it travels to the database and back; that's fine for one
  person or a team, not for heavy traffic. Run **one** server process per database: it
  keeps caches that assume it's the only writer, so several replicas aren't safe. An
  asynchronous store would lift both; it's separate work.
- **Backups:** `html-server backup` copies SQLite files, so with PostgreSQL it stops and
  points you to `pg_dump` (`pg_dump --format=custom "$DATABASE_URL" > html-server.dump`,
  restored with `pg_restore`) or your provider's snapshots.
- **Health checks:** `GET /healthz` (or `HEAD`) answers `{"status":"ok"}` once the
  database answers, and a 503 otherwise, for load balancers and uptime monitors. Any
  backend has it; probes aren't counted as API use.
- **Tests** run against PostgreSQL with `TEST_DATABASE_URL` set to a database the tests
  may create schemas in (each test gets its own): `TEST_DATABASE_URL='postgres:///hs_test?host=/tmp' npm test`.
