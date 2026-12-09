/**
 * Form Builder tests — run the REAL api/*.js files and the REAL data layer (api/_db.js) against an
 * in-memory PostgreSQL (PGlite, tests/helpers/fake-db.mjs). No network, no credentials.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { buildApi, fake } from './helpers/build-api.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const { imp } = buildApi();
const sheets = await imp('_db.js');
const auth = await imp('_auth.js');
const boot = await imp('_bootstrap.js');
const F = await imp('_forms.js');
const routes = { forms: (await imp('forms.js')).default, audits: (await imp('audits.js')).default, adviser: (await imp('adviser-audits.js')).default, stats: (await imp('stats.js')).default, disputes: (await imp('disputes.js')).default };
const refMod = (await imp('reference.js')).default;
routes.reference = refMod;
routes.users = (await imp('users.js')).default;

let tokens;
beforeEach(async () => {
  fake.reset();
  sheets.resetCaches();
  // (ensureBootstrap is memoised per process, so build the empty spreadsheet's tabs + first admin directly)
  await sheets.ensureSchema();
  await F.ensureBuiltinForms();
  const admin = await sheets.appendRow('Users', { id: 'u-admin', username: 'admin', role: 'admin', status: 'approved', linked_name: '' });
  // Viewer L2 was replaced by custom roles: 'l2' below is a role-based account holding a role that covers every form, every record
  await sheets.appendRow('Roles', { id: 'r-all', name: 'Everything', forms: '[]', all_forms: true, scope: 'all', active: true });
  const mk = async (username, role, linked = '', roleIds = []) => auth.createToken(await sheets.appendRow('Users', { id: 'u-' + username, username, role, status: 'approved', linked_name: linked, role_ids: JSON.stringify(roleIds) }));
  tokens = { admin: auth.createToken(admin), auditor: await mk('aud', 'auditor'), l1: await mk('juan', 'viewer_l1', 'Juan Dela Cruz'), l2: await mk('sup', 'member', '', ['r-all']) };
});

async function call(route, who, method, { query = {}, body } = {}) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  await routes[route]({ method, query, body, headers: { 'x-session-token': tokens[who] } }, res);
  await new Promise(r => setTimeout(r, 2)); // row ids are millisecond-based: keep back-to-back inserts in different milliseconds
  return res;
}
const createForm = async (name = 'Claims Review', extra = {}) => (await call('forms', 'admin', 'POST', { body: { name, ...extra } })).body.form;
const rec = (over = {}) => ({ fields: { date_of_assessment: '2026-10-10', auditor: 'Ann', reference_no: 'CL-1', person_audited: 'Juan Dela Cruz' }, answers: { i1: '1', i2: '0' }, comments: 'ok', missedActions: 'None', ...over });

/* ───────── scoring engine ───────── */

test('built-in PSA keeps the original rubric: 5 sections, 29 criteria, original formula', () => {
  const psa = F.builtinDefinition('psa');
  const secs = F.activeSections(psa);
  assert.equal(secs.length, 5);
  assert.equal(secs.reduce((n, s) => n + s.items.length, 0), 29);
  assert.equal(F.scoreAnswers(psa, {}).score, 100);
  // 2 fails + 1 N/A: section 1 = 4/6 → 66.67; other sections 100 → (66.67+400)/5
  const r = F.scoreAnswers(psa, { p01: '0', p02: '0', p07: 'N/A' });
  assert.equal(r.sectionScores.s1, 66.67);
  assert.equal(r.score, 93.33);
  // a section that is entirely N/A counts as 100 (same as the original app)
  const allNa = Object.fromEntries(secs[4].items.map(i => [i.id, 'N/A']));
  assert.equal(F.scoreAnswers(psa, allNa).sectionScores.s5, 100);
});

test('Adviser form is pass/fail only: N/A is treated as a pass-default, never ignored', () => {
  const adv = F.builtinDefinition('adviser');
  assert.equal(F.scoreAnswers(adv, { a1: '1', a2: '0', a3: '1' }).score, 66.67);
  assert.equal(F.normAnswer('N/A', adv.sections[0].items[0]), '1');
});

test('the scoring engine in public/index.html gives the same answers as the server engine', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  const block = html.split('/* FORM-ENGINE-START */')[1].split('/* FORM-ENGINE-END */')[0];
  const ctx = vm.createContext({});
  vm.runInContext(block + '\nthis.scoreAnswers = scoreAnswers; this.PASS_MARK = PASS_MARK;', ctx);
  const defs = [F.builtinDefinition('psa'), F.builtinDefinition('adviser'), F.starterDefinition()];
  const rnd = (() => { let x = 7; return () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648; })();
  for (const def of defs) {
    const ids = def.sections.flatMap(s => s.items.map(i => i.id));
    for (let n = 0; n < 200; n++) {
      const answers = Object.fromEntries(ids.map(id => [id, ['1', '0', 'N/A', undefined][Math.floor(rnd() * 4)]]));
      assert.deepEqual(JSON.parse(JSON.stringify(ctx.scoreAnswers(def, answers))), F.scoreAnswers(def, answers));
    }
  }
  assert.equal(ctx.PASS_MARK, F.PASS_MARK);
});

/* ───────── definition validation ───────── */

test('sanitizeDefinition rejects bad definitions with a readable message', () => {
  const base = F.starterDefinition();
  const bad = (mut, re) => { const d = JSON.parse(JSON.stringify(base)); mut(d); const r = F.sanitizeDefinition(d, { base, retire: false }); assert.match(r.error || '', re); };
  bad(d => { d.sections = []; }, /at least one scored criterion/);
  bad(d => { d.detailFields.push({ key: 'x', label: 'Pick', type: 'select', options: [] }); }, /at least one option/);
  bad(d => { d.detailFields.push({ key: 'BAD KEY', label: 'x', type: 'text' }); }, /Invalid field key/);
  bad(d => { d.detailFields.push({ key: 'zz', label: 'x', type: 'ref', ref: 'nope' }); }, /reference lists/);
  bad(d => { d.missedActions.options = ['None']; }, /None/);
  bad(d => { d.missedActions.options = ['a|b']; }, /\|/);
  bad(d => { d.personKey = 'does_not_exist'; }, /person audited/);
  bad(d => { d.sections[0].items[0].title = ''; }, /no text/);
  bad(d => { d.sections.push({ ...d.sections[0] }); }, /Duplicate section id/);
});

test('removing a saved field / section / criterion retires it instead of dropping it', () => {
  const base = F.starterDefinition();
  const edited = JSON.parse(JSON.stringify(base));
  edited.detailFields = edited.detailFields.filter(f => f.key !== 'reference_no');
  edited.identifierKey = '';
  edited.sections[0].items = [edited.sections[0].items[0], { id: 'i9', title: 'Added', guide: '', mode: 'compliance' }];
  const { definition: d, error } = F.sanitizeDefinition(edited, { base });
  assert.equal(error, undefined);
  assert.equal(d.detailFields.find(f => f.key === 'reference_no').removed, true);
  assert.equal(d.sections[0].items.find(i => i.id === 'i2').removed, true);
  assert.deepEqual(F.activeSections(d)[0].items.map(i => i.id), ['i1', 'i9']);
});

test('core fields cannot be altered, even if the browser sends different ones', () => {
  const psa = F.builtinDefinition('psa');
  const tampered = JSON.parse(JSON.stringify(psa));
  tampered.detailFields[0].label = 'HACKED'; tampered.detailFields[0].type = 'number';
  tampered.detailFields = tampered.detailFields.filter(f => f.key !== 'insurer');
  tampered.personKey = 'client_name';
  const { definition: d } = F.sanitizeDefinition(tampered, { base: psa, builtinId: 'psa' });
  assert.equal(d.detailFields.find(f => f.key === 'policy_number').label, 'Policy Number');
  assert.ok(d.detailFields.some(f => f.key === 'insurer' && f.core && !f.removed));
  assert.equal(d.personKey, 'policy_service_associate');
});

test('a locked reference-list field can be pointed at another list, but nothing else about it changes', () => {
  const psa = F.builtinDefinition('psa');
  const edited = JSON.parse(JSON.stringify(psa));
  const prog = edited.detailFields.find(f => f.key === 'program');
  prog.ref = 'insurer'; prog.label = 'HACKED'; prog.type = 'text';
  let { definition: d, error } = F.sanitizeDefinition(edited, { base: psa, builtinId: 'psa' });
  assert.equal(error, undefined);
  const p = d.detailFields.find(f => f.key === 'program');
  assert.equal(p.ref, 'insurer'); assert.equal(p.label, 'Program'); assert.equal(p.type, 'ref'); assert.equal(p.col, 'program');
  // unknown lists are refused, custom lists are accepted
  prog.ref = 'nope';
  assert.match(F.sanitizeDefinition(edited, { base: psa, builtinId: 'psa' }).error, /reference lists/);
  prog.ref = 'custom_x';
  assert.equal(F.sanitizeDefinition(edited, { base: psa, builtinId: 'psa', customLists: ['custom_x'] }).definition.detailFields.find(f => f.key === 'program').ref, 'custom_x');
});

/* ───────── form lifecycle API ───────── */

test('first run seeds the two built-in forms once', async () => {
  await F.ensureBuiltinForms(); await F.ensureBuiltinForms();
  const r = await call('forms', 'l2', 'GET');
  assert.deepEqual(r.body.forms.map(f => f.id), ['psa', 'adviser']);
});

test('only admins can create, edit or delete forms', async () => {
  for (const who of ['auditor', 'l1', 'l2']) {
    assert.equal((await call('forms', who, 'POST', { body: { name: 'Nope' } })).code, 403, who);
    assert.equal((await call('forms', who, 'PUT', { body: { id: 'psa', name: 'x' } })).code, 403, who);
    assert.equal((await call('forms', who, 'DELETE', { query: { id: 'psa' } })).code, 403, who);
  }
});

test('creating a form makes it ready to hold records (rows in form_records); names must be unique', async () => {
  const f = await createForm('Claims Review');
  assert.match(f.storage_tab, /^AF_Claims_Review$/);
  const cols = (await sheets.dbQuery(`SELECT column_name FROM information_schema.columns WHERE table_name = 'form_records'`)).rows.map(r => r.column_name);
  for (const c of F.CUSTOM_COLUMNS) assert.ok(cols.includes(c), `form_records has column ${c}`);
  await sheets.appendRow(f.storage_tab, { person_name: 'Juan', score: 90 });
  assert.deepEqual((await sheets.dbQuery('SELECT form_id, person_name FROM form_records')).rows, [{ form_id: f.id, person_name: 'Juan' }]);
  assert.equal((await call('forms', 'admin', 'POST', { body: { name: 'claims review' } })).code, 409);
  const second = await createForm('Claims  Review!'); // same slug, different name → distinct tab
  assert.notEqual(second.storage_tab, f.storage_tab);
});

test('"copy of" duplicates the criteria of a built-in form as an ordinary custom form', async () => {
  const f = await createForm('PSA Copy', { from: 'psa' });
  assert.equal(F.activeSections(f.definition).reduce((n, s) => n + s.items.length, 0), 29);
  assert.equal(f.definition.personKey, 'policy_service_associate');
  assert.ok(f.definition.detailFields.every(x => !x.col || ['date_of_assessment', 'auditor'].includes(x.col)));
  assert.ok(f.definition.sections.every(s => !s.legacyCol && s.items.every(i => !i.legacyCol)));
});

test('editing needs the current version (two admins cannot overwrite each other)', async () => {
  const f = await createForm();
  const ok = await call('forms', 'admin', 'PUT', { body: { id: f.id, version: f.version, name: 'Renamed', definition: f.definition } });
  assert.equal(ok.code, 200); assert.equal(ok.body.form.version, 2); assert.equal(ok.body.form.name, 'Renamed');
  const stale = await call('forms', 'admin', 'PUT', { body: { id: f.id, version: f.version, name: 'Again', definition: f.definition } });
  assert.equal(stale.code, 409);
});

test('delete hides a form everywhere but keeps its records; restore brings it back', async () => {
  const f = await createForm();
  await call('forms', 'auditor', 'POST', { query: { records: '1', form: f.id }, body: rec() });
  assert.equal((await call('forms', 'admin', 'DELETE', { query: { id: f.id } })).code, 200);
  assert.deepEqual((await call('forms', 'l2', 'GET')).body.forms.map(x => x.id), ['psa', 'adviser']);
  assert.equal((await call('forms', 'auditor', 'GET', { query: { records: '1', form: f.id } })).code, 404);
  assert.equal((await call('forms', 'auditor', 'POST', { query: { records: '1', form: f.id }, body: rec() })).code, 404);
  const all = (await call('forms', 'admin', 'GET', { query: { all: '1' } })).body.forms.find(x => x.id === f.id);
  assert.equal(all.status, 'archived'); assert.equal(all.record_count, 1);
  assert.equal((await call('forms', 'admin', 'PUT', { body: { id: f.id, restore: true } })).code, 200);
  assert.equal((await call('forms', 'auditor', 'GET', { query: { records: '1', form: f.id } })).body.data.length, 1);
});

test('restoring into a name that is now taken asks for a new name', async () => {
  const f = await createForm('Alpha');
  await call('forms', 'admin', 'DELETE', { query: { id: f.id } });
  await createForm('Alpha');
  assert.equal((await call('forms', 'admin', 'PUT', { body: { id: f.id, restore: true } })).code, 409);
  assert.equal((await call('forms', 'admin', 'PUT', { body: { id: f.id, restore: true, name: 'Alpha 2' } })).code, 200);
});

