/** Dashboard data — the admin chooses WHICH statistics a dashboard shows (any number) and as which chart. */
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
const S = await imp('stats.js');
const stats = S.default;
const forms = (await imp('forms.js')).default;
const audits = (await imp('audits.js')).default;

let tokens;
beforeEach(async () => {
  fake.reset(); sheets.resetCaches();
  await sheets.ensureSchema(); await F.ensureBuiltinForms();
  const mk = async (id, role, linked = '') => auth.createToken(await sheets.appendRow('Users', { id: 'u-' + id, username: id, role, status: 'approved', linked_name: linked }));
  tokens = { admin: await mk('admin', 'admin'), auditor: await mk('aud', 'auditor'), l1: await mk('juan', 'viewer_l1', 'Juan Dela Cruz') };
});

async function call(handler, who, method, { query = {}, body } = {}) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  await handler({ method, query, body, headers: { 'x-session-token': tokens[who] } }, res);
  await new Promise(r => setTimeout(r, 2));   // ids are millisecond-based
  return res;
}
const getData = who => call(stats, who, 'GET', { query: { dashboard_data: '1' } });
const putData = (who, data) => call(stats, who, 'PUT', { query: { dashboard_data: '1' }, body: { data } });
const formOf = id => F.getForm(id, { includeArchived: true });
const ids = list => list.map(s => s.id);

// a custom form with a drop-down "Department" so there is a category field beyond the built-in ones
async function deptForm(name = 'Claims Review') {
  const def = F.starterDefinition();
  def.detailFields.push({ key: 'department', label: 'Department', type: 'select', required: false, options: ['Claims', 'Sales'] });
  const r = await call(forms, 'admin', 'POST', { body: { name, definition: def } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  return r.body.form;
}
const postRec = (formId, answers, fields) => call(forms, 'admin', 'POST', { query: { records: '1', form: formId }, body: { fields: { date_of_assessment: '2026-10-10', auditor: 'Ann', reference_no: 'R-' + Math.random().toString(36).slice(2, 6), person_audited: 'Juan Dela Cruz', ...fields }, answers, comments: 'ok', missedActions: 'None' } });
const psaAudit = (program, score, over = {}) => call(audits, 'auditor', 'POST', { body: { policyNumber: 'P-' + Math.random().toString(36).slice(2, 7), program, caseType: 'Renewal', policyServiceAssociate: 'Someone Else', dateOfAssessment: '2026-10-01', auditor: 'Ann', insurer: 'Acme', score, missedActions: 'None', ...over } });

test('what a dashboard can show depends on the form: only the data it really has', async () => {
  const psa = ids(S.dataSourcesFor(await formOf('psa')));
  const KPIS = ['kpi:total', 'kpi:avg', 'kpi:pass', 'kpi:failed'];
  assert.deepEqual(psa, [...KPIS, 'scores', 'trend', 'missed', 'sections', 'criteria', 'person', 'result', 'field:program', 'field:case_type', 'field:auditor', 'field:insurer']);
  assert.equal(S.dataSourcesFor(await formOf('psa')).find(s => s.id === 'scores').label, 'Section score cards');
  assert.match(S.dataSourcesFor(await formOf('psa')).find(s => s.id === 'scores').hint, /Timeframes/);
  assert.ok(S.dataSourcesFor(await formOf('psa')).filter(s => s.card).every(s => s.charts.length === 0), 'number cards have no chart type');
  assert.equal(S.dataSourcesFor(await formOf('psa')).find(s => s.id === 'person').label, 'By Policy Service Associate');
  // Adviser has ONE section, so there are no "Sections" to chart, and its person is the adviser
  const adv = ids(S.dataSourcesFor(await formOf('adviser')));
  assert.deepEqual(adv, [...KPIS, 'scores', 'trend', 'missed', 'criteria', 'person', 'result', 'field:auditor']);
  assert.equal(S.dataSourcesFor(await formOf('adviser')).find(s => s.id === 'scores').label, 'Criteria score cards');
  // a Form Builder form: its own drop-down becomes data too; the person and the date never do
  const f = await deptForm();
  const mine = ids(S.dataSourcesFor(f));
  assert.ok(mine.includes('field:department') && mine.includes('field:auditor'));
  assert.ok(!mine.some(i => i === 'field:person_audited' || i === 'field:date_of_assessment'));
  // Missed Actions switched off on a form → not offered
  const def = JSON.parse(JSON.stringify(f.definition)); def.missedActions = { enabled: false, options: [] };
  assert.ok(!ids(S.dataSourcesFor({ ...f, definition: def })).includes('missed'));
});

test('a saved choice is cleaned: known data only, no duplicates, the arranged order kept, a valid chart type', async () => {
  const psa = await formOf('psa'), adv = await formOf('adviser');
  const map = new Map([['psa', psa], ['adviser', adv]]);
  const d = S.sanitizeDashboardData({
    all: [{ src: 'result', chart: 'pie' }, { src: 'trend', chart: 'radar' }, { src: 'trend', chart: 'bar' }, { src: 'nope', chart: 'bar' }, { src: 'field:program', chart: 'bar' }, { src: 'kpi:avg', chart: 'pie' }, { src: 'scores' }],
    forms: { psa: [{ src: 'field:program', chart: 'doughnut' }, { src: 'sections', chart: 'bar' }, { src: 'field:ghost', chart: 'bar' }], adviser: [{ src: 'sections', chart: 'bar' }], gone: [{ src: 'trend', chart: 'bar' }] }
  }, map);
  // "all" is general data only (a Program field only exists on some forms), in display order; a chart the data cannot use → its default
  assert.deepEqual(d.all, [{ src: 'result', chart: 'pie' }, { src: 'trend', chart: 'area' }, { src: 'kpi:avg' }, { src: 'scores' }], 'the order the admin arranged is kept; cards carry no chart type');
  assert.equal(d.v, 2);
  assert.deepEqual(d.forms.psa, [{ src: 'field:program', chart: 'doughnut' }, { src: 'sections', chart: 'bar' }]);
  assert.deepEqual(d.forms.adviser, [], 'Adviser has no sections — an empty choice is kept (it means "show nothing")');
  assert.ok(!('gone' in d.forms), 'a form that does not exist is dropped');
  // an empty list is a real choice; a missing / invalid one means "no choice made"
  assert.deepEqual(S.sanitizeDashboardData({ all: [] }, map).all, []);
  assert.ok(!('all' in S.sanitizeDashboardData({ all: null, forms: 5 }, map)));
  assert.deepEqual(S.sanitizeDashboardData(null), { v: 2, forms: {} });
  // chart defaults per data kind
  assert.deepEqual(S.sanitizeDashboardData({ all: [{ src: 'criteria', chart: 'x' }, { src: 'missed', chart: 'x' }, { src: 'person', chart: 'x' }] }).all.map(e => e.chart), ['hbar', 'pie', 'bar'], 'criteria, missed, person — each falls back to its own default, in the order given');
});

test('dashboard data: everyone can read the choice, only admins see the catalog and change it', async () => {
  assert.deepEqual((await getData('l1')).body.data, { v: 2, forms: {} }, 'nothing saved = original layout for everyone');
  assert.ok(!('catalog' in (await getData('l1')).body), 'a normal account does not get the admin catalog');
  const adm = (await getData('admin')).body;
  assert.ok(adm.catalog.all.length === 11 && ids(adm.catalog.psa).includes('field:program') && ids(adm.catalog.adviser).includes('criteria'));
  for (const who of ['auditor', 'l1']) assert.equal((await putData(who, { all: [] })).code, 403, who);
  assert.equal((await call(stats, 'admin', 'PUT', { query: { dashboard_data: '1' }, body: {} })).code, 400);
  const saved = await putData('admin', { all: [{ src: 'missed', chart: 'bar' }, { src: 'trend', chart: 'line' }], forms: { psa: [{ src: 'field:program', chart: 'pie' }, { src: 'criteria', chart: 'hbar' }] } });
  assert.equal(saved.code, 200, JSON.stringify(saved.body));
  const back = (await getData('l1')).body.data;
  assert.deepEqual(back.all, [{ src: 'missed', chart: 'bar' }, { src: 'trend', chart: 'line' }], 'saved order = arranged order');
  assert.deepEqual(back.forms.psa, [{ src: 'field:program', chart: 'pie' }, { src: 'criteria', chart: 'hbar' }]);
  // saving again replaces everything; leaving "all" out returns to the original layout
  await putData('admin', { forms: { adviser: [{ src: 'result', chart: 'doughnut' }] } });
  const again = (await getData('l1')).body.data;
  assert.ok(!('all' in again)); assert.deepEqual(Object.keys(again.forms), ['adviser']);
  const log = (await sheets.readTable('ActivityLog', { fresh: true })).filter(r => r.action === 'Changed what the Dashboard shows');
  assert.equal(log.length, 2); assert.equal(log[0].username, 'admin');
});

test('dashboard numbers: average result per criterion and per category field, for built-in and Form Builder forms', async () => {
  // Form Builder form: two criteria, two departments, two auditors
  const f = await deptForm();
  assert.equal((await postRec(f.id, { i1: '1', i2: '0' }, { department: 'Claims', auditor: 'Ann' })).code, 200);
  assert.equal((await postRec(f.id, { i1: '1', i2: '1' }, { department: 'Sales', auditor: 'Bob' })).code, 200);
  assert.equal((await postRec(f.id, { i1: '0', i2: '1' }, { department: 'Claims', auditor: 'Ann' })).code, 200);
  const st = (await call(stats, 'admin', 'GET', { query: { type: f.id } })).body;
  assert.equal(st.status, 'success');
  assert.deepEqual(st.dash.criteria.map(c => [c.label, c.avg, c.count]), [['Criterion 1', 66.666667, 3], ['Criterion 2', 66.666667, 3]]);
  const dept = st.dash.fields.department;
  assert.equal(dept.label, 'Department');
  assert.deepEqual(dept.values.map(v => [v.name, v.avg_score, v.count]), [['Sales', 100, 1], ['Claims', 50, 2]], 'highest first; Claims = (50 + 50) / 2');
  assert.deepEqual(st.dash.fields.auditor.values.map(v => [v.name, v.count]), [['Bob', 1], ['Ann', 2]]);
  assert.ok(!('person_audited' in st.dash.fields), 'the person has its own "By person" data');
  // the built-in PSA form: Program / Case Type / Insurer / Auditor, with the dashboard's own filters applied
  await psaAudit('Scheme', 80); await psaAudit('Scheme', 60); await psaAudit('Retail', 100, { caseType: 'New Business' });
  const psa = (await call(stats, 'admin', 'GET', { query: { type: 'psa' } })).body;
  assert.deepEqual(psa.dash.fields.program.values.map(v => [v.name, v.avg_score, v.count]), [['Retail', 100, 1], ['Scheme', 70, 2]]);
  assert.deepEqual(psa.dash.fields.case_type.values.map(v => [v.name, v.count]).sort(), [['New Business', 1], ['Renewal', 2]]);
  assert.equal(psa.dash.criteria.length, 29, 'every PSA criterion, across all five sections');
  const filtered = (await call(stats, 'admin', 'GET', { query: { type: 'psa', program: 'Scheme' } })).body;
  assert.deepEqual(filtered.dash.fields.program.values.map(v => v.name), ['Scheme']);
  // a person's own dashboard carries it too
  assert.ok((await call(stats, 'admin', 'GET', { query: { type: 'adviser' } })).body.dash.criteria.length === 3);
});

/* ── the browser side, run for real in a VM (no browser needed for the selection logic) ── */
const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
const grab = (start, end) => { const i = html.indexOf(start); assert.ok(i > -1, start); return html.slice(i, html.indexOf(end, i)); };

test('browser: an admin choice for a form wins over the all-dashboards one, and none means the original layout', () => {
  const code = grab('// the admin\'s choice for one form\'s dashboard', '\nconst isBuiltinId');
  const ctx = vm.createContext({ dashData: { forms: {} } });
  vm.runInContext(code + '\nthis.pick = dashChoiceFor;', ctx);
  assert.equal(ctx.pick('psa'), null, 'nothing saved → original layout');
  ctx.dashData = { all: [{ src: 'trend', chart: 'area' }], forms: { psa: [{ src: 'result', chart: 'pie' }], adviser: [] } };
  vm.runInContext('dashData = this.dashData', ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.pick('psa'))), [{ src: 'result', chart: 'pie' }]);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.pick('adviser'))), [], 'an empty choice is respected (no charts), not replaced by the default');
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.pick('other'))), [{ src: 'trend', chart: 'area' }], 'a form without its own choice follows "all"');
});

