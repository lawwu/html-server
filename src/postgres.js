// PostgreSQL storage, optional: chosen when DATABASE_URL is set (see guide/postgresql.md).
// An adapter giving Store the same small synchronous interface
// node:sqlite does (exec, prepare → all/get/run, transaction, close), over pg-native's
// synchronous libpq calls, and translating the SQL Store writes for SQLite into
// PostgreSQL's. It is a compatibility layer for this application's queries, not a
// general SQLite-to-PostgreSQL translator: SQL it doesn't know throws, so a new query
// that needs a rule fails loudly in the PostgreSQL test run rather than quietly here.
//
// Only cli.js imports this file, and only when PostgreSQL is chosen; pg-native (a
// native addon over libpq) is loaded from here, so SQLite installs and the Cloudflare
// Worker never need it.
//
// Limits of this first backend: every query blocks Node's event loop while it runs, as
// node:sqlite's do but over a network; and Store keeps caches that assume it is the only
// writer, so run one server process per database. Nothing here makes several replicas safe.
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { PROXIMITY_WORDS } from './config.js';
import { ApiError, foldWord, highlightTitle, proximityTerms, unpackTerms } from './text.js';

// --- assumptions, in one place ------------------------------------------------------
/** Seconds to wait for a connection, added to DATABASE_URL only when it sets none itself. */
export const CONNECT_TIMEOUT_SECONDS = 10;
/** Longest any one statement may run, and longest it may wait for a lock. */
export const STATEMENT_TIMEOUT = '30s';
export const LOCK_TIMEOUT = '10s';
/**
 * Characters of each searchable field that go into the search index. A tsvector holds at
 * most 1 MB, and the three fields share one: with these, even a page whose title, name and
 * text are nothing but different one-letter words of four-byte letters stays under that
 * (about 970 KB), so no page is too long to save. Phrases and closeness are told apart for
 * a field's first 16,383 words, the positions a tsvector keeps.
 */
export const SEARCH_FIELD_CHARS = { title: 8192, name: 32768, body: 131072 };
/** Search weights per field, as ts_rank takes them ({D, C, B, A}): body 0.1, name 0.5, title 1 (bm25's 1 : 5 : 10). */
const RANK_WEIGHTS = "'{0, 0.1, 0.5, 1}'";
/** The search index's layout: when it changes, Store rebuilds it from every page's latest version. */
const SEARCH_INDEX_VERSION = 'pg2'; // pg2: 131,072 characters of the text, not 32,768
/** Tables whose `id` is an identity column: an INSERT into one reports the new id (lastInsertRowid). */
const IDENTITY_TABLES = new Set();

// --- configuration ------------------------------------------------------------------
/**
 * The PostgreSQL URI to use, from DATABASE_URL: null when it isn't set at all (SQLite).
 * Set but empty, or not a postgres:/postgresql: URI, is a mistake to report rather than
 * a reason to fall back to SQLite. Error messages never include the value: it may hold a password.
 */
export function databaseUrl(env = process.env) {
  if (!Object.hasOwn(env, 'DATABASE_URL') || env.DATABASE_URL === undefined) return null;
  const url = String(env.DATABASE_URL).trim();
  if (!url) throw new Error('DATABASE_URL is set but empty: unset it to use SQLite, or give a postgres:// URI');
  if (!/^postgres(?:ql)?:\/\//i.test(url)) throw new Error('DATABASE_URL must be a postgres:// or postgresql:// URI');
  return url;
}

/**
 * The URI as libpq gets it: exactly as given (its own query encoding kept, never parsed
 * and written out again), with a connect_timeout added only when it has none.
 */
export function connectionString(url) {
  if (/[?&]connect_timeout=/i.test(url)) return url;
  return `${url}${url.includes('?') ? '&' : '?'}connect_timeout=${CONNECT_TIMEOUT_SECONDS}`;
}

/** Where the data lives, for the startup line: host, port and database, never a user name, password or option. */
export function describeUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname || u.searchParams.get('host') || 'localhost';
    const db = decodeURIComponent(u.pathname.replace(/^\//, '')) || u.searchParams.get('dbname') || '';
    return `PostgreSQL ${host}${u.port ? `:${u.port}` : ''}${db ? `/${db}` : ''}`;
  } catch {
    return 'PostgreSQL';
  }
}

/** pg-native, loaded only now; a clear message when it isn't installed or didn't build. */
export function loadDriver() {
  const require = createRequire(import.meta.url);
  try {
    return require('pg-native');
  } catch (e) {
    throw new Error('PostgreSQL needs the pg-native package, which builds against libpq: install libpq '
      + '(e.g. `brew install libpq` or `apt-get install libpq-dev`) and a C toolchain, then reinstall html-server; '
      + 'npm 11 and newer build it only when allowed: `npm install -g github:lawwu/html-server#latest --allow-scripts=libpq`.'
      + ` (${e.code || e.message})`);
  }
}

// --- SQL translation ----------------------------------------------------------------
/**
 * Split SQL into code and quoted parts: [{ code: true, text }, { code: false, text }, ...].
 * Quoted parts are '...' strings ('' inside) and "..." identifiers; `--` comments are dropped.
 */
function segments(sql) {
  const out = [];
  let code = '', i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'" || c === '"') {
      let j = i + 1;
      for (; j < sql.length; j++) {
        if (sql[j] === c) { if (sql[j + 1] === c) j++; else break; }
      }
      if (code) out.push({ code: true, text: code });
      code = '';
      out.push({ code: false, text: sql.slice(i, j + 1) });
      i = j + 1;
    } else if (c === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
    } else {
      code += c;
      i++;
    }
  }
  if (code) out.push({ code: true, text: code });
  return out;
}

