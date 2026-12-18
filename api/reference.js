/**
 * Reference Data — the lists that fill the dropdowns on the audit forms.
 *
 * GET    /api/reference                  → all ACTIVE values, grouped by category   (any approved user)
 * GET    /api/reference?admin=1          → admin view: every list with "used in N audits" counts, removed items,
 *                                          possible duplicates and names found in audits but missing from the lists
 * GET    /api/reference?names=1          → admin: every person's name (lists + audits) with audit counts, used to
 *                                          pick / check an Associate account's complete name
 * POST   /api/reference                  → add one value { category, value }
 * POST   /api/reference  action:'bulk'   → add many { category, values: string[] }
 * POST   /api/reference  action:'merge'  → merge duplicates { category, keep_id, remove_ids[], update_records? }
 * POST   /api/reference  action:'fix_unlisted' → point audits written another way at a listed value
 *                                          { category, from: 'Dela Cruz, Juan', to_id }
 * PATCH  /api/reference                  → rename { id, value, update_records? }   or   restore { id, restore: true }
 *                                          or set / clear the item's colour { id, color: "#rrggbb" | "" }  — shown on the forms and in the records
 * DELETE /api/reference?id=123           → remove a value (soft delete; can be restored)
 *
 * POST   /api/reference  action:'create_list' → add a NEW list { name }  → { list: { key, name } }
 * POST   /api/reference  action:'rename_list' → { key, name }   (the list's key never changes; works for the built-in lists too —
 *                                          their new name is kept in a ReferenceLists row with key "name_<category>" and served as builtin_names)
 * POST   /api/reference  action:'delete_list' → { key }         (refused while a form still uses the list)
 * POST   /api/reference  action:'remove_many' → { category, ids }  (removes several values at once; each can be restored)
 *
 * Categories: the six built-in lists (associate, auditor, program, case_type, insurer, adviser) plus any list an
 * admin created with "Add list" (key like list_k3j9x0a1b). A form field of type "Reference list" can point at any of
 * them. Only admins can change anything.
 *
 * "Rename everywhere" / "merge" / "fix" can also rewrite the matching values in existing audits, so a typo is
 * fixed in the dashboards and in each person's records too — never done unless the admin ticks the option.
 */

import { withActivityLog } from './_activity.js';
import { readTable, appendRow, appendRows, updateRow, updateRows } from './_db.js';
import { verifySessionLive, verifyAdmin } from './_auth.js';
import { isSubAdmin, adminForms } from './_admin.js';
import { ensureBootstrap } from './_bootstrap.js';
import { featureBlocked } from './_features.js';
import { loadForms, parseJson } from './_forms.js';

const VALID_CATEGORIES = ['associate', 'auditor', 'program', 'case_type', 'insurer', 'adviser'];

/** Where each list is used inside the audit tables: category → [[table, column], …] */
const USAGE = {
  associate: [['Audits', 'policy_service_associate']],
  auditor: [['Audits', 'auditor'], ['AdviserAudits', 'auditor']],
  program: [['Audits', 'program']],
  case_type: [['Audits', 'case_type']],
  insurer: [['Audits', 'insurer']],
  adviser: [['AdviserAudits', 'adviser_name']]
};
const PEOPLE_CATEGORIES = ['associate', 'adviser'];
const BUILTIN_LIST_NAMES = ['Policy Service Associates', 'Associates', 'Advisers', 'Auditors', 'Programs', 'Case Types', 'Insurers'];
const MAX_CUSTOM_LISTS = 40;

/** Lists admins created with "Add list" — only the active (not removed) ones */
async function loadCustomLists({ fresh = false } = {}) {
  return (await readTable('ReferenceLists', { fresh })).filter(r => r.active !== false && /^list_/.test(String(r.key || '')))
    .map(r => ({ id: r.id, key: r.key, name: r.name, created_at: r.created_at }))
    .sort((a, b) => a.name.localeCompare(b.name));
}
/** Built-in lists an admin deleted: a ReferenceLists row with key "removed_<category>" marks each one (the values stay stored, so nothing is lost) */
const removedBuiltins = async ({ fresh = false } = {}) => new Set((await readTable('ReferenceLists', { fresh })).filter(r => r.active !== false && /^removed_/.test(String(r.key || ''))).map(r => String(r.key).slice(8)));
/** What each built-in list is called until an admin renames it */
const BUILTIN_DEFAULT_NAMES = { associate: 'Policy Service Associates', adviser: 'Advisers', auditor: 'Auditors', program: 'Programs', case_type: 'Case Types', insurer: 'Insurers' };
/** Names an admin gave built-in lists: a ReferenceLists row with key \"name_<category>\" holds each one → { category: name } (only the renamed ones) */
async function builtinNames({ fresh = false } = {}) {
  const out = {};
  for (const r of await readTable('ReferenceLists', { fresh })) {
    const m = r.active !== false && /^name_/.test(String(r.key || '')) && String(r.key).slice(5);
    if (m && VALID_CATEGORIES.includes(m) && String(r.name || '').trim()) out[m] = String(r.name).trim();
  }
  return out;
}
const categoriesOf = (custom, removed = new Set()) => [...VALID_CATEGORIES.filter(c => !removed.has(c)), ...custom.map(l => l.key)];

