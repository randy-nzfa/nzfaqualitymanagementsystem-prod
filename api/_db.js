/**
 * Data layer — Neon (PostgreSQL)
 * ───────────────────────────────
 * Every API file talks to the database ONLY through the functions exported here. The names are the ones the
 * system always used (readTable, appendRow, updateRow, …), so the rest of the code did not have to change when
 * the database moved from Google Sheets to Neon.
 *
 * "Tab" names (Users, Audits, AdviserAudits, …) are kept as the names the code uses; TABLES maps each one to its
 * real PostgreSQL table. Rows come back exactly the way the sheet used to return them: text for everything, and
 * true/false for the few yes/no flags (BOOL_FIELDS) — so nothing outside this file has to know about column types.
 *
 * Form Builder forms: the old per-form "AF_…" tabs are gone. All of those records live in ONE table, form_records,
 * told apart by form_id. A form's storage_tab (e.g. "AF_Complaints") is just its name; this file turns reads and
 * writes on that name into queries filtered by that form's id.
 *
 * Environment: DATABASE_URL — the Neon connection string (use the POOLED one, host contains "-pooler").
 */

import crypto from 'node:crypto';
import pg from 'pg';
import { SCHEMA_SQL } from './_schema.js';

/* ── TAB → TABLE ──────────────────────────────────────────────────────────── */
export const TABLES = {
  Users: 'users', Roles: 'roles', Audits: 'psa_audits', AdviserAudits: 'adviser_audits',
  AuditForms: 'audit_forms', ReferenceData: 'reference_data', AppSettings: 'app_settings', AppAssets: 'app_assets',
  ActivityLog: 'activity_log', ReferenceLists: 'reference_lists', Disputes: 'disputes', DisputeMessages: 'dispute_messages',
  PasswordResetRequests: 'password_reset_requests', AuditChecklist: 'audit_checklist', ChatFeedback: 'chat_feedback',
  AuditChecklistBatches: 'audit_checklist_batches', AdviserAuditChecklist: 'adviser_audit_checklist',
  AdviserChecklistBatches: 'adviser_checklist_batches', DisputeFiles: 'dispute_files', DisputeFileData: 'dispute_file_data',
  FormChecklist: 'form_checklist', FormChecklistBatches: 'form_checklist_batches'
};

