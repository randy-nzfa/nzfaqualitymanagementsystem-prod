/**
 * Form Builder API  (one serverless function — Vercel's free plan allows 12 and the app already uses 11)
 *
 * ── FORM DEFINITIONS ───────────────────────────────────────────────────────────────────────────
 * GET    /api/forms                      → active forms with their definitions            (any approved user)
 * GET    /api/forms?all=1                → admin: also deleted forms + record counts
 * GET    /api/forms?id=X                 → one form                                       (any approved user)
 * POST   /api/forms                      → create  { name, definition? | from: formId }   (admin)
 * PUT    /api/forms                      → update  { id, version, name, definition }      (admin)
 *                                          restore { id, restore: true, name? }           (admin)
 * DELETE /api/forms?id=X                 → delete = hide everywhere, keep every record    (admin)
 * DELETE /api/forms?id=X&permanent=1&confirm=<form name>
 *                                        → erase an admin-created form AND all its records; the form must be
 *                                          deleted first and its exact name typed as confirmation (admin)
 *
 * ── RECORDS OF ADMIN-CREATED FORMS (PSA / Adviser keep using /api/audits and /api/adviser-audits) ──
 * GET    /api/forms?records=1&form=X              → all records            (admin / auditor / viewer L2)
 * GET    /api/forms?records=1&form=X&mine=1       → the Associate's own records (matched by complete name)
 * POST   /api/forms?records=1&form=X              → create                 (admin / auditor)
 * PUT    /api/forms?records=1&form=X              → update, body.id        (admin / auditor)
 * DELETE /api/forms?records=1&form=X&id=N         → soft delete → recycle bin
 * GET/PUT/DELETE …&bin=1[&id=N]                   → list / restore / permanently delete from the recycle bin
 * GET    /api/forms?mine_types=1                  → ids of admin-created forms that contain records for the
 *                                                   logged-in Associate (decides which tabs "My Stats" shows)
 *
 * ── AUDIT CHECKLIST OF ADMIN-CREATED FORMS (PSA / Adviser keep /api/audit-checklist and /api/adviser-audit-checklist) ──
 * ── FORM FROM A FILE (admin) ──
 * POST   /api/forms?import=1                      → body { grid, fileName?, sheetName?, options? } — reads an audit form somebody already has
 *                                                    (the browser turns an Excel / CSV file or pasted text into `grid`, rows of cells) and fits it to the
 *                                                    Form Builder. Saves NOTHING: returns { model, definition, error? } (see _formimport.js). The form is
 *                                                    created afterwards with the normal POST { name, definition, imported_from? }.
 *
 * GET    /api/forms?checklist=1&form=X             → { items, batches }; also flips items to audited when a saved
 *                                                    record has the same reference number   (admin / auditor)
 * POST   /api/forms?checklist=1&form=X             → add rows from an uploaded file          (admin / auditor)
 *                                                    body: { rows, columns?, source_file?, batch_id?, total_rows? }
 *                                                    `columns` = the file's headings in the order the user ARRANGED
 *                                                    them: column 1 fills the form's 1st field, column 2 the 2nd …
 *                                                    (see checklistSlots in _forms.js). Large files go up in chunks;
 *                                                    later chunks pass back the batch_id.
 * DELETE /api/forms?checklist=1&form=X&id=N        → remove one item; body { ids: [...] } removes several
 *
 * Record body: { id?, fields: { <fieldKey>: value }, answers: { <criterionId>: '1'|'0'|'N/A' },
 *                comments, missedActions }.  The score is always recomputed here from the answers.
 */

import { withActivityLog } from './_activity.js';
import { readTable, appendRow, appendRows, updateRow, updateRows, deleteRow, deleteRows, deleteTab, unregisterDynamicSchema, normAlnum } from './_db.js';
import { verifySessionLive, verifyAdmin, verifyRole, sameName } from './_auth.js';
import { accessFor, auditorMayUse } from './_roles.js';
import { featureOk, isSubAdmin, adminCan, adminMayUseForm } from './_admin.js';
import { ensureBootstrap } from './_bootstrap.js';
import { featureBlocked } from './_features.js';
import { analyzeGrid } from './_formimport.js';
import {
  loadForms, getForm, publicForm, sanitizeDefinition, validName, tabNameFor, newFormId,
  starterDefinition, duplicateDefinition, customRecordShape, scoreAnswers, activeSections, parseJson,
  computeDateFields, validateMissed, checkFieldValue, mergeAnswers, mergeItemComments, BUILTIN_IDS, checklistSlots, activeCustomListKeys, INACTIVE_MESSAGE
} from './_forms.js';

