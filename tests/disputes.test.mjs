/** Dispute permissions — who may raise, who sees what. Runs the real api/disputes.js against the Sheets fake. */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { buildApi, fake } from './helpers/build-api.mjs';

const { imp } = buildApi();
const sheets = await imp('_db.js');
const auth = await imp('_auth.js');
const F = await imp('_forms.js');
const disputes = (await imp('disputes.js')).default;
const audits = (await imp('audits.js')).default;

let tokens, auditId;
beforeEach(async () => {
  fake.reset(); sheets.resetCaches();
  await sheets.ensureSchema(); await F.ensureBuiltinForms();
  // custom roles replace Viewer L2: one covers every form, one covers only the Adviser form
  await sheets.appendRow('Roles', { id: 'r-all', name: 'Everything', forms: '[]', all_forms: true, scope: 'all', active: true });
  await sheets.appendRow('Roles', { id: 'r-adv', name: 'Advisers only', forms: '["adviser"]', all_forms: false, scope: 'all', active: true });
  const mk = async (id, role, linked = '', roleIds = []) => auth.createToken(await sheets.appendRow('Users', { id: 'u-' + id, username: id, role, status: 'approved', linked_name: linked, role_ids: JSON.stringify(roleIds) }));
  tokens = { admin: await mk('admin', 'admin'), auditor: await mk('aud', 'auditor'), l1: await mk('juan', 'viewer_l1', 'Juan Dela Cruz'),
    l2: await mk('sup', 'member', '', ['r-all']), l2b: await mk('sup2', 'member', '', ['r-all']), narrow: await mk('nar', 'member', '', ['r-adv']) };
  const r = await call(audits, 'auditor', 'POST', { body: { policyNumber: 'PER-1', program: 'Scheme', caseType: 'Renewal', policyServiceAssociate: 'Someone Else', dateOfAssessment: '2026-10-01', auditor: 'Ann', insurer: 'Acme', score: 80, missedActions: 'None' } });
  auditId = r.body.record.id;
});

async function call(handler, who, method, { query = {}, body } = {}) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  await handler({ method, query, body, headers: { 'x-session-token': tokens[who] } }, res);
  await new Promise(r => setTimeout(r, 2)); // ids are millisecond-based
  return res;
}
const raise = (who, over = {}) => call(disputes, who, 'POST', { body: { audit_type: 'psa', audit_id: auditId, subject: 'Score looks wrong', message: 'Please re-check criterion 3.', ...over } });

test('a role-based account can raise a dispute on an audit of a form its roles cover — and only those', async () => {
  const r = await raise('l2');
  assert.equal(r.code, 200);
  assert.equal(r.body.dispute.raised_by_type, 'member');
  const refused = await raise('narrow');                       // holds a role for the Adviser form only; this is a PSA audit
  assert.equal(refused.code, 403); assert.match(refused.body.message, /roles do not let you view/);
});

test('Viewer L1 can still raise a dispute (unchanged)', async () => {
  assert.equal((await raise('l1')).code, 200);
});

test('auditors and admins still cannot raise disputes (they handle them)', async () => {
  assert.equal((await raise('auditor')).code, 403);
  assert.equal((await raise('admin')).code, 403);
});

test('one open dispute per audit per person; a different role-based account can raise their own', async () => {
  assert.equal((await raise('l2')).code, 200);
  assert.equal((await raise('l2')).code, 409);
  assert.equal((await raise('l2b')).code, 200);
});

test('a role-based account sees the disputes of the forms its roles cover — and nothing of the forms they do not cover', async () => {
  await raise('l2'); await raise('l2b'); await raise('l1');
  assert.equal((await call(disputes, 'l2', 'GET')).body.disputes.length, 3);       // r-all covers every form, all records
  assert.equal((await call(disputes, 'narrow', 'GET')).body.disputes.length, 0);   // r-adv covers the Adviser form only; these are PSA disputes
  const l1Dispute = (await call(disputes, 'l1', 'GET')).body.disputes[0];
  assert.equal((await call(disputes, 'l2', 'GET', { query: { id: l1Dispute.id } })).code, 200);
  assert.equal((await call(disputes, 'narrow', 'GET', { query: { id: l1Dispute.id } })).code, 404);
  assert.equal((await call(disputes, 'l1', 'GET')).body.disputes.length, 1);        // an agent without a role still sees only their own
  assert.equal((await call(disputes, 'auditor', 'GET')).body.disputes.length, 3);
});