test('browser: the cards are built only from data that exists, in the admin\'s order, with the chosen chart', () => {
  const code = grab('function dashExtraCards(', '// one generic chart');
  const ctx = vm.createContext({ brandHex: n => '#' + n });
  vm.runInContext(code + '\nthis.cards = dashExtraCards;', ctx);
  const json = {
    summary: { total_count: 10, pass_count: 7, fail_count: 3 },
    breakdown: { mode: 'section', list: [{ label: 'Timeframes', avg: 90, count: 5 }, { label: 'Tone', avg: 0, count: 0 }] },
    dash: { criteria: Array.from({ length: 12 }, (_, i) => ({ label: 'C' + i, avg: 50 + i, count: 4 })).concat([{ label: 'Never asked', avg: 0, count: 0 }]),
            fields: { program: { label: 'Program', values: [{ name: 'Scheme', avg_score: 70, count: 2 }, { name: 'Retail', avg_score: 100, count: 1 }] } } }
  };
  const choice = [{ src: 'field:program', chart: 'doughnut' }, { src: 'sections', chart: 'radar' }, { src: 'criteria', chart: 'hbar' }, { src: 'result', chart: 'pie' }, { src: 'field:ghost', chart: 'bar' }, { src: 'trend', chart: 'area' }];
  const out = JSON.parse(JSON.stringify(ctx.cards(json, new Map(choice.map(c => [c.src, c.chart])), choice)));
  assert.deepEqual(out.map(c => [c.title, c.kind]), [['By Program', 'doughnut'], ['Sections', 'radar'], ['Criteria', 'hbar'], ['Pass vs Fail', 'pie']], 'admin order; trend is drawn elsewhere; a field with no data is skipped');
  assert.deepEqual(out[1].labels, ['Timeframes'], 'a section nobody was scored on is left out');
  assert.equal(out[2].labels.length, 12); assert.ok(out[2].wide && out[2].height > 400, 'a long criteria list gets the full width and room');
  assert.deepEqual(out[3].values, [7, 3]); assert.equal(out[3].pct, false); assert.deepEqual(out[3].colors, ['#sage', '#E11D48']);
  assert.ok(out[0].pct === true && !out[0].wide);
  // a form with a single section has no "Sections"; nothing to show → no card at all
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.cards({ ...json, breakdown: { mode: 'item', list: [] } }, new Map(), [{ src: 'sections', chart: 'bar' }]))), []);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.cards({ summary: { total_count: 0 } }, new Map(), [{ src: 'result', chart: 'pie' }]))), [], 'no audits → no Pass vs Fail');
});

test('browser: the dashboard and the Settings card are wired to the choice', () => {
  for (const fn of ['loadDashData', 'dashExtraCards', 'drawDashChart', 'renderDataSettings', 'paintDataSettings', 'ddToggle', 'ddChart', 'ddMode', 'ddSave', 'ddAll', 'ddNone']) assert.match(html, new RegExp('function ' + fn + '\\('), fn);
  const dash = grab('async function switchDashboardTab(', '/* ── Selectable Dashboard data');
  assert.ok(dash.includes('loadDashData()') && dash.includes('await dashDataLoad') && dash.includes('dashChoiceFor(type)'));
  // the three original charts obey the choice: what was not chosen is left out, so its card is simply not drawn
  assert.ok(dash.includes("if(pick && !pick.has('trend'))") && dash.includes("if(pick && !pick.has('missed'))") && dash.includes("if(pick && !pick.has('person')) byList = [];"));
  assert.ok(dash.includes('pick.get(\'trend\')') && dash.includes('chartTypeFor(type, \'trend\')'), 'chosen chart type, else the Dashboard-charts one');
  assert.ok(dash.includes('extras.forEach') && dash.includes('dashExtraKeys.forEach(destroyChart)'), 'extra charts are drawn and cleaned up');
  assert.ok(html.includes('id="set-data-card"') && html.includes('renderDataSettings();') && html.includes('/api/stats?dashboard_data=1'));
  // the Settings page's bottom bar covers this card too (the lesson of the charts bug: no silent unsaved changes)
  assert.ok(grab('function settingsPaint()', '\nfunction setPreview').includes('ddDirty()'));
  const save = grab('async function settingsSave()', '\nfunction settingsDiscard');
  assert.ok(save.includes('ddDirty()') && save.includes('await ddSave('));
  assert.ok(grab('function settingsDiscard()', '\nfunction settingsReset').includes('ddDraft = null') && html.includes('function settingsRevertPreview(){ setDraft = null; chartDraft = null; ddDraft = null;'));
  // a saved choice is used by the admin's own Dashboard at once
  assert.ok(grab('async function ddSave(', '\nasync function settingsSave').includes('dashData = {'));
});

test('number cards are selectable too: unticking everything leaves nothing behind, and old choices keep their cards', async () => {
  // a choice saved with cards and no charts is kept exactly (cards need no chart type)
  const saved = await putData('admin', { forms: { psa: [{ src: 'kpi:total' }, { src: 'kpi:pass', chart: 'bar' }, { src: 'scores' }] } });
  assert.deepEqual((await getData('l1')).body.data.forms.psa, [{ src: 'kpi:total' }, { src: 'kpi:pass' }, { src: 'scores' }]);
  assert.equal(saved.body.data.v, 2);
  // "Clear" = an empty list, and that is respected as "show nothing"
  await putData('admin', { all: [], forms: { adviser: [] } });
  const none = (await getData('l1')).body.data;
  assert.deepEqual([none.all, none.forms.adviser], [[], []]);
  // a choice saved BEFORE the cards could be ticked (no `v`) had them always on — reading it keeps them on
  await sheets.updateRow('AppSettings', (await sheets.readTable('AppSettings', { fresh: true })).find(r => r.key === 'dashboard_data').id,
    { value: JSON.stringify({ all: [{ src: 'trend', chart: 'bar' }], forms: { psa: [], adviser: [{ src: 'result', chart: 'pie' }] } }) });
  const old = (await getData('l1')).body.data;
  const withCards = ['kpi:total', 'kpi:avg', 'kpi:pass', 'kpi:failed', 'scores'];
  assert.deepEqual(old.all.map(e => e.src), ['trend', ...withCards], 'the chart that was chosen keeps its place; the cards are added after it');
  assert.deepEqual(old.forms.psa.map(e => e.src), withCards, 'an empty old list still showed the cards');
  assert.deepEqual(old.forms.adviser.map(e => e.src), ['result', ...withCards]);
  assert.equal(old.all.find(e => e.src === 'trend').chart, 'bar', 'the chart type that was chosen is kept');
});