test('permanent delete: custom only, must be deleted first, needs the exact name, removes its records', async () => {
  const f = await createForm('Erase Me');
  const perm = (confirm, id = f.id) => call('forms', 'admin', 'DELETE', { query: { id, permanent: '1', confirm } });
  assert.equal((await perm('Erase Me')).code, 400);                 // not deleted yet
  await call('forms', 'admin', 'DELETE', { query: { id: f.id } });
  assert.equal((await perm('wrong')).code, 400);                    // wrong name
  assert.equal((await perm('Erase Me', 'psa')).code, 400);          // built-in can never be erased
  await call('forms', 'admin', 'DELETE', { query: { id: 'psa' } });
  assert.equal((await perm('PSA Audit', 'psa')).code, 400);
  assert.equal((await perm('Erase Me')).code, 200);
  assert.equal((await sheets.dbQuery('SELECT count(*)::int AS n FROM audit_forms WHERE id = $1', [f.id])).rows[0].n, 0);
  assert.equal((await sheets.dbQuery('SELECT count(*)::int AS n FROM form_records WHERE form_id = $1', [f.id])).rows[0].n, 0);
  assert.equal((await sheets.dbQuery(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name IN ('psa_audits','adviser_audits')`)).rows[0].n, 2);
  assert.ok(!(await call('forms', 'admin', 'GET', { query: { all: '1' } })).body.forms.some(x => x.id === f.id));
});

/* ───────── records of custom forms ───────── */

test('custom-form records: server recomputes the score, validates required fields, keeps retired answers', async () => {
  const f = await createForm();
  const post = body => call('forms', 'auditor', 'POST', { query: { records: '1', form: f.id }, body });
  let r = await post(rec({ score: 100 }));                       // a forged score is ignored
  assert.equal(r.code, 200); assert.equal(r.body.record.Score, 50);
  assert.equal((await post(rec({ fields: { ...rec().fields, auditor: '' } }))).code, 400);
  assert.equal((await post(rec({ answers: { i1: 'maybe' } }))).code, 400);
  assert.equal((await post(rec({ missedActions: 'Bogus' }))).code, 400);
  // edit the form: drop i2, add i3 → the old record keeps its answer for i2 and its score
  const d = JSON.parse(JSON.stringify(f.definition));
  d.sections[0].items = [d.sections[0].items[0], { id: 'i3', title: 'New', guide: '', mode: 'passfail' }];
  await call('forms', 'admin', 'PUT', { body: { id: f.id, version: f.version, name: f.name, definition: d } });
  const old = (await call('forms', 'auditor', 'GET', { query: { records: '1', form: f.id } })).body.data[0];
  assert.equal(old.Score, 50); assert.equal(old.Answers.i2, '0'); assert.equal(old.Form_Version, 1);
  const upd = await call('forms', 'auditor', 'PUT', { query: { records: '1', form: f.id }, body: { ...rec({ answers: { i1: '1', i3: '0' } }), id: old.id } });
  assert.equal(upd.body.record.Score, 50); assert.equal(upd.body.record.Answers.i2, '0'); assert.equal(upd.body.record.Form_Version, 2);
});

test('pass/fail criteria reject N/A', async () => {
  const f = await createForm();
  const d = JSON.parse(JSON.stringify(f.definition)); d.sections[0].items[0].mode = 'passfail';
  await call('forms', 'admin', 'PUT', { body: { id: f.id, version: f.version, name: f.name, definition: d } });
  const r = await call('forms', 'auditor', 'POST', { query: { records: '1', form: f.id }, body: rec({ answers: { i1: 'N/A', i2: '1' } }) });
  assert.equal(r.code, 400);
});

test('permissions on custom-form records: a role-based viewer reads, L1 only its own, only staff write, bin is staff-only', async () => {
  const f = await createForm();
  const q = (extra = {}) => ({ records: '1', form: f.id, ...extra });
  await call('forms', 'auditor', 'POST', { query: q(), body: rec() });
  await call('forms', 'auditor', 'POST', { query: q(), body: rec({ fields: { ...rec().fields, person_audited: 'Someone Else' } }) });
  assert.equal((await call('forms', 'l2', 'GET', { query: q() })).body.data.length, 2);
  assert.equal((await call('forms', 'l1', 'GET', { query: q() })).code, 403);
  assert.deepEqual((await call('forms', 'l1', 'GET', { query: q({ mine: '1' }) })).body.data.map(r => r.Person), ['Juan Dela Cruz']);
  assert.deepEqual((await call('forms', 'l1', 'GET', { query: { mine_types: '1' } })).body.forms, [f.id]);
  assert.equal((await call('forms', 'l2', 'POST', { query: q(), body: rec() })).code, 403);
  assert.equal((await call('forms', 'l2', 'GET', { query: q({ bin: '1' }) })).code, 403);
});

test('soft delete → recycle bin → restore / permanent delete', async () => {
  const f = await createForm();
  const q = (extra = {}) => ({ records: '1', form: f.id, ...extra });
  const id = (await call('forms', 'auditor', 'POST', { query: q(), body: rec() })).body.record.id;
  await call('forms', 'auditor', 'DELETE', { query: q({ id }) });
  assert.equal((await call('forms', 'auditor', 'GET', { query: q() })).body.data.length, 0);
  assert.equal((await call('forms', 'auditor', 'GET', { query: q({ bin: '1' }) })).body.items.length, 1);
  await call('forms', 'auditor', 'PUT', { query: q({ bin: '1', id }) });
  assert.equal((await call('forms', 'auditor', 'GET', { query: q() })).body.data.length, 1);
  await call('forms', 'auditor', 'DELETE', { query: q() , body: undefined });
  await call('forms', 'auditor', 'DELETE', { query: q({ bin: '1', id }) });
  assert.equal((await call('forms', 'auditor', 'GET', { query: q({ bin: '1' }) })).body.items.length, 0);
});

/* ───────── PSA / Adviser routes with Form-Builder data ───────── */

const psaBase = { policyNumber: 'PER-123456', program: 'Scheme', caseType: 'Renewal', policyServiceAssociate: 'Juan', dateOfAssessment: '2026-10-01', auditor: 'Ann', insurer: 'Acme' };

test('PSA: answers are scored on the server and fill the legacy category columns', async () => {
  const r = await call('audits', 'auditor', 'POST', { body: { ...psaBase, answers: { p01: '0', p02: 'N/A' }, missedActions: 'Missing CRM Note' } });
  assert.equal(r.code, 200);
  assert.equal(r.body.record.Score, 96);
  assert.equal(r.body.record.Adhering_to_Timeframes, 80);
  assert.equal(r.body.record.Answers.p02, 'N/A');
});

test('PSA: an old browser tab (no answers, client-computed score) still saves', async () => {
  const r = await call('audits', 'auditor', 'POST', { body: { ...psaBase, score: 90, adheringToTimeframes: 80, criteriaAnswers: [], missedActions: 'x' } });
  assert.equal(r.code, 200); assert.equal(r.body.record.Score, 90);
});

test('PSA: missed actions are validated against the (editable) form options', async () => {
  assert.equal((await call('audits', 'auditor', 'POST', { body: { ...psaBase, answers: {}, missedActions: 'Bogus' } })).code, 400);
  const f = (await call('forms', 'admin', 'GET', { query: { id: 'psa' } })).body.form;
  const d = JSON.parse(JSON.stringify(f.definition)); d.missedActions.options.push('Brand new option');
  await call('forms', 'admin', 'PUT', { body: { id: 'psa', version: f.version, name: f.name, definition: d } });
  assert.equal((await call('audits', 'auditor', 'POST', { body: { ...psaBase, answers: {}, missedActions: 'Brand new option' } })).code, 200);
});

test('PSA: extra fields added in the builder are validated and stored in `details`', async () => {
  const f = (await call('forms', 'admin', 'GET', { query: { id: 'psa' } })).body.form;
  const d = JSON.parse(JSON.stringify(f.definition));
  d.detailFields.push({ key: 'ticket_no', label: 'Ticket No', type: 'number', required: true });
  await call('forms', 'admin', 'PUT', { body: { id: 'psa', version: f.version, name: f.name, definition: d } });
  assert.equal((await call('audits', 'auditor', 'POST', { body: { ...psaBase, answers: {}, fields: {} } })).code, 400);
  assert.equal((await call('audits', 'auditor', 'POST', { body: { ...psaBase, answers: {}, fields: { ticket_no: 'abc' } } })).code, 400);
  const ok = await call('audits', 'auditor', 'POST', { body: { ...psaBase, answers: {}, fields: { ticket_no: '42' } } });
  assert.equal(ok.code, 200); assert.equal(ok.body.record.Details.ticket_no, '42');
});

test('PSA: removing a whole section re-averages new audits and blanks its legacy column', async () => {
  const f = (await call('forms', 'admin', 'GET', { query: { id: 'psa' } })).body.form;
  const d = JSON.parse(JSON.stringify(f.definition)); d.sections = d.sections.filter(s => s.id !== 's3');
  await call('forms', 'admin', 'PUT', { body: { id: 'psa', version: f.version, name: f.name, definition: d } });
  const r = await call('audits', 'auditor', 'POST', { body: { ...psaBase, answers: { p01: '0', p02: '0', p03: '0', p04: '0', p05: '0', p06: '0' } } });
  assert.equal(r.body.record.Score, 75);                  // (0 + 4×100) ÷ 4 sections
  assert.equal(r.body.record.Accurate_Data_Entry, null);  // s3 no longer exists
});

test('legacy PSA row (positional criteria_answers, no answers column) is readable', async () => {
  await sheets.appendRow('Audits', { policy_number: 'OLD', policy_service_associate: 'Old', date_of_assessment: '2026-01-05', score: '90', deleted_at: '',
    criteria_answers: JSON.stringify(Array.from({ length: 29 }, (_, i) => (i === 0 ? '0' : '1'))) });
  const row = (await call('audits', 'admin', 'GET')).body.data.find(r => r.Policy_Number === 'OLD');
  assert.equal(row.Answers.p01, '0'); assert.equal(Object.keys(row.Answers).length, 29);
});

test('Adviser: pass/fail answers recompute the score and legacy per-criterion columns', async () => {
  const r = await call('adviser', 'auditor', 'POST', { body: { adviserName: 'Ana', dateOfAssessment: '2026-10-02', auditor: 'Ann', answers: { a1: '1', a2: '0', a3: '1' }, missedActions: 'Incorrect Commission' } });
  assert.equal(r.code, 200); assert.equal(r.body.record.Score, 66.67); assert.equal(r.body.record.Commission_Accuracy, 0);
});

test('a deleted built-in form refuses new audits (stale browser tabs)', async () => {
  await call('forms', 'admin', 'DELETE', { query: { id: 'adviser' } });
  const r = await call('adviser', 'auditor', 'POST', { body: { adviserName: 'Ana', dateOfAssessment: '2026-10-02', auditor: 'Ann', answers: {} } });
  assert.equal(r.code, 409);
  await call('forms', 'admin', 'PUT', { body: { id: 'adviser', restore: true } });
  assert.equal((await call('adviser', 'auditor', 'POST', { body: { adviserName: 'Ana', dateOfAssessment: '2026-10-02', auditor: 'Ann', answers: {} } })).code, 200);
});

/* ───────── dashboard stats ───────── */

test('stats: breakdown per section (PSA) / per criterion (single-section forms) and the custom-form dashboard', async () => {
  await call('audits', 'auditor', 'POST', { body: { ...psaBase, answers: { p01: '0', p02: 'N/A' } } });
  const psa = (await call('stats', 'admin', 'GET', { query: { type: 'psa' } })).body;
  assert.equal(psa.breakdown.mode, 'section'); assert.equal(psa.breakdown.list[0].avg, 80);
  const f = await createForm();
  for (const [p, a] of [['Juan Dela Cruz', { i1: '1', i2: '1' }], ['Maria', { i1: '0', i2: '1' }]]) {
    await call('forms', 'auditor', 'POST', { query: { records: '1', form: f.id }, body: rec({ fields: { ...rec().fields, person_audited: p }, answers: a }) });
  }
  const s = (await call('stats', 'admin', 'GET', { query: { type: f.id } })).body;
  assert.equal(s.summary.total_count, 2); assert.equal(s.summary.avg_score, 75);
  assert.equal(s.breakdown.mode, 'item'); assert.deepEqual(s.breakdown.list.map(x => x.avg), [50, 100]);
  assert.deepEqual(s.byPerson.map(x => x.name).sort(), ['Juan Dela Cruz', 'Maria']);
  const filtered = (await call('stats', 'admin', 'GET', { query: { type: f.id, person: 'Maria' } })).body;
  assert.equal(filtered.summary.total_count, 1);
  const mine = (await call('stats', 'l1', 'GET', { query: { type: f.id, mine: '1' } })).body;
  assert.equal(mine.summary.total_count, 1);
  assert.equal((await call('stats', 'admin', 'GET', { query: { type: 'nope' } })).code, 404);
});

/* ───────── reference data + disputes ───────── */

test('reference data usage, rename and merge also cover custom forms', async () => {
  const f = await createForm();
  await call('forms', 'auditor', 'POST', { query: { records: '1', form: f.id }, body: rec({ fields: { ...rec().fields, auditor: 'Ann', person_audited: 'Juan Dela Cruz' } }) });
  await sheets.appendRow('ReferenceData', { category: 'auditor', value: 'Ann', active: true });
  const list = (await call('reference', 'admin', 'GET', { query: { all: '1' } })).body;
  const ann = JSON.stringify(list).includes('"Ann"');
  assert.ok(ann);
  const names = (await call('reference', 'admin', 'GET', { query: { names: '1' } })).body.people;
  assert.equal(names.find(p => p.name === 'Juan Dela Cruz').other, 1);
});

test('disputes accept a custom form id as the audit type, reject unknown ones', async () => {
  const f = await createForm();
  const id = (await call('forms', 'auditor', 'POST', { query: { records: '1', form: f.id }, body: rec() })).body.record.id;
  const mkDispute = type => call('disputes', 'l1', 'POST', { body: { audit_type: type, audit_id: id, subject: 'Wrong score', message: 'Please review this audit.' } });
  assert.equal((await mkDispute(f.id)).code, 200);
  assert.equal((await mkDispute('does-not-exist')).code, 400);
});

/* ───────── audit checklist for admin-created forms ───────── */

const clUrl = (form, extra = {}) => ({ checklist: '1', form, ...extra });
const clUpload = (formId, who = 'admin', body = {}) => call('forms', who, 'POST', { query: clUrl(formId), body: {
  columns: ['Case Ref', 'Handler', 'Notes'],
  rows: [{ 'Case Ref': 'CL-1001', Handler: 'Juan Dela Cruz', Notes: 'a' }, { 'Case Ref': 'CL-1002', Handler: 'Ana Reyes', Notes: 'b' }, { 'Case Ref': '', Handler: '', Notes: '' }],
  source_file: 'cases.xlsx', ...body } });

test('checklist: upload stores the arranged columns and slots follow the form fields (date + auditor skipped)', async () => {
  const form = await createForm();
  assert.deepEqual(F.checklistSlots(form.definition).map(f => f.key), ['reference_no', 'person_audited']);
  const up = await clUpload(form.id);
  assert.equal(up.code, 200); assert.equal(up.body.added, 2); assert.equal(up.body.skipped, 1);
  const list = await call('forms', 'admin', 'GET', { query: clUrl(form.id) });
  assert.equal(list.body.items.length, 2);
  assert.deepEqual(list.body.batches[0].columns, ['Case Ref', 'Handler', 'Notes']);
  assert.deepEqual(list.body.batches[0].slots, ['reference_no', 'person_audited']);
  assert.deepEqual(list.body.items.map(i => i.values[0]).sort(), ['CL-1001', 'CL-1002']);
});

test('checklist: a field switched off for auto-fill leaves the slots; the setting is saved, and everything else keeps filling', async () => {
  const form = await createForm();
  const d = JSON.parse(JSON.stringify(form.definition));
  d.detailFields.find(f => f.key === 'person_audited').autofill = false;
  d.detailFields.push({ key: 'remarks', label: 'Remarks', type: 'text', required: false, autofill: true });
  const put = await call('forms', 'admin', 'PUT', { body: { id: form.id, version: form.version, name: form.name, definition: d } });
  assert.equal(put.code, 200);
  const saved = put.body.form.definition.detailFields;
  assert.equal(saved.find(f => f.key === 'person_audited').autofill, false);
  assert.equal('autofill' in saved.find(f => f.key === 'remarks'), false);        // "on" is the default and is not stored
  assert.deepEqual(F.checklistSlots(put.body.form.definition).map(f => f.key), ['reference_no', 'remarks']);
  const up = await clUpload(form.id);
  assert.equal(up.code, 200);
  const list = await call('forms', 'admin', 'GET', { query: clUrl(form.id) });
  assert.deepEqual(list.body.batches[0].slots, ['reference_no', 'remarks']);
  // a form that never touched the setting still fills every field
  assert.deepEqual(F.checklistSlots((await createForm('Second')).definition).map(f => f.key), ['reference_no', 'person_audited']);
});

test('checklist: later chunks join the same batch; an auditor may use it, a viewer may not', async () => {
  const form = await createForm();
  const first = await clUpload(form.id);
  const more = await call('forms', 'auditor', 'POST', { query: clUrl(form.id), body: { batch_id: first.body.batch_id, rows: [{ 'Case Ref': 'CL-1003', Handler: 'Bo', Notes: 'c' }] } });
  assert.equal(more.body.added, 1); assert.equal(more.body.batch_id, first.body.batch_id);
  assert.equal((await call('forms', 'auditor', 'GET', { query: clUrl(form.id) })).body.batches.length, 1);
  assert.equal((await call('forms', 'l2', 'GET', { query: clUrl(form.id) })).code, 403);
  assert.equal((await call('forms', 'l1', 'POST', { query: clUrl(form.id), body: { rows: [{ a: '1' }] } })).code, 403);
});

test('checklist: an item turns audited once a record with the same reference number is saved', async () => {
  const form = await createForm();
  await clUpload(form.id);
  const save = await call('forms', 'admin', 'POST', { query: { records: '1', form: form.id }, body: rec({ fields: { date_of_assessment: '2026-10-10', auditor: 'Ann', reference_no: 'CL-1001', person_audited: 'Juan Dela Cruz' } }) });
  assert.equal(save.code, 200);
  const list = await call('forms', 'admin', 'GET', { query: clUrl(form.id) });
  const byKey = Object.fromEntries(list.body.items.map(i => [i.item_key, i]));
  assert.equal(byKey['CL-1001'].audited, true);
  assert.equal(byKey['CL-1001'].audited_date, '2026-10-10');
  assert.equal(byKey['CL-1002'].audited, false);
});

test('checklist: items are kept per form, deleting works, empty layouts are cleaned up', async () => {
  const a = await createForm('Form A'), b = await createForm('Form B');
  const ua = await clUpload(a.id); await clUpload(b.id);
  const la = (await call('forms', 'admin', 'GET', { query: clUrl(a.id) })).body;
  assert.equal(la.items.length, 2);
  // deleting through the wrong form must not touch the other form's rows
  const wrong = await call('forms', 'admin', 'DELETE', { query: clUrl(b.id), body: { ids: la.items.map(i => i.id) } });
  assert.equal(wrong.code, 404);
  const del = await call('forms', 'admin', 'DELETE', { query: clUrl(a.id), body: { ids: la.items.map(i => i.id) } });
  assert.equal(del.body.deleted, 2);
  assert.equal((await call('forms', 'admin', 'GET', { query: clUrl(a.id) })).body.items.length, 0);
  assert.equal((await call('forms', 'admin', 'GET', { query: clUrl(b.id) })).body.items.length, 2);
  assert.ok(ua.body.batch_id);
});

test('checklist: PSA / Adviser keep their own endpoints', async () => {
  assert.equal((await call('forms', 'admin', 'GET', { query: clUrl('psa') })).code, 400);
});

test('submit page: forms are chosen from a dropdown and every form has a checklist button', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  assert.match(html, /id="submit-form-select"/);
  assert.doesNotMatch(html, /sub-tab-\$\{/);
  assert.doesNotMatch(html, /hidden-force', !isBuiltinId\(tab\)/);
  for (const fn of ['fclOpen', 'fclUpConfirm', 'selectFclItemForAudit', 'fclTblDrop']) assert.match(html, new RegExp('function ' + fn + '\\('));
});

test('dashboard: stats of each form are chosen from one dropdown, not a row of tabs', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  assert.match(html, /id="db-form-select"/);
  assert.doesNotMatch(html, /#db-tabs \.tab-btn/);
  assert.match(html, /onchange="switchDashboardTab\(this\.value\)"/);
});

/* ───────── Reference Data → Add list ───────── */

const refCall = (who, method, body, query = {}) => call('reference', who, method, { query, body });
const addList = async name => (await refCall('admin', 'POST', { action: 'create_list', name })).body;
const defWith = (extra, base) => { const d = JSON.parse(JSON.stringify((base || F.starterDefinition()))); d.detailFields.push(extra); return d; };

test('reference lists: an admin adds a list by name; it is served to everyone and can be filled', async () => {
  const made = await addList('Departments');
  assert.equal(made.status, 'success');
  assert.match(made.list.key, /^list_[a-z0-9]+$/);
  assert.equal((await refCall('admin', 'POST', { category: made.list.key, value: 'Claims' })).code, 200);
  assert.equal((await refCall('admin', 'POST', { action: 'bulk', category: made.list.key, values: ['Billing', 'Sales', 'claims'] })).body.added, 2);
  const pub = await refCall('l1', 'GET');
  assert.deepEqual(pub.body.data[made.list.key].map(i => i.value), ['Billing', 'Claims', 'Sales']);
  assert.deepEqual(pub.body.lists, [{ key: made.list.key, name: 'Departments' }]);
  const adm = await refCall('admin', 'GET', undefined, { admin: '1' });
  assert.equal(adm.body.data[made.list.key].length, 3);
  assert.deepEqual(adm.body.lists, [{ key: made.list.key, name: 'Departments', forms: [] }]);
});

test('reference lists: only admins, names must be unique and sensible', async () => {
  assert.equal((await refCall('auditor', 'POST', { action: 'create_list', name: 'X' })).code, 403);
  assert.equal((await refCall('admin', 'POST', { action: 'create_list', name: '   ' })).code, 400);
  assert.equal((await refCall('admin', 'POST', { action: 'create_list', name: 'x'.repeat(41) })).code, 400);
  assert.equal((await addList('Teams')).status, 'success');
  assert.equal((await refCall('admin', 'POST', { action: 'create_list', name: ' teams ' })).code, 409);
  assert.equal((await refCall('admin', 'POST', { action: 'create_list', name: 'Insurers' })).code, 409);   // built-in name
  assert.equal((await refCall('admin', 'POST', { category: 'list_nope1234', value: 'a' })).code, 400);     // unknown list
});

test('reference lists: a form field can use a custom list, an unknown one is refused; values count as usage', async () => {
  const made = await addList('Departments');
  await refCall('admin', 'POST', { category: made.list.key, value: 'Claims' });
  const def = defWith({ key: 'dept', label: 'Department', type: 'ref', ref: made.list.key }, F.starterDefinition());
  const form = (await call('forms', 'admin', 'POST', { body: { name: 'Dept Review', definition: def } })).body.form;
  assert.ok(form, 'form created');
  const bad = await call('forms', 'admin', 'POST', { body: { name: 'Bad Review', definition: defWith({ key: 'dept', label: 'Department', type: 'ref', ref: 'list_zzzz9999' }, F.starterDefinition()) } });
  assert.equal(bad.code, 400);
  const save = await call('forms', 'admin', 'POST', { query: { records: '1', form: form.id }, body: rec({ fields: { date_of_assessment: '2026-10-10', auditor: 'Ann', reference_no: 'D-1', person_audited: 'Juan Dela Cruz', dept: 'Claims' } }) });
  assert.equal(save.code, 200);
  const adm = (await refCall('admin', 'GET', undefined, { admin: '1' })).body;
  assert.equal(adm.data[made.list.key][0].uses, 1);
  assert.deepEqual(adm.lists[0].forms.map(f => f.name), ['Dept Review']);
});

test('reference lists: rename keeps the key; delete is refused while a form uses the list, allowed otherwise', async () => {
  const used = (await addList('Departments')).list, spare = (await addList('Spare')).list;
  await call('forms', 'admin', 'POST', { body: { name: 'Dept Review', definition: defWith({ key: 'dept', label: 'Department', type: 'ref', ref: used.key }, F.starterDefinition()) } });
  const ren = await refCall('admin', 'POST', { action: 'rename_list', key: used.key, name: 'Business Units' });
  assert.equal(ren.body.list.key, used.key);
  assert.equal((await refCall('admin', 'POST', { action: 'rename_list', key: used.key, name: 'Spare' })).code, 409);
  const blocked = await refCall('admin', 'POST', { action: 'delete_list', key: used.key });
  assert.equal(blocked.code, 409); assert.match(blocked.body.message, /Dept Review/);
  assert.equal((await refCall('admin', 'POST', { action: 'delete_list', key: spare.key })).code, 200);
  const pub = (await refCall('l1', 'GET')).body;
  assert.deepEqual(pub.lists, [{ key: used.key, name: 'Business Units' }]);
  assert.equal(pub.data[spare.key], undefined);
  assert.equal((await addList('Spare')).status, 'success');   // the name is free again
});

test('reference data screen: an Add list button, list management and Form Builder choices are wired up', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  for (const fn of ['rdOpenAddList', 'rdCreateList', 'rdOpenRenameList', 'rdDeleteList', 'rdMeta', 'fbRefChoices']) assert.match(html, new RegExp('function ' + fn + '\\b|const ' + fn + '\\b'), fn);
  assert.ok(html.includes("action:'create_list'") && html.includes("action:'delete_list'"));
  assert.doesNotMatch(html, /RD_META\[(cat|rdState\.cat|b\.c)\]\.(label|icon|short)/);
});

test('form switchers (Stats / Audit Form) use the compact select style', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  assert.match(html, /select\.form-pick\{[^}]*height:34px/);
  for (const id of ['submit-form-select', 'db-form-select']) assert.match(html, new RegExp(`id="${id}"[^>]*class="form-pick"`));
});

/* ───────── Activity Log ───────── */

routes.users = (await imp('users.js')).default;
routes.auth = (await imp('auth.js')).default;
const activity = async (who = 'admin', query = {}) => (await call('users', who, 'GET', { query: { activity: '1', ...query } }));
const logRows = async () => (await activity('admin', { limit: '5000' })).body.entries;

test('activity: successful sign-in and a wrong password are both recorded; the password never is', async () => {
  const mkUser = await call('users', 'admin', 'POST', { body: { username: 'maria', password: 'S3cret-pass!', role: 'auditor' } });
  assert.equal(mkUser.code, 200);
  const ok = await call('auth', 'l1', 'POST', { query: { action: 'login' }, body: { username: 'maria', password: 'S3cret-pass!' } });
  assert.equal(ok.code, 200);
  const bad = await call('auth', 'l1', 'POST', { query: { action: 'login' }, body: { username: 'maria', password: 'wrong-password' } });
  assert.equal(bad.code, 401);
  const rows = await logRows();
  assert.ok(rows.some(r => r.action === 'Signed in' && r.username === 'maria' && r.role === 'auditor' && r.result === 'success'));
  const fail = rows.find(r => r.action === 'Failed sign-in');
  assert.equal(fail.username, ''); assert.equal(fail.target, 'maria'); assert.equal(fail.result, 'failed');
  assert.ok(rows.some(r => r.action === 'Created a user account' && r.target === 'maria' && r.username === 'admin'));
  assert.doesNotMatch(JSON.stringify(rows), /S3cret-pass|wrong-password/);
});

test('activity: audits are recorded with who, what and the policy / reference; reads are not', async () => {
  const form = await createForm('Claims Review');
  const save = await call('forms', 'auditor', 'POST', { query: { records: '1', form: form.id }, body: rec({ fields: { date_of_assessment: '2026-10-10', auditor: 'Ann', reference_no: 'CL-777', person_audited: 'Juan Dela Cruz' } }) });
  assert.equal(save.code, 200);
  await call('forms', 'auditor', 'GET', { query: { records: '1', form: form.id } });
  const psa = await call('audits', 'auditor', 'POST', { body: { policyNumber: 'PER-9', program: 'Scheme', caseType: 'Renewal', policyServiceAssociate: 'Someone', dateOfAssessment: '2026-10-01', auditor: 'Ann', insurer: 'Acme', score: 90, missedActions: 'None' } });
  assert.equal(psa.code, 200);
  await call('audits', 'auditor', 'DELETE', { query: { id: psa.body.record.id } });
  const rows = await logRows();
  assert.ok(rows.some(r => r.category === 'Audits' && r.action === 'Submitted a Claims Review audit' && r.target === 'CL-777' && r.username === 'aud'));
  assert.ok(rows.some(r => r.action === 'Submitted a PSA audit' && r.target === 'PER-9' && r.detail === 'score 90'));
  assert.ok(rows.some(r => r.action === 'Deleted a PSA audit' && r.target === 'PER-9'));
  assert.equal(rows.filter(r => /Claims Review/.test(r.action)).length, 1, 'the GET was not logged');
});

test('activity: disputes, reference data, checklists and forms are recorded; failed requests are not', async () => {
  const form = await createForm('Claims Review');
  await call('forms', 'admin', 'POST', { query: clUrl(form.id), body: { columns: ['Ref'], rows: [{ Ref: 'A1' }, { Ref: 'A2' }], source_file: 'cases.xlsx' } });
  await refCall('admin', 'POST', { action: 'create_list', name: 'Departments' });
  await refCall('admin', 'POST', { action: 'create_list', name: '   ' });      // 400 → must not be logged
  const psa = await call('audits', 'auditor', 'POST', { body: { policyNumber: 'PER-1', program: 'Scheme', caseType: 'Renewal', policyServiceAssociate: 'Someone', dateOfAssessment: '2026-10-01', auditor: 'Ann', insurer: 'Acme', score: 80, missedActions: 'None' } });
  const disp = await call('disputes', 'l1', 'POST', { body: { audit_type: 'psa', audit_id: psa.body.record.id, subject: 'Score looks wrong', message: 'secret message text' } });
  assert.equal(disp.code, 200);
  const rows = await logRows();
  assert.ok(rows.some(r => r.category === 'Checklists' && r.target === 'cases.xlsx' && r.detail === '2 items added'));
  assert.ok(rows.some(r => r.category === 'Reference Data' && r.action === 'Created a list' && r.target === 'Departments'));
  assert.equal(rows.filter(r => r.action === 'Created a list').length, 1);
  assert.ok(rows.some(r => r.category === 'Forms' && r.action === 'Created a form' && r.target === 'Claims Review'));
  const d = rows.find(r => r.action === 'Raised a dispute');
  assert.equal(d.target, 'Score looks wrong'); assert.equal(d.username, 'juan'); assert.match(d.detail, /PSA Audit/);
  assert.doesNotMatch(JSON.stringify(rows), /secret message text/);
});

test('activity: only admins can read it; filters, search and paging work; newest first', async () => {
  for (const who of ['auditor', 'l1', 'l2']) assert.equal((await activity(who)).code, 403);
  await refCall('admin', 'POST', { action: 'create_list', name: 'Alpha' });
  await refCall('admin', 'POST', { action: 'create_list', name: 'Beta' });
  await call('users', 'admin', 'POST', { body: { username: 'zed', password: 'long-enough-1', role: 'member', role_ids: ['r-all'] } });
  const all = (await activity()).body;
  assert.equal(all.total, 3); assert.equal(all.entries[0].target, 'zed');
  assert.deepEqual(all.categories.slice(0, 2), ['Sign-in', 'Account']);
  assert.equal((await activity('admin', { category: 'Reference Data' })).body.total, 2);
  assert.equal((await activity('admin', { q: 'alpha' })).body.total, 1);
  assert.equal((await activity('admin', { user: 'ADMIN', limit: '2', offset: '2' })).body.entries.length, 1);
  assert.equal((await activity('admin', { from: '2999-01-01' })).body.total, 0);
  assert.ok(all.users.includes('admin'));
});

test('activity screen: nav item, view and CSV export are wired up for admins only', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  assert.ok(html.includes("['activity','Activity Log'"));
  assert.match(html, /function renderActivityView\(/);
  assert.ok(html.includes("activity:'1'") && html.includes("'/api/users?'"));
  assert.ok(html.includes("/api/auth?action=logout"));
});

test('login page: the password boxes have a show / hide eye button', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  for (const id of ['login-password', 'reg-password']) assert.match(html, new RegExp(`<div class="[^"]*pw-wrap">\\s*<input class="pw-input[^"]*" id="${id}" type="password"[^>]*>\\s*<button type="button" class="pw-toggle" onclick="togglePassword\\(this\\)"`));
  assert.match(html, /function togglePassword\(btn\)/);
});

test('activity screen: category / user / result / date filters live inside one Filters panel', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  const panel = html.slice(html.indexOf('id="act-filter-panel"'), html.indexOf('id="act-body"'));
  for (const id of ['act-category', 'act-user', 'act-result', 'act-from', 'act-to']) assert.ok(panel.includes(`id="${id}"`), id);
  assert.ok(html.includes('id="act-filter-toggle"') && html.includes('function actToggleFilterPanel('));
});

test('checklist filters: every column with data gets a filter, even on small / medium tables', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  const src = html.slice(html.indexOf('const CK_SELECT_MAX'), html.indexOf('function populateChecklistFilters'));
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');
  const { ckFilterColumns, ckKeepState, ckFilterHtml, ckMatch } = new Function('esc', src + '; return { ckFilterColumns, ckKeepState, ckFilterHtml, ckMatch };')(esc);
  // 20 rows: Name is different on every row (used to be left out), 12 columns in total (used to stop at 8)
  const columns = Array.from({ length: 12 }, (_, c) => ({ key: 'c' + c, label: 'Col ' + c }));
  const rows = Array.from({ length: 20 }, (_, r) => ({ _cells: Object.fromEntries(columns.map((c, i) => [c.key, i === 0 ? `Name ${r}` : i === 1 ? 'same' : i === 11 ? '' : `v${r % (i + 1)}`])) }));
  const cols = ckFilterColumns(rows, columns);
  assert.equal(cols.length, 11, 'all columns with data (not the empty one), no cap at 8');
  assert.equal(cols[0].values.length, 20); assert.equal(cols[0].type, 'select');
  assert.deepEqual(cols[1].values, ['same']);
  // very many different values → a "contains" box instead of a huge dropdown
  const many = Array.from({ length: 200 }, (_, r) => ({ _cells: { ref: 'POL-' + r } }));
  const [ref] = ckFilterColumns(many, [{ key: 'ref', label: 'Ref' }]);
  assert.equal(ref.type, 'text');
  assert.match(ckFilterHtml([ref], {}, 'setX'), /<input type="text"/);
  assert.equal(ckMatch('POL-17', 'pol-1', ref), true); assert.equal(ckMatch('POL-27', 'pol-1', ref), false);
  assert.equal(ckMatch('a', 'a', cols[0]), true); assert.equal(ckMatch('a', 'b', cols[0]), false); assert.equal(ckMatch('x', 'all', cols[0]), true);
  // a chosen value that no longer exists is reset, a typed text filter is kept
  assert.deepEqual(ckKeepState([cols[0], ref], { [cols[0].key]: 'gone', ref: 'pol-1' }), { c0: 'all', ref: 'pol-1' });
});

test('filter panels: height is limited to the room left on screen, and they open upward when there is more room above', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  const src = html.slice(html.indexOf('function positionFilterPanel('), html.indexOf('// keep an open filter panel inside the screen'));
  const run = (rect, vh = 700, vw = 1000) => {
    const win = { innerHeight: vh, innerWidth: vw };
    const panel = { style: {}, offsetWidth: 256 };
    new Function('window', 'btn', 'panel', src + '; positionFilterPanel(btn, panel);')(win, { getBoundingClientRect: () => rect }, panel);
    return panel.style;
  };
  // button high on the screen → opens downward and the panel is capped to the space below it
  let st = run({ top: 100, bottom: 134, left: 20 });
  assert.equal(st.top, '140px'); assert.equal(st.bottom, 'auto'); assert.equal(st.maxHeight, '548px');
  // a short, centred checklist window: the button is mid-screen, little room below → opens upward, still fully on screen
  st = run({ top: 500, bottom: 534, left: 20 });
  assert.equal(st.top, 'auto'); assert.equal(st.bottom, '206px'); assert.equal(st.maxHeight, '482px');
  // never wider than the screen
  assert.equal(run({ top: 100, bottom: 134, left: 900 }).left, '732px');
  // a very small window still leaves a usable, scrollable panel
  assert.equal(run({ top: 40, bottom: 74, left: 20 }, 220).maxHeight, '140px');
});

test('submit audit: Auditor starts as the signed-in full name for admins / auditors only, never overwrites typing', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  const src = html.slice(html.indexOf('const autoAuditorName'), html.indexOf('/* ═', html.indexOf('const autoAuditorName')));
  const build = (state, existing) => {
    const el = { value: existing || '' };
    const form = { definition: { detailFields: [{ key: 'auditor' }, { key: 'x' }] } };
    const fns = new Function('state', 'fieldsOf', 'fieldEl', 'setField', src + '; return { autoAuditorName, prefillAuditor };')(
      state, f => f.definition.detailFields, () => el, (_f, _x, _p, v) => { el.value = v; });
    return { el, form, ...fns };
  };
  let t = build({ role: 'auditor', linkedName: 'Maria Santos', username: 'msantos' });
  t.prefillAuditor(t.form, ''); assert.equal(t.el.value, 'Maria Santos');
  t = build({ role: 'admin', linkedName: ' Ana Reyes ', username: 'ana' });
  t.prefillAuditor(t.form, ''); assert.equal(t.el.value, 'Ana Reyes');
  t = build({ role: 'auditor', linkedName: 'Maria Santos' }, 'Someone Else');          // already filled → left alone
  t.prefillAuditor(t.form, ''); assert.equal(t.el.value, 'Someone Else');
  for (const role of ['viewer_l1', 'member', 'psa', 'adviser']) {          // not an auditor / admin → nothing
    t = build({ role, linkedName: 'Maria Santos' }); t.prefillAuditor(t.form, ''); assert.equal(t.el.value, '', role);
  }
  t = build({ role: 'auditor', linkedName: '', username: 'msantos' });                  // no complete name → blank, never the username
  t.prefillAuditor(t.form, ''); assert.equal(t.el.value, '');
  // wired into new audits only (not edits), and an untouched prefill does not count as a draft
  assert.match(html, /if\(!editingIdOf\(tab\)\)\{ prefillAuditor\(form, p\);/);
  assert.ok(html.includes("!(k === 'auditor' && v === autoAuditorName())"));
});

test('submit audit: Date of Assessment of a new audit is locked to today (local date), on every form', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  // today = the user's own calendar day, not the UTC day
  const tl = new Function(html.match(/const todayLocal = [^\n]+/)[0] + '; return todayLocal;')();
  const d = new Date(); assert.equal(tl(), `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`);
  assert.doesNotMatch(html, /toISOString\(\)\.split\('T'\)\[0\]/, 'no UTC-based "today" left');

  // the lock itself: finds the form's core date field (any form, any prefix) and fixes it to today
  const src = html.slice(html.indexOf('function assessmentDateEl'), html.indexOf('const autoAuditorName'));
  const el = { value: '2020-01-01', classList: { added: [], add(c) { this.added.push(c); } } };
  const form = { definition: { detailFields: [{ key: 'auditor' }, { key: 'date_of_assessment' }] } };
  const { lockAssessmentDate } = new Function('fieldsOf', 'fieldEl', 'todayLocal', src + '; return { lockAssessmentDate };')(f => f.definition.detailFields, () => el, tl);
  lockAssessmentDate(form, 'cf-');
  assert.equal(el.value, tl()); assert.equal(el.readOnly, true); assert.deepEqual(el.classList.added, ['date-locked']);
  lockAssessmentDate({ definition: { detailFields: [{ key: 'auditor' }] } }, 'cf-');   // a form without the field: nothing happens

  // wired in: new audits only; saved at "today" even if the page stayed open; a restored draft keeps today's date
  assert.match(html, /if\(!editingIdOf\(tab\)\)\{ prefillAuditor\(form, p\); lockAssessmentDate\(form, p\); \}/);
  assert.match(html, /if\(!editId\)\{ const de = assessmentDateEl\(form, p\); if\(de\) de\.value = todayLocal\(\); \}/);
  assert.ok(html.includes("f.key !== 'date_of_assessment' && draft.values[f.key] !== undefined"));
  assert.match(html, /input\.date-locked\{/);
});

/* ───────── branding & appearance ───────── */

const anon = async (method, query, body) => {
  const res = { code: 200, headers: {}, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, write(b) { (this.parts ||= []).push(Buffer.from(b)); this.streamed = true; return this; }, end(b) { this.buf = b !== undefined ? b : Buffer.concat(this.parts || []); return this; }, setHeader(k, v) { this.headers[k] = v; } };
  await routes.auth({ method, query, body, headers: {} }, res);
  return res;
};
const pngBytes = n => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(Array.from({ length: n }, (_, i) => (i * 7) % 251))]);
const upAsset = (who, asset, name, buf) => call('auth', who, 'POST', { query: { asset }, body: { name, data: buf.toString('base64') } });

test('branding: the login page can read the settings without signing in; defaults match today\'s look', async () => {
  const r = await anon('GET', { branding: '1' });
  assert.equal(r.code, 200);
  const b = r.body.branding;
  assert.equal(b.app_name, 'Audit Hub'); assert.equal(b.welcome_title, 'Login');
  assert.deepEqual([b.theme.primary, b.theme.secondary, b.theme.accent], ['#142A45', '#5B7A5D', '#E8935E']);
  assert.equal(b.theme.font, 'Poppins'); assert.equal(b.theme.size, 'default'); assert.equal(b.logo_v, '');
});

test('branding: only admins change it; everything is validated and read back by everyone', async () => {
  const body = { app_name: '  Acme   QA  ', welcome_title: 'Hello again', social: { facebook: 'https://facebook.com/acme' },
    theme: { font: 'Inter', heading_font: 'Lora', size: 'large', preset: 'ocean', primary: '#0b3c5d', secondary: 'red', accent: '#F4B942;}body{display:none' } };
  for (const who of ['auditor', 'l1', 'l2']) assert.equal((await call('auth', who, 'PUT', { query: { branding: '1' }, body })).code, 403, who);
  assert.equal((await anon('PUT', { branding: '1' }, body)).code, 401);
  const saved = (await call('auth', 'admin', 'PUT', { query: { branding: '1' }, body })).body.branding;
  assert.equal(saved.app_name, 'Acme QA'); assert.equal(saved.welcome_title, 'Hello again');
  assert.equal(saved.social, undefined, 'the social links are gone');
  assert.equal(saved.theme.font, 'Inter'); assert.equal(saved.theme.heading_font, 'Lora'); assert.equal(saved.theme.size, 'large'); assert.equal(saved.theme.preset, 'ocean');
  assert.equal(saved.theme.primary, '#0B3C5D');           // lower case accepted, stored upper case
  assert.equal(saved.theme.secondary, '#5B7A5D');         // invalid colour → unchanged
  assert.equal(saved.theme.accent, '#E8935E');            // CSS-injection attempt → unchanged
  const again = (await anon('GET', { branding: '1' })).body.branding;
  assert.deepEqual(again, saved);
  // unknown font / size are refused, a partial save keeps the rest
  const part = (await call('auth', 'admin', 'PUT', { query: { branding: '1' }, body: { theme: { font: 'Comic Sans', size: 'huge' } } })).body.branding;
  assert.equal(part.theme.font, 'Inter'); assert.equal(part.theme.size, 'large'); assert.equal(part.app_name, 'Acme QA');
});

test('branding: logo and login picture — upload, public read with safe headers, replace, remove', async () => {
  assert.equal((await anon('GET', { asset: 'logo' })).code, 404);
  const logo = pngBytes(3000);
  assert.equal((await upAsset('auditor', 'logo', 'logo.png', logo)).code, 403);
  const up = await upAsset('admin', 'logo', 'logo.png', logo);
  assert.equal(up.code, 200); assert.ok(up.body.branding.logo_v);
  const got = await anon('GET', { asset: 'logo', v: up.body.branding.logo_v });
  assert.equal(got.code, 200); assert.ok(Buffer.from(got.buf).equals(logo));
  assert.equal(got.headers['Content-Type'], 'image/png'); assert.equal(got.headers['X-Content-Type-Options'], 'nosniff');
  assert.match(got.headers['Cache-Control'], /immutable/);
  // big picture split over several cells comes back byte for byte; replacing changes the version
  const photo = pngBytes(300000);
  const big = await upAsset('admin', 'login_image', 'photo.png', photo);
  assert.equal(big.code, 200);
  assert.ok(Buffer.from((await anon('GET', { asset: 'login_image' })).buf).equals(photo));
  const first = big.body.branding.image_v; await new Promise(r => setTimeout(r, 3));
  const photo2 = pngBytes(500);
  const second = await upAsset('admin', 'login_image', 'photo2.png', photo2);
  assert.notEqual(second.body.branding.image_v, first);
  assert.ok(Buffer.from((await anon('GET', { asset: 'login_image' })).buf).equals(photo2), 'the old picture is fully replaced');
  // remove
  const del = await call('auth', 'admin', 'DELETE', { query: { asset: 'logo' } });
  assert.equal(del.body.branding.logo_v, ''); assert.equal((await anon('GET', { asset: 'logo' })).code, 404);
  assert.equal((await anon('GET', { asset: 'login_image' })).code, 200, 'the other picture is untouched');
});

test('branding: rejects SVG / HTML, disguised files, oversize pictures and unknown targets', async () => {
  assert.equal((await upAsset('admin', 'logo', 'logo.svg', Buffer.from('<svg onload="alert(1)"/>'))).code, 400);
  assert.equal((await upAsset('admin', 'logo', 'page.html', Buffer.from('<html>'))).code, 400);
  assert.equal((await upAsset('admin', 'logo', 'fake.png', Buffer.from('<html>not a picture</html>'))).code, 400);
  assert.equal((await upAsset('admin', 'logo', 'big.png', pngBytes(400001))).code, 400);          // logo limit 400 KB
  assert.equal((await upAsset('admin', 'login_image', 'big.png', pngBytes(2000001))).code, 400);  // picture limit 2 MB
  assert.equal((await upAsset('admin', 'secrets', 'x.png', pngBytes(10))).code, 405);
  assert.equal((await anon('GET', { asset: '../etc/passwd' })).code, 404);
});

test('branding: changes are recorded in the Activity Log', async () => {
  await call('auth', 'admin', 'PUT', { query: { branding: '1' }, body: { theme: { preset: 'royal', font: 'Montserrat', size: 'small' } } });
  await upAsset('admin', 'logo', 'logo.png', pngBytes(100));
  await call('auth', 'admin', 'DELETE', { query: { asset: 'logo' } });
  const rows = (await logRows()).filter(r => r.category === 'Settings');
  assert.ok(rows.some(r => r.action === 'Updated the appearance / login page settings' && /royal/.test(r.detail)));
  assert.ok(rows.some(r => r.action === 'Changed the logo' && r.target === 'logo.png'));
  assert.ok(rows.some(r => r.action === 'Removed the logo'));
});

test('theme engine: default colours keep their original shades; other colours get readable derived shades', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  const src = html.slice(html.indexOf('const BRAND_DEFAULT'), html.indexOf('const brandLogoUrl'));
  const api = new Function(src.replace(/let brand = [^\n]+\n/, '') + '; return { BRAND_DEFAULT, BRAND_PRESETS, BRAND_SIZES, BRAND_FONTS, brandVars, brandCss, brandFontHref, contrastOf, hexRgb, rgbHex };')();
  const d = api.brandVars(api.BRAND_DEFAULT.theme);
  assert.equal(d['--c-navy'], '20 42 69'); assert.equal(d['--c-navy-dark'], '13 30 51'); assert.equal(d['--c-navy-light'], '30 58 95');
  assert.equal(d['--c-sage'], '91 122 93'); assert.equal(d['--c-coral'], '232 147 94'); assert.equal(d['--c-coral-dark'], '214 123 68');
  assert.equal(d['--c-on-accent'], '20 42 69', 'text on the default coral stays the navy it always was');
  // every preset: valid colours, and text on the accent colour is always readable (≥ 3:1)
  for (const [k, p] of Object.entries(api.BRAND_PRESETS)) {
    const v = api.brandVars({ ...api.BRAND_DEFAULT.theme, ...p });
    for (const val of Object.values(v)) assert.match(val, /^\d{1,3} \d{1,3} \d{1,3}$/, k);
    assert.ok(api.contrastOf(v['--c-on-accent'].split(' ').map(Number), api.hexRgb(p.accent)) >= 3, k + ' accent text is readable');
  }
  // a very dark accent gets white text, a very light one gets dark text
  assert.equal(api.brandVars({ ...api.BRAND_DEFAULT.theme, accent: '#101010', primary: '#101010' })['--c-on-accent'], '255 255 255');
  assert.notEqual(api.brandVars({ ...api.BRAND_DEFAULT.theme, accent: '#FFFFFF', primary: '#FFFFFF' })['--c-on-accent'], '255 255 255');
  // the generated stylesheet: variables, font stacks and the root size — and nothing but those
  const css = api.brandCss({ ...api.BRAND_DEFAULT.theme, font: 'Source Sans 3', heading_font: 'System UI', size: 'xlarge' });
  assert.match(css, /--font-body:'Source Sans 3'/); assert.match(css, /--font-heading:system-ui/); assert.match(css, /^html:root\{--c-navy:/); assert.match(css, /font-size:125%\}$/);
  // fonts that are not already on the page get one Google Fonts link; the built-in ones need none
  assert.equal(api.brandFontHref(api.BRAND_DEFAULT.theme), '');
  assert.match(api.brandFontHref({ ...api.BRAND_DEFAULT.theme, font: 'Inter', heading_font: 'Lora' }), /^https:\/\/fonts\.googleapis\.com\/css2\?family=Inter:wght@[\d;]+&family=Lora:wght@[\d;]+&display=swap$/);
  assert.deepEqual(Object.keys(api.BRAND_SIZES), ['small', 'default', 'large', 'xlarge']);
});

test('theme: server and browser agree on the allowed fonts, sizes and presets', async () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  const src = html.slice(html.indexOf('const BRAND_DEFAULT'), html.indexOf('const brandLogoUrl'));
  const api = new Function(src.replace(/let brand = [^\n]+\n/, '') + '; return { BRAND_PRESETS, BRAND_SIZES, BRAND_FONTS };')();
  const server = await imp('_branding.js');
  assert.deepEqual([...server.FONT_NAMES].sort(), Object.keys(api.BRAND_FONTS).sort());
  assert.deepEqual(server.SIZE_NAMES, Object.keys(api.BRAND_SIZES));
  assert.deepEqual([...server.PRESET_NAMES].filter(n => n !== 'custom').sort(), Object.keys(api.BRAND_PRESETS).sort());
});

test('login page + settings page: the new layout keeps every id the sign-in code needs, and the app uses theme variables', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  for (const id of ['view-login', 'login-form-wrap', 'register-form-wrap', 'forgot-form-wrap', 'login-username', 'login-password', 'login-btn', 'login-label', 'login-error',
    'reg-complete-name', 'reg-username', 'reg-password', 'register-btn', 'forgot-username', 'forgot-btn', 'login-theme-toggle', 'login-bg', 'login-card', 'login-remember', 'login-logo', 'login-welcome'])
    
    assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.includes("Don't have an account?") && html.includes('>Register</button>') && html.includes('Remember me') && html.includes('Forgot Password?'));
  assert.ok(!/login-social|login-art-foot|FACEBOOK/i.test(html), 'no social media bar on the login page');
  for (const fn of ['applyTheme', 'applyBranding', 'bootBranding', 'renderSettingsView', 'settingsSave', 'settingsUploadPicture', 'brandHex'])
    assert.match(html, new RegExp('function ' + fn + '\\('), fn);
  assert.ok(html.includes("['settings','Settings','fa-gear']") && html.includes('settings: renderSettingsView'));
  // colours come from variables now: no hard-coded brand hex left in the stylesheet or Tailwind config
  const style = html.slice(html.indexOf('<style>'), html.indexOf('</style>'));
  for (const hex of ['#142A45', '#5B7A5D', '#E8935E', '#0D1E33']) assert.ok(!style.toUpperCase().includes(hex.toUpperCase()), 'stylesheet still has ' + hex);
  const twConfig = fs.readFileSync(path.join(here, '..', 'tailwind.config.js'), 'utf8');   // the colours moved from the page into the pre-built stylesheet's config
  assert.match(twConfig, /navy:\s*\{ DEFAULT: 'rgb\(var\(--c-navy\) \/ <alpha-value>\)'/);
  // text sizes are relative now, so the "Text size" setting reaches them
  assert.equal((html.match(/text-\[[0-9.]+px\]/g) || []).length, 0);
  assert.equal((html.slice(html.indexOf('<style>'), html.indexOf('</style>')).match(/font-size:\s*[0-9.]+px/g) || []).length, 0);
  assert.ok(html.includes("localStorage.getItem('hub_brand_css')"), 'cached look applied before first paint');
});

test('dark mode: text boxes without a type attribute are dark too, and the Settings bar matches the page', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  const rule = html.slice(html.indexOf('html.dark input[type=text]'), html.indexOf('html.dark input::placeholder'));
  for (const sel of ['input:not([type])', 'input[type=search]', 'input[type=url]', 'input[type=tel]']) assert.ok(rule.includes('html.dark ' + sel), sel);
  assert.ok(html.includes('html.dark .set-bar{ background:rgba(11,24,38,.96)'), 'bar uses the dark page colour');
  assert.ok(!html.includes('bg-white/95'), 'no light-only translucent white left on the Settings bar');
  // every plain <input> in the Settings page is covered by the rule above (no type = text)
  const settings = html.slice(html.indexOf('async function renderSettingsView'), html.indexOf('function settingsPaint'));
  assert.ok(/<input id="set-app_name"/.test(settings));
});

test('login page: the header only has the logo and the dark / light button (no extra Login button, no way to hide the card)', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  const header = html.slice(html.indexOf('<header class="login-header">'), html.indexOf('</header>'));
  assert.ok(header.includes('id="login-theme-toggle"') && header.includes('id="login-app-name"'));
  assert.ok(!/<button[^>]*>\s*Login\s*<\/button>/.test(header), 'no Login button in the header');
  assert.ok(!/closeLoginCard|openLoginCard|login-open-btn|login-close/.test(html), 'nothing left of the hide / show card feature');
  assert.ok(html.includes('id="login-btn"') && html.includes('onclick="doLogin()"'), 'the real Login button of the form is untouched');
});

test('records pages: the form (record title) is chosen from a dropdown, in Records and My Records', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public/index.html'), 'utf8');
  for (const id of ['rec-form-select', 'mr-form-select']) assert.match(html, new RegExp(`id="${id}"[^>]*class="form-pick"`));
  assert.ok(html.includes('onchange="switchRecordsTab(this.value)"') && html.includes('onchange="switchMyRecordsTab(this.value)"'));
  assert.doesNotMatch(html, /#rec-tabs \.tab-btn|mr-tab-\$\{/, 'no row of record tabs left');
});

/* ───────── criterion weights, critical criteria, active forms ───────── */

const withItems = (def, props) => { const d = JSON.parse(JSON.stringify(def)); for (const s of d.sections) for (const it of s.items) Object.assign(it, props[it.id] || {}); return d; };
const starterIds = () => F.starterDefinition().sections.flatMap(s => s.items.map(i => i.id));

test('weights: a section is weight passed ÷ weight that applies; default weight 1 changes nothing', () => {
  const base = F.starterDefinition();
  const [a, b] = starterIds();
  const only2 = JSON.parse(JSON.stringify(base)); only2.sections = [{ ...base.sections[0], items: base.sections[0].items.slice(0, 2) }];
  const ans = { [a]: '1', [b]: '0' };
  assert.equal(F.scoreAnswers(only2, ans).score, 50, 'both weight 1 → 50%');
  assert.equal(F.scoreAnswers(withItems(only2, { [a]: { weight: 3 } }), ans).score, 75, 'passed one counts ×3 → 3 / (3+1)');
  assert.equal(F.scoreAnswers(withItems(only2, { [b]: { weight: 3 } }), ans).score, 25, 'failed one counts ×3 → 1 / (1+3)');
  assert.equal(F.scoreAnswers(withItems(only2, { [b]: { weight: 0 } }), ans).score, 100, 'weight 0 = not scored');
  assert.equal(F.scoreAnswers(withItems(only2, { [a]: { weight: 0 }, [b]: { weight: 0 } }), ans).score, 100, 'nothing weighs anything → counts as 100, never a division by zero');
  assert.equal(F.scoreAnswers(withItems(only2, { [a]: { weight: 5 } }), { [a]: 'N/A', [b]: '0' }).score, 0, 'N/A is left out whatever its weight');
  assert.equal(F.scoreAnswers(withItems(only2, { [a]: { weight: 0.5 }, [b]: { weight: 1.5 } }), ans).score, 25, 'decimals work: 0.5 / 2');
  for (const w of ['x', undefined, null, -2, NaN]) assert.equal(F.weightOf({ weight: w }), 1, 'bad weight → 1: ' + String(w));
  // the original rubrics are untouched: every PSA criterion is weight 1
  assert.ok(F.activeSections(F.builtinDefinition('psa')).every(s => s.items.every(i => F.weightOf(i) === 1 && !i.critical)));
});

test('critical: failing a critical criterion forces the score to 0; N/A or a pass does not', () => {
  const only2 = JSON.parse(JSON.stringify(F.starterDefinition())); const [a, b] = starterIds();
  only2.sections = [{ ...only2.sections[0], items: only2.sections[0].items.slice(0, 2) }];
  const crit = withItems(only2, { [a]: { critical: true } });
  const failed = F.scoreAnswers(crit, { [a]: '0', [b]: '1' });
  assert.equal(failed.score, 0); assert.equal(failed.rawScore, 50); assert.deepEqual(failed.criticalFailures, [only2.sections[0].items[0].title]);
  assert.equal(F.scoreAnswers(crit, { [a]: '1', [b]: '0' }).score, 50, 'passing the critical one: normal score');
  assert.equal(F.scoreAnswers(crit, { [a]: 'N/A', [b]: '1' }).score, 100, 'N/A on a critical criterion is not a failure');
  assert.equal(F.scoreAnswers(crit, { [b]: '0' }).score, 50, 'an unanswered critical criterion defaults to pass');
  const pf = withItems(only2, { [a]: { critical: true, mode: 'passfail' } });
  assert.equal(F.scoreAnswers(pf, { [a]: '0', [b]: '1' }).score, 0, 'pass/fail criteria too');
  assert.equal(F.scoreAnswers(withItems(only2, { [b]: { critical: true, weight: 0 } }), { [a]: '1', [b]: '0' }).score, 0, 'a critical criterion fails the audit even with weight 0');
  // non-critical failures never zero the score
  assert.equal(F.scoreAnswers(only2, { [a]: '0', [b]: '0' }).criticalFailures.length, 0);
});

test('the browser scoring engine matches the server with weights and critical criteria', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  const block = html.split('/* FORM-ENGINE-START */')[1].split('/* FORM-ENGINE-END */')[0];
  const ctx = vm.createContext({}); vm.runInContext(block + '\nthis.scoreAnswers = scoreAnswers;', ctx);
  let x = 11; const rnd = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (const base of [F.builtinDefinition('psa'), F.builtinDefinition('adviser'), F.starterDefinition()]) {
    for (let n = 0; n < 150; n++) {
      const def = JSON.parse(JSON.stringify(base));
      for (const s of def.sections) for (const it of s.items) { it.weight = [0, 0.5, 1, 2, 3, 10][Math.floor(rnd() * 6)]; if (rnd() < 0.12) it.critical = true; }
      const answers = Object.fromEntries(def.sections.flatMap(s => s.items.map(i => [i.id, ['1', '1', '0', 'N/A', undefined][Math.floor(rnd() * 5)]])));
      assert.deepEqual(JSON.parse(JSON.stringify(ctx.scoreAnswers(def, answers))), F.scoreAnswers(def, answers));
    }
  }
});

test('definitions: weight and critical are validated and stored only when they differ from the default', () => {
  const base = F.starterDefinition(), [a, b] = starterIds();
  const run = props => F.sanitizeDefinition(withItems(base, props), { base, retire: false });
  const ok = run({ [a]: { weight: 2.456, critical: true }, [b]: { weight: '' } }).definition;
  const items = Object.fromEntries(ok.sections.flatMap(s => s.items.map(i => [i.id, i])));
  assert.equal(items[a].weight, 2.46); assert.equal(items[a].critical, true);
  assert.ok(!('weight' in items[b]) && !('critical' in items[b]), 'defaults are not stored');
  assert.ok(!('weight' in run({ [a]: { weight: '1.00' } }).definition.sections[0].items[0]), 'weight 1 in any spelling is the default');
  assert.equal(run({ [a]: { weight: '0' } }).definition.sections[0].items[0].weight, 0);
  for (const bad of [-1, 1001, 'abc', Infinity]) assert.match(run({ [a]: { weight: bad } }).error || '', /weight .* must be a number from 0 to 1000/);
  // retired criteria keep their weight and critical flag
  const saved = F.sanitizeDefinition(withItems(base, { [a]: { weight: 4, critical: true } }), { base, retire: false }).definition;
  const gone = JSON.parse(JSON.stringify(saved)); gone.sections[0].items = gone.sections[0].items.filter(i => i.id !== a);
  const kept = F.sanitizeDefinition(gone, { base: saved }).definition.sections[0].items.find(i => i.id === a);
  assert.equal(kept.removed, true); assert.equal(kept.weight, 4); assert.equal(kept.critical, true);
});

test('weights and critical flow through a real submission', async () => {
  const [a, b] = starterIds();
  const def = withItems(F.starterDefinition(), { [a]: { weight: 3 }, [b]: { critical: true } });
  def.sections = [{ ...def.sections[0], items: def.sections[0].items.slice(0, 2) }];
  const form = await createForm('Weighted Review', { definition: def });
  assert.ok(form, 'form created');
  const send = answers => call('forms', 'admin', 'POST', { query: { records: '1', form: form.id }, body: rec({ answers, fields: { date_of_assessment: '2026-10-10', auditor: 'Ann', reference_no: 'W-' + Math.random().toString(36).slice(2, 7), person_audited: 'Juan Dela Cruz' } }) });
  assert.equal((await send({ [a]: '1', [b]: '0' })).body.record.Score, 0, 'critical failed → 0');
  assert.equal((await send({ [a]: '0', [b]: '1' })).body.record.Score, 25, 'weight 3 failed, weight 1 passed → 25');
  assert.equal((await send({ [a]: '1', [b]: '1' })).body.record.Score, 100);
});

test('active forms: an inactive form refuses NEW audits but keeps its records; admins switch it from the list or the editor', async () => {
  const form = await createForm('Claims Review');
  assert.equal(form.active, true);
  const send = (who = 'admin') => call('forms', who, 'POST', { query: { records: '1', form: form.id }, body: rec() });
  const first = await send(); assert.equal(first.code, 200);
  // only admins switch it
  assert.equal((await call('forms', 'auditor', 'PUT', { body: { id: form.id, active: false } })).code, 403);
  const off = await call('forms', 'admin', 'PUT', { body: { id: form.id, active: false } });
  assert.equal(off.body.form.active, false); assert.equal(off.body.form.version, form.version, 'switching does not create a new version');
  // everyone sees the flag (the screens decide what to hide)
  const list = (await call('forms', 'l1', 'GET', {})).body.forms.find(f => f.id === form.id);
  assert.equal(list.active, false);
  assert.match((await send()).body.message, /not active.*Form Builder/);
  assert.equal((await send()).code, 409);
  // records stay readable and editable
  assert.equal((await call('forms', 'admin', 'GET', { query: { records: '1', form: form.id } })).body.data.length, 1);
  const edit = await call('forms', 'admin', 'PUT', { query: { records: '1', form: form.id }, body: { ...rec({ comments: 'edited' }), id: first.body.record.id } });
  assert.equal(edit.code, 200, 'editing an existing audit still works');
  // back on
  assert.equal((await call('forms', 'admin', 'PUT', { body: { id: form.id, active: true } })).body.form.active, true);
  assert.equal((await send()).code, 200);
  // the editor's Save carries the switch too (and does bump the version)
  const saved = await call('forms', 'admin', 'PUT', { body: { id: form.id, version: form.version, name: form.name, active: false, definition: form.definition } });
  assert.equal(saved.body.form.active, false); assert.equal(saved.body.form.version, form.version + 1);
  // a copy of an inactive form starts active; deleting + restoring keeps the setting
  assert.equal((await createForm('Copy', { from: form.id })).active, true);
});

test('active forms: PSA and Adviser can be switched off too — new audits refused, edits allowed', async () => {
  const psaBody = { policyNumber: 'ACT-1', program: 'Scheme', caseType: 'Renewal', policyServiceAssociate: 'Someone', dateOfAssessment: '2026-10-01', auditor: 'Ann', insurer: 'Acme', score: 80, missedActions: 'None' };
  const made = await call('audits', 'auditor', 'POST', { body: psaBody }); assert.equal(made.code, 200);
  await call('forms', 'admin', 'PUT', { body: { id: 'psa', active: false } });
  const refused = await call('audits', 'auditor', 'POST', { body: psaBody });
  assert.equal(refused.code, 409); assert.match(refused.body.message, /PSA Audit.*not active/);
  assert.equal((await call('audits', 'auditor', 'PUT', { body: { ...psaBody, id: made.body.record.id, comments: 'fixed' } })).code, 200, 'editing is still allowed');
  await call('forms', 'admin', 'PUT', { body: { id: 'adviser', active: false } });
  const advBody = { policyNumber: 'ADV-1', adviserName: 'Bea', clientName: 'Cy', transactionType: 'New', dateOfAssessment: '2026-10-01', auditor: 'Ann', score: 90, missedActions: 'None' };
  assert.equal((await call('adviser', 'auditor', 'POST', { body: advBody })).code, 409);
  await call('forms', 'admin', 'PUT', { body: { id: 'psa', active: true } });
  assert.equal((await call('audits', 'auditor', 'POST', { body: psaBody })).code, 200);
});

test('form builder + submit screens: weight, critical and active are wired up', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  for (const fn of ['fbWeightFix', 'fbSetActive', 'fbToggleActive']) assert.match(html, new RegExp('function ' + fn + '\\('));
  assert.ok(html.includes("fbItemProp(${si}, ${ii}, 'weight', this.value)") && html.includes("fbItemProp(${si}, ${ii}, 'critical', this.checked"));
  assert.ok(html.includes('Critical criterion</label>') && html.includes('Active form</label>') && html.includes('Active — shown in Submit Audit'));
  assert.ok(html.includes("active: ed.active, definition: ed.def"), 'the editor saves the active switch');
  assert.ok(html.includes("f.active !== false || (pendingEditRecord && pendingEditRecord.type === f.id)"), 'Submit Audit lists active forms (plus the one being edited)');
  assert.ok(html.includes('Critical criterion failed — the audit score is set to 0'));
  assert.match(html, /class="crit-badge"/); assert.match(html, /class="weight-badge"/);
});

test('dashboard: a chart with no data is not shown — each card appears only when there is data behind it', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  const dash = html.slice(html.indexOf('async function switchDashboardTab'), html.indexOf('SUBMIT AUDIT — PSA (rubric)'));
  // what counts as "has data"
  assert.ok(dash.includes("const showTrend = (json.trend||[]).length > 0 || (json.trendYearly||[]).length > 0;"));
  assert.ok(dash.includes("const showMissed = (json.missedActions||[]).some(m => Number(m.count) > 0);"));
  assert.ok(dash.includes("const showBy = !mine && hasByChart && byList.length > 0;"));
  // the cards are only written into the page when they have data, and a lone top card fills the row
  assert.ok(dash.includes("${showTrend ? `<div class=\"card p-4${bothTop ? '' : ' md:col-span-2'}\">"));
  assert.ok(dash.includes("${showMissed ? `<div class=\"card p-4${bothTop ? '' : ' md:col-span-2'}\">"));
  assert.ok(dash.includes("${showBy ? `<div class=\"card p-4 md:col-span-2\">"));
  // …and the charts are only built for cards that exist (no Chart on a missing canvas)
  assert.ok(dash.includes('if(showTrend){') && dash.includes('if(showMissed) charts.missed = new Chart(') && dash.includes("if(showBy && document.getElementById('chart-by'))"));
  // nothing at all to draw → a short note instead of a blank page; the summary cards stay
  assert.ok(dash.includes('No chart data yet.'));
  // PSA bars fall back to a breakdown that has data, and a bar click filters the breakdown actually on screen
  assert.ok(dash.includes('dashByModeShown = byMode;') && html.includes("dashByModeShown === 'program'") && html.includes("dashByModeShown === 'case_type'"));
});

/* ───────── dashboard chart types (Settings → Dashboard charts) ───────── */

test('dashboard chart types: admin-only save, validated, per-form overrides, everyone can read', async () => {
  const f = await createForm('Chart Form');
  // defaults before anything is saved
  const d = (await call('stats', 'admin', 'GET', { query: { chart_types: '1' } })).body;
  assert.deepEqual(d.charts.all, { trend: 'area', missed: 'pie', by: 'bar' });
  assert.deepEqual(d.charts.forms, {});
  // an admin saves: bad values are dropped back to defaults, unknown forms are ignored, overrides are kept
  const put = await call('stats', 'admin', 'PUT', { query: { chart_types: '1' }, body: { charts: {
    all: { trend: 'bar', missed: 'nonsense', by: 'radar' },
    forms: { [f.id]: { missed: 'doughnut', by: 'hbar', trend: 'zzz' }, ghost: { trend: 'line' } }
  } } });
  assert.equal(put.code, 200);
  assert.deepEqual(put.body.charts.all, { trend: 'bar', missed: 'pie', by: 'radar' });
  assert.deepEqual(put.body.charts.forms, { [f.id]: { missed: 'doughnut', by: 'hbar' } });
  // it is stored: another user reads the same thing
  const back = (await call('stats', 'admin', 'GET', { query: { chart_types: '1' } })).body;
  assert.deepEqual(back.charts, put.body.charts);
  // a non-admin can read but never change
  const users = Object.keys(tokens).filter(k => k !== 'admin');
  if (users.length) {
    const read = await call('stats', users[0], 'GET', { query: { chart_types: '1' } });
    assert.equal(read.code, 200);
    const denied = await call('stats', users[0], 'PUT', { query: { chart_types: '1' }, body: { charts: { all: { trend: 'line' } } } });
    assert.equal(denied.code, 403);
    assert.deepEqual((await call('stats', 'admin', 'GET', { query: { chart_types: '1' } })).body.charts, put.body.charts);
  }
  // the normal stats endpoint still works
  assert.equal((await call('stats', 'admin', 'GET', { query: { type: 'psa' } })).code, 200);
});

test('dashboard chart types: the Settings page\'s main Save bar saves them too, and its status / Discard cover them', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  const body = fn => { const i = html.indexOf(fn); assert.ok(i > -1, fn + ' exists'); return html.slice(i, i + 1800); };
  // "Save changes" (bottom bar) saves unsaved chart picks instead of ignoring them
  const save = body('async function settingsSave()');
  assert.ok(save.includes('chartDirty()') && save.includes('await chartSave('));
  // the bar's status warns about unsaved chart changes, and the chart card keeps it up to date
  assert.ok(html.includes('You have unsaved Dashboard chart changes.'));
  assert.ok(body('function paintChartSettings()').includes('settingsPaint();') || html.includes("settingsPaint();   // keep the page's bottom bar"));
  // Discard / leaving Settings drop the chart draft so an unsaved pick cannot come back looking saved
  assert.ok(body('function settingsDiscard()').includes('chartDraft = null'));
  assert.ok(body('function settingsRevertPreview()').includes('chartDraft = null'));
  // chartSave reports success; its own button is still there
  assert.ok(body('async function chartSave(').includes('return j.status === \'success\''));
});

