/**
 * Copies api/ into tests/.build/api next to a fake `pg` package, so the REAL route files and the REAL
 * data layer (api/_db.js) can be imported and run offline against an in-memory PostgreSQL (PGlite).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as fake from './fake-db.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..', '..');
const build = path.join(here, '..', '.build');

export { fake };

export function buildApi() {
  const apiOut = path.join(build, 'api');
  fs.rmSync(apiOut, { recursive: true, force: true });
  fs.mkdirSync(apiOut, { recursive: true });
  for (const f of fs.readdirSync(path.join(root, 'api'))) fs.copyFileSync(path.join(root, 'api', f), path.join(apiOut, f));
  fs.writeFileSync(path.join(build, 'package.json'), '{"type":"module"}');
  const g = path.join(build, 'node_modules', 'pg');
  fs.mkdirSync(g, { recursive: true });
  fs.writeFileSync(path.join(g, 'package.json'), '{"name":"pg","type":"module","main":"index.js"}');
  fs.writeFileSync(path.join(g, 'index.js'), `export { Pool, default } from ${JSON.stringify(pathToFileURL(path.join(here, 'fake-db.mjs')).href)};`);
  process.env.DATABASE_URL = 'postgres://test:test@localhost/test';
  process.env.SESSION_SECRET = 'test-session-secret-0123456789abcdef';
  process.env.FIRST_ADMIN_USERNAME = 'admin';
  process.env.FIRST_ADMIN_PASSWORD = 'changeme123';
  const imp = name => import(pathToFileURL(path.join(apiOut, name)).href);
  return { imp, apiOut };
}
