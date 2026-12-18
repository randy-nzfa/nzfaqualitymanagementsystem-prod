/**
 * Unified Disputes API
 *
 * Internal (admin/auditor):
 *   GET  /api/disputes                      → list all disputes (filterable by type/status)
 *   GET  /api/disputes?id=N                 → get single dispute + messages
 *   GET  /api/disputes?notifications=1      → unread count for bell
 *   POST /api/disputes?reply=1              → reply to a dispute
 *   PUT  /api/disputes                      → resolve a dispute
 *
 * Portal (psa / adviser / Associate / custom roles):
 *   GET  /api/disputes                      → list the user's own disputes — plus, for an account holding custom roles, the disputes of
 *                                             the forms its roles cover (all records) or of the records under its own name (own records)
 *                                             (those are view-only; the single-dispute response carries can_reply)
 *   GET  /api/disputes?id=N                 → get single dispute + messages (own only)
 *   GET  /api/disputes?notifications=1      → unread count for bell
 *   POST /api/disputes                      → raise a new dispute
 *   POST /api/disputes?reply=1              → reply to own dispute
 *
 * Dispute window (how long after an audit a dispute may still be raised):
 *   GET  /api/disputes?settings=1           → { window_days, windows, timezone, today }          (any signed-in user)
 *   PUT  /api/disputes?settings=1           → set it. body: { window_days?: 0–365, windows?: { <formId>: 0–365 | null } }
 *                                                                                                 (admin only)
 *   window_days = the DEFAULT limit (0 = no limit). windows = a limit of its own for individual audit types (forms:
 *   'psa', 'adviser', or the id of an admin-created form), because every form has its own review process. A form that is
 *   not in `windows` follows the default; 0 there means "no limit for this form"; null / '' removes the form's own limit.
 *   `windows` replaces the whole list of form-specific limits.
 *   The window counts from the audit's Date of Assessment: with 7 days, an audit dated Oct 1 can be disputed through
 *   the end of Oct 8. After that POST /api/disputes is refused. Disputes already open are not affected (replies and
 *   files continue). "Today" is the calendar day in APP_TIMEZONE (default Asia/Manila).
 *
 * Evidence files (everyone who can see the dispute — requester, auditors, admins):
 *   POST /api/disputes?upload=1             → attach ONE file to a message of an open dispute
 *                                             body: { dispute_id, message_id, name, data (base64) }
 *                                             (the browser sends the message first, then each file)
 *   GET  /api/disputes?file=ID              → { name, mime, size, data (base64) } of one attachment
 *   GET  /api/disputes?id=N                 → each message also carries `attachments: [{ id, name, mime, size }]`
 *
 * Files are kept in the database (tables dispute_files + dispute_file_data). Limits: 2 MB per file, 5 files per
 * message; only images, PDF, text/CSV and Word/Excel documents. The type is decided by the file extension AND
 * checked against the file's first bytes; the stored mime type never comes from the browser, and SVG / HTML are not
 * accepted, so a downloaded file can never run script inside the portal.
 */

import { withActivityLog } from './_activity.js';
import { readTable, appendRow, updateRow, readRowWhere } from './_db.js';
import { verifySessionLive, sameName } from './_auth.js';
import { accessFor, auditorMayUse, loadRoles, resolveAccess, parseRoleIds, ROLE_HOLDER_TYPES } from './_roles.js';
import { featureOk, isSubAdmin, adminCan, adminMayUseForm } from './_admin.js';
import { ensureBootstrap } from './_bootstrap.js';
import { featureBlocked } from './_features.js';
import { getForm } from './_forms.js';
import { getSetting, setSetting } from './_settings.js';

