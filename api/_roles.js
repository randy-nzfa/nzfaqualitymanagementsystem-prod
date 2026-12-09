/**
 * Custom roles — flexible, admin-defined access (replaces the fixed "Viewer L2")
 * ───────────────────────────────────────────────────────────────────────────────
 * An admin creates roles in User Management and assigns one or several to an account. A role says:
 *   forms      which audit forms' RECORDS and DASHBOARD its holders may view (or all_forms = every form, new ones too)
 *   scope      'all' → every record of those forms      'own' → only records that carry the viewer's own complete name
 * A user's access to a form is the most generous of everything they hold ('all' beats 'own'). Roles only ever grant
 * READ access; writing stays with admin / auditor.
 *
 * Who gets what, per form  →  accessFor(session, formId)  =  'all' | 'own' | null
 *   admin                              'all' on every form
 *   auditor                            'all' on every form — or only on the forms the admin assigned to this auditor
 *                                      (Users.form_access; empty = every form). That one list decides what the auditor can
 *                                      submit, edit, see in Records and see in the Dashboard.
 *   viewer_l1 (agent)                  'own' on every form
 *   psa / adviser (old accounts)       'own' on their one form
 *   member + any other account that    whatever its assigned roles grant (Users.role_ids)
 *   holds roles
 *   viewer_l2 / viewer (retired)       migrated by migrateLegacyViewers(); until then treated as 'all' so nobody is locked out
 */

import { readTable, appendRow, updateRow } from './_db.js';
import { loadForms } from './_forms.js';
import { isSubAdmin, adminCan, adminForms, adminMayUseForm, parseAdminAccess } from './_admin.js';

export const LEGACY_VIEWER_ROLES = ['viewer', 'viewer_l2'];
export const ROLE_SCOPES = ['all', 'own'];
/** Account types that may also carry custom roles (admin / auditor already see everything) */
export const ROLE_HOLDER_TYPES = ['member', 'viewer_l1'];
export const FORMER_L2_ROLE_NAME = 'Former Viewer L2 (all forms)';

/**
 * Users.form_access (auditors only): '' / missing = unrestricted → null;  otherwise the array of form ids the auditor
 * may work with. Anything that is not a valid JSON array of ids counts as unrestricted, so a bad cell never locks anyone out.
 */
export function parseFormAccess(v) {
  let arr = v;
  if (typeof v === 'string') { if (!v.trim()) return null; try { arr = JSON.parse(v); } catch { return null; } }
  return Array.isArray(arr) ? [...new Set(arr.map(String).filter(Boolean))] : null;
}
/**
 * True unless this session is an auditor the admin restricted to certain forms — or an Operations Administrator whose departments do not
 * include `formId` — and `formId` is not one of them. (Name kept: every records / dashboard / dispute / checklist route
 * already calls it, so an Operations Administrator's departments are enforced everywhere without touching those routes.)
 */
export function auditorMayUse(session, formId) {
  if (session && session.role === 'admin') return adminMayUseForm(session, formId);   // Executive Administrator: always true
  if (!session || session.role !== 'auditor') return true;
  const list = parseFormAccess(session.form_access);
  return list === null || list.includes(String(formId));
}

/** What an Operations Administrator may view of a form: only its departments, and only if it was given Records or Dashboard. */
const subAdminAccess = (session, formId) => (adminMayUseForm(session, formId) && (adminCan(session, 'records') || adminCan(session, 'dashboard')) ? 'all' : null);

/** Users.role_ids is stored as JSON text; accept an array too. Always returns an array of strings. */
export function parseRoleIds(v) {
  let arr = v;
  if (typeof v === 'string') { try { arr = JSON.parse(v || '[]'); } catch { arr = []; } }
  return Array.isArray(arr) ? [...new Set(arr.map(String).filter(Boolean))] : [];
}

function shapeRole(r) {
  return {
    id: String(r.id), name: r.name || '', description: r.description || '',
    forms: parseRoleIds(r.forms), all_forms: r.all_forms === true,
    scope: r.scope === 'own' ? 'own' : 'all',
    created_at: r.created_at, updated_at: r.updated_at, created_by: r.created_by || ''
  };
}

/** Active (not removed) roles, A→Z */
export async function loadRoles({ fresh = false } = {}) {
  return (await readTable('Roles', { fresh })).filter(r => r.active !== false).map(shapeRole)
    .sort((a, b) => a.name.localeCompare(b.name));
}

const coversForm = (role, formId) => role.all_forms || role.forms.includes(formId);