test('disputes seen through a role are view-only: no reply, no files, no resolve — and the raiser\'s unread dot stays', async () => {
  const d = (await raise('l1')).body.dispute;
  await call(disputes, 'auditor', 'POST', { query: { reply: '1' }, body: { dispute_id: d.id, message: 'On it.' } });   // notifies the raiser
  const listed = (await call(disputes, 'l2', 'GET')).body.disputes[0];
  assert.equal(listed.portal_notified, false);                                      // not shown as unread to somebody else
  const seen = (await call(disputes, 'l2', 'GET', { query: { id: d.id } })).body;
  assert.equal(seen.dispute.can_reply, false);
  assert.equal(seen.messages.length, 2);
  assert.equal((await call(disputes, 'l1', 'GET', { query: { notifications: '1' } })).body.count, 1);   // viewing did not clear it
  assert.equal((await call(disputes, 'l1', 'GET', { query: { id: d.id } })).body.dispute.can_reply, true);
  assert.equal((await call(disputes, 'l2', 'POST', { query: { reply: '1' }, body: { dispute_id: d.id, message: 'hi' } })).code, 404);
  assert.equal((await call(disputes, 'l2', 'PUT', { body: { id: d.id } })).code, 403);
});

test('an “own records only” role: disputes only on records under the account\'s own name — to raise and to view', async () => {
  await sheets.appendRow('Roles', { id: 'r-own', name: 'Own PSA', forms: '["psa"]', all_forms: false, scope: 'own', active: true });
  const mk = async (id, linked) => auth.createToken(await sheets.appendRow('Users', { id: 'u-' + id, username: id, role: 'member', status: 'approved', linked_name: linked, role_ids: JSON.stringify(['r-own']) }));
  tokens.own = await mk('own', 'Maria Santos');
  const mine = await call(audits, 'auditor', 'POST', { body: { policyNumber: 'PER-2', program: 'Scheme', caseType: 'Renewal', policyServiceAssociate: 'Maria  Santos', dateOfAssessment: '2026-10-02', auditor: 'Ann', insurer: 'Acme', score: 90, missedActions: 'None' } });
  const myAudit = mine.body.record.id;
  // the audit of "Someone Else" is not under this account
  const refused = await raise('own');
  assert.equal(refused.code, 403); assert.match(refused.body.message, /under your own name/);
  // her own record can be disputed
  const ok = await raise('own', { audit_id: myAudit });
  assert.equal(ok.code, 200);
  // a dispute that someone else (an agent) raised on her record is visible to her, one on another person's record is not
  tokens.maria = auth.createToken(await sheets.appendRow('Users', { id: 'u-maria', username: 'maria', role: 'viewer_l1', status: 'approved', linked_name: 'Maria Santos', role_ids: '[]' }));
  await raise('l2');                                                                // l2 disputes the "Someone Else" audit
  const seen = (await call(disputes, 'own', 'GET')).body.disputes;
  assert.deepEqual(seen.map(d => String(d.audit_id)), [String(myAudit)]);
  const others = (await call(disputes, 'auditor', 'GET')).body.disputes.find(d => String(d.audit_id) === String(auditId));
  assert.equal((await call(disputes, 'own', 'GET', { query: { id: others.id } })).code, 404);
});

test('full conversation: L2 raises → auditor is notified and replies → L2 notified, replies, auditor resolves', async () => {
  const id = (await raise('l2')).body.dispute.id;
  assert.equal((await call(disputes, 'auditor', 'GET', { query: { notifications: '1' } })).body.count, 1);
  assert.equal((await call(disputes, 'auditor', 'POST', { query: { reply: '1' }, body: { dispute_id: id, message: 'Looking into it.' } })).code, 200);
  assert.equal((await call(disputes, 'l2', 'GET', { query: { notifications: '1' } })).body.count, 1);
  const thread = (await call(disputes, 'l2', 'GET', { query: { id } })).body;
  assert.deepEqual(thread.messages.map(m => m.sender_type), ['portal', 'system']);
  assert.equal((await call(disputes, 'l2', 'POST', { query: { reply: '1' }, body: { dispute_id: id, message: 'Thanks.' } })).code, 200);
  assert.equal((await call(disputes, 'l2', 'PUT', { body: { id } })).code, 403);          // L2 cannot resolve
  assert.equal((await call(disputes, 'auditor', 'PUT', { body: { id } })).code, 200);
  assert.equal((await call(disputes, 'l2', 'POST', { query: { reply: '1' }, body: { dispute_id: id, message: 'more' } })).code, 400); // resolved
});

