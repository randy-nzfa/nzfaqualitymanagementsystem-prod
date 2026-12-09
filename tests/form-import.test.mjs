/** Form Builder → Import an audit form from a file: the analyser, the route, and the wizard's browser code. */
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
const F = await imp('_forms.js');
const I = await imp('_formimport.js');
const forms = (await imp('forms.js')).default;
const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
const grab = (start, end) => { const i = html.indexOf(start); assert.ok(i > -1, start); return html.slice(i, html.indexOf(end, i)); };

let tokens;
beforeEach(async () => {
  fake.reset(); sheets.resetCaches();
  await sheets.ensureSchema(); await F.ensureBuiltinForms();
  const mk = async (id, role, extra = {}) => auth.createToken(await sheets.appendRow('Users', { id: 'u-' + id, username: id, role, status: 'approved', ...extra }));
  tokens = { admin: await mk('admin', 'admin'), auditor: await mk('aud', 'auditor'),
    sub: await mk('sub', 'admin', { admin_level: 'sub', admin_access: JSON.stringify({ features: ['forms'], all_forms: false, forms: ['adviser'], account_types: [], role_ids: [] }) }) };
});
async function call(who, method, { query = {}, body } = {}) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  await forms({ method, query, body, headers: { 'x-session-token': tokens[who] } }, res);
  await new Promise(r => setTimeout(r, 2));
  return res;
}
const A = (grid, o = {}) => I.analyzeGrid(grid, { fileName: 'form.xlsx', sheetName: 'Sheet1', ...o });
const ids = list => list.map(x => x.title);

const TABLE = [
  ['Claims Review Audit Form'], [],
  ['Auditor:', '', 'Date:', ''], ['Agent Name:', '', 'Claim Number:', '', 'Program:', ''],
  ['Pass mark: 85%'], [],
  ['Section', 'Criteria', 'Guidance', 'Weight', 'Critical'],
  ['Timeframes', '1. Acknowledged same day', 'Check the email log', '2', ''],
  ['Timeframes', '2. Escalated after 2 days', '', '1', 'Yes'],
  ['Communication', '3. Correct template used', 'Template matches request type', '1', ''],
  ['Communication', '4. Tone professional', '', '3', '']
];

test('a table with a header row: sections, criteria, guidance, weights, critical, detail fields and pass mark are all understood', () => {
  const r = A(TABLE); assert.ok(r.definition, r.error);
  const m = r.model;
  assert.equal(m.name, 'Claims Review Audit Form'); assert.equal(m.passMark, 85); assert.equal(m.layout.headerRow, 6);
  assert.deepEqual(m.layout.columns, { section: 0, criterion: 1, guide: 2, weight: 3, critical: 4 });
  assert.deepEqual(m.sections.map(s => s.title), ['Timeframes', 'Communication']);
  assert.deepEqual(ids(m.sections[0].items), ['Acknowledged same day', 'Escalated after 2 days'], 'numbering is stripped');
  const it = m.sections[0].items;
  assert.deepEqual([it[0].weight, it[0].guide, it[1].critical], [2, 'Check the email log', true]);
  assert.deepEqual(m.fields.map(f => [f.label, f.type, f.ref || '', f.role]), [['Agent Name', 'ref', 'associate', 'person'], ['Claim Number', 'text', '', 'identifier'], ['Program', 'ref', 'program', '']]);
  assert.deepEqual(m.core.map(c => c.core), ['auditor', 'date'], 'Date and Auditor are matched to the built-in fields, not duplicated');
  // the definition is what the form builder would save
  const d = r.definition;
  assert.deepEqual(d.detailFields.map(f => f.key), ['date_of_assessment', 'auditor', 'agent_name', 'claim_number', 'program']);
  assert.equal(d.personKey, 'agent_name'); assert.equal(d.identifierKey, 'claim_number'); assert.equal(d.passMark, 85);
  assert.equal(d.sections[0].icon, 'fa-clock'); assert.equal(d.sections[1].icon, 'fa-envelope');
  assert.equal(d.sections[0].items[1].critical, true); assert.equal(d.sections[0].items[0].weight, 2);
});

