/**
 * PSA Audits API
 *
 * GET    /api/audits                → list all PSA audit records (admin/auditor/viewer)
 * GET    /api/audits?mine=1         → the logged-in PSA's own records (role='psa')
 * POST   /api/audits                → create a new audit record (admin/auditor)
 * PUT    /api/audits                → update an existing record, body must include id (admin/auditor)
 * DELETE /api/audits?id=N           → soft-delete (moves to recycle bin) (admin/auditor)
 *
 * Recycle Bin:
 * GET    /api/audits?bin=1                → list soft-deleted records (admin/auditor)
 * PUT    /api/audits?bin=1&id=N           → restore
 * DELETE /api/audits?bin=1&id=N           → permanently delete
 *
 * Import of old records (environment administrator only — see api/_import.js):
 * POST   /api/audits?import=psa|adviser    → body { rows: [{ line, data: {…} }] }, ≤ 500 rows per request
 */

import { withActivityLog } from './_activity.js';
import { readTable, appendRow, updateRow, updateRows, deleteRow, normAlnum } from './_db.js';
import { verifySessionLive, sameName } from './_auth.js';
import { accessFor, auditorMayUse } from './_roles.js';
import { featureOk } from './_admin.js';
import { ensureBootstrap } from './_bootstrap.js';
import { featureBlocked } from './_features.js';
import { importRoute } from './_import.js';
import { getForm, isFormActive, formAvailability, INACTIVE_MESSAGE, rowAnswers, parseJson, buildBuiltinExtras } from './_forms.js';

// Below this length, a normalized Policy Number is too ambiguous to safely
// match as a substring inside an Activity Name (risk of false positives).
const MIN_MATCH_LEN = 4;

/**
 * Whenever a PSA audit is saved, check the AuditChecklist data for any item
 * whose Activity Name *contains* this audit's Policy Number (Audits!C). If
 * found, automatically flip that checklist item's `audited` flag on and
 * stamp it with the audit's Date of Assessment — this is what now drives the
 * checklist's "Audited" status instead of a manual checkbox.
 *
 * Activity Name usually carries extra prefix text the Policy Number field
 * doesn't (e.g. Activity Name "BIL MTAN PER-P1234564" vs. Policy Number
 * "PER-P1234564"), so this is a normalized *substring* match, not an exact
 * match: both sides are uppercased and stripped of everything but letters/
 * digits, then we check whether the Policy Number appears anywhere inside
 * the Activity Name. Writes every match in one batched updateRows() call
 * (usually just one match, but this stays fast even if several checklist
 * rows share the same policy number).
 * Never throws — a database hiccup here must not fail the actual audit save.
 */
