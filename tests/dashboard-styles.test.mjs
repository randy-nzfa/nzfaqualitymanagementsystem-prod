/**
 * Dashboard templates — "Narrative report 1 (Quality Report)", "Narrative report 2" and the "Executive scorecard": what the server saves
 * and sends, who may change it (only an admin — everyone else just sees it), and the page's own template code (run for real in a VM,
 * including hostile text).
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
const sheets = await imp('_db.js'), auth = await imp('_auth.js'), F = await imp('_forms.js');
const S = await imp('stats.js'), formsApi = (await imp('forms.js')).default;
const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
const J = x => JSON.parse(JSON.stringify(x));   // values made inside the simulated page belong to another JavaScript realm: compare their contents
const grab = (start, end) => { const i = html.indexOf(start); assert.ok(i > -1, start); const j = html.indexOf(end, i + start.length); assert.ok(j > -1, end); return html.slice(i, j); };

/* ───────── server ───────── */
test('server: the style, the hidden parts and the target are kept only when valid', () => {
  const clean = i => S.sanitizeDashboardData({ all: [], ...i }, new Map());
  assert.equal(clean({ template: 'scorecard' }).template, 'scorecard');
  assert.equal(clean({ template: 'narrative' }).template, 'narrative');
  assert.equal(clean({ template: 'report' }).template, 'report', 'Narrative report 1 (Quality Report)');
  for (const bad of ['Scorecard', 'classic', 'Report', '', 5, null, ['scorecard']]) assert.ok(!('template' in clean({ template: bad })), 'dropped: ' + JSON.stringify(bad));
  assert.deepEqual(clean({ hidden: ['summary', 'charts', 'summary', 'nonsense', 7, null, 'gauge'] }).hidden, ['summary', 'charts', 'gauge']);
  assert.deepEqual(clean({ hidden: ['trend', 'passfail', 'people', 'missed', 'attention'] }).hidden, ['trend', 'passfail', 'people', 'missed', 'attention'], 'the parts of Narrative report 1');
  for (const bad of [[], 'summary', {}, ['nope'], null]) assert.ok(!('hidden' in clean({ hidden: bad })), 'dropped: ' + JSON.stringify(bad));
  for (const [given, kept] of [[85, 85], ['90', 90], [92.46, 92.5], [50, 50], [100, 100]]) assert.equal(clean({ target: given }).target, kept, String(given));
  for (const bad of [49.9, 101, 0, -5, '', ' ', 'abc', true, null, NaN, [85], {}]) assert.ok(!('target' in clean({ target: bad })), 'dropped: ' + JSON.stringify(bad));
  assert.deepEqual(S.DASH_TEMPLATES, ['narrative', 'report', 'scorecard']);
  assert.equal(new Set(S.DASH_BLOCKS).size, S.DASH_BLOCKS.length);
});

let tokens;
const mk = async (u, role, over = {}) => auth.createToken(await sheets.appendRow('Users', { id: 'u-' + u, username: u, role, status: 'approved', linked_name: '', ...over }));
beforeEach(async () => {
  fake.reset(); sheets.resetCaches(); (await imp('_features.js')).resetFeatureCache();
  await sheets.ensureSchema(); await F.ensureBuiltinForms();
  tokens = {
    admin: await mk('admin', 'admin'),
    ops: await mk('ops', 'admin', { admin_level: 'sub', admin_access: JSON.stringify({ features: ['settings'], all_forms: false, forms: ['psa'], account_types: [], role_ids: [] }) }),
    aud: await mk('aud', 'auditor')
  };
});
async function call(handler, who, method, query = {}, body) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  await handler({ method, query, body, headers: { 'x-session-token': tokens[who], 'x-forwarded-for': '10.2.0.1' } }, res);
  return res;
}
const stats = (who, method, query, body) => call(S.default, who, method, query, body);

test('server: saved through the real endpoint, read back by everyone, and only an Executive Administrator can change the global style', async () => {
  const put = await stats('admin', 'PUT', { dashboard_data: '1' }, { data: { all: [{ src: 'trend', chart: 'area' }], template: 'scorecard', hidden: ['highlights', 'bogus'], target: '88' } });
  assert.equal(put.code, 200, JSON.stringify(put.body));
  assert.deepEqual([put.body.data.template, put.body.data.hidden, put.body.data.target], ['scorecard', ['highlights'], 88]);
  const read = await stats('aud', 'GET', { dashboard_data: '1' });
  assert.deepEqual([read.body.data.template, read.body.data.hidden, read.body.data.target], ['scorecard', ['highlights'], 88]);
  // an Operations Administrator saves a form's dashboard: the style stays exactly as the Executive Administrator left it
  const sub = await stats('ops', 'PUT', { dashboard_data: '1' }, { data: { all: [], forms: { psa: [{ src: 'missed', chart: 'pie' }] }, template: 'narrative', hidden: ['charts'], target: 60 } });
  assert.equal(sub.code, 200, JSON.stringify(sub.body));
  assert.deepEqual([sub.body.data.template, sub.body.data.hidden, sub.body.data.target], ['scorecard', ['highlights'], 88]);
  assert.ok(sub.body.data.forms.psa, 'its own form dashboard did change');
  // clearing them (back to the defaults) works
  const clear = await stats('admin', 'PUT', { dashboard_data: '1' }, { data: { all: [] } });
  assert.ok(!('template' in clear.body.data) && !('hidden' in clear.body.data) && !('target' in clear.body.data));
});

test('server: every dashboard sends its five lowest-scoring audits for "Needs attention"', async () => {
  const mkRow = (i, over = {}) => ({ policy_number: 'PER-' + i, program: 'Cactus', case_type: 'MTA', policy_service_associate: 'Assoc ' + (i % 2), date_of_assessment: `2026-10-${String(1 + (i % 28)).padStart(2, '0')}`, auditor: 'Au', insurer: 'QBE', score: 90 - i * 5, missed_actions: i % 2 ? 'Late reply|No CRM note|Third' : 'None', month_name: 'October', week_of_year: 41, week_of_month: 2, year: 2026, ...over });
  for (let i = 0; i < 8; i++) await sheets.appendRow('Audits', mkRow(i));
  await sheets.appendRow('Audits', mkRow(20, { score: '', policy_number: 'NOSCORE' }));                                  // no score: never listed
  await sheets.appendRow('Audits', mkRow(21, { score: 55, policy_number: 'TIE-NEW', date_of_assessment: '2026-11-30' })); // ties on 55 go to the newest
  await sheets.appendRow('Audits', mkRow(22, { score: 55, policy_number: 'TIE-OLD', date_of_assessment: '2026-01-02' }));
  await sheets.appendRow('Audits', mkRow(23, { score: 10, policy_number: 'DELETED', deleted_at: new Date().toISOString() }));
  const psa = (await stats('admin', 'GET', { type: 'psa' })).body;
  assert.equal(psa.lowest.length, 5);
  // lowest first; among the three audits that scored 55 the newest comes first (30 Nov, 8 Oct, 2 Jan); then 60 and 65
  assert.deepEqual(psa.lowest.map(r => [r.ref, r.score]), [['TIE-NEW', 55], ['PER-7', 55], ['TIE-OLD', 55], ['PER-6', 60], ['PER-5', 65]]);
  assert.ok(!psa.lowest.some(r => ['NOSCORE', 'DELETED'].includes(r.ref)), 'no score / deleted: never listed');
  const sample = psa.lowest.find(r => r.ref === 'PER-7');
  assert.deepEqual([sample.who, sample.date, sample.issue], ['Assoc 1', '2026-10-08', 'Late reply, No CRM note']);   // two issues at most
  assert.equal(psa.lowest.find(r => r.ref === 'PER-6').issue, '');                                                  // "None" is not an issue

  for (let i = 0; i < 3; i++) await sheets.appendRow('AdviserAudits', { adviser_name: 'Adv ' + i, policy_number: 'A-' + i, date_of_assessment: '2026-10-0' + (i + 1), auditor: 'Au', score: 70 + i * 10, missed_actions: 'Referral missed', month_name: 'October', week_of_year: 41, week_of_month: 1, year: 2026 });
  const adv = (await stats('admin', 'GET', { type: 'adviser' })).body;
  assert.deepEqual(adv.lowest.map(r => [r.who, r.ref, r.score]), [['Adv 0', 'A-0', 70], ['Adv 1', 'A-1', 80], ['Adv 2', 'A-2', 90]]);

  const created = (await call(formsApi, 'admin', 'POST', {}, { name: 'Claims review' })).body.form;
  const answers = Object.fromEntries(created.definition.sections.flatMap(s => s.items.map(it => [it.id, '1'])));
  await call(formsApi, 'aud', 'POST', { records: '1', form: created.id }, { fields: { date_of_assessment: '2026-10-05', auditor: 'Ann', reference_no: 'CL-7', person_audited: 'Juan' }, answers, comments: 'x', missedActions: [] });
  const custom = (await stats('admin', 'GET', { type: created.id })).body;
  assert.equal(custom.lowest.length, 1); assert.equal(custom.lowest[0].who, 'Juan'); assert.equal(custom.lowest[0].ref, 'CL-7');
});

/* ───────── the page: the two styles ───────── */
const fmtScoreSrc = (() => { const i = html.indexOf('function fmtScore(n){'); return html.slice(i, html.indexOf('\n}\n', i) + 3); })();
function pageCtx(over = {}) {
  const store = {};
  const redraws = [];
  const ctx = vm.createContext({
    state: { username: 'maria' }, dashData: {}, currentDashType: 'psa', switchDashboardTab: t => { redraws.push(t); },
    localStorage: { getItem: k => (k in store ? store[k] : null), setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; } },
    tabLabel: f => (/audit$/i.test(f.name) ? f.name + 's' : f.name), formById: id => ({ id, name: id === 'psa' ? 'PSA Audit' : 'Claims review', definition: {} }),
    personLabel: () => 'Claimant', identLabel: () => 'Claim ref', toast: () => {}, dashboardMine: false, recordsTab: 'adviser', changeView: v => { ctx.viewed = v; },
    currentFilters: () => ctx.filters, filters: { year: 'all', month: 'all', date_from: '', date_to: '', program: 'all', case_type: 'all', associate: 'all', adviser: 'all' },
    document: { getElementById: () => null, querySelector: () => null }, esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    ...over
  });
  vm.runInContext(fmtScoreSrc + '\n' + grab('const DASH_TEMPLATE_LABELS', 'async function switchDashboardTab(type){') + '\nthis.api = { attnWindow, attnInfoText, attnApply, attnOrder, attnSort, attnGo, attnSearch, dashAttentionBlock, dashAttentionHtml, dashLook, dashReportModel, dashSummaryText, dashHighlights, dashLookBarHtml, dashNarrativeTop, dashScorecardTop, dashAttentionHtml, dashStyleKeys, dashQualityReportHtml, dashQualitySummary, rpPeriod, rpCompare, rpTrendSvg, rpViewRecords, DASH_BLOCK_DEFS, DASH_TEMPLATE_LABELS };', ctx);
  return { ...ctx.api, ctx, store, redraws };
}
const JSON_OK = { summary: { total_count: 412, avg_score: 86.4, avg_score_exact: 86.43, pass_count: 375, fail_count: 37, pass_mark: 85, pass_required: true },
  trend: [{ month_label: 'Sep', avg_score: 83, count: 300 }, { month_label: 'Oct', avg_score: 84.3, count: 376 }, { month_label: 'Nov', avg_score: 86.4, count: 412 }],
  byAssociate: [{ associate: 'Assoc F', avg_score: 72, count: 20 }, { associate: 'Assoc A', avg_score: 93, count: 30 }, { associate: 'Assoc C', avg_score: 88, count: 25 }, { associate: 'Nobody', avg_score: 99, count: 0 }],
  missedActions: [{ label: 'Client contact recorded', count: 38 }, { label: 'Referral logged', count: 1 }],
  lowest: [{ date: '2026-11-26', ref: 'PER-10482', who: 'Assoc F', score: 48, issue: 'Client contact not recorded' }] };
const SECTIONS = [['Timeframes', 91], ['Communication', 88], ['Data Entry', 82], ['Oversight', 76], ['Outcome', null]];

test('page: what is shown = the admin\'s choice for everybody, else Narrative report 2 with everything — nobody switches it for themselves', () => {
  const p = pageCtx();
  let look = p.dashLook();
  assert.deepEqual([look.template, [...look.hidden], look.target], ['narrative', [], null]);
  assert.ok(!('own' in look), 'there is no personal choice any more');
  for (const t of ['report', 'scorecard', 'narrative']) { p.ctx.dashData = { template: t, hidden: ['charts'], target: 88 }; look = p.dashLook(); assert.deepEqual([look.template, [...look.hidden], look.target], [t, ['charts'], 88], t); }
  // what an older version kept in a person's browser is ignored (and cleaned away when the page loads): it can no longer override the admin
  const old = pageCtx(); old.store['qms_dash_look_maria'] = JSON.stringify({ template: 'narrative', hidden: ['summary'] });
  old.ctx.dashData = { template: 'report' };
  look = old.dashLook(); assert.deepEqual([look.template, [...look.hidden]], ['report', []]);
  assert.deepEqual(J(Object.keys(old.store)), [], 'the old personal value was removed');
  // a value that is not one of the templates, or a target out of range, never breaks it
  p.ctx.dashData = { template: 'weird', target: 30 }; look = p.dashLook(); assert.deepEqual([look.template, look.target], ['narrative', null]);
  p.ctx.dashData = { target: 100 }; assert.equal(p.dashLook().target, 100);
  assert.deepEqual(J(Object.keys(p.DASH_TEMPLATE_LABELS)), ['report', 'narrative', 'scorecard']);
  for (const k of Object.keys(p.DASH_TEMPLATE_LABELS)) assert.ok(p.DASH_BLOCK_DEFS[k].length, k + ' has parts the admin can leave out');
  assert.ok(!html.includes('dashSetTemplate') && !html.includes('dashToggleBlock') && !html.includes('dashResetLook') && !html.includes('dashTogglePanel'), 'the personal controls are gone');
});