test('a plain list with headings and no header row: headings become sections, a missed-actions list becomes options', () => {
  const r = A([['Quality Checklist'], ['TIMEFRAMES'], ['Emails acknowledged within a day'], ['Follow-ups completed on time'], [],
    ['COMMUNICATION'], ['Correct template used'], ['Customer addressed by name'], ['Tone professional'], [],
    ['Missed actions'], ['No acknowledgement'], ['Wrong template'], ['Late follow-up']]);
  assert.ok(r.definition, r.error);
  assert.deepEqual(r.model.sections.map(s => [s.title, s.items.length]), [['TIMEFRAMES', 2], ['COMMUNICATION', 3]], 'the title line is not a criterion');
  assert.deepEqual(r.model.missed, ['No acknowledgement', 'Wrong template', 'Late follow-up']);
  assert.deepEqual(r.definition.missedActions.options, r.model.missed);
  assert.equal(r.model.name, 'Quality Checklist');
  assert.ok(!r.model.sections.some(s => s.items.some(i => /missed|wrong template/i.test(i.title))), 'the missed-action lines are not criteria');
});

test('a printed form: Yes / No / N/A columns give N/A answers, a Comments column gives a comment box per criterion, totals are left out', () => {
  const r = A([['Policy Service Audit'], ['Policy No:', '', 'Adviser:', '', 'Audit date:', ''], ['#', 'Audit point', 'Yes', 'No', 'N/A', 'Comments'],
    ['A. Accuracy', '', '', '', '', ''], ['1', 'Client details correct', '', '', '', ''], ['2', 'Premium calculated correctly', '', '', '', ''],
    ['B. Compliance', '', '', '', '', ''], ['3', 'Disclosure given', '', '', '', ''], ['Total score', '', '', '', '', '']]);
  assert.ok(r.definition, r.error);
  assert.deepEqual(r.model.sections.map(s => [s.title, s.items.length]), [['A. Accuracy', 2], ['B. Compliance', 1]]);
  assert.ok(r.model.sections.every(s => s.items.every(i => i.mode === 'compliance' && i.na === true)));
  assert.equal(r.definition.commentMode, 'criteria');
  assert.deepEqual(r.model.fields.map(f => [f.label, f.ref || f.type, f.role]), [['Policy No', 'text', 'identifier'], ['Adviser', 'adviser', 'person']]);
  assert.ok(!JSON.stringify(r.model.sections).includes('Total score'));
});

test('answer types come from the file: points → number score, Pass/Fail, Yes/No, 0-5 ranges; a weight column weights Yes/No criteria', () => {
  const r = A([['Question', 'Max points', 'Answer type'], ['Greeting', '5', '0-5'], ['Needs identified', '10', 'Score'], ['Compliance statement read', '', 'Yes/No'], ['Call closed properly', '', 'Pass/Fail'], ['Verified ID', '3', '']]);
  const it = r.model.sections[0].items;
  assert.deepEqual(it.map(i => [i.mode, i.weight]), [['score', 5], ['score', 10], ['compliance', undefined], ['passfail', undefined], ['score', 3]]);
  assert.deepEqual(r.definition.sections[0].items.map(i => i.mode), ['score', 'score', 'compliance', 'passfail', 'score']);
  assert.equal(A([['Criteria', 'Result'], ['One', 'Pass / Fail'], ['Two', 'N/A']]).model.sections[0].items[1].na, true);
  // "3 business days" is a criterion, not numbering
  assert.equal(A([['Criteria'], ['3 business days follow-up completed'], ['2. Second']]).model.sections[0].items[0].title, '3 business days follow-up completed');
});

test('nothing usable: an empty file says so, unclear layouts are flagged, and a form with no criteria is never produced', () => {
  assert.equal(A([]).definition, null); assert.match(A([]).error, /no readable content/);
  assert.equal(A([[], ['', '']]).definition, null);
  const odd = A([['hello'], [], ['x']]);
  assert.ok(odd.model.report.some(x => x.level === 'warn' && /not recognised clearly/.test(x.text)), 'the system does not pretend to be sure');
  const none = A(TABLE, { options: { sections: { s1: { include: false }, s2: { include: false } } } });
  assert.equal(none.definition, null); assert.match(none.error, /at least one scored criterion/);
});