test('dashboard chart types: Settings card + dashboard use the chosen type for every chart', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  for (const fn of ['renderChartSettings', 'chartPick', 'chartSave', 'chartSetScope', 'loadChartPrefs']) assert.match(html, new RegExp('function ' + fn + '\\('));
  assert.ok(html.includes('id="set-charts-card"') && html.includes('renderChartSettings();'));
  assert.ok(html.includes("api('/api/stats?chart_types=1', { method:'PUT'"));
  // the dashboard asks for the choice together with the stats, and each chart reads its own slot
  assert.ok(html.includes("Promise.all([statsFor('/api/stats?' + params.toString()), loadChartPrefs()])"));
  assert.ok(html.includes("chartTypeFor(type, 'trend')") && html.includes("chartTypeFor(type, 'missed')") && html.includes("chartTypeFor(type, 'by')"));
  assert.ok(html.includes("type: trendType === 'bar' ? 'bar' : 'line'"));
  assert.ok(html.includes("({ pie:'pie', doughnut:'doughnut', polar:'polarArea' })[missedType]"));
  assert.ok(html.includes("type: byType === 'hbar' ? 'bar' : byType"));
});

test('dashboard: Week Trend — one point per Monday-start week, follows the Year filter, offered in the trend menu', async () => {
  const f = await createForm('Week Form');
  const base = { ...rec(), answers: { i1: '1', i2: '1' } };
  const days = ['2026-10-05', '2026-10-09', '2026-10-12', '2026-10-18', '2026-10-19', '2025-12-31'];   // Mon Oct 5 wk: 2 · Oct 12 wk: 2 (Mon,Sun) · Oct 19 wk: 1 · Dec 29 2025 wk: 1
  for (const [i, d] of days.entries()) {
    const r = await call('forms', 'auditor', 'POST', { query: { records: '1', form: f.id }, body: { ...base, fields: { ...base.fields, date_of_assessment: d, reference_no: 'W' + i } } });
    assert.ok(r.code === 200 || r.code === 201, JSON.stringify(r.body));
  }
  const all = (await call('stats', 'admin', 'GET', { query: { type: f.id } })).body;
  assert.deepEqual(all.trendWeekly.map(w => [w.week_start, w.count]), [['2025-12-29', 1], ['2026-10-05', 2], ['2026-10-12', 2], ['2026-10-19', 1]]);
  assert.match(all.trendWeekly[1].month_label, /Oct 5, 2026/);
  const y26 = (await call('stats', 'admin', 'GET', { query: { type: f.id, year: '2026' } })).body;
  assert.deepEqual(y26.trendWeekly.map(w => w.count), [2, 2, 1]);
  assert.equal(y26.trendWeekly[0].month_label, 'Oct 5');
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes("setTrendMode('week')") && html.includes("(json.trendWeekly||[])") && html.includes("'Week Trend'"));
});

