/**
 * Adviser Audits API — same shape as /api/audits.js but for the Adviser
 * referral rubric (strict pass/fail, no partial credit or N/A).
 *
 * GET    /api/adviser-audits                → list all (admin/auditor/viewer)
 * GET    /api/adviser-audits?mine=1         → logged-in adviser's own records (role='adviser')
 * POST   /api/adviser-audits                → create (admin/auditor)
 * PUT    /api/adviser-audits                → update, body must include id (admin/auditor)
 * DELETE /api/adviser-audits?id=N           → soft-delete (admin/auditor)
 *
 * Recycle Bin:
 * GET    /api/adviser-audits?bin=1                → list soft-deleted
 * PUT    /api/adviser-audits?bin=1&id=N           → restore
 * DELETE /api/adviser-audits?bin=1&id=N           → permanently delete
 */

import { withActivityLog } from './_activity.js';
import { readTable, appendRow, updateRow, updateRows, deleteRow, normAlnum } from './_db.js';
import { verifySessionLive, sameName } from './_auth.js';
import { accessFor, auditorMayUse } from './_roles.js';
import { featureOk } from './_admin.js';
import { ensureBootstrap } from './_bootstrap.js';
import { featureBlocked } from './_features.js';
import { getForm, isFormActive, formAvailability, INACTIVE_MESSAGE, rowAnswers, parseJson, buildBuiltinExtras } from './_forms.js';

// Below this length, a normalized Policy Number is too ambiguous to safely
// match as a substring against another Policy Number (risk of false positives).
const MIN_MATCH_LEN = 4;

/**
 * Whenever an Adviser audit is saved, check the "AdviserAuditChecklist" tab
 * for any item whose Policy Number matches this audit's Policy Number. If
 * found, automatically flip that checklist item's `audited` flag on and
 * stamp it with the audit's Date of Assessment — this is what now drives the
 * adviser checklist's "Audited" status instead of a manual checkbox.
 * Both sides are normalized (uppercase, letters/digits only) and matched as a
 * substring either way, so minor formatting differences (dashes, spacing,
 * case) don't prevent a match. Writes every match in one batched
 * updateRows() call rather than one updateRow() per item. Never throws — a
 * A database hiccup here must not fail the actual audit save.
 */
async function autoMarkAdviserChecklistAudited(policyNumber, auditDate) {
  const target = normAlnum(policyNumber);
  if (!target || target.length < MIN_MATCH_LEN) return;
  try {
    const items = await readTable('AdviserAuditChecklist', { fresh: true });
    const matches = items.filter(it => {
      const key = normAlnum(it.policy_number);
      return key.length >= MIN_MATCH_LEN && (key.includes(target) || target.includes(key));
    });
    if (!matches.length) return;
    await updateRows('AdviserAuditChecklist', matches.map(item => ({
      matchValue: item.id, updates: { audited: true, audited_date: auditDate || new Date().toISOString() }
    })));
  } catch (err) {
    console.error('[adviser-audits] auto-mark checklist item failed:', err.message);
  }
}

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

const REQUIRED_FIELDS = ['adviserName', 'dateOfAssessment', 'auditor'];
const VALID_MISSED_ACTIONS = ['None', 'Incorrect referring adviser', 'Incorrect Commission', 'No email sent via CRM'];

function sanitize(val) { return val === null || val === undefined ? '' : String(val).trim(); }
function strictPassFail(val) { const n = parseFloat(val); return (n === 0 || n === 100) ? n : 100; }

