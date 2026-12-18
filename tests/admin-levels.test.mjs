/**
 * Admin levels — run the REAL api/*.js files against the in-memory Sheets fake.
 *
 *   Executive Administrator   (every admin that existed before levels, plus any the top-level admin creates as "super") → everything.
 *   Operations Administrator     → only the features, departments (audit forms), account types and roles the Executive Administrator assigned;
 *                   never sees an admin, never sees another Operations Administrator's access, and what it changes never changes what
 *                   another Operations Administrator sees or may do.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildApi, fake } from './helpers/build-api.mjs';

const { imp } = buildApi();
const sheets = await imp('_db.js');
const auth = await imp('_auth.js');
const F = await imp('_forms.js');
const A = await imp('_admin.js');
const chat = await imp('chat.js');
const routes = {
  users: (await imp('users.js')).default, auth: (await imp('auth.js')).default, audits: (await imp('audits.js')).default,
  adviser: (await imp('adviser-audits.js')).default, forms: (await imp('forms.js')).default, stats: (await imp('stats.js')).default,
  reference: (await imp('reference.js')).default, disputes: (await imp('disputes.js')).default
};

let tokens, ids, n = 0;

/** a Users row + its sign-in token (the live-status cache outlives fake.reset(), so it is cleared for every new row) */
async function mk(username, role, over = {}) {
  const u = await sheets.appendRow('Users', { id: 'u-' + username, username, role, status: 'approved', linked_name: '', role_ids: '[]', ...over });
  auth.invalidateLiveStatusCache(u.id);
  ids[username] = u.id;
  return auth.createToken(u);
}
async function call(route, who, method, { query = {}, body } = {}) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  const token = typeof who === 'string' && who.includes('.') ? who : tokens[who];
  await routes[route]({ method, query, body, headers: { 'x-session-token': token } }, res);
  await new Promise(r => setTimeout(r, 2));
  return res;
}
const users = (who, query = {}) => call('users', who, 'GET', { query });
const names = async who => (await users(who)).body.users.map(u => u.username).sort();
const roleApi = (who, method, body, query = {}) => call('users', who, 'POST' === method || 'PUT' === method || 'DELETE' === method || 'GET' === method ? method : method, { query: { roles: '1', ...query }, body });
const makeRole = async (name, forms, over = {}) => (await roleApi('admin', 'POST', { name, forms, scope: 'all', ...over })).body.role;

/** the Executive Administrator creates an Operations Administrator through the real endpoint, so validation is exercised too */
async function makeSub(name, access, over = {}) {
  const r = await call('users', 'admin', 'POST', { body: { username: name, password: 'long-enough-1', role: 'admin', admin_level: 'sub', admin_access: access, ...over } });
  if (r.code === 200) { auth.invalidateLiveStatusCache(r.body.user.id); ids[name] = r.body.user.id; tokens[name] = auth.createToken({ id: r.body.user.id, username: name, role: 'admin' }); }
  return r;
}
const FULL = ['dashboard', 'submit', 'records', 'disputes', 'users', 'signups', 'reference', 'forms', 'password_resets', 'activity', 'settings'];
const psaAccess = (over = {}) => ({ features: FULL, forms: ['psa'], role_ids: [], ...over, account_types: over.account_types || (over.role_ids && over.role_ids.length ? ['auditor', 'viewer_l1', 'member'] : ['auditor', 'viewer_l1']) });

beforeEach(async () => {
  fake.reset(); sheets.resetCaches();
  await sheets.ensureSchema(); await F.ensureBuiltinForms();
  ids = {}; tokens = {};
  tokens.admin = await mk('admin', 'admin');                 // an original admin: no level written → Super
  tokens.aud = await mk('aud', 'auditor');
});

/* ───────────────────────── levels ───────────────────────── */

test('an admin with no level (every admin from before levels) is an Executive Administrator and keeps every power', async () => {
  assert.equal(A.adminLevelOf({ role: 'admin' }), 'super');
  assert.equal(A.adminLevelOf({ role: 'admin', admin_level: '' }), 'super');
  assert.equal(A.adminLevelOf({ role: 'auditor' }), null);
  assert.equal((await users('admin')).code, 200);
  assert.equal((await roleApi('admin', 'POST', { name: 'Team', forms: ['psa'], scope: 'all' })).code, 200);
  const me = await call('auth', 'admin', 'GET', { query: { action: 'me' } });
  assert.equal(me.body.admin.level, 'super');
  assert.deepEqual(me.body.admin.features.sort(), [...FULL].sort());
  assert.equal((await call('auth', 'aud', 'GET', { query: { action: 'me' } })).body.admin, null);
});

