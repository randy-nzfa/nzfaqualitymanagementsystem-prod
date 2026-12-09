/**
 * Regression tests for the Portal Assistant (api/chat.js).
 *   npm test
 * They run offline: the Google Sheets / auth layers are replaced with small in-memory stubs and the AI
 * service is simulated, so no keys or network are needed. Run them after any change to api/chat.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

/* ── build a copy of api/chat.js whose imports point at stubs ── */
function buildModule() {
  let src = fs.readFileSync(path.join(root, 'api/chat.js'), 'utf8');
  const stub = `
const __norm = s => String(s||'').toUpperCase().replace(/[^A-Z0-9]/g,'');
const normAlnum = __norm;
const readTable = async t => (globalThis.__DB[t] || []);
const appendRow = async (t, o) => { (globalThis.__DB[t] = globalThis.__DB[t] || []).push({ id: String(Date.now()), created_at: new Date().toISOString(), ...o }); return o; };
// mirrors api/_roles.js accessFor(): admin/auditor all · Viewer L1 own · role-based accounts → globalThis.__MEMBER_ACCESS[formId]
const accessFor = async (s, id) => ['admin','auditor'].includes(s.role) ? 'all' : s.role === 'viewer_l1' ? 'own'
  : s.role === 'psa' ? (id === 'psa' ? 'own' : null) : s.role === 'adviser' ? (id === 'adviser' ? 'own' : null)
  : s.role === 'member' ? ((globalThis.__MEMBER_ACCESS || {})[id] || null) : null;
const __nn = v => String(v||'').toLowerCase().replace(/[,]/g,' ').replace(/\\s+/g,' ').trim();
const sameName = (a,b) => { const x=__nn(a), y=__nn(b); return !!x && x===y; };
const verifySessionLive = async (req) => req.__session;
// mirrors api/_admin.js isSubAdmin()
const isSubAdmin = s => !!s && s.role === 'admin' && String(s.admin_level || '').trim().toLowerCase() === 'sub';
const ensureBootstrap = async () => {};
const featureBlocked = async () => false;   // feature switches are tested in tests/features.test.mjs
`;
  src = src
    .replace(/import \{[^}]*\} from '\.\/_db\.js';/, '')
    .replace(/import \{[^}]*\} from '\.\/_auth\.js';/, '')
    .replace(/import \{[^}]*\} from '\.\/_roles\.js';/, '')
    .replace(/import \{[^}]*\} from '\.\/_admin\.js';/, '')
    .replace(/import \{[^}]*\} from '\.\/_bootstrap\.js';/, '')
    .replace(/import \{[^}]*\} from '\.\/_features\.js';/, '');
  const out = path.join(here, '.build');
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, 'chat_under_test.mjs');
  fs.writeFileSync(file, stub + src);
  return pathToFileURL(file).href;
}

