/**
 * Work-email registration (allowed domains, suggested name, admin approval) and the admin import of old PSA / Adviser
 * audits. Runs the REAL api/*.js files against an in-memory PostgreSQL (PGlite).
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildApi, fake } from './helpers/build-api.mjs';

const { imp } = buildApi();
const sheets = await imp('_db.js');
const auth = await imp('_auth.js');
const F = await imp('_forms.js');
const D = await imp('_domains.js');
const IMP = await imp('_import.js');
const routes = { auth: (await imp('auth.js')).default, users: (await imp('users.js')).default, audits: (await imp('audits.js')).default };

let tokens, ipSeq = 0;
const mk = async (username, role, over = {}) => auth.createToken(await sheets.appendRow('Users', { id: 'u-' + username, username, role, status: 'approved', linked_name: '', ...over }));
beforeEach(async () => {
  fake.reset(); sheets.resetCaches();
  await sheets.ensureSchema(); await F.ensureBuiltinForms();
  tokens = {
    admin: await mk('admin', 'admin'),                                  // = FIRST_ADMIN_USERNAME, the environment administrator
    boss: await mk('boss', 'admin'),                                    // another Executive Administrator
    ops: await mk('ops', 'admin', { admin_level: 'sub', admin_access: JSON.stringify({ features: ['users', 'signups'], all_forms: true, forms: [], account_types: ['auditor', 'viewer_l1', 'member'], role_ids: [] }) }),
    aud: await mk('aud', 'auditor')
  };
});

async function call(route, who, method, { query = {}, body } = {}) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  const headers = { 'x-forwarded-for': '10.0.0.' + (++ipSeq) };      // a fresh address per call: the sign-up rate limit is per IP
  if (who) headers['x-session-token'] = tokens[who];
  await routes[route]({ method, query, body, headers }, res);
  await new Promise(r => setTimeout(r, 2));
  return res;
}
const addDomain = (domain, who = 'admin') => call('users', who, 'POST', { query: { domains: '1' }, body: { domain } });
const register = (over = {}) => call('auth', null, 'POST', { query: { action: 'register' }, body: { username: 'maria.s', password: 'long-enough-1', email: 'maria.santos@companya.com', complete_name: 'Maria Santos', ...over } });

/* ───────── names from addresses ───────── */
test('a name is suggested only from clear first.last addresses', () => {
  const t = { 'maria.santos@x.com': 'Maria Santos', 'MARIA.SANTOS@x.com': 'Maria Santos', 'juan_dela-cruz@x.com': 'Juan Dela Cruz', 'anna.lee+audit@x.com': 'Anna Lee',
    'msantos@x.com': '', 'maria.s@x.com': '', 'maria.santos2@x.com': '', 'a.b.c.d.e@x.com': '', 'maria@x.com': '', '': '' };
  for (const [email, name] of Object.entries(t)) assert.equal(D.nameFromEmail(email), name, email);
});
test('domains are normalised and validated', () => {
  assert.equal(D.normalizeDomain(' @Company.CO.nz '), 'company.co.nz');
  for (const ok of ['company.com', 'a-b.co.nz']) assert.ok(D.validDomain(ok), ok);
  for (const bad of ['company', 'com.', '.com', 'a b.com', '-a.com', 'a-.com', 'x@y.com', '']) assert.ok(!D.validDomain(bad), bad);
  assert.equal(D.emailDomain('A@B.com'), 'b.com'); assert.equal(D.emailDomain('a@b@c.com'), '');
});

/* ───────── managing the allowed domains ───────── */
test('only an Executive Administrator manages the allowed domains; several can be allowed', async () => {
  assert.equal((await addDomain('CompanyA.com')).code, 200);
  assert.equal((await addDomain('@companyb.co.nz', 'boss')).code, 200);
  assert.equal((await addDomain('companyc.com')).code, 200);
  assert.equal((await addDomain('companya.com')).code, 409);                    // already there (case-insensitive)
  assert.equal((await addDomain('not a domain')).code, 400);
  assert.equal((await addDomain('another.com', 'ops')).code, 403);               // Operations Administrator
  assert.equal((await addDomain('another.com', 'aud')).code, 403);
  const list = await call('users', 'admin', 'GET', { query: { domains: '1' } });
  assert.deepEqual(list.body.domains.map(d => d.domain), ['companya.com', 'companyb.co.nz', 'companyc.com']);
  assert.equal(list.body.domains[0].created_by, 'admin');
  assert.equal((await call('users', 'ops', 'GET', { query: { domains: '1' } })).code, 403);
  assert.equal((await call('users', 'admin', 'DELETE', { query: { domains: '1', domain: 'companyc.com' } })).code, 200);
  assert.equal((await call('users', 'admin', 'DELETE', { query: { domains: '1', domain: 'companyc.com' } })).code, 404);
  assert.deepEqual((await call('users', 'admin', 'GET', { query: { domains: '1' } })).body.domains.map(d => d.domain), ['companya.com', 'companyb.co.nz']);
  const log = (await sheets.readTable('ActivityLog', { fresh: true })).map(r => r.action);
  assert.ok(log.includes('Added an allowed sign-up email domain') && log.includes('Removed an allowed sign-up email domain'));
});

