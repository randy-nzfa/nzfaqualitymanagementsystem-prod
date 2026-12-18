/**
 * Custom roles (replacement for Viewer L2) — run the REAL api/*.js files against the in-memory Sheets fake.
 * An admin creates roles, assigns several to an account, and the account can view only the records and dashboard
 * of the forms those roles cover (every record, or only its own).
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildApi, fake } from './helpers/build-api.mjs';

const { imp } = buildApi();
const sheets = await imp('_db.js');
const auth = await imp('_auth.js');
const F = await imp('_forms.js');
const R = await imp('_roles.js');
const routes = {
  users: (await imp('users.js')).default, auth: (await imp('auth.js')).default, audits: (await imp('audits.js')).default,
  adviser: (await imp('adviser-audits.js')).default, forms: (await imp('forms.js')).default, stats: (await imp('stats.js')).default
};

let tokens, ids;
beforeEach(async () => {
  fake.reset(); sheets.resetCaches();
  await sheets.ensureSchema(); await F.ensureBuiltinForms();
  const mk = async (username, role, linked = '', roleIds = []) => {
    const u = await sheets.appendRow('Users', { id: 'u-' + username, username, role, status: 'approved', linked_name: linked, role_ids: JSON.stringify(roleIds) });
    ids = { ...ids, [username]: u.id };
    auth.invalidateLiveStatusCache(u.id);   // the live-status cache outlives fake.reset(); a reused username must not see an older test's roles
    return auth.createToken(u);
  };
  ids = {};
  tokens = { admin: await mk('admin', 'admin'), auditor: await mk('aud', 'auditor'), l1: await mk('juan', 'viewer_l1', 'Juan Dela Cruz') };
  tokens.mk = mk;   // lets a test add accounts after it has created roles
  // some audits to look at: two PSA (one is Juan's), one Adviser
  const psa = (policyNumber, who) => call('audits', 'auditor', 'POST', { body: { policyNumber, program: 'Scheme', caseType: 'Renewal', policyServiceAssociate: who, dateOfAssessment: '2026-10-01', auditor: 'Ann', insurer: 'Acme', score: 80, missedActions: 'None' } });
  await psa('PER-1', 'Juan Dela Cruz'); await psa('PER-2', 'Someone Else');
  await call('adviser', 'auditor', 'POST', { body: { adviserName: 'Juan Dela Cruz', dateOfAssessment: '2026-10-02', auditor: 'Ann', answers: { a1: '1', a2: '1', a3: '1' }, missedActions: 'None' } });
});

async function call(route, who, method, { query = {}, body } = {}) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  const token = typeof who === 'string' && who.includes('.') ? who : tokens[who];
  await routes[route]({ method, query, body, headers: { 'x-session-token': token } }, res);
  await new Promise(r => setTimeout(r, 2));
  return res;
}
const roleApi = (who, method, body, query = {}) => call('users', who, method, { query: { roles: '1', ...query }, body });
const makeRole = async (over = {}) => (await roleApi('admin', 'POST', { name: 'Team Alpha', forms: ['psa'], scope: 'all', ...over }));
const userOf = async (name, role, linked, roleIds) => await tokens.mk(name, role, linked, roleIds);

/* ───────── managing roles ───────── */

test('only an admin can create, edit, list or remove roles', async () => {
  assert.equal((await makeRole()).code, 200);   // an admin can
  for (const who of ['auditor', 'l1']) {
    assert.equal((await roleApi(who, 'GET')).code, 403, who);
    assert.equal((await roleApi(who, 'POST', { name: 'X', forms: ['psa'], scope: 'all' })).code, 403, who);
    assert.equal((await roleApi(who, 'DELETE', undefined, { id: '1' })).code, 403, who);
  }
});

