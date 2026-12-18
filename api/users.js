/**
 * GET    /api/users           → list all accounts (admin only)
 * POST   /api/users           → admin directly creates an account of any role
 *                                body: { username, password, email?, role, linked_name?, notes? }
 *                                (linked_name = the person's complete name; required for viewer_l1)
 * PUT    /api/users           → update a user's role/status/profile (admin only)
 *                                body: { id, role?, status?, email?, linked_name?, notes?, password? }
 * DELETE /api/users?id=123    → permanently delete a user (admin only)
 *
 * ROLES (admin only) — the flexible replacement for Viewer L2. A role = a name + the forms whose records and dashboard
 * its holders may view + whether that is every record or only the holder's own. An account (role 'member', or Associate)
 * can hold several roles:  body { …, role_ids: ['<roleId>', …] }  on POST / PUT /api/users.
 * GET    /api/users?roles=1    → { roles: [{ id, name, description, forms, all_forms, scope, user_count }] }
 * POST   /api/users?roles=1    → create     body: { name, description?, forms?: [formId], all_forms?: bool, scope: 'all'|'own' }
 * PUT    /api/users?roles=1    → update     body: { id, …same fields }
 * DELETE /api/users?roles=1&id → remove a role (it is taken off every account that held it)
 * FEATURE SWITCHES (only the environment administrator — api/_features.js):
 * GET    /api/users?features=1   → { features: [{ id, group, label, desc, on, message }] }
 * PUT    /api/users?features=1   → body { id, on: true|false, message? }  switches one feature
 * ALLOWED EMAIL DOMAINS for work-email sign-up (Executive Administrator only — api/_domains.js):
 * GET    /api/users?domains=1    → { domains: [{ domain, created_at, created_by }] }
 * POST   /api/users?domains=1    → body { domain }   adds one (e.g. "company.co.nz")
 * DELETE /api/users?domains=1&domain=company.co.nz → removes it
 * GET    /api/users?activity=1 → the Activity Log (admin only): newest first, 100 per page.
 *                                optional: category, user, result, q (search), from, to (YYYY-MM-DD), offset, limit (≤5000)
 *                                → { entries, total, users, categories }.   Rows are written by api/_activity.js.
 *
 * ADMIN LEVELS (see api/_admin.js): an account with role 'admin' is either an Executive Administrator (everything — every admin that existed
 * before levels do) or an Operations Administrator. Only an Executive Administrator can create / edit / delete admins, by sending on POST / PUT /api/users
 *   admin_level: 'super' | 'sub'
 *   admin_access: { features: [...], all_forms: bool, forms: [formId], account_types: ['auditor'|'viewer_l1'|'member'], role_ids: [roleId] }
 * An Operations Administrator may call this endpoint too — but only for what it was given: it sees and manages only the accounts that lie
 * entirely inside its departments / account types / roles (never an admin, never itself), cannot change roles, and
 * never receives anything about any admin's access.
 *
 * SAFEGUARDS:
 *  - An admin cannot revoke, demote, or delete their own account (prevents lockout)
 *  - At least one approved Executive Administrator must always remain in the system
 */

import { withActivityLog } from './_activity.js';
import { readTable, appendRow, updateRow, deleteRow } from './_db.js';
import { ACTIVITY_CATEGORIES } from './_activity.js';
import { verifyAdmin, invalidateLiveStatusCache, hashPassword } from './_auth.js';
import { ensureBootstrap } from './_bootstrap.js';
import { listDomains, addDomain, removeDomain, normalizeDomain, validDomain } from './_domains.js';
import { featureBlocked, setSwitch, catalogue } from './_features.js';
import { isEnvAdmin } from './_admin.js';
import { loadForms } from './_forms.js';
import { loadRoles, parseRoleIds, parseFormAccess, anyOwnScope, ROLE_SCOPES, ROLE_HOLDER_TYPES, accountInScope, subAllowedRoleIds, roleInsideForms } from './_roles.js';
import { adminLevelOf, isSubAdmin, isSuperAdmin, adminCan, adminForms, parseAdminAccess, FEATURE_IDS, SUB_ACCOUNT_TYPES } from './_admin.js';