/* ───────── sign-up ───────── */
test('registration stays closed until an administrator allows a domain', async () => {
  const r = await register();
  assert.equal(r.code, 403); assert.match(r.body.message, /not open yet/);
  assert.equal((await sheets.readTable('Users', { fresh: true })).some(u => u.username === 'maria.s'), false);
});

test('only addresses on an allowed domain can register; the name is suggested; the admin still approves', async () => {
  await addDomain('companya.com'); await addDomain('companyb.co.nz');
  const chk = async email => (await call('auth', null, 'GET', { query: { action: 'email-check', email } })).body;
  assert.deepEqual(await chk('maria.santos@companya.com'), { status: 'success', ok: true, message: '', name: 'Maria Santos' });
  assert.equal((await chk('Maria.Santos@COMPANYB.co.nz')).ok, true);             // case-insensitive
  assert.equal((await chk('msantos@companya.com')).name, '');                    // no reliable name → the person types it
  assert.equal((await chk('maria.santos@yahoo.com')).ok, false);
  assert.equal((await chk('maria.santos@mail.companya.com')).ok, false);         // a sub-domain is not the domain
  assert.equal((await chk('not-an-email')).ok, false);

  const bad = await register({ email: 'maria.santos@yahoo.com' });
  assert.equal(bad.code, 403); assert.match(bad.body.message, /domain is not allowed/);
  assert.equal((await register({ email: '' })).code, 400);
  assert.equal((await register({ email: 'nope' })).code, 400);

  // the person corrects the suggested name before sending
  const ok = await register({ email: 'Maria.Santos@CompanyA.com', complete_name: 'Maria Isabel Santos' });
  assert.equal(ok.code, 200);
  const row = (await sheets.readTable('Users', { fresh: true })).find(u => u.username === 'maria.s');
  assert.equal(row.email, 'maria.santos@companya.com'); assert.equal(row.linked_name, 'Maria Isabel Santos');
  assert.equal(row.status, 'pending'); assert.equal(row.role, 'pending');

  // pending accounts cannot sign in…
  const login = body => call('auth', null, 'POST', { query: { action: 'login' }, body });
  const before = await login({ username: 'maria.s', password: 'long-enough-1' });
  assert.notEqual(before.code, 200);
  // …until an administrator approves them
  const approve = await call('users', 'admin', 'PUT', { body: { id: row.id, role: 'viewer_l1', status: 'approved', linked_name: 'Maria Isabel Santos' } });
  assert.equal(approve.code, 200);
  const after = await login({ username: 'maria.s', password: 'long-enough-1' });
  assert.equal(after.code, 200);
});

test('with no name typed, the suggestion from the address is used; duplicates are refused', async () => {
  await addDomain('companya.com');
  assert.equal((await register({ complete_name: '' })).code, 200);
  assert.equal((await sheets.readTable('Users', { fresh: true })).find(u => u.username === 'maria.s').linked_name, 'Maria Santos');
  assert.equal((await register({ username: 'other.one' })).code, 409);                            // same email
  assert.equal((await register({ email: 'MARIA.SANTOS@companya.com', username: 'other.two' })).code, 409);
  assert.equal((await register({ email: 'x.y@companya.com' })).code, 409);                         // same username
  assert.equal((await register({ username: 'jo', email: 'jo.lee@companya.com', complete_name: 'Jo Lee' })).code, 400);   // username too short
  const nameless = await register({ username: 'nameless', email: 'msantos@companya.com', complete_name: '' });
  assert.equal(nameless.code, 400); assert.match(nameless.body.message, /complete name/);        // address gives no name, none typed
});

