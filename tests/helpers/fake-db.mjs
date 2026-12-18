/**
 * Stand-in for the `pg` package, backed by PGlite (a real PostgreSQL engine that runs inside Node).
 * The tests therefore exercise the REAL data layer (api/_db.js) and the REAL schema (db/schema.sql) offline.
 * reset() empties every table between tests (the tables themselves stay).
 */
import { PGlite } from '@electric-sql/pglite';

if (!globalThis.__PGLITE) globalThis.__PGLITE = { db: PGlite.create(), barrier: Promise.resolve(), calls: 0 };
const S = () => globalThis.__PGLITE;

const TRUNCATE_ALL = `DO $$ DECLARE t text; BEGIN
  SELECT string_agg(quote_ident(tablename), ',') INTO t FROM pg_tables WHERE schemaname = 'public';
  IF t IS NOT NULL THEN EXECUTE 'TRUNCATE ' || t || ' CASCADE'; END IF;
END $$;`;

/** Empties every table. Queued, so the next query always runs after it (callers don't have to await it). */
export function reset() {
  S().barrier = S().barrier.then(async () => { const db = await S().db; await db.exec(TRUNCATE_ALL); });
  return S().barrier;
}

export class Pool {
  constructor() {}
  on() { return this; }
  async query(text, params) {
    await S().barrier;
    const db = await S().db;
    S().calls++;
    if (!params || params.length === 0) {
      // several statements in one go (the schema) → simple protocol, like pg does
      if (text.trim().replace(/;\s*$/, '').includes(';')) { await db.exec(text); return { rows: [], rowCount: 0 }; }
      const r = await db.query(text);
      return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
    }
    const r = await db.query(text, params);
    return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
  }
}
export default { Pool };
