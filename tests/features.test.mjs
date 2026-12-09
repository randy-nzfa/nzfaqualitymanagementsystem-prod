/**
 * Feature switches: only the environment administrator can change them; a feature that is OFF is refused by the
 * SERVER for everybody else (not just hidden), the environment administrator still gets through, and reads that
 * other screens depend on stay open. Runs the REAL api/*.js against an in-memory PostgreSQL (PGlite).
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildApi, fake } from './helpers/build-api.mjs';

const { imp } = buildApi();
const sheets = await imp('_db.js');
const auth = await imp('_auth.js');
const F = await imp('_forms.js');
const FT = await imp('_features.js');
const routes = {};
for (const r of ['auth', 'users', 'audits', 'adviser-audits', 'disputes', 'stats', 'chat', 'audit-checklist', 'adviser-audit-checklist', 'reference', 'forms']) routes[r] = (await imp(r + '.js')).default;

let tokens, ipSeq = 0;
const mk = async (username, role, over = {}) => auth.createToken(await sheets.appendRow('Users', { id: 'u-' + username, username, role, status: 'approved', linked_name: '', ...over }));
beforeEach(async () => {
  fake.reset(); sheets.resetCaches(); FT.resetFeatureCache();
  await sheets.ensureSchema(); await F.ensureBuiltinForms();
  tokens = {
    admin: await mk('admin', 'admin'),     // = FIRST_ADMIN_USERNAME → the environment administrator
    boss: await mk('boss', 'admin'),       // another Executive Administrator
    ops: await mk('ops', 'admin', { admin_level: 'sub', admin_access: JSON.stringify({ features: ['users', 'signups'], all_forms: true, forms: [], account_types: ['auditor', 'viewer_l1', 'member'], role_ids: [] }) }),
    aud: await mk('aud', 'auditor'),
    agent: await mk('agent', 'viewer_l1', { linked_name: 'Agent One' })
  };
});

async function call(route, who, method, { query = {}, body } = {}) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  const headers = { 'x-forwarded-for': '10.1.0.' + (++ipSeq) };
  if (who) headers['x-session-token'] = tokens[who];
  await routes[route]({ method, query, body, headers }, res);
  await new Promise(r => setTimeout(r, 2));
  return res;
}
const setSwitch = (id, on, message, who = 'admin') => call('users', who, 'PUT', { query: { features: '1' }, body: { id, on, message } });
const off = (id, message) => setSwitch(id, false, message);
const isOff = r => r.code === 403 && r.body && r.body.code === 'feature_off';
const AUDIT = { policyNumber: 'PER-9', program: 'Cactus', caseType: 'MTA', policyServiceAssociate: 'Test', dateOfAssessment: '2026-12-03', auditor: 'Test', insurer: 'QBE', score: 90, missedActions: 'None' };

/* ───────── the switches page ───────── */
test('only the environment administrator can read or change the switches', async () => {
  const list = await call('users', 'admin', 'GET', { query: { features: '1' } });
  assert.equal(list.code, 200);
  assert.equal(list.body.features.length, FT.FEATURES.length);
  assert.ok(list.body.features.every(f => f.on === true && f.message === '' && f.label && f.desc && f.group));
  for (const who of ['boss', 'ops', 'aud', 'agent']) {
    assert.equal((await call('users', who, 'GET', { query: { features: '1' } })).code, who === 'aud' || who === 'agent' ? 403 : 403, who);
    assert.equal((await setSwitch('disputes', false, '', who)).code, 403, who);
  }
  assert.equal((await call('users', null, 'PUT', { query: { features: '1' }, body: { id: 'disputes', on: false } })).code, 401);
  assert.equal((await setSwitch('nonsense', false)).code, 400);
  assert.equal((await call('users', 'admin', 'PUT', { query: { features: '1' }, body: { id: 'disputes', on: 'no' } })).code, 400);
  assert.equal((await call('users', 'admin', 'POST', { query: { features: '1' }, body: {} })).code, 405);
  assert.deepEqual(await FT.getOff(), {});                                   // none of the refused attempts changed anything
});

test('switching off and on is remembered, keeps the message (trimmed) and is logged', async () => {
  const r = await off('disputes', '  Disputes are being fixed — back Monday.\n  ');
  assert.equal(r.code, 200);
  const d = r.body.features.find(f => f.id === 'disputes');
  assert.equal(d.on, false); assert.equal(d.message, 'Disputes are being fixed — back Monday.');
  assert.equal(r.body.features.filter(f => !f.on).length, 1);
  const long = await off('assistant', 'x'.repeat(500));
  assert.equal(long.body.features.find(f => f.id === 'assistant').message.length, 200);
  assert.equal((await setSwitch('disputes', true)).body.features.find(f => f.id === 'disputes').on, true);
  assert.deepEqual(Object.keys(await FT.getOff()), ['assistant']);
  const log = (await sheets.readTable('ActivityLog', { fresh: true })).map(x => x.action);
  assert.ok(log.includes('Switched a feature off') && log.includes('Switched a feature on'));
});

