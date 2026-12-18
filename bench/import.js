import assert from 'node:assert/strict';
import { importSqlite, TABLES } from '../src/import-sqlite.js';

// Use the real importer, including its source snapshot, write lock, rebuilds
// and full per-table digest comparisons. Verification begins after link repair.
export function measureImport(file, dest) {
  const { raw } = dest.db, { ensureLinks } = dest;
  let verifyStart, verifyEnd, sql = 0, verifySql = 0, largestFetch = 0;
  dest.ensureLinks = function (...args) {
    const result = ensureLinks.apply(this, args);
    verifyStart = performance.now();
    return result;
  };
  dest.db.raw = function (query, ...args) {
    if (query === 'COMMIT') verifyEnd = performance.now();
    sql++;
    const rows = raw.call(this, query, ...args);
    if (verifyStart && !verifyEnd) {
      verifySql++;
      largestFetch = Math.max(largestFetch, rows.length);
    }
    return rows;
  };
  try {
    global.gc?.();
    const start = performance.now();
    const r = importSqlite(file, dest, { apply: true });
    const elapsedMs = Math.round(performance.now() - start);
    assert.ok(r.applied, r.problems.join(', '));
    assert.equal(r.report.filter(line => line.startsWith('copied ')).length, TABLES.length);
    const verifyMs = Math.round(verifyEnd - verifyStart);
    assert.ok(verifyMs >= 0 && largestFetch > 0);
    console.error('import', elapsedMs, 'ms,', sql, 'SQL, digest verification', verifyMs, 'ms');
    return { elapsedMs, sql, verifyMs, verifySql, largestFetch };
  } finally {
    dest.db.raw = raw;
    dest.ensureLinks = ensureLinks;
  }
}
