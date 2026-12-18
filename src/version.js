// An immutable version of an already authorized page. Hold it for one operation.
// A file list never reads the source, and reading the source never loads a folder.
import { createHash } from 'node:crypto';
import { pageMarkdown } from './markdown-form.js';
import { pageUrl } from './paths.js';
import { ApiError } from './text.js';

const ENTRY = 'index.html';
const missing = () => new ApiError(404, 'no such version');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');

export class Version {
  #store; #page; #n; #entry;

  constructor(store, page, n) {
    this.#store = store;
    this.#page = page;
    this.#n = n ?? page.latest_version;
    if (!Number.isSafeInteger(this.#n) || this.#n < 1 || this.#n > page.latest_version) throw missing();
  }

  get n() { return this.#n; }

  // Inside the publish transaction. Store the entry once, with a marker in
  // bundle_files. A copy can inherit a folder without loading it into memory.
  static append(store, id, n, { source, note, at, author, basePath, typePin, bundle, inherit, patch }) {
    store.run('INSERT INTO versions (artifact_id, n, html, sha256, size, note, created_at, author_id, base_path, type_artifact_id, type_version) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      id, n, source, sha256(source), source.length, note, at, author, basePath, typePin?.id ?? null, typePin?.version ?? null);
    if (bundle) {
      for (const [path, bytes] of bundle) {
        store.run('INSERT INTO bundle_files (artifact_id, n, path, data, sha256) VALUES (?,?,?,?,?)',
          id, n, path, path === ENTRY ? Buffer.alloc(0) : bytes, path === ENTRY ? '' : sha256(bytes));
      }
    } else if (inherit) {
      store.run('INSERT INTO bundle_files (artifact_id, n, path, data, sha256) SELECT ?, ?, path, data, sha256 FROM bundle_files WHERE artifact_id = ? AND n = ?',
        id, n, inherit.#page.id, inherit.n);
      for (const { path, op, sha256 } of patch?.summary.changed ?? []) {
        if (path === ENTRY) continue; // the marker was copied above
        if (op !== 'add') store.run('DELETE FROM bundle_files WHERE artifact_id = ? AND n = ? AND path = ?', id, n, path);
        if (op !== 'delete') store.run('INSERT INTO bundle_files (artifact_id, n, path, data, sha256) VALUES (?,?,?,?,?)',
          id, n, path, patch.writes.get(path), sha256);
      }
    }
  }

  // Load the source with the facts needed to interpret it. A purged type
  // keeps its version with a null id, distinct from an unpinned upload.
  #read() {
    if (!this.#entry) {
      const row = this.#store.one('SELECT html, base_path, type_artifact_id, type_version FROM versions WHERE artifact_id = ? AND n = ?',
        this.#page.id, this.n);
      if (!row) throw missing();
      this.#entry = {
        source: Buffer.from(row.html),
        basePath: row.base_path || this.#page.slug,
        typePin: row.type_version == null ? null : { id: row.type_artifact_id, version: row.type_version },
      };
    }
    return this.#entry;
  }

  get source() { return this.#read().source; }
  get basePath() { return this.#read().basePath; }
  get typePin() { return this.#read().typePin; }

  markdown(origin) {
    return pageMarkdown(this.#page, this.source, { url: origin + pageUrl(this.basePath), version: this.n });
  }

  get bundled() {
    return !!this.#store.one('SELECT 1 FROM bundle_files WHERE artifact_id = ? AND n = ? AND path = ?', this.#page.id, this.n, ENTRY);
  }

  bundleBase(sso) {
    if (!this.bundled) return null;
    return `/_bundle/${this.#page.id}/${this.n}/${this.#store.bundleKey(this.#page, this.n, sso)}/`;
  }

  // A standalone page has a source but no addressable bundle entry.
  bundleFile(path) {
    const file = this.#store.one('SELECT data FROM bundle_files WHERE artifact_id = ? AND n = ? AND path = ?', this.#page.id, this.n, path);
    if (!file) throw new ApiError(404, 'no such file');
    return path === ENTRY ? this.source : Buffer.from(file.data);
  }

  supportingPaths() {
    return this.#store.all('SELECT path FROM bundle_files WHERE artifact_id = ? AND n = ? AND path <> ? ORDER BY path',
      this.#page.id, this.n, ENTRY).map((row) => row.path);
  }

  // The empty index.html row only marks a bundle. Use the real entry for
  // both sides of a comparison, including a formerly standalone page.
  manifest() {
    const rows = this.#store.all(`SELECT v.sha256 AS entry_hash, v.size AS entry_size, f.path, f.sha256, length(f.data) AS size
      FROM versions v LEFT JOIN bundle_files f ON f.artifact_id = v.artifact_id AND f.n = v.n
      WHERE v.artifact_id = ? AND v.n = ?`, this.#page.id, this.n);
    if (!rows.length) throw missing();
    const files = new Map([[ENTRY, { sha256: rows[0].entry_hash, size: rows[0].entry_size }]]);
    for (const { path, sha256, size } of rows) {
      if (path && path !== ENTRY) files.set(path, { sha256, size });
    }
    return { bundled: rows[0].path != null, files };
  }

  // A missing path (added or removed in the other version) has no entry.
  readFiles(paths) {
    const files = new Map();
    if (paths.includes(ENTRY)) files.set(ENTRY, this.source);
    const rest = paths.filter((path) => path !== ENTRY);
    for (let i = 0; i < rest.length; i += 90) {
      const batch = rest.slice(i, i + 90); // within the Durable Object's binding limit
      const rows = this.#store.all('SELECT path, data FROM bundle_files WHERE artifact_id = ? AND n = ?'
        + ` AND path IN (${batch.map(() => '?').join(',')})`, this.#page.id, this.n, ...batch);
      for (const r of rows) files.set(r.path, r.data);
    }
    return files;
  }
}