/* ── helpers ───────────────────────────────────────────────────────────── */

/** Same comparison rule the portal uses to match a person to their audits (case, commas and spacing ignored) */
const nn = v => String(v ?? '').toLowerCase().replace(/[,]/g, ' ').replace(/\s+/g, ' ').trim();
/** Looser key: word order and punctuation ignored, so "Dela Cruz, Juan" and "Juan Dela Cruz" are the same */
const tokKey = v => nn(v).replace(/[^a-z0-9 ]/g, '').split(' ').filter(Boolean).sort().join(' ');
const isActive = r => r.active !== false;

function editDistance(a, b) {
  if (a === b) return 0;
  const al = a.length, bl = b.length;
  if (Math.abs(al - bl) > 3) return 99;
  let prev = Array.from({ length: bl + 1 }, (_, j) => j);
  for (let i = 1; i <= al; i++) {
    const cur = [i];
    for (let j = 1; j <= bl; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[bl];
}

async function loadAuditTables() {
  const [audits, adviser] = await Promise.all([readTable('Audits'), readTable('AdviserAudits')]);
  const tables = { Audits: audits.filter(r => !r.deleted_at), AdviserAudits: adviser.filter(r => !r.deleted_at) };
  // Form Builder: every admin-created form has its own tab; the lists are used there too
  const forms = await loadForms();
  tables.customForms = forms.filter(f => f.kind === 'custom');
  for (const f of tables.customForms) tables[f.storage_tab] = (await readTable(f.storage_tab)).filter(r => !r.deleted_at);
  // extra (non-core) reference-list fields an admin added to the built-in forms live in the `details` JSON
  tables.builtinForms = forms.filter(f => f.kind === 'builtin');
  return tables;
}

/**
 * Where a list is used: [table, column, jsonKey?]. A column is a real sheet column; a jsonKey is a value inside the
 * row's `details` JSON (fields added in the Form Builder). When both are given the value is mirrored in both places
 * (the "person audited" field of a custom form) — it is read from the column and written to both.
 */
function usageFor(category, tables) {
  const allForms = [...(tables.builtinForms || []), ...(tables.customForms || [])];
  // A form's locked (core) reference-list fields can be pointed at any list in Form Builder, so the form's own
  // definition decides which list owns that column. Columns not governed by a form fall back to the static map.
  const governed = new Set();
  const list = [];
  for (const f of allForms) {
    for (const fld of f.definition.detailFields || []) {
      if (!fld.core || fld.type !== 'ref') continue;
      const col = fld.col || fld.key;
      governed.add(`${f.storage_tab}|${col}`);
      if (fld.ref === category && !fld.removed) list.push([f.storage_tab, col, null]);
    }
  }
  for (const [tab, field] of USAGE[category] || []) if (!governed.has(`${tab}|${field}`)) list.push([tab, field, null]);
  for (const f of tables.customForms || []) {
    const d = f.definition;
    for (const fld of d.detailFields || []) {
      if (fld.type !== 'ref' || fld.ref !== category || fld.core || fld.removed) continue;
      list.push([f.storage_tab, fld.key === d.personKey ? 'person_name' : fld.key === d.identifierKey ? 'identifier' : null, fld.key]);
    }
  }
  for (const f of tables.builtinForms || []) {
    for (const fld of f.definition.detailFields || []) {
      if (fld.type === 'ref' && fld.ref === category && !fld.core && !fld.removed) list.push([f.storage_tab, null, fld.key]);
    }
  }
  return list;
}
const readUsage = (r, [, field, jk]) => (field ? r[field] : parseJson(r.details, {})[jk]);

/** nn(value) → { count, spellings: Map(raw → count) } for one category */
function countUsage(category, tables) {
  const map = new Map();
  for (const u of usageFor(category, tables)) {
    for (const r of tables[u[0]] || []) {
      const raw = String(readUsage(r, u) ?? '').trim();
      if (!raw) continue;
      const k = nn(raw);
      const e = map.get(k) || { count: 0, spellings: new Map() };
      e.count++; e.spellings.set(raw, (e.spellings.get(raw) || 0) + 1);
      map.set(k, e);
    }
  }
  return map;
}
const topSpelling = e => [...e.spellings.entries()].sort((a, b) => b[1] - a[1])[0][0];

/** Groups of active items that look like the same thing written differently */
function findDuplicates(items) {
  const n = items.length;
  const parent = items.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const reason = new Map();
  const keys = items.map(it => tokKey(it.value));
  const stripDigits = k => k.replace(/\d+/g, '#');
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
    let why = null;
    if (keys[i] && keys[i] === keys[j]) why = 'Same name written differently (case, order or punctuation)';
    else if (stripDigits(keys[i]) === stripDigits(keys[j])) why = null;   // "Team 1" vs "Team 2" are different things
    else {
      const len = Math.max(keys[i].length, keys[j].length);
      const limit = len >= 14 ? 2 : len >= 5 ? 1 : 0;
      if (limit && Math.abs(keys[i].length - keys[j].length) <= limit && editDistance(keys[i], keys[j]) <= limit) why = 'Very similar spelling — possible typo';
    }
    if (why) {
      const a = find(i), b = find(j);
      if (a !== b) parent[b] = a;
      const root = find(i);
      if (!reason.has(root) || why.startsWith('Same')) reason.set(root, why);
    }
  }
  const groups = new Map();
  items.forEach((it, i) => { const r = find(i); (groups.get(r) || groups.set(r, []).get(r)).push(it); });
  return [...groups.entries()].filter(([, g]) => g.length > 1).map(([root, g]) => {
    // suggest keeping the most-used spelling; on a tie prefer the neatly written one ("Juan Dela Cruz" over "dela cruz, juan")
    const neat = v => (!/,/.test(v) && v.split(' ').every(w => /^[A-Z0-9]/.test(w)) ? 1 : 0);
    const sorted = g.slice().sort((a, b) => b.uses - a.uses || neat(b.value) - neat(a.value) || a.value.localeCompare(b.value));
    return { reason: reason.get(find(root)) || 'Possible duplicate', suggested_keep_id: sorted[0].id, items: sorted };
  });
}

/** Rewrites a column in the audit tables for rows whose value matches `matchKeys` (nn keys) → counts per table */
async function rewriteRecords(category, matchKeys, newValue) {
  const done = {};
  const tables = { customForms: [], builtinForms: [] };
  const forms = await loadForms({ fresh: true });
  tables.customForms = forms.filter(f => f.kind === 'custom');
  tables.builtinForms = forms.filter(f => f.kind === 'builtin');
  for (const u of usageFor(category, tables)) {
    const [tab, field, jk] = u;
    const rows = await readTable(tab, { fresh: true });
    const updates = [];
    for (const r of rows) {
      const cur = readUsage(r, u);
      if (!matchKeys.has(nn(cur)) || String(cur ?? '').trim() === newValue) continue;
      const upd = {};
      if (field) upd[field] = newValue;
      if (jk) { const d = parseJson(r.details, {}); if (!field || d[jk] !== undefined) { d[jk] = newValue; upd.details = JSON.stringify(d); } }
      updates.push({ matchValue: r.id, updates: upd });
    }
    if (updates.length) await updateRows(tab, updates);
    done[tab] = (done[tab] || 0) + updates.length;
  }
  return done;
}
const sumCounts = o => Object.values(o).reduce((a, b) => a + b, 0);
const cleanValue = v => String(v ?? '').replace(/\s+/g, ' ').trim();
/** An item's designated colour: "#rrggbb" (lower-case), or '' for none. Anything else is not a colour → null. */
const cleanColor = v => { const s = String(v ?? '').trim().toLowerCase(); return s === '' ? '' : /^#[0-9a-f]{6}$/.test(s) ? s : null; };
const colorOf = r => cleanColor(r.color) || '';   // a stored value that is not a valid colour is served as "none"

/**
 * The lists an Operations Administrator may manage: those used by its departments' forms and by NO form outside them. A list shared with
 * another department (for example Auditors, used by both PSA and Adviser) stays Executive Administrator only, because changing it —
 * or renaming a value "everywhere" — would change what the other department sees.
 */
async function subCategories(session) {
  const deps = adminForms(session);   // null = every department
  const inside = new Set(), outside = new Set();
  for (const f of await loadForms({ includeArchived: true })) {
    const home = deps === null || deps.includes(String(f.id)) ? inside : outside;
    for (const fld of f.definition.detailFields || []) if (fld.type === 'ref' && !fld.removed) home.add(fld.ref);
  }
  return new Set([...inside].filter(c => !outside.has(c)));
}

/* ── admin payload ─────────────────────────────────────────────────────── */

async function adminPayload(only = null) {   // only = a Set of categories (an Operations Administrator), null = all
  const [rows, tables, custom, gone] = await Promise.all([readTable('ReferenceData', { fresh: true }), loadAuditTables(), loadCustomLists({ fresh: true }), removedBuiltins({ fresh: true })]);
  const out = { data: {}, removed: {}, duplicates: {}, unlisted: {}, totals: { duplicate_groups: 0, unlisted_values: 0 } };
  // which forms use each custom list (shown on the list's page; also what stops a list that is in use from being deleted)
  const allForms = await loadForms({ includeArchived: true });
  out.lists = custom.filter(l => !only || only.has(l.key)).map(l => ({
    key: l.key, name: l.name,
    forms: allForms.filter(f => (f.definition.detailFields || []).some(fl => fl.type === 'ref' && fl.ref === l.key && !fl.removed)).map(f => ({ id: f.id, name: f.name }))
  }));
  out.builtin_names = await builtinNames({ fresh: true });   // the new names of renamed built-in lists
  if (only) out.allowed = [...only];   // tells an Operations Administrator's screen which lists it may open
  // which forms use each built-in list (what stops a list that is in use from being deleted)
  out.builtin_forms = {};
  for (const c of VALID_CATEGORIES) out.builtin_forms[c] = allForms.filter(f => (f.definition.detailFields || []).some(fl => fl.type === 'ref' && fl.ref === c && !fl.removed)).map(f => ({ id: f.id, name: f.name }));
  for (const cat of categoriesOf(custom, gone).filter(c => !only || only.has(c))) {
    const usage = countUsage(cat, tables);
    const mine = rows.filter(r => r.category === cat);
    const active = mine.filter(isActive).map(r => ({ id: r.id, value: r.value, uses: usage.get(nn(r.value))?.count || 0, ...(colorOf(r) ? { color: colorOf(r) } : {}) }));
    active.sort((a, b) => a.value.localeCompare(b.value));
    out.data[cat] = active;

    const activeKeys = new Set(active.map(i => nn(i.value)));
    const seenRemoved = new Set();
    out.removed[cat] = mine.filter(r => !isActive(r) && !activeKeys.has(nn(r.value)))
      .filter(r => { const k = nn(r.value); if (seenRemoved.has(k)) return false; seenRemoved.add(k); return true; })
      .map(r => ({ id: r.id, value: r.value, uses: usage.get(nn(r.value))?.count || 0 }))
      .sort((a, b) => a.value.localeCompare(b.value));

    out.duplicates[cat] = findDuplicates(active);
    out.totals.duplicate_groups += out.duplicates[cat].length;

    // Written in audits but not in this list (with a hint when it is just another way of writing a listed value)
    const byTok = new Map(active.map(i => [tokKey(i.value), i]));
    const unlisted = [];
    for (const [k, e] of usage) {
      if (activeKeys.has(k)) continue;
      const display = topSpelling(e);
      const tk = tokKey(display);
      let suggest = byTok.get(tk) || null;
      if (!suggest) {
        suggest = active.find(i => { const ik = tokKey(i.value); const len = Math.max(ik.length, tk.length); return len >= 5 && editDistance(ik, tk) <= (len >= 14 ? 2 : 1); }) || null;
      }
      unlisted.push({ value: display, uses: e.count, suggest: suggest ? { id: suggest.id, value: suggest.value } : null });
    }
    unlisted.sort((a, b) => b.uses - a.uses || a.value.localeCompare(b.value));
    out.unlisted[cat] = unlisted.slice(0, 200);
    out.totals.unlisted_values += unlisted.length;
  }
  return out;
}

async function namesPayload(session = null) {
  const sub = session && isSubAdmin(session);
  const deps = sub ? adminForms(session) : null;               // an Operations Administrator sees only its own departments' people
  const inDeps = id => deps === null || deps.includes(String(id));
  const only = sub ? await subCategories(session) : null;
  const [rows, tables] = await Promise.all([readTable('ReferenceData', { fresh: true }), loadAuditTables()]);
  const people = new Map(); // nn → { name, psa, adviser, listed }
  const touch = (raw, patch) => {
    const k = nn(raw); if (!k) return;
    const e = people.get(k) || { name: String(raw).trim(), psa: 0, adviser: 0, other: 0, listed: false };
    patch(e); people.set(k, e);
  };
  rows.filter(r => isActive(r) && PEOPLE_CATEGORIES.includes(r.category) && (!only || only.has(r.category))).forEach(r => touch(r.value, e => { e.listed = true; e.name = String(r.value).trim(); }));
  if (inDeps('psa')) tables.Audits.forEach(r => touch(r.policy_service_associate, e => { e.psa++; }));
  if (inDeps('adviser')) tables.AdviserAudits.forEach(r => touch(r.adviser_name, e => { e.adviser++; }));
  for (const f of tables.customForms) if (inDeps(f.id)) (tables[f.storage_tab] || []).forEach(r => touch(r.person_name, e => { e.other++; }));
  return { people: [...people.values()].sort((a, b) => a.name.localeCompare(b.name)).slice(0, 3000) };
}

/* ── handler ───────────────────────────────────────────────────────────── */

async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    await ensureBootstrap();
  } catch (err) {
    return res.status(500).json({ status: 'error', message: 'Server storage is not configured yet: ' + err.message });
  }

  if ((req.method !== 'GET' || req.query?.admin) && await featureBlocked(req, res, 'reference_data')) return;   // dropdown reads stay open
  if (req.method === 'GET') {
    if (req.query?.admin || req.query?.names) {
      // Reference Data page: the Reference feature.  The people list behind an account's "complete name": also User Management / sign-ups.
      const admin = await verifyAdmin(req, res, req.query.admin ? ['reference'] : ['reference', 'users', 'signups']);
      if (!admin) return;
      try {
        const sub = isSubAdmin(admin);
        return res.status(200).json({ status: 'success', ...(req.query.admin ? await adminPayload(sub ? await subCategories(admin) : null) : await namesPayload(sub ? admin : null)) });
      } catch (err) {
        console.error('[GET /api/reference admin]', err.message);
        return res.status(500).json({ status: 'error', message: err.message });
      }
    }
    const session = await verifySessionLive(req, res);
    if (!session) return;
    try {
      const [rows, custom, gone, names] = await Promise.all([readTable('ReferenceData'), loadCustomLists(), removedBuiltins(), builtinNames()]);
      const grouped = {};
      categoriesOf(custom, gone).forEach(c => { grouped[c] = []; });
      rows.filter(isActive).forEach(r => {
        if (!grouped[r.category]) return; // a removed custom list's values are not served
        const color = colorOf(r);
        grouped[r.category].push({ id: r.id, value: r.value, ...(color ? { color } : {}) });
      });
      Object.values(grouped).forEach(list => list.sort((a, b) => a.value.localeCompare(b.value)));
      return res.status(200).json({ status: 'success', data: grouped, lists: custom.map(({ key, name }) => ({ key, name })), builtin_names: names });
    } catch (err) {
      console.error('[GET /api/reference]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  const admin = await verifyAdmin(req, res, 'reference');
  if (!admin) return;
  const sub = isSubAdmin(admin);
  const myCats = sub ? await subCategories(admin) : null;    // the lists an Operations Administrator may change (null = all)
  const outside = () => res.status(403).json({ status: 'error', message: 'That list is not part of your departments (or it is shared with another department), so only the top-level admin can change it.' });

  if (req.method === 'POST') {
    const { action, category } = req.body || {};
    if (sub && ['create_list', 'rename_list', 'delete_list'].includes(action)) return res.status(403).json({ status: 'error', message: 'Only the top-level administrator can add, rename or delete lists.' });
    if (sub && !myCats.has(category)) return outside();

    /* ── lists themselves: add / rename / delete ── */
    if (['create_list', 'rename_list', 'delete_list'].includes(action)) {
      try {
        const lists = await readTable('ReferenceLists', { fresh: true });
        const activeLists = lists.filter(r => r.active !== false);
        const name = cleanValue(req.body.name);
        const clash = except => BUILTIN_LIST_NAMES.some(n => nn(n) === nn(name)) || activeLists.some(r => r.key !== except && nn(r.name) === nn(name));

        if (action === 'create_list') {
          if (!name || name.length > 40) return res.status(400).json({ status: 'error', message: 'A list name must be 1–40 characters.' });
          if (clash(null)) return res.status(409).json({ status: 'error', message: `A list called "${name}" already exists.` });
          if (activeLists.length >= MAX_CUSTOM_LISTS) return res.status(400).json({ status: 'error', message: `You can have at most ${MAX_CUSTOM_LISTS} extra lists.` });
          const key = 'list_' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36).padStart(2, '0');
          await appendRow('ReferenceLists', { key, name, active: true, created_by: admin.username });
          return res.status(200).json({ status: 'success', list: { key, name } });
        }

        if (action === 'delete_list' && VALID_CATEGORIES.includes(req.body.key)) {
          const key = req.body.key;
          if ((await removedBuiltins({ fresh: true })).has(key)) return res.status(404).json({ status: 'error', message: 'List not found — refresh the page and try again.' });
          const usingB = (await loadForms({ includeArchived: true })).filter(f => (f.definition.detailFields || []).some(fl => fl.type === 'ref' && fl.ref === key && !fl.removed));
          if (usingB.length) return res.status(409).json({ status: 'error', message: `This list is used by ${usingB.map(f => '\"' + f.name + '\"').join(', ')}. Change that field in Form Builder first.` });
          const marker = lists.find(r => r.key === 'removed_' + key);
          if (marker) await updateRow('ReferenceLists', marker.id, { active: true });
          else await appendRow('ReferenceLists', { key: 'removed_' + key, name: key, active: true, created_by: admin.username });
          return res.status(200).json({ status: 'success' });
        }
        if (action === 'rename_list' && VALID_CATEGORIES.includes(req.body.key)) {   // a built-in list: only its display name changes — its key, values and the forms using it stay as they are
          const key = req.body.key;
          if ((await removedBuiltins({ fresh: true })).has(key)) return res.status(404).json({ status: 'error', message: 'List not found — refresh the page and try again.' });
          if (!name || name.length > 40) return res.status(400).json({ status: 'error', message: 'A list name must be 1–40 characters.' });
          const names = await builtinNames({ fresh: true });
          const others = VALID_CATEGORIES.filter(c => c !== key).map(c => names[c] || BUILTIN_DEFAULT_NAMES[c]);
          if (others.some(n => nn(n) === nn(name)) || activeLists.some(r => /^list_/.test(String(r.key || '')) && nn(r.name) === nn(name))) return res.status(409).json({ status: 'error', message: `A list called \"${name}\" already exists.` });
          const marker = lists.find(r => r.key === 'name_' + key);
          if (marker) await updateRow('ReferenceLists', marker.id, { name, active: true });
          else await appendRow('ReferenceLists', { key: 'name_' + key, name, active: true, created_by: admin.username });
          return res.status(200).json({ status: 'success', list: { key, name } });
        }
        const target = activeLists.find(r => r.key === req.body.key && /^list_/.test(r.key));
        if (!target) return res.status(404).json({ status: 'error', message: 'List not found — refresh the page and try again.' });
        if (action === 'rename_list') {
          if (!name || name.length > 40) return res.status(400).json({ status: 'error', message: 'A list name must be 1–40 characters.' });
          if (clash(target.key)) return res.status(409).json({ status: 'error', message: `A list called "${name}" already exists.` });
          await updateRow('ReferenceLists', target.id, { name });
          return res.status(200).json({ status: 'success', list: { key: target.key, name } });
        }
        // delete_list — never while a form still points at it, so no form is left with an empty dropdown
        const using = (await loadForms({ includeArchived: true })).filter(f => (f.definition.detailFields || []).some(fl => fl.type === 'ref' && fl.ref === target.key && !fl.removed));
        if (using.length) return res.status(409).json({ status: 'error', message: `This list is used by ${using.map(f => '"' + f.name + '"').join(', ')}. Change that field in Form Builder first.` });
        await updateRow('ReferenceLists', target.id, { active: false });
        return res.status(200).json({ status: 'success' });
      } catch (err) {
        console.error('[POST /api/reference lists]', err.message);
        return res.status(500).json({ status: 'error', message: err.message });
      }
    }

    const custom = await loadCustomLists({ fresh: true });
    if (!categoriesOf(custom, await removedBuiltins({ fresh: true })).includes(category)) return res.status(400).json({ status: 'error', message: 'Invalid category.' });

    try {
      /* ── add many ── */
      if (action === 'bulk') {
        const raw = Array.isArray(req.body.values) ? req.body.values : [];
        if (!raw.length) return res.status(400).json({ status: 'error', message: 'No values provided.' });
        if (raw.length > 1000) return res.status(400).json({ status: 'error', message: 'Please add at most 1000 values at a time.' });
        const rows = await readTable('ReferenceData', { fresh: true });
        const byKey = new Map(rows.filter(r => r.category === category).map(r => [nn(r.value), r]));
        const seen = new Set();
        const toAdd = [], toRevive = [];
        let skipped = 0, invalid = 0;
        for (const v0 of raw) {
          const v = cleanValue(v0);
          if (!v) continue;
          if (v.length > 100) { invalid++; continue; }
          const k = nn(v);
          if (seen.has(k)) { skipped++; continue; }
          seen.add(k);
          const existing = byKey.get(k);
          if (existing && isActive(existing)) { skipped++; continue; }
          if (existing) toRevive.push({ matchValue: existing.id, updates: { active: true, value: v } });
          else toAdd.push({ category, value: v, active: true });
        }
        if (toAdd.length) await appendRows('ReferenceData', toAdd);
        if (toRevive.length) await updateRows('ReferenceData', toRevive);
        return res.status(200).json({ status: 'success', added: toAdd.length, restored: toRevive.length, skipped, invalid });
      }

      /* ── merge duplicates ── */
      if (action === 'merge') {
        const { keep_id, remove_ids, update_records } = req.body;
        const ids = (Array.isArray(remove_ids) ? remove_ids : []).map(String).filter(id => id !== String(keep_id));
        if (!keep_id || !ids.length) return res.status(400).json({ status: 'error', message: 'Choose the value to keep and at least one to merge into it.' });
        const rows = await readTable('ReferenceData', { fresh: true });
        const keep = rows.find(r => String(r.id) === String(keep_id) && r.category === category && isActive(r));
        const gone = rows.filter(r => ids.includes(String(r.id)) && r.category === category && isActive(r));
        if (!keep || gone.length !== ids.length) return res.status(404).json({ status: 'error', message: 'One of the items was not found — refresh the page and try again.' });
        await updateRows('ReferenceData', gone.map(r => ({ matchValue: r.id, updates: { active: false } })));
        let updated = {};
        if (update_records) updated = await rewriteRecords(category, new Set(gone.map(r => nn(r.value))), keep.value);
        return res.status(200).json({ status: 'success', merged: gone.length, kept: keep.value, records_updated: sumCounts(updated), detail: updated });
      }

      /* ── remove several values at once (the same soft removal as removing one: they can be brought back from "Show removed") ── */
      if (action === 'remove_many') {
        const ids = [...new Set((Array.isArray(req.body.ids) ? req.body.ids : []).map(String))];
        if (!ids.length) return res.status(400).json({ status: 'error', message: 'Choose at least one value to remove.' });
        if (ids.length > 1000) return res.status(400).json({ status: 'error', message: 'Please remove at most 1000 values at a time.' });
        const rows = await readTable('ReferenceData', { fresh: true });
        const gone = rows.filter(r => ids.includes(String(r.id)) && r.category === category && isActive(r));
        if (gone.length !== ids.length) return res.status(404).json({ status: 'error', message: 'One of the items was not found — refresh the page and try again.' });
        await updateRows('ReferenceData', gone.map(r => ({ matchValue: r.id, updates: { active: false } })));
        return res.status(200).json({ status: 'success', removed: gone.length });
      }

      /* ── make audits that use another spelling match a listed value ── */
      if (action === 'fix_unlisted') {
        const from = cleanValue(req.body.from);
        const to = (await readTable('ReferenceData', { fresh: true })).find(r => String(r.id) === String(req.body.to_id) && r.category === category && isActive(r));
        if (!from || !to) return res.status(400).json({ status: 'error', message: 'Choose the value to fix and a listed value to use instead.' });
        const updated = await rewriteRecords(category, new Set([nn(from)]), to.value);
        return res.status(200).json({ status: 'success', records_updated: sumCounts(updated), detail: updated, now: to.value });
      }

      /* ── add one (default) ── */
      const clean = cleanValue(req.body.value);
      if (!clean || clean.length > 100) return res.status(400).json({ status: 'error', message: 'Value must be 1–100 characters.' });
      const rows = await readTable('ReferenceData', { fresh: true });
      const existing = rows.find(r => r.category === category && nn(r.value) === nn(clean));
      if (existing) {
        if (isActive(existing)) return res.status(409).json({ status: 'error', message: `"${existing.value}" is already in this list.` });
        const revived = await updateRow('ReferenceData', existing.id, { active: true, value: clean });
        return res.status(200).json({ status: 'success', item: { id: revived.id, category, value: clean }, restored: true });
      }
      const color = cleanColor(req.body.color);
      if (color === null) return res.status(400).json({ status: 'error', message: 'Color must look like #1e88e5 (or be left empty for none).' });
      const [row] = await appendRows('ReferenceData', [{ category, value: clean, active: true, ...(color ? { color } : {}) }]);
      return res.status(200).json({ status: 'success', item: { id: row.id, category, value: clean, ...(color ? { color } : {}) } });
    } catch (err) {
      console.error('[POST /api/reference]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  if (req.method === 'PATCH') {
    const { id, value, restore, update_records } = req.body || {};
    if (!id) return res.status(400).json({ status: 'error', message: 'id is required.' });
    try {
      const rows = await readTable('ReferenceData', { fresh: true });
      if (sub) { const hit = rows.find(r => String(r.id) === String(id)); if (!hit || !myCats.has(hit.category)) return outside(); }

      /* restore a removed value */
      if (restore) {
        const row = rows.find(r => String(r.id) === String(id) && !isActive(r));
        if (!row) return res.status(404).json({ status: 'error', message: 'Removed item not found.' });
        const dup = rows.find(r => r.category === row.category && isActive(r) && nn(r.value) === nn(row.value));
        if (dup) return res.status(409).json({ status: 'error', message: `"${dup.value}" is already in the list.` });
        const back = await updateRow('ReferenceData', id, { active: true });
        return res.status(200).json({ status: 'success', item: { id: back.id, category: back.category, value: back.value } });
      }

      /* set / clear the item's colour (no rename involved) */
      if (req.body.color !== undefined && value === undefined) {
        const color = cleanColor(req.body.color);
        if (color === null) return res.status(400).json({ status: 'error', message: 'Color must look like #1e88e5 (or be left empty for none).' });
        const row = rows.find(r => String(r.id) === String(id) && isActive(r));
        if (!row) return res.status(404).json({ status: 'error', message: 'Item not found.' });
        const updated = await updateRow('ReferenceData', id, { color });
        req.activity = { target: `${row.value} — ${color ? 'color ' + color : 'color removed'}` };   // for the Activity Log
        return res.status(200).json({ status: 'success', item: { id: updated.id, category: updated.category, value: updated.value, color } });
      }

      /* rename (optionally everywhere) */
      const clean = cleanValue(value);
      if (!clean || clean.length > 100) return res.status(400).json({ status: 'error', message: 'Value must be 1–100 characters.' });
      const row = rows.find(r => String(r.id) === String(id) && isActive(r));
      if (!row) return res.status(404).json({ status: 'error', message: 'Item not found.' });
      const dup = rows.find(r => r.category === row.category && isActive(r) && nn(r.value) === nn(clean) && String(r.id) !== String(id));
      if (dup) return res.status(409).json({ status: 'error', message: `"${dup.value}" already exists in this list — use Merge to combine them.` });

      const oldValue = row.value;
      const updated = await updateRow('ReferenceData', id, { value: clean });
      let changed = {};
      if (update_records && String(oldValue).trim() !== clean) changed = await rewriteRecords(row.category, new Set([nn(oldValue)]), clean);
      return res.status(200).json({ status: 'success', item: { id: updated.id, category: updated.category, value: updated.value }, records_updated: sumCounts(changed), detail: changed });
    } catch (e) {
      return res.status(500).json({ status: 'error', message: e.message });
    }
  }

  if (req.method === 'DELETE') {
    const id = req.query.id;
    if (!id) return res.status(400).json({ status: 'error', message: 'ID is required.' });
    try {
      if (sub) { const hit = (await readTable('ReferenceData', { fresh: true })).find(r => String(r.id) === String(id)); if (!hit || !myCats.has(hit.category)) return outside(); }
      const updated = await updateRow('ReferenceData', id, { active: false });
      if (!updated) return res.status(404).json({ status: 'error', message: 'Item not found.' });
      req.activity = { target: updated.value };   // for the Activity Log
      return res.status(200).json({ status: 'success', message: 'Item removed.' });
    } catch (err) {
      console.error('[DELETE /api/reference]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  return res.status(405).json({ status: 'error', message: 'Method not allowed' });
}

export { nn, tokKey, findDuplicates };

export default withActivityLog('reference', handler);