test('browser: the number cards obey the selection, and the Settings card offers them without a chart type', () => {
  const dash = grab('async function switchDashboardTab(', '/* ── Selectable Dashboard data');
  assert.ok(dash.includes("const shownCard = id => { const c = dashChoiceFor(type); return !c || c.some(e => e.src === id); };"));
  for (const id of ['kpi:total', 'kpi:avg', 'kpi:pass', 'kpi:failed']) assert.ok(dash.includes(`['${id}', summaryCard(`), id);
  assert.ok(dash.includes("cardList.length && shownCard('scores')"), 'the row of score cards obeys the selection');
  assert.ok(dash.includes('dashChoiceFor(type)\n    ? `<div class="grid gap-3 mb-5"') && dash.includes('grid grid-cols-2 md:grid-cols-4 gap-3 mb-5'), 'original markup is kept when nothing is chosen');
  // a selection of only cards is not "no chart data", and an empty one says so
  assert.ok(dash.includes("[...pick.keys()].some(k => !k.startsWith('kpi:') && k !== 'scores')") && dash.includes('Nothing is selected for this dashboard.'));
  // settings: cards in their own group with a checkbox only; select-all / start / toggle treat them without a chart
  assert.ok(html.includes("group('Number cards', cat.filter(c => c.card))") && html.includes("cur && !c.card ?"));
  assert.ok(html.includes("DEFAULT_DATA = ['kpi:total', 'kpi:avg', 'kpi:pass', 'kpi:failed', 'scores', 'trend', 'missed', 'person']"));
  assert.ok(grab('function ddToggle(', '\nfunction ddChart').includes('c.card ? { src:id }'));
  assert.ok(grab('function ddAll(', '\nfunction ddNone').includes('c.card ? { src:c.id }'));
  // Select all then Clear is what an admin does in the UI: run those two functions for real
  const ctx = vm.createContext({ ddDraft: { forms: {} }, ddScope: 'all', clone: o => JSON.parse(JSON.stringify(o)), paintDataSettings() {}, dashCatalog: { all: [
    { id: 'kpi:total', card: true, charts: [], def: '' }, { id: 'scores', card: true, charts: [], def: '' }, { id: 'trend', charts: ['area', 'line'], def: 'area' }] } });
  vm.runInContext([grab('const ddCatalog =', '\nfunction ddSetList'), grab('function ddSetList(', '\n// where "Choose'), grab('function ddAll(', '\nasync function ddSave'), grab('function ddToggle(', '\nfunction ddChart')].join('\n'), ctx);
  vm.runInContext('ddAll()', ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.ddDraft.all)), [{ src: 'kpi:total' }, { src: 'scores' }, { src: 'trend', chart: 'area' }], 'Select all: every card and chart, each chart with its default type');
  vm.runInContext("ddToggle('trend', false); ddToggle('kpi:total', false)", ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.ddDraft.all)), [{ src: 'scores' }], 'a card can be unticked on its own');
  vm.runInContext('ddNone()', ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.ddDraft.all)), [], 'Clear: nothing left');
  vm.runInContext("ddToggle('trend', true); ddToggle('kpi:total', true)", ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(ctx.ddDraft.all)), [{ src: 'trend', chart: 'area' }, { src: 'kpi:total' }], 'a newly ticked item goes to the end — the admin arranges it from there');
});

/* ── arranging: the admin decides where each item sits ── */
test('arrange: rows move by drag or arrow within their own group, never across, and stop at the ends', () => {
  const ctx = vm.createContext({ ddDraft: { forms: {}, all: [{ src: 'kpi:total' }, { src: 'trend', chart: 'area' }, { src: 'scores' }, { src: 'missed', chart: 'pie' }, { src: 'result', chart: 'doughnut' }] }, ddScope: 'all',
    clone: o => JSON.parse(JSON.stringify(o)), paintDataSettings() {}, dashCatalog: { all: [
      { id: 'kpi:total', card: true }, { id: 'scores', card: true }, { id: 'trend' }, { id: 'missed' }, { id: 'result' }] } });
  vm.runInContext([grab('const ddCatalog =', '\nfunction ddSetList'), grab('function ddSetList(', '\n// where "Choose'), grab('const ddIsCard', '\nfunction paintDataSettings'), grab('function ddReorder(', '\nfunction ddDragStart')].join('\n'), ctx);
  const order = () => JSON.parse(JSON.stringify(ctx.ddDraft.all)).map(e => e.src);
  vm.runInContext("ddMove('result', -1)", ctx);
  assert.deepEqual(order(), ['kpi:total', 'trend', 'scores', 'result', 'missed'], 'a chart swaps with the previous CHART, skipping the card in between');
  vm.runInContext("ddMove('result', -1); ddMove('result', -1)", ctx);
  assert.deepEqual(order(), ['kpi:total', 'result', 'scores', 'trend', 'missed'], 'at the top of its group it stays put');
  vm.runInContext("ddMove('missed', 1)", ctx);
  assert.deepEqual(order(), ['kpi:total', 'result', 'scores', 'trend', 'missed'], 'at the end it stays put');
  vm.runInContext("ddMove('kpi:total', 1)", ctx);
  assert.deepEqual(order(), ['scores', 'result', 'kpi:total', 'trend', 'missed'], 'number cards move among number cards');
  // dragging: onto another chart puts it there (before when moving up, after when moving down); onto a card does nothing
  vm.runInContext("ddReorder('missed', 'result')", ctx);
  assert.deepEqual(order(), ['scores', 'missed', 'result', 'kpi:total', 'trend'], 'dragged up: lands before the target');
  vm.runInContext("ddReorder('missed', 'trend')", ctx);
  assert.deepEqual(order(), ['scores', 'result', 'kpi:total', 'trend', 'missed'], 'dragged down: lands after the target');
  vm.runInContext("ddReorder('trend', 'scores'); ddReorder('trend', 'trend'); ddReorder('nope', 'trend')", ctx);
  assert.deepEqual(order(), ['scores', 'result', 'kpi:total', 'trend', 'missed'], 'across groups, onto itself, or unknown → nothing changes');
});

test('arrange: the dashboard places the charts in the arranged order, two to a row, and fills a lone row', () => {
  const mk = () => { const card = { style: {} }; return { card, canvas: { closest: () => card } }; };
  const els = { 'chart-trend': mk(), 'chart-missed': mk(), 'chart-by': mk(), 'chart-x-0': mk(), 'chart-x-1': mk() };
  const ctx = vm.createContext({ document: { getElementById: id => (els[id] ? els[id].canvas : null) } });
  vm.runInContext(grab('function arrangeDashCards(', '\n/* ── Selectable Dashboard data') + '\nthis.go = arrangeDashCards;', ctx);
  const extras = [{ src: 'field:program', wide: false }, { src: 'criteria', wide: true }];
  const st = id => JSON.parse(JSON.stringify(els[id].card.style));
  // by-person first (wide by nature), then trend + missed side by side, then Program (half) followed by Criteria (wide)
  ctx.go([{ src: 'person' }, { src: 'trend' }, { src: 'missed' }, { src: 'field:program' }, { src: 'criteria' }], extras);
  assert.deepEqual(st('chart-by'), { order: 0, gridColumn: '1 / -1' });
  assert.deepEqual(st('chart-trend'), { order: 1, gridColumn: 'auto' }); assert.deepEqual(st('chart-missed'), { order: 2, gridColumn: 'auto' });
  assert.deepEqual(st('chart-x-0'), { order: 3, gridColumn: '1 / -1' }, 'a half chart followed by a wide one would sit alone → it takes the full row');
  assert.deepEqual(st('chart-x-1'), { order: 4, gridColumn: '1 / -1' });
  // reversed, with the last half chart alone at the end
  for (const e of Object.values(els)) e.card.style = {};
  ctx.go([{ src: 'criteria' }, { src: 'missed' }, { src: 'trend' }, { src: 'field:program' }], extras);
  assert.deepEqual([st('chart-x-1').order, st('chart-missed').order, st('chart-trend').order, st('chart-x-0').order], [0, 1, 2, 3]);
  assert.equal(st('chart-missed').gridColumn, 'auto'); assert.equal(st('chart-trend').gridColumn, 'auto'); assert.equal(st('chart-x-0').gridColumn, '1 / -1', 'the last one alone fills the row');
  // data that is not on the page (no records) is simply skipped, and a missing card does not break the rest
  for (const e of Object.values(els)) e.card.style = {};
  delete els['chart-trend']; delete els['chart-by'];
  ctx.go([{ src: 'trend' }, { src: 'missed' }, { src: 'person' }, { src: 'field:program' }], extras);
  assert.deepEqual([st('chart-missed').order, st('chart-x-0').order], [0, 1]); assert.equal(st('chart-missed').gridColumn, 'auto');
});