test('page: the figures — status against the target, change on the previous month, people sorted, empty sections skipped', () => {
  const p = pageCtx();
  const m = p.dashReportModel(JSON_OK, 'psa', SECTIONS, null);
  assert.equal(m.total, 412); assert.ok(Math.abs(m.avg - 86.43) < 1e-9); assert.equal(m.goal, 85); assert.equal(m.status, 'on');
  assert.ok(Math.abs(m.delta - 2.1) < 1e-9, 'Nov minus Oct');
  assert.ok(Math.abs(m.passRate - 375 / 412 * 100) < 1e-9); assert.equal(m.failed, 37);
  assert.deepEqual(J(m.sections.map(x => [x.label, x.status])), [['Timeframes', 'on'], ['Communication', 'on'], ['Data Entry', 'watch'], ['Oversight', 'below']], 'a section with no average is left out');
  assert.deepEqual(J(m.people.map(x => x.label)), ['Assoc A', 'Assoc C', 'Assoc F'], 'best first, people with no audits left out');
  assert.equal(p.dashReportModel(JSON_OK, 'psa', SECTIONS, 90).status, 'watch');
  assert.equal(p.dashReportModel(JSON_OK, 'psa', SECTIONS, 95).status, 'below');
  assert.equal(p.dashReportModel({ ...JSON_OK, summary: { ...JSON_OK.summary, pass_required: false } }, 'psa', [], null).passRate, null, 'no passing rate required: nothing about passing');
  assert.equal(p.dashReportModel({ ...JSON_OK, trend: [{ month_label: 'Nov', avg_score: 80, count: 4 }] }, 'psa', [], null).delta, null, 'one month: no comparison');
  const empty = p.dashReportModel({ summary: {} }, 'adviser', [], null); assert.deepEqual(J([empty.total, empty.people, empty.missed, empty.goal]), [0, [], [], 85]);
});

test('page: the summary sentence and the wins / risks are written from the figures', () => {
  const p = pageCtx();
  const m = p.dashReportModel(JSON_OK, 'psa', SECTIONS, null);
  assert.equal(p.dashSummaryText(m), '412 audits were completed. The average score was 86.4%, up 2.1 points on the previous month, and 91.0% passed. The most flagged item was Client contact recorded, 38 times.');
  assert.equal(p.dashSummaryText(p.dashReportModel({ summary: {} }, 'psa', [], null)), 'No audits match the filters you chose.');
  const one = p.dashReportModel({ summary: { total_count: 1, avg_score: 100, pass_count: 1, fail_count: 0, pass_mark: 85 }, missedActions: [{ label: 'X', count: 1 }] }, 'psa', [], null);
  assert.equal(p.dashSummaryText(one), '1 audit was completed. The average score was 100.0%, and 100.0% passed. The most flagged item was X, 1 time.');
  const down = p.dashReportModel({ ...JSON_OK, trend: [{ month_label: 'a', avg_score: 90, count: 1 }, { month_label: 'b', avg_score: 88.5, count: 1 }] }, 'psa', [], null);
  assert.match(p.dashSummaryText(down), /down 1\.5 points on the previous month/);
  const flat = p.dashReportModel({ ...JSON_OK, trend: [{ month_label: 'a', avg_score: 90, count: 1 }, { month_label: 'b', avg_score: 90, count: 1 }] }, 'psa', [], null);
  assert.match(p.dashSummaryText(flat), /unchanged on the previous month/);
  const h = p.dashHighlights(m);
  assert.deepEqual(J(h.wins), ['Timeframes reached 91.0%, the best section', 'Assoc A averaged 93.0%', 'The average score is up 2.1 points on the previous month']);
  assert.deepEqual(J(h.risks), ['Oversight is 9.0 points under the 85% target', 'Assoc F averaged 72.0%, below the 85% target', 'Client contact recorded was flagged 38 times']);
  assert.deepEqual(J(p.dashHighlights(p.dashReportModel({ summary: { total_count: 2, avg_score: 90, pass_count: 2, fail_count: 0 } }, 'psa', [], null))), { wins: [], risks: [] });
});

test('page: the Narrative report keeps the number cards and section cards, and every part can be left out', () => {
  const p = pageCtx(), m = p.dashReportModel(JSON_OK, 'psa', SECTIONS, null);
  const look = hidden => ({ template: 'narrative', hidden: new Set(hidden) });
  const all = p.dashNarrativeTop(m, look([]), '<CARDS/>', '<SECTIONS/>');
  assert.ok(all.includes('Summary') && all.includes('412 audits were completed') && all.includes('<CARDS/>') && all.includes('<SECTIONS/>'));
  assert.ok(!p.dashNarrativeTop(m, look(['summary']), '<CARDS/>', '<SECTIONS/>').includes('412 audits'));
  assert.equal(p.dashNarrativeTop(m, look(['kpis']), '<CARDS/>', '<SECTIONS/>').includes('<CARDS/>'), false);
  assert.equal(p.dashNarrativeTop(m, look(['sections']), '<CARDS/>', '<SECTIONS/>').includes('<SECTIONS/>'), false);
  assert.equal(p.dashNarrativeTop(m, look(['summary', 'kpis', 'sections']), 'C', 'S'), '');
  const att = p.dashAttentionHtml(JSON_OK);
  assert.ok(att.includes('Needs attention') && att.includes('PER-10482') && att.includes('Assoc F') && att.includes('48.0%') && att.includes('Client contact not recorded'));
  assert.equal(p.dashAttentionHtml({}), ''); assert.equal(p.dashAttentionHtml({ lowest: [] }), '');
});

test('page: the Executive scorecard shows the gauge, the section scorecard and wins / risks; each can be left out', () => {
  const p = pageCtx(), m = p.dashReportModel(JSON_OK, 'psa', SECTIONS, null);
  const look = hidden => ({ template: 'scorecard', hidden: new Set(hidden) });
  const all = p.dashScorecardTop(m, look([]));
  assert.ok(all.includes('class="dt-dark"') && all.includes('86.4%') && all.includes('On target') && all.includes('1.4 points above the 85% target') && all.includes('Up 2.1 points on the previous month'));
  const C = 2 * Math.PI * 70, fill = (86.43 / 100 * C).toFixed(1);
  assert.ok(all.includes(`stroke-dasharray="${fill} ${(C - 86.43 / 100 * C).toFixed(1)}"`), 'the ring is filled in proportion to the score');
  assert.ok(all.includes('Scorecard by section') && all.includes('Oversight') && all.includes('Below target') && all.includes('Watch') && all.includes('left:85%'), 'target line at the target');
  assert.ok(all.includes('What went well') && all.includes('Needs attention') && all.includes('Assoc A averaged 93.0%'));
  assert.ok(all.includes('375') === false && all.includes('37 failed') && all.includes('91.0%'), 'pass rate and failed count');
  const noGauge = p.dashScorecardTop(m, look(['gauge'])); assert.ok(!noGauge.includes('stroke-dasharray') && noGauge.includes('Scorecard by section'));
  const noRows = p.dashScorecardTop(m, look(['scorecard'])); assert.ok(!noRows.includes('Scorecard by section') && noRows.includes('stroke-dasharray'));
  const noLists = p.dashScorecardTop(m, look(['highlights'])); assert.ok(!noLists.includes('What went well'));
  assert.equal(p.dashScorecardTop(m, look(['gauge', 'scorecard', 'highlights'])), '', 'nothing left → nothing drawn');
  assert.ok(p.dashScorecardTop(p.dashReportModel({ summary: {} }, 'psa', [], null), look([])).includes('No audits match the filters you chose.'));
  const target90 = p.dashScorecardTop(p.dashReportModel(JSON_OK, 'psa', SECTIONS, 90), look([])); assert.ok(target90.includes('Watch') && target90.includes('3.5 points below the 90% target') && target90.includes('left:90%'));
});