test('manual corrections win: header row, column roles, names, types, roles, excluded fields / sections, pass mark, answer type, comments', () => {
  const grid = [['Auditor:', '', 'Date:', ''], ['Agent:', '', 'Policy No:', ''], ['Area', 'Check', 'Notes', 'Pts'], ['Timeframes', 'Replied', 'x', '5'], ['Timeframes', 'Followed up', '', '4'], ['Tone', 'Polite', '', '3']];
  const auto = A(grid);
  assert.deepEqual(auto.model.layout.columns, { section: 0, criterion: 1, comments: 2 }); assert.equal(auto.definition.commentMode, 'criteria');
  const [k0, k1] = auto.model.fields.map(f => f.key);
  const r = A(grid, { options: { columns: { guide: 2, weight: 3, comments: -1 }, name: ' My   Form ', passMark: 90, defaultMode: 'passfail', commentMode: 'both',
    fields: { [k0]: { label: 'Handler', type: 'text' }, [k1]: { include: false } }, sections: { s2: { include: false }, s1: { title: 'Speed' } } } });
  assert.ok(r.definition, r.error);
  assert.equal(r.model.name, 'My Form'); assert.equal(r.definition.passMark, 90); assert.equal(r.definition.commentMode, 'both');
  assert.deepEqual(r.model.layout.columns, { section: 0, criterion: 1, guide: 2, weight: 3 });
  assert.deepEqual(r.definition.sections.map(s => [s.title, s.items.map(i => [i.mode, i.weight, i.guide])]), [['Speed', [['passfail', 5, 'x'], ['passfail', 4, '']]]]);
  assert.deepEqual(r.definition.detailFields.map(f => f.key), ['date_of_assessment', 'auditor', 'agent'], 'the excluded field is gone');
  assert.equal(r.definition.detailFields[2].label, 'Handler'); assert.equal(r.definition.personKey, 'agent'); assert.equal(r.definition.identifierKey, '');
  // no header row / a different header row
  assert.deepEqual(A(grid, { options: { headerRow: -1, columns: { criterion: 1 } } }).model.sections.map(s => s.items.length), [4], 'without a header the sheet’s own lines (title lines excluded) are read');
  assert.equal(A(grid, { options: { headerRow: 99 } }).model.layout.headerRow, -1, 'a header row outside the file is ignored');
  // a person / reference choice must name a live, suitable field; a field type change brings its own list or options
  const t = A(TABLE, { options: { personKey: 'nope', identifierKey: 'claim_number', fields: { program: { type: 'select' }, claim_number: { type: 'ref', ref: 'list_zz9y8x7w' } } }, customLists: ['list_zz9y8x7w'] });
  assert.equal(t.definition.personKey, 'person_audited', 'an invalid person falls back to the standard Person Audited field');
  assert.deepEqual(t.definition.detailFields.find(f => f.key === 'program').options, ['Option 1', 'Option 2']);
  assert.equal(t.definition.detailFields.find(f => f.key === 'claim_number').ref, 'list_zz9y8x7w');
});

test('fitted to the system: long sections are split, limits are enforced and reported, junk options are ignored', () => {
  const big = [['Criteria']]; for (let i = 1; i <= 130; i++) big.push(['Check number ' + i]);
  const r = A(big); assert.ok(r.definition, r.error);
  assert.deepEqual(r.model.sections.map(s => s.items.length), [60, 60, 10]); assert.match(r.model.sections[1].title, /\(2\)$/);
  const huge = [['Criteria']]; for (let i = 1; i <= 260; i++) huge.push(['Item ' + i]);
  const h = A(huge); assert.equal(h.model.sections.reduce((a, s) => a + s.items.length, 0), 200);
  assert.ok(h.model.report.some(x => x.level === 'warn' && /200 criteria/.test(x.text)));
  const wide = A([['Criteria', 'Weight'], ['x'.repeat(600), '99999'], ['ok', '-4']]);
  assert.ok(wide.definition, wide.error); assert.ok(wide.definition.sections[0].items[0].title.length <= 250);
  assert.ok(wide.definition.sections[0].items.every(i => i.weight === undefined || (i.weight >= 0 && i.weight <= 1000)), 'weights outside 0–1000 are not used');
  assert.equal(I.cleanGrid(Array.from({ length: 900 }, () => Array(70).fill('a'.repeat(900)))).length, 600);
  assert.equal(I.cleanGrid([Array(70).fill('a'.repeat(900))])[0].length, 40); assert.equal(I.cleanGrid([['a'.repeat(900)]])[0][0].length, 400);
});