test('an L2 cannot reply to someone else\'s dispute', async () => {
  const id = (await raise('l1')).body.dispute.id;
  assert.equal((await call(disputes, 'l2', 'POST', { query: { reply: '1' }, body: { dispute_id: id, message: 'hi' } })).code, 404);
});

/* ───────── evidence files on disputes ───────── */

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 7)]);
const b64 = b => b.toString('base64');
const attach = (who, dispute_id, message_id, name, buf) => call(disputes, who, 'POST', { query: { upload: '1' }, body: { dispute_id, message_id, name, data: b64(buf) } });
async function openDispute(who = 'l1') { const r = await raise(who); return { id: r.body.dispute.id, mid: r.body.message_id }; }

test('evidence: requester attaches a file; auditor and requester can read it back byte for byte', async () => {
  const d = await openDispute();
  assert.ok(d.mid, 'raising a dispute returns the first message id');
  const up = await attach('l1', d.id, d.mid, 'screenshot.png', png);
  assert.equal(up.code, 200); assert.equal(up.body.file.size, png.length); assert.equal(up.body.file.mime, 'image/png');
  const thread = await call(disputes, 'auditor', 'GET', { query: { id: d.id } });
  assert.equal(thread.body.messages[0].attachments.length, 1);
  assert.equal(thread.body.messages[0].attachments[0].name, 'screenshot.png');
  for (const who of ['auditor', 'admin', 'l1']) {
    const got = await call(disputes, who, 'GET', { query: { file: up.body.file.id } });
    assert.equal(got.code, 200, who);
    assert.ok(Buffer.from(got.body.data, 'base64').equals(png), who);
  }
});

test('evidence: a file bigger than one cell is split and reassembled exactly', async () => {
  const d = await openDispute();
  const big = Buffer.concat([png, Buffer.from(Array.from({ length: 150000 }, (_, i) => (i * 31) % 251))]);
  const up = await attach('l1', d.id, d.mid, 'big.png', big);
  assert.equal(up.code, 200);
  const got = await call(disputes, 'auditor', 'GET', { query: { file: up.body.file.id } });
  assert.ok(Buffer.from(got.body.data, 'base64').equals(big));
});

test('evidence: auditors can attach to their replies; nobody else can read another person\'s dispute files', async () => {
  const d = await openDispute('l1');
  const rep = await call(disputes, 'auditor', 'POST', { query: { reply: '1' }, body: { dispute_id: d.id, message: 'Evidence from the call log' } });
  assert.ok(rep.body.message_id);
  const up = await attach('auditor', d.id, rep.body.message_id, 'calls.csv', Buffer.from('a,b\n1,2\n'));
  assert.equal(up.code, 200);
  assert.equal((await call(disputes, 'narrow', 'GET', { query: { file: up.body.file.id } })).code, 404);   // a role that does not cover this form
  assert.equal((await call(disputes, 'l2b', 'GET', { query: { file: up.body.file.id } })).code, 200);       // a role that covers it may open the evidence (view-only)
  assert.equal((await call(disputes, 'l1', 'GET', { query: { file: up.body.file.id } })).code, 200);
  // a requester cannot attach to the auditor's message, nor to someone else's dispute
  assert.equal((await attach('l1', d.id, rep.body.message_id, 'x.png', png)).code, 400);
  assert.equal((await attach('l2b', d.id, d.mid, 'x.png', png)).code, 404);
});