test('a role needs a unique name, a known scope and at least one existing form (or “all forms”)', async () => {
  assert.equal((await makeRole()).code, 200);
  assert.match((await makeRole({ name: 'team alpha' })).body.message, /already exists/);
  assert.match((await makeRole({ name: 'A' })).body.message, /at least 2 characters/);
  assert.match((await makeRole({ name: 'Bb', forms: [] })).body.message, /at least one form/);
  assert.match((await makeRole({ name: 'Cc', scope: 'everything' })).body.message, /Scope/);
  assert.match((await makeRole({ name: 'Dd', forms: ['ghost-form'] })).body.message, /no longer exists/);
  assert.equal((await makeRole({ name: 'Ee', forms: [], all_forms: true })).code, 200);
});

test('listing roles shows the form names and how many accounts hold each', async () => {
  const r = (await makeRole({ name: 'Leads', forms: ['psa', 'adviser'] })).body.role;
  await userOf('lead1', 'member', '', [r.id]); await userOf('lead2', 'member', '', [r.id]);
  const got = (await roleApi('admin', 'GET')).body.roles.find(x => x.id === r.id);
  assert.equal(got.user_count, 2);
  assert.deepEqual(got.form_names.sort(), ['Adviser Audit', 'PSA Audit']);
});

test('removing a role takes it off every account and the access disappears at once', async () => {
  const r = (await makeRole()).body.role;
  const t = await userOf('lead', 'member', '', [r.id]);
  assert.equal((await call('audits', t, 'GET')).code, 200);
  const del = await roleApi('admin', 'DELETE', undefined, { id: r.id });
  assert.equal(del.code, 200); assert.equal(del.body.removed_from, 1);
  assert.equal((await call('audits', t, 'GET')).code, 403);
  assert.deepEqual(JSON.parse((await sheets.readTable('Users', { fresh: true })).find(u => u.username === 'lead').role_ids), []);
  assert.equal((await roleApi('admin', 'GET')).body.roles.length, 0);
});

/* ───────── assigning roles to accounts ───────── */

test('a role-based account needs at least one existing role; unknown roles are refused; Viewer L2 is gone', async () => {
  const r = (await makeRole()).body.role;
  const create = body => call('users', 'admin', 'POST', { body: { username: 'zed', password: 'long-enough-1', ...body } });
  assert.match((await create({ role: 'member' })).body.message, /at least one role/);
  assert.match((await create({ role: 'member', role_ids: ['nope'] })).body.message, /no longer exists/);
  assert.equal((await create({ role: 'viewer_l2' })).code, 400);
  assert.equal((await create({ role: 'member', role_ids: [r.id] })).code, 200);
  const row = (await sheets.readTable('Users', { fresh: true })).find(u => u.username === 'zed');
  assert.equal(row.role, 'member'); assert.deepEqual(JSON.parse(row.role_ids), [r.id]);
});

test('an account can hold several roles; admins and auditors never keep any (they already see everything)', async () => {
  const a = (await makeRole({ name: 'Role A', forms: ['psa'] })).body.role, b = (await makeRole({ name: 'Role B', forms: ['adviser'] })).body.role;
  await call('users', 'admin', 'POST', { body: { username: 'multi', password: 'long-enough-1', role: 'member', role_ids: [a.id, b.id] } });
  const u = (await call('users', 'admin', 'GET')).body.users.find(x => x.username === 'multi');
  assert.deepEqual(u.role_ids.sort(), [a.id, b.id].sort());
  const up = await call('users', 'admin', 'PUT', { body: { id: u.id, role: 'auditor' } });
  assert.equal(up.code, 200); assert.deepEqual(up.body.user.role_ids, []);
});