// 'psa' and 'adviser' stay valid so old accounts keep working. Viewer L2 is retired: a supervisor / team lead is now an
// account of type 'member' holding whichever custom roles the admin created for them (api/_roles.js).
const VALID_ROLES = ['pending', 'viewer_l1', 'member', 'auditor', 'admin', 'psa', 'adviser'];
const WORKING_ROLES = ['viewer_l1', 'member', 'auditor', 'admin', 'psa', 'adviser'];
const VALID_STATUSES = ['pending', 'approved', 'revoked'];

function sanitize(v) { return v ? String(v).trim() : ''; }
function publicUser(u, viewer = null) {
  const { password_hash, password_salt, _row, admin_level, admin_access, ...rest } = u;
  const out = { ...rest, role_ids: parseRoleIds(rest.role_ids), form_access: rest.role === 'auditor' ? parseFormAccess(rest.form_access) : null };   // null = every form
  // Only an Executive Administrator is ever shown an admin's level and access — an Operations Administrator never receives them
  if (u.role === 'admin' && viewer && isSuperAdmin(viewer)) { out.admin_level = adminLevelOf(u); out.admin_access = adminLevelOf(u) === 'sub' ? parseAdminAccess(admin_access) : null; }
  return out;
}

/**
 * Checks the level and access an Executive Administrator gave an admin account and returns what to store ({ level, access } as the two
 * cell values). Only 'admin' accounts have them. An Operations Administrator needs at least one feature and at least one department (or
 * "all"); the account types and roles it may hand out must make sense inside those departments.
 */
async function resolveAdminLevel({ finalRole, level, access, current }) {
  if (finalRole !== 'admin') return { level: '', access: '' };
  const wantLevel = level !== undefined ? String(level).toLowerCase() : adminLevelOf(current);
  if (!['super', 'sub'].includes(wantLevel)) return { error: 'Admin level must be "super" or "sub".' };
  if (wantLevel === 'super') return { level: 'super', access: '' };
  const given = access !== undefined ? access : (current && current.admin_access);
  const a = parseAdminAccess(given);
  if (!a.features.length) return { error: 'Give this Operations Administrator at least one feature to use.' };
  const forms = await loadForms({ fresh: true });
  const live = new Set(forms.filter(f => f.status === 'active').map(f => String(f.id)));
  if (!a.all_forms) {
    if (!a.forms.length) return { error: 'Choose at least one department (form) for this Operations Administrator — or “All departments”.' };
    if (access !== undefined && a.forms.some(id => !live.has(id))) return { error: 'One of the chosen departments no longer exists — refresh the page and try again.' };
    a.forms = a.forms.filter(id => live.has(id));
    if (!a.forms.length) return { error: 'Choose at least one department (form) for this Operations Administrator — or “All departments”.' };
  } else a.forms = [];
  const roles = await loadRoles({ fresh: true });
  const known = new Map(roles.map(r => [r.id, r]));
  if (access !== undefined && a.role_ids.some(id => !known.has(id))) return { error: 'One of the chosen roles no longer exists — refresh the page and try again.' };
  a.role_ids = a.role_ids.filter(id => known.has(id));
  const deps = a.all_forms ? null : a.forms;
  const outside = a.role_ids.map(id => known.get(id)).filter(r => !roleInsideForms(r, deps));
  if (outside.length) return { error: `The role “${outside[0].name}” covers forms outside this Operations Administrator's departments. Add those departments, or leave that role out.` };
  if (a.features.some(f => ['users', 'signups'].includes(f)) && !a.account_types.length) return { error: 'Choose which kinds of account this Operations Administrator may manage (Auditor, Associate, Custom roles).' };
  if (a.account_types.includes('member') && !a.role_ids.length) return { error: 'To manage “Custom roles” accounts, tick at least one role this Operations Administrator may hand out.' };
  return { level: 'sub', access: JSON.stringify({ features: a.features, all_forms: a.all_forms, forms: a.forms, account_types: a.account_types, role_ids: a.role_ids }) };
}

/**
 * The forms an auditor may work with (Submit / Records / Dashboard / disputes of those forms). `requested` is the array the
 * admin picked, or null / undefined for "every form". Returns { value } = the text to store ('' = every form) or { error }.
 */