/* ── dispute window ───────────────────────────────────────────────────── */
export const APP_TIMEZONE = process.env.APP_TIMEZONE || 'Asia/Manila';
export const MAX_WINDOW_DAYS = 365;
/** today's calendar day (YYYY-MM-DD) in the given time zone */
export function todayIn(tz = APP_TIMEZONE, now = new Date()) {
  try { return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now); }
  catch { return now.toISOString().slice(0, 10); }
}
const dayNumber = ymd => { const [y, m, d] = ymd.split('-').map(Number); return Math.round(Date.UTC(y, m - 1, d) / 86400000); };
export function addDays(ymd, n) { return new Date((dayNumber(ymd) + n) * 86400000).toISOString().slice(0, 10); }
/** Can an audit dated `auditDate` still be disputed today? `days` = the window (0 / empty = no limit). */
export function disputeWindowState(auditDate, days, today = todayIn()) {
  days = Number(days) || 0;
  if (!days) return { limited: false, open: true };
  const base = String(auditDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(base)) return { limited: true, open: true, unknown: true };   // no usable audit date → cannot judge, do not block
  const last_day = addDays(base, days);
  return { limited: true, open: today <= last_day, last_day, days_left: Math.max(0, dayNumber(last_day) - dayNumber(today)) };
}
const WINDOWS_KEY = 'dispute_window_by_form';   // AppSettings: JSON { <formId>: days } — only the forms that differ from the default
/** The default limit and the limits of individual forms, as stored. A damaged / hand-edited value is ignored, never fatal. */
async function windowSettings() {
  const def = Math.min(Math.max(parseInt(await getSetting('dispute_window_days', '0'), 10) || 0, 0), MAX_WINDOW_DAYS);
  const by = {};
  try {
    const raw = JSON.parse(await getSetting(WINDOWS_KEY, '{}'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [id, v] of Object.entries(raw)) { const n = Number(v); if (v !== '' && v !== null && Number.isInteger(n) && n >= 0 && n <= MAX_WINDOW_DAYS) by[id] = n; }
    }
  } catch { /* keep the default for every form */ }
  return { def, by };
}
/** The limit that applies to one form: its own, else the default. 0 = no limit. */
export const windowFor = (w, formId) => (Object.prototype.hasOwnProperty.call(w.by, String(formId)) ? w.by[String(formId)] : w.def);
async function windowDays(formId) { return windowFor(await windowSettings(), formId); }
async function auditDateOf(auditType, auditId) {
  const tab = auditType === 'psa' ? 'Audits' : auditType === 'adviser' ? 'AdviserAudits' : ((await getForm(auditType, { includeArchived: true })) || {}).storage_tab;
  if (!tab) return null;
  const row = (await readTable(tab)).find(r => String(r.id) === String(auditId));
  return row ? row.date_of_assessment : null;
}

function sanitize(v) { return String(v || '').trim(); }

/* ── custom roles: which disputes an account may VIEW, and which records it may dispute ─────────────────────────
 * An account that holds custom roles sees, besides the disputes it raised itself:
 *   • every dispute of a form its roles cover with “all records”;
 *   • for a form its roles cover with “own records only”, the disputes of the records that carry its own complete name.
 * Viewing is read-only: replying, attaching files and resolving stay with the person who raised the dispute / auditors / admins. */
const holdsCustomRoles = s => s.role === 'member' || (ROLE_HOLDER_TYPES.includes(s.role) && parseRoleIds(s.role_ids).length > 0);
const PERSON_COLUMN = { psa: 'policy_service_associate', adviser: 'adviser_name' };
async function auditTabOf(auditType) {
  return auditType === 'psa' ? 'Audits' : auditType === 'adviser' ? 'AdviserAudits' : ((await getForm(auditType, { includeArchived: true })) || {}).storage_tab;
}
/** Map of record id → the audited person's name, for one form (empty when the form or its sheet cannot be read) */
async function personsOf(auditType) {
  try {
    const tab = await auditTabOf(auditType);
    if (!tab) return new Map();
    const col = PERSON_COLUMN[auditType] || 'person_name';
    return new Map((await readTable(tab)).map(r => [String(r.id), r[col]]));
  } catch { return new Map(); }
}
/** The disputes (of `disputes`) a portal account may view */
async function viewableDisputes(session, disputes) {
  const mine = d => String(d.raised_by_id) === String(session.id);
  if (!holdsCustomRoles(session)) return disputes.filter(mine);
  const roles = await loadRoles();
  const access = {}, people = {};
  for (const t of new Set(disputes.map(d => d.audit_type))) {
    access[t] = resolveAccess(session, String(t), roles);
    if (access[t] === 'own') people[t] = await personsOf(t);
  }
  return disputes.filter(d => mine(d) || access[d.audit_type] === 'all'
    || (access[d.audit_type] === 'own' && sameName(people[d.audit_type].get(String(d.audit_id)), session.linked_name)));
}
const canViewDispute = async (session, d) => (await viewableDisputes(session, [d])).length === 1;