/* ───────── Number score criteria (editable max weight) ───────── */

const scoreDef = () => {
  const d = F.starterDefinition();
  d.sections = [{ id: 's1', title: 'Quality', short: 'Quality', icon: 'fa-list-check', items: [
    { id: 'y1', title: 'Greeting used', mode: 'compliance' },
    { id: 'n1', title: 'Accuracy (0-10)', mode: 'score', weight: 10 },
    { id: 'n2', title: 'Handling (0-20)', mode: 'score', weight: 20 }
  ] }];
  return d;
};

test('Number score: the number entered counts out of the criterion\'s max weight, mixed with Yes / No', () => {
  const d = scoreDef();
  // 1 (yes) + 7 + 10 earned of 1 + 10 + 20 applicable
  assert.equal(F.scoreAnswers(d, { y1: '1', n1: '7', n2: '10' }).score, 58.06);
  assert.equal(F.scoreAnswers(d, { y1: '1', n1: '10', n2: '20' }).score, 100);
  assert.equal(F.scoreAnswers(d, { y1: '0', n1: '0', n2: '0' }).score, 0);
  // N/A is left out of the section (like a Yes / No item): 8 of 11
  assert.equal(F.scoreAnswers(d, { y1: '1', n1: '7', n2: 'N/A' }).score, 72.73);
  // above the max is held at the max, below 0 at 0, nothing / rubbish = full marks (the same default as "yes")
  assert.equal(F.normAnswer('15', d.sections[0].items[1]), '10');
  assert.equal(F.normAnswer('-3', d.sections[0].items[1]), '0');
  assert.equal(F.normAnswer(undefined, d.sections[0].items[1]), '10');
  assert.equal(F.normAnswer('abc', d.sections[0].items[2]), '20');
  assert.equal(F.normAnswer('7.456', d.sections[0].items[1]), '7.46');
  // the max weight is the editable number: 5 out of a max of 5 is a perfect criterion, 5 out of 10 is half
  const d2 = scoreDef(); d2.sections[0].items = [{ id: 'n1', title: 'A', mode: 'score', weight: 5 }];
  assert.equal(F.scoreAnswers(d2, { n1: '5' }).score, 100);
  d2.sections[0].items[0].weight = 10;
  assert.equal(F.scoreAnswers(d2, { n1: '5' }).score, 50);
  // a criterion short of its max is listed as missed
  assert.deepEqual(F.scoreAnswers(d, { y1: '1', n1: '7', n2: '20' }).failures, ['Accuracy (0-10)']);
});