const fail = (res, code, message) => res.status(code).json({ status: 'error', message });
const clean = v => (v === null || v === undefined ? '' : String(v).trim());
const sameText = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();

  try { await ensureBootstrap(); }
  catch (err) { return fail(res, 500, 'Server storage is not configured yet: ' + err.message); }

  try {
    if (req.query.records) {
      if (req.query.bin ? await featureBlocked(req, res, 'recycle_bin') : (req.method === 'POST' && await featureBlocked(req, res, 'submit_audit'))) return;
      return await recordsRoute(req, res);
    }
    if (req.query.mine_types) return await mineTypesRoute(req, res);
    if (req.query.checklist) {
      if (await featureBlocked(req, res, 'audit_checklists')) return;
      return await checklistRoute(req, res);
    }
    if (req.method !== 'GET' && await featureBlocked(req, res, 'form_builder')) return;   // everything that changes forms
    return await definitionsRoute(req, res);
  } catch (err) {
    console.error('[/api/forms]', err.message);
    return fail(res, 500, err.message);
  }
}

/* ═══════════════════════════ FORM DEFINITIONS ═══════════════════════════ */

async function countRecords(form) {
  try {
    const rows = await readTable(form.storage_tab);
    const live = rows.filter(r => !r.deleted_at).length;
    return { record_count: live, bin_count: rows.length - live };
  } catch { return { record_count: 0, bin_count: 0 }; }
}