/* ── evidence files ───────────────────────────────────────────────────── */
export const MAX_FILE_BYTES = 2000000;
export const MAX_FILES_PER_MESSAGE = 5;
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const FILE_TYPES = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', pdf: 'application/pdf',
  txt: 'text/plain', csv: 'text/csv', docx: DOCX, xlsx: XLSX, doc: 'application/msword', xls: 'application/vnd.ms-excel'
};
export const ALLOWED_EXTENSIONS = Object.keys(FILE_TYPES);

function cleanFileName(name) {
  const base = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f<>:"|?*]/g, '').replace(/\s+/g, ' ').trim();
  if (base.length <= 120) return base;
  const dot = base.lastIndexOf('.');
  return base.slice(0, 120 - (base.length - dot)) + base.slice(dot);
}
const startsWith = (buf, bytes, at = 0) => bytes.every((b, i) => buf[at + i] === b);
/** true when the file's first bytes really look like the type its extension claims */
function contentMatches(ext, buf) {
  switch (ext) {
    case 'png': return startsWith(buf, [0x89, 0x50, 0x4e, 0x47]);
    case 'jpg': case 'jpeg': return startsWith(buf, [0xff, 0xd8, 0xff]);
    case 'gif': return startsWith(buf, [0x47, 0x49, 0x46, 0x38]);
    case 'webp': return startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && startsWith(buf, [0x57, 0x45, 0x42, 0x50], 8);
    case 'pdf': return startsWith(buf, [0x25, 0x50, 0x44, 0x46]);
    case 'docx': case 'xlsx': return startsWith(buf, [0x50, 0x4b]);
    case 'doc': case 'xls': return startsWith(buf, [0xd0, 0xcf, 0x11, 0xe0]);
    case 'txt': case 'csv': return !buf.subarray(0, 2000).includes(0);
    default: return false;
  }
}
const publicFile = f => ({ id: f.id, name: f.name, mime: f.mime, size: Number(f.size) || 0, uploaded_by: f.uploaded_by, created_at: f.created_at });

const INTERNAL = ['admin', 'auditor'];
// Roles that raise disputes and see only their own. A 'member' (custom roles) can dispute any audit of a form their
// roles let them view; their disputes are handled by auditors/admins like everyone else's. ('viewer_l2' / 'viewer' are
// retired — kept here only so an account not yet migrated is not locked out.)
const PORTAL = ['psa', 'adviser', 'viewer_l1', 'member', 'viewer_l2', 'viewer'];