test('removing a domain stops new sign-ups from it', async () => {
  await addDomain('companya.com'); await addDomain('companyb.co.nz');
  await call('users', 'admin', 'DELETE', { query: { domains: '1', domain: 'companya.com' } });
  assert.equal((await register()).code, 403);
  assert.equal((await register({ email: 'maria.santos@companyb.co.nz' })).code, 200);
});

/* ───────── importing old PSA / Adviser audits ───────── */
// rows exactly as exported from the old sheet (two real-looking samples per type, from the owner's own data)
const PSA_ROWS = [
  { line: 2, data: { id: '1796181206672175', created_at: '2026-12-02T03:13:26.672Z', policy_number: 'TEst123', program: 'Cactus', case_type: 'MTA', policy_service_associate: 'Test', date_of_assessment: '2026-12-02', auditor: 'Test', insurer: 'QBE',
    adhering_to_timeframes: '100.00', communication: '100.00', accurate_data_entry: '100.00', oversight_of_process: '100.00', customer_client_outcome: '100.00', score: '100.00', comments: 'No comment recorded.', missed_actions: 'None',
    month_name: 'December', week_of_year: '49', week_of_month: '1', year: '2026', criteria_answers: '', deleted_at: '', client_name: 'Test', answers: '{"p01":"1","p02":"1"}', section_scores: '{"s1":100,"s2":100}', details: '{}', form_version: '9' } },
  { line: 3, data: { id: '1789015463396145', created_at: '2026-06-21 22:31:14.277958+00', policy_number: '60001256', program: 'Cactus', case_type: 'Renewal', policy_service_associate: 'Test', date_of_assessment: '2025-06-09', auditor: 'Test', insurer: '',
    adhering_to_timeframes: '100.00', communication: '100.00', accurate_data_entry: '40.00', oversight_of_process: '100.00', customer_client_outcome: '66.67', score: '81.33', comments: 'Claim should have been deleted (12/04/2022)', missed_actions: '',
    month_name: 'June', week_of_year: '24', week_of_month: '2', year: '2025' } }
];
const ADV_ROWS = [
  { line: 2, data: { id: '1795406979616487', created_at: '2026-11-23T04:09:39.616Z', adviser_name: 'Test', policy_number: 'TEst123', date_of_assessment: '2026-11-23', auditor: 'Test', referring_ar_validation: '100', commission_accuracy: '100', referral_notification: '100', score: '100',
    comments: 'No comment recorded.', missed_actions: 'None', month_name: 'November', week_of_year: '48', week_of_month: '4', year: '2026', deleted_at: '', client_name: 'Test', transaction_type: 'Renewal', answers: '{"a1":"1","a2":"1","a3":"1"}', section_scores: '{"s1":100}', details: '{}', form_version: '3' } }
];
const doImport = (who, type, rows) => call('audits', who, 'POST', { query: { import: type }, body: { rows } });

test('only the environment administrator may import; nobody else, whatever their level', async () => {
  for (const who of ['boss', 'ops', 'aud']) assert.equal((await doImport(who, 'psa', PSA_ROWS)).code, 403, who);
  assert.equal((await call('audits', null, 'POST', { query: { import: 'psa' }, body: { rows: PSA_ROWS } })).code, 401);
  assert.equal((await doImport('admin', 'nope', PSA_ROWS)).code, 400);
  assert.equal((await doImport('admin', 'psa', [])).code, 400);
  assert.equal((await doImport('admin', 'psa', Array.from({ length: 501 }, () => PSA_ROWS[0]))).code, 400);
  assert.equal((await call('audits', 'admin', 'GET', {})).body.data.length, 0);   // nothing slipped in
  const me = who => call('auth', who, 'GET', { query: { action: 'me' } });
  assert.equal((await me('admin')).body.env_admin, true);
  assert.equal((await me('boss')).body.env_admin, false);
});

