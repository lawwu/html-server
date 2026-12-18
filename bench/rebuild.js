import assert from 'node:assert/strict';

// Forced upgrade paths on the disposable fixture. Count the source payload
// in the largest single Store read separately from allocator-dependent RSS.
export function rebuild(store, kind) {
  const original = { all: store.all, one: store.one };
  let bodyBytes = 0, maxBatchBytes = 0, maxBodies = 0, reads = 0, sql = 0;
  if (kind === 'grants') {
    store.run('DELETE FROM asset_grants');
    store.setSetting('asset_grants', '0');
  }
  const target = store.db.backend === 'postgres' ? store.db : store.db.sql ?? store;
  const key = target === store ? 'statement' : target === store.db ? 'query' : 'exec';
  const originalCall = target[key];
  target[key] = function (...args) { sql++; return originalCall.apply(this, args); };
  global.gc?.();
  const rss = process.memoryUsage().rss;
  for (const method of Object.keys(original)) {
    store[method] = function (sql, ...args) {
      const result = original[method].call(this, sql, ...args);
      if (/\bhtml\b/i.test(sql)) {
        const rows = method === 'all' ? result : [result];
        let bytes = 0, bodies = 0;
        for (const row of rows) if (row?.html != null) { bytes += row.html.byteLength; bodies++; }
        reads++;
        bodyBytes += bytes;
        maxBatchBytes = Math.max(bytes, maxBatchBytes);
        maxBodies = Math.max(bodies, maxBodies);
      }
      return result;
    };
  }
  try {
    const start = performance.now();
    if (kind === 'search') store.ensureSearchIndex({ force: true });
    if (kind === 'links') store.ensureLinks({ force: true });
    if (kind === 'grants') store.ensureAssetGrants();
    const elapsedMs = Math.round(performance.now() - start);
    const rssDeltaMiB = Math.round((process.memoryUsage().rss - rss) / 1048576);
    assert.ok(bodyBytes > 0 && maxBodies > 0);
    console.error(kind, elapsedMs, 'ms,', sql, 'SQL, largest read', maxBodies, 'documents,', maxBatchBytes, 'bytes');
    return { kind, elapsedMs, sql, rssDeltaMiB, reads, bodyBytes, maxBodies, maxBatchBytes };
  } finally {
    Object.assign(store, original);
    target[key] = originalCall;
  }
}