test('Number score: max weight is validated and stored per criterion; Critical is kept', () => {
  const clone = x => JSON.parse(JSON.stringify(x));
  const ok = d => F.sanitizeDefinition(d, { base: F.starterDefinition(), retire: false });
  const d = scoreDef(); d.sections[0].items[1].weight = '12.5'; d.sections[0].items[1].critical = true; delete d.sections[0].items[2].weight;
  const r = ok(d);
  assert.ok(!r.error, r.error);
  const items = r.definition.sections[0].items;
  assert.equal(items[1].mode, 'score'); assert.equal(items[1].weight, 12.5); assert.equal(items[1].critical, true);   // Critical is kept
  assert.equal(items[2].weight, 10);                       // blank -> the default max weight
  for (const bad of [0, -1, 1001, 'x']) {
    const b = clone(scoreDef()); b.sections[0].items[1].weight = bad;
    assert.match(ok(b).error || '', /max weight/);
  }
  assert.equal(ok(clone(scoreDef())).definition.sections[0].items[0].weight, undefined);   // Yes / No keeps its old rules
});

test('Number score: records are validated against the max weight, scored on the server and shown in the breakdown', async () => {
  const f = await createForm('Score Form', { definition: scoreDef() });
  assert.equal(f.definition.sections[0].items[1].weight, 10);
  const post = answers => call('forms', 'auditor', 'POST', { query: { records: '1', form: f.id }, body: rec({ answers }) });
  assert.equal((await post({ y1: '1', n1: '11', n2: '5' })).code, 400);        // 11 is above the max weight of 10
  assert.equal((await post({ y1: '1', n1: 'abc', n2: '5' })).code, 400);
  const good = await post({ y1: '1', n1: '7', n2: '10' });
  assert.ok(good.code === 200 || good.code === 201, JSON.stringify(good.body));
  const list = (await call('forms', 'auditor', 'GET', { query: { records: '1', form: f.id } })).body.data;
  assert.equal(list.length, 1); assert.equal(list[0].Score, 58.06);
  assert.equal(list[0].Answers.n1, '7');
  // changing the max weight later re-scores new audits on the new max
  const s = (await call('stats', 'admin', 'GET', { query: { type: f.id } })).body;
  const byId = Object.fromEntries(s.breakdown.list.map(e => [e.id, e.avg]));
  assert.equal(byId.y1, 100); assert.equal(byId.n1, 70); assert.equal(byId.n2, 50);   // 7/10, 10/20
});