test('evidence: rejects wrong types, disguised files, oversize, too many, and resolved disputes', async () => {
  const d = await openDispute();
  assert.equal((await attach('l1', d.id, d.mid, 'page.html', Buffer.from('<script>1</script>'))).code, 400);
  assert.equal((await attach('l1', d.id, d.mid, 'logo.svg', Buffer.from('<svg/>'))).code, 400);
  assert.equal((await attach('l1', d.id, d.mid, 'run.exe', Buffer.from('MZ'))).code, 400);
  assert.equal((await attach('l1', d.id, d.mid, 'fake.png', Buffer.from('<html>not an image</html>'))).code, 400);
  assert.equal((await attach('l1', d.id, d.mid, 'huge.pdf', Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(2000001)]))).code, 400);
  for (let i = 0; i < 5; i++) assert.equal((await attach('l1', d.id, d.mid, `p${i}.png`, png)).code, 200);
  assert.equal((await attach('l1', d.id, d.mid, 'p6.png', png)).code, 400);
  await call(disputes, 'auditor', 'PUT', { body: { id: d.id } });
  assert.equal((await attach('l1', d.id, d.mid, 'late.png', png)).code, 400);
});

test('evidence: file names are cleaned and base64 with line breaks / data-URL prefix is accepted', async () => {
  const d = await openDispute();
  const wrapped = 'data:image/png;base64,' + b64(png).replace(/(.{60})/g, '$1\n');
  const up = await call(disputes, 'l1', 'POST', { query: { upload: '1' }, body: { dispute_id: d.id, message_id: d.mid, name: 'C:\\fakepath\\my  "evidence".png', data: wrapped } });
  assert.equal(up.code, 200);
  assert.equal(up.body.file.name, 'my evidence.png');
  const got = await call(disputes, 'l1', 'GET', { query: { file: up.body.file.id } });
  assert.ok(Buffer.from(got.body.data, 'base64').equals(png));
});

test('dispute screens: attach buttons, chips and the file endpoints are wired up', async () => {
  const fs = await import('node:fs'), path = await import('node:path'), { fileURLToPath } = await import('node:url');
  const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public/index.html'), 'utf8');
  for (const id of ['nd-file-input', 'nd-pending', 'dt-file-input', 'dt-pending']) assert.ok(html.includes(`id="${id}"`), id);
  for (const fn of ['dispAddFiles', 'dispUploadFiles', 'dispOpenFile', 'dispFileChip']) assert.match(html, new RegExp('function ' + fn + '\\('));
  assert.ok(html.includes('/api/disputes?upload=1') && html.includes('/api/disputes?file='));
});

/* ───────── dispute window ───────── */

const dm = await imp('disputes.js');
const setWindow = (who, window_days) => call(disputes, who, 'PUT', { query: { settings: '1' }, body: { window_days } });
const auditDated = async date => (await call(audits, 'auditor', 'POST', { body: { policyNumber: 'PER-' + date, program: 'Scheme', caseType: 'Renewal', policyServiceAssociate: 'Someone Else', dateOfAssessment: date, auditor: 'Ann', insurer: 'Acme', score: 80, missedActions: 'None' } })).body.record.id;

test('window maths: the last day is inclusive, month ends and leap years are handled', () => {
  assert.equal(dm.addDays('2026-10-01', 7), '2026-10-08');
  assert.equal(dm.addDays('2026-02-27', 2), '2026-03-01');
  assert.equal(dm.addDays('2028-02-27', 2), '2028-02-29');
  assert.equal(dm.addDays('2026-12-30', 3), '2027-01-02');
  const w = (today, days = 7) => dm.disputeWindowState('2026-10-01', days, today);
  assert.deepEqual(w('2026-10-08'), { limited: true, open: true, last_day: '2026-10-08', days_left: 0 });   // last day: still open
  assert.equal(w('2026-10-09').open, false);
  assert.equal(w('2026-10-03').days_left, 5);
  assert.deepEqual(dm.disputeWindowState('2026-10-01', 0, '2030-01-01'), { limited: false, open: true });   // 0 = no limit
  assert.equal(dm.disputeWindowState('', 7, '2030-01-01').open, true);                                       // no audit date → never blocks
  assert.match(dm.todayIn('Asia/Manila', new Date('2026-10-21T17:00:00Z')), /^2026-10-22$/);                // 01:00 next day in Manila
  assert.match(dm.todayIn('America/New_York', new Date('2026-10-22T02:00:00Z')), /^2026-10-21$/);
});

