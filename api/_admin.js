/**
 * Admin levels — the top-level (Super) admin and the Operations Administrators it creates
 * ─────────────────────────────────────────────────────────────────────────
 * Every account with role='admin' has a LEVEL (Users.admin_level):
 *
 *   super  (or empty — every admin created before levels existed)   → can do everything in the system, and is the only
 *                                                                      one who can create / edit / remove admins.
 *   sub                                                              → can use only what the Executive Administrator assigned
 *                                                                      (Users.admin_access, JSON):
 *        features       which parts of the system it may use (ADMIN_FEATURES below)
 *        all_forms / forms   its DEPARTMENTS: the audit forms (PSA, Adviser, any Form Builder form) it works with.
 *                       Every feature only ever applies to these forms.
 *        account_types  the kinds of account it may create / manage (auditor, viewer_l1, member)
 *        role_ids       the custom Roles (User Management → Roles) it may hand out to those accounts
 *
 * An Operations Administrator never sees, lists or edits an admin account — so it cannot see another admin's access, and what one
 * Operations Administrator changes never changes what another one sees or may do. Anything not explicitly granted is refused:
 * an unreadable access cell grants nothing (fail closed).
 *
 * This file is pure (no imports) so every API file can use it.
 */

export const ADMIN_FEATURES = [
  { id: 'dashboard',       label: 'Dashboard',            hint: 'View the dashboards of the assigned departments' },
  { id: 'submit',          label: 'Submit Audit',         hint: 'Submit audits and upload checklists for the assigned departments' },
  { id: 'records',         label: 'Records',              hint: 'View, edit, delete and restore the records of the assigned departments' },
  { id: 'disputes',        label: 'Disputes',             hint: 'Handle the disputes raised on the assigned departments' },
  { id: 'users',           label: 'User Management',      hint: 'Create, edit and remove accounts inside the assigned departments and roles' },
  { id: 'signups',         label: 'Approve new sign-ups', hint: 'See and approve people who registered themselves (they are then placed inside the assigned departments and roles)' },
  { id: 'reference',       label: 'Reference Data',       hint: 'Edit the dropdown lists the assigned departments use' },
  { id: 'forms',           label: 'Form Builder',         hint: 'Edit the settings of the assigned departments’ forms' },
  { id: 'password_resets', label: 'Password Resets',      hint: 'Set new passwords for accounts the Operations Administrator manages' },
  { id: 'activity',        label: 'Activity Log',         hint: 'See what the accounts the Operations Administrator manages did' },
  { id: 'settings',        label: 'Settings',             hint: 'Dashboard charts and dispute window of the assigned departments' }
];
export const FEATURE_IDS = ADMIN_FEATURES.map(f => f.id);
/** Account types an Operations Administrator can be allowed to manage (never admin; the old psa / adviser types stay Executive Administrator only) */
export const SUB_ACCOUNT_TYPES = ['auditor', 'viewer_l1', 'member'];
export const ADMIN_LEVELS = ['super', 'sub'];

/** 'super' | 'sub' for an admin account, null for anyone else. A blank / unknown level is the original, all-powerful admin. */
export const adminLevelOf = u => (!u || u.role !== 'admin' ? null : String(u.admin_level || '').trim().toLowerCase() === 'sub' ? 'sub' : 'super');
export const isSuperAdmin = u => adminLevelOf(u) === 'super';
export const isSubAdmin = u => adminLevelOf(u) === 'sub';

const emptyAccess = () => ({ features: [], all_forms: false, forms: [], account_types: [], role_ids: [] });
const strList = v => (Array.isArray(v) ? [...new Set(v.map(String).map(x => x.trim()).filter(Boolean))] : []);

/** Users.admin_access (JSON text or object) → a clean access object. Anything unreadable → nothing granted. */
export function parseAdminAccess(raw) {
  let o = raw;
  if (typeof raw === 'string') { try { o = JSON.parse(raw || '{}'); } catch { return emptyAccess(); } }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return emptyAccess();
  return {
    features: strList(o.features).filter(f => FEATURE_IDS.includes(f)),
    all_forms: o.all_forms === true,
    forms: strList(o.forms),
    account_types: strList(o.account_types).filter(t => SUB_ACCOUNT_TYPES.includes(t)),
    role_ids: strList(o.role_ids)
  };
}

/** May this account use `feature`?  Executive Administrator: always.  Operations Administrator: only if assigned.  Anyone else: no. */
export function adminCan(session, feature) {
  const level = adminLevelOf(session);
  if (level === 'super') return true;
  if (level !== 'sub') return false;
  return parseAdminAccess(session.admin_access).features.includes(feature);
}

/** The forms ("departments") this admin works with: null = every form (Executive Administrator, or an Operations Administrator given all), else the list of ids. */
export function adminForms(session) {
  const level = adminLevelOf(session);
  if (level === 'super') return null;
  if (level !== 'sub') return [];
  const a = parseAdminAccess(session.admin_access);
  return a.all_forms ? null : a.forms;
}
export function adminMayUseForm(session, formId) {
  const list = adminForms(session);
  return list === null || list.includes(String(formId));
}

/**
 * Route guard for features of a page that already let admins in: refuses (403) an Operations Administrator who was not given `feature`
 * and returns false. Executive Administrators, auditors and every other account pass untouched — their own checks still apply.
 */
export function featureOk(session, res, feature) {
  if (!isSubAdmin(session) || adminCan(session, feature)) return true;
  res.status(403).json({ status: 'error', message: 'Your admin access does not include this feature.' });
  return false;
}

/** What the browser needs to build an Operations Administrator's menu — nothing about any other admin. */
export function publicAdminAccess(session) {
  const level = adminLevelOf(session);
  if (!level) return null;
  if (level === 'super') return { level, features: FEATURE_IDS.slice(), all_forms: true, forms: [], account_types: SUB_ACCOUNT_TYPES.slice(), role_ids: [] };
  return { level, ...parseAdminAccess(session.admin_access) };
}

/**
 * The administrator account that was created from the FIRST_ADMIN_USERNAME environment variable on the hosting
 * platform (Vercel). It is the only account allowed to import old audit records. Checked on the server every time.
 */
export function isEnvAdmin(session) {
  const envName = String(process.env.FIRST_ADMIN_USERNAME || '').trim().toLowerCase();
  return !!envName && !!session && session.role === 'admin' && isSuperAdmin(session)
    && String(session.username || '').trim().toLowerCase() === envName;
}