test('Number score: the scoring engine in public/index.html matches the server (random numbers, N/A, missing)', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  const block = html.split('/* FORM-ENGINE-START */')[1].split('/* FORM-ENGINE-END */')[0];
  const ctx = vm.createContext({});
  vm.runInContext(block + '\nthis.scoreAnswers = scoreAnswers; this.normAnswer = normAnswer;', ctx);
  const d = scoreDef();
  d.sections.push({ id: 's2', title: 'More', items: [{ id: 'n3', title: 'Tone', mode: 'score', weight: 3.5 }, { id: 'y2', title: 'Close', mode: 'passfail' }] });
  let x = 11; const rnd = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let n = 0; n < 300; n++) {
    const a = {};
    for (const id of ['n1', 'n2', 'n3']) a[id] = [String(Math.round(rnd() * 3000) / 100), 'N/A', undefined, '-2', '99', ''][Math.floor(rnd() * 6)];
    for (const id of ['y1', 'y2']) a[id] = ['1', '0', 'N/A', undefined][Math.floor(rnd() * 4)];
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.scoreAnswers(d, a))), F.scoreAnswers(d, a));
  }
});

test('Number score: Form Builder offers it, the audit form shows a number box and the views/CSV show "n / max"', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('<option value="score"') && html.includes('>Number score</option>'));
  assert.ok(html.includes('Max weight') && html.includes('function fbSetMode(') && html.includes('function pickScore('));
  assert.ok(html.includes('class="score-num'));
  assert.ok(html.includes('`${v} / ${weightOf(it)}`'));
});

test('Number score + Critical: entering 0 on a critical Number-score criterion fails the whole audit (score 0), like a critical Yes / No', () => {
  const d = scoreDef(); d.sections[0].items[1].critical = true;     // "Accuracy (0-10)"
  const bad = F.scoreAnswers(d, { y1: '1', n1: '0', n2: '20' });
  assert.equal(bad.score, 0); assert.deepEqual(bad.criticalFailures, ['Accuracy (0-10)']);
  assert.ok(bad.rawScore > 0);                                       // the real average is still kept
  const ok = F.scoreAnswers(d, { y1: '1', n1: '1', n2: '20' });      // any score above 0 passes the critical check
  assert.equal(ok.criticalFailures.length, 0); assert.ok(ok.score > 0);
  assert.equal(F.scoreAnswers(d, { y1: '1', n1: 'N/A', n2: '20' }).criticalFailures.length, 0);   // N/A is not a failure
  const plain = scoreDef();                                          // not critical -> 0 is just a low score
  assert.ok(F.scoreAnswers(plain, { y1: '1', n1: '0', n2: '20' }).score > 0);
  // the browser engine agrees
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  const ctx = vm.createContext({});
  vm.runInContext(html.split('/* FORM-ENGINE-START */')[1].split('/* FORM-ENGINE-END */')[0] + '\nthis.scoreAnswers = scoreAnswers;', ctx);
  for (const a of [{ y1: '1', n1: '0', n2: '20' }, { y1: '1', n1: '5', n2: '0' }, { y1: '0', n1: 'N/A', n2: '3' }])
    assert.deepEqual(JSON.parse(JSON.stringify(ctx.scoreAnswers(d, a))), F.scoreAnswers(d, a));
});

/* ───────── loading: background requests are spaced out and never compete with what the person clicked ───────── */

test('loading: the app has a two-lane request scheduler — page requests go straight out, housekeeping waits its turn', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('const BG_GAP_MS = 1000;') && html.includes('async function schedPump()'));
  assert.ok(html.includes("const { bg, ...fetchOpts } = opts;") && html.includes('reqSched.high++'));
  // a click / key press makes background work hold back; nothing runs in a hidden tab
  assert.ok(html.includes("['pointerdown', 'click', 'keydown', 'touchstart']") && html.includes('Date.now() < reqSched.userUntil || document.hidden'));
  // the start-up housekeeping is all background work
  for (const call of ["api('/api/disputes?notifications=1', { bg:true })", "api('/api/users', { bg:true })", "api('/api/auth?action=requests', { bg:true })", "api('/api/chat', { bg:true })"])
    assert.ok(html.includes(call), call);
  assert.ok(!html.includes('Promise.all([\n    api(\'/api/users\')'));
  // repeated work is avoided: chart choice and forms list are reused for 30 s
  assert.ok(html.includes('Date.now() - chartPrefsAt < 30000') && html.includes('Date.now() - formsAt > 30000'));
});

test('loading: the scheduler itself — a background request waits for the gap and for page requests; page requests never wait', async () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  const a = html.indexOf('const BG_GAP_MS'), b = html.indexOf('async function apiNow(');
  const calls = [];
  const ctx = vm.createContext({ Date, setTimeout, state: { token: 't' }, document: { addEventListener() {}, hidden: false } });
  vm.runInContext(html.slice(a, b).replace('const BG_GAP_MS = 1000;', 'const BG_GAP_MS = 60;') + `
    this.reqSched = reqSched; this.schedPump = schedPump;
    this.enqueue = name => new Promise(resolve => { reqSched.queue.push({ run: async () => { this.calls.push(name + '@' + Math.round(Date.now() - this.t0)); return name; }, resolve, reject: resolve }); schedPump(); });`, Object.assign(ctx, { calls, t0: Date.now() }));
  const first = ctx.enqueue('bg1'), second = ctx.enqueue('bg2');
  ctx.reqSched.high = 1;                                  // a page request is loading: nothing background may start
  await new Promise(r => setTimeout(r, 300));
  assert.equal(calls.length, 0);
  ctx.reqSched.high = 0;                                  // page finished -> background resumes, one at a time, a gap apart
  await Promise.all([first, second]);
  assert.deepEqual(calls.map(c => c.split('@')[0]), ['bg1', 'bg2']);
  assert.ok(Number(calls[1].split('@')[1]) - Number(calls[0].split('@')[1]) >= 50, calls.join(' '));
});

/* ───────── GIF pictures (logo + login background) ───────── */
const gifBytes = n => Buffer.concat([Buffer.from('GIF89a'), Buffer.from(Array.from({ length: n }, (_, i) => (i * 11) % 251))]);

const chunksOf = (buf, size = 2000000) => Array.from({ length: Math.ceil(buf.length / size) }, (_, i) => buf.subarray(i * size, (i + 1) * size));
const upChunked = async (who, asset, name, buf, upload = 'up1abc23', order = null) => {
  const parts = chunksOf(buf), count = parts.length;
  let last;
  for (const i of order || [...Array(count).keys()].slice(1).concat(0)) {
    last = await call('auth', who, 'POST', { query: { asset }, body: { name, data: parts[i].toString('base64'), upload, index: i, count, total: buf.length } });
    if (last.code !== 200) return last;
  }
  return last;
};

test('branding: a small animated GIF is accepted for the logo and login picture and stored byte for byte', async () => {
  const logo = gifBytes(300000);
  const up = await upAsset('admin', 'logo', 'logo.gif', logo);
  assert.equal(up.code, 200, JSON.stringify(up.body));
  const got = await anon('GET', { asset: 'logo', v: up.body.branding.logo_v });
  assert.equal(got.code, 200); assert.equal(got.headers['Content-Type'], 'image/gif'); assert.equal(got.headers['X-Content-Type-Options'], 'nosniff');
  assert.ok(Buffer.from(got.buf).equals(logo), 'the GIF comes back exactly as uploaded (so it keeps its animation)');
  assert.equal((await upAsset('auditor', 'logo', 'logo.gif', gifBytes(100))).code, 403);
  assert.equal((await upAsset('admin', 'logo', 'fake.gif', Buffer.from('<html>not a gif</html>'))).code, 400);
  assert.equal((await upAsset('admin', 'logo', 'big.png', pngBytes(400001))).code, 400);          // PNG logo still 400 KB
  assert.equal((await upAsset('admin', 'logo', 'one-shot.gif', gifBytes(2000001))).code, 400);    // over 2 MB must come in parts
  await call('auth', 'admin', 'DELETE', { query: { asset: 'logo' } });
});

test('branding: a GIF up to 20 MB is uploaded in 2 MB parts, stored exactly and streamed back', async () => {
  const big = gifBytes(19900000);                                    // 10 parts
  const up = await upChunked('admin', 'login_image', 'bg.gif', big);
  assert.equal(up.code, 200, JSON.stringify(up.body)); assert.ok(up.body.branding.image_v);
  const got = await anon('GET', { asset: 'login_image', v: up.body.branding.image_v });
  assert.equal(got.code, 200); assert.equal(got.headers['Content-Type'], 'image/gif');
  assert.equal(got.headers['Content-Length'], String(big.length));
  assert.ok(got.streamed, 'a response over 4 MB is written in slices');
  assert.ok(Buffer.from(got.buf).equals(big), 'the whole 19.9 MB GIF comes back byte for byte');
  // the logo takes 20 MB as well, and a bigger picture replaces the old one completely (old part rows are cleared)
  const logo = gifBytes(5000000);
  const l = await upChunked('admin', 'logo', 'logo.gif', logo, 'logoup0001');
  assert.equal(l.code, 200);
  assert.ok(Buffer.from((await anon('GET', { asset: 'logo' })).buf).equals(logo));
  const big2 = gifBytes(3000000), r2 = await upChunked('admin', 'login_image', 'bg2.gif', big2, 'up2defg45');
  assert.equal(r2.code, 200);
  assert.ok(Buffer.from((await anon('GET', { asset: 'login_image' })).buf).equals(big2), 'replaced by the new one');
  const keys = (await sheets.listColumn('AppAssets', 'key')).map(r => r.value).filter(Boolean);
  assert.deepEqual(keys.filter(k => k.startsWith('login_image~')), ['login_image~up2defg45~1'], 'the first upload\'s 9 part rows are gone');
  // replaced by a small picture: the big GIF's parts are cleared too
  assert.equal((await upAsset('admin', 'login_image', 'small.png', pngBytes(500))).code, 200);
  assert.deepEqual((await sheets.listColumn('AppAssets', 'key')).map(r => r.value).filter(k => k.startsWith('login_image~')), []);
  assert.ok(Buffer.from((await anon('GET', { asset: 'login_image' })).buf).equals(pngBytes(500)));
  // removing clears everything
  await call('auth', 'admin', 'DELETE', { query: { asset: 'logo' } });
  assert.deepEqual((await sheets.listColumn('AppAssets', 'key')).map(r => r.value).filter(k => k.startsWith('logo~')), []);
  assert.equal((await anon('GET', { asset: 'logo' })).code, 404);
  await call('auth', 'admin', 'DELETE', { query: { asset: 'login_image' } });
});

test('branding: GIF parts are validated — limit, sizes, order, missing parts, disguised files, admin only', async () => {
  const over = gifBytes(20000001);
  assert.match((await upChunked('admin', 'logo', 'big.gif', over)).body.message, /20000 KB for a GIF/);
  const ok = gifBytes(4500000);
  assert.equal((await upChunked('auditor', 'logo', 'x.gif', ok)).code, 403);
  assert.equal((await upChunked('admin', 'logo', 'x.png', ok)).code, 400);                                  // only a GIF is sent in parts
  const parts = chunksOf(ok), send = (i, over2 = {}, data = parts[i]) => call('auth', 'admin', 'POST', { query: { asset: 'logo' }, body: { name: 'x.gif', data: data.toString('base64'), upload: 'chk123456', index: i, count: 3, total: ok.length, ...over2 } });
  assert.equal((await send(1, { count: 1 })).code, 400);                                                   // 1 part is not "in parts"
  assert.equal((await send(1, { total: 9000000 })).code, 400);                                             // sizes don't add up
  assert.equal((await send(5, {}, parts[1])).code, 400);                                                // index out of range
  assert.equal((await send(1, {}, parts[1].subarray(0, 1000))).code, 400);                                 // wrong part size
  assert.equal((await send(1, { upload: 'bad id!' })).code, 400);
  // committing before every part has arrived is refused and changes nothing
  assert.equal((await send(1)).code, 200);
  const before = (await anon('GET', { branding: '1' })).body.branding.logo_v;
  assert.equal((await send(0)).code, 400);
  assert.equal((await anon('GET', { branding: '1' })).body.branding.logo_v, before);
  // a first part that is not a GIF is refused
  const fake = Buffer.concat([Buffer.from('<html>'), Buffer.alloc(ok.length - 6)]);
  assert.equal((await upChunked('admin', 'logo', 'f.gif', fake, 'fake12345')).code, 400);
  // all parts, then part 0 last: works
  assert.equal((await send(2)).code, 200);
  assert.equal((await send(0)).code, 200);
  assert.ok(Buffer.from((await anon('GET', { asset: 'logo' })).buf).equals(ok));
  await call('auth', 'admin', 'DELETE', { query: { asset: 'logo' } });
});