async function definitionsRoute(req, res) {
  /* ── reads: any approved user ── */
  if (req.method === 'GET') {
    const session = await verifySessionLive(req, res);
    if (!session) return;
    const isAdmin = session.role === 'admin';
    const isSub = isSubAdmin(session);                            // an Operations Administrator: only its own departments' forms, never the deleted ones
    const adminView = isAdmin && (!isSub || adminCan(session, 'forms'));

    if (req.query.id) {
      const form = await getForm(req.query.id, { includeArchived: isAdmin && !isSub, fresh: isAdmin });
      if (!form || !auditorMayUse(session, form.id)) return fail(res, 404, 'Form not found.');
      return res.status(200).json({ status: 'success', form: publicForm(form, { admin: adminView }) });
    }

    const wantAll = adminView && req.query.all;
    const forms = (await loadForms({ fresh: isAdmin })).filter(f => (wantAll && !isSub ? true : f.status === 'active') && auditorMayUse(session, f.id));   // an auditor / Operations Administrator only sees the forms assigned to them
    const out = [];
    for (const f of forms) {
      const p = publicForm(f, { admin: adminView });
      if (wantAll) Object.assign(p, await countRecords(f));
      out.push(p);
    }
    return res.status(200).json({ status: 'success', forms: out });
  }

  /* ── everything below changes forms: admin only ── */
  const admin = await verifyAdmin(req, res, 'forms');
  if (!admin) return;
  // An Operations Administrator may edit the settings of (and switch on / off) its own departments' forms — it cannot create, copy, delete,
  // restore or erase forms, and cannot touch a form outside its departments.
  if (isSubAdmin(admin) && (req.method !== 'PUT' || (req.body || {}).restore || !adminMayUseForm(admin, String((req.body || {}).id)))) {
    return fail(res, 403, 'Your admin access covers editing the forms of your own departments only.');
  }

  /* READ A FORM FROM A FILE — analysis only, nothing is saved */
  if (req.method === 'POST' && req.query.import) {
    const body = req.body || {};
    if (!Array.isArray(body.grid)) return fail(res, 400, 'The file content is missing.');
    const result = analyzeGrid(body.grid, { fileName: clean(body.fileName).slice(0, 120), sheetName: clean(body.sheetName).slice(0, 60), options: body.options, customLists: await activeCustomListKeys() });
    return res.status(200).json({ status: 'success', ...result });
  }

  /* CREATE */
  if (req.method === 'POST') {
    const body = req.body || {};
    const nm = validName(body.name);
    if (nm.error) return fail(res, 400, nm.error);

    const forms = await loadForms({ fresh: true });
    if (forms.some(f => f.status === 'active' && sameText(f.name, nm.name))) return fail(res, 409, `A form called "${nm.name}" already exists.`);

    let input;
    if (body.from) {
      const src = forms.find(f => String(f.id) === String(body.from));
      if (!src) return fail(res, 404, 'The form to copy was not found.');
      input = duplicateDefinition(src.definition, src.id);
    } else input = body.definition || starterDefinition();

    const sane = sanitizeDefinition(input, { base: starterDefinition(), retire: false, customLists: await activeCustomListKeys() });
    if (sane.error) return fail(res, 400, sane.error);

    const now = new Date().toISOString();
    const tab = tabNameFor(nm.name, forms.map(f => f.storage_tab));
    const id = newFormId();
    await appendRow('AuditForms', {
      id, created_at: now, updated_at: now, name: nm.name, kind: 'custom', storage_tab: tab, status: 'active',
      sort_order: Math.max(0, ...forms.map(f => f.sort_order)) + 1, version: 1,
      definition: JSON.stringify(sane.definition), created_by: admin.username
    });
    const created = (await loadForms({ fresh: true })).find(f => f.id === id); // also registers + creates the new tab
    return res.status(200).json({ status: 'success', form: publicForm(created, { admin: true }) });
  }

  /* UPDATE / RESTORE */
  if (req.method === 'PUT') {
    const body = req.body || {};
    if (!body.id) return fail(res, 400, 'id required.');
    const forms = await loadForms({ fresh: true });
    const form = forms.find(f => String(f.id) === String(body.id));
    if (!form) return fail(res, 404, 'Form not found.');

    if (body.restore) {
      if (form.status !== 'archived') return fail(res, 400, 'This form is not deleted.');
      let name = form.name;
      if (body.name) { const nm = validName(body.name); if (nm.error) return fail(res, 400, nm.error); name = nm.name; }
      if (forms.some(f => f.id !== form.id && f.status === 'active' && sameText(f.name, name))) {
        return fail(res, 409, `Another form is already called "${name}". Enter a different name to restore this one.`);
      }
      await updateRow('AuditForms', form.id, { status: 'active', archived_at: '', name, updated_at: new Date().toISOString() });
      const back = (await loadForms({ fresh: true })).find(f => f.id === form.id);
      return res.status(200).json({ status: 'success', form: publicForm(back, { admin: true }) });
    }

    if (form.status === 'archived') return fail(res, 400, 'Restore this form before editing it.');

    // Active switch only (the toggle on the forms list): no definition, no version change
    if (body.definition === undefined && body.active !== undefined) {
      await updateRow('AuditForms', form.id, { submit_active: body.active === false || body.active === 'false' ? 'FALSE' : 'TRUE', updated_at: new Date().toISOString() });
      const toggled = (await loadForms({ fresh: true })).find(f => f.id === form.id);
      return res.status(200).json({ status: 'success', form: publicForm(toggled, { admin: true }) });
    }
    if (body.version !== undefined && Number(body.version) !== form.version) {
      return fail(res, 409, 'This form was changed by someone else since you opened it. Reload it to see their changes.');
    }
    const nm = validName(body.name ?? form.name);
    if (nm.error) return fail(res, 400, nm.error);
    if (forms.some(f => f.id !== form.id && f.status === 'active' && sameText(f.name, nm.name))) return fail(res, 409, `A form called "${nm.name}" already exists.`);

    const sane = sanitizeDefinition(body.definition, { base: form.definition, builtinId: form.kind === 'builtin' ? form.id : null, customLists: await activeCustomListKeys() });
    if (sane.error) return fail(res, 400, sane.error);

    await updateRow('AuditForms', form.id, {
      name: nm.name, definition: JSON.stringify(sane.definition), version: form.version + 1, updated_at: new Date().toISOString(),
      ...(body.active !== undefined ? { submit_active: body.active === false || body.active === 'false' ? 'FALSE' : 'TRUE' } : {})
    });
    const saved = (await loadForms({ fresh: true })).find(f => f.id === form.id);
    return res.status(200).json({ status: 'success', form: publicForm(saved, { admin: true }) });
  }

  /* DELETE (hide) / DELETE PERMANENTLY */
  if (req.method === 'DELETE') {
    const id = req.query.id;
    if (!id) return fail(res, 400, 'id required.');
    const forms = await loadForms({ fresh: true });
    const form = forms.find(f => String(f.id) === String(id));
    if (!form) return fail(res, 404, 'Form not found.');

    if (req.query.permanent) {
      if (form.kind !== 'custom' || BUILTIN_IDS.includes(form.id)) return fail(res, 400, 'The built-in PSA and Adviser forms can be hidden but never erased.');
      if (form.status !== 'archived') return fail(res, 400, 'Delete the form first, then erase it from the Deleted forms list.');
      if (clean(req.query.confirm) !== form.name) return fail(res, 400, 'Type the form name exactly to confirm.');
      await deleteTab(form.storage_tab);
      await deleteRow('AuditForms', form.id);
      unregisterDynamicSchema(form.storage_tab);
      return res.status(200).json({ status: 'success' });
    }

    if (form.status === 'archived') return res.status(200).json({ status: 'success' });
    await updateRow('AuditForms', form.id, { status: 'archived', archived_at: new Date().toISOString(), updated_at: new Date().toISOString() });
    return res.status(200).json({ status: 'success' });
  }

  return fail(res, 405, 'Method not allowed');
}