test('page: text from the data can never become markup in either style', () => {
  const p = pageCtx(), X = '<img src=x onerror="alert(1)">';
  const bad = { summary: { total_count: 5, avg_score: 70, pass_count: 1, fail_count: 4, pass_mark: 85 }, trend: [], missedActions: [{ label: X, count: 3 }],
    byAssociate: [{ associate: X, avg_score: 60, count: 2 }, { associate: 'Good', avg_score: 95, count: 3 }], lowest: [{ date: X, ref: X, who: X, score: 10, issue: X }] };
  const m = p.dashReportModel(bad, 'psa', [[X, 50]], null);
  const out = [p.dashNarrativeTop(m, { hidden: new Set() }, '', ''), p.dashScorecardTop(m, { hidden: new Set() }), p.dashAttentionHtml(bad)].join('');
  assert.ok(!out.includes('<img'), 'no live tag');
  assert.ok(out.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'), 'shown as text');
});

test('page: the bar over Narrative report 2 and the scorecard is just Print — no style buttons, no Customize', () => {
  const p = pageCtx();
  const bar = p.dashLookBarHtml({ template: 'scorecard', hidden: new Set() });
  assert.ok(bar.includes('window.print()') && bar.includes('Print / PDF'));
  assert.ok(!bar.includes('aria-pressed') && !bar.includes('Customize') && !bar.includes('Use the default') && !bar.includes('dl-panel'));
  assert.equal(p.dashLookBarHtml({ template: 'report', hidden: new Set() }), '', 'Narrative report 1 has its own header');
  p.ctx.dashPreview = {}; assert.equal(p.dashLookBarHtml({ template: 'narrative', hidden: new Set() }), '', 'nothing extra inside the admin\'s preview');
});

test('page: the admin\'s defaults — chosen in Settings, part of the draft, saved with Save changes', () => {
  assert.ok(html.includes("ddSetTemplate('${k}')") && html.includes('ddToggleBlock(\'${id}\', this.checked)') && html.includes('onchange="ddSetTarget(this.value)"'), 'the controls exist');
  assert.ok(html.includes("${isAll ? styleHtml : ''}"), 'shown for All dashboards');
  const ctx = vm.createContext({ ddDraft: {}, paintDataSettings: () => {}, DASH_TEMPLATE_LABELS: { report: 'R', narrative: 'N', scorecard: 'S' }, dashData: {}, clone: x => JSON.parse(JSON.stringify(x)) });
  vm.runInContext(grab('function ddSetTemplate(t){', 'async function ddSave(') + '\nthis.t = ddSetTemplate; this.b = ddToggleBlock; this.g = ddSetTarget;', ctx);
  const j = () => JSON.parse(JSON.stringify(ctx.ddDraft));
  ctx.t('scorecard'); assert.deepEqual(j(), { template: 'scorecard' });
  ctx.t('report'); assert.deepEqual(j(), { template: 'report' });
  ctx.t('narrative'); assert.deepEqual(j(), {}, 'Narrative is the default: nothing is stored');
  ctx.t('weird'); assert.deepEqual(j(), {});
  ctx.b('charts', false); ctx.b('summary', false); assert.deepEqual(j(), { hidden: ['charts', 'summary'] });
  ctx.b('charts', true); ctx.b('summary', true); assert.deepEqual(j(), {});
  ctx.g('88'); assert.deepEqual(j(), { target: 88 }); ctx.g('92.46'); assert.equal(j().target, 92.5);
  for (const bad of ['', '30', '101', 'abc']) { ctx.g('88'); ctx.g(bad); assert.deepEqual(j(), {}, 'cleared by ' + bad); }
  // saved and loaded values travel with the rest of the dashboard data
  assert.equal((html.match(/dashStyleKeys\(/g) || []).length, 3, 'loading, saving and the draft snapshot all carry them');
  const keys = vm.createContext({}); vm.runInContext('const dashStyleKeys = ' + grab('const dashStyleKeys = ', '\nconst dashRedraw').replace('const dashStyleKeys = ', '') + '\nthis.f = dashStyleKeys;', keys);
  assert.deepEqual(JSON.parse(JSON.stringify(keys.f({ template: 'scorecard', hidden: ['charts'], target: 88, junk: 1 }))), { template: 'scorecard', hidden: ['charts'], target: 88 });
  assert.deepEqual(JSON.parse(JSON.stringify(keys.f({ hidden: [] }))), {});
});

test('page: the Dashboard page uses them — charts can be hidden, the summary ignores which charts are picked, Needs attention follows the Narrative report', () => {
  const dash = grab('async function switchDashboardTab(type){', '\n  if(pick) arrangeDashCards(choice, extras);');
  assert.ok(dash.includes('const look = dashLook();'));
  assert.ok(dash.indexOf('const model = dashReportModel(') < dash.indexOf("if(pick && !pick.has('trend'))"), 'the figures are taken before a chart selection trims the data');
  assert.ok(dash.includes("if(look.hidden.has('charts')){ json.trend = []; json.trendWeekly = []; json.trendYearly = []; json.missedActions = []; byList = []; }"));
  assert.ok(dash.includes("pick && !look.hidden.has('charts') ? dashExtraCards("));
  assert.ok(dash.includes("&& !extras.length && !look.hidden.has('charts')"), 'no "No chart data" message when the person hid the charts');
  assert.ok(dash.includes("dashLookBarHtml(look)}${look.template === 'scorecard' ? dashScorecardTop(model, look) : dashNarrativeTop(model, look, cards, categoryCards)}"));
  assert.ok(dash.includes("look.template === 'narrative' && !look.hidden.has('attention') ? dashAttentionHtml(json) : ''"));
  const css = fs.readFileSync(path.join(here, '..', 'public', 'site.css'), 'utf8');
  for (const c of ['.dl-bar', '.dt-hero', '.dt-dark', '.dt-sr', '.dt-chip', '.rp-hero', '.rp-card', '.rp-split', '.rp-bar', '.rp-table', '@media print']) assert.ok(css.includes(c), c);
  assert.ok(/@media print\{[^}]*\.dl-bar/.test(css), 'the buttons and menus are left off the printout');
});

/* ───────── Narrative report 1 (Quality Report): the server's `report` block ───────── */
const FT = await imp('_features.js');
const day = (n) => new Date(Date.now() - n * 86400000).toISOString();
const audit = (i, date, score, over = {}) => ({ policy_number: 'PER-' + i, program: 'Cactus', case_type: 'MTA', policy_service_associate: 'Assoc A', date_of_assessment: date, auditor: 'Au', insurer: 'QBE', score, missed_actions: 'None', month_name: 'x', week_of_year: 1, week_of_month: 1, year: 2026, ...over });

test('server: report — the period, the previous period, six months and the case-type breakdown follow the filters', async () => {
  // October 2026: 2 audits (80, 90); November 2026: 4 audits (70 MTA, 100 MTA, 90 Renewal, 60 Renewal); a quarter earlier: September (100)
  const rows = [['2026-09-10', 100, 'MTA'], ['2026-10-03', 80, 'MTA'], ['2026-10-20', 90, 'Renewal'], ['2026-11-02', 70, 'MTA'], ['2026-11-09', 100, 'MTA'], ['2026-11-15', 90, 'Renewal'], ['2026-11-28', 60, 'Renewal']];
  await sheets.appendRows('Audits', [...rows.map(([d, sc, ct], i) => audit(i, d, sc, { case_type: ct })), audit(99, '2026-11-10', 10, { deleted_at: new Date().toISOString() })]);   // deleted: never counted

  const nov = (await stats('admin', 'GET', { type: 'psa', year: '2026', month: '11' })).body.report;
  assert.deepEqual(J([nov.period.kind, nov.period.preset, nov.period.label, nov.period.phrase]), ['month', 'month', 'November 2026', 'November']);
  assert.deepEqual(J(nov.prev), { label: 'October', total: 2, avg: 85, failed: 1 }, 'the month before, with the same other filters (80 is below the 85 pass mark)');
  assert.equal(nov.anchor, '2026-11-01');
  assert.deepEqual(J(nov.months.map(x => x.label)), ['Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov'], 'six calendar months ending with the chosen one');
  assert.deepEqual(J(nov.months.map(x => x.avg)), [null, null, null, 100, 85, 80], 'a month with no audits has no average');
  assert.deepEqual(J(nov.months.map(x => x.count)), [0, 0, 0, 1, 2, 4]);
  // two case types in November: MTA (70, 100) → 1 of 2 passes at 85; Renewal (90, 60) → 1 of 2
  assert.equal(nov.groups.basis, 'pass'); assert.deepEqual(J(nov.groups.values.map(v => [v.name, v.value, v.count]).sort()), [['MTA', 50, 2], ['Renewal', 50, 2]]);
  assert.match(nov.groups.label, /case/i);

  const q4 = (await stats('admin', 'GET', { type: 'psa', date_from: '2026-10-01', date_to: '2026-12-31' })).body.report;
  assert.deepEqual(J([q4.period.kind, q4.period.preset, q4.period.label]), ['quarter', 'quarter', 'Q4 2026']);
  assert.deepEqual(J(q4.prev), { label: 'Q3 2026', total: 1, avg: 100, failed: 0 });
  assert.equal(q4.anchor, '2026-11-01', 'the latest month with audits inside the quarter');

  const yr = (await stats('admin', 'GET', { type: 'psa', year: '2026' })).body.report;
  assert.deepEqual(J([yr.period.kind, yr.period.label, yr.prev]), ['year', '2026', { label: '2025', total: 0, avg: null, failed: 0 }]);

  const range = (await stats('admin', 'GET', { type: 'psa', date_from: '2026-11-01', date_to: '2026-11-10' })).body.report;
  assert.deepEqual(J([range.period.kind, range.period.preset, range.period.label]), ['range', '', '1 Nov 2026 – 10 Nov 2026']);
  assert.deepEqual(J([range.prev.label, range.prev.total]), ['the previous period', 0], '22 Oct – 31 Oct is not October: 10 days before the range');

  const all = (await stats('admin', 'GET', { type: 'psa' })).body.report;
  assert.deepEqual(J([all.period.kind, all.period.label, all.prev, all.anchor]), ['all', 'All time', null, '2026-11-01']);
  assert.deepEqual(J(all.months.map(x => x.label)), ['Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov']);

  // other filters carry into the comparison: only Renewal audits → November avg 75, October 90
  const ren = (await stats('admin', 'GET', { type: 'psa', year: '2026', month: '11', case_type: 'Renewal' })).body.report;
  assert.deepEqual(J(ren.prev), { label: 'October', total: 1, avg: 90, failed: 0 });
  assert.deepEqual(J(ren.months.map(x => x.avg)), [null, null, null, null, 90, 75]);
  // December from January: the previous month is in the year before
  const jan = (await stats('admin', 'GET', { type: 'psa', year: '2027', month: '1' })).body.report;
  assert.equal(jan.prev.label, 'December 2026');
  // a bad date is simply "no period"
  assert.equal((await stats('admin', 'GET', { type: 'psa', date_from: 'soon' })).body.report.period.kind, 'all');
});

test('server: report — the previous period also says how many audits did not reach the pass mark', async () => {
  // October: 90, 80, 60 → 2 below the 85 pass mark; November: 95, 70 → 1 below
  await sheets.appendRows('Audits', [['2026-10-02', 90], ['2026-10-09', 80], ['2026-10-20', 60], ['2026-11-03', 95], ['2026-11-12', 70]].map(([d, sc], i) => audit(i, d, sc)));
  const r = (await stats('admin', 'GET', { type: 'psa', year: '2026', month: '11' })).body;
  assert.deepEqual(J(r.report.prev), { label: 'October', total: 3, avg: 76.66666666666667, failed: 2 });
  assert.equal(r.summary.fail_count, 1, 'and this period\'s own count comes from the summary, as before');
  assert.ok(!('disputes' in r.report), 'disputes are no longer part of the report');
  assert.equal((await stats('admin', 'GET', { type: 'psa', year: '2026', month: '1' })).body.report.prev.failed, 0, 'a period with no audits before it: 0');
});

test('server: report — works for Adviser and for an admin-created form, and one broken part never breaks the dashboard', async () => {
  await sheets.appendRows('AdviserAudits', Array.from({ length: 3 }, (_, i) => ({ adviser_name: 'Adv ' + (i % 2), policy_number: 'A-' + i, date_of_assessment: `2026-11-0${i + 1}`, auditor: 'Au', score: 80 + i * 10, missed_actions: 'None', month_name: 'November', week_of_year: 44, week_of_month: 1, year: 2026 })));
  const adv = (await stats('admin', 'GET', { type: 'adviser', year: '2026', month: '11' })).body;
  assert.equal(adv.status, 'success'); assert.deepEqual(J([adv.report.period.label, adv.report.prev, adv.report.months.at(-1)]), ['November 2026', { label: 'October', total: 0, avg: null, failed: 0 }, { label: 'Nov', avg: 90, count: 3 }]);
  const created = (await call(formsApi, 'admin', 'POST', {}, { name: 'Claims review' })).body.form;
  const answers = Object.fromEntries(created.definition.sections.flatMap(s => s.items.map(it => [it.id, '1'])));
  await call(formsApi, 'aud', 'POST', { records: '1', form: created.id }, { fields: { date_of_assessment: '2026-11-05', auditor: 'Ann', reference_no: 'CL-7', person_audited: 'Juan' }, answers, comments: 'x', missedActions: [] });
  const custom = (await stats('admin', 'GET', { type: created.id })).body;
  assert.equal(custom.status, 'success'); assert.ok(custom.report && custom.report.period && Array.isArray(custom.report.months));
  // no audits at all: the block is still there and empty
  fake.reset(); sheets.resetCaches(); await sheets.ensureSchema(); await F.ensureBuiltinForms(); tokens.admin = await mk('admin', 'admin');
  const none = (await stats('admin', 'GET', { type: 'psa' })).body.report;
  assert.deepEqual(J([none.months, none.groups, none.anchor, none.prev]), [[], null, '', null]);
});

/* ───────── Narrative report 1 (Quality Report): the page ───────── */
const REPORT = { period: { kind: 'month', preset: 'month', label: 'November 2026', phrase: 'November', from: '2026-11-01', to: '2026-11-30' }, prev: { label: 'October', total: 376, avg: 84.3, failed: 30 }, anchor: '2026-11-01',
  months: [['Jun', 81], ['Jul', 82.5], ['Aug', 84], ['Sep', 83], ['Oct', 84.3], ['Nov', 86.4]].map(([label, avg]) => ({ label, avg, count: 50 })),
  groups: { label: 'Case Type', basis: 'pass', values: [{ name: 'MTA', value: 92, count: 100 }, { name: 'Renewal', value: 88, count: 200 }, { name: 'New business', value: 81, count: 112 }] } };
const JSON_RP = { ...JSON_OK, report: REPORT, missedActions: [['Client contact recorded', 38], ['Claim status updated in CRM', 31], ['Renewal notice sent on time', 27], ['Policy notes complete', 19], ['Referral logged', 12], ['Sixth', 3]].map(([label, count]) => ({ label, count })),
  lowest: [{ date: '2026-11-26', ref: 'PER-10482', who: 'Assoc F', score: 48, issue: 'Client contact not recorded' }, { date: '2026-11-12', ref: 'PER-09976', who: 'Assoc E', score: 68, issue: '' }] };
const lookOf = (hidden = []) => ({ template: 'report', hidden: new Set(hidden), target: null });
const filtersOf = (over = {}) => ({ year: '2026', month: '11', date_from: '', date_to: '', program: 'all', case_type: 'all', associate: 'all', adviser: 'all', ...over });

test('page: Narrative report 1 — the summary and the four key numbers are worded from the figures and the previous period', () => {
  const p = pageCtx(), m = p.dashReportModel(JSON_RP, 'psa', [], null);
  assert.equal(p.dashQualitySummary(JSON_RP, m, false), '412 audits were completed in November. The average score was 86.4%, up 2.1 points on October, and 91% passed. The most missed criterion was Client contact recorded, missed 38 times. 37 audits did not meet the 85% pass mark.');
  const out = p.dashQualityReportHtml(JSON_RP, 'psa', lookOf(), m, filtersOf(), false);
  for (const t of ['Quality Report — November 2026', 'PSA audits · All programs', '+36 vs October', 'Up 2.1 points vs October', '375 passed · 37 failed', '8.9% of audits', '7 more than October', 'Audits completed', 'Below pass mark']) assert.ok(out.includes(t), t);
  assert.ok(/<p class="rp-big">412<\/p>/.test(out) && /<p class="rp-big">86\.4%<\/p>/.test(out) && /<p class="rp-big">91%<\/p>/.test(out) && /<p class="rp-big">37<\/p>/.test(out));
  assert.ok(!out.includes('dispute'), 'no disputes anywhere on the report');
  // the wording changes with the figures and the period
  const set = (over, rep = {}) => p.dashQualitySummary({ ...JSON_RP, ...over, report: { ...REPORT, ...rep } }, p.dashReportModel({ ...JSON_RP, ...over }, 'psa', [], null), false);
  assert.match(set({}, { prev: { label: 'October', total: 376, avg: 90 } }), /down 3\.5 points on October/);
  assert.match(set({}, { prev: { label: 'October', total: 376, avg: 86.43 } }), /unchanged on October/);
  assert.match(set({}, { prev: null }), /^412 audits were completed in November\. The average score was 86\.4%, and 91% passed\./, 'nothing to compare with: no comparison');
  assert.match(set({}, { prev: { label: 'October', total: 0, avg: null } }), /was 86\.4%, and 91% passed/);
  assert.match(set({}, { period: { ...REPORT.period, kind: 'quarter', phrase: 'Q4 2026' }, prev: { label: 'Q3 2026', total: 5, avg: 80 } }), /completed in Q4 2026\..*up 6\.4 points on Q3 2026/);
  assert.match(set({}, { period: { kind: 'all', label: 'All time', phrase: '' }, prev: null }), /^412 audits were completed\. The average/, 'all time has no "in …"');
  const sum = (over) => p.dashQualitySummary({ ...JSON_RP, summary: { ...JSON_RP.summary, ...over } }, p.dashReportModel({ ...JSON_RP, summary: { ...JSON_RP.summary, ...over } }, 'psa', [], null), false);
  assert.match(sum({ fail_count: 0, pass_count: 412 }), /Every audit met the 85% pass mark\.$/);
  assert.match(sum({ fail_count: 1, pass_count: 411 }), /1 audit did not meet the 85% pass mark\.$/);
  assert.match(sum({ fail_count: 1200, pass_count: 3000, total_count: 4200 }), /1,200 audits did not meet the 85% pass mark\.$/);
  assert.match(sum({ pass_mark: 90 }), /did not meet the 90% pass mark\.$/, 'the form\'s own pass mark');
  assert.ok(!sum({ pass_required: false, pass_mark: null }).includes('pass mark'), 'a form without a passing rate says nothing about it');
  assert.equal(p.dashQualitySummary({ summary: {} }, p.dashReportModel({ summary: {} }, 'psa', [], null), false), 'No audits match the filters you chose.');
});

test('page: Narrative report 1 — the panels: trend, pass vs fail, by case type, score by person (orange under the pass mark), most missed, needs attention', () => {
  const p = pageCtx(), m = p.dashReportModel(JSON_RP, 'psa', [], null);
  const out = p.dashQualityReportHtml(JSON_RP, 'psa', lookOf(), m, filtersOf(), false);
  assert.ok(out.includes('Average score by month') && out.includes('class="rp-trend-scroll"') && out.includes('class="rp-axis"') && out.includes('rp-dot-last') && out.includes('>86.4%</text>') && out.includes('Jun') && out.includes('Nov'), 'six-month line, last point marked');
  assert.equal((out.slice(0, out.indexOf('rp-print-only')).match(/<circle /g) || []).length, 6);
  assert.ok(out.includes('id="rp-trend-host"') && out.includes('6 months'), 'six months: no "scroll" hint');
  assert.ok(out.includes('Pass versus fail') && out.includes('<b>91%</b> passed (375)') && out.includes('<b>9%</b> failed (37)') && out.includes('width:91%') && out.includes('width:9%'));
  assert.ok(out.includes('By case type') && out.includes('>Pass rate<') && out.includes('MTA') && out.includes('>92%</b>') && out.includes('New business'));
  assert.ok(out.includes('Score by associate') && out.includes('Orange = below the 85% pass mark'));
  const people = out.slice(out.indexOf('Score by associate'), out.indexOf('Most missed criteria'));
  assert.deepEqual([...people.matchAll(/class="rp-fill (rp-\w+)"[^>]*><\/span><\/span><b>([\d.]+%)/g)].map(x => x[1] + ' ' + x[2]), ['rp-good 93%', 'rp-good 88%', 'rp-warn 72%'], 'best first; below 85 is orange');
  assert.ok(out.includes('1. Client contact recorded') && out.includes('5. Referral logged') && !out.includes('Sixth'), 'the five most missed');
  assert.ok(out.includes('Needs attention — lowest-scoring audits') && out.includes('26 Nov') && out.includes('PER-10482') && out.includes('Assoc F') && out.includes('<b class="rp-score rp-low">48%</b>') && out.includes('Client contact not recorded') && out.includes('View all records'));
  assert.ok(out.includes('<th>Policy</th>') && out.includes('<th>Associate</th>'));
  assert.ok(!out.includes('26 Nov 2026'), 'the year is only shown when the list spans years');
  assert.ok(p.dashQualityReportHtml({ ...JSON_RP, lowest: [{ date: '2025-12-30', ref: 'A', who: 'B', score: 50, issue: '' }, JSON_RP.lowest[0]] }, 'psa', lookOf(), m, filtersOf(), false).includes('30 Dec 2025'));
  // period buttons: the active one follows the period the filters select
  assert.ok(out.includes("aria-pressed=\"true\" onclick=\"rpPeriod('month')\"") && out.includes("aria-pressed=\"false\" onclick=\"rpPeriod('quarter')\"") && out.includes('Share link') && out.includes('Export PDF'));
  assert.ok(p.dashQualityReportHtml({ ...JSON_RP, report: { ...REPORT, period: { ...REPORT.period, preset: 'quarter' } } }, 'psa', lookOf(), m, filtersOf(), false).includes("aria-pressed=\"true\" onclick=\"rpPeriod('quarter')\""));
  // the filters are named under the title
  assert.ok(p.dashQualityReportHtml(JSON_RP, 'psa', lookOf(), m, filtersOf({ program: 'Cactus', case_type: 'MTA', associate: 'Assoc A' }), false).includes('PSA audits · Cactus · MTA · Assoc A'));
  // the other forms use their own wording
  const adv = p.dashQualityReportHtml({ ...JSON_RP, byAssociate: undefined, byAdviser: [{ name: 'Adv 1', avg_score: 91, count: 4 }] }, 'adviser', lookOf(), p.dashReportModel({ ...JSON_RP, byAssociate: undefined, byAdviser: [{ name: 'Adv 1', avg_score: 91, count: 4 }] }, 'adviser', [], null), filtersOf(), false);
  assert.ok(adv.includes('Score by adviser') && adv.includes('<th>Adviser</th>') && adv.includes('Adv 1'));
  const custom = p.dashQualityReportHtml({ ...JSON_RP, byPerson: [{ name: 'Juan', avg_score: 70, count: 2 }] }, 'form_x', lookOf(), p.dashReportModel({ ...JSON_RP, byPerson: [{ name: 'Juan', avg_score: 70, count: 2 }] }, 'form_x', [], null), filtersOf(), false);
  assert.ok(custom.includes('Score by claimant') && custom.includes('<th>Claim ref</th>') && custom.includes('<th>Claimant</th>') && custom.includes('Claims review'));
});

test('page: Narrative report 1 — every part can be left out, and the odd cases (no passing rate, My Stats, no data) are handled', () => {
  const p = pageCtx(), m = p.dashReportModel(JSON_RP, 'psa', [], null), render = (hidden, j = JSON_RP, mine = false, mm = m) => p.dashQualityReportHtml(j, 'psa', lookOf(hidden), mm, filtersOf(), mine);
  const gone = { summary: 'rp-hero', kpis: 'rp-kpis', trend: 'Average score by month', passfail: 'Pass versus fail', people: 'Score by associate', missed: 'Most missed criteria', attention: 'Needs attention' };
  for (const [id, mark] of Object.entries(gone)) { assert.ok(render([]).includes(mark), mark + ' is there'); assert.ok(!render([id]).includes(mark), id + ' left out'); }
  assert.ok(render(['passfail']).includes('Average score by month') && render(['trend']).includes('Pass versus fail'), 'the other panel takes the whole row');
  assert.ok(/class="rp-row rp-row-a rp-row-one"/.test(render(['passfail'])));
  assert.deepEqual(J(p.DASH_BLOCK_DEFS.report.map(x => x[0])), ['summary', 'kpis', 'trend', 'passfail', 'people', 'missed', 'attention'], 'what Settings lists = what is left out above');
  // the form has no passing rate → no Pass rate card, no pass / fail bar, no orange; the case-type bars show the average score
  const np = { ...JSON_RP, summary: { ...JSON_RP.summary, pass_required: false, pass_mark: null }, report: { ...REPORT, groups: { ...REPORT.groups, basis: 'avg' } } }, npOut = render([], np, false, p.dashReportModel(np, 'psa', [], null));
  assert.ok(!npOut.includes('Pass rate') && !npOut.includes('Below pass mark') && !npOut.includes('Pass versus fail') && !npOut.includes('Orange =') && !npOut.includes('rp-warn') && !npOut.includes('rp-low') && npOut.includes('>Average score<') && npOut.includes('By case type'));
  // My Stats: no list of people
  const mineOut = render([], JSON_RP, true);
  assert.ok(!mineOut.includes('Score by associate') && mineOut.includes('Below pass mark') && mineOut.includes('Your audits'));
  // the Below pass mark card: how many, what share, and against the period before (fewer is good news)
  const card = (failed, prevFailed, over = {}) => { const j = { ...JSON_RP, summary: { ...JSON_RP.summary, fail_count: failed, pass_count: 412 - failed }, report: { ...REPORT, prev: prevFailed === undefined ? null : { label: 'October', total: 376, avg: 84.3, failed: prevFailed } }, ...over }; return render([], j, false, p.dashReportModel(j, 'psa', [], null)); };
  const fewer = card(20, 30); assert.ok(fewer.includes('<p class="rp-big">20</p>') && fewer.includes('4.8% of audits') && fewer.includes('rp-delta rp-up') && fewer.includes('10 fewer than October'));
  assert.ok(card(37, 30).includes('7 more than October') && /rp-down"><i class="fa-solid fa-arrow-trend-up"><\/i>7 more/.test(card(37, 30)));
  assert.ok(card(30, 30).includes('Same as October'));
  assert.ok(card(37, undefined).includes('8.9% of audits') && !card(37, undefined).includes('than October'), 'nothing to compare with: just the share');
  assert.ok(card(0, 4).includes('All audits met the 85% pass mark') && card(0, 4).includes('<p class="rp-big">0</p>') && !card(0, 4).includes('of audits'));
  assert.ok(card(37, null).includes('8.9% of audits') && !card(37, null).includes('than October'), 'an older server without the count');
  // nothing to show
  const empty = render([], { summary: {}, report: { period: REPORT.period } }, false, p.dashReportModel({ summary: {} }, 'psa', [], null));
  assert.ok(empty.includes('Quality Report — November 2026') && empty.includes('No audits match the filters you chose.') && !empty.includes('rp-kpis'));
  assert.ok(render(['summary'], { summary: {} }, false, p.dashReportModel({ summary: {} }, 'psa', [], null)).includes('No audits match'), 'even with the summary hidden the person is told why nothing is shown');
  // a missing report block (older server) still draws
  assert.ok(render([], { ...JSON_OK }).includes('Quality Report — All time'));
  // a 100% pass rate with failures is never written as "100% passed"
  const near = { ...JSON_RP, summary: { ...JSON_RP.summary, total_count: 1000, pass_count: 999, fail_count: 1 } };
  assert.ok(render([], near, false, p.dashReportModel(near, 'psa', [], null)).includes('<b>99%</b> passed (999)'));
  // the preview shows the template alone
  p.ctx.dashPreview = {}; assert.ok(!render([]).includes('Share link') && render([]).includes('Quality Report'));
});

test('page: Narrative report 1 — the trend line copes with gaps, one point and flat scores', () => {
  const p = pageCtx(), pt = (label, avg) => ({ label, avg, count: avg === null ? 0 : 3 });
  assert.equal(p.rpTrendSvg([pt('a', null), pt('b', null)]), '');
  const gap = p.rpTrendSvg([pt('Jun', 80), pt('Jul', null), pt('Aug', 90), pt('Sep', 91), pt('Oct', null), pt('Nov', 70)]);
  assert.equal((gap.slice(0, gap.indexOf('rp-print-only')).match(/<circle /g) || []).length, 4, 'a month with no audits has no point');
  assert.equal((gap.slice(0, gap.indexOf('rp-print-only')).match(/class="rp-line"/g) || []).length, 1, 'the line only joins neighbouring months: Aug–Sep');
  const lastNull = p.rpTrendSvg([pt('a', 80), pt('b', 90), pt('c', null)]); assert.ok(lastNull.includes('rp-dot-last') && lastNull.includes('>90%</text>'), 'the newest month that has data is the marked one');
  const one = p.rpTrendSvg([pt('Nov', 95)]); assert.ok(one.includes('<circle') && !one.includes('class="rp-line"') && !one.includes('NaN'));
  const flat = p.rpTrendSvg([pt('a', 100), pt('b', 100), pt('c', 100)]); assert.ok(!flat.includes('NaN') && !flat.includes('Infinity') && flat.includes('>99%<') && flat.includes('>100%<'), 'the scale never collapses (a flat 100% line still gets 99–100%)');
  const low = p.rpTrendSvg([pt('a', 10), pt('b', 20), pt('c', 5)]); assert.ok(!low.includes('NaN') && low.includes('>0%</text>'));
});

test('page: Narrative report 1 — hostile text from the data is never markup', () => {
  const p = pageCtx(), X = '<img src=x onerror="alert(1)">';
  const bad = { ...JSON_RP, missedActions: [{ label: X, count: 3 }], byAssociate: [{ associate: X, avg_score: 60, count: 2 }], lowest: [{ date: X, ref: X, who: X, score: 10, issue: X }],
    report: { ...REPORT, period: { ...REPORT.period, label: X, phrase: X }, prev: { label: X, total: 5, avg: 50 }, months: REPORT.months.map(x => ({ ...x, label: X })), groups: { label: X, basis: 'pass', values: [{ name: X, value: 50, count: 1 }] } } };
  const out = p.dashQualityReportHtml(bad, 'psa', lookOf(), p.dashReportModel(bad, 'psa', [], null), filtersOf({ program: X }), false);
  assert.ok(!out.includes('<img') && out.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'));
});

test('page: Narrative report 1 — Month / Quarter / Year set the dashboard filters; View all records opens that form\'s records', () => {
  const p = pageCtx(), m = p.dashReportModel(JSON_RP, 'psa', [], null);
  p.dashQualityReportHtml({ ...JSON_RP, report: { ...REPORT, anchor: '2026-11-01' } }, 'psa', lookOf(), m, filtersOf(), false);   // draws the report: the buttons start from its latest month
  const f = () => J(p.ctx.filters), go = k => { p.rpPeriod(k); return f(); };
  assert.deepEqual([go('month').year, f().month, f().date_from], ['2026', '11', '']);
  assert.deepEqual([go('year').year, f().month, f().date_from, f().date_to], ['2026', 'all', '', '']);
  assert.deepEqual([go('quarter').year, f().month, f().date_from, f().date_to], ['all', 'all', '2026-10-01', '2026-12-31']);
  p.dashQualityReportHtml({ ...JSON_RP, report: { ...REPORT, anchor: '2027-02-01' } }, 'psa', lookOf(), m, filtersOf(), false);
  assert.deepEqual([go('quarter').date_from, f().date_to], ['2027-01-01', '2027-03-31']);
  p.dashQualityReportHtml({ ...JSON_RP, report: { ...REPORT, anchor: '2026-05-01' } }, 'psa', lookOf(), m, filtersOf(), false);
  assert.deepEqual([go('quarter').date_from, f().date_to], ['2026-04-01', '2026-06-30']);
  assert.equal(p.redraws.length, 5, 'each press redraws the dashboard'); assert.ok(p.redraws.every(t => t === 'psa'));
  p.rpPeriod('decade'); assert.equal(p.redraws.length, 5, 'unknown buttons do nothing');
  p.rpViewRecords(); assert.deepEqual([p.ctx.viewed, p.ctx.recordsTab], ['records', 'psa']);
  p.ctx.dashboardMine = true; p.ctx.recordsTab = 'adviser'; p.rpViewRecords(); assert.deepEqual([p.ctx.viewed, p.ctx.recordsTab], ['my-records', 'adviser']);
});

test('page: the Dashboard page shows Narrative report 1 on its own panels, and everybody gets the admin\'s template', () => {
  const dash = grab('async function switchDashboardTab(type){', '\n  if(pick) arrangeDashCards(choice, extras);');
  const at = dash.indexOf("if(look.template === 'report'){");
  assert.ok(at > dash.indexOf('const model = dashReportModel(') && at < dash.indexOf("if(pick && !pick.has('trend'))"), 'decided right after the figures, before any chart code');
  const branch = dash.slice(at, dash.indexOf('return;', at));
  assert.ok(branch.includes("destroyChart('trend'); destroyChart('missed'); destroyChart('by');") && branch.includes('dashExtraKeys.forEach(destroyChart)') && branch.includes("dashQualityReportHtml(json, type, look, model, f, mine)"), 'charts of another template are cleaned up');
  assert.ok(!/localStorage/.test(grab('function dashLook(){', 'const dashStyleKeys')), 'no personal choice is read');
  assert.ok(html.includes('Everyone sees the template you choose') && html.includes('role="radiogroup"') && html.includes('aria-checked="${tpl === k}"'), 'Settings explains and offers the choice');
  // the same template for the Dashboard and for My Stats: both are drawn by switchDashboardTab
  assert.ok(html.includes("async function renderMyDashboardView(main){ return renderDashboardView(main, true); }"));
});

test('page: Narrative report 1 — the month trend scrolls sideways (fixed value axis, newest month first in view) and fits its card', () => {
  const p = pageCtx(), pt = (i, avg = 90 + (i % 5)) => ({ label: 'M' + i, avg, count: 4 });
  const many = Array.from({ length: 30 }, (_, i) => pt(i));
  const svg = p.rpTrendSvg(many, 400);
  assert.ok(svg.includes('class="rp-axis"') && svg.includes('class="rp-trend-scroll" tabindex="0" role="region"'), 'a fixed axis beside a keyboard-reachable scroll area');
  const plotW = Number(/<svg width="(\d+)" height="\d+" viewBox="0 0 \d+ \d+" class="rp-svg"/.exec(svg)[1]);
  assert.ok(plotW >= 30 * 70, 'about 76 px per month — wider than any card, so it scrolls: ' + plotW);
  assert.equal((svg.slice(0, svg.indexOf('rp-print-only')).match(/<circle /g) || []).length, 30, 'every month is there to scroll to');
  const axis = svg.slice(0, svg.indexOf('<div class="rp-trend-scroll"')), plot = svg.slice(svg.indexOf('<div class="rp-trend-scroll"'), svg.indexOf('rp-print-only'));
  assert.ok(/>\d+%<\/text>/.test(axis) && !axis.includes('M0'), 'the % scale lives in the fixed part');
  assert.ok(plot.includes('>M0<') && plot.includes('>M29<') && !/class="rp-ax"[^>]*>\d+%<\/text>/.test(plot), 'the month names live in the scrolling part');
  // few months: no wider than the room the card has, so nothing scrolls
  const few = p.rpTrendSvg(many.slice(0, 3), 900); assert.equal(Number(/<svg width="(\d+)"/.exec(few.slice(few.indexOf('rp-trend-scroll')))[1]), 900);
  // the heading tells people there is more to see only when there is
  const REP = { ...JSON_RP, report: { ...REPORT, months: many } };
  assert.ok(p.dashQualityReportHtml(REP, 'psa', lookOf(), p.dashReportModel(REP, 'psa', [], null), filtersOf(), false).includes('Scroll sideways for earlier months'));
  // fitting: draws again with the card's real width and opens on the newest month; a later resize keeps the person's place
  const host = { clientWidth: 646, dataset: {}, innerHTML: '', sc: { scrollLeft: 0, scrollWidth: 2300, clientWidth: 600 }, querySelector(q) { return q === '.rp-trend-scroll' ? this.sc : null; } };
  const q = pageCtx({ document: { getElementById: id => (id === 'rp-trend-host' ? host : null), querySelector: () => null } });
  q.dashQualityReportHtml(REP, 'psa', lookOf(), q.dashReportModel(REP, 'psa', [], null), filtersOf(), false);
  q.ctx.rpFitTrend(); assert.equal(host.dataset.w, '600', 'card width minus the axis'); assert.equal(host.sc.scrollLeft, 2300, 'first time: newest month in view');
  host.sc.scrollLeft = 500; host.clientWidth = 700; q.ctx.rpFitTrend(); assert.equal(host.dataset.w, '654'); assert.equal(host.sc.scrollLeft, 500, 'after a resize the person stays where they scrolled to');
  const before = host.innerHTML; host.innerHTML = 'untouched'; q.ctx.rpFitTrend(); assert.equal(host.innerHTML, 'untouched', 'same width: nothing is redrawn');
  assert.ok(before.includes('rp-trend-scroll'));
});

test('server: report — the month trend runs from the first audit (at most 60 months), always at least six', async () => {
  await sheets.appendRows('Audits', Array.from({ length: 14 }, (_, i) => { const y = 2025 + Math.floor((9 + i) / 12), m = ((9 + i) % 12) + 1; return audit(i, `${y}-${String(m).padStart(2, '0')}-10`, 80 + i); }));   // Oct 2025 … Nov 2026
  const r = (await stats('admin', 'GET', { type: 'psa', year: '2026', month: '11' })).body.report;
  assert.equal(r.months.length, 14); assert.deepEqual(J([r.months[0].label, r.months[13].label, r.months[0].avg, r.months[13].avg]), ['Oct 2025', 'Nov 2026', 80, 93], 'labels carry the year once the months span two');
  const earlier = (await stats('admin', 'GET', { type: 'psa', year: '2026', month: '3' })).body.report;
  assert.deepEqual(J([earlier.months.length, earlier.months[0].label, earlier.months.at(-1).label]), [6, 'Oct 2025', 'Mar 2026'], 'ends with the chosen month, not today');
  await sheets.appendRows('Audits', Array.from({ length: 70 }, (_, i) => { const idx = 2020 * 12 + i; return audit(100 + i, `${Math.floor(idx / 12)}-${String((idx % 12) + 1).padStart(2, '0')}-05`, 70); }));
  const long = (await stats('admin', 'GET', { type: 'psa' })).body.report;
  assert.ok(long.months.length <= 60 && long.months.length >= 14, 'never more than 60 months: ' + long.months.length);
});

test('page: printing — the scrolling chart is swapped for a paper version (latest 12 months, drawn to fit) so it can never run over the next card', () => {
  const p = pageCtx(), many = Array.from({ length: 40 }, (_, i) => ({ label: `Jan ${2023 + Math.floor(i / 12)}`.replace('Jan', ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][i % 12]), avg: 95 + (i % 4), count: 3 }));
  const svg = p.rpTrendSvg(many, 600), paper = svg.slice(svg.indexOf('class="rp-print-only"'));
  assert.ok(paper.includes('aria-hidden="true"') && paper.includes('class="rp-trend-fit"'), 'a copy meant for paper only; screen readers skip it');
  assert.equal((paper.match(/<circle /g) || []).length, 12, 'the latest 12 months');
  assert.ok(paper.includes('>Apr 26<') && !paper.includes('>Jan 23<') && !paper.includes('>Apr 2026<'), 'short month names that fit side by side');
  const wide = Number(/<svg width="(\d+)"/.exec(paper.slice(paper.indexOf('rp-trend-fit')))[1]);
  assert.ok(wide >= 12 * 50 && wide < 760, 'about 52 px a month ≈ one printed page wide, so it is hardly scaled: ' + wide);
  const css = fs.readFileSync(path.join(here, '..', 'public', 'site.css'), 'utf8'), print = css.slice(css.indexOf('@media print{'));
  assert.ok(/\.rp-print-only\{ display:none; \}/.test(css.slice(0, css.indexOf('@media print{'))), 'hidden on screen');
  assert.ok(/\.rp-trend > \.rp-axis, \.rp-trend > \.rp-trend-scroll\{ display:none !important; \}/.test(print) && /\.rp-print-only\{ display:flex;/.test(print), 'on paper: the scroller goes, the paper copy shows');
  assert.ok(/\.rp-hint\{ display:none; \}/.test(print) && /\.rp-card\{[^}]*overflow:hidden/.test(print), 'no "scroll" hint on paper; a card clips anything that would escape it');
});

test('page: alignment — the paper chart draws its % scale inside itself, and four number cards are 4 across or 2 × 2', () => {
  const p = pageCtx(), months = Array.from({ length: 20 }, (_, i) => ({ label: 'M' + i, avg: 90 + (i % 7), count: 2 }));
  const svg = p.rpTrendSvg(months, 600), paper = svg.slice(svg.indexOf('class="rp-print-only"'));
  assert.ok(!paper.includes('class="rp-axis"'), 'no separate scale beside the paper chart (it would not shrink with it)');
  assert.ok(/>\d+%<\/text>/.test(paper.slice(paper.indexOf('<svg'))) && (paper.match(/<line /g) || []).length >= 2, 'the % labels are in the same picture as the grid lines');
  assert.ok(svg.slice(0, svg.indexOf('class="rp-print-only"')).includes('class="rp-axis"'), 'on screen the scale stays fixed while the months scroll');
  const m = p.dashReportModel(JSON_RP, 'psa', [], null);
  assert.ok(p.dashQualityReportHtml(JSON_RP, 'psa', lookOf(), m, filtersOf(), false).includes('class="rp-kpis rp-k4"'));
  const noPass = { ...JSON_RP, summary: { ...JSON_RP.summary, pass_required: false, pass_mark: null } };
  assert.ok(p.dashQualityReportHtml(noPass, 'psa', lookOf(), p.dashReportModel(noPass, 'psa', [], null), filtersOf(), false).includes('class="rp-kpis rp-k2"'), 'no passing rate: two cards, no gap');
  const css = fs.readFileSync(path.join(here, '..', 'public', 'site.css'), 'utf8');
  assert.ok(/\.rp-k4\{ grid-template-columns:repeat\(4/.test(css) && /@media \(max-width:1000px\)\{ \.rp-k4\{ grid-template-columns:repeat\(2/.test(css));
});

/* ───────── printing for an executive reader ───────── */
test('page: the trend scale is zoomed to the data in 1 / 2 / 5 / 10 / 20 point steps, and every point carries its exact value', () => {
  const p = pageCtx(), pt = (v, i) => ({ label: 'M' + i, avg: v, count: 3 });
  const ticks = (svg) => [...svg.slice(0, svg.indexOf('class="rp-trend-scroll"')).matchAll(/class="rp-ax">(\d+)%<\/text>/g)].map(x => Number(x[1]));
  // scores that sit at 99%: a 97–100 scale in 1-point steps (a 0–100 or 80–100 scale would draw a ruler)
  const high = [99.8, 99.7, 99.8, 99.9, 99.9, 99.4, 99.2, 98.9, 99.4, 99.1, 99.4, 99.3].map(pt);
  assert.deepEqual(J(ticks(p.rpTrendSvg(high, 600))), [97, 98, 99, 100], 'bottom to top');
  assert.ok(ticks(p.rpTrendSvg(high, 600)).length <= 6);
  // a wider spread gets coarser steps, never more than 6 gridlines, never outside 0–100
  assert.deepEqual(J(ticks(p.rpTrendSvg([81, 82.5, 84, 83, 84.3, 86.4].map(pt), 600))), [75, 80, 85, 90]);
  assert.deepEqual(J(ticks(p.rpTrendSvg([5, 20, 12].map(pt), 600))), [0, 10, 20, 30]);
  for (const vals of [[100, 100], [0, 0], [100, 40, 55], [50.5, 51.5], [88]]) { const t = ticks(p.rpTrendSvg(vals.map(pt), 600)); assert.ok(t.length >= 2 && t.length <= 6 && Math.min(...t) >= 0 && Math.max(...t) <= 100, JSON.stringify(vals) + ' → ' + t); }
  // the paper copy labels every month (the screen one shows the soft labels too, but the paper has no hover): 12 points, 12 values
  const svg = p.rpTrendSvg(high, 600), paper = svg.slice(svg.indexOf('class="rp-print-only"'));
  assert.equal((paper.match(/class="rp-lbl(?: rp-lbl-soft)?">[\d.]+%<\/text>/g) || []).length, 12);
  assert.ok(paper.includes('>98.9%<') && paper.includes('>99.9%<'));
});

test('page: the paper caption names the scale (and "latest 12 months" when older ones are left out); the toolbar and filters stay off the paper', () => {
  const p = pageCtx(), m = p.dashReportModel(JSON_RP, 'psa', [], null);
  const high = (n) => Array.from({ length: n }, (_, i) => ({ label: 'M' + i, avg: 99 + (i % 3) / 2, count: 5 }));
  const out = (n) => { const j = { ...JSON_RP, report: { ...REPORT, months: high(n) } }; return p.dashQualityReportHtml(j, 'psa', lookOf(), p.dashReportModel(j, 'psa', [], null), filtersOf(), false); };
  assert.match(out(12), /rp-print-cap">scale 98%–100%</);
  assert.match(out(30), /rp-print-cap">Latest 12 months · scale 98%–100%</);
  assert.ok(out(6).includes('Printed ') && out(6).includes('class="rp-printed"'), 'the report says when it was printed');
  assert.ok(html.includes('id="db-toolbar"') && html.includes("tb.classList.toggle('no-print', look.template === 'report')"), 'the form picker + Filters button are left off only for this template (the others do not name their form themselves)');
  // dark mode: paper is always white
  const classes = new Set(['dark']), listeners = {}, doc = { documentElement: { classList: { contains: c => classes.has(c), add: c => classes.add(c), remove: c => classes.delete(c) } }, getElementById: () => null, querySelector: () => null };
  pageCtx({ document: doc, window: { addEventListener: (t, fn) => { listeners[t] = fn; } } });
  assert.ok(listeners.beforeprint && listeners.afterprint);
  listeners.beforeprint(); assert.ok(!classes.has('dark'), 'light while printing'); listeners.afterprint(); assert.ok(classes.has('dark'), 'back to dark afterwards');
  classes.delete('dark'); listeners.beforeprint(); listeners.afterprint(); assert.ok(!classes.has('dark'), 'a light portal stays light');
});

test('css: the printed page — A4 margins, no page furniture, a light summary, four cards across, the chart full width, associates beside missed criteria', () => {
  const css = fs.readFileSync(path.join(here, '..', 'public', 'site.css'), 'utf8'), print = css.slice(css.indexOf('@media print{'));
  assert.ok(/@page\{ margin:12mm; \}/.test(css));
  assert.ok(/\.no-print, #site-header, #sidebar-nav, #page-intro, #mobile-nav, #drawer-nav, \.dl-bar, #site-footer, \[id\^="chatbot"\]\{ display:none !important; \}/.test(print), 'header, menus, footer help line and chat button');
  assert.ok(/\.rp-hero\{ background:#fff !important;/.test(print) && /\.rp-hero::before, \.rp-hero::after\{ display:none; \}/.test(print), 'a light summary box: no ink-heavy navy block');
  assert.ok(/\.rp-kpis, \.rp-k4\{ grid-template-columns:repeat\(4/.test(print), 'four number cards across, not 2 × 2');
  assert.ok(/\.rp-row, \.rp-row-a\{[^}]*grid-template-columns:minmax\(0, 1fr\)/.test(print), 'trend and pass/fail each get the full width');
  assert.ok(/\.rp-row-b:not\(\.rp-row-one\)\{ grid-template-columns:repeat\(2/.test(print), 'associates | most missed side by side');
  assert.ok(/\.rp-table tr\{ break-inside:avoid; \}/.test(print) && /\.rp-card\{[^}]*break-inside:avoid/.test(print), 'no card or table row is cut by a page break');
  assert.ok(/\.rp-printed, \.rp-print-cap\{ display:none; \}/.test(css.slice(0, css.indexOf('@media print{'))), 'both only appear on paper');
});

/* ───────── Needs attention: every audit below 100% ───────── */
const fld = (key, label, extra = {}) => ({ key, label, type: 'text', required: false, ...extra });
const defOf = (fields, extra = {}) => ({ detailFields: fields, personKey: 'person', identifierKey: 'ref', sections: [{ id: 's1', title: 'S', items: [{ id: 'i1', title: 'Process followed', short: 'Process', mode: 'compliance' }, { id: 'i2', title: 'Notes recorded', mode: 'compliance' }] }], ...extra });
const keysOf = def => S.attentionColumns(def).map(c => c.key);

test('server: attention columns follow the form — only the ones it has — for built-in forms, forms built today and forms built tomorrow', () => {
  // the built-ins
  const psa = S.attentionColumns(F.builtinDefinition('psa')), adv = S.attentionColumns(F.builtinDefinition('adviser'));
  assert.deepEqual(J(psa.map(c => c.key)), ['who', 'ref', 'client', 'program', 'case', 'date', 'score', 'issue', 'comment']);
  assert.deepEqual(J(psa.map(c => c.label)), ['Policy Service Associate', 'Policy Number', "Client's Name", 'Program', 'Case Type', 'Date of audit', 'Score', 'Main issue', 'Comment']);
  assert.deepEqual(J(adv.map(c => c.key)), ['who', 'ref', 'client', 'date', 'score', 'issue', 'comment'], 'the Adviser form has no Program or Case Type: no such columns');
  // a minimal admin-built form: person + reference only
  const small = defOf([fld('person', 'Person Audited', { type: 'ref', ref: 'associate' }), fld('ref', 'Reference Number')]);
  assert.deepEqual(J(S.attentionColumns(small).map(c => [c.key, c.label])), [['who', 'Person Audited'], ['ref', 'Reference Number'], ['date', 'Date of audit'], ['score', 'Score'], ['issue', 'Main issue'], ['comment', 'Comment']]);
  // an admin-built form with the extras, found by key, by reference list or by label — whatever the admin called them
  const rich = defOf([fld('person', 'Claimant', { type: 'ref', ref: 'associate' }), fld('ref', 'Claim No.'), fld('cust', 'Customer Name'), fld('prog', 'Business Line', { type: 'ref', ref: 'program' }), fld('kind', 'Case Type', { type: 'select', options: ['A', 'B'] })]);
  assert.deepEqual(J(keysOf(rich)), ['who', 'ref', 'client', 'program', 'case', 'date', 'score', 'issue', 'comment']);
  assert.deepEqual(J(S.attentionColumns(rich).filter(c => ['client', 'program', 'case'].includes(c.key)).map(c => c.label)), ['Customer Name', 'Business Line', 'Case Type'], 'each column carries the form\'s own wording');
  // a removed field is not a column; a field is never used twice; the person / reference fields never become "client"
  const gone = defOf([fld('person', 'Client Name', { type: 'ref', ref: 'associate' }), fld('ref', 'Program'), fld('cn', 'Client Name', { removed: true }), fld('program', 'Program', { removed: true })]);
  assert.deepEqual(J(keysOf(gone)), ['who', 'ref', 'date', 'score', 'issue', 'comment']);
  // a form with no person / reference set up still gets a table
  assert.deepEqual(J(keysOf({ detailFields: [] })), ['who', 'date', 'score', 'issue', 'comment']);
  assert.deepEqual(J(keysOf({})), ['who', 'date', 'score', 'issue', 'comment']);
  assert.ok(!/Client Name/.test(JSON.stringify(S.attentionColumns(defOf([fld('person', 'P'), fld('ref', 'R'), fld('remarks', 'Client remarks')])))), '"Client remarks" is not a client NAME');
});

test('server: attention rows — only audits below 100%, lowest first, every missed action, the overall comment plus comments under criteria, values from the stored columns or the details', () => {
  const def = defOf([fld('person', 'Person Audited'), fld('ref', 'Reference'), fld('client_name', 'Client Name'), fld('program', 'Program', { type: 'ref', ref: 'program' }), fld('case_type', 'Case Type', { type: 'select', options: ['MTA', 'Renewal'] })]);
  const form = { id: 'form_x', definition: def };
  const mk = (id, score, date, over = {}) => ({ id, date_of_assessment: date, score, person_name: 'P' + id, identifier: 'REF-' + id, missed_actions: 'None', comments: '', details: JSON.stringify({ client_name: 'Client ' + id, program: 'Cactus', case_type: 'MTA' }), ...over });
  const rows = [mk('a', 100, '2026-11-01'), mk('b', 99.5, '2026-11-02', { missed_actions: 'Wrong data Entry|Missing CRM Note|Process not Followed', comments: 'Overall note' }),
    mk('c', 80, '2026-11-03'), mk('d', 80, '2026-11-09'), mk('e', '', '2026-11-04'), mk('f', 'abc', '2026-11-05'), mk('g', 99.99, '2026-10-01'),
    mk('h', 70, '2026-11-06', { comments: '', details: JSON.stringify({ client_name: 'Client h', _item_comments: { i1: 'Skipped the step', i2: '  ', zz: 'Orphan note' } }) })];
  const t = S.attentionTable(form, rows, { ref: 'identifier', who: 'person_name' });
  assert.equal(t.total, 5, '100%, no score and a non-number score are not "below 100%"; 99.99 is');
  assert.deepEqual(J(t.rows.map(r => r.score)), [70, 80, 80, 99.5, 99.99], 'lowest first');
  assert.deepEqual(J(t.rows.map(r => r.who)), ['Ph', 'Pd', 'Pc', 'Pb', 'Pg'], 'ties: the newest first');
  const b = t.rows.find(r => r.who === 'Pb');
  assert.deepEqual(J(b), { date: '2026-11-02', who: 'Pb', score: 99.5, comment: 'Overall note', ref: 'REF-b', client: 'Client b', program: 'Cactus', case: 'MTA', issue: 'Wrong data Entry, Missing CRM Note, Process not Followed' }, 'every missed action, not just two');
  assert.equal(t.rows[0].comment, 'Process: Skipped the step · Orphan note', 'comments under criteria use the criterion\'s short name; empty ones are left out');
  assert.equal(t.rows[0].case, '', 'a value the record does not have is empty, not "undefined"');
  assert.deepEqual(J(t.columns.map(c => c.key)), ['who', 'ref', 'client', 'program', 'case', 'date', 'score', 'issue', 'comment']);
  // long comments are shortened; a huge dashboard is capped (the lowest rows are kept) but says how many there really are
  const long = S.attentionTable(form, [mk('x', 50, '2026-11-01', { comments: 'w '.repeat(500) })], { ref: 'identifier', who: 'person_name' }).rows[0].comment;
  assert.ok(long.length <= 600 && long.endsWith('…'));
  const many = Array.from({ length: S.ATTENTION_MAX + 50 }, (_, i) => mk('r' + i, 90 + (i % 9), '2026-11-01'));
  const big = S.attentionTable(form, many, { ref: 'identifier', who: 'person_name' });
  assert.deepEqual([big.rows.length, big.total], [S.ATTENTION_MAX, S.ATTENTION_MAX + 50]);
  assert.ok(big.rows.every((r, i) => i === 0 || big.rows[i - 1].score <= r.score), 'the cap keeps the lowest');
  // nothing below 100%: an empty list, columns still there
  const none = S.attentionTable(form, [mk('a', 100, '2026-11-01')], { ref: 'identifier', who: 'person_name' }); assert.deepEqual([none.rows.length, none.total, none.columns.length], [0, 0, 9]);
});

test('server: the stats of the PSA, Adviser and an admin-built form all carry the table (filters apply; the five-lowest list is unchanged)', async () => {
  await sheets.appendRows('Audits', [audit(1, '2026-11-02', 100), audit(2, '2026-11-03', 92, { client_name: 'Maria Santos', comments: 'Late reply', missed_actions: 'Process not Followed|Wrong data Entry' }), audit(3, '2026-11-04', 99.3, { case_type: 'Renewal', program: 'Orchid' }), audit(4, '2026-10-04', 60)]);
  const all = (await stats('admin', 'GET', { type: 'psa' })).body;
  assert.equal(all.attention.total, 3); assert.deepEqual(J(all.attention.rows.map(r => r.score)), [60, 92, 99.3]);
  assert.deepEqual(J(all.attention.rows[1]), { date: '2026-11-03', who: 'Assoc A', score: 92, comment: 'Late reply', ref: 'PER-2', client: 'Maria Santos', program: 'Cactus', case: 'MTA', issue: 'Process not Followed, Wrong data Entry' });
  assert.equal(all.lowest.length, 4, 'the older five-lowest list is still sent, unchanged (it counts every audit, 100% ones too)');
  const nov = (await stats('admin', 'GET', { type: 'psa', year: '2026', month: '11' })).body.attention; assert.deepEqual(J(nov.rows.map(r => r.score)), [92, 99.3], 'follows the period');
  const ren = (await stats('admin', 'GET', { type: 'psa', case_type: 'Renewal' })).body.attention; assert.deepEqual(J([ren.total, ren.rows[0].program]), [1, 'Orchid'], 'and the other filters');
  await sheets.appendRows('AdviserAudits', [{ adviser_name: 'Adv 1', policy_number: 'A-1', client_name: 'Li Wei', date_of_assessment: '2026-11-05', auditor: 'Au', score: 66.67, comments: 'Wrong adviser', missed_actions: 'Incorrect referring adviser', month_name: 'November', week_of_year: 45, week_of_month: 1, year: 2026 }]);
  const adv = (await stats('admin', 'GET', { type: 'adviser' })).body.attention;
  assert.deepEqual(J(adv.columns.map(c => c.key)), ['who', 'ref', 'client', 'date', 'score', 'issue', 'comment']);
  assert.deepEqual(J(adv.rows[0]), { date: '2026-11-05', who: 'Adv 1', score: 66.67, comment: 'Wrong adviser', ref: 'A-1', client: 'Li Wei', issue: 'Incorrect referring adviser' });
  const created = (await call(formsApi, 'admin', 'POST', {}, { name: 'Claims review' })).body.form;
  const answers = Object.fromEntries(created.definition.sections.flatMap(s => s.items.map((it, i) => [it.id, i === 0 ? '0' : '1'])));
  const sent = await call(formsApi, 'aud', 'POST', { records: '1', form: created.id }, { fields: { date_of_assessment: '2026-11-05', auditor: 'Ann', reference_no: 'CL-7', person_audited: 'Juan' }, answers, comments: 'Missed the deadline', missedActions: [] });
  assert.equal(sent.code, 200, JSON.stringify(sent.body));
  const custom = (await stats('admin', 'GET', { type: created.id })).body.attention;
  assert.deepEqual(J(custom.columns.map(c => c.key)), ['who', 'ref', 'date', 'score', 'issue', 'comment'], 'the starter form has no client / program / case type');
  assert.deepEqual(J([custom.total, custom.rows[0].who, custom.rows[0].ref, custom.rows[0].comment, custom.rows[0].score < 100]), [1, 'Juan', 'CL-7', 'Missed the deadline', true]);
  assert.equal(custom.columns[0].label, 'Person Audited'); assert.equal(custom.columns[1].label, 'Reference Number');
});

const ATTN_COLS = [['who', 'Policy Service Associate'], ['ref', 'Policy Number'], ['client', "Client's Name"], ['program', 'Program'], ['case', 'Case Type'], ['date', 'Date of audit'], ['score', 'Score'], ['issue', 'Main issue'], ['comment', 'Comment']].map(([key, label]) => ({ key, label }));
const attnRow = (i, over = {}) => ({ date: '2026-12-' + String(1 + (i % 28)).padStart(2, '0'), who: 'Assoc ' + i, score: 99 - (i % 40), comment: 'Comment ' + i, ref: 'DPK' + (1000 + i), client: 'Client ' + i, program: 'Cactus', case: 'MTA', issue: 'Process not Followed', ...over });
const attnJson = (n, over = {}) => ({ ...JSON_RP, attention: { columns: ATTN_COLS, rows: Array.from({ length: n }, (_, i) => attnRow(i)), total: n, ...over }, summary: { ...JSON_RP.summary } });

test('page: the Needs attention table — a column per thing the form has, every audit below 100%, in the form\'s own wording', () => {
  const p = pageCtx(), out = p.dashAttentionBlock(attnJson(3), 85);
  for (const h of ['Policy Service Associate', 'Policy Number', 'Program', 'Case Type', 'Date of audit', 'Score', 'Main issue', 'Comment']) assert.ok(out.includes(`<span>${h}</span>`) && out.includes(`>${h}</span><i class="fa-solid fa-sort"`), h);   // the heading is a sort button now: its label sits inside it
  assert.ok(/<span>Client.{1,6}s Name<\/span>/.test(out), "Client's Name");
  assert.equal((out.match(/<th /g) || []).length, 9);
  assert.ok(out.includes('3 audits scored below 100% · lowest first') && out.includes('Needs attention — lowest-scoring audits'));
  assert.ok(out.includes('1 Dec 2026') && out.includes('DPK1000') && out.includes('Client 0') && out.includes('Cactus') && out.includes('MTA') && out.includes('Comment 0') && out.includes('Process not Followed'));
  assert.ok(out.includes('<b class="rp-score rp-ok">99%</b>') && out.includes('<b class="rp-score rp-low">97%</b>') === false, '99% is above the 85 pass mark; 97 too');
  assert.ok(p.dashAttentionBlock(attnJson(1, { rows: [attnRow(0, { score: 70 })] }), 85).includes('rp-score rp-low">70%'), 'below the pass mark is orange');
  assert.ok(!p.dashAttentionBlock(attnJson(1, { rows: [attnRow(0, { score: 70 })] }), null).includes('rp-low'), 'a form with no pass mark colours nothing');
  assert.ok(p.dashAttentionBlock(attnJson(1), 85).includes('1 audit scored below 100% · lowest first'));
  // only the columns the form has
  const slim = { ...attnJson(2), attention: { columns: ATTN_COLS.filter(c => ['who', 'ref', 'date', 'score', 'issue', 'comment'].includes(c.key)), rows: [attnRow(0), attnRow(1)], total: 2 } };
  const sOut = p.dashAttentionBlock(slim, 85); assert.equal((sOut.match(/<th /g) || []).length, 6); assert.ok(!sOut.includes('Client') && !sOut.includes('Program') && !sOut.includes('Case Type'));
  // empty cells are a dash; empty list is good news; capped lists say so
  assert.ok(p.dashAttentionBlock(attnJson(1, { rows: [attnRow(0, { comment: '', client: '', issue: '' })] }), 85).includes('<td class="attn-c-comment">—</td>'));
  const none = p.dashAttentionBlock(attnJson(0), 85); assert.ok(none.includes('Every audit in this period scored 100%.') && !none.includes('<table'));
  assert.ok(p.dashAttentionBlock(attnJson(3, { total: 5000 }), 85).includes('The lowest 3 of 5,000 audits that scored below 100%'));
  // a year is always shown (the list can span years), and nothing from the data is markup
  assert.ok(p.dashAttentionBlock(attnJson(1, { rows: [attnRow(0, { date: '2025-12-30' })] }), 85).includes('30 Dec 2025'));
  const X = '<img src=x onerror="alert(1)">', bad = p.dashAttentionBlock({ attention: { columns: [...ATTN_COLS.slice(0, 2), { key: 'date', label: X }, { key: 'score', label: 'Score' }, { key: 'comment', label: X }], rows: [{ who: X, ref: X, date: X, score: 50, comment: X }], total: 1 } }, 85);
  assert.ok(!bad.includes('<img') && bad.includes('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;'));
});

test('page: paging and search — 20 at a time on screen, searching every column, and print shows every row', () => {
  const p = pageCtx(), texts = Array.from({ length: 57 }, (_, i) => `assoc ${i} dpk${1000 + i} ${i % 2 ? 'orchid' : 'cactus'}`);
  let w = p.attnWindow(texts, '', 0, 20); assert.deepEqual([w.pages, w.page, w.count, w.shown.size, p.attnInfoText(w, 20)], [3, 0, 57, 20, 'Showing 1–20 of 57']);
  w = p.attnWindow(texts, '', 2, 20); assert.deepEqual([w.page, w.shown.size, p.attnInfoText(w, 20)], [2, 17, 'Showing 41–57 of 57']);
  w = p.attnWindow(texts, '', 99, 20); assert.equal(w.page, 2, 'a page past the end is the last page'); w = p.attnWindow(texts, '', -3, 20); assert.equal(w.page, 0);
  w = p.attnWindow(texts, 'ORCHID', 0, 20); assert.deepEqual([w.count, w.pages, p.attnInfoText(w, 20)], [28, 2, 'Showing 1–20 of 28'], 'case-insensitive, any column');
  w = p.attnWindow(texts, '  dpk1007 ', 0, 20); assert.deepEqual([w.count, J(w.hits)], [1, [7]], 'spaces around the search are ignored');
  w = p.attnWindow(texts, 'nothing like this', 0, 20); assert.deepEqual([w.count, w.pages, w.page, p.attnInfoText(w, 20)], [0, 1, 0, 'No audits match your search']);
  // the first screen: 20 rows visible, the rest paged away; Next is on, Previous is off
  const out = p.dashAttentionBlock(attnJson(57), 85);
  assert.equal((out.match(/class="attn-row"/g) || []).length, 20); assert.equal((out.match(/class="attn-row attn-off"/g) || []).length, 37);
  assert.ok(out.includes('Showing 1–20 of 57') && /id="attn-prev"[^>]*disabled/.test(out) && !/id="attn-next"[^>]*disabled/.test(out));
  assert.ok(/id="attn-next"[^>]*disabled/.test(p.dashAttentionBlock(attnJson(12), 85)), 'one page: nothing to go to');
  // the controls change the rows (a small stand-in for the page)
  const trs = Array.from({ length: 57 }, () => { const c = new Set(); return { classList: { toggle: (k, on) => { if(on) c.add(k); else c.delete(k); } }, has: k => c.has(k) }; }), els = { 'attn-info': { textContent: '' }, 'attn-prev': { disabled: false }, 'attn-next': { disabled: false }, 'attn-none': { hidden: true } };
  const q = pageCtx({ document: { querySelectorAll: () => trs, getElementById: id => els[id] || null, querySelector: () => null } });
  q.dashAttentionBlock(attnJson(57), 85);   // draws the table: remembers its rows for searching
  q.attnApply(); assert.deepEqual([trs.filter(t => t.has('attn-off')).length, trs.filter(t => t.has('attn-miss')).length, els['attn-info'].textContent, els['attn-prev'].disabled, els['attn-next'].disabled], [37, 0, 'Showing 1–20 of 57', true, false]);
  q.attnGo(1); q.attnGo(1); assert.deepEqual([els['attn-info'].textContent, els['attn-next'].disabled, trs.slice(40).every(t => !t.has('attn-off'))], ['Showing 41–57 of 57', true, true]);
  q.attnGo(5); assert.equal(els['attn-info'].textContent, 'Showing 41–57 of 57', 'cannot go past the end');
  q.attnSearch('Assoc 7'); assert.deepEqual([trs.filter(t => t.has('attn-miss')).length, els['attn-info'].textContent, els['attn-none'].hidden], [56, 'Showing 1–1 of 1', true], 'a search starts on page 1; rows that do not match are hidden (also on paper)');
  q.attnSearch('zzzz'); assert.deepEqual([els['attn-none'].hidden, els['attn-info'].textContent], [false, 'No audits match your search']);
  q.attnSearch(''); assert.deepEqual([trs.filter(t => t.has('attn-miss')).length, trs.filter(t => t.has('attn-off')).length, els['attn-none'].hidden], [0, 37, true]);
});

test('page: both Narrative reports use the table; an older server (no `attention`) keeps the old five-lowest list', () => {
  const p = pageCtx(), m = p.dashReportModel(JSON_RP, 'psa', [], null), J2 = attnJson(30);
  const rep = p.dashQualityReportHtml(J2, 'psa', lookOf(), p.dashReportModel(J2, 'psa', [], null), filtersOf(), false);
  assert.ok(rep.includes('class="rp-card rp-attn rp-attn-wide"') && rep.includes('id="attn-body"') && rep.includes('Search these audits…') && rep.includes('View all records') && rep.includes('Showing 1–20 of 30'));
  assert.ok(!p.dashQualityReportHtml(J2, 'psa', lookOf(['attention']), p.dashReportModel(J2, 'psa', [], null), filtersOf(), false).includes('attn-body'), 'still a part the admin can leave out');
  const clean = attnJson(0); assert.ok(p.dashQualityReportHtml(clean, 'psa', lookOf(), p.dashReportModel(clean, 'psa', [], null), filtersOf(), false).includes('Every audit in this period scored 100%.'));
  assert.ok(!p.dashQualityReportHtml(clean, 'psa', lookOf(), p.dashReportModel(clean, 'psa', [], null), filtersOf(), false).includes('rp-attn-wide'), 'nothing to print: no landscape page');
  // Narrative report 2
  const nar = p.dashAttentionHtml(J2); assert.ok(nar.includes('class="card p-4 mt-4 rp-attn rp-attn-wide"') && nar.includes('id="attn-body"') && nar.includes('Policy Number'));
  const old = p.dashAttentionHtml({ lowest: JSON_RP.lowest }); assert.ok(old.includes('<th>Reference</th>') && !old.includes('attn-body'), 'old server: the old table');
  assert.equal(p.dashAttentionHtml({}), '');
  const legacy = p.dashQualityReportHtml(JSON_RP, 'psa', lookOf(), m, filtersOf(), false); assert.ok(legacy.includes('The 2 lowest scores in this period') && !legacy.includes('attn-body'));
});

test('css: the attention table — wide table scrolls on screen, prints every row on its own landscape page, header repeated', () => {
  const css = fs.readFileSync(path.join(here, '..', 'public', 'site.css'), 'utf8'), screen = css.slice(0, css.indexOf('@media print{')), print = css.slice(css.indexOf('@media print{'));
  assert.ok(/@page wide\{ size:A4 landscape;/.test(screen) && /\.rp-attn-wide\{ page:wide; \}/.test(screen));
  assert.ok(/\.attn-off, \.attn-miss\{ display:none; \}/.test(screen) && /\.attn-comment\{ display:-webkit-box; -webkit-line-clamp:3;/.test(screen), 'on screen: paged-away rows are hidden, a comment shows 3 lines (full text on hover)');
  assert.ok(/\.attn-off\{ display:table-row !important; \} \.attn-miss\{ display:none !important; \}/.test(print), 'on paper: paging is ignored, a search is respected');
  assert.ok(/\.attn-table thead\{ display:table-header-group; \}/.test(print) && /table-layout:fixed/.test(print) && /\.rp-attn\{ break-inside:auto; overflow:visible; \}/.test(print), 'the table may span many pages, with its header on each');
  assert.ok(/\.rp\{ display:block; \}/.test(print), 'a page name only works on a block, not on a flex item');
});

/* ───────── a template for each form (Settings → Dashboard data → Apply to → a form) ───────── */
test('server: each form can have its own template, hidden parts and target — invalid or unknown ones are dropped', async () => {
  const forms = new Map([['psa', {}], ['adviser', {}]]);
  const clean = i => S.sanitizeDashboardData(i, forms);
  assert.deepEqual(J(clean({ styles: { psa: { template: 'scorecard', hidden: ['gauge', 'bogus', 'gauge'], target: '90' }, adviser: { template: 'report' } } }).styles),
    { psa: { template: 'scorecard', hidden: ['gauge'], target: 90 }, adviser: { template: 'report' } });
  assert.deepEqual(J(clean({ styles: { psa: { template: 'narrative' } } }).styles), { psa: { template: 'narrative' } }, 'an explicit Narrative report 2 is kept: it overrides a different All-dashboards template');
  assert.ok(!('styles' in clean({ styles: { ghost: { template: 'report' } } })), 'a form that does not exist is dropped');
  for (const bad of [{ psa: {} }, { psa: { template: 'weird' } }, { psa: { hidden: ['charts'] } }, { psa: null }, { psa: 'report' }, [], 'x', null]) assert.ok(!('styles' in clean({ styles: bad })), 'dropped: ' + JSON.stringify(bad));
  assert.ok(!('target' in clean({ styles: { psa: { template: 'scorecard', target: 30 } } }).styles.psa), 'target out of range');
  assert.deepEqual(J(S.sanitizeDashboardData({ styles: { anything: { template: 'report' } } }).styles), { anything: { template: 'report' } }, 'reading what is stored does not look forms up');
});

test('server: an Executive Administrator saves a template per form; everyone reads it; the All-dashboards template is untouched', async () => {
  const put = await stats('admin', 'PUT', { dashboard_data: '1' }, { data: { all: [], template: 'scorecard', styles: { psa: { template: 'report', hidden: ['missed'] }, adviser: { template: 'narrative' } } } });
  assert.equal(put.code, 200, JSON.stringify(put.body));
  assert.equal(put.body.data.template, 'scorecard');
  assert.deepEqual(J(put.body.data.styles), { psa: { template: 'report', hidden: ['missed'] }, adviser: { template: 'narrative' } });
  const read = await stats('aud', 'GET', { dashboard_data: '1' });
  assert.deepEqual(J(read.body.data.styles), { psa: { template: 'report', hidden: ['missed'] }, adviser: { template: 'narrative' } });
  const clear = await stats('admin', 'PUT', { dashboard_data: '1' }, { data: { all: [], template: 'scorecard' } });
  assert.ok(!('styles' in clear.body.data), 'no entries = every form follows All dashboards again');
  assert.equal(clear.body.data.template, 'scorecard');
});

test('server: an Operations Administrator changes the template only of its own forms', async () => {
  await stats('admin', 'PUT', { dashboard_data: '1' }, { data: { all: [], template: 'scorecard', styles: { adviser: { template: 'report' } } } });
  const sub = await stats('ops', 'PUT', { dashboard_data: '1' }, { data: { all: [], forms: {}, template: 'report', styles: { psa: { template: 'scorecard', target: 92 }, adviser: { template: 'narrative' } } } });
  assert.equal(sub.code, 200, JSON.stringify(sub.body));
  assert.deepEqual(J(sub.body.data.styles), { adviser: { template: 'report' }, psa: { template: 'scorecard', target: 92 } }, 'psa (its own) changed, adviser (not its own) stayed as it was');
  assert.equal(sub.body.data.template, 'scorecard', 'the All-dashboards template stays as the Executive Administrator left it');
  const off = await stats('ops', 'PUT', { dashboard_data: '1' }, { data: { all: [], forms: {} } });
  assert.deepEqual(J(off.body.data.styles), { adviser: { template: 'report' } }, 'it can also hand its form back to All dashboards');
});

test('page: a form with its own template shows it; every other form follows All dashboards', () => {
  const p = pageCtx();
  p.ctx.dashData = { template: 'scorecard', hidden: ['charts'], target: 88, styles: { psa: { template: 'report', hidden: ['missed'] }, claims: { template: 'narrative', target: 70 } } };
  const lookOfForm = id => { p.ctx.currentDashType = id; const l = p.dashLook(); return [l.template, [...l.hidden], l.target]; };
  assert.deepEqual(lookOfForm('psa'), ['report', ['missed'], null], 'its own choices — not mixed with the default ones');
  assert.deepEqual(lookOfForm('claims'), ['narrative', [], 70], 'an explicit Narrative report 2 beats a different default');
  assert.deepEqual(lookOfForm('adviser'), ['scorecard', ['charts'], 88], 'no entry = All dashboards');
  p.ctx.dashData = { styles: { psa: { template: 'weird', target: 30 } } }; assert.deepEqual([lookOfForm('psa')[0], lookOfForm('psa')[2]], ['narrative', null], 'a bad value never breaks it');
  p.ctx.dashData = { template: 'report' }; assert.equal(lookOfForm('psa')[0], 'report', 'data saved before this existed still works');
  const keys = vm.createContext({}); vm.runInContext('const dashStyleKeys = ' + grab('const dashStyleKeys = ', '\nconst dashRedraw').replace('const dashStyleKeys = ', '') + '\nthis.f = dashStyleKeys;', keys);
  assert.deepEqual(J(keys.f({ template: 'scorecard', styles: { psa: { template: 'report' } } })), { template: 'scorecard', styles: { psa: { template: 'report' } } }, 'loading, saving and the draft all carry the per-form templates');
  assert.deepEqual(J(keys.f({ styles: {} })), {});
});

test('page: Settings offers the template for every form, with "Same as All dashboards"', () => {
  assert.ok(html.includes("${isAll ? styleHtml : ''}${isAll ? '' : formStyleHtml}"), 'All dashboards keeps its own panel; a form gets its own');
  assert.ok(html.includes("ddFormTemplate('${k}')") && html.includes("ddFormTemplate('')") && html.includes("ddFormBlock('${id}', this.checked)") && html.includes('onchange="ddFormTarget(this.value)"'), 'the controls exist');
  const ctx = vm.createContext({ ddDraft: {}, ddScope: 'psa', paintDataSettings: () => {}, DASH_TEMPLATE_LABELS: { report: 'R', narrative: 'N', scorecard: 'S' } });
  vm.runInContext(grab('function ddFormPut(patch){', 'async function ddSave(') + '\nthis.t = ddFormTemplate; this.b = ddFormBlock; this.g = ddFormTarget;', ctx);
  const j = () => J(ctx.ddDraft);
  ctx.b('charts', false); ctx.g('90'); assert.deepEqual(j(), {}, 'the parts and target need a template of its own first');
  ctx.t('scorecard'); assert.deepEqual(j(), { styles: { psa: { template: 'scorecard' } } });
  ctx.t('narrative'); assert.deepEqual(j(), { styles: { psa: { template: 'narrative' } } }, 'Narrative report 2 is stored for a form: it may differ from the default');
  ctx.t('scorecard'); ctx.b('gauge', false); ctx.g('88.46'); assert.deepEqual(j(), { styles: { psa: { template: 'scorecard', hidden: ['gauge'], target: 88.5 } } });
  ctx.b('gauge', true); ctx.g('30'); assert.deepEqual(j(), { styles: { psa: { template: 'scorecard' } } });
  ctx.ddScope = 'adviser'; ctx.t('report'); assert.deepEqual(Object.keys(j().styles), ['psa', 'adviser'], 'each form keeps its own');
  ctx.ddScope = 'psa'; ctx.t('weird'); assert.equal(j().styles.psa.template, 'scorecard', 'an unknown template is ignored');
  ctx.t(''); ctx.ddScope = 'adviser'; ctx.t(''); assert.deepEqual(j(), {}, 'back to All dashboards: nothing is stored');
  ctx.ddScope = 'all'; ctx.t('report'); assert.deepEqual(j(), {}, 'it never touches the All-dashboards choice');
});

/* ───────── Needs attention: every column can be sorted ───────── */
test('page: attnOrder — numbers as numbers, text naturally, blanks last, ties keep the original order', () => {
  const p = pageCtx(), cols = ATTN_COLS;
  const rows = [attnRow(0, { score: 90, ref: 'DPK1007', comment: '' }), attnRow(1, { score: 100 - 1, ref: 'DPK999', comment: 'b' }), attnRow(2, { score: 90, ref: 'dpk1000', comment: 'A' }), attnRow(3, { score: 5, ref: '', comment: 'c' })];
  assert.deepEqual(J(p.attnOrder(rows, cols, 'score', 'asc')), [3, 0, 2, 1], 'ascending; the two 90s keep their order');
  assert.deepEqual(J(p.attnOrder(rows, cols, 'score', 'desc')), [1, 0, 2, 3], 'descending; the two 90s still keep their order');
  assert.deepEqual(J(p.attnOrder([attnRow(0, { score: 9 }), attnRow(1, { score: 10 }), attnRow(2, { score: 100 })], cols, 'score', 'asc')), [0, 1, 2], '9 < 10 < 100, not as text');
  assert.deepEqual(J(p.attnOrder(rows, cols, 'ref', 'asc')), [1, 2, 0, 3], 'DPK999 < dpk1000 < DPK1007 (case ignored, numbers read as numbers); the empty one last');
  assert.deepEqual(J(p.attnOrder(rows, cols, 'ref', 'desc')), [0, 2, 1, 3], 'empty cells stay last when descending too');
  assert.deepEqual(J(p.attnOrder(rows, cols, 'comment', 'asc')), [2, 1, 3, 0], 'A < b < c, the blank comment last');
  assert.deepEqual(J(p.attnOrder([attnRow(0, { date: '2026-12-05' }), attnRow(1, { date: '2025-01-30' }), attnRow(2, { date: '2026-02-01' })], cols, 'date', 'asc')), [1, 2, 0], 'dates oldest first');
  for (const [k, d] of [['', ''], ['nope', 'asc'], ['score', ''], ['score', 'sideways']]) assert.deepEqual(J(p.attnOrder(rows, cols, k, d)), [0, 1, 2, 3], 'no valid sort = the original order');
  assert.deepEqual(rows.map(r => r.ref), ['DPK1007', 'DPK999', 'dpk1000', ''], 'the rows themselves are never changed');
});

test('page: every heading of the Needs attention table is a sort button, and the first click sorts the rows', () => {
  const p = pageCtx(), out = p.dashAttentionBlock(attnJson(30), 85);
  assert.equal((out.match(/<th /g) || []).length, 9, 'still one heading per column');
  assert.equal((out.match(/class="attn-sort/g) || []).length, 9, 'each with a sort button');
  assert.equal((out.match(/aria-sort="none"/g) || []).length, 9, 'unsorted to begin with: the original order, lowest first');
  for (let n = 0; n < 9; n++) assert.ok(out.includes(`onclick="attnSort(${n})"`), 'column ' + n);
  assert.ok(out.includes('id="attn-head"') && out.includes('id="attn-body"'));
  // a small stand-in for the page: the table body and heading are re-drawn by the sort
  const trs = []; const els = { 'attn-info': { textContent: '' }, 'attn-prev': { disabled: false }, 'attn-next': { disabled: false }, 'attn-none': { hidden: true }, 'attn-body': { set innerHTML(h) { this.html = h; trs.length = 0; for (const m of h.matchAll(/<tr class="attn-row">/g)) { const c = new Set(); trs.push({ classList: { toggle: (k, on) => { if(on) c.add(k); else c.delete(k); } }, has: k => c.has(k) }); } }, html: '' }, 'attn-head': { innerHTML: '' } };
  const q = pageCtx({ document: { querySelectorAll: () => trs, getElementById: id => els[id] || null, querySelector: () => null } });
  q.dashAttentionBlock(attnJson(57), 85);
  q.attnSort(6);   // Score, ascending
  const body = els['attn-body'].html, scores = [...body.matchAll(/class="attn-c-score"><b[^>]*>(\d+)%/g)].map(m => Number(m[1]));
  assert.equal(scores.length, 57, 'all the rows are still there'); assert.deepEqual(scores, [...scores].sort((a, b) => a - b), 'lowest score first');
  assert.ok(els['attn-head'].innerHTML.includes('aria-sort="ascending"') && els['attn-head'].innerHTML.includes('fa-sort-up') && (els['attn-head'].innerHTML.match(/aria-sort="none"/g) || []).length === 8, 'the heading shows which column and which way');
  assert.equal(els['attn-info'].textContent, 'Showing 1–20 of 57');
  assert.equal(trs.filter(t => t.has('attn-off')).length, 37, 'paging is applied to the new order');
  q.attnSort(6); const desc = [...els['attn-body'].html.matchAll(/class="attn-c-score"><b[^>]*>(\d+)%/g)].map(m => Number(m[1]));
  assert.deepEqual(desc, [...desc].sort((a, b) => b - a), 'second click: highest first'); assert.ok(els['attn-head'].innerHTML.includes('fa-sort-down'));
  els['attn-cap'] = { textContent: '' };
  q.attnSort(6);   // Score was descending: one more click gives the original order back, then:
  q.attnSort(6); assert.equal(els['attn-cap'].textContent, '57 audits scored below 100% · sorted by Score (ascending)', 'the line under the title says how the rows are ordered');
  q.attnSort(6); assert.equal(els['attn-cap'].textContent, '57 audits scored below 100% · sorted by Score (descending)');
  q.attnSort(6); assert.equal(els['attn-cap'].textContent, '57 audits scored below 100% · lowest first', 'and says so again once the original order is back');
  q.attnGo(1); assert.equal(els['attn-info'].textContent, 'Showing 21–40 of 57', 'next page works on the sorted rows');
  q.attnSort(0); assert.equal(els['attn-info'].textContent, 'Showing 1–20 of 57', 'sorting by another column starts again on page 1');
  const who = [...els['attn-body'].html.matchAll(/class="attn-c-who">([^<]*)</g)].map(m => m[1]); assert.deepEqual(who, [...who].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })), 'text columns sort too');
  // searching still works on the sorted rows, and a third click gives back the original order
  q.attnSearch('Assoc 7'); assert.equal(els['attn-info'].textContent, 'Showing 1–1 of 1'); q.attnSearch('');
  q.attnSort(0); q.attnSort(0);   // Who was ascending: descending, then back to the original
  assert.ok((els['attn-head'].innerHTML.match(/aria-sort="none"/g) || []).length === 9, 'ascending → descending → original');
  const orig = [...els['attn-body'].html.matchAll(/class="attn-c-who">([^<]*)</g)].map(m => m[1]); assert.deepEqual(orig, Array.from({ length: 57 }, (_, i) => 'Assoc ' + i), 'back to the order the server sent');
});

test('page: the chosen sort survives a redraw of the Dashboard (a filter change) and is forgotten for a column that is not there', () => {
  const p = pageCtx(); const els = { 'attn-body': { innerHTML: '' }, 'attn-head': { innerHTML: '' }, 'attn-info': { textContent: '' }, 'attn-prev': {}, 'attn-next': {}, 'attn-none': {} };
  const q = pageCtx({ document: { querySelectorAll: () => [], getElementById: id => els[id] || null, querySelector: () => null } });
  q.dashAttentionBlock(attnJson(5), 85); q.attnSort(6); q.attnSort(6);   // Score, descending
  const again = q.dashAttentionBlock(attnJson(5), 85), sc = [...again.matchAll(/class="attn-c-score"><b[^>]*>(\d+)%/g)].map(m => Number(m[1]));
  assert.deepEqual(sc, [...sc].sort((a, b) => b - a), 'drawn again already sorted'); assert.ok(again.includes('aria-sort="descending"'));
  const slim = { ...attnJson(3), attention: { columns: ATTN_COLS.filter(c => c.key !== 'score'), rows: Array.from({ length: 3 }, (_, i) => attnRow(i)), total: 3 } };
  assert.ok(again.includes('id="attn-cap">5 audits scored below 100% · sorted by Score (descending)<'), 'the caption is right on a redraw too');
  assert.ok(!q.dashAttentionBlock(slim, 85).includes('aria-sort="descending"'), 'a form without that column: the original order');
  assert.ok(q.dashAttentionBlock(attnJson(3), 85).includes('aria-sort="none"') && !q.dashAttentionBlock(attnJson(3), 85).includes('aria-sort="descending"'), 'and it is forgotten');
});

test('css: the sort buttons look like the heading, and are left out of the printout', () => {
  const css = fs.readFileSync(path.join(here, '..', 'public', 'site.css'), 'utf8'), screen = css.slice(0, css.indexOf('@media print{')), print = css.slice(css.indexOf('@media print{'));
  assert.ok(/\.attn-sort\{[^}]*background:none; border:0;[^}]*cursor:pointer;/.test(screen) && /\.attn-sort:focus-visible\{ outline:/.test(screen), 'a plain button with a visible keyboard focus');
  assert.ok(/\.attn-sort i\{ display:none; \}/.test(print), 'no sort arrows on paper');
});