test('branding: Settings sends a GIF untouched, in 2 MB parts when needed, and says up to 20 MB', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('const brandIsGif =') && html.includes('return { blob: file, name: kind === \'logo\' ? \'logo.gif\' : \'login-background.gif\' };'));
  assert.ok(html.includes('const BRAND_GIF_MAX = { logo: 20000000, image: 20000000 }, BRAND_CHUNK = 2000000;'));
  assert.ok(html.includes('[...Array(count).keys()].slice(1).concat(0)'), 'part 0 (the commit) goes last');
  assert.ok(html.includes('keeps its animation (up to 20 MB).') && html.includes('keeps its animation (up to 20 MB, not resized).'));
  const vercel = JSON.parse(fs.readFileSync(path.join(here, '..', 'vercel.json'), 'utf8'));
  assert.ok(vercel.functions['api/auth.js'].maxDuration >= 60, 'the picture route gets more time');
});

/* ───────── faster start-up + no stray "No session token provided." messages ───────── */

test('speed: nothing heavy blocks the first paint, and the first screen\'s requests start together', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  const head = html.split('</head>')[0];
  assert.ok(head.includes('chart.umd.min.js" defer'), 'Chart.js no longer blocks rendering');
  assert.ok(!/<script[^>]+xlsx\.full\.min\.js/.test(head), 'the ~900 KB Excel reader is not loaded up front');
  assert.ok(html.includes('function ensureXlsx()') && (html.match(/await ensureXlsx\(\);/g) || []).length === 6, 'it is loaded on demand before each of the 6 imports (checklists, reference data, audit upload, form import, old audit records)');
  assert.ok(head.includes('rel="preconnect" href="https://fonts.gstatic.com"') && head.includes('rel="preconnect" href="https://cdn.jsdelivr.net"'));
  // sign-in: forms, chart choice and the first tab's stats are requested together; requests already running are shared
  assert.ok(html.includes("if(isStaffRole()){ loadForms(true); loadChartPrefs(true); prefetchStats('/api/stats?type=psa'); }"));
  assert.ok(html.includes('if(formsInflight) return formsInflight;') && html.includes('if(chartPrefsInflight) return chartPrefsInflight;'));
  assert.ok(html.includes('function statsFor(') || html.includes('async function statsFor('));
});

test('speed: the dashboard stats read the form and the records at the same time', async () => {
  const src = fs.readFileSync(path.join(here, '..', 'api', 'stats.js'), 'utf8');
  assert.ok(src.includes("Promise.all([getForm('psa', { includeArchived: true }), readTable('Audits')])"));
  assert.ok(src.includes("Promise.all([getForm('adviser', { includeArchived: true }), readTable('AdviserAudits')])"));
  assert.equal((await call('stats', 'admin', 'GET', { query: { type: 'psa' } })).code, 200);
  assert.equal((await call('stats', 'admin', 'GET', { query: { type: 'adviser' } })).code, 200);
});

test('session: with no sign-in the app never asks for private data, and a lapsed session is announced once', async () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  const a = html.indexOf('const BG_GAP_MS'), start = html.indexOf('async function api(path'), b = html.indexOf('\n}\n', start) + 3;
  const calls = [], toasts = [], state = { token: '' };
  const ctx = vm.createContext({ Date, setTimeout, state, document: { addEventListener() {}, hidden: false }, toast: m => toasts.push(m), doLogout() {},
    fetch: async url => { calls.push(url); return { status: 401, json: async () => ({ status: 'error', message: 'No session token provided.' }) }; } });
  vm.runInContext(html.slice(a, b) + '\nthis.api = api;', ctx);
  const r = await ctx.api('/api/users');
  assert.equal(r.status, 'error'); assert.equal(calls.length, 0, 'no request is sent without a token');
  await ctx.api('/api/auth?branding=1');                     // public pages still work signed out
  assert.equal(calls.length, 1); assert.equal(toasts.length, 0, 'a signed-out 401 shows nothing');
  state.token = 'abc';                                       // a session that really lapses: one notice, however many requests were in flight
  await Promise.all([ctx.api('/api/users'), ctx.api('/api/forms'), ctx.api('/api/stats?type=psa')]);
  assert.equal(toasts.length, 1);
});

/* ───────── auditors limited to the forms an admin assigned (User Management → Form access) ───────── */

test('auditor form access: an assigned auditor can only reach their forms — records, stats, writes, lists and disputes', async () => {
  const X = await createForm('Claims X'), Y = await createForm('Claims Y');
  tokens.aud2 = auth.createToken(await sheets.appendRow('Users', { id: 'u-aud2', username: 'aud2', role: 'auditor', status: 'approved', linked_name: '' }));
  const put = (body, who = 'admin') => call('users', who, 'PUT', { body });
  const rec1 = (n) => rec({ fields: { ...rec().fields, reference_no: 'R' + n } });
  // before anything is assigned an auditor works with every form (nothing changes for existing accounts)
  assert.equal((await call('forms', 'auditor', 'POST', { query: { records: '1', form: Y.id }, body: rec1(1) })).code, 200);
  const all = (await call('forms', 'auditor', 'GET')).body.forms.map(f => f.id);
  assert.ok(all.includes(X.id) && all.includes(Y.id) && all.includes('psa') && all.includes('adviser'));

  // the admin assigns ONE form (and only an admin can)
  assert.equal((await put({ id: 'u-aud', form_access: [X.id] }, 'auditor')).code, 403);
  const set = await put({ id: 'u-aud', form_access: [X.id] });
  assert.equal(set.code, 200, JSON.stringify(set.body)); assert.deepEqual(set.body.user.form_access, [X.id]);
  assert.equal((await call('users', 'admin', 'GET')).body.users.find(u => u.id === 'u-aud').form_access[0], X.id);

  // …the assigned form works end to end
  assert.deepEqual((await call('forms', 'auditor', 'GET')).body.forms.map(f => f.id), [X.id], 'the form list only holds the assigned form');
  assert.equal((await call('forms', 'auditor', 'POST', { query: { records: '1', form: X.id }, body: rec1(2) })).code, 200);
  assert.equal((await call('forms', 'auditor', 'GET', { query: { records: '1', form: X.id } })).code, 200);
  assert.equal((await call('stats', 'auditor', 'GET', { query: { type: X.id } })).code, 200);
  // …everything else is closed: lists, stats, writes, bin, checklist, the built-in PSA / Adviser forms
  assert.equal((await call('forms', 'auditor', 'GET', { query: { id: Y.id } })).code, 404);
  assert.equal((await call('forms', 'auditor', 'GET', { query: { records: '1', form: Y.id } })).code, 403);
  assert.equal((await call('forms', 'auditor', 'POST', { query: { records: '1', form: Y.id }, body: rec1(3) })).code, 403);
  assert.equal((await call('forms', 'auditor', 'GET', { query: { records: '1', form: Y.id, bin: '1' } })).code, 403);
  assert.equal((await call('forms', 'auditor', 'GET', { query: { checklist: '1', form: Y.id } })).code, 403);
  assert.equal((await call('stats', 'auditor', 'GET', { query: { type: Y.id } })).code, 403);
  assert.equal((await call('stats', 'auditor', 'GET', { query: { type: 'psa' } })).code, 403);
  assert.equal((await call('stats', 'auditor', 'GET', { query: { type: 'adviser' } })).code, 403);
  assert.equal((await call('audits', 'auditor', 'GET')).code, 403);
  assert.equal((await call('audits', 'auditor', 'POST', { body: {} })).code, 403);
  assert.equal((await call('adviser', 'auditor', 'GET')).code, 403);
  assert.equal((await call('adviser', 'auditor', 'GET', { query: { bin: '1' } })).code, 403);

  // other auditors and the admin are untouched
  assert.equal((await call('forms', 'aud2', 'GET', { query: { records: '1', form: Y.id } })).code, 200);
  assert.equal((await call('stats', 'aud2', 'GET', { query: { type: 'psa' } })).code, 200);
  assert.equal((await call('stats', 'admin', 'GET', { query: { type: Y.id } })).code, 200);

  // disputes: an auditor only sees and resolves those of their forms
  const dx = await sheets.appendRow('Disputes', { audit_type: X.id, audit_id: '1', subject: 'About X', status: 'open', system_notified: true, raised_by_id: 'u-juan', raised_by_name: 'Juan' });
  const dy = await sheets.appendRow('Disputes', { audit_type: Y.id, audit_id: '1', subject: 'About Y', status: 'open', system_notified: true, raised_by_id: 'u-juan', raised_by_name: 'Juan' });
  const list = (await call('disputes', 'auditor', 'GET')).body.disputes || (await call('disputes', 'auditor', 'GET')).body.data;
  assert.deepEqual(list.map(d => d.subject), ['About X']);
  assert.equal((await call('disputes', 'auditor', 'GET', { query: { notifications: '1' } })).body.count, 1);
  assert.equal((await call('disputes', 'auditor', 'PUT', { body: { id: dy.id } })).code, 403);
  assert.equal((await call('disputes', 'auditor', 'PUT', { body: { id: dx.id } })).code, 200);
  assert.equal((await call('disputes', 'aud2', 'GET')).body.disputes?.length ?? (await call('disputes', 'aud2', 'GET')).body.data.length, 2);

  // validation: at least one live form; unknown forms refused; "All forms" (null) lifts the limit
  assert.equal((await put({ id: 'u-aud', form_access: [] })).code, 400);
  assert.equal((await put({ id: 'u-aud', form_access: ['ghost'] })).code, 400);
  assert.equal((await put({ id: 'u-aud', form_access: [X.id, Y.id] })).code, 200);
  assert.equal((await call('forms', 'auditor', 'GET', { query: { records: '1', form: Y.id } })).code, 200);
  const back = await put({ id: 'u-aud', form_access: null });
  assert.equal(back.body.user.form_access, null);
  assert.equal((await call('stats', 'auditor', 'GET', { query: { type: 'psa' } })).code, 200);

  // only auditors carry a form list: another account type keeps none; a new auditor can be created with one
  const m = await put({ id: 'u-sup', form_access: [X.id] });
  assert.equal(m.body.user?.form_access ?? null, null);
  const created = await call('users', 'admin', 'POST', { body: { username: 'newaud', password: 'password123', role: 'auditor', form_access: [Y.id] } });
  assert.equal(created.code, 200, JSON.stringify(created.body)); assert.deepEqual(created.body.user.form_access, [Y.id]);
  assert.equal((await call('users', 'admin', 'POST', { body: { username: 'newaud2', password: 'password123', role: 'auditor', form_access: [] } })).code, 400);
});

test('auditor form access: User Management has the Form access control and shows it in the table', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes('id="uf-forms-wrap"') && html.includes('name="uf-forms-mode"') && html.includes('Forms this auditor can work with'));
  assert.ok(html.includes('async function ufLoadForms(') && html.includes("document.getElementById('uf-forms-wrap')?.classList.toggle('hidden-force', role !== 'auditor')"));
  assert.ok(html.includes("if(role === 'auditor') payload.form_access = form_access;") && html.includes('form_access})});'));
  assert.ok(html.includes("if(u.role === 'auditor'){") && html.includes('>All forms</span>'));
});

/* ───────── Help & FAQs — content adapts to the account ───────── */

test('help: the guide, menu summary and FAQs match what each kind of account can really do', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  const block = html.split('/* HELP-START */')[1].split('/* HELP-END */')[0];
  const ctx = vm.createContext({});
  vm.runInContext(block + '\nthis.helpTopicsFor = helpTopicsFor; this.helpFaqsFor = helpFaqsFor; this.HELP_INTRO = HELP_INTRO; this.HELP_MENU = HELP_MENU;', ctx);
  const mk = o => ({ role: '', admin: false, auditor: false, staff: false, agent: false, member: false, seesAll: false, seesOwn: false, canRaise: false, roleNames: [], allForms: [], ownForms: [], ...o });
  const accounts = {
    admin:   { c: mk({ role: 'admin', admin: true, staff: true }), nav: ['dashboard', 'submit', 'records', 'disputes', 'users', 'reference', 'forms', 'password-requests', 'activity', 'settings'] },
    auditor: { c: mk({ role: 'auditor', auditor: true, staff: true }), nav: ['dashboard', 'submit', 'records', 'disputes'] },
    agent:   { c: mk({ role: 'viewer_l1', agent: true, seesOwn: true, canRaise: true }), nav: ['my-dashboard', 'my-records', 'my-disputes'] },
    member:  { c: mk({ role: 'member', member: true, canRaise: true, seesAll: true, seesOwn: true, roleNames: ['Team lead'], allForms: ['PSA Audit'], ownForms: ['Adviser Audit'] }), nav: ['dashboard', 'records', 'my-dashboard', 'my-records', 'my-disputes'] }
  };
  const view = k => { const a = accounts[k]; return { topics: ctx.helpTopicsFor(a.c, a.nav), faqs: ctx.helpFaqsFor(a.c), intro: ctx.HELP_INTRO(a.c) }; };
  const ids = k => view(k).topics.map(t => t.id);
  const faqText = k => view(k).faqs.map(f => f.q).join('\n');

  // one guide per menu item the account has — and none for screens it does not have
  for (const [k, a] of Object.entries(accounts)) {
    for (const n of a.nav) { assert.ok(ids(k).includes(n), `${k} has a guide for ${n}`); assert.equal(typeof ctx.HELP_MENU[n], 'function', `menu summary for ${n}`); }
    for (const t of view(k).topics) if (t.nav) assert.ok(a.nav.includes(t.nav), `${k} is not shown the guide for ${t.nav}`);
    for (const g of ['account', 'scores', 'assistant']) assert.ok(ids(k).includes(g), `${k} gets the general guide ${g}`);
    assert.ok(view(k).faqs.length >= 8, k + ' has FAQs');
  }
  for (const hidden of ['users', 'settings', 'forms', 'reference', 'activity', 'password-requests', 'submit']) { assert.ok(!ids('agent').includes(hidden), 'agent: no ' + hidden); assert.ok(!ids('member').includes(hidden), 'member: no ' + hidden); }
  for (const hidden of ['users', 'settings', 'forms', 'reference', 'activity', 'password-requests']) assert.ok(!ids('auditor').includes(hidden), 'auditor: no ' + hidden);
  assert.ok(ids('auditor').includes('submit') && ids('auditor').includes('disputes'));
  // wording follows the access: staff edit and delete, view-only accounts cannot; only agents get "My Records"
  const rec = k => view(k).topics.find(t => t.id === 'records').html;
  assert.ok(rec('admin').includes('Recycle Bin') && rec('auditor').includes('<b>Edit</b>'));
  assert.ok(rec('member').includes('read-only') && !rec('member').includes('Recycle Bin') && rec('member').includes('Raise a Dispute'));
  assert.ok(view('admin').topics.find(t => t.id === 'dashboard').html.includes('Settings → Dashboard'));
  assert.ok(!view('auditor').topics.find(t => t.id === 'dashboard').html.includes('Settings → Dashboard'));
  assert.ok(view('admin').topics.find(t => t.id === 'disputes').html.includes('Dispute window') && view('auditor').topics.find(t => t.id === 'disputes').html.includes('when an admin has set a limit'));
  assert.ok(view('agent').topics.find(t => t.id === 'assistant').html.includes('your own'), 'agents are told the assistant only covers their own data');
  // FAQs: each group sees its own
  assert.ok(faqText('admin').includes('How do I let them in') || faqText('admin').includes('let them in'));
  assert.ok(faqText('admin').includes('Reference Data') || faqText('admin').includes('dropdown'));
  for (const k of ['agent', 'member', 'auditor']) assert.ok(!/let them in|Activity Log|logo, colours/.test(faqText(k)), k + ' sees no admin-only FAQs');
  assert.ok(faqText('agent').includes('disagree with an audit') && faqText('agent').includes('no matching records') && faqText('agent').includes('dispute'));
  assert.ok(!faqText('agent').includes('Recycle') && !faqText('agent').includes('Audit Checklist') && !faqText('agent').includes('Date of Assessment'));
  assert.ok(faqText('auditor').includes('Audit Checklist') && faqText('auditor').includes('Date of Assessment') && faqText('auditor').includes('answer a dispute'));
  assert.ok(!faqText('auditor').includes('disagree with an audit'), 'staff are not told how to raise a dispute');
  assert.ok(faqText('member').includes('custom roles') && faqText('member').includes('disagree with an audit'));
  // the "who am I" paragraph
  assert.ok(view('admin').intro.includes('Admin') && view('auditor').intro.includes('Auditor') && view('agent').intro.includes('complete name'));
  assert.ok(view('member').intro.includes('Team lead') && view('member').intro.includes('PSA Audit') && view('member').intro.includes('Adviser Audit'));
  // names are escaped, and an account with no role is told so
  const evil = mk({ role: 'member', member: true, roleNames: ['<img src=x>'], allForms: ['A&B'] });
  assert.ok(!ctx.HELP_INTRO(evil).includes('<img') && ctx.HELP_INTRO(evil).includes('A&amp;B'));
  assert.ok(ctx.HELP_INTRO(mk({ role: 'member', member: true })).includes('No role has been assigned'));
});

test('help: every account gets one Help menu item (in the main menu — not repeated in the name menu), without touching the existing menus', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  assert.ok(html.includes("const HELP_NAV_ITEM = ['help','Help','fa-circle-question'];") && html.includes('function navItems(){ return [...navItemsCore(), HELP_NAV_ITEM]; }'));
  assert.ok(html.includes('help: renderHelpView') && html.includes("help:'Help & FAQs'"));
  // Help & FAQs lives in the main menu only: the name menu keeps account actions, and the assistant can open it too
  assert.ok(!html.includes("closeHeaderUserMenu(); changeView('help')"), 'no duplicate Help link in the name menu');
  assert.ok(html.includes("changeView('help')") && !html.includes('Help &amp; FAQs</div>'));
  // the original menus are exactly as they were
  assert.ok(html.includes("viewer_l1: [ ['my-dashboard','My Stats','fa-chart-line'], ['my-records','My Records','fa-table-list'], ['my-disputes','My Disputes','fa-comments'] ],"));
  assert.ok(html.includes("auditor: [ ['dashboard','Dashboard','fa-chart-line'], ['submit','Submit Audit','fa-clipboard-check'],"));
  // pure content block has no DOM dependency (it is tested above in a bare VM)
  const block = html.split('/* HELP-START */')[1].split('/* HELP-END */')[0];
  assert.ok(!/document\.|state\.|window\./.test(block));
});