/* ═══════════════════════ RECORDS OF ADMIN-CREATED FORMS ═══════════════════════ */

const byNewest = (a, b) => new Date(b.created_at) - new Date(a.created_at);

/** Validates + assembles the sheet row for a record. Returns { error } or { row }. */
function buildRow(form, body, existing) {
  const def = form.definition;
  const incoming = body.fields && typeof body.fields === 'object' ? body.fields : {};
  const details = existing ? parseJson(existing.details, {}) : {};
  const cols = {};

  for (const f of def.detailFields.filter(x => !x.removed)) {
    const err = checkFieldValue(f, incoming[f.key]);
    if (err) return { error: err };
    const v = clean(incoming[f.key]);
    if (f.col) cols[f.col] = v; else details[f.key] = v;
  }
  if (!cols.date_of_assessment) return { error: 'Date of Assessment is required.' };
  if (!cols.auditor) return { error: 'Auditor is required.' };

  // Comments written under individual criteria live in the details JSON (`_item_comments`)
  const ic = mergeItemComments(def, body.itemComments, details._item_comments);
  if (ic.error) return { error: ic.error };
  if (Object.keys(ic.comments).length) details._item_comments = ic.comments; else delete details._item_comments;

  // Answers: keep retired criteria's old answers, validate the new ones
  const merged = mergeAnswers(def, body.answers, existing ? parseJson(existing.answers, {}) : {});
  if (merged.error) return { error: merged.error };
  const answers = merged.answers;
  const { score, sectionScores } = scoreAnswers(def, answers);

  const comments = clean(body.comments);
  if (comments.length > 2000) return { error: 'Comments cannot exceed 2000 characters.' };
  let missed = 'None';
  if ((def.missedActions || {}).enabled !== false) {
    const bad = validateMissed(form, body.missedActions, existing && existing.missed_actions);
    if (bad) return { error: bad };
    missed = clean(body.missedActions) || 'None';
  }

  const { year, monthName, weekOfYear, weekOfMonth } = computeDateFields(cols.date_of_assessment);
  const valueOf = key => { const f = def.detailFields.find(x => x.key === key); return !key || !f ? '' : (f.col ? cols[f.col] : details[key]) || ''; };
  return {
    row: {
      form_id: form.id, date_of_assessment: cols.date_of_assessment, auditor: cols.auditor,
      person_name: valueOf(def.personKey), identifier: valueOf(def.identifierKey),
      score, comments: comments || 'No comment recorded.', missed_actions: missed,
      month_name: monthName, week_of_year: weekOfYear, week_of_month: weekOfMonth, year,
      details: JSON.stringify(details), answers: JSON.stringify(answers), section_scores: JSON.stringify(sectionScores),
      form_version: form.version
    }
  };
}