test('arrange: number cards follow the arranged order, and the Settings card shows the Arrange panel', () => {
  const dash = grab('async function switchDashboardTab(', '/* ── Arranged layout');
  assert.ok(dash.includes('.sort((a, b) => kpiRank(a[0]) - kpiRank(b[0]))') && dash.includes('const kpiRank = id =>'));
  assert.ok(dash.includes('if(pick) arrangeDashCards(choice, extras);'), 'the layout pass runs only for a chosen selection');
  assert.ok(dash.indexOf('if(pick) arrangeDashCards(choice, extras);') < dash.indexOf("charts.trend = new Chart"), 'arranged BEFORE the charts are drawn, so the trend chart measures its final width');
  for (const fn of ['ddArrangeHtml', 'ddMove', 'ddReorder', 'ddDragStart', 'ddDragOver', 'ddDrop', 'ddDragEnd']) assert.match(html, new RegExp('function ' + fn + '\\('), fn);
  assert.ok(html.includes('${ddArrangeHtml(list)}') && html.includes('draggable="true"') && html.includes('ondrop="ddDrop(event'));
  assert.ok(html.includes("onclick=\"ddMove('${esc(e.src)}',-1)\"") && html.includes("onclick=\"ddMove('${esc(e.src)}',1)\""), 'arrows for touch screens / keyboard');
});

/* ── Settings is arranged into sections: Login page · Appearance · Dashboard ── */
test('settings layout: related cards sit together in their own section, and the Save bar stays outside them all', () => {
  const at = m => { const i = html.indexOf(m); assert.ok(i > -1, m); return i; };
  const login = at('data-pane="login"'), appearance = at('data-pane="appearance"'), dashboard = at('data-pane="dashboard"'), bar = at('class="set-bar fixed');
  assert.ok(login < appearance && appearance < dashboard && dashboard < bar, 'sections in order, then the shared Save bar');
  const inside = (marker, from, to) => { const i = at(marker); assert.ok(i > from && i < to, marker + ' is in the wrong section'); };
  inside('Logo &amp; login picture', login, appearance); inside('<h3 class="font-display font-bold text-base text-navy">Login page</h3>', login, appearance);
  inside('<h3 class="font-display font-bold text-base text-navy">Appearance</h3>', appearance, dashboard);
  inside('id="set-charts-card"', dashboard, bar); inside('id="set-data-card"', dashboard, bar);
  assert.ok(at('id="set-charts-card"') < at('id="set-data-card"'), 'Dashboard charts stays above Dashboard data (the Dashboard data card refers to it as "above")');
  assert.ok(html.includes('role="tablist"') && html.includes('role="tabpanel"') && html.includes("onclick=\"setTabGo('${t.id}')\""));
  // each section's cards are rendered once and the existing behaviour is untouched
  for (const id of ['set-charts-card', 'set-data-card', 'set-sizes', 'set-presets', 'set-warn']) assert.equal(html.split(`id="${id}"`).length - 1, 1, id);
  assert.ok(grab('async function renderSettingsView(', '\n// refresh everything').includes('setTabGo(setTab);'), 'the section you were on is kept when the page redraws');
});

test('settings layout: the tabs show one section at a time, fall back safely, and flag unsaved changes', () => {
  const mkEl = () => { const set = new Set(); return { classList: { toggle: (c, on) => (on ? set.add(c) : set.delete(c)), has: c => set.has(c) }, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; }, dataset: {}, tabIndex: 0 }; };
  const tabs = ['login', 'appearance', 'dashboard'].map(id => Object.assign(mkEl(), { dataset: { tab: id } }));
  const panes = ['login', 'appearance', 'dashboard'].map(id => Object.assign(mkEl(), { dataset: { pane: id } }));
  const dots = Object.fromEntries(['login', 'appearance', 'dashboard'].map(id => [id, mkEl()]));
  const doc = { querySelectorAll: sel => (sel === '#set-tabs .set-tab' ? tabs : sel === '[data-pane]' ? panes : []), getElementById: id => (id === 'set-tabs' ? {} : id.startsWith('set-tab-dot-') ? dots[id.slice(12)] : null) };
  const ctx = vm.createContext({ document: doc, setDraft: { app_name: 'A', tagline: '', welcome_title: 'W', welcome_subtitle: '', theme: { primary: '#111' } }, brand: { app_name: 'A', tagline: '', welcome_title: 'W', welcome_subtitle: '', theme: { primary: '#111' } }, chartDirty: () => false, ddDirty: () => false });
  vm.runInContext(grab('const SETTINGS_TABS', '\nfunction settingsPaintTabs') + '\n' + grab('function settingsPaintTabs', '\n}\nasync function') .replace(/\n$/, '') + '\n}', ctx);
  const shown = () => panes.filter(p => !p.classList.has('hidden-force')).map(p => p.dataset.pane);
  vm.runInContext("setTabGo('appearance')", ctx);
  assert.deepEqual(shown(), ['appearance']); assert.equal(tabs[1].attrs['aria-selected'], 'true'); assert.equal(tabs[0].attrs['aria-selected'], 'false'); assert.ok(tabs[1].classList.has('on') && !tabs[0].classList.has('on'));
  vm.runInContext("setTabGo('nonsense')", ctx);
  assert.deepEqual(shown(), ['login'], 'an unknown section falls back to the first one');
  // dots: nothing unsaved → hidden; edit the login words → only Login shows a dot; theme → Appearance; charts / data → Dashboard
  vm.runInContext('settingsPaintTabs()', ctx);
  assert.ok(Object.values(dots).every(d => d.classList.has('hidden-force')));
  vm.runInContext("setDraft.tagline = 'New'; settingsPaintTabs()", ctx);
  assert.deepEqual(Object.entries(dots).filter(([, d]) => !d.classList.has('hidden-force')).map(([k]) => k), ['login']);
  vm.runInContext("setDraft.tagline = ''; setDraft.theme.primary = '#222'; ddDirty = () => true; settingsPaintTabs()", ctx);
  assert.deepEqual(Object.entries(dots).filter(([, d]) => !d.classList.has('hidden-force')).map(([k]) => k), ['appearance', 'dashboard']);
});

/* ── chart sizes: the admin decides how big each chart is ── */
test('chart sizes: a valid size is kept on charts only; anything else is dropped, and no size means Auto exactly as before', async () => {
  assert.deepEqual(S.CHART_SIZES, ['sm', 'md', 'lg', 'full']);
  const d = S.sanitizeDashboardData({ all: [
    { src: 'trend', chart: 'line', size: 'lg' }, { src: 'missed', chart: 'pie', size: 'huge' }, { src: 'person', chart: 'bar', size: 'FULL' },
    { src: 'result', chart: 'doughnut', size: 'sm' }, { src: 'kpi:total', size: 'full' }, { src: 'scores', size: 'md' }, { src: 'criteria', chart: 'hbar', size: 5 }
  ] });
  assert.deepEqual(d.all, [
    { src: 'trend', chart: 'line', size: 'lg' },
    { src: 'missed', chart: 'pie' },                    // unknown size → Auto (the key is absent, not empty)
    { src: 'person', chart: 'bar' },                    // sizes are case-sensitive
    { src: 'result', chart: 'doughnut', size: 'sm' },
    { src: 'kpi:total' }, { src: 'scores' },            // number cards never carry a size
    { src: 'criteria', chart: 'hbar' }
  ]);
  for (const e of d.all) if (!('size' in e)) assert.ok(!Object.keys(e).includes('size'));
  // a choice with no sizes is byte-for-byte what it was before this feature
  assert.equal(JSON.stringify(S.sanitizeDashboardData({ all: [{ src: 'trend', chart: 'bar' }, { src: 'kpi:avg' }] })), JSON.stringify({ v: 2, forms: {}, all: [{ src: 'trend', chart: 'bar' }, { src: 'kpi:avg' }] }));
  // a form's own list keeps sizes for what that form can show
  const f = S.sanitizeDashboardData({ forms: { psa: [{ src: 'field:program', chart: 'pie', size: 'md' }, { src: 'sections', chart: 'bar', size: 'full' }] } }, new Map([['psa', await formOf('psa')]]));
  assert.deepEqual(f.forms.psa, [{ src: 'field:program', chart: 'pie', size: 'md' }, { src: 'sections', chart: 'bar', size: 'full' }]);
});

test('chart sizes: saved by an admin, read by everyone, kept when the arrangement or chart type changes; others cannot change them', async () => {
  const choice = { all: [{ src: 'trend', chart: 'area', size: 'full' }, { src: 'kpi:total' }, { src: 'missed', chart: 'pie', size: 'sm' }], forms: { psa: [{ src: 'criteria', chart: 'hbar', size: 'lg' }, { src: 'result', chart: 'pie' }] } };
  for (const who of ['auditor', 'l1']) assert.equal((await putData(who, choice)).code, 403, who);
  assert.deepEqual((await getData('l1')).body.data, { v: 2, forms: {} }, 'a refused save changes nothing');
  const saved = await putData('admin', choice);
  assert.equal(saved.code, 200, JSON.stringify(saved.body));
  const back = (await getData('l1')).body.data;
  assert.deepEqual(back.all, choice.all); assert.deepEqual(back.forms.psa, choice.forms.psa);
  // re-saving what was read (the Settings page does exactly this) changes nothing
  await putData('admin', back);
  assert.deepEqual((await getData('l1')).body.data, back);
  // an old record saved before sizes existed still loads and simply has no size
  await sheets.updateRow('AppSettings', (await sheets.readTable('AppSettings', { fresh: true })).find(r => r.key === 'dashboard_data').id,
    { value: JSON.stringify({ v: 2, all: [{ src: 'trend', chart: 'bar' }], forms: {} }) });
  assert.deepEqual((await getData('l1')).body.data.all, [{ src: 'trend', chart: 'bar' }]);
});

