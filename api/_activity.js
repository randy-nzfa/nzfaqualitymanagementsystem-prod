/**
 * Activity Log — a record of what every user did in the portal.
 *
 * `withActivityLog(route, handler)` wraps an API route. After the handler has run, a successful change (anything
 * that is not a plain read) is written as one row to the `ActivityLog` tab: who (username + role), what (category,
 * action, target, detail), when, and from which IP. Failed sign-ins are recorded too. Reads (GET) are not.
 *
 * - The row is written BEFORE the response goes out (the handler's res.json is held back until then), because a
 *   serverless function may be frozen the moment the response is sent. A failed or slow log write never breaks the
 *   request: it is caught, and gives up after a few seconds.
 * - Nothing sensitive is logged: no passwords, no file contents, no message text — only names, ids and counts.
 * - A handler may add context the wrapper cannot know: `req.activity = { target, detail }`.
 * - The log is read by admins through GET /api/users?activity=1 (see users.js).
 *
 * To log a new kind of action, add a case to describe() below.
 */

import { readTable, appendRow } from './_db.js';
import { verifyToken, getClientIp } from './_auth.js';
import { getForm } from './_forms.js';

export const ACTIVITY_CATEGORIES = ['Sign-in', 'Account', 'Audits', 'Checklists', 'Disputes', 'Users', 'Reference Data', 'Forms', 'Settings'];

const str = (v, n = 200) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const ok = (code, payload) => code >= 200 && code < 300 && !(payload && payload.status === 'error');

async function formName(id) {
  if (id === 'psa') return 'PSA Audit';
  if (id === 'adviser') return 'Adviser Audit';
  try { const f = await getForm(id, { includeArchived: true }); return f ? f.name : `form ${id}`; } catch { return `form ${id}`; }
}

/** The reference (policy / reference number…) of a saved audit, found by its row id; '' when it is gone */
async function recordLabel(tab, id) {
  if (!tab || !id) return '';
  try {
    const row = (await readTable(tab)).find(r => String(r.id) === String(id));
    if (!row) return '';
    return str(row.policy_number || row.identifier || row.adviser_name || row.person_name || '');
  } catch { return ''; }
}
const withRef = (label, id) => (label ? label : `#${id}`);

/** Which data tab holds a form's audits */
async function tabOf(formId) {
  if (formId === 'psa') return 'Audits';
  if (formId === 'adviser') return 'AdviserAudits';
  try { const f = await getForm(formId, { includeArchived: true }); return f ? f.storage_tab : ''; } catch { return ''; }
}

const REF_LABELS = { associate: 'Associates', adviser: 'Advisers', auditor: 'Auditors', program: 'Programs', case_type: 'Case Types', insurer: 'Insurers' };
async function listName(key) {
  if (REF_LABELS[key]) return REF_LABELS[key];
  try { const l = (await readTable('ReferenceLists')).find(r => r.key === key); return l ? l.name : 'a list'; } catch { return 'a list'; }
}

/* ── one change → one entry ─────────────────────────────────────────────── */
async function auditChange(label, formId, ctx) {
  const { req, method, query, payload } = ctx;
  const body = ctx.body || {};           // a request can arrive with no body at all
  const tab = await tabOf(formId);
  const E = (action, id, extra = '') => ({ category: 'Audits', action: `${action} ${label}`, target: '', detail: extra, _id: id });
  let e;
  if (query.bin) {
    const id = query.id;
    e = method === 'PUT' ? E('Restored from bin:', id) : E('Permanently deleted', id);
    if (method === 'PUT') e.action = `Restored a ${label} from the bin`; else e.action = `Permanently deleted a ${label}`;
  } else if (method === 'POST') e = { ...E('Submitted a', payload.record && payload.record.id), action: `Submitted a ${label}` };
  else if (method === 'PUT') e = { ...E('Edited a', body.id), action: `Edited a ${label}` };
  else if (method === 'DELETE') e = { ...E('Deleted a', query.id), action: `Deleted a ${label}`, detail: 'moved to the bin' };
  else return null;
  const lab = await recordLabel(tab, e._id);
  e.target = e._id ? withRef(lab, e._id) : '';
  const score = payload && payload.record && (payload.record.Score ?? payload.record.score);
  if (score !== undefined && score !== '' && (method === 'POST' || method === 'PUT') && !query.bin) e.detail = `score ${score}`;
  delete e._id;
  return e;
}