test('a role that shows only a person\'s own records needs the account to have a complete name', async () => {
  const own = (await makeRole({ name: 'Own PSA', scope: 'own' })).body.role;
  const create = linked_name => call('users', 'admin', 'POST', { body: { username: 'own1' + Math.random().toString(36).slice(2, 5), password: 'long-enough-1', role: 'member', role_ids: [own.id], linked_name } });
  assert.match((await create('')).body.message, /complete name/);
  assert.equal((await create('Juan Dela Cruz')).code, 200);
  // …and an existing "all records" role cannot be flipped to "own" while a holder has no name
  const all = (await makeRole({ name: 'All PSA' })).body.role;
  await userOf('nameless', 'member', '', [all.id]);
  assert.match((await roleApi('admin', 'PUT', { id: all.id, name: 'All PSA', forms: ['psa'], scope: 'own' })).body.message, /nameless/);
});

/* ───────── what an account can view ───────── */

test('“all records” on one form: that form\'s list and dashboard — and nothing else', async () => {
  const r = (await makeRole({ forms: ['psa'], scope: 'all' })).body.role;
  const t = await userOf('lead', 'member', '', [r.id]);
  assert.equal((await call('audits', t, 'GET')).body.data.length, 2);
  assert.equal((await call('stats', t, 'GET', { query: { type: 'psa' } })).code, 200);
  assert.equal((await call('adviser', t, 'GET')).code, 403);
  assert.equal((await call('stats', t, 'GET', { query: { type: 'adviser' } })).code, 403);
  assert.equal((await call('audits', t, 'GET', { query: { mine: '1' } })).code, 403);   // that is the own-records route
  assert.equal((await call('audits', t, 'POST', { body: {} })).code, 403);              // read-only
});

test('“own records only”: just the records carrying the person\'s name; the org-wide list and dashboard stay closed', async () => {
  const r = (await makeRole({ forms: ['psa', 'adviser'], scope: 'own' })).body.role;
  const t = await userOf('juan2', 'member', 'Juan Dela Cruz', [r.id]);
  assert.deepEqual((await call('audits', t, 'GET', { query: { mine: '1' } })).body.data.map(x => x.Policy_Number), ['PER-1']);
  assert.equal((await call('adviser', t, 'GET', { query: { mine: '1' } })).body.data.length, 1);
  assert.equal((await call('audits', t, 'GET')).code, 403);
  assert.equal((await call('stats', t, 'GET', { query: { type: 'psa', mine: '1' } })).code, 200);
  assert.equal((await call('stats', t, 'GET', { query: { type: 'psa' } })).code, 403);
});

test('several roles add up, and “all records” beats “own records”', async () => {
  const ownPsa = (await makeRole({ name: 'Own PSA', forms: ['psa'], scope: 'own' })).body.role;
  const allAdv = (await makeRole({ name: 'All Advisers', forms: ['adviser'], scope: 'all' })).body.role;
  const allPsa = (await makeRole({ name: 'All PSA', forms: ['psa'], scope: 'all' })).body.role;
  const t = await userOf('mix', 'member', 'Juan Dela Cruz', [ownPsa.id, allAdv.id]);
  assert.equal((await call('audits', t, 'GET', { query: { mine: '1' } })).code, 200);
  assert.equal((await call('audits', t, 'GET')).code, 403);
  assert.equal((await call('adviser', t, 'GET')).code, 200);
  const both = await userOf('mix2', 'member', 'Juan Dela Cruz', [ownPsa.id, allPsa.id]);
  assert.equal((await call('audits', both, 'GET')).body.data.length, 2);
  assert.equal((await call('audits', both, 'GET', { query: { mine: '1' } })).code, 403, 'all wins: the account uses the full list');
});

test('Viewer L1 can hold extra roles on top of its own-records access', async () => {
  const r = (await makeRole({ name: 'Adviser board', forms: ['adviser'], scope: 'all' })).body.role;
  await call('users', 'admin', 'PUT', { body: { id: ids.juan, role_ids: [r.id] } });
  const t = tokens.l1;
  assert.equal((await call('adviser', t, 'GET')).code, 200);
  assert.equal((await call('audits', t, 'GET', { query: { mine: '1' } })).code, 200);
  assert.equal((await call('audits', t, 'GET')).code, 403);
});