test('chart sizes: an Operations Administrator saves sizes for its own forms only', async () => {
  const sub = auth.createToken(await sheets.appendRow('Users', { id: 'u-sub', username: 'sub', role: 'admin', status: 'approved', admin_level: 'sub',
    admin_access: JSON.stringify({ features: ['settings', 'dashboard'], all_forms: false, forms: ['adviser'], account_types: [], role_ids: [] }) }));
  await putData('admin', { all: [{ src: 'trend', chart: 'area', size: 'md' }], forms: { psa: [{ src: 'result', chart: 'pie', size: 'sm' }] } });
  const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  await stats({ method: 'PUT', query: { dashboard_data: '1' }, headers: { 'x-session-token': sub }, body: { data: { all: [], forms: { psa: [], adviser: [{ src: 'trend', chart: 'bar', size: 'full' }] } } } }, res);
  assert.equal(res.code, 200, JSON.stringify(res.body));
  const now = (await getData('admin')).body.data;
  assert.deepEqual(now.all, [{ src: 'trend', chart: 'area', size: 'md' }], 'the default is untouched');
  assert.deepEqual(now.forms.psa, [{ src: 'result', chart: 'pie', size: 'sm' }], 'another department is untouched');
  assert.deepEqual(now.forms.adviser, [{ src: 'trend', chart: 'bar', size: 'full' }]);
});

test('browser: the size picker changes only the chosen chart, keeps its type and place, and Auto removes it', () => {
  const ctx = vm.createContext({ ddDraft: { forms: {}, all: [{ src: 'kpi:total' }, { src: 'trend', chart: 'area' }, { src: 'missed', chart: 'pie' }] }, ddScope: 'all',
    clone: o => JSON.parse(JSON.stringify(o)), paintDataSettings() {}, dashCatalog: { all: [{ id: 'kpi:total', card: true }, { id: 'trend' }, { id: 'missed' }] } });
  vm.runInContext(grab('const DASH_SIZES', '\n// Puts the charts into rows') + '\n' + [grab('const ddCatalog =', '\nfunction ddSetList'), grab('function ddSetList(', '\n// where "Choose'), grab('const ddIsCard', '\nfunction paintDataSettings'), grab('function ddChart(', '\nfunction ddAll')].join('\n'), ctx);
  const all = () => JSON.parse(JSON.stringify(ctx.ddDraft.all));
  vm.runInContext("ddSize('trend', 'lg')", ctx);
  assert.deepEqual(all(), [{ src: 'kpi:total' }, { src: 'trend', chart: 'area', size: 'lg' }, { src: 'missed', chart: 'pie' }]);
  vm.runInContext("ddChart('trend', 'line')", ctx);
  assert.deepEqual(all()[1], { src: 'trend', chart: 'line', size: 'lg' }, 'changing the chart type keeps the size');
  vm.runInContext("ddSize('kpi:total', 'full'); ddSize('nope', 'sm'); ddSize('missed', 'enormous')", ctx);
  assert.deepEqual(all(), [{ src: 'kpi:total' }, { src: 'trend', chart: 'line', size: 'lg' }, { src: 'missed', chart: 'pie' }], 'number cards, unknown items and unknown sizes are ignored');
  vm.runInContext("ddSize('trend', '')", ctx);
  assert.deepEqual(all()[1], { src: 'trend', chart: 'line' }, 'Auto = no size stored, so an untouched choice is not seen as changed');
});

test('browser: sizes lay the charts out in rows of the right width, and Auto charts fill what is left', () => {
  const mk = () => { const vars = {}, cls = new Set(); const card = { style: { setProperty: (k, v) => { vars[k] = v; } }, classList: { add: c => cls.add(c) }, vars, cls }; return { card, canvas: { closest: () => card } }; };
  const els = { 'chart-trend': mk(), 'chart-missed': mk(), 'chart-by': mk(), 'chart-x-0': mk(), 'chart-x-1': mk() };
  const gridCls = new Set(['md:grid-cols-2']); const grid = { classList: { add: c => gridCls.add(c), remove: c => gridCls.delete(c) } };
  for (const e of Object.values(els)) e.card.parentElement = grid;
  const ctx = vm.createContext({ document: { getElementById: id => (els[id] ? els[id].canvas : null) } });
  vm.runInContext(grab('function arrangeDashCards(', '\n/* ── Selectable Dashboard data') + '\nthis.go = arrangeDashCards; this.SIZES = DASH_SIZES;', ctx);
  const extras = [{ src: 'field:program', wide: false }, { src: 'criteria', wide: true }];
  const at = id => ({ order: els[id].card.style.order, six: els[id].card.vars['--dspan'], two: els[id].card.vars['--dspan2'] });
  // small + small + small = one full row of thirds; then a medium (half) with an Auto chart that fills the other half
  ctx.go([{ src: 'trend', size: 'sm' }, { src: 'missed', size: 'sm' }, { src: 'person', size: 'sm' }, { src: 'field:program', size: 'md' }, { src: 'criteria' }], extras);
  assert.deepEqual([at('chart-trend').six, at('chart-missed').six, at('chart-by').six], [2, 2, 2]);
  assert.deepEqual(at('chart-x-0'), { order: 3, six: 3, two: 1 });
  assert.equal(at('chart-x-1').six, 6, 'Criteria is wide by nature: it takes its own full row');
  assert.ok(gridCls.has('dash-sized') && !gridCls.has('md:grid-cols-2'), 'the grid switches to the sized layout');
  assert.ok(els['chart-trend'].card.cls.has('dash-span'));
  // Large (⅔) + Small (⅓) fill a row exactly. An Auto chart (half a row) does not fit beside a Large one, so it starts the next row, where it
  // takes what the Small chart leaves (3 + 2 = 5 of 6 → the Auto chart stretches by one). A Large chart on its own is never stretched: its size was chosen.
  for (const e of Object.values(els)) { e.card.vars = {}; e.card.style = { setProperty: (k, v) => { e.card.vars[k] = v; } }; }
  ctx.go([{ src: 'trend', size: 'lg' }, { src: 'missed' }, { src: 'field:program', size: 'sm' }], extras);
  assert.deepEqual([at('chart-trend').six, at('chart-missed').six, at('chart-x-0').six], [4, 4, 2]);
  assert.deepEqual([at('chart-trend').two, at('chart-missed').two, at('chart-x-0').two], [2, 1, 1], 'tablet: two columns — large is a full row, auto/small are halves');
  for (const e of Object.values(els)) { e.card.vars = {}; e.card.style = { setProperty: (k, v) => { e.card.vars[k] = v; } }; }
  ctx.go([{ src: 'trend', size: 'lg' }, { src: 'field:program', size: 'sm' }], extras);
  assert.deepEqual([at('chart-trend').six, at('chart-x-0').six], [4, 2], 'Large + Small = one full row');
  // an Auto chart ending a row short stretches over the gap
  for (const e of Object.values(els)) { e.card.vars = {}; e.card.style = { setProperty: (k, v) => { e.card.vars[k] = v; } }; }
  ctx.go([{ src: 'missed' }, { src: 'trend', size: 'sm' }], extras);
  assert.deepEqual([at('chart-missed').six, at('chart-trend').six], [4, 2], 'Auto (3) + Small (2) leave one column: the Auto chart takes it');
  // charts that are not on the page (no data) are skipped without breaking the rest
  for (const e of Object.values(els)) { e.card.vars = {}; e.card.style = { setProperty: (k, v) => { e.card.vars[k] = v; } }; }
  delete els['chart-trend'];
  ctx.go([{ src: 'trend', size: 'full' }, { src: 'missed', size: 'full' }], extras);
  assert.deepEqual(at('chart-missed'), { order: 0, six: 6, two: 2 });
  // every size has a width, a tablet width, a height and a label for the Settings tile, and they only grow
  const z = JSON.parse(JSON.stringify(ctx.SIZES)), keys = Object.keys(z);
  assert.deepEqual(keys, ['sm', 'md', 'lg', 'full']);
  for (let i = 1; i < keys.length; i++) assert.ok(z[keys[i]].span > z[keys[i - 1]].span && z[keys[i]].h > z[keys[i - 1]].h, 'bigger sizes are wider and taller');
  assert.deepEqual(keys.map(k => z[k].span), [2, 3, 4, 6]);
});