/* ── sample data (dates fixed; "today" is 8 Oct 2026) ── */
const A = (d, sc, who, n, extra = {}) => ({ policy_number: 'PER-P10000' + n, policy_service_associate: who, score: String(sc), date_of_assessment: d, program: 'Scheme', case_type: 'Renewal call', auditor: 'Ann', comments: 'Not called back in time', missed_actions: 'No follow-up | Wrong template', adhering_to_timeframes: '100', communication: '80', ...extra });
const V = (d, sc, who, n) => ({ policy_number: 'ADV-A10000' + n, adviser_name: who, score: String(sc), date_of_assessment: d, auditor: 'Ben', transaction_type: 'Renewal', comments: 'ok', missed_actions: 'None', referring_ar_validation: '100' });
function freshDb() {
  globalThis.__DB = {
    Audits: [A('2026-09-02', 90, 'Juan Dela Cruz', 1), A('2026-09-15', 80, 'Juan Dela Cruz', 2), A('2026-09-30', 95, 'Juan Dela Cruz', 3), A('2026-08-31', 70, 'Juan Dela Cruz', 4),
      A('2026-10-01', 100, 'Juan Dela Cruz', 5), A('2026-10-05', 60, 'Juan Dela Cruz', 6), A('2025-09-10', 85, 'Juan Dela Cruz', 7), A('2026-09-09', 50, 'Maria Santos', 8),
      A('2026-04-10', 88, 'April Reyes', 9), A('2026-05-12', 77, 'Juan Dela Cruz', 10)],
    AdviserAudits: [V('2026-09-20', 88, 'juan  dela cruz', 1), V('2026-09-21', 92, 'juan dela cruz', 2), V('2026-07-01', 60, 'Juan Dela Cruz', 3), V('2026-09-22', 40, 'Pedro Reyes', 4)],
    Disputes: [{ id: 1, raised_by_id: '7', status: 'open', subject: 'Score too low', audit_type: 'psa', raised_by_name: 'Juan', created_at: '2026-09-10' }, { id: 2, raised_by_id: '8', status: 'open', subject: 'Other', audit_type: 'psa', raised_by_name: 'Maria', created_at: '2026-09-11' }],
    Users: [{ id: 1, username: 'admin', role: 'admin', status: 'approved', password_hash: 'SECRET' }, { id: 2, username: 'newbie', role: 'pending', status: 'pending', linked_name: 'New Person', created_at: '2026-10-01', password_hash: 'SECRET' }],
    AuditChecklist: [{ program: 'Cactus', audited: true }, { program: 'Cactus', audited: false }], AdviserAuditChecklist: [{ audited: false }], ChatFeedback: []
  };
}
const NOW = new Date(Date.UTC(2026, 9, 8));
const S = {
  agent: { id: '7', role: 'viewer_l1', linked_name: 'Juan Dela Cruz', username: 'juan' },
  admin: { id: '1', role: 'admin', linked_name: 'Admin', username: 'admin' },
  aud: { id: '2', role: 'auditor', linked_name: 'Ann', username: 'ann' },
  l2: { id: '3', role: 'member', linked_name: 'Lead', username: 'lead' }   // a role-based account (the former Viewer L2 is now a role)
};
const ctxOf = (s, extra = {}) => ({ role: s.role, username: s.username, linkedName: s.linked_name, now: NOW, ...extra });

freshDb();
globalThis.__MEMBER_ACCESS = { psa: 'all', adviser: 'all' };   // the 'l2' test account holds a role covering both forms, every record
const mod = await import(buildModule());
const ask = async (who, q, extra) => (await mod.basicAnswer(q, S[who], ctxOf(S[who], extra))).reply;
const mkRes = () => { const r = {}; r.status = c => { r.code = c; return r; }; r.json = o => { r.body = o; return r; }; r.end = () => r; return r; };