function validate(body, needScore = true) {
  for (const field of needScore ? [...REQUIRED_FIELDS, 'score'] : REQUIRED_FIELDS) {
    if (body[field] === undefined || body[field] === null || body[field] === '') return `Missing required field: ${field}`;
  }
  if (body.comments && body.comments.length > 2000) return 'Comments cannot exceed 2000 characters.';
  if (!needScore) return null; // Form Builder path: score + missed actions are checked against the form definition
  const score = parseFloat(body.score);
  if (isNaN(score) || score < 0 || score > 100) return 'Score must be a number between 0 and 100.';
  if (body.missedActions) {
    const tags = String(body.missedActions).split('|').map(t => t.trim()).filter(Boolean);
    const hasInvalidTag = tags.some(t => !VALID_MISSED_ACTIONS.includes(t));
    const noneCombinedWithOthers = tags.length > 1 && tags.includes('None');
    if (!tags.length || hasInvalidTag || noneCombinedWithOthers) return 'Invalid missed action tag.';
  }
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

function toApiShape(r, form) {
  const n = v => (v === '' || v === undefined ? null : Number(v));
  return {
    id: r.id, Adviser_Name: r.adviser_name, Policy_Number: r.policy_number, Client_Name: r.client_name || '',
    Date_of_Assessment: r.date_of_assessment, Auditor: r.auditor, Transaction_Type: r.transaction_type || '',
    Referring_AR_Validation: n(r.referring_ar_validation), Commission_Accuracy: n(r.commission_accuracy),
    Referral_Notification: n(r.referral_notification), Score: Number(r.score),
    Comments: r.comments, Missed_Actions: r.missed_actions,
    Answers: form ? rowAnswers(form, r) : {}, Details: parseJson(r.details, {}), Form_Version: Number(r.form_version) || 1,
    created_at: r.created_at
  };
}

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
  if (!auditorMayUse(session, 'adviser')) return res.status(403).json({ status: 'error', message: 'You do not have access to this form.' });   // an auditor assigned to other forms only
  const form = await getForm('adviser', { includeArchived: true });

  /* ── RECYCLE BIN ROUTES ──────────────────────────────────── */
  if (req.query.bin) {
    if (!['admin', 'auditor'].includes(session.role)) return res.status(403).json({ status: 'error', message: 'Access denied.' });
    const id = req.query.id;
    if (!featureOk(session, res, 'records')) return;   // an Operations Administrator needs the Records feature

    if (req.method === 'GET') {
      try {
        const rows = await readTable('AdviserAudits', { fresh: true });
        const bin = rows.filter(r => r.deleted_at)
          .sort((a, b) => new Date(b.deleted_at) - new Date(a.deleted_at))
          .map(r => ({
            id: r.id, adviser_name: r.adviser_name, date_of_assessment: r.date_of_assessment,
            auditor: r.auditor, score: r.score, missed_actions: r.missed_actions,
            deleted_at: r.deleted_at, created_at: r.created_at
          }));
        return res.status(200).json({ status: 'success', items: bin });
      } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
    }

    if (req.method === 'PUT') {
      if (!id) return res.status(400).json({ status: 'error', message: 'id required.' });
      try { await updateRow('AdviserAudits', id, { deleted_at: '' }); return res.status(200).json({ status: 'success' }); }
      catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
    }

    if (req.method === 'DELETE') {
      if (!id) return res.status(400).json({ status: 'error', message: 'id required.' });
      try { await deleteRow('AdviserAudits', id); return res.status(200).json({ status: 'success' }); }
      catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
    }
    return res.status(405).json({ status: 'error', message: 'Method not allowed' });
  }

  /* ── PORTAL SELF-VIEW (?mine=1, role=adviser) ─────────────── */
  if (req.query.mine) {
    if ((await accessFor(session, 'adviser')) !== 'own') return res.status(403).json({ status: 'error', message: 'Access denied.' });
    try {
      const rows = await readTable('AdviserAudits');
      const mine = rows.filter(r => !r.deleted_at && sameName(r.adviser_name, session.linked_name))
        .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
        .map(r => toApiShape(r, form));
      return res.status(200).json({ status: 'success', data: mine });
    } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
  }

  /* ── STANDARD LIST ────────────────────────────────────────── */
  if (req.method === 'GET') {
    if (!featureOk(session, res, 'records')) return;
    if ((await accessFor(session, 'adviser')) !== 'all') return res.status(403).json({ status: 'error', message: 'Access denied.' });
    try {
      const rows = await readTable('AdviserAudits', { fresh: true });
      const data = rows.filter(r => !r.deleted_at).sort((a, b) => new Date(b.created_at) - new Date(a.created_at)).map(r => toApiShape(r, form));
      return res.status(200).json({ status: 'success', data });
    } catch (err) {
      console.error('[GET /api/adviser-audits]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  if (!['admin', 'auditor'].includes(session.role)) {
    return res.status(403).json({ status: 'error', message: 'You do not have permission to modify adviser audit records.' });
  }
  if (!featureOk(session, res, req.method === 'POST' ? 'submit' : 'records')) return;   // new audit = Submit Audit; edit / delete = Records

  /* ── CREATE / UPDATE ──────────────────────────────────────── */
  if (req.method === 'POST' || req.method === 'PUT') {
    const body = req.body || {};
    const useBuilder = !!form && body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers);
    const validationError = validate(body, !useBuilder);
    if (validationError) return res.status(400).json({ status: 'error', message: validationError });
    if (!(await isFormActive('adviser'))) return res.status(409).json({ status: 'error', message: 'The Adviser Audit form has been deleted by an administrator.' });
    if (req.method === 'POST' && (await formAvailability('adviser')) === 'inactive') return res.status(409).json({ status: 'error', message: INACTIVE_MESSAGE('Adviser Audit') });

    const { year, monthName, weekOfYear, weekOfMonth } = computeDateFields(body.dateOfAssessment);

    const safe = {
      adviser_name: sanitize(body.adviserName), policy_number: sanitize(body.policyNumber), client_name: sanitize(body.clientName),
      date_of_assessment: body.dateOfAssessment, auditor: sanitize(body.auditor), transaction_type: sanitize(body.transactionType),
      comments: sanitize(body.comments) || 'No comment recorded.', missed_actions: sanitize(body.missedActions) || 'None',
      referring_ar_validation: strictPassFail(body.referringArValidation),
      commission_accuracy: strictPassFail(body.commissionAccuracy),
      referral_notification: strictPassFail(body.referralNotification),
      score: Number.isFinite(parseFloat(body.score)) ? parseFloat(body.score) : 100,
      month_name: monthName, week_of_year: weekOfYear, week_of_month: weekOfMonth, year
    };

    try {
      if (useBuilder) {
        const existing = req.method === 'PUT' && body.id ? (await readTable('AdviserAudits', { fresh: true })).find(r => String(r.id) === String(body.id)) : null;
        if (req.method === 'PUT' && !existing) return res.status(404).json({ status: 'error', message: 'Record not found.' });
        const x = buildBuiltinExtras(form, body, existing);
        if (x.error) return res.status(400).json({ status: 'error', message: x.error });
        Object.assign(safe, x.legacy, {
          score: x.score, missed_actions: x.missed,
          answers: JSON.stringify(x.answers), section_scores: JSON.stringify(x.sectionScores),
          details: JSON.stringify(x.details), form_version: form.version
        });
      }
      if (req.method === 'PUT') {
        const id = body.id;
        if (!id) return res.status(400).json({ status: 'error', message: 'Valid record ID required for update.' });
        const updated = await updateRow('AdviserAudits', id, safe);
        if (!updated) return res.status(404).json({ status: 'error', message: 'Record not found.' });
        await autoMarkAdviserChecklistAudited(updated.policy_number, updated.date_of_assessment);
        return res.status(200).json({ status: 'success', record: toApiShape(updated, form), action: 'updated' });
      }
      const created = await appendRow('AdviserAudits', { ...safe, deleted_at: '' });
      await autoMarkAdviserChecklistAudited(created.policy_number, created.date_of_assessment);
      return res.status(200).json({ status: 'success', record: toApiShape(created, form), action: 'created' });
    } catch (err) {
      console.error('[/api/adviser-audits write]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  /* ── SOFT DELETE ──────────────────────────────────────────── */
  if (req.method === 'DELETE') {
    const id = req.query.id;
    if (!id) return res.status(400).json({ status: 'error', message: 'id required.' });
    try {
      const updated = await updateRow('AdviserAudits', id, { deleted_at: new Date().toISOString() });
      if (!updated) return res.status(404).json({ status: 'error', message: 'Record not found.' });
      return res.status(200).json({ status: 'success' });
    } catch (err) {
      console.error('[DELETE /api/adviser-audits]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  return res.status(405).json({ status: 'error', message: 'Method not allowed' });
}

export default withActivityLog('adviser-audits', handler);