async function recordsRoute(req, res) {
  const session = await verifySessionLive(req, res);
  if (!session) return;

  const form = await getForm(req.query.form);
  if (!form) return fail(res, 404, 'This form no longer exists or has been deleted.');
  if (!auditorMayUse(session, form.id)) return fail(res, 403, 'You do not have access to this form.');
  if (form.kind !== 'custom') return fail(res, 400, 'PSA and Adviser audits use their own endpoints.');
  const tab = form.storage_tab;
  const isStaff = ['admin', 'auditor'].includes(session.role);
  const id = req.query.id;

  /* ── RECYCLE BIN ── */
  if (req.query.bin) {
    if (!isStaff) return fail(res, 403, 'Access denied.');
    if (!featureOk(session, res, 'records')) return;
    if (req.method === 'GET') {
      const rows = await readTable(tab, { fresh: true });
      const items = rows.filter(r => r.deleted_at).sort((a, b) => new Date(b.deleted_at) - new Date(a.deleted_at))
        .map(r => ({ id: r.id, person: r.person_name, policy_number: r.identifier, auditor: r.auditor, score: r.score, deleted_at: r.deleted_at, created_at: r.created_at }));
      return res.status(200).json({ status: 'success', items });
    }
    if (!id) return fail(res, 400, 'id required.');
    if (req.method === 'PUT') { await updateRow(tab, id, { deleted_at: '' }); return res.status(200).json({ status: 'success' }); }
    if (req.method === 'DELETE') { await deleteRow(tab, id); return res.status(200).json({ status: 'success' }); }
    return fail(res, 405, 'Method not allowed');
  }

  /* ── MY RECORDS (own-records access: Associate, or a role set to “own records only”) ── */
  if (req.query.mine) {
    if ((await accessFor(session, form.id)) !== 'own') return fail(res, 403, 'Access denied.');
    const rows = await readTable(tab);
    const mine = rows.filter(r => !r.deleted_at && sameName(r.person_name, session.linked_name)).sort(byNewest).map(r => customRecordShape(form, r));
    return res.status(200).json({ status: 'success', data: mine });
  }

  /* ── LIST ── */
  if (req.method === 'GET') {
    if (!featureOk(session, res, 'records')) return;
    if ((await accessFor(session, form.id)) !== 'all') return fail(res, 403, 'Access denied.');
    const rows = await readTable(tab, { fresh: true });
    return res.status(200).json({ status: 'success', data: rows.filter(r => !r.deleted_at).sort(byNewest).map(r => customRecordShape(form, r)) });
  }

  if (!isStaff) return fail(res, 403, 'You do not have permission to modify audit records.');
  if (!featureOk(session, res, req.method === 'POST' ? 'submit' : 'records')) return;

  /* ── CREATE / UPDATE ── */
  if (req.method === 'POST' || req.method === 'PUT') {
    const body = req.body || {};
    let existing = null;
    if (req.method === 'PUT') {
      if (!body.id) return fail(res, 400, 'Valid record ID required for update.');
      existing = (await readTable(tab, { fresh: true })).find(r => String(r.id) === String(body.id));
      if (!existing) return fail(res, 404, 'Record not found.');
    }
    const built = buildRow(form, body, existing);
    if (built.error) return fail(res, 400, built.error);

    if (existing) {
      const updated = await updateRow(tab, existing.id, built.row);
      return res.status(200).json({ status: 'success', record: customRecordShape(form, updated), action: 'updated' });
    }
    if (form.active === false) return fail(res, 409, INACTIVE_MESSAGE(form.name));   // new audits only — existing ones can still be edited
    const created = await appendRow(tab, { ...built.row, deleted_at: '' });
    await markChecklistAuditedFor(form, built.row.identifier, built.row.date_of_assessment);
    return res.status(200).json({ status: 'success', record: customRecordShape(form, created), action: 'created' });
  }

  /* ── SOFT DELETE ── */
  if (req.method === 'DELETE') {
    if (!id) return fail(res, 400, 'id required.');
    const updated = await updateRow(tab, id, { deleted_at: new Date().toISOString() });
    if (!updated) return fail(res, 404, 'Record not found.');
    return res.status(200).json({ status: 'success' });
  }

  return fail(res, 405, 'Method not allowed');
}

