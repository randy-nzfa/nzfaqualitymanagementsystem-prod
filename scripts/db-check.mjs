// Checks that DATABASE_URL works and shows what is in the database. Prints no password.
//   1. copy .env.example to .env and fill in DATABASE_URL (pooled Neon connection string)
//   2. run:  npm run db:check        (needs Node 20.6 or newer)
import pg from 'pg';

const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
if (!url) {
  console.error('DATABASE_URL is not set. Put it in a .env file (see .env.example), then run: npm run db:check');
  process.exit(1);
}
let host = '(unreadable)';
try { host = new URL(url).host; } catch { /* keep the placeholder */ }

const pool = new pg.Pool({ connectionString: url, max: 1, connectionTimeoutMillis: 15000 });
try {
  const v = await pool.query('SELECT version() AS v, current_database() AS db');
  console.log(`Connected to ${host} (database "${v.rows[0].db}")`);
  console.log(v.rows[0].v.split(',')[0]);
  console.log(host.includes('-pooler')
    ? 'Pooled connection: yes'
    : 'Pooled connection: NO — in Neon switch "Connection pooling" on and copy the connection string again.');
  const t = await pool.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'");
  console.log(`Tables in the database: ${t.rows[0].n} (24 once the app has run once, or after running db/schema.sql)`);
  for (const name of ['users', 'psa_audits', 'adviser_audits', 'allowed_email_domains']) {
    try { const c = await pool.query(`SELECT count(*)::int AS n FROM ${name}`); console.log(`  ${name.padEnd(24)} ${c.rows[0].n} rows`); }
    catch { console.log(`  ${name.padEnd(24)} (table not created yet)`); }
  }
} catch (e) {
  console.error('Could not connect:', e.message);
  process.exitCode = 1;
} finally {
  await pool.end();
}
