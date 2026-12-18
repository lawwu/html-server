import { DatabaseSync } from 'node:sqlite';

export function fakeStorage() {
  const db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON');
  const toAB = (v) => (v instanceof Uint8Array ? v.buffer.slice(v.byteOffset, v.byteOffset + v.byteLength) : v);
  const sql = {
    exec(query, ...args) {
      if (/^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT)\b/i.test(query)) throw new Error('use transactionSync');
      if (!args.length && query.includes(';')) { db.exec(query); return { toArray: () => [], one: () => undefined, rowsWritten: 0 }; }
      const st = db.prepare(query);
      let rows = [], written = 0;
      if (st.columns().length) rows = st.all(...args).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, toAB(v)])));
      else written = Number(st.run(...args).changes);
      return { toArray: () => rows, one: () => rows[0], rowsWritten: written };
    },
  };
  return {
    sql,
    transactionSync(fn) {
      db.exec('BEGIN');
      try { const out = fn(); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; }
    },
  };
}