/* ───────── which admin-created forms hold records for this Associate ───────── */
async function mineTypesRoute(req, res) {
  const session = await verifySessionLive(req, res);
  if (!session) return;
  const forms = (await loadForms()).filter(f => f.kind === 'custom' && f.status === 'active' && f.definition.personKey);
  const ids = [];
  for (const f of forms) {
    if ((await accessFor(session, f.id)) !== 'own') continue;
    const rows = await readTable(f.storage_tab);
    if (rows.some(r => !r.deleted_at && sameName(r.person_name, session.linked_name))) ids.push(f.id);
  }
  return res.status(200).json({ status: 'success', forms: ids });
}


/* ═══════════════ AUDIT CHECKLIST OF ADMIN-CREATED FORMS ═══════════════ */

const RAW_DATA_MAX = 45000; // kept well under the old 50,000-character limit
function packRawValues(values) {
  let json = JSON.stringify(values);
  if (json.length <= RAW_DATA_MAX) return json;
  json = JSON.stringify(values.map(v => (String(v).length > 300 ? String(v).slice(0, 300) + '…' : v)));
  return json.length <= RAW_DATA_MAX ? json : JSON.stringify(values.map(v => String(v).slice(0, 60)));
}
const MIN_MATCH_LEN = 4; // shorter reference numbers are too ambiguous to match as a substring

/** Marks pending checklist items as audited when a saved record of the form carries the same reference number. */
async function reconcileFormChecklist(form, items) {
  const pending = items.filter(it => !it.audited && normAlnum(it.item_key).length >= MIN_MATCH_LEN);
  if (!pending.length) return items;
  let rows;
  try { rows = await readTable(form.storage_tab); }
  catch (err) { console.error('[forms checklist] could not read records:', err.message); return items; }
  const candidates = [];
  for (const r of rows) {
    if (r.deleted_at) continue;
    const key = normAlnum(r.identifier);
    if (key.length >= MIN_MATCH_LEN) candidates.push({ key, date: r.date_of_assessment || r.created_at });
  }
  const hits = [];
  for (const it of pending) {
    const k = normAlnum(it.item_key);
    const m = candidates.find(c => k.includes(c.key) || c.key.includes(k));
    if (m) hits.push({ it, date: m.date });
  }
  if (!hits.length) return items;
  try {
    await updateRows('FormChecklist', hits.map(h => ({ matchValue: h.it.id, updates: { audited: true, audited_date: h.date } })));
    for (const h of hits) { h.it.audited = true; h.it.audited_date = h.date; }
  } catch (err) { console.error('[forms checklist] reconcile failed:', err.message); }
  return items;
}

/** Called right after a record is saved, so the checklist shows "Audited" without waiting for the next page load. */
async function markChecklistAuditedFor(form, identifier, date) {
  const k = normAlnum(identifier);
  if (k.length < MIN_MATCH_LEN) return;
  try {
    const items = (await readTable('FormChecklist', { fresh: true })).filter(it => String(it.form_id) === String(form.id) && !it.audited);
    const hits = items.filter(it => { const ik = normAlnum(it.item_key); return ik.length >= MIN_MATCH_LEN && (ik.includes(k) || k.includes(ik)); });
    if (hits.length) await updateRows('FormChecklist', hits.map(it => ({ matchValue: it.id, updates: { audited: true, audited_date: date } })));
  } catch (err) { console.error('[forms checklist] mark audited failed:', err.message); }
}