test('a role can cover a form an admin created, and “all forms” covers forms made later', async () => {
  const f1 = (await call('forms', 'admin', 'POST', { body: { name: 'Claims Review' } })).body.form;
  const rec = (who, over = {}) => ({ fields: { date_of_assessment: '2026-10-10', auditor: 'Ann', reference_no: 'CL-' + who, person_audited: who }, answers: { i1: '1', i2: '0' }, comments: 'ok', missedActions: 'None', ...over });
  await call('forms', 'auditor', 'POST', { query: { records: '1', form: f1.id }, body: rec('Juan Dela Cruz') });
  await call('forms', 'auditor', 'POST', { query: { records: '1', form: f1.id }, body: rec('Other Person') });
  const r = (await makeRole({ name: 'Claims lead', forms: [f1.id], scope: 'all' })).body.role;
  const t = await userOf('claims', 'member', '', [r.id]);
  assert.equal((await call('forms', t, 'GET', { query: { records: '1', form: f1.id } })).body.data.length, 2);
  assert.equal((await call('audits', t, 'GET')).code, 403);
  assert.equal((await call('forms', t, 'POST', { query: { records: '1', form: f1.id }, body: rec('X') })).code, 403);
  // all-forms role + a form created afterwards
  const every = (await makeRole({ name: 'Everything', forms: [], all_forms: true })).body.role;
  const t2 = await userOf('everyone', 'member', '', [every.id]);
  const f2 = (await call('forms', 'admin', 'POST', { body: { name: 'Second Form' } })).body.form;
  assert.equal((await call('forms', t2, 'GET', { query: { records: '1', form: f2.id } })).code, 200);
  // an own-records role on the custom form shows up under “my forms”
  const own = (await makeRole({ name: 'Own claims', forms: [f1.id], scope: 'own' })).body.role;
  const t3 = await userOf('juan3', 'member', 'Juan Dela Cruz', [own.id]);
  assert.deepEqual((await call('forms', t3, 'GET', { query: { mine_types: '1' } })).body.forms, [f1.id]);
  assert.equal((await call('forms', t3, 'GET', { query: { records: '1', form: f1.id, mine: '1' } })).body.data.length, 1);
});

test('an account with the member type but no roles sees nothing', async () => {
  const t = await userOf('empty', 'member', '', []);
  assert.equal((await call('audits', t, 'GET')).code, 403);
  assert.equal((await call('audits', t, 'GET', { query: { mine: '1' } })).code, 403);
  assert.deepEqual((await call('auth', t, 'GET', { query: { action: 'me' } })).body.access, {});
});

/* ───────── what the app asks for after signing in ───────── */

test('GET auth?action=me reports the forms the account may view and the roles it holds', async () => {
  const a = (await makeRole({ name: 'Own PSA', forms: ['psa'], scope: 'own' })).body.role;
  const b = (await makeRole({ name: 'All Advisers', forms: ['adviser'], scope: 'all' })).body.role;
  const t = await userOf('mix', 'member', 'Juan Dela Cruz', [a.id, b.id]);
  const me = (await call('auth', t, 'GET', { query: { action: 'me' } })).body;
  assert.deepEqual(me.access, { psa: 'own', adviser: 'all' });
  assert.deepEqual(me.roles.map(r => r.name).sort(), ['All Advisers', 'Own PSA']);
  assert.deepEqual((await call('auth', 'admin', 'GET', { query: { action: 'me' } })).body.access, { psa: 'all', adviser: 'all' });
  assert.deepEqual((await call('auth', 'l1', 'GET', { query: { action: 'me' } })).body.access, { psa: 'own', adviser: 'own' });
});

/* ───────── retiring Viewer L2 ───────── */