/* ── SCHEMA: tab name → ordered column list (the columns the code reads and writes) ───────────── */
export const SCHEMAS = {
  Users: [
    'id', 'created_at', 'username', 'email', 'password_hash', 'password_salt',
    'role', 'status', 'linked_name', 'notes', 'approved_by', 'approved_at', 'avatar',
    'role_ids',  // JSON array of Roles.id the admin assigned to this account (see api/_roles.js)
    'form_access',   // auditors only: JSON array of the form ids this auditor may work with; empty = every form (see api/_roles.js)
    // Admin levels (see api/_admin.js): '' / 'super' = the top-level admin (everything); 'sub' = an Operations Administrator limited by admin_access
    'admin_level',
    'admin_access'   // Operations Administrators only: JSON { features, all_forms, forms, account_types, role_ids } the top-level admin assigned
  ],
  // Roles an admin created in User Management. A role says which forms' records + dashboard its holders may view
  // (`forms` = JSON array of form ids, or all_forms = every form incl. future ones) and whether that is every record
  // (`scope` 'all') or only the records that carry the viewer's own complete name ('own'). active=false → removed.
  Roles: ['id', 'created_at', 'updated_at', 'name', 'description', 'forms', 'all_forms', 'scope', 'active', 'created_by'],
  Audits: [
    'id', 'created_at', 'policy_number', 'program', 'case_type', 'policy_service_associate',
    'date_of_assessment', 'auditor', 'insurer',
    'adhering_to_timeframes', 'communication', 'accurate_data_entry',
    'oversight_of_process', 'customer_client_outcome', 'score',
    'comments', 'missed_actions', 'month_name', 'week_of_year', 'week_of_month', 'year',
    'criteria_answers', 'deleted_at', 'client_name',
    // Form Builder: every criterion's answer keyed by criterion id, the per-section scores,
    // values of any extra fields an admin added to the form, and the form version used
    'answers', 'section_scores', 'details', 'form_version'
  ],
  AdviserAudits: [
    'id', 'created_at', 'adviser_name', 'policy_number', 'date_of_assessment', 'auditor',
    'referring_ar_validation', 'commission_accuracy', 'referral_notification', 'score',
    'comments', 'missed_actions', 'month_name', 'week_of_year', 'week_of_month', 'year',
    'deleted_at', 'client_name', 'transaction_type',
    'answers', 'section_scores', 'details', 'form_version'
  ],
  // Form Builder: one row per auditing form (built-in 'psa' / 'adviser' plus any admin-created form).
  // `definition` is the JSON describing its fields, sections, criteria and missed-action options.
  AuditForms: [
    'id', 'created_at', 'updated_at', 'name', 'kind', 'storage_tab', 'status',
    'sort_order', 'version', 'definition', 'archived_at', 'created_by',
    'submit_active'   // 'FALSE' = inactive: hidden from Submit Audit and refuses new audits (blank / anything else = active). Records stay visible.
  ],
  ReferenceData: ['id', 'created_at', 'category', 'value', 'active', 'color'],   // color: optional "#rrggbb" an admin gave this item (empty = none)
  // Admin-controlled settings (key → value), e.g. dispute_window_days. See api/_settings.js.
  AppSettings: ['id', 'created_at', 'key', 'value', 'updated_by', 'updated_at'],
  // The two pictures an admin can upload (logo, login image): one row each, the base64 text in `data`. See api/_branding.js.
  AppAssets: ['id', 'created_at', 'key', 'mime', 'size', 'updated_by', 'upload', 'data'],
  // Who did what — written by api/_activity.js, read by admins in the Activity Log page.
  ActivityLog: ['id', 'created_at', 'user_id', 'username', 'role', 'category', 'action', 'target', 'detail', 'result', 'ip'],
  // Lists an admin created in Reference Data ("Add list"). `key` (list_xxxx) is what ReferenceData.category and a
  // form field's `ref` point at; it never changes, so renaming a list (`name`) is safe. active=false → removed.
  ReferenceLists: ['id', 'created_at', 'key', 'name', 'active', 'created_by'],
  Disputes: [
    'id', 'created_at', 'updated_at', 'audit_type', 'audit_id',
    'raised_by_id', 'raised_by_name', 'raised_by_type', 'subject', 'status',
    'resolved_at', 'resolved_by', 'system_notified', 'portal_notified'
  ],
  DisputeMessages: ['id', 'created_at', 'dispute_id', 'sender_type', 'sender_name', 'message'],
  PasswordResetRequests: [
    'id', 'created_at', 'user_id', 'username', 'display_name', 'message',
    'status', 'resolved_by', 'resolved_at'
  ],
  AuditChecklist: [
    'id', 'created_at', 'uploaded_by', 'audited',
    'assigned_to', 'activity_name', 'program', 'activity_type', 'activity_status',
    'client_id', 'client_name', 'mobile', 'city', 'lead_origin', 'lead_gen',
    'contact_type', 'fg_adviser', 'contact_status', 'lr', 'mortgage', 'fg', 'kiwisaver',
    'created_by', 'create_date', 'due_date', 'completed_date', 'audited_date',
    // Dynamic-layout support (see AdviserAuditChecklist): which upload a row came from + its raw cells
    'batch_id', 'raw_data'
  ],
  // Thumbs up/down people give on chatbot answers (reviewed by admins to improve accuracy)
  ChatFeedback: [
    'id', 'created_at', 'username', 'role', 'rating', 'mode', 'question', 'answer', 'sources', 'comment'
  ],
  // One row per uploaded PSA checklist file: its own column headers, in the arranged order.
  AuditChecklistBatches: [
    'id', 'created_at', 'uploaded_by', 'source_file', 'columns', 'policy_column', 'row_count', 'program', 'layout'
  ],
  AdviserAuditChecklist: [
    'id', 'created_at', 'uploaded_by', 'audited', 'audited_date',
    'sales_team', 'policy_team', 'policy_number', 'client_name', 'type',
    'posted_date', 'effective_date', 'to_date', 'invoice_total', 'portfolio',
    // Dynamic-layout support: which upload this row came from + every cell of the
    // row exactly as it was in the file (JSON array, same order as that batch's columns)
    'batch_id', 'raw_data'
  ],
  // One row per uploaded file: the file's own column headers, in the file's own order.
  // Lets the checklist table rebuild itself to match whatever layout the source file had.
  AdviserChecklistBatches: [
    'id', 'created_at', 'uploaded_by', 'source_file', 'columns', 'policy_column', 'row_count',
    'layout'   // 'positional' = columns 1-4 are Policy Number / Client's Name / Adviser Name / Transaction Type
  ],
  // Audit checklist for admin-created forms (Form Builder). One shared tab for all custom forms, told apart by form_id.
  // `raw_data` = every cell of the uploaded row (JSON array, same order as the batch's `columns`);
  // `item_key` = the value of the form's reference-number field, used to flip `audited` automatically.
  // Files attached to disputes (evidence). Metadata is small and read often; the file content lives in
  // DisputeFileData — ONE row per file, the base64 text in `data`, only ever read one row at a time (see readRowWhere).
  DisputeFiles: [
    'id', 'created_at', 'dispute_id', 'message_id', 'uploaded_by', 'uploader_type', 'name', 'mime', 'size'
  ],
  DisputeFileData: [
    'id', 'created_at', 'file_id', 'data'
  ],
  FormChecklist: [
    'id', 'created_at', 'form_id', 'batch_id', 'uploaded_by', 'audited', 'audited_date', 'item_key', 'raw_data'
  ],
  // One row per uploaded file: its column headings in the order the user arranged them, and which form
  // field each of the first columns fills (`slots` = JSON array of field keys, position 1, 2, 3 …).
  FormChecklistBatches: [
    'id', 'created_at', 'form_id', 'uploaded_by', 'source_file', 'columns', 'slots', 'key_column', 'row_count'
  ],
};