test('a new admin is an Executive Administrator unless the Executive Administrator chooses Sub — and a plain "admin" account keeps working as before', async () => {
  const r = await call('users', 'admin', 'POST', { body: { username: 'boss2', password: 'long-enough-1', role: 'admin' } });
  assert.equal(r.code, 200);
  const row = (await sheets.readTable('Users', { fresh: true })).find(u => u.username === 'boss2');
  assert.equal(row.admin_level, 'super'); assert.equal(row.admin_access, '');
  assert.equal(r.body.user.admin_level, 'super');
  assert.equal((await call('users', 'admin', 'POST', { body: { username: 'x1', password: 'long-enough-1', role: 'admin', admin_level: 'god' } })).code, 400);
});

/* ───────────────────────── creating an Operations Administrator ───────────────────────── */

test('creating an Operations Administrator: needs a feature, a department, sensible account types — and roles that fit its departments', async () => {
  const both = await makeRole('Both teams', ['psa', 'adviser']), psaOnly = await makeRole('PSA team', ['psa']), allForms = await makeRole('Everything', [], { all_forms: true });
  const bad = async (access, re) => { const r = await makeSub('s' + ++n, access); assert.equal(r.code, 400, JSON.stringify(access)); assert.match(r.body.message, re); };
  await bad({ features: [], forms: ['psa'] }, /at least one feature/);
  await bad({ features: ['records'], forms: [] }, /at least one department/);
  await bad({ features: ['records'], forms: ['ghost'] }, /no longer exists/);
  await bad({ features: ['records'], forms: ['psa'], role_ids: ['nope'] }, /no longer exists/);
  await bad({ features: ['users'], forms: ['psa'] }, /kinds of account/);
  await bad({ features: ['users'], forms: ['psa'], account_types: ['member'] }, /tick at least one role/);
  await bad({ features: ['users'], forms: ['psa'], account_types: ['member'], role_ids: [both.id] }, /outside this Operations Administrator's departments/);
  await bad({ features: ['users'], forms: ['psa'], account_types: ['member'], role_ids: [allForms.id] }, /outside this Operations Administrator's departments/);
  assert.equal((await makeSub('ok1', { features: ['users'], forms: ['psa'], account_types: ['member'], role_ids: [psaOnly.id] })).code, 200);
  assert.equal((await makeSub('ok2', { features: ['users'], all_forms: true, account_types: ['member'], role_ids: [allForms.id, both.id] })).code, 200);   // an Operations Administrator with every department can hand out any role
  // unknown features and account types are simply dropped, never stored
  await makeSub('ok3', { features: ['records', 'nuke'], forms: ['psa'], account_types: ['admin', 'auditor'] });
  const row = (await sheets.readTable('Users', { fresh: true })).find(u => u.username === 'ok3');
  assert.deepEqual(JSON.parse(row.admin_access), { features: ['records'], all_forms: false, forms: ['psa'], account_types: ['auditor'], role_ids: [] });
  assert.equal(row.admin_level, 'sub');
});

test('only the Executive Administrator sees an admin\'s level and access; the list shows it for every admin', async () => {
  await makeSub('sub1', psaAccess());
  const list = (await users('admin')).body.users;
  const sub1 = list.find(u => u.username === 'sub1');
  assert.equal(sub1.admin_level, 'sub'); assert.deepEqual(sub1.admin_access.forms, ['psa']); assert.ok(sub1.admin_access.features.includes('records'));
  assert.equal(list.find(u => u.username === 'admin').admin_level, 'super');
  assert.equal(list.find(u => u.username === 'aud').admin_level, undefined);
});

test('level and access can be changed later, and demoting an admin clears them', async () => {
  const s = (await makeSub('sub1', psaAccess({ features: ['records'] }))).body.user;
  const up = await call('users', 'admin', 'PUT', { body: { id: s.id, admin_access: psaAccess({ features: ['records', 'dashboard'], forms: ['psa', 'adviser'] }) } });
  assert.equal(up.code, 200); assert.deepEqual(up.body.user.admin_access.forms, ['psa', 'adviser']);
  assert.equal((await call('users', 'admin', 'PUT', { body: { id: s.id, admin_level: 'super' } })).body.user.admin_access, null);
  const row = () => sheets.readTable('Users', { fresh: true }).then(r => r.find(u => u.id === s.id));
  assert.equal((await row()).admin_access, '');
  assert.equal((await call('users', 'admin', 'PUT', { body: { id: s.id, role: 'auditor' } })).code, 200);
  assert.equal((await row()).admin_level, '');
});

test('the last top-level admin can never be demoted, revoked or deleted — Operations Administrators do not count', async () => {
  await makeSub('sub1', psaAccess());
  const self = ids.admin;
  assert.match((await call('users', 'admin', 'PUT', { body: { id: self, admin_level: 'sub', admin_access: psaAccess() } })).body.message, /cannot revoke or demote/);
  assert.equal((await call('users', 'admin', 'DELETE', { query: { id: self } })).code, 400);
  // a second Executive Administrator makes it possible; the new one can then not demote itself, and neither can the last one left
  const b = (await call('users', 'admin', 'POST', { body: { username: 'boss2', password: 'long-enough-1', role: 'admin' } })).body.user;
  tokens.boss2 = auth.createToken(b);
  assert.equal((await call('users', 'boss2', 'PUT', { body: { id: self, admin_level: 'sub', admin_access: psaAccess() } })).code, 200);
  assert.equal((await call('users', 'boss2', 'PUT', { body: { id: b.id, admin_level: 'sub', admin_access: psaAccess() } })).code, 400);
  assert.equal((await call('users', 'boss2', 'DELETE', { query: { id: b.id } })).code, 400);
});

/* ───────────────────────── what an Operations Administrator can never do ───────────────────────── */

test('an Operations Administrator cannot do anything reserved for the top-level admin, even with every feature', async () => {
  const r = await makeRole('PSA team', ['psa']);
  await makeSub('sub1', psaAccess({ role_ids: [r.id] }));
  const sub = 'sub1';
  assert.equal((await roleApi(sub, 'POST', { name: 'Mine', forms: ['psa'], scope: 'all' })).code, 403);
  assert.equal((await roleApi(sub, 'PUT', { id: r.id, name: 'Renamed', forms: ['psa'], scope: 'all' })).code, 403);
  assert.equal((await roleApi(sub, 'DELETE', undefined, { id: r.id })).code, 403);
  assert.equal((await call('forms', sub, 'POST', { body: { name: 'New form' } })).code, 403);
  assert.equal((await call('forms', sub, 'DELETE', { query: { id: 'psa' } })).code, 403);
  assert.equal((await call('forms', sub, 'PUT', { body: { id: 'psa', restore: true } })).code, 403);
  assert.equal((await call('reference', sub, 'POST', { body: { action: 'create_list', name: 'Branches' } })).code, 403);
  assert.equal((await call('auth', sub, 'PUT', { query: { branding: '1' }, body: {} })).code, 403);          // logo / login picture / colours
  assert.equal((await call('users', sub, 'POST', { body: { username: 'evil', password: 'long-enough-1', role: 'admin' } })).code, 403);
  assert.equal((await call('users', sub, 'POST', { body: { username: 'evil', password: 'long-enough-1', role: 'auditor', admin_level: 'super' } })).code, 403);
  assert.equal((await call('users', sub, 'PUT', { body: { id: ids.aud, admin_level: 'sub' } })).code, 403);
  assert.equal((await call('users', sub, 'PUT', { body: { id: ids.sub1, role: 'admin', admin_level: 'super' } })).code, 403);   // cannot promote itself
  const me = (await sheets.readTable('Users', { fresh: true })).find(u => u.username === 'sub1');
  assert.equal(me.admin_level, 'sub');
});

test('an Operations Administrator without a feature is refused it — even when it knows the address', async () => {
  await makeSub('onlyrec', psaAccess({ features: ['records'] }));
  const t = 'onlyrec';
  assert.equal((await call('audits', t, 'GET')).code, 200);                                                   // Records: yes
  assert.equal((await call('stats', t, 'GET', { query: { type: 'psa' } })).code, 403);                         // Dashboard: no
  assert.equal((await call('audits', t, 'POST', { body: { policyNumber: 'P1' } })).code, 403);                 // Submit Audit: no
  assert.equal((await call('disputes', t, 'GET')).code, 403);                                                  // Disputes: no
  assert.equal((await users(t)).code, 403);                                                                    // User Management: no
  assert.equal((await call('reference', t, 'GET', { query: { admin: '1' } })).code, 403);
  assert.equal((await call('auth', t, 'GET', { query: { action: 'requests' } })).code, 403);
  assert.equal((await users(t, { activity: '1' })).code, 403);
  assert.equal((await call('stats', t, 'PUT', { query: { chart_types: '1' }, body: { charts: { all: {}, forms: {} } } })).code, 403);
  await makeSub('onlydash', psaAccess({ features: ['dashboard'] }));
  assert.equal((await call('stats', 'onlydash', 'GET', { query: { type: 'psa' } })).code, 200);
  assert.equal((await call('audits', 'onlydash', 'GET')).code, 403);
});

test('an Operations Administrator only works with its own departments — the other forms do not exist for it', async () => {
  await makeSub('psaSub', psaAccess());
  const t = 'psaSub';
  assert.equal((await call('audits', t, 'GET')).code, 200);
  assert.equal((await call('adviser', t, 'GET')).code, 403);
  assert.equal((await call('stats', t, 'GET', { query: { type: 'adviser' } })).code, 403);
  assert.equal((await call('stats', t, 'GET', { query: { type: 'psa' } })).code, 200);
  const list = (await call('forms', t, 'GET', { query: { all: '1' } })).body.forms;
  assert.deepEqual(list.map(f => f.id), ['psa']);
  assert.equal((await call('forms', t, 'GET', { query: { id: 'adviser' } })).code, 404);
  const full = (await call('forms', 'admin', 'GET', { query: { all: '1' } })).body.forms;
  assert.ok(full.length >= 2);
  // a department can be added to a custom form too
  const claims = (await call('forms', 'admin', 'POST', { body: { name: 'Claims' } })).body.form;
  assert.equal((await call('forms', t, 'GET', { query: { records: '1', form: claims.id } })).code, 403);
  await call('users', 'admin', 'PUT', { body: { id: ids.psaSub, admin_access: psaAccess({ forms: ['psa', claims.id] }) } });
  auth.invalidateLiveStatusCache(ids.psaSub);
  assert.equal((await call('forms', t, 'GET', { query: { records: '1', form: claims.id } })).code, 200);
  // "all departments" includes forms created later
  await makeSub('allSub', { features: ['records'], all_forms: true });
  assert.equal((await call('adviser', 'allSub', 'GET')).code, 200);
});

test('Submit Audit and Records are separate: an Operations Administrator with Submit can add an audit but not edit or delete one', async () => {
  const body = { policyNumber: 'PER-9', program: 'Scheme', caseType: 'Renewal', policyServiceAssociate: 'Juan', dateOfAssessment: '2026-10-01', auditor: 'Ann', insurer: 'Acme', score: 80, missedActions: 'None' };
  await makeSub('submitter', psaAccess({ features: ['submit'] }));
  const made = await call('audits', 'submitter', 'POST', { body });
  assert.equal(made.code, 200);
  assert.equal((await call('audits', 'submitter', 'GET')).code, 403);
  assert.equal((await call('audits', 'submitter', 'PUT', { body: { ...body, id: made.body.id || made.body.data?.id || '1' } })).code, 403);
  assert.equal((await call('audits', 'submitter', 'GET', { query: { bin: '1' } })).code, 403);
  await makeSub('advSubmitter', { ...psaAccess({ features: ['submit'] }), forms: ['adviser'] });
  assert.equal((await call('audits', 'advSubmitter', 'POST', { body })).code, 403);                           // PSA is not its department
});

/* ───────────────────────── User Management scope ───────────────────────── */

async function world() {
  const rp = await makeRole('PSA team', ['psa']), ra = await makeRole('Adviser team', ['adviser']), rb = await makeRole('Both', ['psa', 'adviser']);
  const row = (name, role, over = {}) => mk(name, role, over);
  await row('audPSA', 'auditor', { form_access: JSON.stringify(['psa']) });
  await row('audAll', 'auditor');
  await row('audAdv', 'auditor', { form_access: JSON.stringify(['adviser']) });
  await row('agentRP', 'viewer_l1', { linked_name: 'Juan', role_ids: JSON.stringify([rp.id]) });
  await row('agentPlain', 'viewer_l1', { linked_name: 'Maria' });
  await row('memRP', 'member', { role_ids: JSON.stringify([rp.id]) });
  await row('memRA', 'member', { role_ids: JSON.stringify([ra.id]) });
  await row('memRB', 'member', { role_ids: JSON.stringify([rb.id]) });
  await row('oldPSA', 'psa', { linked_name: 'Pia' });
  await row('newbie', 'pending', { status: 'pending' });
  await row('boss2', 'admin');
  return { rp, ra, rb };
}

test('an Operations Administrator sees and manages only the accounts that lie entirely inside its departments and roles — never an admin', async () => {
  const { rp } = await world();
  await makeSub('psaSub', psaAccess({ role_ids: [rp.id] }));
  await makeSub('otherSub', { ...psaAccess({ features: ['users'] }), forms: ['adviser'] });
  const seen = (await users('psaSub')).body.users;
  assert.deepEqual(seen.map(u => u.username).sort(), ['agentPlain', 'agentRP', 'audPSA', 'memRP', 'newbie']);
  for (const u of seen) { assert.ok(!('admin_level' in u) && !('admin_access' in u), 'no admin info for ' + u.username); assert.ok(!('password_hash' in u)); }
  // the other Operations Administrator has its own, different view — and neither sees the other (or any admin)
  assert.deepEqual(await names('otherSub'), ['agentPlain', 'audAdv']);
  assert.ok(!(await names('psaSub')).includes('otherSub') && !(await names('psaSub')).includes('admin'));
});

test('what an Operations Administrator may create is limited to its account types, departments and roles', async () => {
  const { rp, ra } = await world();
  await makeSub('psaSub', psaAccess({ role_ids: [rp.id] }));
  const create = body => call('users', 'psaSub', 'POST', { body: { username: 'n' + ++n, password: 'long-enough-1', ...body } });
  assert.equal((await create({ role: 'auditor', form_access: ['psa'] })).code, 200);
  assert.equal((await create({ role: 'auditor' })).code, 403);                                                 // "all forms" reaches beyond PSA
  assert.equal((await create({ role: 'auditor', form_access: ['adviser'] })).code, 403);
  assert.equal((await create({ role: 'auditor', form_access: ['psa', 'adviser'] })).code, 403);
  assert.equal((await create({ role: 'viewer_l1', linked_name: 'Ann', role_ids: [rp.id] })).code, 200);
  assert.equal((await create({ role: 'viewer_l1', linked_name: 'Ann', role_ids: [ra.id] })).code, 403);        // another department's role
  assert.equal((await create({ role: 'member', role_ids: [rp.id] })).code, 200);
  assert.equal((await create({ role: 'member', role_ids: [rp.id, ra.id] })).code, 403);
  assert.equal((await create({ role: 'admin' })).code, 403);
  assert.equal((await create({ role: 'pending' })).code, 403);
  assert.equal((await create({ role: 'psa', linked_name: 'x' })).code, 403);
  // an account type it was not given
  await makeSub('audOnly', psaAccess({ account_types: ['auditor'] }));
  assert.equal((await call('users', 'audOnly', 'POST', { body: { username: 'zz', password: 'long-enough-1', role: 'viewer_l1', linked_name: 'Z' } })).code, 403);
  // and the accounts it made are in its list
  assert.ok((await names('psaSub')).length >= 3);
});

test('an Operations Administrator can edit, revoke and delete accounts in scope — and the rest (admins, itself, other departments) simply are not there', async () => {
  const { rp } = await world();
  await makeSub('psaSub', psaAccess({ role_ids: [rp.id] }));
  const put = (user, body) => call('users', 'psaSub', 'PUT', { body: { id: ids[user], ...body } });
  assert.equal((await put('audPSA', { email: 'a@x.com' })).code, 200);
  assert.equal((await put('audPSA', { status: 'revoked' })).code, 200);
  assert.equal((await put('audPSA', { password: 'new-long-pass-1' })).code, 200);
  for (const out of ['audAll', 'audAdv', 'memRA', 'memRB', 'oldPSA', 'boss2', 'admin', 'psaSub']) { const r = await put(out, { email: 'x@x.com' }); assert.equal(r.code, 404, out + ' ' + JSON.stringify(r.body)); }
  // it cannot widen an account past its own scope, promote it, or retype it into something it does not manage
  assert.equal((await put('audPSA', { form_access: ['psa', 'adviser'] })).code, 403);
  assert.equal((await put('audPSA', { role: 'admin' })).code, 403);
  assert.equal((await put('audPSA', { role: 'psa' })).code, 403);
  assert.equal((await put('memRP', { role_ids: [] })).code, 400);                                              // a member needs a role (the usual rule)
  assert.equal((await call('users', 'psaSub', 'DELETE', { query: { id: ids.audPSA } })).code, 200);
  for (const out of ['audAll', 'memRB', 'boss2', 'admin']) assert.equal((await call('users', 'psaSub', 'DELETE', { query: { id: ids[out] } })).code, 404, out);
  assert.equal((await call('users', 'psaSub', 'DELETE', { query: { id: ids.psaSub } })).code, 400);   // itself: the usual "cannot delete your own account"
  const still = await sheets.readTable('Users', { fresh: true });
  for (const keep of ['audAll', 'memRB', 'boss2', 'admin', 'psaSub']) assert.ok(still.some(u => u.username === keep), keep);
});

test('roles: an Operations Administrator sees only the roles it may hand out, counts only its own accounts, and cannot change any role', async () => {
  const { rp, ra } = await world();
  await makeSub('psaSub', psaAccess({ role_ids: [rp.id] }));
  const got = (await roleApi('psaSub', 'GET')).body.roles;
  assert.deepEqual(got.map(r => r.name), ['PSA team']);
  assert.equal(got[0].user_count, 2);                                                                          // agentRP + memRP (not accounts it cannot manage)
  assert.deepEqual((await roleApi('admin', 'GET')).body.roles.map(r => r.name).sort(), ['Adviser team', 'Both', 'PSA team']);
  // a role that later grows beyond the Operations Administrator's departments stops being something it can hand out
  await roleApi('admin', 'PUT', { id: rp.id, name: 'PSA team', forms: ['psa', 'adviser'], scope: 'all' });
  assert.deepEqual((await roleApi('psaSub', 'GET')).body.roles, []);
  assert.ok(!(await names('psaSub')).includes('memRP'));
});

test('approving sign-ups is its own feature, and the account lands inside the Operations Administrator\'s scope', async () => {
  await world();
  await makeSub('noSignups', psaAccess({ features: ['users'] }));
  assert.ok(!(await names('noSignups')).includes('newbie'));                                                   // User Management alone does not show sign-ups
  await makeSub('onlySignups', psaAccess({ features: ['signups'] }));
  assert.deepEqual(await names('onlySignups'), ['newbie']);
  assert.equal((await call('users', 'onlySignups', 'POST', { body: { username: 'q', password: 'long-enough-1', role: 'auditor', form_access: ['psa'] } })).code, 403);
  assert.equal((await call('users', 'onlySignups', 'PUT', { body: { id: ids.newbie, role: 'auditor', status: 'approved' } })).code, 403);      // all forms → beyond PSA
  const ok = await call('users', 'onlySignups', 'PUT', { body: { id: ids.newbie, role: 'auditor', status: 'approved', form_access: ['psa'] } });
  assert.equal(ok.code, 200); assert.equal(ok.body.user.status, 'approved');
});

/* ───────────────────────── isolation between Operations Administrators ───────────────────────── */

test('one Operations Administrator\'s settings never change another\'s: forms, dashboard charts and dispute windows', async () => {
  await makeSub('psaSub', psaAccess());
  await makeSub('advSub', { ...psaAccess(), forms: ['adviser'] });

  // Form Builder: each edits only its own form
  const getForm = async id => (await call('forms', 'admin', 'GET', { query: { id } })).body.form;
  const psa = await getForm('psa'), adv = await getForm('adviser');
  const save = (who, f, name) => call('forms', who, 'PUT', { body: { id: f.id, name, version: f.version, definition: f.definition } });
  assert.equal((await save('psaSub', adv, 'Hacked')).code, 403);
  assert.equal((await save('advSub', psa, 'Hacked')).code, 403);
  assert.equal((await save('advSub', adv, 'Adviser Review')).code, 200);
  assert.equal((await getForm('adviser')).name, 'Adviser Review');
  assert.equal((await getForm('psa')).name, psa.name);

  // dashboard chart types: each writes only its own form's entry; the default and the other form's entry stay
  const putCharts = (who, charts) => call('stats', who, 'PUT', { query: { chart_types: '1' }, body: { charts } });
  assert.equal((await putCharts('admin', { all: { trend: 'line', missed: 'pie', by: 'bar' }, forms: { adviser: { trend: 'bar' } } })).code, 200);
  assert.equal((await putCharts('psaSub', { all: { trend: 'bar', missed: 'bar', by: 'radar' }, forms: { psa: { by: 'hbar' }, adviser: { trend: 'line' } } })).code, 200);
  let saved = (await call('stats', 'admin', 'GET', { query: { chart_types: '1' } })).body.charts;
  assert.deepEqual(saved.all, { trend: 'line', missed: 'pie', by: 'bar' });                                    // the default is the Executive Administrator's
  assert.deepEqual(saved.forms, { psa: { by: 'hbar' }, adviser: { trend: 'bar' } });                          // adviser untouched by psaSub
  await putCharts('advSub', { all: {}, forms: { adviser: { missed: 'doughnut' } } });
  saved = (await call('stats', 'admin', 'GET', { query: { chart_types: '1' } })).body.charts;
  assert.deepEqual(saved.forms, { psa: { by: 'hbar' }, adviser: { missed: 'doughnut' } });

  // dashboard data
  const putData = (who, data) => call('stats', who, 'PUT', { query: { dashboard_data: '1' }, body: { data } });
  const first = await putData('admin', { all: [{ src: 'kpi:total' }], forms: { adviser: [{ src: 'kpi:avg' }] } });
  assert.equal(first.code, 200, JSON.stringify(first.body));
  await putData('psaSub', { all: [{ src: 'kpi:pass' }], forms: { psa: [{ src: 'kpi:failed' }], adviser: [{ src: 'kpi:pass' }] } });
  const data = (await call('stats', 'admin', 'GET', { query: { dashboard_data: '1' } })).body.data;
  assert.deepEqual(data.all, [{ src: 'kpi:total' }]);
  assert.deepEqual(data.forms.psa, [{ src: 'kpi:failed' }]);
  assert.deepEqual(data.forms.adviser, [{ src: 'kpi:avg' }]);
  const catalog = (await call('stats', 'psaSub', 'GET', { query: { dashboard_data: '1' } })).body.catalog;
  assert.ok(catalog.psa && !catalog.adviser);

  // dispute window: the default and the other form's limit stay as the Executive Administrator set them
  const putWin = (who, body) => call('disputes', who, 'PUT', { query: { settings: '1' }, body });
  assert.equal((await putWin('admin', { window_days: 10, windows: { psa: 5, adviser: 7 } })).code, 200);
  const r = await putWin('psaSub', { window_days: 99, windows: { psa: 3, adviser: 99 } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(r.body.window_days, 10); assert.deepEqual(r.body.windows, { psa: 3, adviser: 7 });
  assert.equal((await putWin('psaSub', { window_days: 1 })).code, 400);                                        // an Operations Administrator cannot change the default
  const cleared = await putWin('psaSub', { windows: { psa: '' } });
  assert.deepEqual(cleared.body.windows, { adviser: 7 });
});

test('Reference Data: an Operations Administrator manages only the lists its departments use — and shares none with another department', async () => {
  const ref = (who, method, o = {}) => call('reference', who, method, o);
  await makeSub('psaSub', psaAccess());
  await makeSub('advSub', { ...psaAccess(), forms: ['adviser'] });
  await ref('admin', 'POST', { body: { category: 'associate', value: 'Juan Dela Cruz' } });
  await ref('admin', 'POST', { body: { category: 'adviser', value: 'Rita Adviser' } });
  const aud = (await ref('admin', 'POST', { body: { category: 'auditor', value: 'Ann' } })).body.item;
  const view = async who => (await ref(who, 'GET', { query: { admin: '1' } })).body;
  const p = await view('psaSub');
  assert.deepEqual(p.allowed.sort(), ['associate', 'case_type', 'insurer', 'program']);                       // "auditor" is shared with Adviser → Executive Administrator only
  assert.deepEqual(Object.keys(p.data).sort(), ['associate', 'case_type', 'insurer', 'program']);
  assert.deepEqual((await view('advSub')).allowed, ['adviser']);
  assert.equal((await ref('psaSub', 'POST', { body: { category: 'associate', value: 'Maria' } })).code, 200);
  assert.equal((await ref('psaSub', 'POST', { body: { category: 'adviser', value: 'X' } })).code, 403);
  assert.equal((await ref('psaSub', 'POST', { body: { category: 'auditor', value: 'X' } })).code, 403);
  assert.equal((await ref('psaSub', 'PATCH', { body: { id: aud.id, value: 'Renamed', update_records: true } })).code, 403);
  assert.equal((await ref('psaSub', 'DELETE', { query: { id: aud.id } })).code, 403);
  assert.equal((await ref('advSub', 'POST', { body: { category: 'associate', value: 'Nope' } })).code, 403);
  // the people list (for an account's complete name) holds only its own departments' people
  const peopleOf = async who => (await ref(who, 'GET', { query: { names: '1' } })).body.people.map(x => x.name).sort();
  assert.deepEqual(await peopleOf('psaSub'), ['Juan Dela Cruz', 'Maria']);
  assert.deepEqual(await peopleOf('advSub'), ['Rita Adviser']);
  assert.equal((await ref('admin', 'GET', { query: { names: '1' } })).body.people.length, 3);
});

test('Reference Data: removing several values at once stays inside the lists an Operations Administrator owns', async () => {
  const ref = (who, method, o = {}) => call('reference', who, method, o);
  await makeSub('psaSub', psaAccess());
  await ref('admin', 'POST', { body: { category: 'associate', value: 'Juan' } });
  await ref('admin', 'POST', { body: { category: 'associate', value: 'Maria' } });
  const adv = (await ref('admin', 'POST', { body: { category: 'adviser', value: 'Rita' } })).body.item;
  const aud = (await ref('admin', 'POST', { body: { category: 'auditor', value: 'Ann' } })).body.item;
  const mine = (await ref('psaSub', 'GET', { query: { admin: '1' } })).body.data.associate.map(i => i.id);
  const removeMany = (who, category, ids) => ref(who, 'POST', { body: { action: 'remove_many', category, ids } });
  assert.equal((await removeMany('psaSub', 'adviser', [adv.id])).code, 403);     // another department's list
  assert.equal((await removeMany('psaSub', 'auditor', [aud.id])).code, 403);     // a list shared with another department
  assert.equal((await removeMany('psaSub', 'associate', [adv.id])).code, 404);   // an id from another list is not accepted
  const ok = await removeMany('psaSub', 'associate', mine);
  assert.equal(ok.code, 200); assert.equal(ok.body.removed, 2);
  assert.deepEqual((await ref('psaSub', 'GET', { query: { admin: '1' } })).body.data.associate, []);
  const still = (await ref('admin', 'GET', { query: { admin: '1' } })).body.data;
  assert.equal(still.adviser.length, 1); assert.equal(still.auditor.length, 1);   // the other lists are untouched
});

test('Password Resets and the Activity Log show an Operations Administrator only the accounts it manages — never an admin', async () => {
  await world();
  await makeSub('psaSub', psaAccess());
  for (const u of ['audPSA', 'audAll', 'boss2']) await call('auth', 'admin', 'POST', { query: { action: 'forgot' }, body: { username: u } });
  const req = who => call('auth', who, 'GET', { query: { action: 'requests' } });
  assert.deepEqual((await req('psaSub')).body.data.map(r => r.username), ['audPSA']);
  assert.equal((await req('admin')).body.data.length, 3);
  const other = (await req('admin')).body.data.find(r => r.username === 'audAll');
  assert.equal((await call('auth', 'psaSub', 'PUT', { query: { action: 'requests' }, body: { id: other.id, new_password: 'brand-new-pass-1' } })).code, 404);
  assert.equal((await call('auth', 'psaSub', 'DELETE', { query: { action: 'requests', id: other.id } })).code, 404);
  const mine = (await req('psaSub')).body.data[0];
  assert.equal((await call('auth', 'psaSub', 'PUT', { query: { action: 'requests' }, body: { id: mine.id, new_password: 'brand-new-pass-1' } })).code, 200);

  for (const [u, a] of [['audPSA', 'did A'], ['audAll', 'did B'], ['boss2', 'did C'], ['psaSub', 'did D'], ['admin', 'did E']]) await sheets.appendRow('ActivityLog', { username: u, role: 'x', category: 'Audits', action: a, result: 'success' });
  const log = who => users(who, { activity: '1' }).then(r => r.body.entries.filter(e => e.category === 'Audits').map(e => e.username).sort());
  assert.deepEqual(await log('psaSub'), ['audPSA', 'psaSub']);
  assert.deepEqual(await log('admin'), ['admin', 'audAll', 'audPSA', 'boss2', 'psaSub']);
});

/* ───────────────────────── safety nets ───────────────────────── */

test('an unreadable access setting grants nothing (fail closed), and a revoked Operations Administrator is locked out at once', async () => {
  await makeSub('psaSub', psaAccess());
  assert.equal((await users('psaSub')).code, 200);
  // the database itself refuses text that is not JSON, so a corrupted access cell cannot even be stored…
  await assert.rejects(sheets.updateRow('Users', ids.psaSub, { admin_access: '{not json' }), /Invalid value for users\.admin_access/);
  // …and valid JSON that is not an access object still grants nothing
  await sheets.updateRow('Users', ids.psaSub, { admin_access: '[1,2]' }); auth.invalidateLiveStatusCache(ids.psaSub);
  assert.equal((await users('psaSub')).code, 403);
  assert.equal((await call('audits', 'psaSub', 'GET')).code, 403);
  assert.equal((await call('forms', 'psaSub', 'GET')).body.forms.length, 0);
  await sheets.updateRow('Users', ids.psaSub, { admin_access: JSON.stringify(psaAccess()), status: 'revoked' }); auth.invalidateLiveStatusCache(ids.psaSub);
  assert.equal((await users('psaSub')).code, 403);
  assert.equal(A.adminCan({ role: 'admin', admin_level: 'sub', admin_access: '' }, 'records'), false);
  assert.equal(A.adminCan({ role: 'auditor' }, 'records'), false);
});

test('an Operations Administrator\'s own menu data comes from /me and holds nothing about any other admin', async () => {
  const r = await makeRole('PSA team', ['psa']);
  await makeSub('psaSub', psaAccess({ features: ['records', 'users'], role_ids: [r.id] }));
  const me = (await call('auth', 'psaSub', 'GET', { query: { action: 'me' } })).body;
  assert.equal(me.admin.level, 'sub'); assert.deepEqual(me.admin.features.sort(), ['records', 'users']);
  assert.deepEqual(me.admin.forms, ['psa']); assert.deepEqual(me.admin.role_ids, [r.id]);
  assert.deepEqual(Object.keys(me.access), ['psa']);                                                           // it can view PSA — nothing else
});

test('the chatbot\'s account / feedback / checklist tools stay with the Executive Administrator', async () => {
  const sub = { id: 's', username: 'sub', role: 'admin', admin_level: 'sub', admin_access: JSON.stringify(psaAccess()) };
  const sup = { id: 'a', username: 'admin', role: 'admin' };
  for (const tool of ['account_overview', 'chat_feedback', 'checklist_status']) {
    const r = await chat.runTool(tool, {}, sub, { role: 'admin' });
    assert.match(JSON.stringify(r.result), /not available|Only the top-level/, tool);
  }
  const ok = await chat.runTool('account_overview', {}, sup, { role: 'admin' });
  assert.ok(ok.result.total_accounts >= 1);
});

test('the existing auditor limits keep working next to Operations Administrators (nothing that worked before changed)', async () => {
  tokens.psaAud = await mk('psaAud', 'auditor', { form_access: JSON.stringify(['psa']) });
  assert.equal((await call('audits', 'psaAud', 'GET')).code, 200);
  assert.equal((await call('adviser', 'psaAud', 'GET')).code, 403);
  assert.equal((await call('adviser', 'aud', 'GET')).code, 200);
  assert.equal((await call('adviser', 'admin', 'GET')).code, 200);
  assert.equal((await users('aud')).code, 403);
});