async function resolveFormAccess({ finalRole, requested, current }) {
  if (finalRole !== 'auditor') return { value: '' };                        // only auditors are limited this way
  const wanted = requested !== undefined ? requested : parseFormAccess(current);
  if (wanted === null || wanted === undefined) return { value: '' };
  const ids = parseFormAccess(Array.isArray(wanted) ? wanted : JSON.stringify([]));
  if (!Array.isArray(wanted)) return { error: 'Form access must be a list of forms.' };
  if (!ids.length) return { error: 'Pick at least one form for this auditor — or choose “All forms”.' };
  const live = new Set((await loadForms({ fresh: true })).filter(f => f.status === 'active').map(f => String(f.id)));
  if (requested !== undefined && ids.some(id => !live.has(id))) return { error: 'One of the selected forms no longer exists — refresh the page and try again.' };
  const keep = ids.filter(id => live.has(id));
  return { value: keep.length ? JSON.stringify(keep) : '' };
}

/**
 * Checks the roles an admin picked for an account and returns what to store. Only 'member' and Associate accounts
 * carry roles (an admin or auditor already sees everything), a 'member' needs at least one, and a role that is
 * "own records only" needs the account to have a complete name to match records against.
 */
async function resolveRoleIds({ finalRole, requested, current, linkedName, requireOne = true }) {
  if (!ROLE_HOLDER_TYPES.includes(finalRole)) return { ids: [] };
  const ids = requested !== undefined ? parseRoleIds(requested) : parseRoleIds(current);
  const roles = await loadRoles({ fresh: true });
  const known = new Set(roles.map(r => r.id));
  // a role that was deleted since is simply dropped when nothing new was requested; picking one explicitly is an error
  if (requested !== undefined && ids.some(id => !known.has(id))) return { error: 'One of the selected roles no longer exists — refresh the page and try again.' };
  const live = ids.filter(id => known.has(id));
  if (requireOne && finalRole === 'member' && !live.length) return { error: 'Pick at least one role for this account — it only sees what its roles allow.' };
  if (!sanitize(linkedName) && anyOwnScope(live, roles)) return { error: 'One of these roles shows only the person\'s own records, so the account needs a complete name to match them against.' };
  return { ids: live };
}

/* ── role management helpers ── */
const roleName = v => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 40);
async function validateRoleBody(body, { exceptId = null } = {}) {
  const name = roleName(body.name);
  if (name.length < 2) return { error: 'Give the role a name (at least 2 characters).' };
  const roles = await loadRoles({ fresh: true });
  if (roles.some(r => r.id !== String(exceptId) && r.name.toLowerCase() === name.toLowerCase())) return { error: `A role called "${name}" already exists.` };
  const scope = String(body.scope || 'all');
  if (!ROLE_SCOPES.includes(scope)) return { error: 'Scope must be "all" or "own".' };
  const allForms = body.all_forms === true || body.all_forms === 'true';
  const wanted = [...new Set((Array.isArray(body.forms) ? body.forms : []).map(String))];
  if (!allForms) {
    if (!wanted.length) return { error: 'Choose at least one form this role can view (or tick “All forms”).' };
    const liveIds = new Set((await loadForms({ includeArchived: true })).map(f => f.id));
    if (wanted.some(id => !liveIds.has(id))) return { error: 'One of the chosen forms no longer exists — refresh the page and try again.' };
  }
  return { fields: { name, description: String(body.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 200), forms: JSON.stringify(allForms ? [] : wanted), all_forms: allForms, scope } };
}