async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    await ensureBootstrap();
  } catch (err) {
    return res.status(500).json({ status: 'error', message: 'Server storage is not configured yet: ' + err.message });
  }

  if (await featureBlocked(req, res, 'disputes')) return;
  if ((req.query.file || req.query.upload) && await featureBlocked(req, res, 'dispute_files')) return;
  const session = await verifySessionLive(req, res);
  if (!session) return;

  const isInternal = INTERNAL.includes(session.role);
  const isPortal = PORTAL.includes(session.role);
  if (!isInternal && !isPortal) return res.status(403).json({ status: 'error', message: 'Access denied.' });

  /* ── DISPUTE WINDOW SETTING (a default + a limit of its own for any form) ───────────────────────────── */
  if (req.query.settings) {
    const send = async () => { const w = await windowSettings(); return res.status(200).json({ status: 'success', window_days: w.def, windows: w.by, timezone: APP_TIMEZONE, today: todayIn() }); };
    try {
      if (req.method === 'GET') return await send();
      if (req.method === 'PUT') {
        if (session.role !== 'admin') return res.status(403).json({ status: 'error', message: 'Only an admin can change the dispute window.' });
        const sub = isSubAdmin(session);
        if (sub && !adminCan(session, 'settings')) return res.status(403).json({ status: 'error', message: 'Your admin access does not include Settings.' });
        const body = { ...(req.body || {}) };
        if (sub) {   // an Operations Administrator sets the limit of its own departments' forms only — never the default, never another form
          if (!body.windows || typeof body.windows !== 'object' || Array.isArray(body.windows)) return res.status(400).json({ status: 'error', message: 'windows must be an object of form id → days.' });
          delete body.window_days;
          body.windows = Object.fromEntries(Object.entries(body.windows).filter(([id]) => adminMayUseForm(session, id)));
        }
        const bad = `a whole number of days from 0 (no limit) to ${MAX_WINDOW_DAYS}`;
        const wholeDays = v => { const n = Number(v); return v !== '' && v !== null && v !== undefined && Number.isInteger(n) && n >= 0 && n <= MAX_WINDOW_DAYS; };

        // check everything first, then write — a bad entry must not leave the settings half-changed
        const setDefault = !sub && (body.window_days !== undefined || body.windows === undefined);   // (a PUT with neither is the old "bad default" error)
        if (setDefault && !wholeDays(body.window_days)) return res.status(400).json({ status: 'error', message: `Enter ${bad}.` });
        let byForm = null;
        if (body.windows !== undefined) {
          if (!body.windows || typeof body.windows !== 'object' || Array.isArray(body.windows)) return res.status(400).json({ status: 'error', message: 'windows must be an object of form id → days.' });
          byForm = {};
          for (const [id, v] of Object.entries(body.windows)) {
            const form = ['psa', 'adviser'].includes(id) ? { name: id === 'psa' ? 'PSA Audit' : 'Adviser Audit' } : await getForm(id, { includeArchived: true });
            if (!form) return res.status(400).json({ status: 'error', message: 'One of the forms no longer exists. Reload the page and try again.' });
            if (v === null || v === '') continue;   // "use the default"
            if (!wholeDays(v)) return res.status(400).json({ status: 'error', message: `Enter ${bad} for “${form.name}”.` });
            byForm[id] = Number(v);
          }
        }

        if (sub) {   // keep every other form's limit exactly as it is: replace only the entries of this Operations Administrator's own forms
          const current = (await windowSettings()).by || {};
          const mine = new Set([...Object.keys(req.body.windows || {}), ...Object.keys(current)].filter(id => adminMayUseForm(session, id)));
          const merged = { ...current };
          for (const id of mine) { if (byForm && byForm[id] !== undefined) merged[id] = byForm[id]; else delete merged[id]; }
          byForm = merged;
        }
        if (setDefault) await setSetting('dispute_window_days', Number(body.window_days), session.username);
        if (byForm) await setSetting(WINDOWS_KEY, JSON.stringify(byForm), session.username);
        if (byForm) {   // for the Activity Log: say which forms changed, not just that something did
          const nameOf = async id => ['psa', 'adviser'].includes(id) ? (id === 'psa' ? 'PSA Audit' : 'Adviser Audit') : ((await getForm(id, { includeArchived: true })) || {}).name || id;
          const own = await Promise.all(Object.entries(byForm).map(async ([id, n]) => `${await nameOf(id)}: ${n ? `${n} day(s)` : 'no limit'}`));
          req.activity = { detail: [setDefault ? `default ${Number(body.window_days) ? `${Number(body.window_days)} day(s)` : 'no time limit'}` : '', own.length ? `own limit — ${own.join('; ')}` : 'no form-specific limits'].filter(Boolean).join(' · ') };
        }
        return await send();
      }
      return res.status(405).json({ status: 'error', message: 'Method not allowed' });
    } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
  }

  if (isInternal && !featureOk(session, res, 'disputes')) return;   // an Operations Administrator needs the Disputes feature

  /* ── NOTIFICATION COUNT ──────────────────────────────── */
  if (req.method === 'GET' && req.query.notifications) {
    try {
      const disputes = await readTable('Disputes');
      const count = isInternal
        ? disputes.filter(d => d.system_notified && auditorMayUse(session, d.audit_type)).length
        : disputes.filter(d => String(d.raised_by_id) === String(session.id) && d.portal_notified).length;
      return res.status(200).json({ status: 'success', count });
    } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
  }

  /* ── DOWNLOAD ONE ATTACHMENT ───────────────────────────── */
  if (req.method === 'GET' && req.query.file) {
    try {
      const file = (await readTable('DisputeFiles', { fresh: true })).find(f => String(f.id) === String(req.query.file));
      if (!file) return res.status(404).json({ status: 'error', message: 'File not found.' });
      let dispute = (await readTable('Disputes', { fresh: true })).find(d => String(d.id) === String(file.dispute_id) && (!isInternal || auditorMayUse(session, d.audit_type)));
      if (dispute && !isInternal && !(await canViewDispute(session, dispute))) dispute = null;
      if (!dispute) return res.status(404).json({ status: 'error', message: 'File not found.' });
      const row = await readRowWhere('DisputeFileData', 'file_id', file.id);
      if (!row) return res.status(404).json({ status: 'error', message: 'The file content is missing.' });
      const data = row.data || '';
      return res.status(200).json({ status: 'success', ...publicFile(file), data });
    } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
  }

  /* ── ATTACH ONE FILE TO A MESSAGE ───────────────────────── */
  if (req.method === 'POST' && req.query.upload) {
    const { dispute_id, message_id, name, data } = req.body || {};
    if (!dispute_id || !message_id || !name || !data) return res.status(400).json({ status: 'error', message: 'dispute_id, message_id, name and data are required.' });
    try {
      const dispute = (await readTable('Disputes', { fresh: true })).find(d => String(d.id) === String(dispute_id) && (isInternal ? auditorMayUse(session, d.audit_type) : String(d.raised_by_id) === String(session.id)));
      if (!dispute) return res.status(404).json({ status: 'error', message: 'Not found.' });
      if (dispute.status === 'resolved') return res.status(400).json({ status: 'error', message: 'Dispute is already resolved.' });
      const msg = (await readTable('DisputeMessages', { fresh: true })).find(m => String(m.id) === String(message_id) && String(m.dispute_id) === String(dispute_id));
      if (!msg || msg.sender_type !== (isInternal ? 'system' : 'portal')) return res.status(400).json({ status: 'error', message: 'Files can only be attached to your own message.' });

      const fileName = cleanFileName(name);
      const ext = (fileName.split('.').pop() || '').toLowerCase();
      if (!fileName.includes('.') || !FILE_TYPES[ext]) return res.status(400).json({ status: 'error', message: `This file type is not allowed. Use: ${ALLOWED_EXTENSIONS.join(', ')}.` });

      const b64 = String(data).replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return res.status(400).json({ status: 'error', message: 'The file data is not valid.' });
      const buf = Buffer.from(b64, 'base64');
      if (!buf.length) return res.status(400).json({ status: 'error', message: 'The file is empty.' });
      if (buf.length > MAX_FILE_BYTES) return res.status(400).json({ status: 'error', message: `\"${fileName}\" is too large — the limit is ${MAX_FILE_BYTES / 1000000} MB per file.` });
      if (!contentMatches(ext, buf)) return res.status(400).json({ status: 'error', message: `\"${fileName}\" does not look like a real .${ext} file.` });

      const existing = (await readTable('DisputeFiles', { fresh: true })).filter(f => String(f.message_id) === String(message_id));
      if (existing.length >= MAX_FILES_PER_MESSAGE) return res.status(400).json({ status: 'error', message: `At most ${MAX_FILES_PER_MESSAGE} files per message.` });

      const fileId = String(Date.now()) + String(Math.floor(Math.random() * 900) + 100);
      // content first, metadata second: a file is never listed before its content exists
      await appendRow('DisputeFileData', { file_id: fileId, data: buf.toString('base64') });
      const meta = await appendRow('DisputeFiles', {
        id: fileId, dispute_id, message_id, uploaded_by: session.linked_name || session.username,
        uploader_type: isInternal ? 'system' : 'portal', name: fileName, mime: FILE_TYPES[ext], size: buf.length
      });
      return res.status(200).json({ status: 'success', file: publicFile(meta) });
    } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
  }

  /* ── GET SINGLE DISPUTE + MESSAGES ────────────────────── */
  if (req.method === 'GET' && req.query.id) {
    const id = req.query.id;
    try {
      const disputes = await readTable('Disputes', { fresh: true });
      const dispute = disputes.find(d => String(d.id) === String(id) && (!isInternal || auditorMayUse(session, d.audit_type)));
      if (!dispute || (!isInternal && !(await canViewDispute(session, dispute)))) return res.status(404).json({ status: 'error', message: 'Not found.' });
      const mineDispute = String(dispute.raised_by_id) === String(session.id);

      const allMessages = await readTable('DisputeMessages');
      const messages = allMessages.filter(m => String(m.dispute_id) === String(id))
        .sort((a, b) => new Date(a.created_at) - new Date(b.created_at));

      if (isInternal || mineDispute) await updateRow('Disputes', id, isInternal ? { system_notified: false } : { portal_notified: false });   // only the person who raised it clears its bell

      const files = (await readTable('DisputeFiles', { fresh: true })).filter(f => String(f.dispute_id) === String(id));
      const { _row, ...cleanDispute } = dispute;
      if (!isInternal && !mineDispute) cleanDispute.portal_notified = false;   // somebody else's dispute: no unread dot
      return res.status(200).json({
        status: 'success', dispute: { ...cleanDispute, can_reply: isInternal || mineDispute },
        messages: messages.map(({ _row, ...m }) => ({ ...m, attachments: files.filter(f => String(f.message_id) === String(m.id)).map(publicFile) }))
      });
    } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
  }

  /* ── LIST DISPUTES ─────────────────────────────────────── */
  if (req.method === 'GET') {
    try {
      const disputes = await readTable('Disputes', { fresh: true });
      const messages = await readTable('DisputeMessages');
      const countFor = id => messages.filter(m => String(m.dispute_id) === String(id)).length;

      let list = isInternal ? disputes.filter(d => auditorMayUse(session, d.audit_type)) : await viewableDisputes(session, disputes);   // an auditor only sees disputes of the forms assigned to them

      if (isInternal) {
        const type = req.query.type || 'all';
        const status = req.query.status || 'all';
        list = list.filter(d => (type === 'all' || d.audit_type === type) && (status === 'all' || d.status === status));
      }

      list = list
        .map(d => { const { _row, ...rest } = d; if (!isInternal && String(d.raised_by_id) !== String(session.id)) rest.portal_notified = false; return { ...rest, message_count: countFor(d.id) }; })
        .sort((a, b) => {
          if (a.status !== b.status) return a.status === 'open' ? -1 : 1;
          const notifA = isInternal ? a.system_notified : a.portal_notified;
          const notifB = isInternal ? b.system_notified : b.portal_notified;
          if (notifA !== notifB) return notifA ? -1 : 1;
          return new Date(b.updated_at) - new Date(a.updated_at);
        });

      return res.status(200).json({ status: 'success', disputes: list });
    } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
  }

  /* ── RAISE NEW DISPUTE (portal only) ─────────────────────── */
  if (req.method === 'POST' && !req.query.reply) {
    if (!isPortal) return res.status(403).json({ status: 'error', message: 'Only Associate and role-based viewer accounts (and legacy PSA / Adviser) can raise disputes.' });

    const { audit_type, audit_id, subject, message } = req.body || {};
    if (!audit_type || !audit_id || !subject || !message) {
      return res.status(400).json({ status: 'error', message: 'audit_type, audit_id, subject and message are required.' });
    }
    if (session.role === 'member' && !(await accessFor(session, String(audit_type)))) {
      return res.status(403).json({ status: 'error', message: 'Your roles do not let you view that form, so you cannot dispute its audits.' });
    }
    if (session.role === 'member' && (await accessFor(session, String(audit_type))) === 'own') {   // “own records only” role → only the records under this account
      const owner = (await personsOf(String(audit_type))).get(String(audit_id));
      if (!sameName(owner, session.linked_name)) return res.status(403).json({ status: 'error', message: 'You can only dispute audits that are under your own name.' });
    }
    // audit_type is 'psa', 'adviser', or the id of an admin-created form (Form Builder)
    if (!['psa', 'adviser'].includes(audit_type) && !(await getForm(audit_type, { includeArchived: true }))) {
      return res.status(400).json({ status: 'error', message: 'audit_type must be psa, adviser or an existing audit form.' });
    }

    try {
      const days = await windowDays(audit_type);   // this audit type's own limit, else the default
      if (days) {
        const w = disputeWindowState(await auditDateOf(audit_type, audit_id), days);
        if (!w.open) return res.status(403).json({ status: 'error', code: 'dispute_window_closed', last_day: w.last_day,
          message: `The dispute window for this audit has closed. Disputes could be raised until ${w.last_day} (${days} day${days === 1 ? '' : 's'} after the audit date).` });
      }
      const disputes = await readTable('Disputes', { fresh: true });
      const existing = disputes.find(d => String(d.raised_by_id) === String(session.id) && String(d.audit_id) === String(audit_id) && d.audit_type === audit_type && d.status === 'open');
      if (existing) return res.status(409).json({ status: 'error', message: 'You already have an open dispute for this audit. Please reply to the existing one.' });

      const now = new Date().toISOString();
      const dispute = await appendRow('Disputes', {
        audit_type, audit_id, raised_by_id: session.id, raised_by_name: session.linked_name || session.username,
        raised_by_type: session.role, subject: sanitize(subject), status: 'open',
        updated_at: now, system_notified: true, portal_notified: false
      });

      const first = await appendRow('DisputeMessages', {
        dispute_id: dispute.id, sender_type: 'portal', sender_name: session.linked_name || session.username, message: sanitize(message)
      });

      const { _row, ...clean } = dispute;
      return res.status(200).json({ status: 'success', dispute: clean, message_id: first.id });
    } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
  }

  /* ── REPLY TO DISPUTE ─────────────────────────────────── */
  if (req.method === 'POST' && req.query.reply) {
    const { dispute_id, message } = req.body || {};
    if (!dispute_id || !message) return res.status(400).json({ status: 'error', message: 'dispute_id and message required.' });

    try {
      const disputes = await readTable('Disputes', { fresh: true });
      const dispute = disputes.find(d => String(d.id) === String(dispute_id) && (isInternal ? auditorMayUse(session, d.audit_type) : String(d.raised_by_id) === String(session.id)));
      if (!dispute) return res.status(404).json({ status: 'error', message: 'Not found.' });
      if (dispute.status === 'resolved') return res.status(400).json({ status: 'error', message: 'Dispute is already resolved.' });

      const posted = await appendRow('DisputeMessages', {
        dispute_id, sender_type: isInternal ? 'system' : 'portal',
        sender_name: isInternal ? session.username : (session.linked_name || session.username),
        message: sanitize(message)
      });

      await updateRow('Disputes', dispute_id, isInternal
        ? { portal_notified: true, system_notified: false, updated_at: new Date().toISOString() }
        : { system_notified: true, updated_at: new Date().toISOString() });

      return res.status(200).json({ status: 'success', message_id: posted.id });
    } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
  }

  /* ── RESOLVE DISPUTE (internal only) ─────────────────────── */
  if (req.method === 'PUT') {
    if (!isInternal) return res.status(403).json({ status: 'error', message: 'Access denied.' });
    const { id } = req.body || {};
    if (!id) return res.status(400).json({ status: 'error', message: 'id required.' });
    try {
      const target = (await readTable('Disputes', { fresh: true })).find(d => String(d.id) === String(id));
      if (target && !auditorMayUse(session, target.audit_type)) return res.status(403).json({ status: 'error', message: 'You do not have access to this form.' });
      const updated = await updateRow('Disputes', id, {
        status: 'resolved', resolved_at: new Date().toISOString(), resolved_by: session.username,
        system_notified: false, portal_notified: true, updated_at: new Date().toISOString()
      });
      if (!updated) return res.status(404).json({ status: 'error', message: 'Not found.' });
      const { _row, ...clean } = updated;
      return res.status(200).json({ status: 'success', dispute: clean });
    } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
  }

  return res.status(405).json({ status: 'error', message: 'Method not allowed' });
}

export default withActivityLog('disputes', handler);