test('PSA import: both generations of rows load, values read back like normal records, and re-uploading never duplicates', async () => {
  const r = await doImport('admin', 'psa', PSA_ROWS);
  assert.equal(r.code, 200);
  assert.deepEqual({ ...r.body, rejected: undefined }, { status: 'success', type: 'psa', inserted: 2, skippedExisting: 0, skippedDeleted: 0, rejected: undefined, });
  const rows = await sheets.readTable('Audits', { fresh: true });
  assert.equal(rows.length, 2);
  const newer = rows.find(x => x.id === '1796181206672175'), older = rows.find(x => x.id === '1789015463396145');
  assert.equal(newer.created_at, '2026-12-02T03:13:26.672Z'); assert.equal(newer.date_of_assessment, '2026-12-02');
  assert.equal(newer.score, '100'); assert.equal(newer.form_version, '9'); assert.equal(newer.answers, '{"p01":"1","p02":"1"}');
  assert.equal(older.created_at, '2026-06-21T22:31:14.277Z');                      // Postgres-style timestamp accepted
  assert.equal(older.score, '81.33'); assert.equal(older.answers, ''); assert.equal(older.insurer, ''); assert.equal(older.comments, 'Claim should have been deleted (12/04/2022)');
  assert.equal(older.week_of_year, '24');

  const again = await doImport('admin', 'psa', PSA_ROWS);
  assert.equal(again.body.inserted, 0); assert.equal(again.body.skippedExisting, 2);
  assert.equal((await sheets.readTable('Audits', { fresh: true })).length, 2);

  // imported and new audits live in the same place
  const created = await call('audits', 'admin', 'POST', { body: { policyNumber: 'PER-9', program: 'Cactus', caseType: 'MTA', policyServiceAssociate: 'Test', dateOfAssessment: '2026-12-03', auditor: 'Test', insurer: 'QBE', score: 90, missedActions: 'None' } });
  assert.equal(created.code, 200, JSON.stringify(created.body));
  const list = (await call('audits', 'admin', 'GET', {})).body.data;
  assert.equal(list.length, 3);
  assert.ok(Number(created.body.record.id) > Number('1796181206672175'));          // new ids always sort after the imported ones
});

test('Adviser import works the same way', async () => {
  const r = await doImport('admin', 'adviser', ADV_ROWS);
  assert.equal(r.code, 200); assert.equal(r.body.inserted, 1);
  const row = (await sheets.readTable('AdviserAudits', { fresh: true }))[0];
  assert.equal(row.adviser_name, 'Test'); assert.equal(row.transaction_type, 'Renewal'); assert.equal(row.form_version, '3'); assert.equal(row.referral_notification, '100');
  assert.equal((await doImport('admin', 'adviser', ADV_ROWS)).body.skippedExisting, 1);
});

test('nothing is guessed: bad rows are rejected with their line number, deleted rows are skipped, good rows still load', async () => {
  const bad = (line, over) => ({ line, data: { ...PSA_ROWS[0].data, id: 'x' + line, ...over } });
  const rows = [
    bad(2, {}),
    bad(3, { date_of_assessment: '6/9/2025' }),              // ambiguous day/month → refused, never guessed
    bad(4, { score: 'N/A' }),
    bad(5, { answers: '{broken' }),
    bad(6, { created_at: 'yesterday' }),
    bad(7, { date_of_assessment: '2025-02-30' }),            // not a real day
    bad(8, { id: '' }),
    bad(9, { deleted_at: '2026-01-01T00:00:00.000Z' }),      // deleted in the old sheet → skipped
    bad(10, { year: '20x6' })
  ];
  const r = await doImport('admin', 'psa', rows);
  assert.equal(r.code, 200);
  assert.equal(r.body.inserted, 1); assert.equal(r.body.skippedDeleted, 1);
  assert.deepEqual(r.body.rejected.map(x => x.line), [3, 4, 5, 6, 7, 8, 10]);
  assert.match(r.body.rejected[0].reason, /date_of_assessment.*YYYY-MM-DD/);
  assert.match(r.body.rejected[1].reason, /score.*not a number/);
  assert.match(r.body.rejected[2].reason, /answers is not valid JSON/);
  assert.equal((await sheets.readTable('Audits', { fresh: true })).length, 1);
  const log = (await sheets.readTable('ActivityLog', { fresh: true })).find(x => x.action === 'Imported old PSA audits');
  assert.ok(log && /1 records/.test(log.target) && /7 rejected/.test(log.detail));
});

test('timestamps from the old sheet: every style parses, nothing odd is accepted', () => {
  assert.equal(IMP.parseTimestamp('2026-12-02T03:13:26.672Z'), '2026-12-02T03:13:26.672Z');
  assert.equal(IMP.parseTimestamp('2026-06-21 22:31:14.277958+00'), '2026-06-21T22:31:14.277Z');
  assert.equal(IMP.parseTimestamp('2026-06-21 22:31:14+13'), '2026-06-21T09:31:14.000Z');
  assert.equal(IMP.parseTimestamp('2026-06-21T22:31:14'), '2026-06-21T22:31:14.000Z');   // no zone = UTC
  for (const bad of ['', 'yesterday', '21/06/2026 10:00', '2026-13-01T00:00:00Z']) assert.equal(IMP.parseTimestamp(bad), null, bad);
});