/** Statements of a script, split on semicolons outside quotes; empty ones dropped. */
export function statements(sql) {
  const out = [];
  let cur = '';
  for (const s of segments(sql)) {
    if (!s.code) { cur += s.text; continue; }
    const parts = s.text.split(';');
    cur += parts[0];
    for (const p of parts.slice(1)) { out.push(cur); cur = p; }
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

// Function calls Store writes in SQLite's dialect, with quoted arguments: whole-statement patterns.
const QUOTED_FORMS = [
  // A Unix time as the server's local calendar day; the session's TimeZone is kept as Node's.
  [/\bdate\(\s*([\w.]+)\s*,\s*'unixepoch'\s*,\s*'localtime'\s*\)/gi, "to_char(to_timestamp($1), 'YYYY-MM-DD')"],
  [/\bgroup_concat\(\s*([\w.]+)\s*,\s*('[^']*')\s*\)/gi, 'string_agg($1, $2)'],
];
// Rewrites inside code (never inside quotes).
const CODE_FORMS = [
  [/\binstr\(/gi, 'strpos('],
  [/\bchar\((\d+)\)/gi, 'chr($1)'],
];
const DDL_FORMS = [
  [/\bINTEGER\s+PRIMARY\s+KEY\b/gi, 'INTEGER GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY'],
  [/\bREAL\b/gi, 'DOUBLE PRECISION'], // never PostgreSQL's REAL: 4 bytes can't hold a Unix time to the second
  [/\bBLOB\b/gi, 'BYTEA'],
];
// SQLite-only SQL with no rule here: Store must go through the search strategy instead.
const UNSUPPORTED = /\b(MATCH|bm25|highlight|snippet|fts5|fts5vocab|sqlite_master|rowid|VIRTUAL\s+TABLE|ATTACH|VACUUM)\b/i;

/**
 * One statement of Store's SQL, in PostgreSQL's dialect: `?` → $1, $2…; INSERT OR IGNORE →
 * ON CONFLICT DO NOTHING; SQLite's date, group_concat, instr and char; its column types;
 * PRAGMA table_info. Text columns compare as SQLite's do, byte by byte (COLLATE "C"),
 * unless they say COLLATE NOCASE, which the database defines as a case-insensitive ICU
 * collation (see SETUP). An INSERT into a table with an identity id returns the new id.
 */
export function translate(sql) {
  let s = sql.trim().replace(/;\s*$/, '');
  if (/^PRAGMA\s+foreign_keys\b/i.test(s)) return '';
  const info = s.match(/^PRAGMA\s+table_info\((\w+)\)$/i);
  if (info) {
    return 'SELECT column_name AS name FROM information_schema.columns'
      + ` WHERE table_schema = current_schema() AND table_name = '${info[1].toLowerCase()}'`;
  }
  if (/^PRAGMA\b/i.test(s)) throw new Error(`unsupported in the PostgreSQL adapter: ${s.slice(0, 60)}`);
  for (const [re, to] of QUOTED_FORMS) s = s.replace(re, to);
  const ddl = /^(CREATE\s+TABLE|ALTER\s+TABLE)\b/i.test(s);
  if (ddl) {
    const table = s.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)/i)?.[1];
    if (table && /\bid\s+INTEGER\s+PRIMARY\s+KEY\b/i.test(s)) IDENTITY_TABLES.add(table.toLowerCase());
  }
  let n = 0, ignore = false;
  const parts = segments(s).map((seg) => {
    if (!seg.code) return seg.text;
    let t = seg.text;
    if (UNSUPPORTED.test(t)) throw new Error(`unsupported in the PostgreSQL adapter: ${s.slice(0, 80)}`);
    if (/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i.test(t)) { ignore = true; t = t.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i, 'INSERT INTO'); }
    for (const [re, to] of CODE_FORMS) t = t.replace(re, to);
    if (ddl) {
      for (const [re, to] of DDL_FORMS) t = t.replace(re, to);
      // TEXT compares byte by byte, as in SQLite, wherever a column doesn't choose NOCASE.
      t = t.split('\n').map((line) => (/\bCOLLATE\b/i.test(line) ? line : line.replace(/\bTEXT\b/g, 'TEXT COLLATE "C"'))).join('\n');
    }
    return t.replace(/\?/g, () => `$${++n}`);
  });
  s = parts.join('');
  if (ignore) s += ' ON CONFLICT DO NOTHING';
  const into = s.match(/^INSERT\s+INTO\s+(\w+)/i)?.[1]?.toLowerCase();
  if (into && IDENTITY_TABLES.has(into) && !/\bRETURNING\b/i.test(s)) s += ' RETURNING id';
  return s;
}

// --- values -----------------------------------------------------------------------
/** A JavaScript value as a libpq text parameter. */
export function param(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'boolean') return v ? 1 : 0; // as SQLite stores them
  if (typeof v === 'bigint') return v.toString();
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return `\\x${Buffer.from(v).toString('hex')}`; // bytea, byte for byte
  if (typeof v === 'string' && v.includes('\0')) {
    // libpq passes text as C strings: everything after a NUL would be dropped without a word.
    throw new ApiError(400, 'text with a NUL character (U+0000) can’t be stored in PostgreSQL');
  }
  return v;
}

/** pg-types parsers: 8-byte integers and numerics (COUNT, SUM) as numbers, refusing ones JavaScript can't hold exactly. */
function typeParsers(types) {
  const int8 = (v) => {
    const n = Number(v);
    if (!Number.isSafeInteger(n)) throw new Error(`integer ${v} is too large for JavaScript`);
    return n;
  };
  return {
    getTypeParser(oid, format) {
      if (oid === 20) return int8; // int8: COUNT(*), SUM of integers
      if (oid === 1700) return (v) => { const n = Number(v); if (Number.isInteger(n)) return int8(v); return n; }; // numeric: SUM of int8
      return types.getTypeParser(oid, format);
    },
  };
}

/** The session time zone that matches Node's local time now (TZ may change while running, as tests do). */
const nodeTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

// --- the database object Store uses -------------------------------------------------
// Run once per connection: the NOCASE collation names in Store's SQL resolve to; and the
// folding the search index and its queries share (lowercase, accents off, every run of
// characters that isn't a letter or digit a space).
const SETUP = [
  `CREATE COLLATION IF NOT EXISTS nocase (provider = icu, locale = 'und-u-ks-level2', deterministic = false)`,
  `CREATE FUNCTION html_server_fold(t text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $f$
     SELECT regexp_replace(regexp_replace(normalize(lower(t COLLATE "und-x-icu"), NFD),
       '[\\u0300-\\u036f\\u1ab0-\\u1aff\\u1dc0-\\u1dff\\u20d0-\\u20ff\\ufe20-\\ufe2f]', '', 'g'),
       '[^[:alnum:]]+', ' ', 'g')
   $f$`,
];

// The advisory lock SETUP runs under: any number, the same for every html-server ("html" in ASCII).
const SETUP_LOCK = 0x68746d6c;

/** Native clients being closed, kept from the garbage collector until libuv is done with them (see release). */
const CLOSING = new Set();
/** PQtransactionStatus's answer when the connection itself is gone (PQTRANS_UNKNOWN). */
const CONNECTION_LOST = 4;

/**
 * Let go of a native client; a promise, settled once its handle is done with. libpq's addon
 * closes its socket watcher with libuv's asynchronous uv_close but lets go of the object at
 * once: if the garbage collector freed it before libuv's close phase ran, libuv would write
 * to freed memory and the process would crash. So a closing client is held (CLOSING) until
 * two turns of the event loop have passed, after that phase.
 */
function release(client) {
  CLOSING.add(client);
  return new Promise((resolve) => {
    const released = () => setImmediate(() => setImmediate(() => { CLOSING.delete(client); resolve(); }));
    try { client.end(released); } catch { released(); }
  });
}

export class PostgresDatabase {
  /**
   * Connect and get the database ready. `Client`: pg-native's class (tests may pass another).
   * Anything failing here closes the connection before the error goes on.
   */
  static open(url, { Client, types } = {}) {
    if (!Client) {
      Client = loadDriver();
      // pg-types comes with pg-native: load it from there, whatever the install's layout.
      const require = createRequire(createRequire(import.meta.url).resolve('pg-native'));
      types ??= require('pg-types');
    }
    const db = new PostgresDatabase({ url, Client, types });
    db.connect();
    try {
      // One connection at a time: two starting together (two servers, or test files in
      // parallel) would both find the function missing and both create it, and the second
      // fails on a duplicate. The lock is the database's, held only for these two statements.
      db.raw(`SELECT pg_advisory_lock(${SETUP_LOCK})`);
      try {
        db.raw(SETUP[0]);
        // Made once, never replaced: the search index is generated with it (a new fold needs a new name).
        if (!db.raw("SELECT to_regprocedure('html_server_fold(text)') IS NOT NULL AS x")[0].x) db.raw(SETUP[1]);
      } finally {
        db.raw(`SELECT pg_advisory_unlock(${SETUP_LOCK})`);
      }
    } catch (e) {
      db.close().catch(() => {});
      throw e;
    }
    return db;
  }

  constructor({ url, Client, types }) {
    Object.assign(this, { url, Client, types });
    this.client = null;
    this.closed = false;
    this.depth = 0; // open transactions: 0, or 1 + the savepoints inside
    this.search = postgresSearch;
    this.backend = 'postgres';
  }

  /**
   * A new connection, with this server's session settings. Throws, with nothing left open,
   * if the database can't be reached.
   */
  connect() {
    const client = new this.Client({ types: typeParsers(this.types) });
    try {
      client.connectSync(connectionString(this.url));
      // Notices ("already exists, skipping") are for people at a psql prompt, not a server's log.
      client.querySync(`SET client_min_messages = warning; SET statement_timeout = '${STATEMENT_TIMEOUT}'; SET lock_timeout = '${LOCK_TIMEOUT}'`);
    } catch (e) {
      release(client).catch(() => {});
      throw cleanError(e, client);
    }
    this.client = client;
    this.tz = null; // a new session: its time zone is set again before its first query
    this.tzEnv = Symbol('unset');
  }

  /**
   * Untranslated SQL, PostgreSQL's own: rows. When the connection is gone (the database
   * restarted, failed over, or something on the way dropped an idle connection), the next
   * query outside a transaction connects again. The query that found it gone is run again
   * on the new connection if it only reads; anything else fails, since it may have been done.
   */
  raw(sql, values) {
    if (this.closed) throw new Error('the PostgreSQL connection is closed');
    if (!this.client) {
      if (this.depth) throw new Error('the PostgreSQL connection was lost during a transaction');
      this.connect();
    }
    try {
      return this.query(sql, values);
    } catch (e) {
      if (!this.lost()) throw cleanError(e, this.client);
      const err = cleanError(e, this.client);
      release(this.client).catch(() => {});
      this.client = null;
      if (this.depth || !/^\s*SELECT\b/i.test(sql)) throw err;
      console.error(`PostgreSQL: the connection was lost (${err.message}); connecting again`);
      this.connect();
      try { return this.query(sql, values); } catch (again) { throw cleanError(again, this.client); }
    }
  }

  query(sql, values) {
    this.syncTimeZone();
    return values ? this.client.querySync(sql, values.map(param)) : this.client.querySync(sql);
  }

  /** Is the connection itself gone (rather than this one query failing)? */
  lost() {
    try { return this.client.pq.transactionStatus() === CONNECTION_LOST; } catch { return false; }
  }

  /** Keep the session's TimeZone the same as Node's, so local days agree with JavaScript's. */
  syncTimeZone() {
    if (this.tzEnv === process.env.TZ) return;
    const tz = nodeTimeZone();
    if (tz !== this.tz) this.client.querySync(`SET TIME ZONE '${tz.replace(/'/g, "''")}'`);
    this.tzEnv = process.env.TZ;
    this.tz = tz;
  }

  exec(sql) {
    const script = statements(sql).map(translate).filter(Boolean);
    if (script.length) this.raw(script.join(';\n'));
  }

  // ICU can equate path segments of different lengths (e.g. composed accents).
  // Split on actual slashes before comparing the requested ancestor.
  folderFilter(folder, recursive) {
    const depth = folder.split('/').length;
    const parts = "string_to_array(a.slug, '/')";
    // Narrow by the indexed first component before checking full segments
    // with the database's Unicode collation.
    return [`split_part(a.slug, '/', 1) = ? COLLATE NOCASE AND (${parts})[1:${depth}] = string_to_array(?, '/') COLLATE NOCASE`
      + ` AND cardinality(${parts}) ${recursive ? '>' : '='} ?`, [folder.split('/')[0], folder, recursive ? depth : depth + 1]];
  }

  prepare(sql) {
    const text = translate(sql);
    const query = (args) => (text ? this.raw(text, args) : []);
    return {
      all: (...args) => query(args),
      get: (...args) => query(args)[0],
      run: (...args) => {
        const rows = query(args);
        return { changes: Number(this.client.pq.cmdTuples() || 0), lastInsertRowid: rows[0]?.id };
      },
    };
  }

  /** fn() in a transaction; inside another one, in a savepoint, so it can fail alone. */
  transaction(fn) {
    const depth = this.depth;
    const sp = depth ? `sp${depth}` : null;
    this.raw(sp ? `SAVEPOINT ${sp}` : 'BEGIN');
    this.depth++;
    try {
      const out = fn();
      this.raw(sp ? `RELEASE SAVEPOINT ${sp}` : 'COMMIT');
      return out;
    } catch (e) {
      // A lost connection has rolled back already (the database does that), and says so in e.
      if (this.client && !this.closed) {
        try { this.raw(sp ? `ROLLBACK TO SAVEPOINT ${sp}` : 'ROLLBACK'); }
        catch {
          // Preserve the original error, and never reuse a connection whose transaction
          // could not be cleaned up. An outer transaction must unwind before reconnecting.
          if (this.client) release(this.client).catch(() => {});
          this.client = null;
        }
      }
      throw e;
    } finally {
      this.depth = depth; // once, even if COMMIT, RELEASE or ROLLBACK itself failed
    }
  }

  /** Close the connection; a promise, settled once the native handle is done with (see release). */
  close() {
    const client = this.client;
    this.client = null;
    this.closed = true;
    return client ? release(client) : Promise.resolve();
  }
}

/** libpq's message trimmed, with the error's SQLSTATE (e.g. 23505 for a duplicate) as `sqlState`. */
function cleanError(e, client) {
  if (e instanceof ApiError) return e;
  let state;
  try { state = client?.pq?.resultErrorFields?.()?.sqlState; } catch { /* no result */ }
  const err = new Error(String(e.message || e).replace(/^ERROR:\s*/, '').split('\n')[0].trim());
  if (state) err.sqlState = state;
  return err;
}

// --- search -------------------------------------------------------------------------
/**
 * A word as tsquery terms: folded as the index folds (lowercase, accents off), split where
 * the index splits it ("foo_bar" is foo followed by bar), `prefix` on its last part, and
 * `weight` (A: titles) on each. Null when nothing of it is a letter or digit.
 */
function term(word, { prefix = false, weight = '' } = {}) {
  const parts = foldWord(word).match(/[\p{L}\p{N}]+/gu);
  if (!parts) return null;
  // A phrase must fit in a single indexed field. The concatenated tsvector puts
  // the end of one field immediately before the start of the next.
  const fields = parts.length > 1 && !weight ? ['A', 'B', 'C'] : [weight];
  return fields.map((field) => parts.map((p, i) => {
    const star = prefix && i === parts.length - 1 ? '*' : '';
    return `'${p}'${star || field ? `:${star}${field}` : ''}`;
  }).join(' <-> ')).join(' | ');
}

/**
 * The words of a search (queryWords) as a tsquery: every word must match (with `any`, at
 * least one), as a prefix or as one of its alternatives; a phrase's words whole and in
 * order; and no page with a term marked `not`. `exact`: the words as typed only; `whole`:
 * each as a word of its own, not the longer words it starts; `weight` 'A': in titles;
 * `positive`: without the `not` terms. Words the search doesn't insist on aren't asked
 * for. Null when no word has anything to look for.
 */
export function tsQuery(words, { exact = false, whole = false, weight = '', any = false, positive = false } = {}) {
  const groups = [], without = [];
  for (const w of words) {
    if (w.optional) continue;
    if (w.not) {
      const t = term(w.word);
      if (t && !positive) without.push(`!(${t})`);
      continue;
    }
    const alts = [term(w.word, { prefix: !w.phrase && !whole, weight }), ...(exact || whole ? [] : w.also.map((a) => term(a, { weight })))].filter(Boolean);
    if (!alts.length) { if (any) continue; return null; }
    groups.push(`(${alts.join(' | ')})`);
  }
  if (!groups.length) return null;
  const want = groups.join(any ? ' | ' : ' & ');
  return without.length ? `(${want}) & ${without.join(' & ')}` : want;
}

/**
 * The words of a search within a few words of each other, in either order, as a tsquery
 * (what FTS5's NEAR asks on SQLite; see ftsNear): each word and the next at most
 * PROXIMITY_WORDS words apart. Null when there is nothing to be near.
 */
export function tsNear(words) {
  const terms = (proximityTerms(words) ?? []).map((t) => {
    const parts = foldWord(t.word).match(/[\p{L}\p{N}]+/gu);
    return parts && `(${parts.map((p, i) => `'${p}'${!t.phrase && i === parts.length - 1 ? ':*' : ''}`).join(' <-> ')})`;
  });
  if (terms.length < 2 || terms.some((t) => !t)) return null;
  const gaps = Array.from({ length: PROXIMITY_WORDS + 1 }, (_, i) => i + 1);
  return terms.slice(1).map((b, i) => `(${gaps.flatMap((d) => [`${terms[i]} <${d}> ${b}`, `${b} <${d}> ${terms[i]}`]).join(' | ')})`).join(' & ');
}

// PostgreSQL has no per-connection data_version. Publish revisions in the
// writer's transaction, including for a CLI or an older server that doesn't
// know about this cache. Install after filling the index, or on first opening
// an existing one. Rebuilding the index drops its triggers.
function watchSearch(s) {
  const watching = () => s.db.raw("SELECT 1 FROM pg_trigger WHERE tgrelid = 'artifacts_fts'::regclass AND tgname = 'html_server_words'").length;
  if (watching()) return;
  s.tx(() => {
    s.db.raw(`SELECT pg_advisory_xact_lock(${SETUP_LOCK})`);
    if (watching()) return;
    const bump = 'ON CONFLICT (key) DO UPDATE SET value = (meta.value::bigint + 1)::text';
    // FOR EACH ROW counts an upsert once even though it fires statement
    // triggers for both INSERT and UPDATE. A rebuild can leave zero rows.
    s.db.raw(`CREATE OR REPLACE FUNCTION html_server_search_changed() RETURNS trigger
      LANGUAGE plpgsql SET search_path FROM CURRENT AS $f$
      BEGIN
        INSERT INTO meta VALUES (TG_ARGV[0], '1') ${bump};
        RETURN NULL;
      END
      $f$;
      CREATE TRIGGER html_server_words AFTER INSERT OR UPDATE OR DELETE ON artifacts_fts
        FOR EACH ROW EXECUTE FUNCTION html_server_search_changed('search_revision');
      CREATE TRIGGER html_server_clear AFTER TRUNCATE ON artifacts_fts
        EXECUTE FUNCTION html_server_search_changed('search_revision');
      INSERT INTO meta VALUES ('search_revision', '1') ${bump}`);
    for (const [table, events] of [
      // A page can move into a filtered result when any new field becomes
      // searchable. Keep the trigger independent of individual page columns.
      ['artifacts', 'UPDATE'],
      ['collaborators', 'INSERT OR UPDATE OR DELETE OR TRUNCATE'],
      ['team_members', 'INSERT OR UPDATE OR DELETE OR TRUNCATE'],
      ['teams', 'UPDATE'],
      ['users', 'UPDATE OF is_admin'],
      ['tags', 'INSERT OR UPDATE OR DELETE OR TRUNCATE'],
    ]) {
      s.db.raw(`DROP TRIGGER IF EXISTS html_server_access ON ${table};
        CREATE TRIGGER html_server_access AFTER ${events} ON ${table}
        EXECUTE FUNCTION html_server_search_changed('search_access')`);
    }
  });
}

// Access changes can admit a higher-ranked page without changing any words.
// Read both revisions in the same snapshot as the matching rows. Unrelated
// writes (notably the API log for every search) leave these revisions alone.
const RANK_VERSION = "(SELECT coalesce(string_agg(key || value, ',' ORDER BY key), '0')"
  + " FROM meta WHERE key IN ('search_revision', 'search_access'))";

function writeDocument(s, sql, args, track, removed = false) {
  if (!track) { s.db.raw(sql, args); return; }
  // The subquery reads the old snapshot. RETURNING sees the new vector
  // for an upsert and the original vector for a delete.
  const terms = removed ? 'tsvector_to_array(doc) AS previous'
    : '(SELECT tsvector_to_array(doc) FROM artifacts_fts WHERE id = $1) AS previous, tsvector_to_array(doc) AS current_terms';
  const [change] = s.db.raw(sql + ' RETURNING ' + terms, args);
  return { revision: s.search.revision(s), before: new Set(change?.previous), after: new Set(change?.current_terms) };
}

/**
 * The search index in PostgreSQL: each page's title, name and body as indexed (the whole
 * text, kept for snippets and previews), and a weighted tsvector generated from the first
 * characters of each (SEARCH_FIELD_CHARS), folded by html_server_fold, under a GIN index.
 * Store calls these as it calls the SQLite ones (see sqliteSearch in store.js).
 */
export const postgresSearch = {
  version: SEARCH_INDEX_VERSION,
  exists(s) { return !!s.db.raw("SELECT to_regclass('artifacts_fts') IS NOT NULL AS x")[0].x; },
  create(s) {
    const field = (col, w) => `setweight(to_tsvector('simple'::regconfig, html_server_fold(left(${col}, ${SEARCH_FIELD_CHARS[col]}))), '${w}')`;
    s.db.raw('DROP TABLE IF EXISTS artifacts_fts');
    s.db.raw(`CREATE TABLE artifacts_fts (
      id INTEGER PRIMARY KEY REFERENCES artifacts(id) ON DELETE CASCADE,
      title TEXT NOT NULL, name TEXT NOT NULL, body TEXT NOT NULL,
      doc tsvector GENERATED ALWAYS AS (${field('title', 'A')} || ${field('name', 'B')} || ${field('body', 'C')}) STORED)`);
    s.db.raw('CREATE INDEX artifacts_fts_doc ON artifacts_fts USING gin (doc)');
  },
  fill(s, rows) {
    let n = 0;
    const values = rows.map(row => '(' + row.map(() => '$' + ++n).join(',') + ')');
    s.db.raw('INSERT INTO artifacts_fts (id, title, name, body) VALUES ' + values.join(','),
      rows.flatMap(([id, ...text]) => [id, ...text.map(t => String(t ?? '').replace(/\0/g, ' '))]));
  },
  retag(s, names) {
    s.updateById('artifacts_fts', 'id', 'name', names.map(([id, name]) => [id, name.replace(/\0/g, ' ')]));
  },
  batchTerms(s, ids) {
    const rows = s.db.raw(`SELECT word, count(*)::integer AS docs FROM artifacts_fts,
      unnest(tsvector_to_array(doc)) word WHERE id = ANY($1::integer[]) GROUP BY word`, ['{' + ids.join(',') + '}']);
    return new Map(rows.map(r => [r.word, r.docs]));
  },
  put(s, id, { title, name, body }, track) {
    const clean = (t) => String(t ?? '').replace(/\0/g, ' '); // derived text: a NUL may become a space
    return writeDocument(s, 'INSERT INTO artifacts_fts (id, title, name, body) VALUES ($1, $2, $3, $4)'
      + ' ON CONFLICT (id) DO UPDATE SET title = excluded.title, name = excluded.name, body = excluded.body',
    [id, clean(title), clean(name), clean(body)], track);
  },
  remove(s, id, track) {
    return writeDocument(s, 'DELETE FROM artifacts_fts WHERE id = $1', [id], track, true);
  },
  bodyColumn: () => ', (SELECT body FROM artifacts_fts WHERE id = a.id) AS search_body',
  bodies(s, ids) {
    if (!ids.length) return new Map();
    const rows = s.db.raw('SELECT id, body FROM artifacts_fts WHERE id = ANY($1::integer[])', ['{' + ids.map(Number).join(',') + '}']);
    return new Map(rows.map((r) => [r.id, r.body]));
  },
  terms(s, counts) {
    // A tsvector already holds each lexeme just once per document. A hash
    // aggregate of those keys avoids computing ts_stat's occurrence totals.
    const [{ words }] = s.db.raw("SELECT string_agg(CASE WHEN ndoc = 1 THEN word ELSE word || ' ' || ndoc END, chr(10)) AS words"
      + ' FROM (SELECT word COLLATE "C" AS word, count(*) AS ndoc'
      + ' FROM (SELECT unnest(tsvector_to_array(doc)) AS word FROM artifacts_fts) t GROUP BY word COLLATE "C") vocabulary');
    return unpackTerms(words, counts);
  },
  watch: watchSearch,
  revision: (s) => Number(s.setting('search_revision', '0')),
  sameSnapshot: ` AND ${RANK_VERSION} = ?`,
  // A bound, quoted lexeme tests one folded word, without prefix expansion.
  has: (s, term) => !!s.db.raw('SELECT 1 FROM artifacts_fts WHERE doc @@ $1::tsquery LIMIT 1', ["'" + term + "'"]).length,
  /** Search rows (Store.list's columns `cols`, plus title_hits), filtered by `where`/`args` (Store's SQL, translated). */
  search(s, { cols, where, args, words, any = false, q, ranked, order, limit, offset, owner, bodies }) {
    const all = tsQuery(words, { any });
    if (!all) return [];
    const exact = tsQuery(words, { exact: true, positive: true });
    const titled = tsQuery(words, { exact: true, weight: 'A', positive: true });
    const near = words.some((w) => w.also.length);
    // Every word whole first. With `any`, a page need only have one of the words: those with
    // all of them still come first. Then the pages where the words are close together.
    const first = [tsQuery(words, { whole: true, positive: true }), ...(near ? [exact] : []), ...(any ? [tsQuery(words, { positive: true })] : []), tsNear(words)].filter(Boolean);
    const users = ' JOIN users u ON u.id = a.owner_id';
    const body = bodies ? this.bodyColumn(s) : '';
    let rows;
    if (ranked) {
      // Carry only the ID and ranking keys through the sort. Read metadata
      // and text for the winning page, restoring the exact order after the join.
      const tests = titled ? [titled, ...first] : first;
      const keys = tests.map((_, i) => `priority_${i}`);
      const priorities = keys.map((key) => `f.doc @@ ?::tsquery AS ${key}, `).join('');
      const by = ['literal', ...keys, 'score'].map((key) => key + ' DESC').join(', ') + ', page_id';
      rows = s.all(`SELECT ${cols}${body}, ${RANK_VERSION} AS search_snapshot FROM (SELECT f.id AS page_id,`
        + ' strpos(lower(a.title), lower(?)) > 0 AS literal, ' + priorities
        + `ts_rank(${RANK_WEIGHTS}, f.doc, query) AS score`
        + ` FROM artifacts_fts f JOIN artifacts a ON a.id = f.id${owner ? users : ''}`
        + ` CROSS JOIN (SELECT ?::tsquery AS query) terms WHERE f.doc @@ query AND ${where}`
        + ` ORDER BY ${by} LIMIT ? OFFSET ?) hits JOIN artifacts a ON a.id = hits.page_id${users} ORDER BY ${by}`,
      q.trim(), ...tests, all, ...args, limit, offset);
    } else {
      rows = s.all(`SELECT ${cols}${body} FROM artifacts_fts f JOIN artifacts a ON a.id = f.id${users}`
        + ` WHERE f.doc @@ ?::tsquery AND ${where} ORDER BY strpos(lower(a.title), lower(?)) > 0 DESC, ${titled ? '(f.doc @@ ?::tsquery) DESC, ' : ''}`
        + order + ' LIMIT ? OFFSET ?', all, ...args, q.trim(), ...(titled ? [titled] : []), limit, offset);
    }
    for (const row of rows) row.title_hits = highlightTitle(row.title, words);
    return rows;
  },
  count(s, { where, args, words, owner, any = false }) {
    const all = tsQuery(words, { any });
    if (!all) return 0;
    return s.one('SELECT COUNT(*) AS n FROM artifacts_fts f JOIN artifacts a ON a.id = f.id'
      + (owner ? ' JOIN users u ON u.id = a.owner_id' : '')
      + ` WHERE f.doc @@ ?::tsquery AND ${where}`, all, ...args).n;
  },
};
