// An immutable version of an already authorized page. Hold it for one operation.
// A file list never reads the source, and reading the source never loads a folder.
import { createHash } from 'node:crypto';
import { bundleMime, fileSlice, planBundleChanges } from './bundle.js';
import { pageMarkdown } from './markdown-form.js';
import { pageUrl } from './paths.js';
import { ApiError } from './text.js';
import { typeDefinition, typedContent } from './types.js';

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
    if (this.n === this.#page.latest_version && this.#page.bundled != null) return !!this.#page.bundled;
    return !!this.#store.one('SELECT 1 FROM bundle_files WHERE artifact_id = ? AND n = ? AND path = ?', this.#page.id, this.n, ENTRY);
  }

  bundleBase(sso, grantId) {
    if (!this.bundled) return null;
    return `/_bundle/${this.#page.id}/${this.n}/${this.#store.bundleKey(this.#page, this.n, sso, grantId)}/`;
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

  // The entry in bundle_files is an empty marker. Use the real entry's
  // metadata for comparisons, file lists and edits, even across a change
  // from a standalone page to a folder.
  manifest() {
    const rows = this.#store.all(`SELECT f.path,
        CASE WHEN f.path <> 'index.html' THEN f.sha256 ELSE v.sha256 END AS sha256,
        CASE WHEN f.path <> 'index.html' THEN length(f.data) ELSE v.size END AS size
      FROM versions v LEFT JOIN bundle_files f ON f.artifact_id = v.artifact_id AND f.n = v.n
      WHERE v.artifact_id = ? AND v.n = ? ORDER BY f.path`, this.#page.id, this.n);
    if (!rows.length) throw missing();
    const files = new Map(rows.map(({ path, sha256, size }) => [path ?? ENTRY, { sha256, size }]));
    return { bundled: rows[0].path != null, files };
  }

  #noBundle() {
    return new ApiError(409, `'${this.#page.slug}' v${this.n} has no bundle. Use get_page or get_page_content for a typed page`, { code: 'not_a_bundle' });
  }

  bundleManifest() {
    const { bundled, files } = this.manifest();
    if (!bundled) throw this.#noBundle();
    return Array.from(files, ([path, file]) => ({ path, mime: bundleMime(path), ...file }));
  }

  // Read at most one extra byte so fileSlice can handle UTF-8 boundaries.
  fileSlice(path, offset, limit, encoding) {
    if (!this.bundled) throw this.#noBundle();
    const id = this.#page.id;
    const file = path === ENTRY
      ? this.#store.one('SELECT size, sha256 FROM versions WHERE artifact_id = ? AND n = ?', id, this.n)
      : this.#store.one('SELECT length(data) AS size, sha256 FROM bundle_files WHERE artifact_id = ? AND n = ? AND path = ?', id, this.n, path);
    if (!file) throw new ApiError(404, `no such file: ${path} in v${this.n}. Check list_bundle_files for the exact path`, { code: 'file_not_found', path });
    if (offset > file.size) throw new ApiError(400, `offset exceeds the file size of ${file.size} bytes`);
    const row = path === ENTRY
      ? this.#store.one('SELECT substr(html, ?, ?) AS part FROM versions WHERE artifact_id = ? AND n = ?', offset + 1, limit + 1, id, this.n)
      : this.#store.one('SELECT substr(data, ?, ?) AS part FROM bundle_files WHERE artifact_id = ? AND n = ? AND path = ?', offset + 1, limit + 1, id, this.n, path);
    return fileSlice({ path, mime: bundleMime(path), ...file }, Buffer.from(row.part ?? []), offset, limit, encoding);
  }

  planEdit(changes) {
    const { writes, ...summary } = planBundleChanges(this.bundleManifest(), changes,
      (path) => path === ENTRY ? this.source : this.bundleFile(path));
    const entry = writes.get(ENTRY);
    if (entry && (typedContent(this.source) || typeDefinition(this.source))) {
      throw new ApiError(409, 'this entry is generated. Use update_page_content or publish_page_type to change it', { code: 'generated_entry' });
    }
    return { entry, writes, summary: { name: this.#page.slug, base_version: this.n, ...summary } };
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