async function checklistRoute(req, res) {
  const session = await verifyRole(req, res, ['admin', 'auditor']);
  if (!session) return;
  const form = await getForm(req.query.form);
  if (!form) return fail(res, 404, 'This form no longer exists or has been deleted.');
  if (!auditorMayUse(session, form.id)) return fail(res, 403, 'You do not have access to this form.');
  if (form.kind !== 'custom') return fail(res, 400, 'PSA and Adviser audits use their own checklist endpoints.');
  if (!featureOk(session, res, 'submit')) return;   // the checklist belongs to the Submit Audit page
  const formId = String(form.id);

  /* ── LIST ── */
  if (req.method === 'GET') {
    let rows = (await readTable('FormChecklist', { fresh: true })).filter(r => String(r.form_id) === formId);
    rows = await reconcileFormChecklist(form, rows);
    rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const used = new Set(rows.map(r => String(r.batch_id)));
    const batches = (await readTable('FormChecklistBatches', { fresh: true }))
      .filter(b => String(b.form_id) === formId && used.has(String(b.id)))
      .map(b => ({
        id: String(b.id), created_at: b.created_at, source_file: b.source_file,
        columns: parseJson(b.columns, []), slots: parseJson(b.slots, [])
      }));
    const items = rows.map(r => ({
      id: r.id, created_at: r.created_at, batch_id: String(r.batch_id), audited: r.audited === true || r.audited === 'TRUE' || r.audited === 'true',
      audited_date: r.audited_date, item_key: r.item_key, values: parseJson(r.raw_data, null)
    }));
    return res.status(200).json({ status: 'success', items, batches });
  }

  /* ── UPLOAD ── */
  if (req.method === 'POST') {
    const { rows, columns, source_file, batch_id, total_rows } = req.body || {};
    if (!Array.isArray(rows) || !rows.length) return fail(res, 400, 'No rows provided.');

    let batchId = batch_id ? String(batch_id) : null;
    let headers, keyColumn = '';
    if (batchId) {
      const b = (await readTable('FormChecklistBatches', { fresh: true })).find(x => String(x.id) === batchId && String(x.form_id) === formId);
      if (!b) return fail(res, 400, 'Upload batch not found — please upload the file again.');
      headers = parseJson(b.columns, []); keyColumn = b.key_column || '';
    } else {
      headers = (Array.isArray(columns) && columns.length ? columns : Object.keys(rows[0] || {})).map(c => String(c)).filter(c => c !== '');
      if (!headers.length) return fail(res, 400, 'The file has no columns.');
      const slots = checklistSlots(form.definition);
      const idSlot = slots.findIndex(f => f.key === form.definition.identifierKey);
      keyColumn = idSlot >= 0 && headers[idSlot] !== undefined ? headers[idSlot] : '';
      const batch = await appendRow('FormChecklistBatches', {
        form_id: formId, uploaded_by: session.username, source_file: String(source_file || '').slice(0, 200),
        columns: JSON.stringify(headers), slots: JSON.stringify(slots.map(f => f.key)), key_column: keyColumn,
        row_count: Number(total_rows) || rows.length
      });
      batchId = String(batch.id);
    }

    const items = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const values = headers.map(h => String(row[h] ?? '').trim());
      if (!values.some(v => v !== '')) continue;
      items.push({
        form_id: formId, batch_id: batchId, uploaded_by: session.username, audited: false,
        item_key: keyColumn ? String(row[keyColumn] ?? '').trim() : '', raw_data: packRawValues(values)
      });
    }
    if (!items.length) return fail(res, 400, 'No usable rows found in the file.');
    await appendRows('FormChecklist', items);
    return res.status(200).json({ status: 'success', added: items.length, skipped: rows.length - items.length, batch_id: batchId });
  }

  /* ── DELETE ── */
  if (req.method === 'DELETE') {
    const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids : (req.query.id ? [req.query.id] : []);
    if (!ids.length) return fail(res, 400, 'id(s) required.');
    const mine = new Set((await readTable('FormChecklist', { fresh: true })).filter(r => String(r.form_id) === formId).map(r => String(r.id)));
    const allowed = ids.filter(i => mine.has(String(i)));
    if (!allowed.length) return fail(res, 404, 'Item(s) not found.');
    const deleted = await deleteRows('FormChecklist', allowed);
    try { // drop upload layouts no remaining row uses
      const left = new Set((await readTable('FormChecklist', { fresh: true })).map(r => String(r.batch_id)));
      const orphans = (await readTable('FormChecklistBatches', { fresh: true })).filter(b => !left.has(String(b.id))).map(b => b.id);
      if (orphans.length) await deleteRows('FormChecklistBatches', orphans);
    } catch (err) { console.error('[forms checklist] batch cleanup skipped:', err.message); }
    return res.status(200).json({ status: 'success', deleted });
  }

  return fail(res, 405, 'Method not allowed');
}

export default withActivityLog('forms', handler);