test('dispute window: no limit by default; an admin sets it; everyone can read it', async () => {
  const before = await call(disputes, 'l1', 'GET', { query: { settings: '1' } });
  assert.equal(before.body.window_days, 0); assert.match(before.body.today, /^\d{4}-\d{2}-\d{2}$/); assert.ok(before.body.timezone);
  assert.equal((await setWindow('admin', 7)).body.window_days, 7);
  assert.equal((await call(disputes, 'l1', 'GET', { query: { settings: '1' } })).body.window_days, 7);
  assert.equal((await setWindow('admin', 0)).body.window_days, 0);
});

test('dispute window: only admins may change it, and only to a whole number of days 0–365', async () => {
  for (const who of ['auditor', 'l1', 'l2']) assert.equal((await setWindow(who, 7)).code, 403, who);
  for (const bad of [-1, 1.5, 366, 'abc', '', null, undefined]) assert.equal((await setWindow('admin', bad)).code, 400, String(bad));
  assert.equal((await call(disputes, 'admin', 'GET', { query: { settings: '1' } })).body.window_days, 0);
  assert.equal((await setWindow('admin', 365)).code, 200);
});

test('dispute window: raising is refused once the window has passed, allowed inside it, and lifted when removed', async () => {
  const old = await auditDated('2000-01-01'), fresh = await auditDated(dm.todayIn());
  await setWindow('admin', 7);
  const refused = await raise('l1', { audit_id: old });
  assert.equal(refused.code, 403); assert.equal(refused.body.code, 'dispute_window_closed');
  assert.equal(refused.body.last_day, '2000-01-08'); assert.match(refused.body.message, /closed.*2000-01-08.*7 days/);
  assert.equal((await raise('l2', { audit_id: old })).code, 403, 'role-based accounts too');
  assert.equal((await raise('l1', { audit_id: fresh })).code, 200, 'an audit from today is inside the window');
  await setWindow('admin', 0);
  assert.equal((await raise('l1', { audit_id: old })).code, 200, 'no limit again');
});

test('dispute window: a dispute that is already open keeps working after the window closes', async () => {
  const d = await raise('l1'); assert.equal(d.code, 200);
  await setWindow('admin', 1);                                   // the seeded audit (2026-10-01) is long outside a 1-day window
  assert.equal((await raise('l2')).code, 403);
  const rep = await call(disputes, 'l1', 'POST', { query: { reply: '1' }, body: { dispute_id: d.body.dispute.id, message: 'Any update?' } });
  assert.equal(rep.code, 200);
  const up = await call(disputes, 'l1', 'POST', { query: { upload: '1' }, body: { dispute_id: d.body.dispute.id, message_id: rep.body.message_id, name: 'x.csv', data: Buffer.from('a,b\n').toString('base64') } });
  assert.equal(up.code, 200);
});

test('dispute window: an audit that cannot be found is not blocked, and the change is recorded in the Activity Log', async () => {
  await setWindow('admin', 1);
  assert.equal((await raise('l1', { audit_id: 99999 })).code, 200);
  const log = (await sheets.readTable('ActivityLog', { fresh: true })).find(r => r.action === 'Changed the dispute window');
  assert.ok(log); assert.equal(log.username, 'admin'); assert.equal(log.detail, '1 day(s) after the audit date');
});

test('dispute screens: banner, change dialog and the closed-window notice are wired up', async () => {
  const fs = await import('node:fs'), path = await import('node:path'), { fileURLToPath } = await import('node:url');
  const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public/index.html'), 'utf8');
  for (const fn of ['loadDisputeWindow', 'disputeWindowOf', 'disputeButtonHtml', 'disputeWindowBanner', 'openDisputeWindowModal']) assert.match(html, new RegExp('function ' + fn + '\\('));
  assert.ok(html.includes('/api/disputes?settings=1') && html.includes('Dispute window closed.'));
  assert.ok(html.includes('${disputeWindowBanner()}') && html.includes('${canRaiseDispute() ? disputeButtonHtml(type, r)'));
});

/* ───────── a dispute time limit for every audit type (form) ───────── */