/* ── DYNAMIC TABS (one per admin-created audit form) ───────────────────────
 * Tabs created through the Form Builder are NOT part of SCHEMAS. They are registered at runtime instead
 * (see registerFormTabs in _forms.js) and share the same read/append/update helpers — but every one of them is
 * stored in the single form_records table.
 */
const DYNAMIC_SCHEMAS = new Map(); // tab name -> ordered column list
const _formIds = new Map();        // tab name -> audit_forms.id
export function registerDynamicSchema(tab, headers) { DYNAMIC_SCHEMAS.set(tab, headers); }
export function unregisterDynamicSchema(tab) { DYNAMIC_SCHEMAS.delete(tab); _cache.delete(tab); _formIds.delete(tab); }
function headersOf(tab) {
  const h = SCHEMAS[tab] || DYNAMIC_SCHEMAS.get(tab);
  if (!h) throw new Error(`Unknown table: ${tab}`);
  return h;
}

/* ── CONNECTION (one pool per warm serverless instance) ──────────────────── */
let _pool = null;
function pool() {
  if (_pool) return _pool;
  const url = process.env.DATABASE_URL || process.env.POSTGRES_URL;
  if (!url) throw new Error('The database is not configured (DATABASE_URL is missing).');
  _pool = new pg.Pool({ connectionString: url, max: 5, idleTimeoutMillis: 10000, connectionTimeoutMillis: 15000 });
  _pool.on('error', err => console.error('[db] idle client error:', err.message));
  return _pool;
}
const TRANSIENT = /Connection terminated|terminating connection|ECONNRESET|EPIPE|ETIMEDOUT|timeout exceeded when trying to connect|connection error/i;
/**
 * Runs one SQL statement. Exported for the few places that need more than the helpers below (bulk import).
 * A serverless host freezes the server between requests and the database may close an idle connection meanwhile; the next
 * query on it then fails with "Connection terminated". A READ is simply tried once more on a fresh connection (a write is
 * never repeated, so nothing can be saved twice).
 */