test('route: only an administrator can analyse, nothing is saved by analysing, and the result is what gets created', async () => {
  const body = { grid: TABLE, fileName: 'claims.xlsx', sheetName: 'Form' };
  for (const who of ['auditor', 'sub']) assert.equal((await call(who, 'POST', { query: { import: '1' }, body })).code, 403, who);
  assert.equal((await call('admin', 'POST', { query: { import: '1' }, body: { fileName: 'x' } })).code, 400);
  const before = (await F.loadForms({ fresh: true })).length;
  const a = await call('admin', 'POST', { query: { import: '1' }, body });
  assert.equal(a.code, 200, JSON.stringify(a.body)); assert.ok(a.body.definition && a.body.model);
  assert.equal((await F.loadForms({ fresh: true })).length, before, 'analysing creates nothing');
  // the manual route: options travel with the request
  const b = await call('admin', 'POST', { query: { import: '1' }, body: { ...body, options: { name: 'Claims Review', passMark: 92 } } });
  assert.equal(b.body.definition.passMark, 92);
  // creating = the normal POST with the definition the analysis returned
  const made = await call('admin', 'POST', { body: { name: b.body.model.name, definition: b.body.definition, imported_from: 'claims.xlsx' } });
  assert.equal(made.code, 200, JSON.stringify(made.body));
  const f = made.body.form;
  assert.equal(f.name, 'Claims Review'); assert.equal(f.definition.passMark, 92);
  assert.deepEqual(f.definition.sections.map(s => s.title), ['Timeframes', 'Communication']);
  assert.deepEqual(f.definition.detailFields.map(x => x.key), ['date_of_assessment', 'auditor', 'agent_name', 'claim_number', 'program']);
  assert.equal(f.definition.detailFields[0].core, true, 'date and auditor stay the form’s locked built-in fields');
  // …and the new form really works: an audit can be saved on it
  const rec = await call('admin', 'POST', { query: { records: '1', form: f.id }, body: { fields: { date_of_assessment: '2026-10-10', auditor: 'Ann', agent_name: 'Juan Dela Cruz', claim_number: 'C-1' },
    answers: Object.fromEntries(f.definition.sections.flatMap(s => s.items).map(i => [i.id, '1'])) } });
  assert.equal(rec.code, 200, JSON.stringify(rec.body)); assert.equal(Number(rec.body.record.Score ?? rec.body.record.score), 100);
  // the same name twice is refused with the usual message (the wizard shows it)
  const dup = await call('admin', 'POST', { body: { name: 'Claims Review', definition: b.body.definition } });
  assert.equal(dup.code, 409);
});

test('the activity log: reading a file is not a change; creating the form records where it came from', async () => {
  const src = fs.readFileSync(path.join(here, '..', 'api', '_activity.js'), 'utf8');
  assert.ok(src.includes("if (method === 'POST' && query.import) return null;"), 'analysing a file is not logged');
  assert.ok(src.includes("'Created a form from a file'") && src.includes('imported_from'));
});