test('anyone still on Viewer L2 (or the very old “viewer”) is moved to a role with the same visibility; running it twice changes nothing', async () => {
  await sheets.appendRow('Users', { id: 'u-old2', username: 'old2', role: 'viewer_l2', status: 'approved' });
  await sheets.appendRow('Users', { id: 'u-old1', username: 'old1', role: 'viewer', status: 'approved' });
  assert.equal(await R.migrateLegacyViewers(), 2);
  assert.equal(await R.migrateLegacyViewers(), 0);
  const users = await sheets.readTable('Users', { fresh: true });
  const role = (await R.loadRoles({ fresh: true })).find(r => r.name === R.FORMER_L2_ROLE_NAME);
  assert.ok(role && role.all_forms && role.scope === 'all');
  for (const name of ['old1', 'old2']) {
    const u = users.find(x => x.username === name);
    assert.equal(u.role, 'member'); assert.deepEqual(JSON.parse(u.role_ids), [role.id]);
  }
  const t = auth.createToken(users.find(x => x.username === 'old2'));
  assert.equal((await call('audits', t, 'GET')).code, 200);
  assert.equal((await call('adviser', t, 'GET')).code, 200);
});

test('until migrated, a leftover Viewer L2 session is still allowed to read (nobody is locked out mid-upgrade)', async () => {
  const u = await sheets.appendRow('Users', { id: 'u-left', username: 'left', role: 'viewer_l2', status: 'approved' });
  assert.equal((await call('audits', auth.createToken(u), 'GET')).code, 200);
  assert.equal((await call('audits', auth.createToken(u), 'POST', { body: {} })).code, 403);
});

/* ───────── per-form passing rate ───────── */

test('each form has its own passing rate: validated, saved, and used by that form\'s dashboard only', async () => {
  const F2 = F;
  assert.equal(F2.passMarkOf({}), 85); assert.equal(F2.passMarkOf({ passMark: 70 }), 70); assert.equal(F2.passMarkOf({ passMark: 0 }), 85);
  const psa = F2.builtinDefinition('psa');
  for (const bad of [0, 101, 'abc', -5]) assert.match(F2.sanitizeDefinition({ ...psa, passMark: bad }, { base: psa, builtinId: 'psa' }).error, /passing rate/, String(bad));
  assert.equal(F2.sanitizeDefinition({ ...psa }, { base: psa, builtinId: 'psa' }).definition.passMark, 85, 'unset → default');
  assert.equal(F2.sanitizeDefinition({ ...psa, passMark: '72.456' }, { base: psa, builtinId: 'psa' }).definition.passMark, 72.46);
  // keeps the form's own rate when a later save leaves the field out
  const kept = F2.sanitizeDefinition({ ...psa, passMark: 60 }, { base: psa, builtinId: 'psa' }).definition;
  assert.equal(F2.sanitizeDefinition({ ...kept, passMark: undefined }, { base: kept, builtinId: 'psa' }).definition.passMark, 60);

  // the two audits seeded in beforeEach score 80: failing at 85, passing at 75 — and the Adviser form (100) is unaffected
  const stat = type => call('stats', 'admin', 'GET', { query: { type } });
  assert.equal((await stat('psa')).body.summary.pass_count, 0);
  const form = (await call('forms', 'admin', 'GET', { query: { all: '1' } })).body.forms.find(f => f.id === 'psa');
  const put = await call('forms', 'admin', 'PUT', { body: { id: 'psa', version: form.version, name: form.name, active: true, definition: { ...form.definition, passMark: 75 } } });
  assert.equal(put.code, 200); assert.equal(put.body.form.definition.passMark, 75);
  sheets.resetCaches();
  const s = (await stat('psa')).body.summary;
  assert.equal(s.pass_count, 2); assert.equal(s.fail_count, 0); assert.equal(s.pass_mark, 75);
  const a = (await stat('adviser')).body.summary;
  assert.equal(a.pass_mark, 85); assert.equal(a.pass_count, 1);   // 100% adviser audit, default rate
});