async function checklistChange(label, ctx) {
  const { method, payload, body, query } = ctx;
  const n = Array.isArray(body && body.ids) ? body.ids.length : (query.id ? 1 : 0);
  if (method === 'POST') return { category: 'Checklists', action: `Uploaded ${label} items`, target: str(body && body.source_file), detail: plural(payload.added || 0, 'item', 'items') + ' added' };
  if (method === 'PUT') return { category: 'Checklists', action: `Marked a ${label} item ${body && body.audited ? 'audited' : 'not audited'}`, target: `#${body && body.id}`, detail: '' };
  if (method === 'DELETE') return { category: 'Checklists', action: `Deleted ${label} items`, target: '', detail: plural(payload.deleted || n, 'item', 'items') };
  return null;
}

async function describe(ctx) {
  const { route, method, query, body, payload, code } = ctx;
  const b = body || {};

  if (route === 'stats') {
    if (query.chart_types && method === 'PUT') return { category: 'Settings', action: 'Changed the Dashboard chart types', target: '', detail: '' };
    if (query.dashboard_data && method === 'PUT') return { category: 'Settings', action: 'Changed what the Dashboard shows', target: '', detail: '' };
    return null;
  }

  if (route === 'auth') {
    if (query.branding && method === 'PUT') return { category: 'Settings', action: 'Updated the appearance / login page settings', target: '', detail: body && body.theme ? `theme ${body.theme.preset || 'custom'}, font ${body.theme.font || ''}, size ${body.theme.size || ''}`.replace(/, font ,/, ',').trim() : '' };
    if (query.asset) {
      const what = query.asset === 'logo' ? 'logo' : 'login image';
      if (method === 'POST') return { category: 'Settings', action: `Changed the ${what}`, target: str(body && body.name, 80), detail: '' };
      if (method === 'DELETE') return { category: 'Settings', action: `Removed the ${what}`, target: '', detail: 'back to the default' };
      return null;
    }
    switch (query.action) {
      case 'login':
        if (ok(code, payload)) return { category: 'Sign-in', action: 'Signed in', target: '', detail: '' };
        if ([400, 401, 403, 429].includes(code)) return { category: 'Sign-in', action: 'Failed sign-in', target: str(b.username, 60), detail: str(payload && payload.message), result: 'failed' };
        return null;
      case 'logout': return { category: 'Sign-in', action: 'Signed out', target: '', detail: '' };
      case 'register': return { category: 'Account', action: 'Registered an account', target: str(b.username, 60), detail: '' };
      case 'change': return { category: 'Account', action: 'Changed own password', target: '', detail: '' };
      case 'avatar': return { category: 'Account', action: 'Updated profile picture', target: '', detail: '' };
      case 'forgot': return { category: 'Account', action: 'Requested a password reset', target: str(b.username, 60), detail: '' };
      case 'requests':
        if (method === 'PUT') return { category: 'Users', action: 'Reset a password from a request', target: str((payload && payload.message || '').replace(/^Password updated for /, '').replace(/\.$/, ''), 60), detail: '' };
        if (method === 'DELETE') return { category: 'Users', action: 'Dismissed a password-reset request', target: `#${query.id}`, detail: '' };
        return null;
      default: return null;
    }
  }

  if (route === 'users') {
    if (query && query.features) {   // feature switches
      if (method !== 'PUT') return null;
      return { category: 'Settings', action: b.on ? 'Switched a feature on' : 'Switched a feature off', target: str(b.id, 60), detail: b.on ? '' : str(b.message, 200) };
    }
    if (query && query.domains) {   // allowed email domains for work-email sign-up
      if (method === 'POST') return { category: 'Settings', action: 'Added an allowed sign-up email domain', target: str(b.domain, 100), detail: '' };
      if (method === 'DELETE') return { category: 'Settings', action: 'Removed an allowed sign-up email domain', target: str(query.domain, 100), detail: '' };
      return null;
    }
    if (query && query.roles) {   // role management (User Management → Roles)
      const nm = str(b.name, 60) || (payload && payload.role && payload.role.name) || `#${query.id || b.id || ''}`;
      if (method === 'POST') return { category: 'Users', action: 'Created a role', target: nm, detail: '' };
      if (method === 'PUT') return { category: 'Users', action: 'Updated a role', target: nm, detail: '' };
      if (method === 'DELETE') return { category: 'Users', action: 'Removed a role', target: `#${query.id}`, detail: '' };
      return null;
    }
    if (method === 'POST') return { category: 'Users', action: 'Created a user account', target: str(b.username, 60), detail: `role ${b.role}` };
    if (method === 'PUT') {
      const parts = [];
      if (b.role) parts.push(`role → ${b.role}`);
      if (b.role_ids !== undefined) parts.push('assigned roles changed');
      if (b.status) parts.push(`status → ${b.status}`);
      if (b.password) parts.push('password reset');
      if (b.linked_name !== undefined) parts.push('complete name changed');
      if (b.email !== undefined) parts.push('email changed');
      if (b.notes !== undefined) parts.push('notes changed');
      const action = b.status === 'revoked' ? 'Revoked a user\'s access' : b.status === 'approved' ? 'Approved a user' : 'Updated a user';
      return { category: 'Users', action, target: str(payload && payload.user && payload.user.username, 60) || `#${b.id}`, detail: parts.join(', ') };
    }
    if (method === 'DELETE') return { category: 'Users', action: 'Deleted a user', target: `#${query.id}`, detail: '' };
    return null;
  }

  if (route === 'audits' && query.import) {   // admin upload of old records: one entry per batch that changed something
    const p = payload || {};
    if (method !== 'POST' || !p.status || p.status !== 'success' || !(p.inserted || (p.rejected && p.rejected.length))) return null;
    return { category: 'Audits', action: `Imported old ${query.import === 'adviser' ? 'Adviser' : 'PSA'} audits`, target: `${p.inserted || 0} records`,
      detail: `${p.skippedExisting || 0} already there, ${p.skippedDeleted || 0} deleted rows skipped, ${(p.rejected || []).length} rejected` };
  }
  if (route === 'audits') return auditChange('PSA audit', 'psa', ctx);
  if (route === 'adviser-audits') return auditChange('Adviser audit', 'adviser', ctx);
  if (route === 'audit-checklist') return checklistChange('PSA checklist', ctx);
  if (route === 'adviser-audit-checklist') return checklistChange('Adviser checklist', ctx);

  if (route === 'forms') {
    if (query.records) {
      const name = await formName(query.form);
      const e = await auditChange(`${name} audit`, query.form, ctx);
      return e;
    }
    if (query.checklist) {
      const name = await formName(query.form);
      const e = await checklistChange(`${name} checklist`, ctx);
      return e;
    }
    if (method === 'POST' && query.import) return null;   // reading a file only analyses it — nothing was changed
    if (method === 'POST') return { category: 'Forms', action: body && body.from ? 'Copied a form' : body && body.imported_from ? 'Created a form from a file' : 'Created a form', target: str(payload && payload.form && payload.form.name || b.name, 80), detail: body && body.imported_from ? `from ${str(body.imported_from, 80)}` : '' };
    if (method === 'PUT') {
      const name = str(payload && payload.form && payload.form.name, 80);
      return { category: 'Forms', action: b.restore ? 'Restored a deleted form' : 'Edited a form', target: name || `#${b.id}`, detail: b.restore ? '' : `version ${payload && payload.form && payload.form.version || ''}`.trim() };
    }
    if (method === 'DELETE') {
      const name = ctx.activityName || `#${query.id}`;
      return { category: 'Forms', action: query.permanent ? 'Permanently erased a form' : 'Deleted (hid) a form', target: name, detail: '' };
    }
    return null;
  }

  if (route === 'disputes') {
    if (method === 'PUT' && query.settings) return { category: 'Disputes', action: 'Changed the dispute window', target: '', detail: Number(b.window_days) ? `${b.window_days} day(s) after the audit date` : 'no time limit' };
    if (method === 'PUT') return { category: 'Disputes', action: 'Resolved a dispute', target: `#${b.id}`, detail: '' };
    if (method !== 'POST') return null;
    if (query.upload) return { category: 'Disputes', action: 'Attached a file to a dispute', target: str(b.name, 120), detail: `dispute #${b.dispute_id}` };
    if (query.reply) return { category: 'Disputes', action: 'Replied to a dispute', target: `#${b.dispute_id}`, detail: '' };
    return { category: 'Disputes', action: 'Raised a dispute', target: str(b.subject, 100), detail: `${await formName(b.audit_type)} #${b.audit_id}` };
  }

  if (route === 'reference') {
    if (method === 'POST') {
      if (b.action === 'create_list') return { category: 'Reference Data', action: 'Created a list', target: str(b.name, 60), detail: '' };
      if (b.action === 'rename_list') return { category: 'Reference Data', action: 'Renamed a list', target: str(b.name, 60), detail: '' };
      if (b.action === 'delete_list') return { category: 'Reference Data', action: 'Deleted a list', target: await listName(b.key), detail: '' };
      const list = await listName(b.category);
      if (b.action === 'bulk') return { category: 'Reference Data', action: `Added values to ${list}`, target: '', detail: `${plural(payload.added || 0, 'added', 'added')}${payload.restored ? `, ${payload.restored} restored` : ''}${payload.skipped ? `, ${payload.skipped} already there` : ''}` };
      if (b.action === 'remove_many') return { category: 'Reference Data', action: `Removed values from ${list}`, target: '', detail: `${plural(payload.removed || 0, 'value', 'values')} removed` };
      if (b.action === 'merge') return { category: 'Reference Data', action: `Merged duplicates in ${list}`, target: str(payload.kept, 80), detail: `${plural(payload.merged || 0, 'value', 'values')} merged${b.update_records ? `, ${plural(payload.records_updated || 0, 'record', 'records')} updated` : ''}` };
      if (b.action === 'fix_unlisted') return { category: 'Reference Data', action: `Fixed a spelling in ${list}`, target: `${str(b.from, 60)} → ${str(payload.now, 60)}`, detail: `${plural(payload.records_updated || 0, 'record', 'records')} updated` };
      return { category: 'Reference Data', action: `Added a value to ${list}`, target: str(b.value, 100), detail: payload.restored ? 'brought back from removed' : '' };
    }
    if (method === 'PATCH') {
      if (b.restore) return { category: 'Reference Data', action: 'Restored a removed value', target: str(payload.item && payload.item.value, 100), detail: await listName(payload.item && payload.item.category) };
      return { category: 'Reference Data', action: 'Renamed a value', target: str(payload.item && payload.item.value, 100), detail: `${await listName(payload.item && payload.item.category)}${b.update_records ? `, ${plural(payload.records_updated || 0, 'record', 'records')} updated` : ''}` };
    }
    if (method === 'DELETE') return { category: 'Reference Data', action: 'Removed a value', target: `#${query.id}`, detail: '' };
    return null;
  }
  return null;
}