test('browser: the dashboard applies sizes to heights and to the layout, and charts without a size keep their original numbers', () => {
  const dash = grab('async function switchDashboardTab(', '/* ── Chart sizes');
  // Auto falls back to exactly the heights that were hard-coded before
  for (const m of ["hOf('trend', 270)", "hOf('missed', 300)", "hOf('person', 260)", "hOf('person', byType === 'radar' ? 340 : byBarsH, byType === 'hbar' ? byBarsH : 0)", "hOf(x.src, x.height, x.kind === 'hbar' ? x.height : 0)"]) assert.ok(dash.includes(m), m);
  assert.ok(!dash.includes('height:270px') && !dash.includes('height:260px') && !dash.includes('height:300px'), 'no fixed heights left in the template');
  assert.ok(dash.includes('if(pick) arrangeDashCards(choice, extras);'), 'the layout pass is still only for a chosen selection');
  // run the height rule for real: no size = base; a size = its own height; a long bar list never gets less than its rows need
  const ctx = vm.createContext({ choice: [{ src: 'trend', chart: 'area', size: 'full' }, { src: 'missed', chart: 'pie', size: 'sm' }, { src: 'person', chart: 'hbar', size: 'sm' }] });
  vm.runInContext(grab('const DASH_SIZES', '\n// Puts the charts into rows') + '\n' + grab('  const szOf = src', '\n  const trendH').replace(/^ +/gm, ''), ctx);
  vm.runInContext('this.h = hOf; this.s = szOf', ctx);
  assert.equal(ctx.h('trend', 270), 420); assert.equal(ctx.h('missed', 300), 240); assert.equal(ctx.h('person', 260, 900), 900);
  assert.equal(ctx.h('field:program', 300), 300, 'a chart with no size keeps its base height');
  vm.runInContext('choice = null', ctx);
  assert.equal(ctx.h('trend', 270), 270, 'the original layout (no selection) never changes');
});