const forms = (await imp('forms.js')).default;
const setWindows = (who, body) => call(disputes, who, 'PUT', { query: { settings: '1' }, body });
const getSettings = who => call(disputes, who, 'GET', { query: { settings: '1' } });
// an admin-created form with one old audit (2000-01-01) so that every limit ≥ 1 day has long passed for it
const oldCustomAudit = async (name = 'Claims Review') => {
  const f = (await call(forms, 'admin', 'POST', { body: { name } })).body.form;
  const r = await call(forms, 'admin', 'POST', { query: { records: '1', form: f.id }, body: { fields: { date_of_assessment: '2000-01-01', auditor: 'Ann', reference_no: 'CL-1', person_audited: 'Juan Dela Cruz' }, answers: { i1: '1', i2: '1' }, comments: 'ok', missedActions: 'None' } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  return { form: f, id: r.body.record.id };
};

test('form time limits: a form without its own limit follows the default; the settings carry both', async () => {
  const before = (await getSettings('l1')).body;
  assert.deepEqual(before.windows, {}); assert.equal(before.window_days, 0);
  const r = await setWindows('admin', { window_days: 14, windows: { psa: 3, adviser: 0 } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  assert.equal(r.body.window_days, 14); assert.deepEqual(r.body.windows, { psa: 3, adviser: 0 });
  assert.deepEqual((await getSettings('l1')).body.windows, { psa: 3, adviser: 0 }, 'everyone can read them');
  // `windows` alone leaves the default alone; `window_days` alone (the old call) leaves the form limits alone
  assert.equal((await setWindows('admin', { windows: { psa: 5 } })).body.window_days, 14);
  const old = await setWindows('admin', { window_days: 30 });
  assert.equal(old.body.window_days, 30); assert.deepEqual(old.body.windows, { psa: 5 });
  // null / '' = "use the default again"; the list is replaced as a whole
  assert.deepEqual((await setWindows('admin', { windows: { psa: null, adviser: '' } })).body.windows, {});
});

test('form time limits: every form is judged by its own limit when a dispute is raised', async () => {
  const oldPsa = await auditDated('2000-01-01');
  const { form, id: oldCustom } = await oldCustomAudit();
  // default = no limit, but the PSA form has 7 days: PSA is closed, the other form is still open
  assert.equal((await setWindows('admin', { window_days: 0, windows: { psa: 7 } })).code, 200);
  const psa = await raise('l1', { audit_id: oldPsa });
  assert.equal(psa.code, 403); assert.equal(psa.body.code, 'dispute_window_closed'); assert.match(psa.body.message, /2000-01-08.*7 days/);
  assert.equal((await raise('l2', { audit_type: form.id, audit_id: oldCustom })).code, 200, 'the other form follows the default (no limit)');
  // default = 7 days, but this form is explicitly "no limit": the old PSA audit is closed, the old custom one is open
  await setWindows('admin', { window_days: 7, windows: { [form.id]: 0 } });
  assert.equal((await raise('l1', { audit_id: oldPsa })).code, 403, 'PSA follows the 7-day default');
  assert.equal((await raise('l2b', { audit_type: form.id, audit_id: oldCustom })).code, 200, 'this form has no limit of its own');
  // its own limit of 3 days closes it again, with ITS days in the message
  await setWindows('admin', { windows: { [form.id]: 3 } });
  const closed = await raise('l2', { audit_type: form.id, audit_id: oldCustom, subject: 'again' });
  assert.equal(closed.code, 403); assert.match(closed.body.message, /2000-01-04.*3 days/);
  // removing its own limit puts it back on the default (7 days)
  await setWindows('admin', { windows: {} });
  const back = await raise('l2', { audit_type: form.id, audit_id: oldCustom, subject: 'again' });
  assert.equal(back.code, 403); assert.match(back.body.message, /2000-01-08.*7 days/);
});

test('form time limits: only admins, whole days 0–365, known forms — and a bad entry changes nothing', async () => {
  for (const who of ['auditor', 'l1', 'l2']) assert.equal((await setWindows(who, { windows: { psa: 3 } })).code, 403, who);
  await setWindows('admin', { window_days: 9, windows: { psa: 2 } });
  for (const bad of [-1, 1.5, 366, 'abc']) {
    const r = await setWindows('admin', { window_days: 5, windows: { adviser: 4, psa: bad } });
    assert.equal(r.code, 400, String(bad)); assert.match(r.body.message, /0 \(no limit\) to 365 for “PSA Audit”/);
  }
  assert.equal((await setWindows('admin', { windows: { 'no-such-form': 3 } })).code, 400);
  for (const bad of [[1], 'x', null]) assert.equal((await setWindows('admin', { windows: bad })).code, 400);
  assert.equal((await setWindows('admin', {})).code, 400, 'neither a default nor a list is still an error');
  const after = (await getSettings('admin')).body;
  assert.equal(after.window_days, 9); assert.deepEqual(after.windows, { psa: 2 }, 'nothing was half-saved by the refused requests');
});

test('form time limits: a damaged stored list is ignored and the default still applies', async () => {
  const oldPsa = await auditDated('2000-01-01');
  await setWindows('admin', { window_days: 7 });
  await sheets.appendRow('AppSettings', { key: 'dispute_window_by_form', value: '{not json', updated_by: 'x' });
  const s = (await getSettings('l1')).body;
  assert.deepEqual(s.windows, {}); assert.equal(s.window_days, 7);
  assert.equal((await raise('l1', { audit_id: oldPsa })).code, 403, 'the default is enforced');
  await sheets.updateRow('AppSettings', (await sheets.readTable('AppSettings', { fresh: true })).find(r => r.key === 'dispute_window_by_form').id, { value: JSON.stringify({ psa: 'x', adviser: -3, ok: 4.5, fine: 2 }) });
  assert.deepEqual((await getSettings('l1')).body.windows, { fine: 2 }, 'only valid whole-day entries are kept');
});

test('form time limits: the Activity Log says which forms were given their own limit', async () => {
  await setWindows('admin', { window_days: 7, windows: { psa: 3, adviser: 0 } });
  const log = (await sheets.readTable('ActivityLog', { fresh: true })).filter(r => r.action === 'Changed the dispute window').pop();
  assert.ok(log); assert.match(log.detail, /default 7 day\(s\)/); assert.match(log.detail, /PSA Audit: 3 day\(s\)/); assert.match(log.detail, /Adviser Audit: no limit/);
});

test('form time limits: the screens use the audit type\'s own limit and the admin can edit every form', async () => {
  const fs = await import('node:fs'), path = await import('node:path'), { fileURLToPath } = await import('node:url');
  const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public/index.html'), 'utf8');
  for (const fn of ['disputeWindowOf', 'dwRowHtml', 'dwModeChange', 'saveDisputeWindows']) assert.match(html, new RegExp('function ' + fn + '\\('), fn);
  assert.ok(html.includes('disputeDaysFor = type =>') && html.includes('disputeWindowOf(r.Date_of_Assessment, type)'), 'the button looks up THIS audit type');
  assert.ok(html.includes('disputeWin.byForm = json.windows'), 'the per-form limits are loaded');
  assert.ok(html.includes('window_days: days, windows') && html.includes('Use the default') && html.includes('Its own limit…'));
  assert.ok(html.includes('Different for'), 'the banner names the forms that differ from the default');
  assert.ok(html.includes('keepModalOpen(saveDisputeWindows)'), 'a rejected entry keeps the dialog (and what was typed) open');
});

/* ───────── a dispute opens as a page, not a pop-up ───────── */

test('dispute thread: opens as a full page in the main area with a Back button and a message box — no pop-up left', async () => {
  const fs = await import('node:fs'), path = await import('node:path'), { fileURLToPath } = await import('node:url');
  const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public/index.html'), 'utf8');
  assert.equal(html.includes('dispute-thread-modal'), false, 'the pop-up is gone');
  // each element the reply / resolve / evidence code looks up exists exactly once (a second copy would be found first)
  for (const id of ['dt-subject', 'dt-meta', 'dt-messages', 'dt-pending', 'dt-footer', 'dt-file-input', 'dt-reply-input', 'dt-send-btn', 'dt-actions']) assert.equal(html.split(`id="${id}"`).length - 1, 1, id);
  const body = fn => { const i = html.indexOf(fn); assert.ok(i > -1, fn); return html.slice(i, i + 3200); };
  // opening draws into the page area; the list's click handler is unchanged
  assert.ok(body('async function openDisputeThread(').includes("document.getElementById('main-content')") && html.includes("onclick=\"openDisputeThread('${d.id}')\""));
  // Back returns to the list of the current menu item
  assert.ok(body('function closeDisputeThread()').includes('changeView(state.view)') && html.includes('closeDisputeThread()" class="text-xs font-bold'));
  // reply / resolve only refresh the conversation (the page and the typed state are not rebuilt)
  assert.ok(html.includes('openDisputeThread(id, true);') && html.includes('openDisputeThread(activeDisputeId, true);'));
  // the compact message box: Enter sends, Shift+Enter makes a new line; evidence button and Resolve are kept
  assert.ok(html.includes('<textarea id="dt-reply-input" rows="2"') && html.includes('submitDisputeReply(); }"'));
  assert.ok(html.includes('id="dt-resolve-btn"') && html.includes("onclick=\"resolveActiveDispute()\""));
  // the audit's own detail still opens (as a pop-up over the page)
  assert.ok(body('async function openAuditFromDispute(').includes('openRecordDetail(record, auditType);'));
});

/* ───────── the dispute page covers the whole main-content area ───────── */

test('dispute page: one card across the full width and height of the main-content area, not a centred box', async () => {
  const fs = await import('node:fs'), path = await import('node:path'), { fileURLToPath } = await import('node:url');
  const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public/index.html'), 'utf8');
  const a = html.indexOf('function disputeThreadPageHtml(){'), page = html.slice(a, html.indexOf('async function openDisputeThread(', a));
  assert.ok(page.includes('id="dt-page"') && page.includes('w-full') && page.includes('flex flex-col'), 'a single full-width card');
  assert.ok(!page.includes('max-w-4xl') && !page.includes('mx-auto'), 'no narrow centred column any more');
  assert.equal(html.split('id="dt-page"').length - 1, 1);
  // Back lives in the page's own header bar (the card is the only root) and the message box stays at the bottom
  assert.ok(page.indexOf('closeDisputeThread()') < page.indexOf('id="dt-subject"') && page.indexOf('id="dt-messages"') < page.indexOf('id="dt-footer"'));
  assert.ok(page.includes('flex-1 overflow-y-auto'), 'the conversation scrolls inside the page, the message box does not move');
  // wide screens: bubbles keep a readable width instead of stretching with the page
  assert.ok(html.includes('style="max-width:min(80%, 46rem)"') && !html.includes('class="max-w-[80%] ${m.sender_type'));
  // opening: from the top of the page, fitted to the screen; and it follows window resizes
  const open = html.slice(html.indexOf('async function openDisputeThread('), html.indexOf('function fitDisputePage'));
  assert.ok(open.includes('window.scrollTo(0, 0); fitDisputePage();'));
  assert.ok(html.includes("window.addEventListener('resize', fitDisputePage);"));
});

test('dispute page: the height is whatever is left under the header and padding — also on a phone with the bottom menu', async () => {
  const fs = await import('node:fs'), path = await import('node:path'), vm = await import('node:vm'), { fileURLToPath } = await import('node:url');
  const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public/index.html'), 'utf8');
  const a = html.indexOf('function fitDisputePage(){'), code = html.slice(a, html.indexOf('window.addEventListener(\'resize\', fitDisputePage);', a));
  const page = { style: {} }, wrap = { id: 'wrap' }, main = { id: 'main-content', parentElement: wrap }, header = { offsetHeight: 56 };
  const ctx = vm.createContext({ window: { innerHeight: 900 }, getComputedStyle: el => (el === main ? { paddingTop: '24px', paddingBottom: '24px' } : { paddingBottom: ctx.wrapPad }),
    document: { getElementById: id => (id === 'dt-page' ? ctx.pageEl : id === 'main-content' ? main : null), querySelector: () => header }, pageEl: page, wrapPad: '0px' });
  vm.runInContext(code + '\nthis.fit = fitDisputePage;', ctx);
  ctx.fit();
  assert.equal(page.style.height, '796px', 'desktop: 900 − header 56 − padding 24 + 24');
  ctx.wrapPad = '80px'; ctx.window.innerHeight = 700; ctx.fit();   // phone: pb-20 is kept free for the bottom menu
  assert.equal(page.style.height, '516px', 'phone: 700 − 56 − 48 − 80');
  ctx.window.innerHeight = 300; ctx.fit();
  assert.equal(page.style.height, '352px', 'never squeezed below a usable message area');
  ctx.pageEl = null; assert.doesNotThrow(() => ctx.fit(), 'does nothing when no dispute is open');
});