/** Writes one row; never throws */
export async function logActivity(entry) {
  try {
    await Promise.race([
      appendRow('ActivityLog', {
        user_id: entry.user_id || '', username: str(entry.username, 80), role: str(entry.role, 20),
        category: entry.category, action: str(entry.action, 120), target: str(entry.target, 200), detail: str(entry.detail, 300),
        result: entry.result || 'success', ip: str(entry.ip, 60)
      }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('timed out')), 5000))
    ]);
  } catch (err) { console.error('[activity] could not write the log:', err.message); }
}

export function withActivityLog(route, handler) {
  return async function loggedHandler(req, res) {
    const method = String(req.method || 'GET').toUpperCase();
    if (['GET', 'HEAD', 'OPTIONS'].includes(method)) return handler(req, res);

    const origStatus = res.status.bind(res), origJson = res.json.bind(res);
    let code = 200, payload, held = false;
    res.status = c => { code = c; origStatus(c); return res; };
    res.json = obj => { payload = obj; held = true; return res; };   // held until the log row is written

    let actorFromToken = null;
    try { const t = verifyToken(req.headers && req.headers['x-session-token']); if (t.ok) actorFromToken = t; } catch { /* anonymous */ }

    try {
      await handler(req, res);
    } finally {
      res.status = origStatus; res.json = origJson;
    }
    if (!held) return;

    try {
      const ctx = { route, method, req, query: req.query || {}, body: req.body, payload: payload || {}, code };
      if (route === 'forms' && method === 'DELETE' && !ctx.query.records && !ctx.query.checklist) ctx.activityName = await formName(ctx.query.id);
      const entry = await describe(ctx);
      if (entry) {
        const isLogin = route === 'auth' && ctx.query.action === 'login';
        const succeeded = ok(code, payload);
        if ((succeeded || entry.result === 'failed')) {
          const actor = isLogin ? (succeeded ? { id: '', username: payload.username, role: payload.role } : { id: '', username: '', role: '' })
            : actorFromToken || { id: '', username: route === 'auth' ? str(ctx.body && ctx.body.username, 60) : '', role: '' };
          if (!actor.username && entry.result !== 'failed') return origJson(payload);   // e.g. a sign-out with an expired session: nobody to record
          await logActivity({
            user_id: actor.id, username: actor.username, role: actor.role, ip: getClientIp(req),
            ...entry, ...(req.activity || {}), result: entry.result || 'success'
          });
        }
      }
    } catch (err) { console.error('[activity] describe failed:', err.message); }
    return origJson(payload);
  };
}