/* ───────── comment options per form + Yes / N/A / No criteria + comments under each criterion ───────── */

const saveDef = async (f, mutate) => {
  const definition = JSON.parse(JSON.stringify(f.definition)); mutate(definition);
  const r = await call('forms', 'admin', 'PUT', { body: { id: f.id, version: f.version, name: f.name, definition } });
  return r;
};
const recQuery = f => ({ records: '1', form: f.id });

test('comment option: a form comments overall by default, and the choice is validated and saved per form', async () => {
  const f = await createForm('Comment modes');
  assert.equal(F.commentModeOf(f.definition), 'overall');
  assert.equal('commentMode' in f.definition, false);                       // the default is not stored: existing forms are untouched
  for (const mode of ['criteria', 'both']) {
    const r = await saveDef(await (async () => (await call('forms', 'admin', 'GET', { query: { id: f.id } })).body.form || f)(), d => { d.commentMode = mode; });
    assert.equal(r.code, 200, r.body && r.body.message);
    assert.equal(r.body.form.definition.commentMode, mode);
    f.version = r.body.form.version; f.definition = r.body.form.definition;
  }
  // saving without the option keeps what was chosen (like the passing rate)
  const keep = await saveDef(f, d => { delete d.commentMode; });
  assert.equal(keep.code, 200);
  assert.equal(keep.body.form.definition.commentMode, 'both');
  // back to overall removes the key; an unknown option is refused
  const back = await saveDef({ ...f, version: keep.body.form.version, definition: keep.body.form.definition }, d => { d.commentMode = 'overall'; });
  assert.equal(back.code, 200); assert.equal('commentMode' in back.body.form.definition, false);
  const bad = await saveDef({ ...f, version: back.body.form.version, definition: back.body.form.definition }, d => { d.commentMode = 'everywhere'; });
  assert.equal(bad.code, 400);
});

test('comment option works on the built-in PSA and Adviser forms too', async () => {
  for (const id of ['psa', 'adviser']) {
    const cur = (await call('forms', 'admin', 'GET', {})).body.forms.find(x => x.id === id);
    const r = await call('forms', 'admin', 'PUT', { body: { id, version: cur.version, name: cur.name, definition: { ...cur.definition, commentMode: 'both' } } });
    assert.equal(r.code, 200, r.body && r.body.message);
    assert.equal(r.body.form.definition.commentMode, 'both');
  }
});

test('Yes / N/A / No: a Yes / No criterion can offer N/A; the flag is kept, is ignored for other answer types, and N/A stays out of the score', async () => {
  const f = await createForm('NA form');
  const r = await saveDef(f, d => {
    d.sections[0].items[0].na = true;                                         // Yes / N/A / No
    d.sections[0].items[1].mode = 'passfail'; d.sections[0].items[1].na = true; // pass/fail never takes N/A
  });
  assert.equal(r.code, 200, r.body && r.body.message);
  const [a, b] = r.body.form.definition.sections[0].items;
  assert.equal(a.na, true); assert.equal(a.mode, 'compliance');
  assert.equal('na' in b, false);
  // N/A on the criterion is accepted, left out of the score (the other criterion decides it)
  const saved = await call('forms', 'auditor', 'POST', { query: recQuery(f), body: rec({ answers: { i1: 'N/A', i2: '1' } }) });
  assert.equal(saved.code, 200, saved.body && saved.body.message);
  assert.equal(saved.body.record.Answers.i1, 'N/A');
  assert.equal(saved.body.record.Score, 100);
  const half = await call('forms', 'auditor', 'POST', { query: recQuery(f), body: rec({ answers: { i1: 'N/A', i2: '0' } }) });
  assert.equal(half.body.record.Score, 0);
  // a form copy keeps the flag
  const dup = F.duplicateDefinition(r.body.form.definition, f.id);
  assert.equal(dup.sections[0].items[0].na, true);
});

test('comments under each criterion: saved with the record, validated, kept when not sent, cleared when emptied', async () => {
  const f = await createForm('Per criterion');
  const r = await saveDef(f, d => { d.commentMode = 'both'; });
  const form = r.body.form;
  const post = await call('forms', 'auditor', 'POST', { query: recQuery(form), body: rec({ comments: 'overall note', itemComments: { i1: '  Looked fine  ', i2: 'Missing the disclosure', nope: 'ignored' } }) });
  assert.equal(post.code, 200, post.body && post.body.message);
  const saved = post.body.record;
  assert.deepEqual(saved.Details._item_comments, { i1: 'Looked fine', i2: 'Missing the disclosure' });   // trimmed; unknown ids dropped
  assert.equal(saved.Comments, 'overall note');
  // an edit that does not send itemComments keeps them (e.g. the form was switched to overall-only meanwhile)
  const keep = await call('forms', 'auditor', 'PUT', { query: recQuery(form), body: { ...rec({ comments: 'changed' }), id: saved.id } });
  assert.equal(keep.code, 200); assert.deepEqual(keep.body.record.Details._item_comments, { i1: 'Looked fine', i2: 'Missing the disclosure' });
  // an empty text clears just that criterion
  const clear = await call('forms', 'auditor', 'PUT', { query: recQuery(form), body: { ...rec(), id: saved.id, itemComments: { i1: '', i2: 'Still missing' } } });
  assert.deepEqual(clear.body.record.Details._item_comments, { i2: 'Still missing' });
  // limits + shape
  const long = await call('forms', 'auditor', 'POST', { query: recQuery(form), body: rec({ itemComments: { i1: 'x'.repeat(F.ITEM_COMMENT_MAX + 1) } }) });
  assert.equal(long.code, 400);
  assert.equal((await call('forms', 'auditor', 'POST', { query: recQuery(form), body: rec({ itemComments: ['a'] }) })).code, 400);
  // the other details of the record are untouched, and the score does not depend on comments
  assert.equal(clear.body.record.Details.reference_no, 'CL-1');
  assert.equal(clear.body.record.Score, 50);
  // the list returns them to the browser
  const list = await call('forms', 'admin', 'GET', { query: recQuery(form) });
  assert.deepEqual(list.body.data.find(x => x.id === saved.id).Details._item_comments, { i2: 'Still missing' });
});

test('records that never use criterion comments look exactly as before (no _item_comments key)', async () => {
  const f = await createForm('Plain');
  const post = await call('forms', 'auditor', 'POST', { query: recQuery(f), body: rec() });
  assert.equal(post.code, 200);
  assert.equal('_item_comments' in post.body.record.Details, false);
  assert.equal(post.body.record.Comments, 'ok');
});

test('PSA and Adviser audits also store comments under each criterion', async () => {
  for (const [route, id, base, item] of [['audits', 'psa', psaBase, 'p01'], ['adviser', 'adviser', { adviserName: 'Ann Adviser', policyNumber: 'PER-1', transactionType: 'New', dateOfAssessment: '2026-10-01', auditor: 'Ann' }, 'a1']]) {
    const cur = (await call('forms', 'admin', 'GET', {})).body.forms.find(x => x.id === id);
    const def = { ...cur.definition, commentMode: 'criteria' };
    assert.equal((await call('forms', 'admin', 'PUT', { body: { id, version: cur.version, name: cur.name, definition: def } })).code, 200);
    const r = await call(route, 'auditor', 'POST', { body: { ...base, answers: { [item]: '0' }, itemComments: { [item]: 'Not escalated' } } });
    assert.equal(r.code, 200, r.body && r.body.message);
    assert.deepEqual((r.body.record || r.body.data).Details._item_comments, { [item]: 'Not escalated' });
  }
});

test('the browser app offers the three comment options, Yes / N/A / No, and print (wired to the server fields)', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  for (const s of ["value=\"compliance_na\"", "fbSetCommentMode('${v}')", 'Comment for each criterion', 'Overall comment plus a comment for each criterion', 'printRecordRow(', 'function printRecord(', 'itemComments']) assert.ok(html.includes(s), s);
  // the audit form's scoring engine block is untouched by this feature
  const block = html.split('/* FORM-ENGINE-START */')[1].split('/* FORM-ENGINE-END */')[0];
  assert.ok(!/commentMode|_item_comments|printRecord/.test(block));
});

test('Settings → Dashboard has a Preview that renders the Dashboard from the unsaved drafts and restores everything on close', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  for (const s of ['id="set-preview-card"', 'id="set-preview-btn"', 'async function dashPreviewOpen()', 'function dashPreviewClose()', 'if(dashPreview) return chartPrefs;', 'if(dashPreview) return dashData;']) assert.ok(html.includes(s), s);
  const open = html.split('async function dashPreviewOpen()')[1].split('function dashPreviewClose()')[0];
  assert.ok(!/api\(/.test(open), 'previewing must not call the server');   // it only reads the drafts
});

test('Dashboard charts open as an enlarged floating window (button + click), without touching the existing chart code or click actions', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  for (const s of ['function dashDecorateCharts()', 'function dashZoomOpen(', 'function dashZoomClose()', "id = 'dz-overlay'", 'delete o.onClick; delete o.onHover;', "/^fixedYAxis/.test(", "if(document.getElementById('dz-overlay')) return;"]) assert.ok(html.includes(s), s);
  // a bar / point that has its own click action (By Associate → filter) keeps it
  assert.ok(html.includes("chart.getElementsAtEventForMode(e, 'nearest', { intersect:true }, false).length) return;"));
  assert.ok(html.includes("onClick:(evt, elements) => { if(elements.length) filterDashboardByPerson("));   // that action is still there, unchanged
  // the enlarged window must not call the server
  const zoom = html.split('function dashZoomOpen(')[1].split('function dashZoomClose()')[0];
  assert.ok(!/api\(/.test(zoom));
});

/* ───────── a section / criterion deleted in the Form Builder stays deleted on every later save ───────── */

test('Form Builder: a deleted section and criterion are not revived by saving again or reloading', async () => {
  const f = await createForm('Retire Me');
  const clone = o => JSON.parse(JSON.stringify(o));
  const put = async (form, def) => (await call('forms', 'admin', 'PUT', { body: { id: form.id, version: form.version, name: form.name, definition: def } })).body;
  const load = async () => (await call('forms', 'admin', 'GET', { query: { id: f.id } })).body.form;   // what a page refresh loads

  // add a second section + an extra criterion in the first one
  let def = clone(f.definition);
  def.sections.push({ id: 's9', title: 'Temporary section', icon: 'fa-list-check', items: [{ id: 't1', title: 'T1', mode: 'compliance' }] });
  def.sections[0].items.push({ id: 't2', title: 'T2', mode: 'compliance' });
  let r = await put(f, def); assert.equal(r.status, 'success');

  // delete both (the browser splices them out of its copy), then save
  def = clone(r.form.definition);
  def.sections = def.sections.filter(s => s.id !== 's9');
  def.sections[0].items = def.sections[0].items.filter(i => i.id !== 't2');
  r = await put(r.form, def); assert.equal(r.status, 'success');

  // the editor keeps the definition it got back (retired entries included) and sends it again on every Save
  for (let n = 0; n < 3; n++) {
    r = await put(r.form, clone(r.form.definition)); assert.equal(r.status, 'success');
    const live = await load();
    const sec = live.definition.sections.find(s => s.id === 's9');
    assert.equal(sec && sec.removed, true, `save #${n + 1}: section must stay removed`);
    assert.equal(live.definition.sections[0].items.find(i => i.id === 't2').removed, true, `save #${n + 1}: criterion must stay removed`);
    assert.ok(!F.activeSections(live.definition).some(s => s.id === 's9'), 'new audits never see the removed section');
    assert.ok(!F.activeSections(live.definition)[0].items.some(i => i.id === 't2'), 'new audits never see the removed criterion');
  }
});

/* ───────── "No passing rate required" (Form Builder) ───────── */

test('passRequired: only stored when switched off; the percentage is remembered; absent keeps what the form had', () => {
  const base = F.starterDefinition();
  const run = (mut, b = base) => { const d = JSON.parse(JSON.stringify(b)); mut(d); return F.sanitizeDefinition(d, { base: b, retire: false }); };
  // default form: nothing stored, passing rate required
  assert.equal(F.passRequiredOf(base), true);
  assert.equal('passRequired' in run(d => { d.passMark = 90; }).definition, false);
  // switched off: stored as false, the 90% stays in the definition
  const off = run(d => { d.passMark = 90; d.passRequired = false; }).definition;
  assert.equal(off.passRequired, false); assert.equal(off.passMark, 90); assert.equal(F.passRequiredOf(off), false);
  assert.equal(run(d => { d.passRequired = 'false'; }).definition.passRequired, false);
  // a save that says nothing about it keeps the form as it was (older browser tabs, imports)
  assert.equal(run(d => { delete d.passRequired; }, off).definition.passRequired, false);
  // explicitly switched back on: the key disappears again and the old percentage is used
  const on = run(d => { d.passRequired = true; }, off).definition;
  assert.equal('passRequired' in on, false); assert.equal(on.passMark, 90); assert.equal(F.passRequiredOf(on), true);
  // a new form built from a "no passing rate" form keeps the option
  assert.equal(F.sanitizeDefinition(F.duplicateDefinition(off, 'x'), { base: F.starterDefinition(), retire: false }).definition.passRequired, false);
});

test('passRequired: a form without a passing rate reports no pass / fail on the dashboard; turning it back on restores them', async () => {
  const f = await createForm('No Pass Form');
  await call('forms', 'auditor', 'POST', { query: { records: '1', form: f.id }, body: rec({ answers: { i1: '1', i2: '0' } }) });   // scores 50 — below the default 85
  const stats = async () => (await call('stats', 'admin', 'GET', { query: { type: f.id } })).body.summary;
  const save = async (form, mut) => { const d = JSON.parse(JSON.stringify(form.definition)); mut(d); const r = (await call('forms', 'admin', 'PUT', { body: { id: form.id, version: form.version, name: form.name, definition: d } })).body; assert.equal(r.status, 'success'); return r.form; };
  const get = async () => (await call('forms', 'admin', 'GET', { query: { id: f.id } })).body.form;

  let s = await stats();
  assert.deepEqual([s.pass_required, s.pass_mark, s.pass_count, s.fail_count], [true, 85, 0, 1]);

  let form = await save(f, d => { d.passRequired = false; });
  assert.equal((await get()).definition.passRequired, false);
  s = await stats();
  assert.equal(s.pass_required, false); assert.equal(s.pass_mark, null);
  assert.deepEqual([s.pass_count, s.fail_count], [0, 0]); assert.equal(s.avg_score, 50);   // still scored

  form = await save(form, d => { d.passRequired = true; });
  assert.equal('passRequired' in (await get()).definition, false);
  s = await stats();
  assert.deepEqual([s.pass_required, s.pass_mark, s.fail_count], [true, 85, 1]);
});

test('passRequired: works on the built-in PSA and Adviser forms too, and older stats stay the same', async () => {
  const before = (await call('stats', 'admin', 'GET', { query: { type: 'psa' } })).body.summary;
  assert.equal(before.pass_required, true); assert.equal(before.pass_mark, 85);
  for (const id of ['psa', 'adviser']) {
    const cur = (await call('forms', 'admin', 'GET', { query: { id } })).body.form;
    const d = JSON.parse(JSON.stringify(cur.definition)); d.passRequired = false;
    const r = await call('forms', 'admin', 'PUT', { body: { id, version: cur.version, name: cur.name, definition: d } });
    assert.equal(r.body.status, 'success', id);
    const s = (await call('stats', 'admin', 'GET', { query: { type: id } })).body.summary;
    assert.equal(s.pass_required, false, id); assert.equal(s.pass_mark, null, id);
    assert.deepEqual([s.pass_count, s.fail_count], [0, 0], id);
  }
});

/* ───────── bold / italic / colour in the audit-details text boxes ───────── */

test('details text boxes: every Short / Long text field of any form can carry formatting — except the ones the system matches on', () => {
  const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
  const src = html.split('const richFieldOk =')[1].split('\n\n')[0];
  const richFieldOk = vm.runInNewContext('(' + src.replace(/;\s*$/, '') + ')');
  const def = F.starterDefinition();
  const form = { definition: { ...def, personKey: 'person', identifierKey: 'ref' } };
  const ok = f => richFieldOk(form, f);
  assert.equal(ok({ key: 'client', type: 'text' }), true);                          // Short text
  assert.equal(ok({ key: 'notes', type: 'textarea' }), true);                       // Long text
  assert.equal(ok({ key: 'person', type: 'text' }), false);                         // person audited: its text is matched against names
  assert.equal(ok({ key: 'ref', type: 'text' }), false);                            // reference number: used for look-ups / checklist ticks
  assert.equal(ok({ key: 'policy_number', type: 'text', core: true }), false);      // locked core fields (policy look-up etc.)
  for (const type of ['number', 'date', 'select', 'ref']) assert.equal(ok({ key: 'x', type }), false, type);
  // it is decided from the definition when the form is drawn, so a field added to any form later gets it by itself
  assert.ok(html.includes('data-rich="1"') && /ctl = `<textarea id="\$\{id\}" rows="3"\$\{richFieldOk\(form, f\)/.test(html));
});

test('details text boxes: tagged text is stored as sent and counted against the existing limits', () => {
  const t = { key: 'client', label: 'Client', type: 'text' }, a = { key: 'notes', label: 'Notes', type: 'textarea' };
  assert.equal(F.checkFieldValue(t, 'Ana [b]Cruz[/b]'), null);
  assert.equal(F.checkFieldValue(a, 'Call [color=#e53935]urgent[/color]\nsecond line'), null);
  assert.match(F.checkFieldValue(t, 'x'.repeat(301)) || '', /too long \(max 300/);          // the browser box stops at the same 300 / 2000
  assert.match(F.checkFieldValue(a, 'x'.repeat(2001)) || '', /too long \(max 2000/);
});