export async function dbQuery(text, params) {
  try { return await pool().query(text, params); }
  catch (err) {
    const readOnly = /^\s*(SELECT|WITH)\b/i.test(text) && !/\b(INSERT|UPDATE|DELETE)\b/i.test(text);
    if (readOnly && TRANSIENT.test(String(err && err.message))) { await new Promise(r => setTimeout(r, 150)); return pool().query(text, params); }
    throw err;
  }
}

/* ── COLUMN TYPES (read from the live database once, then cached) ────────── */
const KIND = {
  text: 'text', 'character varying': 'text', boolean: 'bool', integer: 'int', smallint: 'int', bigint: 'bigint',
  numeric: 'numeric', date: 'date', jsonb: 'json', json: 'json', 'timestamp with time zone': 'ts'
};
const CAST = { text: '', bool: '::boolean', int: '::int', bigint: '::bigint', numeric: '::numeric', date: '::date', ts: '::timestamptz', json: '::jsonb' };
let _meta = null; // table -> Map(column -> kind)
async function metaOf(table) {
  if (!_meta) {
    const r = await dbQuery(`SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public'`);
    _meta = new Map();
    for (const x of r.rows) {
      if (!_meta.has(x.table_name)) _meta.set(x.table_name, new Map());
      _meta.get(x.table_name).set(x.column_name, KIND[x.data_type] || 'text');
    }
  }
  const m = _meta.get(table);
  if (!m) throw new Error(`Database table "${table}" does not exist. Run db/schema.sql in your Neon SQL Editor, or check DATABASE_URL.`);
  return m;
}

/* ── ONE-TIME SET-UP ─────────────────────────────────────────────────────── */
let _schemaReady = false;
let _schemaPromise = null;
/** Changes whenever db/schema.sql changes, so a new release sets the database up again exactly once. */
export const SCHEMA_VERSION = crypto.createHash('md5').update(SCHEMA_SQL).digest('hex').slice(0, 12);
async function schemaIsCurrent() {
  try {
    const r = await dbQuery(`SELECT value FROM app_settings WHERE key = 'schema_version' LIMIT 1`);
    return !!r.rows[0] && r.rows[0].value === SCHEMA_VERSION;
  } catch { return false; }   // the table does not exist yet: a brand-new database
}
/**
 * Creates any table or index that is missing (db/schema.sql, every statement IF NOT EXISTS — so it does nothing when
 * everything is already there), then checks that every column the code uses really exists in the database.
 */
export async function ensureSchema() {
  if (_schemaReady) return;
  if (!_schemaPromise) {
    _schemaPromise = (async () => {
      // Already set up by this version (the normal case): one quick check instead of the whole script. When five requests start
      // at once on a cold server they no longer queue behind each other on the set-up lock.
      if (!(await schemaIsCurrent())) {
        // the lock stops two cold-starting instances from creating the same table at the same moment
        await dbQuery('SELECT pg_advisory_xact_lock(727401);\n' + SCHEMA_SQL
          + `\nINSERT INTO app_settings (id, key, value) VALUES ('schema_version', 'schema_version', '${SCHEMA_VERSION}') ON CONFLICT (id) DO UPDATE SET value = EXCLUDED.value;`);
      }
      _meta = null;
      for (const tab of Object.keys(SCHEMAS)) {
        const kinds = await metaOf(TABLES[tab]);
        for (const h of SCHEMAS[tab]) if (!kinds.has(h)) throw new Error(`Column ${TABLES[tab]}.${h} is missing in the database (see db/schema.sql).`);
      }
      _schemaReady = true;
    })().finally(() => { _schemaPromise = null; });
  }
  return _schemaPromise;
}