/* ═══════════════ question routing ═══════════════ */
const ROUTES = [
  ['agent', 'what is my average score', /average/i], ['agent', 'how am i doing', /results/i], ['agent', 'what is my pass rate', /pass rate/i],
  ['agent', 'do i have failed audits', /failed/i], ['agent', 'show my latest audits', /Latest/],
  ['agent', 'what is the passing score', /85%/], ['agent', 'how is the score calculated', /criteria/i], ['agent', 'how do i raise a dispute', /Raising a dispute/],
  ['agent', 'i disagree with my audit score', /Raising a dispute/], ['agent', 'any open disputes?', /open/], ['agent', 'how do i create an account', /Creating an account/],
  ['agent', 'i forgot my password', /Forgot/], ['agent', 'how do i log out', /Sign Out/], ['agent', 'how do i login', /Logging in/],
  ['agent', 'how do i download my records', /Download/], ['agent', 'why cant i see my audits', /matches/], ['agent', 'what is my role', /Role/],
  ['agent', 'who am i', /signed in/], ['agent', 'what can each account level do', /Custom roles/], ['agent', 'how do i turn on dark mode', /Dark Mode/],
  ['agent', 'what does PSA mean', /Policy Service Associate/], ['agent', 'what is cactus', /Cactus/], ['agent', 'why is my score 99.9 and not 100', /cut/],
  ['agent', 'how do i submit an audit', /Auditors and Admins/], ['agent', 'who has the lowest score', /only available/],
  ['agent', 'my score is wrong', /dispute/i], ['agent', 'my account is pending', /approval/i],
  ['agent', 'pasword reset', /Forgot/], ['agent', 'hw do i raise a disput', /Raising/], ['agent', 'dashbord', /My Stats/], ['agent', 'blah blah blah', /not sure/i],
  ['admin', 'how do i upload a checklist', /drag/i], ['admin', 'how do i edit an audit', /Edit/], ['admin', 'how do i restore a deleted audit', /Recycle Bin/],
  ['admin', 'any accounts waiting for approval', /waiting for approval/], ['admin', 'how do i approve a new user', /Approve/], ['admin', 'how do i add a case type', /Reference Data/], ['admin', 'how do i create a new form to audit another program', /Form Builder/], ['admin', 'where do i delete a form', /Deleted forms/], ['agent', 'how do i add a new audit form', /admin/i], ['l2', 'how do i raise a dispute', /My Disputes/],
  ['admin', 'how do I reset a user\'s password', /Password Resets/], ['admin', 'how is maria doing', /Maria Santos/], ['admin', 'how many audits in april', /April 2026/],
  ['admin', 'who has the lowest average score', /lowest/], ['admin', 'what does BAL mean', /Blanket/], ['admin', 'any pending accounts', /waiting for approval/],
  ['admin', 'show chatbot feedback', /feedback/i], ['admin', 'how do i merge duplicate names', /Possible duplicates/], ['admin', 'how do i add many names at once', /Add many/], ['aud', 'can i delete a user', /admin/i], ['l2', 'any open disputes', /don't have access/], ['l2', 'can i edit audits', /Auditor or Admin/]
];
for (const [who, q, re] of ROUTES) {
  test(`routes [${who}] "${q}"`, async () => { freshDb(); assert.match(await ask(who, q), re); });
}

/* ═══════════════ periods & counts ═══════════════ */
test('named month gives that month, count first', async () => {
  freshDb();
  const r = await ask('agent', 'how many audits in September');
  assert.match(r, /September 2026/); assert.match(r, /\*\*5 audits\*\* \(PSA 3 · Adviser 2\)/);
});
test('September average and pass rate match the data', async () => {
  freshDb();
  assert.match(await ask('agent', 'average score in september'), /\*\*89\.0%\*\*/);          // (90+80+95+88+92)/5
  assert.match(await ask('agent', 'pass rate in september'), /\*\*80\.0%\*\*/);              // 4 of 5 pass
});
test('a different year is respected', async () => { freshDb(); assert.match(await ask('agent', 'how many audits in september 2025'), /September 2025.*\*\*1 audit\*\*/); });
test('future month means last year', async () => { freshDb(); assert.match(await ask('agent', 'how many audits in december'), /December 2025/); });
test('empty period lists months that have audits', async () => { freshDb(); assert.match(await ask('agent', 'how many audits in december'), /Months that do have audits/); });
test('admin sees everyone in the month', async () => { freshDb(); assert.match(await ask('admin', 'how many audits in september'), /\*\*7 audits\*\* \(PSA 4 · Adviser 3\)/); });
test('per-month breakdown', async () => { freshDb(); assert.match(await ask('agent', 'audits per month in 2026'), /Audits per month/); });
test('"May" the verb is not a month', async () => { freshDb(); assert.doesNotMatch(await ask('agent', 'may i see my audits'), /May 2026/); });
test('parsePeriod basics', () => {
  const p = (t) => mod.parsePeriod(t, NOW);
  assert.equal(p('last month').label, 'September 2026');
  assert.equal(p('this month').label, 'October 2026');
  assert.equal(p('Q2 2026').label, 'Q2 2026');
  assert.equal(p('january to march').label, 'January–March 2026');
  assert.equal(p('on september 15').label, '15 September 2026');
  assert.equal(p('2025').label, '2025');
  assert.equal(p('nothing here').explicit, false);
});
test('follow-up reuses the previous topic', async () => {
  freshDb();
  const r = await ask('agent', 'what about october?', { prevUser: 'failed audits in september' });
  assert.match(r, /failed/i); assert.match(r, /October 2026/);
});

/* ═══════════════ privacy / scoping ═══════════════ */
test('agent cannot look up someone else\'s policy', async () => { freshDb(); assert.match(await ask('agent', 'look up policy PER-P100008'), /couldn't find/); });
test('admin can look up any policy', async () => { freshDb(); assert.match(await ask('admin', 'look up policy PER-P100008'), /PER-P100008/); });
test('"policy number" words are not treated as a policy number', async () => { freshDb(); assert.doesNotMatch(await ask('agent', 'how do i search policy number'), /couldn't find an audit/); });
test('agent sees only their own disputes', async () => { freshDb(); assert.match(await ask('agent', 'any open disputes'), /\*\*1 open\*\*/); });

/* ═══════════════ AI tools ═══════════════ */
const toolUse = (id, name, input) => ({ type: 'tool_use', id, name, input });
const reply = (content, stop) => ({ content, stop_reason: stop });
async function runChat(session, body, queue) {
  freshDb(); process.env.ANTHROPIC_API_KEY = 'test'; const reqs = [];
  globalThis.fetch = async (u, o) => { reqs.push(JSON.parse(o.body)); const n = queue.shift(); if (n instanceof Error) throw n; if (n.status) return { ok: false, status: n.status, json: async () => ({}) }; return { ok: true, json: async () => n }; };
  const res = mkRes(); await mod.default({ method: 'POST', body: { tz: 0, ...body }, __session: session }, res);
  delete process.env.ANTHROPIC_API_KEY; return { res, reqs };
}
test('AI: agent lookups are limited to their own audits and ignore a person filter', async () => {
  const { res, reqs } = await runChat(S.agent, { message: 'audits in september?' }, [
    reply([toolUse('t1', 'query_audits', { period: 'September 2026', person: 'Maria Santos' })], 'tool_use'),
    reply([{ type: 'text', text: 'In September 2026 you had 5 audits.' }], 'end_turn')]);
  const out = JSON.parse(reqs[1].messages.at(-1).content[0].content);
  assert.equal(out.audits, 5); assert.ok(!JSON.stringify(out).includes('Maria'));
  assert.equal(res.body.mode, 'ai'); assert.equal(res.body.verified, true); assert.deepEqual(reqs[0].temperature, 0);
});
test('AI: tools an account may not use are refused, password hashes never leave', async () => {
  const a = await runChat(S.agent, { message: 'list users' }, [reply([toolUse('x', 'account_overview', {})], 'tool_use'), reply([{ type: 'text', text: 'I cannot see accounts.' }], 'end_turn')]);
  assert.match(JSON.parse(a.reqs[1].messages.at(-1).content[0].content).error, /not available/);
  const b = await runChat(S.admin, { message: 'overview' }, [reply([toolUse('u', 'account_overview', {})], 'tool_use'), reply([{ type: 'text', text: 'There are 2 accounts.' }], 'end_turn')]);
  assert.ok(!JSON.stringify(b.reqs[1].messages).includes('SECRET'));
});
test('AI: an answer with an invented figure is sent back for correction, then accepted', async () => {
  const { res, reqs } = await runChat(S.agent, { message: 'how many audits in september?' }, [
    reply([toolUse('t1', 'query_audits', { period: 'September 2026' })], 'tool_use'),
    reply([{ type: 'text', text: 'In September 2026 you had 977 audits.' }], 'end_turn'),            // 977 is invented (a number the data can never contain)
    reply([{ type: 'text', text: 'In September 2026 you had 5 audits.' }], 'end_turn')]);
  assert.equal(reqs.length, 3); assert.match(reqs[2].messages.at(-1).content, /AUTOMATIC CHECK/);
  assert.match(res.body.reply, /5 audits/); assert.equal(res.body.verified, true);
});
test('AI: a figure that stays unsupported is flagged, not silently trusted', async () => {
  const { res } = await runChat(S.agent, { message: 'september?' }, [
    reply([toolUse('t1', 'query_audits', { period: 'September 2026' })], 'tool_use'),
    reply([{ type: 'text', text: 'You had 977 audits.' }], 'end_turn'), reply([{ type: 'text', text: 'You had 977 audits.' }], 'end_turn')]);   // 977: a number the seed data can never contain (the data is dated relative to today, so a small number like 9 sometimes matched)
  assert.equal(res.body.verified, false); assert.match(res.body.reply, /couldn't verify/);
});
test('AI: failure falls back to the built-in assistant and says so', async () => {
  const { res } = await runChat(S.agent, { message: 'what is my average score' }, [{ status: 529 }]);
  assert.equal(res.body.mode, 'basic'); assert.equal(res.body.fallback, 'unavailable'); assert.match(res.body.reply, /average/i);
});
test('AI: runaway tool loops are capped', async () => {
  const q = Array.from({ length: 12 }, () => reply([toolUse('z', 'query_audits', {})], 'tool_use'));
  const { res, reqs } = await runChat(S.agent, { message: 'loop' }, q);
  assert.ok(reqs.length <= 8); assert.equal(res.body.mode, 'basic');
});
test('AI: unclear period and ambiguous names are flagged to the model', async () => {
  const x = await runChat(S.admin, { message: 'x' }, [reply([toolUse('a', 'query_audits', { period: 'gibberish period' }), toolUse('b', 'query_audits', { person: 'reyes' })], 'tool_use'), reply([{ type: 'text', text: 'ok' }], 'end_turn')]);
  const outs = x.reqs[1].messages.at(-1).content.map(c => JSON.parse(c.content));
  assert.match(outs[0].notes.join(' '), /could not be understood/);
  assert.ok(outs[1].matched_people.length === 2, 'April Reyes and Pedro Reyes both match');
});

/* ═══════════════ the answer checker ═══════════════ */
test('verifyReply accepts figures from the data and simple arithmetic', () => {
  const data = [{ audits: 5, avg_score: '89.0', pass_rate: '80.0' }, { audits: 3, avg_score: '85.0' }];
  assert.ok(mod.verifyReply('You had 5 audits, average 89.0% and pass rate 80.0%.', data, '').ok);
  assert.ok(mod.verifyReply('That is 4.0 points higher than the other month.', data, '').ok);   // 89.0 − 85.0
  assert.ok(mod.verifyReply('Pass mark is 85%.', data, '').ok);
});
test('verifyReply rejects invented figures and policy numbers', () => {
  const data = [{ audits: 5, avg_score: '89.0', policy: 'PER-P100234' }];
  assert.ok(!mod.verifyReply('You had 6 audits.', data, '').ok);
  assert.ok(!mod.verifyReply('Average 91.2%.', data, '').ok);
  assert.ok(!mod.verifyReply('See policy PER-P999999.', data, '').ok);
  assert.ok(mod.verifyReply('See policy PER-P100234.', data, '').ok);
  assert.ok(mod.verifyReply('1. First step\n2. Second step', data, '').ok);              // list numbering is fine
});

test('verifyReply: realistic good answers pass, realistic mistakes are caught', () => {
  const tool = [{ period: 'September 2026', audits: 7, avg_score: '82.5', pass_rate: '57.1', pass: 4, fail: 3, psa_audits: 4, adviser_audits: 3,
    groups: [{ key: '2026-08', audits: 2, avg_score: '75.0' }, { key: '2026-09', audits: 7, avg_score: '82.5' }],
    audits_listed: [{ date: '2026-09-09', policy: 'PER-P100008', person: 'Maria Santos', score: '50.0' }, { date: '2026-09-22', policy: 'ADV-A100004', person: 'Pedro Reyes', score: '40.0' }] }];
  const good = ['In **September 2026** there were **7 audits** (PSA 4 · Adviser 3) with an average of **82.5%** and a pass rate of **57.1%** — 3 failed.',
    'Here are the 2 lowest scores:\n1. PER-P100008 — Maria Santos — **50.0%** (9 Sep)\n2. ADV-A100004 — Pedro Reyes — **40.0%** (22 Sep)',
    'September (82.5%) is 7.5 points higher than August (75.0%), and had 5 more audits.', 'That is 4 passes out of 7, i.e. 57.1%.',
    'PSA and Adviser together make 7 audits.', 'The lowest was on September 9 at 50.0%.'];
  const bad = ['September had 8 audits.', 'The average was 83.0%.', 'Maria scored 52.0%.', 'There were 12 audits in total.', 'You had 9 audits on 9 September.'];
  for (const t of good) assert.ok(mod.verifyReply(t, tool, 'how was september').ok, 'should pass: ' + t);
  for (const t of bad) assert.ok(!mod.verifyReply(t, tool, 'how was september').ok, 'should be caught: ' + t);
});

/* ═══════════════ feedback ═══════════════ */
test('feedback is stored (trimmed) and visible to admin only', async () => {
  freshDb();
  const res = mkRes();
  await mod.default({ method: 'POST', body: { action: 'feedback', rating: 'down', question: 'q'.repeat(2000), answer: 'a', mode: 'ai', comment: 'wrong month' }, __session: S.agent }, res);
  assert.equal(res.body.status, 'success'); assert.equal(globalThis.__DB.ChatFeedback.length, 1); assert.ok(globalThis.__DB.ChatFeedback[0].question.length <= 600);
  assert.match(await ask('admin', 'show chatbot feedback'), /1 👎|\*\*1 👎\*\*/);
  assert.match(await ask('agent', 'show chatbot feedback'), /Only \*\*admins\*\*|not sure|feedback/i);
  const bad = mkRes(); await mod.default({ method: 'POST', body: { action: 'feedback', rating: 'meh' }, __session: S.agent }, bad); assert.equal(bad.code, 400);
});

/* ═══════════════ help text must match the real screens ═══════════════ */
test('every screen / button the help text mentions exists in the app', () => {
  const html = fs.readFileSync(path.join(root, 'public/index.html'), 'utf8').toLowerCase();
  const labels = ['Create account', 'Forgot password', 'Sign Out', 'Change Password', 'Dark Mode', 'Password Resets', 'My Records', 'My Disputes', 'My Stats',
    'Submit Audit', 'Recycle Bin', 'Restore', 'Delete Forever', 'Reset column order', 'Approve', 'User Management', 'New Account', 'Reference Data', 'Clear Filters',
    'Resolved', 'Audit Detail', 'By Associate', 'By Program', 'By Case Type', 'By Adviser', 'Exception Drivers', 'Audit Checklist', 'Blanket/Scheme', 'Download',
    'Upload', 'Header', 'Avg Score', 'Pass Rate', 'Add many', 'Show removed', 'Form Builder', 'New Form', 'Deleted forms', 'Delete permanently', 'Save form', 'Preview', 'Duplicate', 'Possible duplicates', 'Found in audits but not in this list', 'Merge', 'Rename'];
  const missing = labels.filter(l => !html.includes(l.toLowerCase()));
  assert.deepEqual(missing, []);
});

test('the assistant says when it recognised nothing, so the page can try the Help & FAQs entries', async () => {
  const unknown = await mod.basicAnswer('zzqx blorptang wibble', S.admin, ctxOf(S.admin));
  assert.equal(unknown.unmatched, true);
  const known = await mod.basicAnswer('How do I change my password?', S.admin, ctxOf(S.admin));
  assert.ok(!known.unmatched);
});

test('help: admins are told how to change the logo and colours; others are pointed to an admin', async () => {
  const adminAns = await ask('admin', 'How do I change the logo or colors of the system?');
  assert.match(adminAns, /Settings/); assert.match(adminAns, /Save changes/);
  const otherAns = await ask('agent', 'How do I change the logo or colors of the system?');
  assert.match(otherAns, /administrator/i); assert.doesNotMatch(otherAns, /Save changes/);
});

test('help: Form Builder answer explains weights, critical criteria and the active switch', async () => {
  const ans = await ask('admin', 'How do I make a criterion critical or change its weight?');
  assert.match(ans, /Weight/); assert.match(ans, /Critical criterion/); assert.match(ans, /Active form/);
});

/* ═══════════════ forms set to "No passing rate required" ═══════════════ */
test('no passing rate on a form: the assistant never reports a pass rate or failures for it', async () => {
  freshDb();
  const nopass = id => ({ id, definition: JSON.stringify({ passRequired: false }) });
  try {
    // both built-in forms without a passing rate
    globalThis.__DB.AuditForms = [nopass('psa'), nopass('adviser')];
    const rate = await ask('agent', 'pass rate in september');
    assert.match(rate, /no passing rate is required/i); assert.doesNotMatch(rate, /\d+\.\d%\*\* \(/);
    assert.match(await ask('agent', 'do i have any failed audits'), /no failed audits/i);
    assert.doesNotMatch(await ask('agent', 'how many audits in september'), /pass rate \*\*/i);
    assert.match(await ask('agent', 'how many audits in september'), /no passing rate is required/i);
    // only PSA without a passing rate: the figure covers the Adviser audits alone (88 and 92 both pass → 2 of 2)
    globalThis.__DB.AuditForms = [nopass('psa')];
    assert.match(await ask('agent', 'pass rate in september'), /\*\*100\.0%\*\*.*2 of 2/);
  } finally { freshDb(); }
  // untouched forms behave exactly as before
  assert.match(await ask('agent', 'pass rate in september'), /\*\*80\.0%\*\*/);
});
