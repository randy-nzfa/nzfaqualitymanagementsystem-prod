/**
 * Start-up and connection behaviour of the data layer (api/_db.js) against a real PostgreSQL engine (PGlite):
 * the set-up script runs once per release, not once per cold start, and a dropped idle connection costs a read nothing.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildApi, fake } from './helpers/build-api.mjs';

const { imp } = buildApi();
const first = await imp('_db.js');
const dbUrl = new URL('../tests/.build/api/_db.js', pathToFileURL(path.join(process.cwd(), 'tests', 'x.mjs')));   // same file, loaded again below as a "fresh server"
const poolMod = await import(pathToFileURL(path.join(process.cwd(), 'tests', 'helpers', 'fake-db.mjs')).href);
const calls = () => globalThis.__PGLITE.calls;
const freshServer = async tag => import(dbUrl.href + '?server=' + tag);   // a new copy of the module = a new serverless instance (nothing remembered)

beforeEach(() => { fake.reset(); first.resetCaches(); });

test('start-up: a brand-new database is set up once and stamped with the schema version', async () => {
  const a = await freshServer('a');
  await a.ensureSchema();
  const v = await a.dbQuery(`SELECT value FROM app_settings WHERE key = 'schema_version'`);
  assert.equal(v.rows[0].value, a.SCHEMA_VERSION);
  assert.equal((await a.dbQuery(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'public'`)).rows[0].n, 24);
});

test('start-up: a server starting against an up-to-date database does NOT run the set-up script again', async () => {
  const setup = await freshServer('setup'); await setup.ensureSchema();       // what the first-ever request does
  const before = calls();
  const cold = await freshServer('cold');                                      // another cold start, later
  await cold.ensureSchema();
  const used = calls() - before;
  assert.ok(used <= 3, `a cold start used ${used} database calls (a version check plus the column check)`);
  const sql = []; const orig = poolMod.Pool.prototype.query;
  poolMod.Pool.prototype.query = function (t, p) { sql.push(String(t).slice(0, 60)); return orig.call(this, t, p); };
  try { const c2 = await freshServer('cold2'); await c2.ensureSchema(); } finally { poolMod.Pool.prototype.query = orig; }
  assert.ok(!sql.some(t => /advisory_xact_lock|CREATE TABLE/i.test(t)), 'no lock, no CREATE TABLE: ' + sql.join(' | '));
});

test('start-up: a different schema version (a new release) runs the set-up again and restamps', async () => {
  const a = await freshServer('v1'); await a.ensureSchema();
  await a.dbQuery(`UPDATE app_settings SET value = 'old-version' WHERE key = 'schema_version'`);
  const b = await freshServer('v2');
  const sql = []; const orig = poolMod.Pool.prototype.query;
  poolMod.Pool.prototype.query = function (t, p) { sql.push(String(t).slice(0, 40)); return orig.call(this, t, p); };
  try { await b.ensureSchema(); } finally { poolMod.Pool.prototype.query = orig; }
  assert.ok(sql.some(t => /advisory_xact_lock/.test(t)), 'the set-up ran');
  assert.equal((await b.dbQuery(`SELECT value FROM app_settings WHERE key = 'schema_version'`)).rows[0].value, b.SCHEMA_VERSION);
  assert.equal((await b.dbQuery(`SELECT count(*)::int AS n FROM app_settings WHERE key = 'schema_version'`)).rows[0].n, 1, 'one stamp, never duplicated');
});

test('start-up: five servers starting at the same moment all end up with a working database', async () => {
  const servers = await Promise.all([1, 2, 3, 4, 5].map(i => freshServer('par' + i)));
  await Promise.all(servers.map(s => s.ensureSchema()));
  assert.equal((await servers[0].dbQuery(`SELECT count(*)::int AS n FROM app_settings WHERE key = 'schema_version'`)).rows[0].n, 1);
  for (const s of servers) assert.equal((await s.readTable('Users', { fresh: true })).length, 0);
});

test('connections: a read is retried once when the connection was dropped; a write is never repeated; other errors are not retried', async () => {
  const db = await freshServer('retry'); await db.ensureSchema();
  const orig = poolMod.Pool.prototype.query; let n = 0;
  const flaky = (message, only) => { n = 0; poolMod.Pool.prototype.query = function (t, p) { n++; if (n === 1 && only.test(String(t))) return Promise.reject(new Error(message)); return orig.call(this, t, p); }; };
  try {
    flaky('Connection terminated unexpectedly', /^\s*SELECT/);
    assert.equal((await db.dbQuery('SELECT 7 AS x')).rows[0].x, 7); assert.equal(n, 2, 'tried twice');

    flaky('Connection terminated unexpectedly', /INSERT INTO app_settings/);
    await assert.rejects(db.dbQuery(`INSERT INTO app_settings (id, key, value) VALUES ('w1', 'k', 'v')`), /Connection terminated/);
    assert.equal(n, 1, 'a write is never repeated');
    assert.equal((await db.dbQuery(`SELECT count(*)::int AS n FROM app_settings WHERE id = 'w1'`)).rows[0].n, 0);

    flaky('relation "nope" does not exist', /^\s*SELECT/);
    await assert.rejects(db.dbQuery('SELECT 1'), /does not exist/); assert.equal(n, 1, 'a real error is not retried');

    n = 0; poolMod.Pool.prototype.query = function (t, p) { n++; return Promise.reject(new Error('timeout exceeded when trying to connect')); };
    await assert.rejects(db.dbQuery('SELECT 1'), /timeout exceeded/); assert.equal(n, 2, 'tried twice, then gave up');
  } finally { poolMod.Pool.prototype.query = orig; }
});