test('browser: the Settings card offers Auto + four sizes for charts only, and the Arrange list shows the size', () => {
  const paint = grab('function paintDataSettings()', '/* Arrange: the order');
  assert.ok(paint.includes("onclick=\"ddSize('${id}','')\"") && paint.includes("onclick=\"ddSize('${id}','${k}')\"") && paint.includes('Object.entries(DASH_SIZES)'));
  assert.ok(paint.includes('cur && !c.card ?'), 'the size picker sits in the same chart-only block as the chart types');
  assert.ok(paint.indexOf('>Size<') > paint.indexOf('ddChart('), 'Size comes after the chart type');
  assert.ok(grab('function ddArrangeHtml(', '\nfunction ddReorder').includes('DASH_SIZES[e.size]'));
  assert.match(html, /function ddSize\(/);
  assert.ok(html.includes('.dash-sized > .dash-span') && html.includes('@media (min-width:1024px){ .dash-sized'), 'CSS for the sized grid');
  // the Help page describes it for admins
  assert.ok(html.includes('the <b>size</b> of each chart (Small, Medium, Large or Full width)'));
});

/* ── charts per line + resizing charts by dragging ── */
test('chart layout: a valid width / height / charts-per-line is kept, anything else is dropped, and nothing extra appears when unused', async () => {
  const map = new Map([['psa', await formOf('psa')]]);
  const d = S.sanitizeDashboardData({
    all: [{ src: 'trend', chart: 'area', w: 4, h: 360 }, { src: 'missed', chart: 'pie', w: 7, h: 50 }, { src: 'person', chart: 'bar', w: 2.5, h: '300' },
          { src: 'result', chart: 'doughnut', size: 'sm', w: 0, h: 901 }, { src: 'kpi:total', w: 3, h: 300 }],
    rows: { all: 3, forms: { psa: 2, ghost: 2, adviser: 4 } }
  }, map);
  assert.deepEqual(d.all, [
    { src: 'trend', chart: 'area', w: 4, h: 360 },
    { src: 'missed', chart: 'pie' }, { src: 'person', chart: 'bar' },       // out-of-range / fractional / text values are dropped
    { src: 'result', chart: 'doughnut', size: 'sm' },
    { src: 'kpi:total' }                                                    // number cards never carry a layout
  ]);
  assert.deepEqual(d.rows, { all: 3, forms: { psa: 2 } }, 'only 1 / 2 / 3, and only for forms that exist');
  for (const bad of [0, 4, '2', 2.5, null, true]) assert.ok(!('rows' in S.sanitizeDashboardData({ all: [], rows: { all: bad } })), String(bad));
  assert.ok(!('rows' in S.sanitizeDashboardData({ all: [{ src: 'trend', chart: 'bar' }], rows: { forms: {} } })), 'no rows key when there is nothing to keep');
  assert.ok(!('rows' in S.sanitizeDashboardData({ rows: [1, 2, 3] })));
  // lenient reading (no form lookup) keeps a form's value
  assert.deepEqual(S.sanitizeDashboardData({ rows: { forms: { psa: 1 } } }).rows, { forms: { psa: 1 } });
  // a choice that uses neither feature is byte-for-byte what it was before
  assert.equal(JSON.stringify(S.sanitizeDashboardData({ all: [{ src: 'trend', chart: 'bar', size: 'md' }] })), JSON.stringify({ v: 2, forms: {}, all: [{ src: 'trend', chart: 'bar', size: 'md' }] }));
});

test('chart layout: saved by an admin, read by everyone, others cannot change it; re-saving what was read changes nothing', async () => {
  const choice = { all: [{ src: 'trend', chart: 'area', w: 6, h: 420 }, { src: 'missed', chart: 'pie', size: 'sm' }], forms: { psa: [{ src: 'result', chart: 'pie', w: 2, h: 240 }] }, rows: { all: 2, forms: { psa: 3 } } };
  for (const who of ['auditor', 'l1']) assert.equal((await putData(who, choice)).code, 403, who);
  assert.ok(!('rows' in (await getData('l1')).body.data), 'a refused save changes nothing');
  assert.equal((await putData('admin', choice)).code, 200);
  const back = (await getData('l1')).body.data;
  assert.deepEqual(back.all, choice.all); assert.deepEqual(back.forms.psa, choice.forms.psa); assert.deepEqual(back.rows, choice.rows);
  await putData('admin', back);
  assert.deepEqual((await getData('l1')).body.data, back);
  // a form deleted later no longer keeps a stale charts-per-line value
  await putData('admin', { ...back, rows: { all: 1, forms: { gone: 2 } } });
  assert.deepEqual((await getData('l1')).body.data.rows, { all: 1 });
});

test('chart layout: an Operations Administrator changes charts per line for its own forms only', async () => {
  const sub = auth.createToken(await sheets.appendRow('Users', { id: 'u-sub', username: 'sub', role: 'admin', status: 'approved', admin_level: 'sub',
    admin_access: JSON.stringify({ features: ['settings', 'dashboard'], all_forms: false, forms: ['adviser'], account_types: [], role_ids: [] }) }));
  await putData('admin', { all: [{ src: 'trend', chart: 'area' }], forms: {}, rows: { all: 2, forms: { psa: 3 } } });
  const put = async data => { const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
    await stats({ method: 'PUT', query: { dashboard_data: '1' }, headers: { 'x-session-token': sub }, body: { data } }, res); return res; };
  let r = await put({ all: [], forms: { adviser: [{ src: 'trend', chart: 'bar', w: 3, h: 300 }] }, rows: { all: 1, forms: { psa: 1, adviser: 2 } } });
  assert.equal(r.code, 200, JSON.stringify(r.body));
  let now = (await getData('admin')).body.data;
  assert.deepEqual(now.rows, { all: 2, forms: { psa: 3, adviser: 2 } }, 'the default and another department keep their value; its own form changes');
  assert.deepEqual(now.forms.adviser, [{ src: 'trend', chart: 'bar', w: 3, h: 300 }]);
  r = await put({ all: [], forms: { adviser: [{ src: 'trend', chart: 'bar' }] } });   // clearing its own value
  now = (await getData('admin')).body.data;
  assert.deepEqual(now.rows, { all: 2, forms: { psa: 3 } });
});

const lineCtx = () => {   // the layout code of the page, run against mock cards
  const mk = () => { const vars = {}, cls = new Set(); const card = { style: { setProperty: (k, v) => { vars[k] = v; } }, classList: { add: c => cls.add(c) }, vars, cls }; return { card, canvas: { closest: () => card } }; };
  const els = { 'chart-trend': mk(), 'chart-missed': mk(), 'chart-by': mk(), 'chart-x-0': mk(), 'chart-x-1': mk() };
  const gridCls = new Set(['md:grid-cols-2']); const grid = { classList: { add: c => gridCls.add(c), remove: c => gridCls.delete(c) } };
  for (const e of Object.values(els)) e.card.parentElement = grid;
  const ctx = vm.createContext({ document: { getElementById: id => (els[id] ? els[id].canvas : null) }, perRow: 0, dashPerRow: () => ctx.perRow });
  vm.runInContext(grab('function arrangeDashCards(', '\n/* ── Selectable Dashboard data') + '\nthis.go = arrangeDashCards;', ctx);
  const at = id => ({ six: els[id].card.vars['--dspan'], two: els[id].card.vars['--dspan2'] });
  return { ctx, els, gridCls, at };
};
const EXTRAS = [{ src: 'field:program', wide: false }, { src: 'criteria', wide: true }];

test('browser: charts per line lines the charts up in equal columns, ignores "wide by nature", and does not stretch a short last line', () => {
  const { ctx, els, gridCls, at } = lineCtx();
  const all = [{ src: 'trend' }, { src: 'missed' }, { src: 'person' }, { src: 'field:program' }, { src: 'criteria' }];
  ctx.perRow = 3; ctx.go(all, EXTRAS);
  assert.deepEqual(['chart-trend', 'chart-missed', 'chart-by', 'chart-x-0', 'chart-x-1'].map(id => at(id).six), [2, 2, 2, 2, 2], '3 per line = a third of the six columns each (Criteria is wide by nature but obeys it)');
  assert.deepEqual(['chart-trend', 'chart-x-1'].map(id => at(id).two), [1, 1], 'tablet: two to a line');
  assert.ok(gridCls.has('dash-sized') && !gridCls.has('md:grid-cols-2'));
  ctx.perRow = 2; ctx.go(all.slice(0, 3), EXTRAS);
  assert.deepEqual(['chart-trend', 'chart-missed', 'chart-by'].map(id => at(id).six), [3, 3, 3], '2 per line; the third chart sits alone on the next line at the SAME width (not stretched)');
  ctx.perRow = 1; ctx.go(all.slice(0, 2), EXTRAS);
  assert.deepEqual(['chart-trend', 'chart-missed'].map(id => [at(id).six, at(id).two]), [[6, 2], [6, 2]], '1 per line = the whole row');
});

test('browser: a dragged width beats a size, which beats charts per line; and none of them set keeps the original two-column layout', () => {
  const { ctx, els, gridCls, at } = lineCtx();
  ctx.perRow = 3;
  ctx.go([{ src: 'trend', w: 4, h: 360 }, { src: 'missed', size: 'lg' }, { src: 'person' }, { src: 'field:program' }], EXTRAS);
  assert.deepEqual(['chart-trend', 'chart-missed', 'chart-by', 'chart-x-0'].map(id => at(id).six), [4, 4, 2, 2], 'dragged 4 + the next chart’s Large 4 cannot share a line; the two Auto charts take a third each');
  assert.deepEqual(['chart-trend', 'chart-missed', 'chart-by'].map(id => at(id).two), [2, 2, 1], 'tablet: 4+ columns = the whole row');
  // a width alone (no size, no charts per line) switches to the column layout and does not stretch the chart
  const b = lineCtx(); b.ctx.perRow = 0;
  b.ctx.go([{ src: 'trend', w: 3 }, { src: 'missed' }], EXTRAS);
  assert.deepEqual([b.at('chart-trend').six, b.at('chart-missed').six], [3, 3]);
  b.ctx.go([{ src: 'trend', w: 2 }], EXTRAS);
  assert.equal(b.at('chart-trend').six, 2, 'a dragged width is never stretched');
  assert.equal(b.els['chart-trend'].card._dashSrc, 'trend', 'every arranged card remembers which chart it is (the resize handle needs it)');
  // nothing set: the original arrangement — no sized grid
  const c = lineCtx(); c.ctx.perRow = 0;
  c.ctx.go([{ src: 'trend' }, { src: 'missed' }], EXTRAS);
  assert.ok(c.gridCls.has('md:grid-cols-2') && !c.gridCls.has('dash-sized'), 'untouched dashboards keep the original two-column grid');
  // nothing to place: no crash
  c.ctx.go([], EXTRAS);
});

test('browser: a dragged height wins over the size, with the bar-list floor kept; charts per line resolves form → all → Auto', () => {
  const ctx = vm.createContext({ choice: [{ src: 'trend', size: 'full', h: 500 }, { src: 'missed', size: 'sm' }, { src: 'person', h: 200 }, { src: 'field:program', w: 3 }] });
  vm.runInContext(grab('const DASH_SIZES', '\n// Puts the charts into rows') + '\n' + grab('  const szOf = src', '\n  const trendH').replace(/^ +/gm, ''), ctx);
  vm.runInContext('this.h = hOf', ctx);
  assert.equal(ctx.h('trend', 270), 500, 'dragged height beats Full width’s 420');
  assert.equal(ctx.h('missed', 300), 240, 'no dragged height: the size decides, as before');
  assert.equal(ctx.h('person', 260, 600), 600, 'a long list of bars never gets less room than its rows need');
  assert.equal(ctx.h('person', 260), 200);
  assert.equal(ctx.h('field:program', 300), 300, 'a width alone does not touch the height');
  const pr = vm.createContext({ currentDashType: 'psa', dashData: { forms: {} } });
  vm.runInContext(grab('const dashPerRow', '\n// Puts'.slice(0, 0) + '\nconst isBuiltinId') + '\nthis.f = dashPerRow;', pr);
  assert.equal(pr.f(), 0);
  vm.runInContext("dashData = { forms: {}, rows: { all: 2 } }", pr); assert.equal(pr.f(), 2); assert.equal(pr.f('adviser'), 2);
  vm.runInContext("dashData = { forms: {}, rows: { all: 2, forms: { psa: 3 } } }", pr); assert.equal(pr.f(), 3); assert.equal(pr.f('adviser'), 2);
});

test('browser: Settings — charts per line is part of the draft, Custom shows for a dragged size, and picking a size replaces it', () => {
  const ctx = vm.createContext({ ddDraft: { forms: {}, all: [{ src: 'trend', chart: 'area', w: 4, h: 360 }] }, ddScope: 'all',
    clone: o => JSON.parse(JSON.stringify(o)), paintDataSettings() {}, dashCatalog: { all: [{ id: 'trend' }] } });
  vm.runInContext(grab('const DASH_SIZES', '\n// Puts the charts into rows') + '\n' + [grab('const ddCatalog =', '\nfunction ddSetList'), grab('function ddSetList(', '\n// where "Choose'), grab('const ddIsCard', '\nfunction paintDataSettings'), grab('function ddChart(', '\nfunction ddAll'), grab('const ddRows =', '\nfunction ddSetRows'), grab('function ddSetRows(', '\nasync function ddSave')].join('\n') + '\nthis.rows = ddRows;', ctx);
  const draft = () => JSON.parse(JSON.stringify(ctx.ddDraft));
  assert.equal(ctx.rows(), 0);
  vm.runInContext('ddSetRows(2)', ctx); assert.deepEqual(draft().rows, { all: 2 }); assert.equal(ctx.rows(), 2);
  vm.runInContext('ddSetRows(7)', ctx); assert.ok(!('rows' in draft()), 'only Auto / 1 / 2 / 3 — anything else is Auto, and an empty setting leaves no key behind (the draft equals the saved choice again)');
  vm.runInContext("ddScope = 'psa'; ddSetRows(3); ddScope = 'all'; ddSetRows(1)", ctx);
  assert.deepEqual(draft().rows, { forms: { psa: 3 }, all: 1 }, 'each scope keeps its own value');
  vm.runInContext("ddScope = 'psa'; ddSetRows(0)", ctx); assert.deepEqual(draft().rows, { all: 1 });
  vm.runInContext("ddScope = 'all'", ctx);
  vm.runInContext("ddSize('trend', 'lg')", ctx);
  assert.deepEqual(draft().all[0], { src: 'trend', chart: 'area', size: 'lg' }, 'a size replaces the dragged width / height');
  vm.runInContext("ddDraft.all[0].w = 2; ddDraft.all[0].h = 300; ddChart('trend', 'line')", ctx);
  assert.deepEqual(draft().all[0], { src: 'trend', chart: 'line', size: 'lg', w: 2, h: 300 }, 'changing the chart type keeps the layout');
  vm.runInContext("ddSize('trend', '')", ctx);
  assert.deepEqual(draft().all[0], { src: 'trend', chart: 'line' }, 'Auto clears everything');
  const paint = grab('function paintDataSettings()', '/* Arrange: the order');
  for (const m of ['Charts per line', 'ddSetRows(${n})', 'Custom', "'Auto'", "'3 charts'", 'cur.w || cur.h']) assert.ok(paint.includes(m), m);
  assert.ok(paint.includes('custom && cat.some(c => !c.card)'), 'the control is offered only when a selection is chosen and has a chart');
  assert.ok(html.includes('${lineHtml}${ddArrangeHtml(list)}'));
  assert.ok(grab('function ddArrangeHtml(', '\nfunction ddReorder').includes('e.w || e.h ?'));
  for (const m of ['ddDraft.rows', 'dashData.rows', 'j.data.rows']) assert.ok(html.includes(m), m + ' must flow through every place the choice is rebuilt');
  assert.equal(html.split('...(j.data.rows ? { rows:j.data.rows } : {})').length - 1, 2, 'loading and saving both keep rows');
});

test('browser: dragging a chart corner snaps width to whole columns and height to 10 px, shows an outline, and commits only on release', () => {
  const calls = [], listeners = {}, ghostStyle = {}; let ghostRemoved = false, tag = { textContent: '' };
  const card = { _dashSrc: 'trend', getBoundingClientRect: () => ({ left: 100, top: 50, width: 400, height: 380 }),
    parentElement: { getBoundingClientRect: () => ({ width: 1000 }) } };
  const handle = { addEventListener: (t, f) => { listeners[t] = f; }, removeEventListener: t => { delete listeners[t]; }, setPointerCapture() {}, releasePointerCapture() {} };
  const ghost = { className: '', style: ghostStyle, appendChild() {}, remove: () => { ghostRemoved = true; } };
  const kd = {};
  const ctx = vm.createContext({ calls, window: { innerWidth: 1280 }, getComputedStyle: () => ({ columnGap: '16px' }),
    dashChartCanvas: () => ({ parentElement: { offsetHeight: 300 } }), dashResizeCommit: (...a) => calls.push(a),
    document: { createElement: t => (t === 'span' ? tag : ghost), body: { appendChild() {}, style: {} }, addEventListener: (t, f) => { kd[t] = f; }, removeEventListener: t => { delete kd[t]; } } });
  vm.runInContext(grab('const DASH_H_MIN', '\nfunction dashDecorateResize') + '\n' + grab('// what a card measures right now', '/* Writes a dragged size') + '\nthis.start = dashResizeStart; this.key = dashResizeKey; this.metrics = dashResizeMetrics;', ctx);
  // columns are (1000 + 16) / 6 = 169.3 px wide: the card (400 px) is 2 columns now
  assert.equal(ctx.metrics(card).cols, 2); assert.equal(ctx.metrics(card).chartH, 300);
  // drag: +170 px sideways → 3 columns, +55 px down → 355 → 360 px
  ctx.start({ button: 0, clientX: 500, clientY: 300, pointerId: 1, preventDefault() {}, stopPropagation() {} }, card, handle);
  listeners.pointermove({ clientX: 670, clientY: 355 });
  assert.equal(tag.textContent, '3 of 6 columns · 360 px');
  assert.equal(ghostStyle.width, 3 * (1016 / 6) - 16 + 'px'); assert.equal(ghostStyle.height, 380 + 60 + 'px', 'the outline grows by the change in the chart height');
  assert.equal(calls.length, 0, 'nothing is committed while dragging');
  listeners.pointerup();
  assert.deepEqual(calls, [['trend', 3, 360]]); assert.ok(ghostRemoved);
  assert.ok(!listeners.pointermove && !kd.keydown, 'listeners are removed when the drag ends');
  // limits: dragged far up-left → at least 1 column and 160 px; far down-right → at most 6 columns and 900 px
  calls.length = 0;
  ctx.start({ button: 0, clientX: 500, clientY: 300, pointerId: 1, preventDefault() {}, stopPropagation() {} }, card, handle);
  listeners.pointermove({ clientX: -900, clientY: -900 }); assert.equal(tag.textContent, '1 of 6 columns · 160 px'); listeners.pointerup();
  ctx.start({ button: 0, clientX: 500, clientY: 300, pointerId: 1, preventDefault() {}, stopPropagation() {} }, card, handle);
  listeners.pointermove({ clientX: 9000, clientY: 9000 }); assert.equal(tag.textContent, '6 of 6 columns · 900 px'); listeners.pointerup();
  assert.deepEqual(calls, [['trend', 1, 160], ['trend', 6, 900]]);
  // a click without moving changes nothing; Escape cancels a drag
  calls.length = 0;
  ctx.start({ button: 0, clientX: 500, clientY: 300, pointerId: 1, preventDefault() {}, stopPropagation() {} }, card, handle); listeners.pointerup();
  ctx.start({ button: 0, clientX: 500, clientY: 300, pointerId: 1, preventDefault() {}, stopPropagation() {} }, card, handle);
  listeners.pointermove({ clientX: 700, clientY: 400 }); let stopped = false; kd.keydown({ key: 'Escape', stopPropagation() { stopped = true; }, preventDefault() {} });
  assert.ok(stopped, 'Escape is kept from closing the preview'); assert.equal(calls.length, 0);
  // a narrow window has one / two columns: only the height can change (cols = 0)
  ctx.window.innerWidth = 800;
  ctx.start({ button: 0, clientX: 500, clientY: 300, pointerId: 1, preventDefault() {}, stopPropagation() {} }, card, handle);
  listeners.pointermove({ clientX: 900, clientY: 340 }); assert.equal(tag.textContent, '340 px'); listeners.pointerup();
  assert.deepEqual(calls, [['trend', 0, 340]]);
  // a secondary mouse button does not start a drag
  calls.length = 0; ctx.start({ button: 2, clientX: 0, clientY: 0, preventDefault() {}, stopPropagation() {} }, card, handle); assert.ok(!listeners.pointermove);
  // arrow keys: one column / 20 px per press, within the limits
  ctx.window.innerWidth = 1280;
  const press = k => ctx.key({ key: k, preventDefault() {}, stopPropagation() {} }, card);
  press('ArrowRight'); press('ArrowLeft'); press('ArrowDown'); press('ArrowUp'); press('a');
  assert.deepEqual(calls, [['trend', 3, 300], ['trend', 1, 300], ['trend', 2, 320], ['trend', 2, 280]]);
});

test('browser: a resize is written into the draft of the right list, replaces a preset size, and redraws the preview — without calling the server', async () => {
  const mkCtx = (over = {}) => {
    const log = { toasts: [], redraws: [], painted: 0 };
    const ctx = vm.createContext({ log, currentDashType: 'psa', ddScope: 'all', ddDraft: null, dashData: null, dashCatalog: { psa: [], adviser: [] },
      clone: o => JSON.parse(JSON.stringify(o)), isSubAdminUI: () => false, formName: id => id.toUpperCase(),
      ddSnapshot: () => ({ forms: {} }), paintDataSettings() { log.painted++; }, toast: (...a) => log.toasts.push(a[0]),
      switchDashboardTab: async t => { log.redraws.push(t); }, document: { querySelector: () => ({ scrollTop: 40 }) }, ...over });
    vm.runInContext([grab('const ddCatalog =', '\nfunction ddSetList'), grab('function ddSetList(', '\n// where "Choose'), grab('const ddIsCard', '\nfunction paintDataSettings'), grab('async function dashResizeCommit(', '\n/* ═══')].join('\n') + '\nthis.go = dashResizeCommit; this.ddStart = () => clone(ddDraft.all);\nddStart = this.ddStart;', ctx);
    return ctx;
  };
  const E = () => [{ src: 'kpi:total' }, { src: 'trend', chart: 'area', size: 'lg' }, { src: 'missed', chart: 'pie' }];
  // 1) the form has its own list → that list changes; the preset size is replaced by the dragged width
  let c = mkCtx(); c.ddDraft = { forms: { psa: E() }, all: E() }; c.ddScope = 'adviser'; c.dashCatalog = { psa: [{ id: 'trend' }, { id: 'kpi:total', card: true }, { id: 'missed' }] };
  await c.go('trend', 4, 340);
  assert.deepEqual(c.ddDraft.forms.psa[1], { src: 'trend', chart: 'area', w: 4, h: 340 }); assert.equal(c.ddScope, 'psa', 'Settings switches to the form being resized');
  assert.deepEqual(c.ddDraft.all, E(), 'the All-dashboards choice is untouched');
  assert.deepEqual(c.dashData, c.ddDraft, 'the preview draws the draft'); assert.deepEqual(c.log.redraws, ['psa']); assert.ok(c.log.painted >= 1);
  // height only (cols 0) keeps the preset size
  await c.go('missed', 0, 320); assert.deepEqual(c.ddDraft.forms.psa[2], { src: 'missed', chart: 'pie', h: 320 });
  await c.go('trend', 0, 500); assert.deepEqual(c.ddDraft.forms.psa[1], { src: 'trend', chart: 'area', w: 4, h: 500 }, 'an earlier dragged width stays when only the height changes');
  // 2) the form follows All dashboards and Settings is editing All → that list changes
  c = mkCtx(); c.ddDraft = { forms: {}, all: E() }; c.ddScope = 'all';
  await c.go('missed', 2, 260); assert.deepEqual(c.ddDraft.all[2], { src: 'missed', chart: 'pie', w: 2, h: 260 }); assert.deepEqual(c.ddDraft.forms, {});
  // 3) the form follows All, Settings is on another form → a copy for this form is made and changed; All is untouched
  c = mkCtx(); c.ddDraft = { forms: {}, all: E() }; c.ddScope = 'adviser';
  await c.go('missed', 3, 300);
  assert.deepEqual(c.ddDraft.forms.psa, [{ src: 'kpi:total' }, { src: 'trend', chart: 'area', size: 'lg' }, { src: 'missed', chart: 'pie', w: 3, h: 300 }]);
  assert.deepEqual(c.ddDraft.all, E()); assert.equal(c.ddScope, 'psa'); assert.ok(c.log.toasts.some(t => /own layout/.test(t)));
  // 4) an Operations Administrator never edits All: it gets a copy for its own form
  c = mkCtx({ isSubAdminUI: () => true }); c.ddDraft = { forms: {}, all: E() }; c.ddScope = 'all';
  await c.go('missed', 3, 300); assert.deepEqual(c.ddDraft.all, E()); assert.ok(c.ddDraft.forms.psa);
  // 5) no choice at all (the original layout) or a form it may not change: a hint, and nothing changes
  c = mkCtx(); c.ddDraft = { forms: {} }; await c.go('trend', 3, 300);
  assert.deepEqual(c.ddDraft, { forms: {} }); assert.ok(c.log.toasts.some(t => /Choose what to show/.test(t))); assert.equal(c.log.redraws.length, 0);
  c = mkCtx({ dashCatalog: { adviser: [] } }); c.ddDraft = { forms: {}, all: E() }; c.ddScope = 'adviser'; await c.go('trend', 3, 300);
  assert.deepEqual(c.ddDraft.all, E()); assert.equal(c.log.redraws.length, 0);
  // number cards and unknown items are never resized
  c = mkCtx({ dashCatalog: { psa: [{ id: 'kpi:total', card: true }, { id: 'trend' }, { id: 'missed' }] } }); c.ddDraft = { forms: { psa: E() } }; await c.go('kpi:total', 3, 300); await c.go('nope', 3, 300);
  assert.deepEqual(c.ddDraft.forms.psa, E());
  // the resize code never calls the server, and handles exist only inside the Settings preview
  const code = grab('const DASH_H_MIN', '\n/* ═══');
  assert.ok(!/api\(/.test(code));
  assert.ok(grab('function dashDecorateResize()', '\n// what a card measures').includes('if(!dashPreview) return;'));
  assert.ok(grab('async function switchDashboardTab(', '/* ── Chart sizes').includes('dashDecorateResize();'));
  assert.ok(html.includes('Drag the corner of a chart to resize it.'));
});