/** Pure rule: the access one session has to one form, given the active roles. */
export function resolveAccess(session, formId, roles) {
  const role = session && session.role;
  if (role === 'admin') return isSubAdmin(session) ? subAdminAccess(session, formId) : 'all';
  if (role === 'auditor') return auditorMayUse(session, formId) ? 'all' : null;
  if (LEGACY_VIEWER_ROLES.includes(role)) return 'all';
  let best = null;
  const grant = a => { if (a === 'all') best = 'all'; else if (a === 'own' && best !== 'all') best = 'own'; };
  if (role === 'viewer_l1') grant('own');
  if (role === 'psa' && formId === 'psa') grant('own');
  if (role === 'adviser' && formId === 'adviser') grant('own');
  if (ROLE_HOLDER_TYPES.includes(role)) {
    const ids = parseRoleIds(session.role_ids);
    for (const r of roles) if (ids.includes(r.id) && coversForm(r, formId)) grant(r.scope);
  }
  return best;
}

/** 'all' | 'own' | null — what this session may view of one form's records / dashboard */
export async function accessFor(session, formId) {
  const role = session && session.role;
  if (role === 'admin') return isSubAdmin(session) ? subAdminAccess(session, formId) : 'all';
  if (LEGACY_VIEWER_ROLES.includes(role)) return 'all';
  if (role === 'auditor') return auditorMayUse(session, formId) ? 'all' : null;
  const needRoles = ROLE_HOLDER_TYPES.includes(role) && parseRoleIds(session.role_ids).length > 0;
  return resolveAccess(session, String(formId), needRoles ? await loadRoles() : []);
}

/** { formId: 'all' | 'own' } for every live form the session can view anything of, plus the role names it holds */
export async function accessSummary(session) {
  const forms = await loadForms();
  const ids = parseRoleIds(session.role_ids);
  const roles = await loadRoles();
  const access = {};
  for (const f of forms) {
    const a = resolveAccess(session, f.id, roles);
    if (a) access[f.id] = a;
  }
  const held = ROLE_HOLDER_TYPES.includes(session.role) ? roles.filter(r => ids.includes(r.id)).map(r => ({ id: r.id, name: r.name })) : [];
  return { access, roles: held };
}

/** True when any of the roles with these ids is "own records only" (so the account needs a complete name) */
export const anyOwnScope = (ids, roles) => roles.some(r => ids.includes(r.id) && r.scope === 'own');

/**
 * Viewer L2 was retired. Anyone still holding it (or the plain 'viewer' of the very first version) becomes a
 * 'member' holding one auto-created role that covers every form with every record — exactly what they could see
 * before. The admin can edit or delete that role afterwards. Safe to run repeatedly; does nothing once migrated.
 */
export async function migrateLegacyViewers() {
  const users = await readTable('Users', { fresh: true });
  const legacy = users.filter(u => LEGACY_VIEWER_ROLES.includes(u.role));
  if (!legacy.length) return 0;
  const existing = (await readTable('Roles', { fresh: true })).find(r => r.active !== false && r.name === FORMER_L2_ROLE_NAME);
  const now = new Date().toISOString();
  const role = existing || await appendRow('Roles', {
    name: FORMER_L2_ROLE_NAME,
    description: 'Created automatically when Viewer L2 was retired. Everyone who was a Viewer L2 keeps seeing every form. Edit or delete this role any time.',
    forms: '[]', all_forms: true, scope: 'all', active: true, created_by: 'system', updated_at: now
  });
  for (const u of legacy) await updateRow('Users', u.id, { role: 'member', role_ids: JSON.stringify([String(role.id)]) });
  return legacy.length;
}


/* ── Operations Administrator scope: which roles it may hand out and which accounts it may manage ─────────────────────────────────
 * A role lies inside an Operations Administrator's departments when every form it covers is one of them ("all forms" roles only fit a
 * Operations Administrator that has every department). Accounts are managed only when EVERYTHING they hold lies inside that scope, so
 * an account that spans beyond (an auditor on other departments' forms, a role from elsewhere) is never touched. */
export const roleInsideForms = (role, forms) => forms === null || (!role.all_forms && role.forms.every(id => forms.includes(id)));

/** Ids of the custom roles this Operations Administrator may assign (assigned to it AND still inside its departments) */
export function subAllowedRoleIds(session, roles) {
  if (!isSubAdmin(session)) return [];
  const a = parseAdminAccess(session.admin_access), deps = adminForms(session);
  return roles.filter(r => a.role_ids.includes(r.id) && roleInsideForms(r, deps)).map(r => r.id);
}

/** May this Operations Administrator see and manage this Users row?  (Never an admin, never itself.) */
export function accountInScope(session, user, roles) {
  if (!isSubAdmin(session) || !user) return false;
  if (user.role === 'admin' || String(user.id) === String(session.id)) return false;
  const a = parseAdminAccess(session.admin_access);
  if (user.role === 'pending') return a.features.includes('signups');
  if (!a.account_types.includes(user.role)) return false;
  const deps = adminForms(session);
  if (user.role === 'auditor') {
    const fa = parseFormAccess(user.form_access);
    if (fa === null) return deps === null;                 // an auditor on every form is only inside an Operations Administrator that has every department
    return fa.every(id => deps === null || deps.includes(id));
  }
  const allowed = subAllowedRoleIds(session, roles);
  return parseRoleIds(user.role_ids).every(id => allowed.includes(id));
}
