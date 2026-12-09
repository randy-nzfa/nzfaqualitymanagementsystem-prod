// Generates api/_schema.js from db/schema.sql so the app can create its own tables on start-up
// (a serverless function cannot rely on reading loose .sql files at run time).
import fs from 'node:fs';
const sql = fs.readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8');
if (sql.includes('`') || sql.includes('${')) throw new Error('schema.sql must not contain backticks or ${');
fs.writeFileSync(new URL('../api/_schema.js', import.meta.url),
  '// GENERATED from db/schema.sql by scripts/build-schema.mjs — edit the .sql file, then run `npm run build:schema`.\n' +
  'export const SCHEMA_SQL = String.raw`' + sql + '`;\n');
console.log('api/_schema.js written (' + sql.split('\n').length + ' lines of SQL)');