/** Form Builder tabs need no preparation any more: their records are rows in form_records. Kept so callers need no change. */
export async function ensureDynamicTabs() { /* nothing to create */ }

/** Removes every record of a Form Builder form (its "tab"). Built-in tabs can never be deleted this way. */
export async function deleteTab(tab) {
  if (SCHEMAS[tab]) throw new Error('Refusing to delete a built-in tab.');
  let formId;
  try { formId = await formIdOfTab(tab); } catch { return false; }
  await dbQuery('DELETE FROM form_records WHERE form_id = $1', [formId]);
  _cache.delete(tab); _formIds.delete(tab);
  return true;
}

/* ── SMALL UTILITIES ─────────────────────────────────────────────────────── */
const ident = c => '"' + String(c).replace(/"/g, '""') + '"';

function genId() {
  return String(Date.now()) + String(Math.floor(Math.random() * 900) + 100);
}

/**
 * Normalizes a string for loose cross-referencing: uppercase, strip everything but letters/digits. Used to match a
 * Policy Number (e.g. "PER-P1234564") against an Activity Name that embeds it inside other text
 * (e.g. "BIL MTAN PER-P1234564") regardless of spacing, dashes, or case.
 */
export function normAlnum(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/* ── VALUE CONVERSION (JavaScript ⇄ PostgreSQL) ──────────────────────────── */
// The code reads these as real true/false; any other yes/no column comes back as 'TRUE' / 'FALSE' / '' text
// (audit_forms.submit_active works that way: 'FALSE' = inactive, blank or anything else = active).
const BOOL_FIELDS = new Set(['active', 'system_notified', 'portal_notified', 'audited', 'all_forms']);

function toText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/** A value being saved → what PostgreSQL gets. Blank means "no value" (NULL) for every type except plain text. */
function toParam(table, col, kind, v) {
  const s = toText(v);
  if (kind === 'text') return s;
  const t = s.trim();
  if (t === '') return null;
  const bad = () => { throw new Error(`Invalid value for ${table}.${col}: ${JSON.stringify(t.slice(0, 60))}`); };
  switch (kind) {
    case 'bool': if (/^true$/i.test(t)) return true; if (/^false$/i.test(t)) return false; return bad();
    case 'int': case 'bigint': return /^-?\d+(\.0+)?$/.test(t) ? t.split('.')[0] : bad();
    case 'numeric': return /^-?\d+(\.\d+)?$/.test(t) ? t : bad();
    case 'date': { const m = /^(\d{4}-\d{2}-\d{2})/.exec(t); return m ? m[1] : bad(); }
    case 'ts': { const d = new Date(t); return Number.isNaN(d.getTime()) ? bad() : d.toISOString(); }
    case 'json': try { JSON.parse(t); } catch { return bad(); } return t;
    default: return s;
  }
}

/** SQL for reading one column so it always arrives as text (or a boolean), whatever the database driver is. */
function selectExpr(col, kind) {
  const c = ident(col);
  switch (kind) {
    case 'int': case 'bigint': case 'numeric': case 'date': case 'json': return `${c}::text AS ${c}`;
    case 'ts': return `to_char(${c} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${c}`;
    default: return c;
  }
}

function fromDb(col, kind, v) {
  if (kind === 'bool') {
    if (BOOL_FIELDS.has(col)) return v === true || v === 't' || v === 'true';
    return v === null || v === undefined ? '' : (v === true || v === 't' || v === 'true') ? 'TRUE' : 'FALSE';
  }
  if (v === null || v === undefined) return '';
  if (kind === 'numeric') return String(Number(v));                       // '100.00' → '100', '66.67' stays
  if (kind === 'json') { try { return JSON.stringify(JSON.parse(v)); } catch { return String(v); } }
  return v;
}

/* ── PER-TAB INFO ────────────────────────────────────────────────────────── */
async function formIdOfTab(tab) {
  if (_formIds.has(tab)) return _formIds.get(tab);
  const r = await dbQuery('SELECT id FROM audit_forms WHERE storage_tab = $1 LIMIT 1', [tab]);
  if (!r.rows.length) throw new Error(`No form is stored under "${tab}".`);
  _formIds.set(tab, r.rows[0].id);
  return r.rows[0].id;
}
async function tabInfo(tab) {
  const headers = headersOf(tab);
  const dynamic = DYNAMIC_SCHEMAS.has(tab) && !SCHEMAS[tab];
  const table = dynamic ? 'form_records' : TABLES[tab];
  const kinds = await metaOf(table);
  for (const h of headers) if (!kinds.has(h)) throw new Error(`Column ${table}.${h} does not exist in the database.`);
  const formId = dynamic ? await formIdOfTab(tab) : null;
  return { table, headers, kinds, formId, cols: headers.map(h => selectExpr(h, kinds.get(h))).join(', ') };
}
function rowOut(raw, info) {
  const obj = { _row: raw.id };          // _row is the row's id here (it used to be a sheet row number); private, never sent to the browser
  for (const h of info.headers) obj[h] = fromDb(h, info.kinds.get(h), raw[h]);
  return obj;
}
const eq = (info, field, n) => (info.kinds.get(field) === 'text' ? `${ident(field)} = $${n}` : `${ident(field)}::text = $${n}`);

/* ── READ CACHE (per warm instance, short-lived) ─────────────────────────── */
const _cache = new Map(); // tab -> { rows, fetchedAt }
const CACHE_TTL_MS = 15000;
function invalidate(tab) { _cache.delete(tab); }

/** Forgets everything cached (reads, form ids). Used by tests. */
export function resetCaches() { _cache.clear(); _formIds.clear(); }

/** Reads an entire tab into an array of plain objects (keyed by column name), oldest first. */
export async function readTable(tab, { fresh = false } = {}) {
  headersOf(tab);
  if (!fresh) {
    const cached = _cache.get(tab);
    if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) return cached.rows;
  }
  const info = await tabInfo(tab);
  const r = await dbQuery(
    `SELECT ${info.cols} FROM ${ident(info.table)}${info.formId ? ' WHERE form_id = $1' : ''} ORDER BY created_at, id`,
    info.formId ? [info.formId] : []
  );
  const rows = r.rows.map(raw => rowOut(raw, info)).filter(x => x.id);
  _cache.set(tab, { rows, fetchedAt: Date.now() });
  return rows;
}

/* ── WRITE ───────────────────────────────────────────────────────────────── */
/** Inserts rows (already carrying id + created_at). Returns how many were really inserted. */
async function insertRows(info, fulls, { ignoreConflict = false } = {}) {
  if (!fulls.length) return 0;
  const cols = info.headers.filter(h => fulls.some(f => f[h] !== undefined));
  const perChunk = Math.max(1, Math.floor(30000 / cols.length));
  let inserted = 0;
  for (let i = 0; i < fulls.length; i += perChunk) {
    const chunk = fulls.slice(i, i + perChunk);
    const params = [];
    const tuples = chunk.map(full => '(' + cols.map(c => {
      const kind = info.kinds.get(c);
      params.push(toParam(info.table, c, kind, full[c]));
      return `$${params.length}${CAST[kind]}`;
    }).join(', ') + ')');
    const r = await dbQuery(
      `INSERT INTO ${ident(info.table)} (${cols.map(ident).join(', ')}) VALUES ${tuples.join(', ')}${ignoreConflict ? ' ON CONFLICT (id) DO NOTHING' : ''}`,
      params
    );
    inserted += r.rowCount;
  }
  return inserted;
}

/** Appends a new row. Auto-fills `id` and `created_at` if not provided. */
export async function appendRow(tab, obj) {
  const info = await tabInfo(tab);
  const full = { id: genId(), created_at: new Date().toISOString(), ...obj };
  if (info.formId) full.form_id = info.formId;
  await insertRows(info, [full]);
  invalidate(tab);
  return full;
}

/**
 * Appends many rows at once — used for bulk file uploads (e.g. the Audit Checklist import).
 * IDs are Date.now() + a zero-padded index, so rows in the same batch never collide.
 */
export async function appendRows(tab, objects) {
  if (!objects.length) return [];
  const info = await tabInfo(tab);
  const now = new Date().toISOString();
  const base = Date.now();
  const fullRows = objects.map((obj, i) => ({
    id: `${base}${String(i).padStart(4, '0')}`, created_at: now, ...obj, ...(info.formId ? { form_id: info.formId } : {})
  }));
  await insertRows(info, fullRows);
  invalidate(tab);
  return fullRows;
}

/**
 * Inserts rows that already have their own id and created_at (the admin's upload of old PSA / Adviser audits).
 * A row whose id already exists is skipped, never overwritten. Returns how many were really inserted.
 */
export async function insertIgnore(tab, objects) {
  const info = await tabInfo(tab);
  const n = await insertRows(info, objects, { ignoreConflict: true });
  invalidate(tab);
  return n;
}

/** Reads ONE row of a tab, found by the value of `field`. Returns the row object or null. */
export async function readRowWhere(tab, field, value) {
  const info = await tabInfo(tab);
  if (!info.kinds.has(field)) throw new Error(`Unknown column ${field} on ${tab}`);
  const params = [String(value)];
  let where = eq(info, field, 1);
  if (info.formId) { params.push(info.formId); where += ' AND form_id = $2'; }
  const r = await dbQuery(`SELECT ${info.cols} FROM ${ident(info.table)} WHERE ${where} ORDER BY created_at, id LIMIT 1`, params);
  return r.rows.length ? rowOut(r.rows[0], info) : null;
}

/**
 * Row-level helpers used for large rows (picture / file content).
 * writeRowAt writes a whole row (all columns) at a known row id; writing {} removes the row.
 * listColumn gives the row id (as `rowNo`) and the value of one column for every row.
 */
export async function writeRowAt(tab, rowId, obj) {
  const info = await tabInfo(tab);
  if (!Object.keys(obj).length) {
    await dbQuery(`DELETE FROM ${ident(info.table)} WHERE id = $1`, [String(rowId)]);
    invalidate(tab);
    return;
  }
  const params = [String(rowId)];
  const sets = info.headers.filter(h => h !== 'id' && !(h === 'created_at' && obj.created_at === undefined)).map(h => {
    const kind = info.kinds.get(h);
    params.push(toParam(info.table, h, kind, obj[h]));
    return `${ident(h)} = $${params.length}${CAST[kind]}`;
  });
  await dbQuery(`UPDATE ${ident(info.table)} SET ${sets.join(', ')} WHERE id = $1`, params);
  invalidate(tab);
}
export async function listColumn(tab, field) {
  const info = await tabInfo(tab);
  if (!info.kinds.has(field)) throw new Error(`Unknown column ${field} on ${tab}`);
  const r = await dbQuery(
    `SELECT id, ${ident(field)}::text AS value FROM ${ident(info.table)}${info.formId ? ' WHERE form_id = $1' : ''} ORDER BY created_at, id`,
    info.formId ? [info.formId] : []
  );
  return r.rows.map(x => ({ rowNo: x.id, value: x.value === null ? '' : String(x.value) }));
}

/** UPDATE … SET <updates> WHERE <where> RETURNING the changed rows (as row objects). */
async function runUpdate(info, updates, whereSql, whereParams) {
  const keys = Object.keys(updates).filter(k => info.headers.includes(k) && !(info.formId && k === 'form_id'));
  const params = [...whereParams];
  const sets = keys.map(k => {
    const kind = info.kinds.get(k);
    params.push(toParam(info.table, k, kind, updates[k]));
    return `${ident(k)} = $${params.length}${CAST[kind]}`;
  });
  if (!sets.length) {
    const r = await dbQuery(`SELECT ${info.cols} FROM ${ident(info.table)} WHERE ${whereSql}`, params);
    return r.rows.map(raw => rowOut(raw, info));
  }
  const r = await dbQuery(`UPDATE ${ident(info.table)} SET ${sets.join(', ')} WHERE ${whereSql} RETURNING ${info.cols}`, params);
  return r.rows.map(raw => rowOut(raw, info));
}

/** Merges `updates` onto the row matching `matchValue` in `matchField` (default id). Returns the updated row, or null if not found. */
export async function updateRow(tab, matchValue, updates, matchField = 'id') {
  const info = await tabInfo(tab);
  if (!info.kinds.has(matchField)) throw new Error(`Unknown column ${matchField} on ${tab}`);
  const formSql = info.formId ? ' AND form_id = $2' : '';
  const base = [String(matchValue), ...(info.formId ? [info.formId] : [])];
  // only the FIRST row that matches is changed (rows are ordered oldest first)
  const where = matchField === 'id'
    ? `id = $1${formSql}`
    : `id = (SELECT id FROM ${ident(info.table)} WHERE ${eq(info, matchField, 1)}${formSql} ORDER BY created_at, id LIMIT 1)`;
  const rows = await runUpdate(info, updates, where, base);
  invalidate(tab);
  return rows[0] || null;
}

/** Physically removes the row matching `id`. */
export async function deleteRow(tab, id) {
  const info = await tabInfo(tab);
  const r = await dbQuery(`DELETE FROM ${ident(info.table)} WHERE id = $1${info.formId ? ' AND form_id = $2' : ''}`,
    [String(id), ...(info.formId ? [info.formId] : [])]);
  invalidate(tab);
  return r.rowCount > 0;
}

/**
 * Batched updateRow(): `items` is an array of `{ matchValue, updates, matchField? }`. Entries whose matchValue isn't
 * found are skipped. Items that change the same thing (e.g. "mark these 800 checklist rows audited") are sent to the
 * database as ONE statement. Returns the array of rows that were actually updated.
 */
export async function updateRows(tab, items) {
  if (!items.length) return [];
  const info = await tabInfo(tab);
  const groups = new Map();
  for (const it of items) {
    const mf = it.matchField || 'id';
    const key = mf + '|' + JSON.stringify(it.updates);
    if (!groups.has(key)) groups.set(key, { mf, updates: it.updates, values: [] });
    groups.get(key).values.push(String(it.matchValue));
  }
  const out = [];
  for (const g of groups.values()) {
    if (g.mf === 'id') {
      const rows = await runUpdate(info, g.updates, `id = ANY($1::text[])${info.formId ? ' AND form_id = $2' : ''}`,
        [g.values, ...(info.formId ? [info.formId] : [])]);
      out.push(...rows);
    } else {
      for (const v of g.values) { const row = await updateRow(tab, v, g.updates, g.mf); if (row) out.push(row); }
    }
  }
  invalidate(tab);
  return out;
}

/** Batched deleteRow(): removes every row whose id is in `ids` with one statement. Returns the number deleted. */
export async function deleteRows(tab, ids) {
  if (!ids.length) return 0;
  const info = await tabInfo(tab);
  const r = await dbQuery(`DELETE FROM ${ident(info.table)} WHERE id = ANY($1::text[])${info.formId ? ' AND form_id = $2' : ''}`,
    [ids.map(String), ...(info.formId ? [info.formId] : [])]);
  invalidate(tab);
  return r.rowCount;
}

/** Convenience: find one row matching a predicate. */
export async function findRow(tab, predicate, opts) {
  const rows = await readTable(tab, opts);
  return rows.find(predicate) || null;
}