test('who is told what is off: the login page sees only sign-up switches, signed-in people see them all', async () => {
  await off('registration', 'Sign-ups are closed this week.'); await off('disputes', 'x'); await off('forgot_password');
  const anon = await call('auth', null, 'GET', { query: { action: 'features' } });
  assert.deepEqual(Object.keys(anon.body.off).sort(), ['forgot_password', 'registration']);
  assert.equal(anon.body.off.registration.message, 'Sign-ups are closed this week.');
  const signed = await call('auth', 'aud', 'GET', { query: { action: 'features' } });
  assert.deepEqual(Object.keys(signed.body.off).sort(), ['disputes', 'forgot_password', 'registration']);
  assert.equal((await call('auth', null, 'POST', { query: { action: 'features' } })).code, 405);
});

/* ───────── the server refuses what is off ───────── */
test('Disputes off: refused for everyone but the environment administrator, with the message; on again → works', async () => {
  await off('disputes', 'Back on Monday.');
  for (const who of ['aud', 'agent', 'boss', 'ops']) {
    const r = await call('disputes', who, 'GET');
    assert.ok(isOff(r), who + ' ' + r.code); assert.equal(r.body.message, 'Back on Monday.'); assert.equal(r.body.feature, 'disputes');
  }
  assert.equal((await call('disputes', null, 'GET')).code, 401);                  // not signed in: still a normal 401
  assert.ok(!isOff(await call('disputes', 'admin', 'GET')));                      // the environment administrator still gets in
  await setSwitch('disputes', true);
  assert.ok(!isOff(await call('disputes', 'aud', 'GET')));
});

test('a feature off with no message gives a plain default message', async () => {
  await off('assistant');
  const r = await call('chat', 'aud', 'GET');
  assert.ok(isOff(r)); assert.match(r.body.message, /switched off/i);
});

test('Dispute files off blocks only the files inside disputes; Portal Assistant, Dashboards and the checklists likewise', async () => {
  await off('dispute_files');
  assert.ok(isOff(await call('disputes', 'aud', 'GET', { query: { file: '1', id: 'x' } })));
  assert.ok(isOff(await call('disputes', 'aud', 'POST', { query: { upload: '1' }, body: {} })));
  assert.ok(!isOff(await call('disputes', 'aud', 'GET')));                          // the disputes themselves are untouched

  await off('assistant'); assert.ok(isOff(await call('chat', 'agent', 'GET')));
  await off('dashboards'); assert.ok(isOff(await call('stats', 'aud', 'GET'))); assert.ok(isOff(await call('stats', 'aud', 'GET', { query: { dashboard_data: '1' } })));
  await off('audit_checklists');
  assert.ok(isOff(await call('audit-checklist', 'aud', 'GET'))); assert.ok(isOff(await call('adviser-audit-checklist', 'aud', 'GET')));
  assert.ok(isOff(await call('forms', 'aud', 'GET', { query: { checklist: '1', form: 'x' } })));
  // …and the environment administrator can still use all of them
  for (const [r, q] of [['chat', {}], ['stats', {}], ['audit-checklist', {}], ['adviser-audit-checklist', {}]]) assert.ok(!isOff(await call(r, 'admin', 'GET', { query: q })), r);
});

test('Submit Audit off: saving new audits is refused, reading records is not; the environment administrator still can save', async () => {
  await off('submit_audit', 'Submissions are paused.');
  const blocked = await call('audits', 'aud', 'POST', { body: AUDIT });
  assert.ok(isOff(blocked)); assert.equal(blocked.body.message, 'Submissions are paused.');
  assert.ok(isOff(await call('adviser-audits', 'aud', 'POST', { body: { adviserName: 'A' } })));
  assert.ok(isOff(await call('audits', 'boss', 'POST', { body: AUDIT })));
  assert.equal((await call('audits', 'aud', 'GET')).code, 200);                      // Records stay readable
  assert.equal((await call('audits', 'admin', 'POST', { body: AUDIT })).code, 200);
  assert.equal((await sheets.readTable('Audits', { fresh: true })).length, 1);       // only the environment administrator's one was saved
  // the old-records import is not "submitting": it has its own environment-administrator-only rule
  assert.ok(!isOff(await call('audits', 'admin', 'POST', { query: { import: 'psa' }, body: { rows: [] } })));
});

test('Recycle Bin off: the bin is refused, normal Records are not', async () => {
  await off('recycle_bin');
  assert.ok(isOff(await call('audits', 'aud', 'GET', { query: { bin: '1' } })));
  assert.ok(isOff(await call('adviser-audits', 'aud', 'GET', { query: { bin: '1' } })));
  assert.equal((await call('audits', 'aud', 'GET')).code, 200);
  assert.ok(!isOff(await call('audits', 'admin', 'GET', { query: { bin: '1' } })));
});