async function autoMarkChecklistAudited(policyNumber, auditDate) {
  const target = normAlnum(policyNumber);
  if (!target || target.length < MIN_MATCH_LEN) return;
  try {
    const items = await readTable('AuditChecklist', { fresh: true });
    const matches = items.filter(it => normAlnum(it.activity_name).includes(target));
    if (!matches.length) return;
    await updateRows('AuditChecklist', matches.map(item => ({
      matchValue: item.id, updates: { audited: true, audited_date: auditDate || new Date().toISOString() }
    })));
  } catch (err) {
    console.error('[audits] auto-mark checklist item failed:', err.message);
  }
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

const REQUIRED_FIELDS = [
  'policyNumber', 'program', 'caseType', 'policyServiceAssociate',
  'dateOfAssessment', 'auditor', 'insurer'
];

function sanitize(val) { return val === null || val === undefined ? '' : String(val).trim(); }

// `needScore` is false when the browser sends Form-Builder answers: the score is then recomputed here.
function validate(body, needScore = true) {
  for (const field of needScore ? [...REQUIRED_FIELDS, 'score'] : REQUIRED_FIELDS) {
    if (body[field] === undefined || body[field] === null || body[field] === '') {
      return `Missing required field: ${field}`;
    }
  }
  if (body.comments && body.comments.length > 2000) return 'Comments cannot exceed 2000 characters.';
  if (!needScore) return null;
  const score = parseFloat(body.score);
  if (isNaN(score) || score < 0 || score > 100) return 'Score must be a number between 0 and 100.';
  return null;
}

function computeDateFields(dateStr) {
  const d = new Date(dateStr);
  const year = d.getFullYear();
  const monthName = MONTH_NAMES[d.getMonth()];
  const startOfYear = new Date(year, 0, 1);
  const dayOfYear = Math.floor((d - startOfYear) / 86400000);
  const weekOfYear = Math.ceil((dayOfYear + startOfYear.getDay() + 1) / 7);
  const firstOfMonth = new Date(year, d.getMonth(), 1);
  const weekOfMonth = Math.ceil((d.getDate() + firstOfMonth.getDay()) / 7);
  return { year, monthName, weekOfYear, weekOfMonth };
}

// Maps internal sheet field names to the PascalCase shape the frontend expects
// (kept identical to the original API responses so the UI logic barely changed).
function toApiShape(r, form) {
  const n = v => (v === '' || v === undefined ? null : Number(v)); // blank = category removed from the form
  return {
    id: r.id,
    Policy_Number: r.policy_number, Client_Name: r.client_name || '', Program: r.program, Case_Type: r.case_type,
    Policy_Service_Associate: r.policy_service_associate,
    Date_of_Assessment: r.date_of_assessment, Auditor: r.auditor, Insurer: r.insurer,
    Adhering_to_Timeframes: n(r.adhering_to_timeframes), Communication: n(r.communication),
    Accurate_Data_Entry: n(r.accurate_data_entry), Oversight_of_Process: n(r.oversight_of_process),
    CustomerClient_Outcome: n(r.customer_client_outcome), Score: Number(r.score),
    Comments: r.comments, Missed_Actions: r.missed_actions,
    Criteria_Answers: r.criteria_answers ? safeParse(r.criteria_answers) : null,
    Answers: form ? rowAnswers(form, r) : {}, Details: parseJson(r.details, {}), Form_Version: Number(r.form_version) || 1,
    created_at: r.created_at
  };
}
function safeParse(s) { try { return JSON.parse(s); } catch { return null; } }

async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    await ensureBootstrap();
  } catch (err) {
    return res.status(500).json({ status: 'error', message: 'Server storage is not configured yet: ' + err.message });
  }

  if (req.query.bin ? await featureBlocked(req, res, 'recycle_bin') : (req.method === 'POST' && !req.query.import && await featureBlocked(req, res, 'submit_audit'))) return;
  const session = await verifySessionLive(req, res);
  if (!session) return;
  if (req.query.import) return importRoute(req, res, session);   // admin upload of old PSA / Adviser audits (environment admin only)
  if (!auditorMayUse(session, 'psa')) return res.status(403).json({ status: 'error', message: 'You do not have access to this form.' });   // an auditor assigned to other forms only
  const form = await getForm('psa', { includeArchived: true });

  /* ── RECYCLE BIN ROUTES (?bin=1) ─────────────────────────── */
  if (req.query.bin) {
    if (!['admin', 'auditor'].includes(session.role)) return res.status(403).json({ status: 'error', message: 'Access denied.' });
    const id = req.query.id;
    if (!featureOk(session, res, 'records')) return;   // an Operations Administrator needs the Records feature

    if (req.method === 'GET') {
      try {
        const rows = await readTable('Audits', { fresh: true });
        const bin = rows.filter(r => r.deleted_at)
          .sort((a, b) => new Date(b.deleted_at) - new Date(a.deleted_at))
          .map(r => ({
            id: r.id, policy_service_associate: r.policy_service_associate, policy_number: r.policy_number,
            program: r.program, case_type: r.case_type, auditor: r.auditor, score: r.score,
            missed_actions: r.missed_actions, deleted_at: r.deleted_at, created_at: r.created_at
          }));
        return res.status(200).json({ status: 'success', items: bin });
      } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
    }

    if (req.method === 'PUT') {
      if (!id) return res.status(400).json({ status: 'error', message: 'id required.' });
      try {
        await updateRow('Audits', id, { deleted_at: '' });
        return res.status(200).json({ status: 'success' });
      } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
    }

    if (req.method === 'DELETE') {
      if (!id) return res.status(400).json({ status: 'error', message: 'id required.' });
      try {
        await deleteRow('Audits', id);
        return res.status(200).json({ status: 'success' });
      } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
    }
    return res.status(405).json({ status: 'error', message: 'Method not allowed' });
  }

  /* ── PORTAL SELF-VIEW (?mine=1, role=psa) ────────────────── */
  if (req.query.mine) {
    if ((await accessFor(session, 'psa')) !== 'own') return res.status(403).json({ status: 'error', message: 'Access denied.' });
    try {
      const rows = await readTable('Audits');
      const mine = rows.filter(r => !r.deleted_at && sameName(r.policy_service_associate, session.linked_name))
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
        .map(r => toApiShape(r, form));
      return res.status(200).json({ status: 'success', data: mine });
    } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
  }

  /* ── STANDARD LIST (admin/auditor/viewer) ────────────────── */
  if (req.method === 'GET') {
    if (!featureOk(session, res, 'records')) return;
    if ((await accessFor(session, 'psa')) !== 'all') return res.status(403).json({ status: 'error', message: 'Access denied.' });
    try {
      const rows = await readTable('Audits', { fresh: true });
      const data = rows.filter(r => !r.deleted_at)
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
        .map(r => toApiShape(r, form));
      return res.status(200).json({ status: 'success', data });
    } catch (err) {
      console.error('[GET /api/audits]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  // Everything below is a write — viewers, psa and adviser accounts are read-only here
  if (!['admin', 'auditor'].includes(session.role)) {
    return res.status(403).json({ status: 'error', message: 'You do not have permission to modify audit records.' });
  }
  if (!featureOk(session, res, req.method === 'POST' ? 'submit' : 'records')) return;   // new audit = Submit Audit; edit / delete = Records

  /* ── CREATE / UPDATE ──────────────────────────────────────── */
  if (req.method === 'POST' || req.method === 'PUT') {
    const body = req.body || {};
    const useBuilder = !!form && body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers);
    const validationError = validate(body, !useBuilder);
    if (validationError) return res.status(400).json({ status: 'error', message: validationError });
    if (!(await isFormActive('psa'))) return res.status(409).json({ status: 'error', message: 'The PSA Audit form has been deleted by an administrator.' });
    if (req.method === 'POST' && (await formAvailability('psa')) === 'inactive') return res.status(409).json({ status: 'error', message: INACTIVE_MESSAGE('PSA Audit') });

    const { year, monthName, weekOfYear, weekOfMonth } = computeDateFields(body.dateOfAssessment);

    const safe = {
      policy_number: sanitize(body.policyNumber), client_name: sanitize(body.clientName), program: sanitize(body.program), case_type: sanitize(body.caseType),
      policy_service_associate: sanitize(body.policyServiceAssociate), date_of_assessment: body.dateOfAssessment,
      auditor: sanitize(body.auditor), insurer: sanitize(body.insurer),
      comments: sanitize(body.comments) || 'No comment recorded.', missed_actions: sanitize(body.missedActions) || 'None',
      adhering_to_timeframes: parseFloat(body.adheringToTimeframes) || 100,
      communication: parseFloat(body.communication) || 100,
      accurate_data_entry: parseFloat(body.accurateDataEntry) || 100,
      oversight_of_process: parseFloat(body.oversightOfProcess) || 100,
      customer_client_outcome: parseFloat(body.customerClientOutcome) || 100,
      score: parseFloat(body.score) || 100,
      criteria_answers: Array.isArray(body.criteriaAnswers) ? JSON.stringify(body.criteriaAnswers) : '',
      month_name: monthName, week_of_year: weekOfYear, week_of_month: weekOfMonth, year
    };

    try {
      if (useBuilder) {
        // Form Builder path: score, section scores and legacy columns are recomputed from the answers
        const existing = req.method === 'PUT' && body.id ? (await readTable('Audits', { fresh: true })).find(r => String(r.id) === String(body.id)) : null;
        if (req.method === 'PUT' && !existing) return res.status(404).json({ status: 'error', message: 'Record not found.' });
        const x = buildBuiltinExtras(form, body, existing);
        if (x.error) return res.status(400).json({ status: 'error', message: x.error });
        Object.assign(safe, x.legacy, {
          score: x.score, missed_actions: x.missed, criteria_answers: '',
          answers: JSON.stringify(x.answers), section_scores: JSON.stringify(x.sectionScores),
          details: JSON.stringify(x.details), form_version: form.version
        });
      }
      if (req.method === 'PUT') {
        const id = body.id;
        if (!id) return res.status(400).json({ status: 'error', message: 'Valid record ID required for update.' });
        const updated = await updateRow('Audits', id, safe);
        if (!updated) return res.status(404).json({ status: 'error', message: 'Record not found.' });
        await autoMarkChecklistAudited(updated.policy_number, updated.date_of_assessment);
        return res.status(200).json({ status: 'success', record: toApiShape(updated, form), action: 'updated' });
      }

      const created = await appendRow('Audits', { ...safe, deleted_at: '' });
      await autoMarkChecklistAudited(created.policy_number, created.date_of_assessment);
      return res.status(200).json({ status: 'success', record: toApiShape(created, form), action: 'created' });
    } catch (err) {
      console.error('[/api/audits write]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  /* ── SOFT DELETE ──────────────────────────────────────────── */
  if (req.method === 'DELETE') {
    const id = req.query.id;
    if (!id) return res.status(400).json({ status: 'error', message: 'id required.' });
    try {
      const updated = await updateRow('Audits', id, { deleted_at: new Date().toISOString() });
      if (!updated) return res.status(404).json({ status: 'error', message: 'Record not found.' });
      return res.status(200).json({ status: 'success' });
    } catch (err) {
      console.error('[DELETE /api/audits]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  return res.status(405).json({ status: 'error', message: 'Method not allowed' });
}

export default withActivityLog('audits', handler);