test('browser: the wizard turns a sheet or pasted text into a grid, and keeps every correction in options', () => {
  const grid = vm.createContext({});
  vm.runInContext(grab('const fbiClean =', '\nfunction fbImportFile') + '\nthis.clean = fbiClean; this.text = fbiGridFromText;', grid);
  const T = JSON.parse(JSON.stringify(grid.text('Policy No:\tAuditor:\r\nTIMEFRAMES\nSection | Criteria | Weight\nplain line  ')));
  assert.deepEqual(T, [['Policy No:', 'Auditor:'], ['TIMEFRAMES'], ['Section', 'Criteria', 'Weight'], ['plain line']], 'tabs (a Word table), pipes and plain lines');
  const big = JSON.parse(JSON.stringify(grid.clean(Array.from({ length: 700 }, () => Array(50).fill(' x ')))));
  assert.equal(big.length, 600); assert.equal(big[0].length, 40); assert.equal(big[0][0], 'x');
  // corrections
  const calls = [], el = { innerHTML: '' };
  const ctx = vm.createContext({ fbImp: { options: {}, res: { model: { layout: { columns: { section: 0, criterion: 1 } }, personKey: 'p', identifierKey: '', fields: [{ key: 'p', role: 'person', type: 'text', label: 'P', include: true }, { key: 'c', role: '', type: 'text', label: 'C', include: true }], sections: [{ id: 's1', include: true, items: [], title: 'S', icon: 'fa-x' }] } } },
    fbImportQueue: full => calls.push(full ? 'full' : 'quiet'), fbiEl: () => el, fbiFieldsHtml: () => 'F', fbiSectionsHtml: () => 'S' });
  vm.runInContext(grab('function fbiSet(', '\nasync function fbImportCreate'), ctx);
  vm.runInContext("fbiSet('name', 'X'); fbiSet('passMark', undefined); fbiSet('defaultMode', 'passfail')", ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.fbImp.options)), { name: 'X', defaultMode: 'passfail' }, 'undefined removes a correction');
  vm.runInContext('fbiHeader(3)', ctx); assert.equal(ctx.fbImp.options.headerRow, 3); assert.ok(!ctx.fbImp.options.columns, 'a new header row resets the column choices');
  vm.runInContext('fbiNoHeader()', ctx); assert.equal(ctx.fbImp.options.headerRow, -1);
  vm.runInContext('fbiAutoLayout()', ctx); assert.ok(!('headerRow' in ctx.fbImp.options));
  // choosing a role for a column releases the column's previous role
  vm.runInContext("fbiRole(1, 'guide')", ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.fbImp.options.columns)), { criterion: -1, guide: 1 }, 'only what the user changed is sent; the other roles stay automatic');
  vm.runInContext("fbiRole(0, '')", ctx); assert.equal(ctx.fbImp.options.columns.section, -1);
  // a field has one role; picking a new person releases the old one
  vm.runInContext("fbiFieldRole('c', 'person')", ctx);
  assert.deepEqual([ctx.fbImp.options.personKey, ctx.fbImp.options.identifierKey], ['c', '']); assert.deepEqual(ctx.fbImp.res.model.fields.map(f => f.role), ['', 'person']);
  vm.runInContext("fbiFieldRole('c', 'identifier')", ctx); assert.deepEqual([ctx.fbImp.options.personKey, ctx.fbImp.options.identifierKey], ['', 'c']);
  vm.runInContext("fbiField('c', 'type', 'ref'); fbiField('c', 'label', 'New', true); fbiSection('s1', 'include', false); fbiSection('s1', 'title', 'T', true)", ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.fbImp.options.fields.c)), { type: 'ref', ref: 'associate', label: 'New' });
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.fbImp.options.sections.s1)), { include: false, title: 'T' });
  assert.ok(calls.includes('full') && calls.includes('quiet'), 'layout changes re-read fully; typing re-reads quietly');
});

test('browser: the page offers the import only to administrators, never saves by analysing, and creates through the normal route', () => {
  const list = grab('function fbShowList()', '\nfunction fbNewFormModal');
  assert.ok(list.includes("isSubAdminUI() ? '' :") && list.indexOf('fbImportOpen()') > list.indexOf("isSubAdminUI() ? '' :"), 'the button sits behind the same check as New Form');
  const wiz = grab('function fbImportOpen()', '\nfunction fbDelete');
  assert.ok(wiz.includes("api('/api/forms?import=1', { method:'POST'") && wiz.includes("imported_from"));
  assert.equal((wiz.match(/api\('\/api\/forms'/g) || []).length, 1, 'the form is created by exactly one normal POST');
  assert.ok(wiz.includes('await ensureXlsx();') && wiz.includes('Paste text') && wiz.includes('fbImportAnalyze(null, false)'));
  assert.ok(wiz.includes('Adjust manually') && wiz.includes('Create form automatically') && wiz.includes('fbOpenEditor(j.form.id)'));
  assert.equal(html.split('id="fbi-overlay"').length - 1 + html.split("ov.id = 'fbi-overlay'").length - 1, 1, 'one overlay');
});