test('Reference Data off: the admin page and changes are refused, the dropdown lists everyone needs still load', async () => {
  await off('reference_data');
  assert.ok(isOff(await call('reference', 'boss', 'GET', { query: { admin: '1' } })));
  assert.ok(isOff(await call('reference', 'boss', 'POST', { body: { category: 'program', value: 'X' } })));
  assert.ok(!isOff(await call('reference', 'aud', 'GET')));
  assert.ok(!isOff(await call('reference', 'admin', 'GET', { query: { admin: '1' } })));
});

test('Form Builder off: changing forms is refused, but forms can still be read to submit audits', async () => {
  await off('form_builder');
  assert.ok(isOff(await call('forms', 'boss', 'POST', { body: { name: 'Claims' } })));
  assert.ok(isOff(await call('forms', 'boss', 'PUT', { body: { id: 'x' } })));
  assert.ok(isOff(await call('forms', 'boss', 'DELETE', { query: { id: 'x' } })));
  assert.equal((await call('forms', 'aud', 'GET')).code, 200);
  assert.equal((await call('forms', 'admin', 'POST', { body: { name: 'Claims' } })).code, 200);
});

test('User Management, Activity Log and Password Resets off; the switches and sign-up domains pages can never lock themselves out', async () => {
  await off('user_management'); await off('activity_log'); await off('password_resets');
  assert.ok(isOff(await call('users', 'boss', 'GET')));
  assert.ok(isOff(await call('users', 'ops', 'GET')));
  assert.ok(isOff(await call('users', 'boss', 'GET', { query: { activity: '1' } })));
  assert.ok(isOff(await call('auth', 'boss', 'GET', { query: { action: 'requests' } })));
  assert.equal((await call('users', 'admin', 'GET')).code, 200);
  assert.equal((await call('users', 'admin', 'GET', { query: { activity: '1' } })).code, 200);
  assert.equal((await call('users', 'boss', 'GET', { query: { domains: '1' } })).code, 200);          // sign-up domains stay with every Executive Administrator
  assert.equal((await call('users', 'admin', 'GET', { query: { features: '1' } })).code, 200);        // and the switches page can always switch things back on
  assert.equal((await setSwitch('user_management', true)).code, 200);
  assert.equal((await call('users', 'boss', 'GET')).code, 200);
});

test('Sign up, Forgot password and Profile photo off', async () => {
  await off('registration', 'Closed this week.'); await off('forgot_password'); await off('profile_photo');
  const reg = await call('auth', null, 'POST', { query: { action: 'register' }, body: { username: 'newbie', password: 'long-enough-1', email: 'a.b@c.com', complete_name: 'A B' } });
  assert.ok(isOff(reg)); assert.equal(reg.body.message, 'Closed this week.');
  assert.ok(isOff(await call('auth', null, 'GET', { query: { action: 'email-check', email: 'a.b@c.com' } })));
  assert.ok(isOff(await call('auth', null, 'POST', { query: { action: 'forgot' }, body: { username: 'aud' } })));
  assert.ok(isOff(await call('auth', 'aud', 'POST', { query: { action: 'avatar' }, body: { avatar: 'data:image/png;base64,AAAA' } })));
  assert.equal((await sheets.readTable('Users', { fresh: true })).some(u => u.username === 'newbie'), false);
  await setSwitch('registration', true);
  assert.ok(!isOff(await call('auth', null, 'GET', { query: { action: 'email-check', email: 'a.b@c.com' } })));
});

/* ───────── nothing can go quietly wrong ───────── */
test('an unreadable stored value means nothing is switched off (never everything)', async () => {
  await sheets.appendRow('AppSettings', { key: 'feature_switches', value: '{broken' });
  FT.resetFeatureCache();
  assert.deepEqual(await FT.getOff(), {});
  assert.ok(!isOff(await call('disputes', 'aud', 'GET')));
});

test('every id used in the API files and in the page is a real feature (no typos), and the catalogue is sound', () => {
  const ids = FT.FEATURES.map(f => f.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(FT.FEATURES.every(f => /^[a-z_]+$/.test(f.id) && f.label && f.desc && f.group));
  const apiDir = fileURLToPath(new URL('../api/', import.meta.url));
  const used = new Set();
  for (const f of fs.readdirSync(apiDir).filter(n => n.endsWith('.js') && n !== '_features.js')) {
    const src = fs.readFileSync(path.join(apiDir, f), 'utf8');
    for (const m of src.matchAll(/(?:featureBlocked\(req, res|publicBlocked\(res), '([a-z_]+)'\)/g)) used.add(m[1]);
  }
  for (const id of used) assert.ok(ids.includes(id), 'unknown feature id in the API: ' + id);
  for (const id of ids) assert.ok(used.has(id), 'feature ' + id + ' is in the catalogue but no API route enforces it');
});