async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    await ensureBootstrap();
  } catch (err) {
    return res.status(500).json({ status: 'error', message: 'Server storage is not configured yet: ' + err.message });
  }

  // Feature switches: the Activity Log and User Management can be switched off for everybody but the environment administrator
  // (the switches page and the sign-up domains page are never switched off — they are how it is switched back on).
  if (req.query.activity ? await featureBlocked(req, res, 'activity_log')
      : (!req.query.domains && !req.query.features && await featureBlocked(req, res, 'user_management'))) return;

  // Executive Administrator: everything.  Operations Administrator: only with User Management / sign-up approval / Activity Log, and only inside its scope.
  const admin = await verifyAdmin(req, res, ['users', 'signups', 'activity']);
  if (!admin) return;
  const sub = isSubAdmin(admin);
  const deny = (msg = 'Only the top-level administrator can do this.') => res.status(403).json({ status: 'error', message: msg });
  let scopeRoles = [];      // (Operations Administrator) every active custom role — needed to judge which accounts are inside its scope
  if (sub) { try { scopeRoles = await loadRoles({ fresh: true }); } catch (err) { return res.status(500).json({ status: 'error', message: err.message }); } }
  /** May this admin see / manage this Users row?  Executive Administrator: yes. Operations Administrator: inside its scope AND holding the matching feature. */
  const canManage = u => !sub || (accountInScope(admin, u, scopeRoles) && adminCan(admin, u.role === 'pending' ? 'signups' : 'users'));

  /* ── ?features=1: feature switches — ONLY the administrator account created from the hosting settings ── */
  if (req.query.features) {
    if (!isEnvAdmin(admin)) return res.status(403).json({ status: 'error', message: 'Only the administrator account created for this system (from its hosting settings) can switch features on or off.' });
    try {
      if (req.method === 'GET') return res.status(200).json({ status: 'success', features: await catalogue() });
      if (req.method === 'PUT') {
        const b = req.body || {};
        if (typeof b.on !== 'boolean') return res.status(400).json({ status: 'error', message: 'Send on: true or false.' });
        await setSwitch(String(b.id || ''), b.on, b.message, admin.username);
        return res.status(200).json({ status: 'success', features: await catalogue() });
      }
      return res.status(405).json({ status: 'error', message: 'Method not allowed' });
    } catch (err) {
      if (err.code === 'unknown_feature') return res.status(400).json({ status: 'error', message: err.message });
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  /* ── ?domains=1: the email domains that may register (Executive Administrator only) ── */
  if (req.query.domains) {
    if (sub) return deny();
    try {
      if (req.method === 'GET') return res.status(200).json({ status: 'success', domains: await listDomains() });
      if (req.method === 'POST') {
        const domain = normalizeDomain((req.body || {}).domain);
        if (!validDomain(domain)) return res.status(400).json({ status: 'error', message: 'Enter a domain like company.com (no @, no spaces).' });
        if (!(await addDomain(domain, admin.username))) return res.status(409).json({ status: 'error', message: `${domain} is already on the list.` });
        return res.status(200).json({ status: 'success', domain, domains: await listDomains() });
      }
      if (req.method === 'DELETE') {
        const domain = normalizeDomain(req.query.domain);
        if (!(await removeDomain(domain))) return res.status(404).json({ status: 'error', message: 'That domain is not on the list.' });
        return res.status(200).json({ status: 'success', domains: await listDomains() });
      }
      return res.status(405).json({ status: 'error', message: 'Method not allowed' });
    } catch (err) { return res.status(500).json({ status: 'error', message: err.message }); }
  }

  /* ── GET ?activity=1: the Activity Log ─────────────────────── */
  if (req.method === 'GET' && req.query.activity) {
    if (sub && !adminCan(admin, 'activity')) return deny('Your admin access does not include the Activity Log.');
    try {
      const { category = '', user = '', result = '', q = '', from = '', to = '' } = req.query;
      const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 5000);
      const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
      let all = await readTable('ActivityLog', { fresh: true });
      if (sub) {   // an Operations Administrator sees only what the accounts it manages (and it itself) did — never an admin's activity
        const mine = new Set((await readTable('Users', { fresh: true })).filter(u => accountInScope(admin, u, scopeRoles) && u.role !== 'pending').map(u => String(u.username).toLowerCase()));
        mine.add(String(admin.username).toLowerCase());
        all = all.filter(r => r.username && mine.has(String(r.username).toLowerCase()));
      }
      const users = [...new Set(all.map(r => r.username).filter(Boolean))].sort((a, b) => a.localeCompare(b));
      const needle = String(q).toLowerCase().trim();
      const fromT = from ? new Date(from + 'T00:00:00').getTime() : null;
      const toT = to ? new Date(to + 'T23:59:59.999').getTime() : null;
      const rows = all.filter(r => {
        if (category && r.category !== category) return false;
        if (user && String(r.username).toLowerCase() !== String(user).toLowerCase()) return false;
        if (result && r.result !== result) return false;
        const t = new Date(r.created_at).getTime();
        if (fromT !== null && t < fromT) return false;
        if (toT !== null && t > toT) return false;
        if (needle && ![r.username, r.action, r.target, r.detail, r.category].some(v => String(v || '').toLowerCase().includes(needle))) return false;
        return true;
      }).sort((a, b) => new Date(b.created_at) - new Date(a.created_at) || String(b.id).localeCompare(String(a.id)));
      const entries = rows.slice(offset, offset + limit).map(({ _row, ...r }) => r);
      return res.status(200).json({ status: 'success', entries, total: rows.length, users, categories: ACTIVITY_CATEGORIES });
    } catch (err) {
      console.error('[GET /api/users activity]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  /* ── ROLES (?roles=1): create / edit / remove the roles that can be assigned to accounts ─── */
  if (req.query.roles) {
    try {
      if (req.method === 'GET') {
        if (sub && !adminCan(admin, 'users')) return deny('Your admin access does not include User Management.');
        const [roles, users, forms] = await Promise.all([loadRoles({ fresh: true }), readTable('Users', { fresh: true }), loadForms({ includeArchived: true })]);
        const nameOf = new Map(forms.map(f => [f.id, f.name]));
        // an Operations Administrator sees only the roles it may hand out, and counts only the accounts it manages
        const allowed = sub ? new Set(subAllowedRoleIds(admin, roles)) : null;
        const counted = sub ? users.filter(u => accountInScope(admin, u, scopeRoles)) : users;
        return res.status(200).json({ status: 'success', roles: roles.filter(r => !allowed || allowed.has(r.id)).map(r => ({
          ...r,
          form_names: r.all_forms ? [] : r.forms.map(id => nameOf.get(id) || 'Deleted form'),
          user_count: counted.filter(u => parseRoleIds(u.role_ids).includes(r.id)).length
        })) });
      }
      if (sub) return deny('Only the top-level administrator can create, edit or delete roles.');
      if (req.method === 'POST') {
        const v = await validateRoleBody(req.body || {});
        if (v.error) return res.status(400).json({ status: 'error', message: v.error });
        const row = await appendRow('Roles', { ...v.fields, active: true, created_by: admin.username, updated_at: new Date().toISOString() });
        req.activity = { target: v.fields.name, detail: `scope ${v.fields.scope}, ${v.fields.all_forms ? 'all forms' : parseRoleIds(v.fields.forms).length + ' form(s)'}` };
        return res.status(200).json({ status: 'success', role: { id: String(row.id), name: v.fields.name } });
      }
      const id = String((req.method === 'DELETE' ? req.query.id : (req.body || {}).id) || '');
      if (!id) return res.status(400).json({ status: 'error', message: 'Role ID is required.' });
      const role = (await loadRoles({ fresh: true })).find(r => r.id === id);
      if (!role) return res.status(404).json({ status: 'error', message: 'Role not found — refresh the page and try again.' });
      if (req.method === 'PUT') {
        const v = await validateRoleBody(req.body || {}, { exceptId: id });
        if (v.error) return res.status(400).json({ status: 'error', message: v.error });
        // an "own records" role needs every holder to have a complete name — refuse to silently break someone's access
        if (v.fields.scope === 'own' && role.scope !== 'own') {
          const nameless = (await readTable('Users', { fresh: true })).filter(u => parseRoleIds(u.role_ids).includes(id) && !sanitize(u.linked_name));
          if (nameless.length) return res.status(400).json({ status: 'error', message: `Cannot switch to “own records only”: ${nameless.map(u => u.username).join(', ')} ${nameless.length === 1 ? 'has' : 'have'} no complete name on file. Add one first.` });
        }
        await updateRow('Roles', id, { ...v.fields, updated_at: new Date().toISOString() });
        (await readTable('Users', { fresh: true })).filter(u => parseRoleIds(u.role_ids).includes(id)).forEach(u => invalidateLiveStatusCache(u.id));
        req.activity = { target: v.fields.name, detail: 'role updated' };
        return res.status(200).json({ status: 'success' });
      }
      if (req.method === 'DELETE') {
        await updateRow('Roles', id, { active: false, updated_at: new Date().toISOString() });
        const holders = (await readTable('Users', { fresh: true })).filter(u => parseRoleIds(u.role_ids).includes(id));
        for (const u of holders) {
          await updateRow('Users', u.id, { role_ids: JSON.stringify(parseRoleIds(u.role_ids).filter(x => x !== id)) });
          invalidateLiveStatusCache(u.id);
        }
        req.activity = { target: role.name, detail: `removed from ${holders.length} account(s)` };
        return res.status(200).json({ status: 'success', removed_from: holders.length });
      }
      return res.status(405).json({ status: 'error', message: 'Method not allowed' });
    } catch (err) {
      console.error('[/api/users roles]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  /* ── GET: list all accounts ──────────────────────────────── */
  if (req.method === 'GET') {
    try {
      const users = (await readTable('Users', { fresh: true })).filter(canManage);   // an Operations Administrator: only the accounts inside its scope
      const sorted = [...users].sort((a, b) => {
        const rank = s => (s === 'pending' ? 0 : s === 'approved' ? 1 : 2);
        if (rank(a.status) !== rank(b.status)) return rank(a.status) - rank(b.status);
        return new Date(b.created_at) - new Date(a.created_at);
      });
      return res.status(200).json({ status: 'success', users: sorted.map(u => publicUser(u, admin)) });
    } catch (err) {
      console.error('[GET /api/users]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  /* ── POST: admin creates an account directly ───────────────── */
  if (req.method === 'POST') {
    const { username, password, email, role, linked_name, notes, role_ids, form_access, admin_level, admin_access } = req.body || {};
    if (!username || !password || !role) {
      return res.status(400).json({ status: 'error', message: 'username, password and role are required.' });
    }
    if (!VALID_ROLES.includes(role)) return res.status(400).json({ status: 'error', message: 'Invalid role.' });
    if (sub) {   // an Operations Administrator creates only the account types it was given — never an admin, never a level
      if (!adminCan(admin, 'users')) return deny('Your admin access does not include User Management.');
      if (!parseAdminAccess(admin.admin_access).account_types.includes(role) || admin_level !== undefined || admin_access !== undefined) return deny(`You are not allowed to create ${role} accounts.`);
    }
    if (password.length < 8) return res.status(400).json({ status: 'error', message: 'Password must be at least 8 characters.' });
    if (['psa', 'adviser', 'viewer_l1'].includes(role) && !sanitize(linked_name)) {
      return res.status(400).json({ status: 'error', message: 'Complete name is required for Associate (agent) accounts — it is used to match their audit records.' });
    }

    try {
      const users = await readTable('Users', { fresh: true });
      // Preserve exactly what the admin typed (e.g. "Path" stays "Path") — login,
      // uniqueness, and lookups are already case-insensitive elsewhere (they compare
      // both sides lowercased), so there's no reason to force-lowercase on save.
      const clean = sanitize(username);
      if (users.some(u => String(u.username).toLowerCase() === clean.toLowerCase())) {
        return res.status(409).json({ status: 'error', message: 'Username already exists.' });
      }

      const rr = await resolveRoleIds({ finalRole: role, requested: role_ids, current: [], linkedName: linked_name });
      if (rr.error) return res.status(400).json({ status: 'error', message: rr.error });

      const fa = await resolveFormAccess({ finalRole: role, requested: form_access === undefined ? null : form_access, current: '' });
      if (fa.error) return res.status(400).json({ status: 'error', message: fa.error });

      // everything an Operations Administrator creates must lie inside its departments and roles
      if (sub && !accountInScope(admin, { id: 'new', role, role_ids: JSON.stringify(rr.ids), form_access: fa.value }, scopeRoles)) {
        return deny('This account would reach outside the departments and roles assigned to you.');
      }
      // a new admin is an Executive Administrator unless the Executive Administrator chose Sub (that is what an admin always was before levels)
      const al = await resolveAdminLevel({ finalRole: role, level: admin_level === undefined ? 'super' : admin_level, access: admin_access });
      if (al.error) return res.status(400).json({ status: 'error', message: al.error });

      const { hash, salt } = hashPassword(password);
      const row = await appendRow('Users', {
        username: clean, email: sanitize(email), password_hash: hash, password_salt: salt,
        role, role_ids: JSON.stringify(rr.ids), form_access: fa.value, status: 'approved', linked_name: sanitize(linked_name),
        notes: sanitize(notes), approved_by: admin.username, approved_at: new Date().toISOString(),
        admin_level: al.level, admin_access: al.access
      });
      req.activity = { target: clean, detail: role === 'admin' ? `${al.level} admin` : `role ${role}` };
      return res.status(200).json({ status: 'success', user: publicUser(row, admin) });
    } catch (e) {
      return res.status(500).json({ status: 'error', message: e.message });
    }
  }

  /* ── PUT: approve / change role / revoke / edit profile ────── */
  if (req.method === 'PUT') {
    const { id, role, status, email, linked_name, notes, password, role_ids, form_access, admin_level, admin_access } = req.body || {};
    if (!id) return res.status(400).json({ status: 'error', message: 'User ID is required.' });
    if (sub && (admin_level !== undefined || admin_access !== undefined)) return deny();

    if (role && !VALID_ROLES.includes(role)) return res.status(400).json({ status: 'error', message: 'Invalid role.' });
    if (status && !VALID_STATUSES.includes(status)) return res.status(400).json({ status: 'error', message: 'Invalid status.' });

    if (String(id) === String(admin.id) && (status === 'revoked' || (role && role !== 'admin') || String(admin_level || '').toLowerCase() === 'sub')) {
      return res.status(400).json({ status: 'error', message: 'You cannot revoke or demote your own account.' });
    }

    try {
      const users = await readTable('Users', { fresh: true });
      const target = users.find(u => String(u.id) === String(id));
      if (!target || !canManage(target)) return res.status(404).json({ status: 'error', message: 'User not found.' });   // an Operations Administrator cannot tell accounts outside its scope exist
      if (sub && role && !parseAdminAccess(admin.admin_access).account_types.includes(role)) return deny(`You are not allowed to give an account the ${role} type.`);

      // Auto-approve when assigning a real working role without an explicit status —
      // otherwise picking "auditor" from the dropdown silently leaves the account
      // stuck on 'pending' even though the UI now shows them as an auditor.
      let effectiveStatus = status;
      if (role && WORKING_ROLES.includes(role) && !status && target.status !== 'approved') {
        effectiveStatus = 'approved';
      }
      if (role === 'pending' && !status) effectiveStatus = target.status;

      // Admin level / access (Executive Administrator only — an Operations Administrator was already refused above). Done before the last-admin check
      // because turning the last Executive Administrator into an Operations Administrator removes them just as demoting or revoking would.
      let levelUpdate = null;
      const finalRoleNow = role || target.role;
      if (finalRoleNow === 'admin' && (admin_level !== undefined || admin_access !== undefined || target.role !== 'admin')) {
        levelUpdate = await resolveAdminLevel({ finalRole: 'admin', level: admin_level !== undefined ? admin_level : (target.role === 'admin' ? undefined : 'super'), access: admin_access, current: target });
        if (levelUpdate.error) return res.status(400).json({ status: 'error', message: levelUpdate.error });
      } else if (target.role === 'admin' && role && role !== 'admin') levelUpdate = { level: '', access: '' };   // demoted: no level any more

      // Protect the last remaining Executive Administrator
      const willLoseSuper = isSuperAdmin(target) && target.status === 'approved' &&
        ((role && role !== 'admin') || effectiveStatus === 'revoked' || (levelUpdate && levelUpdate.level === 'sub'));
      if (willLoseSuper) {
        const approvedSupers = users.filter(u => isSuperAdmin(u) && u.status === 'approved');
        if (approvedSupers.length <= 1) {
          return res.status(400).json({ status: 'error', message: 'Cannot remove the last remaining top-level admin. Promote another user to Executive Administrator first.' });
        }
      }

      // Associate can only see records that match their complete name, so refuse to
      // assign it to an account that has no name on file (unless one is supplied now).
      if (role === 'viewer_l1') {
        const nameAfter = linked_name !== undefined ? sanitize(linked_name) : sanitize(target.linked_name);
        if (!nameAfter) {
          return res.status(400).json({ status: 'error', message: 'This account has no complete name. Enter one before setting it to Associate.' });
        }
      }

      // roles an account carries: re-checked whenever its type, its name or its role list changes
      const finalRole = role || target.role;
      const nameAfterAll = linked_name !== undefined ? sanitize(linked_name) : sanitize(target.linked_name);
      let roleIdsUpdate;
      if (role || role_ids !== undefined || linked_name !== undefined) {
        const explicit = !!role || role_ids !== undefined;   // changing only the name must not fail just because roles were since deleted
        const rr = await resolveRoleIds({ finalRole, requested: role_ids, current: target.role_ids, linkedName: nameAfterAll, requireOne: explicit });
        if (rr.error) return res.status(400).json({ status: 'error', message: rr.error });
        roleIdsUpdate = JSON.stringify(rr.ids);
      }

      const updates = {};
      if (role || form_access !== undefined) {   // the auditor's form list: re-checked when it is changed or the account type changes
        const fa = await resolveFormAccess({ finalRole, requested: form_access, current: target.form_access });
        if (fa.error) return res.status(400).json({ status: 'error', message: fa.error });
        if (fa.value !== String(target.form_access || '')) updates.form_access = fa.value;
      }
      if (roleIdsUpdate !== undefined) updates.role_ids = roleIdsUpdate;
      if (levelUpdate) {
        if (levelUpdate.level !== String(target.admin_level || '') ) updates.admin_level = levelUpdate.level;
        if (levelUpdate.access !== String(target.admin_access || '')) updates.admin_access = levelUpdate.access;
      }
      if (role) updates.role = role;
      if (effectiveStatus) {
        updates.status = effectiveStatus;
        if (effectiveStatus === 'approved') { updates.approved_by = admin.username; updates.approved_at = new Date().toISOString(); }
      }
      if (email !== undefined) updates.email = sanitize(email);
      if (linked_name !== undefined) updates.linked_name = sanitize(linked_name);
      if (notes !== undefined) updates.notes = sanitize(notes);
      if (password) {
        if (password.length < 8) return res.status(400).json({ status: 'error', message: 'Password must be at least 8 characters.' });
        const { hash, salt } = hashPassword(password);
        updates.password_hash = hash; updates.password_salt = salt;
      }

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ status: 'error', message: 'Nothing to update.' });
      }

      // what an Operations Administrator leaves behind must still lie inside its departments and roles (it cannot hand out more than it has)
      if (sub && !accountInScope(admin, { ...target, ...updates, id: target.id }, scopeRoles)) {
        return deny('This change would reach outside the departments and roles assigned to you.');
      }

      const updated = await updateRow('Users', target.id, updates);
      invalidateLiveStatusCache(target.id);
      if (levelUpdate && (updates.admin_level !== undefined || updates.admin_access !== undefined)) req.activity = { target: target.username, detail: levelUpdate.level ? `admin level ${levelUpdate.level}` : 'no longer an admin' };

      return res.status(200).json({ status: 'success', user: publicUser(updated, admin) });
    } catch (err) {
      console.error('[PUT /api/users]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  /* ── DELETE: permanently remove a user ────────────────────── */
  if (req.method === 'DELETE') {
    const id = req.query.id;
    if (!id) return res.status(400).json({ status: 'error', message: 'User ID is required.' });
    if (String(id) === String(admin.id)) {
      return res.status(400).json({ status: 'error', message: 'You cannot delete your own account.' });
    }

    try {
      const users = await readTable('Users', { fresh: true });
      const target = users.find(u => String(u.id) === String(id));
      if (!target || !canManage(target)) return res.status(404).json({ status: 'error', message: 'User not found.' });
      if (sub && !adminCan(admin, 'users')) return deny('Your admin access does not include deleting accounts.');

      if (isSuperAdmin(target) && target.status === 'approved') {
        const approvedSupers = users.filter(u => isSuperAdmin(u) && u.status === 'approved');
        if (approvedSupers.length <= 1) {
          return res.status(400).json({ status: 'error', message: 'Cannot delete the last remaining top-level admin.' });
        }
      }

      req.activity = { target: target.username, detail: `role ${target.role}` };   // for the Activity Log
      const ok = await deleteRow('Users', id);
      if (!ok) return res.status(404).json({ status: 'error', message: 'User not found.' });
      invalidateLiveStatusCache(id);

      return res.status(200).json({ status: 'success', message: 'User deleted.' });
    } catch (err) {
      console.error('[DELETE /api/users]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  return res.status(405).json({ status: 'error', message: 'Method not allowed' });
}

export default withActivityLog('users', handler);
