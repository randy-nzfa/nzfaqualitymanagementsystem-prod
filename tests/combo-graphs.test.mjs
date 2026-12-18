/** Combination graphs (several measurements of one grouping in one chart) + placing charts by dragging them in the Dashboard preview. */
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
const S = await imp('stats.js'), stats = S.default;

let tokens;
beforeEach(async () => {
  fake.reset(); sheets.resetCaches(); await sheets.ensureSchema(); await F.ensureBuiltinForms();
  const mk = async (id, role) => auth.createToken(await sheets.appendRow('Users', { id: 'u-' + id, username: id, role, status: 'approved', linked_name: '' }));
  tokens = { admin: await mk('admin', 'admin'), auditor: await mk('aud', 'auditor') };
});
async function call(who, method, { query = {}, body } = {}) {
  const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
  await stats({ method, query, body, headers: { 'x-session-token': tokens[who] } }, res);
  return res;
}
const clean = o => JSON.parse(JSON.stringify(o));
const psaMap = async () => new Map([['psa', await F.getForm('psa', { includeArchived: true })]]);
const combo = (over = {}) => ({ src: 'combo:abc', chart: 'combo', combo: { name: 'Mix', base: 'trend', series: [{ m: 'avg', kind: 'bar' }, { m: 'count', kind: 'line' }] }, ...over });

/* ── server: what is kept, what is dropped ── */
test('combo: a valid combination is kept as written; missing kinds fall back to the measure\'s default', async () => {
  const d = S.sanitizeDashboardData({ all: [combo({ combo: { name: '  Score   and  volume ', base: 'person', series: [{ m: 'avg' }, { m: 'count', kind: 'area' }, { m: 'pass', kind: 'nonsense' }] } })] });
  assert.deepEqual(clean(d.all), [{ src: 'combo:abc', chart: 'combo', combo: { name: 'Score and volume', base: 'person', series: [{ m: 'avg', kind: 'bar' }, { m: 'count', kind: 'area' }, { m: 'pass', kind: 'line' }] } }]);
});
test('combo: unusable definitions are dropped — unknown grouping, fewer than two measures, no score/count, bad id, duplicates', async () => {
  const bad = [
    combo({ combo: { name: 'x', base: 'missed', series: [{ m: 'avg' }, { m: 'count' }] } }),        // not a groupable data
    combo({ combo: { name: 'x', base: 'trend', series: [{ m: 'avg' }] } }),                          // one measure is not a combination
    combo({ combo: { name: 'x', base: 'trend', series: [{ m: 'pass' }, { m: 'pass' }] } }),          // duplicates collapse, and pass alone is not enough
    combo({ combo: { name: 'x', base: 'trend', series: [{ m: 'pass' }, { m: 'bogus' }] } }),
    combo({ combo: null }), combo({ combo: 'trend' }), { src: 'combo:abc', chart: 'combo' },
    combo({ src: 'combo:bad id!' }), combo({ src: 'combo:' + 'x'.repeat(25) })
  ];
  for (const b of bad) assert.ok(!('all' in S.sanitizeDashboardData({ all: [b] })) || S.sanitizeDashboardData({ all: [b] }).all.length === 0, JSON.stringify(b));
  const d = S.sanitizeDashboardData({ all: [combo(), combo({ combo: { name: 'second', base: 'sections', series: [{ m: 'avg' }, { m: 'count' }] } })] });
  assert.equal(d.all.length, 1, 'the same id twice keeps the first');
  assert.equal(S.sanitizeDashboardData({ all: [combo({ combo: { base: 'trend', series: [{ m: 'avg' }, { m: 'count' }] } })] }).all[0].combo.name, 'Combination', 'no name → a default');
  assert.equal(S.sanitizeDashboardData({ all: [combo({ combo: { name: 'n'.repeat(90), base: 'trend', series: [{ m: 'avg' }, { m: 'count' }] } })] }).all[0].combo.name.length, 40);
  const many = Array.from({ length: 14 }, (_, i) => combo({ src: 'combo:c' + i }));
  assert.equal(S.sanitizeDashboardData({ all: many }).all.length, 10, 'at most 10 combination graphs');
});
test('combo: a category field is a valid grouping only for a form that really has it (and never under All dashboards)', async () => {
  const f = combo({ combo: { name: 'P', base: 'field:program', series: [{ m: 'avg' }, { m: 'count' }] } });
  assert.equal(S.sanitizeDashboardData({ forms: { psa: [f] } }, await psaMap()).forms.psa.length, 1);
  const ghost = combo({ combo: { name: 'P', base: 'field:nothing_here', series: [{ m: 'avg' }, { m: 'count' }] } });
  assert.equal(S.sanitizeDashboardData({ forms: { psa: [ghost] } }, await psaMap()).forms.psa.length, 0);
  assert.equal(S.sanitizeDashboardData({ all: [f] }).all.length, 0, 'the All list never holds a category field (as for every other chart)');
  assert.equal(S.sanitizeDashboardData({ forms: { psa: [f] } }).forms.psa.length, 1, 'reading what is stored is lenient about forms');
  assert.equal(S.sanitizeDashboardData({ forms: { psa: [combo({ combo: { name: 'S', base: 'sections', series: [{ m: 'avg' }, { m: 'count' }] } })] } }, await psaMap()).forms.psa.length, 1);
});
test('combo: size, width, height and "starts a new line" ride along on charts only; a list without them is unchanged', async () => {
  const d = S.sanitizeDashboardData({ all: [combo({ size: 'lg', w: 4, h: 400, nl: true }), { src: 'trend', chart: 'bar', nl: true }, { src: 'missed', chart: 'pie', nl: 'yes' }, { src: 'kpi:total', nl: true }] });
  assert.deepEqual(clean(d.all[0]).size, 'lg'); assert.equal(d.all[0].w, 4); assert.equal(d.all[0].h, 400); assert.equal(d.all[0].nl, true);
  assert.deepEqual(clean(d.all.slice(1)), [{ src: 'trend', chart: 'bar', nl: true }, { src: 'missed', chart: 'pie' }, { src: 'kpi:total' }]);
  assert.equal(JSON.stringify(S.sanitizeDashboardData({ all: [{ src: 'trend', chart: 'bar', size: 'md' }] })), JSON.stringify({ v: 2, forms: {}, all: [{ src: 'trend', chart: 'bar', size: 'md' }] }));
});
test('combo: saved by an admin, read by everyone; others cannot save; re-saving what was read changes nothing', async () => {
  const data = { all: [{ src: 'trend', chart: 'area' }, combo({ nl: true })], forms: {} };
  const put = await call('admin', 'PUT', { query: { dashboard_data: '1' }, body: { data } });
  assert.equal(put.code, 200); assert.equal(put.body.data.all[1].combo.name, 'Mix'); assert.equal(put.body.data.all[1].nl, true);
  const get = await call('auditor', 'GET', { query: { dashboard_data: '1' } });
  assert.deepEqual(clean(get.body.data), clean(put.body.data), 'an auditor sees the same combination');
  assert.notEqual((await call('auditor', 'PUT', { query: { dashboard_data: '1' }, body: { data: { all: [] } } })).code, 200);
  const again = await call('admin', 'PUT', { query: { dashboard_data: '1' }, body: { data: get.body.data } });
  assert.deepEqual(clean(again.body.data), clean(get.body.data));
});

/* ── front-end, run against the real index.html source ── */
const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
const grab = (start, end) => { const i = html.indexOf(start); assert.ok(i > -1, start); const j = html.indexOf(end, i); assert.ok(j > i, end); return html.slice(i, j); };

const json = () => ({
  summary: { pass_required: true, pass_mark: 85, total_count: 8 },
  _ct: { month: [{ month_label: 'Jan', avg_score: 80, count: 3 }, { month_label: 'Feb', avg_score: 90, count: 5 }], week: [{ month_label: 'W1', avg_score: 70, count: 1 }], year: [] },
  breakdown: { mode: 'section', list: [{ label: 'Tone', avg: 88, count: 4 }, { label: 'Empty', avg: 0, count: 0 }] },
  dash: { criteria: [{ label: 'C1', avg: 50, count: 2 }, { label: 'C2', avg: 0, count: 0 }], fields: { program: { label: 'Program', values: [{ name: 'Retail', avg_score: 75, count: 6 }] } } },
  byAssociate: [{ associate: 'Ana', avg_score: 91, count: 2 }], byAdviser: [{ name: 'Zed', avg_score: 60, count: 4 }]
});
const dataCtx = (over = {}) => {
  const ctx = vm.createContext({ currentDashType: 'psa', trendModeByType: { psa: 'month' }, ...over });
  vm.runInContext(grab('const COMBO_MEASURES', 'function drawComboChart') + '\nthis.rows = dashComboRows; this.card = dashComboCard;', ctx);
  return ctx;
};
test('browser: a combination reads the groupings the dashboard already loaded — trend (in the shown mode), sections, criteria, person, fields', () => {
  const c = dataCtx();
  assert.deepEqual(clean(c.rows('trend', json())), [{ label: 'Jan', avg: 80, count: 3 }, { label: 'Feb', avg: 90, count: 5 }]);
  c.trendModeByType = { psa: 'week' }; vm.runInContext('trendModeByType = this.trendModeByType', c);
  assert.deepEqual(clean(c.rows('trend', json())).map(r => r.label), ['W1'], 'follows Week / Month / Year Trend');
  assert.deepEqual(clean(c.rows('sections', json())), [{ label: 'Tone', avg: 88, count: 4 }], 'a section nobody was scored on is left out');
  assert.deepEqual(clean(c.rows('criteria', json())).map(r => r.label), ['C1']);
  assert.deepEqual(clean(c.rows('field:program', json())), [{ label: 'Retail', avg: 75, count: 6 }]);
  assert.deepEqual(clean(c.rows('person', json())), [{ label: 'Ana', avg: 91, count: 2 }], 'PSA → by associate');
  vm.runInContext("currentDashType = 'adviser'", c); assert.deepEqual(clean(c.rows('person', json())), [{ label: 'Zed', avg: 60, count: 4 }]);
  assert.deepEqual(clean(c.rows('field:ghost', json())), []); assert.deepEqual(clean(c.rows('nonsense', json())), []);
  const mine = json(); delete mine.byAssociate; delete mine.byAdviser; assert.deepEqual(clean(c.rows('person', mine)), [], 'My Stats has no by-person data → nothing drawn');
  // the trend is still available when the trend chart itself is not ticked: the stashed copy is used, the emptied json.trend is not
  const emptied = { ...json(), trend: [], trendWeekly: [], trendYearly: [] }; vm.runInContext("trendModeByType = { psa: 'month' }", c);
  assert.equal(c.rows('trend', emptied).length, 2);
});
test('browser: the pass-mark line needs a passing rate; with no usable data or no score / count nothing is drawn', () => {
  const c = dataCtx(), def = { name: 'x', base: 'trend', series: [{ m: 'avg', kind: 'bar' }, { m: 'pass', kind: 'line' }, { m: 'count', kind: 'line' }] };
  const a = clean(c.card(def, json())); assert.equal(a.passMark, 85); assert.deepEqual(a.series.map(s => s.m), ['avg', 'pass', 'count']); assert.deepEqual(a.labels, ['Jan', 'Feb']);
  const noPass = json(); noPass.summary.pass_required = false;
  assert.deepEqual(clean(c.card(def, noPass)).series.map(s => s.m), ['avg', 'count'], 'a form without a passing rate has no pass-mark line');
  assert.equal(c.card({ ...def, series: [{ m: 'avg', kind: 'bar' }, { m: 'pass', kind: 'line' }] }, noPass).series.length, 1, 'still drawn with what remains');
  assert.equal(c.card({ ...def, series: [{ m: 'pass', kind: 'line' }, { m: 'count', kind: 'line' }] }, noPass).series.length, 1);
  assert.equal(c.card({ ...def, series: [{ m: 'pass', kind: 'line' }] }, json()), null, 'a pass-mark line alone is nothing');
  assert.equal(c.card({ ...def, base: 'sections' }, { ...json(), breakdown: { mode: 'item', list: [] } }), null, 'no data → no card');
});
test('browser: the chart gets columns on the left % axis, lines on a right-hand count axis, and the pass mark as a dashed line', () => {
  const made = [];
  const ctx = vm.createContext({ charts: {}, Chart: class { constructor(cv, cfg) { made.push(cfg); } }, chartTextColor: () => '#t', chartGridColor: () => '#g', isDarkMode: () => false, brandHex: n => '#' + ({ navy: '112233', sage: '445566', coral: 'aabbcc' })[n], fmtScore: v => Number(v).toFixed(1) });
  vm.runInContext(grab('const COMBO_MEASURES', 'function dashComboRows') + grab('function drawComboChart(', '\n/* ═══') + grab('const DASH_AXIS_W', '// a colour made brighter') + '\nthis.draw = drawComboChart;', ctx);
  const card = { labels: ['A', 'B'], rows: [{ avg: 80, count: 3 }, { avg: 90, count: 5 }], passMark: 85,
    series: [{ m: 'avg', kind: 'bar' }, { m: 'count', kind: 'line' }, { m: 'pass', kind: 'line' }] };
  ctx.draw('x0', {}, { combo: card });
  const cfg = made[0], [avg, cnt, pass] = cfg.data.datasets;
  assert.equal(cfg.type, 'bar'); assert.deepEqual(clean(Object.keys(cfg.options.scales)), ['x', 'y', 'y1']);
  assert.equal(cfg.options.scales.y.max, 100); assert.equal(cfg.options.scales.y1.position, 'right'); assert.equal(cfg.options.scales.y1.grid.drawOnChartArea, false);
  assert.deepEqual([avg.type, avg.yAxisID, cnt.type, cnt.yAxisID, pass.type, pass.yAxisID], ['bar', 'y', 'line', 'y1', 'line', 'y']);
  assert.deepEqual(clean(avg.data), [80, 90]); assert.deepEqual(clean(cnt.data), [3, 5]); assert.deepEqual(clean(pass.data), [85, 85]); assert.deepEqual(clean(pass.borderDash), [6, 4]); assert.match(pass.label, /85%/);
  assert.ok(pass.order < cnt.order && cnt.order < avg.order, 'the pass mark is on top, then the lines, columns behind');
  const tip = cfg.options.plugins.tooltip.callbacks.label;
  assert.equal(tip({ dataset: avg, parsed: { y: 80 } }), ' Avg Score: 80.0%'); assert.equal(tip({ dataset: cnt, parsed: { y: 3 } }), ' Audits: 3');
  assert.equal(typeof cfg.options.onClick, 'undefined', 'no click action of its own, so a click opens the enlarged chart');
  // only counts → the count axis is the main one; two column series do not hide each other; area fills
  ctx.draw('x1', {}, { combo: { ...card, series: [{ m: 'count', kind: 'area' }, { m: 'avg', kind: 'line' }] } });
  assert.equal(made[1].type, 'line'); assert.equal(made[1].data.datasets[0].fill, true); assert.equal(made[1].data.datasets[0].yAxisID, 'y1');
  ctx.draw('x2', {}, { combo: { ...card, series: [{ m: 'avg', kind: 'bar' }, { m: 'count', kind: 'bar' }] } });
  const [b1, b2] = made[2].data.datasets; assert.ok(b1.barPercentage > b2.barPercentage && b2.order < b1.order, 'the second column series is narrower and in front');
  ctx.draw('x3', {}, { combo: { ...card, series: [{ m: 'count', kind: 'bar' }, { m: 'pass', kind: 'line' }] } });
  assert.equal(made[3].options.scales.y.max, 100); assert.ok('y1' in made[3].options.scales, 'the count column gets the right-hand axis next to the pass-mark line');
});

test('browser: dashExtraCards adds a combination as one more card, in the admin\'s order, and skips it when there is nothing to draw', () => {
  const ctx = vm.createContext({ brandHex: n => '#' + n });
  vm.runInContext(grab('function dashExtraCards(', '// one generic chart') + '\nthis.cards = dashExtraCards;', ctx);
  assert.deepEqual(clean(ctx.cards({}, new Map(), [combo()])), [], 'before the drawing code exists nothing breaks');
  ctx.dashComboCard = (def) => def.base === 'trend' ? { labels: new Array(8).fill('m') } : null; vm.runInContext('dashComboCard = this.dashComboCard', ctx);
  const out = clean(ctx.cards({ summary: { total_count: 4 } }, new Map(), [combo(), { src: 'result', chart: 'pie' }, combo({ src: 'combo:two', combo: { name: 'B', base: 'criteria', series: [{ m: 'avg' }, { m: 'count' }] } })]));
  assert.deepEqual(out.map(x => [x.src, x.kind, x.title]), [['combo:abc', 'combo', 'Mix'], ['result', 'pie', 'Pass vs Fail']]);
  assert.ok(out[0].wide, 'many groups → the full width');
});

test('browser: the Settings list knows about combinations — they are in the catalog, survive "Choose for this form" and stay out of the ticked rows', () => {
  const ctx = vm.createContext({ ddScope: 'all', clone: o => JSON.parse(JSON.stringify(o)), chartTypeFor: () => 'area', DEFAULT_DATA: ['trend'],
    dashCatalog: { all: [{ id: 'trend', label: 'Score trend', charts: ['area'], def: 'area' }], psa: [{ id: 'trend', label: 'Score trend', charts: ['area'], def: 'area' }, { id: 'field:program', label: 'Program', charts: ['bar'], def: 'bar' }] },
    ddDraft: { forms: {}, all: [{ src: 'trend', chart: 'area' }, combo(), combo({ src: 'combo:fld', combo: { name: 'F', base: 'field:program', series: [{ m: 'avg' }, { m: 'count' }] } })] } });
  vm.runInContext(grab('const ddCatalog =', '\nfunction ddSetList') + '\n' + grab('function ddSetList(', '\n// where "Choose') + '\n' + grab('function ddStart(', '\nfunction paintDataSettings'), ctx);
  assert.deepEqual(clean(vm.runInContext('ddCatalog()', ctx)).map(c => [c.id, c.label, !!c.combo, !!c.card]), [['trend', 'Score trend', false, false], ['combo:abc', 'Mix', true, false], ['combo:fld', 'F', true, false]], 'listed (so it can be arranged by name) and never a number card');
  vm.runInContext("ddScope = 'psa'", ctx);
  assert.deepEqual(clean(vm.runInContext('ddStart()', ctx)).map(e => e.src), ['trend', 'combo:abc', 'combo:fld'], 'psa has Score trend and Program → both combinations come along');
  ctx.dashCatalog.psa = ctx.dashCatalog.psa.slice(0, 1); vm.runInContext('dashCatalog = this.dashCatalog', ctx);
  assert.deepEqual(clean(vm.runInContext('ddStart()', ctx)).map(e => e.src), ['trend', 'combo:abc'], 'a form without the Program field cannot show the Program combination');
  const paint = grab('function paintDataSettings()', '/* Arrange: the order');
  assert.ok(paint.includes('!c.card && !c.combo') && paint.includes("typeof paintComboSettings === 'function'"));
});

test('browser: the Settings card adds, changes and removes combinations in the draft, and turns on "Choose what to show" when needed', () => {
  const log = { toasts: [], painted: 0, html: '' };
  const host = { set innerHTML(v) { log.html = v; } };
  const ctx = vm.createContext({ log, DEFAULT_DATA: ['trend', 'missed', 'person'], chartTypeFor: () => 'area', ddScope: 'all', ddDraft: { forms: {} }, comboEdit: null, clone: o => JSON.parse(JSON.stringify(o)), esc: s => String(s).replace(/</g, '&lt;'),
    document: { getElementById: id => (id === 'set-combo-card' ? host : null) }, toast: m => log.toasts.push(m), paintDataSettings() { log.painted++; ctx.paintComboSettings(); },
    formName: id => id.toUpperCase(), DASH_SIZES: { sm: { label: 'Small' } }, ddSize() {},
    dashCatalog: { all: [{ id: 'kpi:total', card: true }, { id: 'trend', label: 'Score trend', charts: ['area'], def: 'area' }, { id: 'missed', label: 'Missed', charts: ['pie'], def: 'pie' }, { id: 'person', label: 'By person', charts: ['bar'], def: 'bar' }] } });
  vm.runInContext(grab('const COMBO_MEASURES', 'function dashComboRows') + '\n' + grab('const ddCatalog =', '\nfunction ddSetList') + '\n' + grab('function ddSetList(', '\n// where "Choose') + '\n' + grab('function ddStart(', '\nfunction paintDataSettings') + '\n' + grab('const DD_LINE_KINDS', '/* ── Settings → Dashboard → Combination graphs') + '\n' + grab('let comboEdit', '/* pictures: shrunk'), ctx);
  const run = c => vm.runInContext(c, ctx);
  assert.deepEqual(clean(run('comboBaseOptions()')).map(o => o.id), ['trend', 'person'], 'only what can be grouped: not the number cards, not Missed Actions');
  // starts from the original layout: creating one switches on "Choose what to show" with today's items + the new graph at the end
  run('comboNew()'); assert.equal(run('comboEdit.base'), 'trend'); assert.equal(run('comboEdit.name'), 'Combination 1');
  assert.ok(/Add graph/.test(log.html) && /Group by/.test(log.html) && /Average score/.test(log.html), 'the editor is drawn');
  run("comboSetName('  Score &  volume ')"); run('comboSave()');
  const list = clean(run('ddDraft.all'));
  assert.deepEqual(list.map(e => e.src.replace(/^combo:.+/, 'combo')), ['trend', 'missed', 'person', 'combo'], 'the dashboard keeps what it showed, plus the graph at the end');
  assert.deepEqual(list[3].combo, { name: 'Score & volume', base: 'trend', series: [{ m: 'avg', kind: 'bar' }, { m: 'count', kind: 'line' }] });
  assert.equal(run('comboEdit'), null); assert.ok(/Score &amp;|Score &  volume|Score &/.test(log.html) || log.html.includes('Score'), 'listed after saving');
  // needs two measurements, one of them score or count
  run('comboNew()'); run("comboToggle('count', false)"); assert.ok(/disabled/.test(log.html)); run('comboSave()'); assert.equal(run('ddDraft.all.length'), 4); assert.ok(log.toasts.length);
  run("comboToggle('pass', true)"); run("comboKind('pass', 'area')"); run("comboSetBase('person')"); run('comboSave()');
  assert.deepEqual(clean(run('ddDraft.all[4].combo')), { name: 'Combination 2', base: 'person', series: [{ m: 'avg', kind: 'bar' }, { m: 'pass', kind: 'area' }] });
  // edit keeps its place, size and layout; remove deletes only that one; a switched scope closes the editor
  run("ddDraft.all[3].size = 'sm'; ddDraft.all[3].nl = true"); const id = run('ddDraft.all[3].src');
  run(`comboEditStart('${id}')`); assert.equal(run('comboEdit.m.count.on'), true); run("comboKind('avg', 'line')"); run('comboSave()');
  assert.equal(run('ddDraft.all[3].combo.series[0].kind'), 'line'); assert.equal(run('ddDraft.all[3].size'), 'sm'); assert.equal(run('ddDraft.all[3].nl'), true); assert.equal(run('ddDraft.all.length'), 5);
  run(`comboRemove('${id}')`); assert.deepEqual(clean(run('ddDraft.all')).map(e => e.src.replace(/^combo:.+/, 'combo')), ['trend', 'missed', 'person', 'combo']);
  run('comboNew()'); run("ddScope = 'psa'"); run('paintComboSettings()'); assert.equal(run('comboEdit'), null);
  assert.match(log.html, /No combination graph yet for PSA/);
});

test('browser: placing — beside shares a line (widths split unless they already fit), above / below makes a line of its own, and every line is written down', () => {
  const ctx = vm.createContext({});
  vm.runInContext(grab('const DASH_SIZES', '\n// Puts the charts into rows') + '\n' + grab('const DASH_LINE_MAX', 'function dashPlaceRows') + '\n' + grab('function dashPlaceBuild(', '// which list a placement changes') + '\nthis.build = dashPlaceBuild;', ctx);
  const L = () => [{ src: 'kpi:total' }, { src: 'a', chart: 'bar' }, { src: 'b', chart: 'bar' }, { src: 'ghost', chart: 'bar' }, { src: 'c', chart: 'bar' }, { src: 'd', chart: 'bar' }];
  const R = () => [['a', 'b'], ['c'], ['d']];
  const b = (rows, s, t, z, list = L()) => { const r = ctx.build(list, rows, s, t, z); return r && !r.error ? { rows: clean(r.rows), list: clean(r.list) } : r; };
  // beside: d joins c → c and d split the line 3 / 3; the others are only marked as line starts
  let r = b(R(), 'd', 'c', 'right');
  assert.deepEqual(r.rows, [['a', 'b'], ['c', 'd']]);
  assert.deepEqual(r.list.filter(e => e.chart).map(e => [e.src, e.nl || false, e.w || 0]), [['a', true, 0], ['b', false, 0], ['ghost', false, 0], ['c', true, 3], ['d', false, 3]]);
  assert.deepEqual(r.list.map(e => e.src), ['kpi:total', 'a', 'b', 'ghost', 'c', 'd'], 'number cards and charts that are not drawn keep their places');
  // left puts it before the target; three on a line → 2 / 2 / 2; sizes are replaced by the new widths
  const sized = L(); sized[1].size = 'lg';
  r = b([['a'], ['b'], ['c'], ['d']], 'c', 'a', 'left', sized); assert.deepEqual(r.rows, [['c', 'a'], ['b'], ['d']]);
  assert.deepEqual(r.list.filter(e => e.w).map(e => [e.src, e.w, e.size]), [['c', 3, undefined], ['a', 3, undefined]], 'c now sits before a in the list');
  r = b(R(), 'c', 'a', 'right'); assert.deepEqual(r.rows, [['a', 'c', 'b'], ['d']]); assert.deepEqual(r.list.filter(e => e.w).map(e => e.w), [2, 2, 2]);
  // widths that already fit are kept
  const fit = L(); fit[1].w = 4; fit[5].w = 2;
  r = b([['a'], ['b'], ['c'], ['d']], 'd', 'a', 'right', fit); assert.deepEqual(r.list.filter(e => e.chart).map(e => [e.src, e.w || 0]), [['a', 4], ['d', 2], ['ghost', 0], ['b', 0], ['c', 0]], 'a keeps 4, d keeps 2: they already fit');
  // above / below: a line of its own, widths untouched
  r = b(R(), 'b', 'c', 'bottom'); assert.deepEqual(r.rows, [['a'], ['c'], ['b'], ['d']]); assert.ok(r.list.filter(e => e.chart && e.src !== 'ghost').every(e => e.nl === true || !e.w) && !r.list.some(e => e.w));
  assert.deepEqual(r.list.filter(e => e.chart && e.nl).map(e => e.src), ['a', 'c', 'b', 'd'], 'each of the four lines starts with a flagged chart');
  r = b(R(), 'd', 'a', 'top'); assert.deepEqual(r.rows, [['d'], ['a', 'b'], ['c']]);
  // nothing to do / not possible
  assert.equal(b(R(), 'a', 'a', 'left'), null); assert.equal(b(R(), 'a', 'b', 'left'), null, 'dropped where it already is'); assert.equal(b(R(), 'c', 'd', 'top'), null);
  assert.equal(b(R(), 'zzz', 'a', 'left'), null); assert.equal(b(R(), 'a', 'zzz', 'left'), null);
  const six = [['a', 'b', 'c', 'e', 'f', 'g'], ['d']]; assert.deepEqual(clean(ctx.build(L(), six, 'd', 'a', 'left')), { error: 'full' }, 'a line holds six charts');
});

test('browser: a line break starts a new line in both grids, and a dashboard with none lays out exactly as before', () => {
  const ctx = vm.createContext({});
  vm.runInContext(grab('const DASH_SIZES', '\n// Puts the charts into rows').replace(/$/, '') + '\n' + grab('function dashPack(', '\nfunction arrangeSizedCards') + '\nthis.pack = dashPack;', ctx);
  const mk = (...o) => o.map((x, i) => ({ id: i, ...x }));
  const spans = (items, cols, per = 0) => { ctx.pack(items, cols, p => (p.w ? p.w : 2), true); return items.map(p => p['span' + cols]); };
  assert.deepEqual(spans(mk({ w: 2 }, { w: 2 }, { w: 2 }), 6), [2, 2, 2]);
  const a = mk({ w: 2 }, { w: 2, nl: true }, { w: 2 }); ctx.pack(a, 6, p => p.w, false);
  assert.deepEqual(a.map(p => p.span6), [2, 2, 2]); // rows: [0] [1,2]
  const rowsOf = (items, cols, spanOf) => { const rows = []; let row = null; items.forEach(p => { const s = spanOf(p); if(!row || row.used + s > cols || p.nl){ row = { n: [], used: 0 }; rows.push(row); } row.n.push(p.id); row.used += s; }); return rows.map(r => r.n); };
  assert.deepEqual(rowsOf(mk({ w: 2 }, { w: 2, nl: true }, { w: 2 }), 6, p => p.w), [[0], [1, 2]]);
  assert.match(grab('function dashPack(', '\nfunction arrangeSizedCards'), /p\.nl/);
  const arr = grab('function arrangeDashCards(', '\n/* ── Chart sizes');
  assert.ok(arr.includes('...(c.nl ? { nl:true } : {})') && arr.includes('p.w || p.nl'), 'a line break alone switches to the sized layout; nothing else changes');
});

test('browser: handles exist only in the preview; the drop spot is the nearest chart, left / right edge = same line, upper / lower half = own line', () => {
  const rect = (x, y, w, h) => ({ left: x, top: y, right: x + w, bottom: y + h, width: w, height: h });
  const mkCard = (src, r) => ({ _dashSrc: src, getBoundingClientRect: () => r });
  const cards = [mkCard('a', rect(0, 0, 400, 300)), mkCard('b', rect(420, 0, 400, 300)), mkCard('c', rect(0, 320, 820, 300)), { getBoundingClientRect: () => rect(0, 0, 1, 1) }];
  const ctx = vm.createContext({ document: { querySelectorAll: () => cards }, dashPreview: null, dashChartCanvas: () => ({}) });
  vm.runInContext(grab('const DASH_LINE_MAX', 'function dashPlaceRows') + grab('// the chart under (or nearest to) the pointer', 'function dashDecoratePlace') + '\nthis.pick = dashPlacePick;', ctx);
  const at = (x, y, drag) => { const r = ctx.pick(x, y, drag || null); return r && [r.card._dashSrc, r.zone]; };
  assert.deepEqual(at(10, 150), ['a', 'left']); assert.deepEqual(at(390, 150), ['a', 'right']); assert.deepEqual(at(200, 50), ['a', 'top']); assert.deepEqual(at(200, 250), ['a', 'bottom']);
  assert.deepEqual(at(412, 150), ['b', 'left'], 'the gap between two charts belongs to the nearer one');
  assert.deepEqual(at(200, 316), ['c', 'top'], 'the gap above a chart'); assert.deepEqual(at(900, 150), ['b', 'right'], 'beside the last chart of a line');
  { const r = at(200, 150, cards[0]); assert.ok(!r || r[0] !== 'a', 'never the chart being dragged'); }
  assert.equal(at(3000, 3000), null, 'far from every chart → the drop is cancelled');
  assert.ok(grab('function dashDecoratePlace()', 'function dashPlaceStart').includes('if(!dashPreview) return;'));
  assert.ok(grab('async function switchDashboardTab(', '/* ── Chart sizes').includes('dashDecoratePlace();'));
  assert.ok(!/api\(/.test(grab('const DASH_LINE_MAX', '/* ── Resize charts by dragging')), 'placing never calls the server');
});

test('browser: dragging a handle shows where it will land, commits on release only, and Escape cancels', () => {
  const calls = [], L = {}, kd = {}, styles = { ghost: {}, mark: {} }; let removed = 0;
  const el = k => ({ className: '', style: styles[k], textContent: '', remove() { removed++; } });
  const made = [el('ghost'), el('mark')];
  const target = { _dashSrc: 'b', getBoundingClientRect: () => ({ left: 420, top: 0, right: 820, bottom: 300, width: 400, height: 300 }), querySelector: () => ({ textContent: 'Exception Drivers' }) };
  const card = { _dashSrc: 'a', classList: { add() {}, remove() {} }, querySelector: () => ({ textContent: 'Month Trend' }) };
  const handle = { addEventListener: (t, f) => { L[t] = f; }, removeEventListener: t => { delete L[t]; }, setPointerCapture() {}, releasePointerCapture() {} };
  const ctx = vm.createContext({ calls, window: { innerWidth: 1280 }, toast: m => calls.push(['toast', m]), dashPlaceCommit: (...a) => calls.push(a), setInterval: () => 1, clearInterval() {},
    document: { createElement: () => made.shift(), body: { appendChild() {}, style: {} }, querySelector: () => null, querySelectorAll: () => [target], addEventListener: (t, f) => { kd[t] = f; }, removeEventListener: t => { delete kd[t]; } } });
  vm.runInContext(grab('const DASH_LINE_MAX', 'function dashPlaceRows') + grab('// the chart under (or nearest to) the pointer', 'function dashDecoratePlace') + grab('function dashPlaceStart(', '\n/* ── Resize charts') + '\nthis.start = dashPlaceStart;', ctx);
  const ev = { button: 0, clientX: 100, clientY: 100, pointerId: 1, preventDefault() {}, stopPropagation() {} };
  ctx.start(ev, card, handle);
  L.pointermove({ clientX: 810, clientY: 150 });
  assert.equal(styles.mark.display, 'block'); assert.equal(styles.mark.left, '819px'); assert.equal(styles.mark.width, '6px'); assert.equal(styles.mark.height, '300px', 'a bar along the right edge');
  assert.equal(made.length, 0); assert.match(styles.ghost.left, /824px/); assert.equal(calls.length, 0, 'nothing is committed while dragging');
  L.pointerup(); assert.deepEqual(calls, [['a', 'b', 'right']]); assert.ok(removed >= 2 && !L.pointermove && !kd.keydown, 'tidied up');
  // a click without moving, Escape, a secondary button and a narrow window do nothing
  calls.length = 0; made.push(el('ghost'), el('mark')); ctx.start(ev, card, handle); L.pointerup(); assert.equal(calls.length, 0);
  made.push(el('ghost'), el('mark')); ctx.start(ev, card, handle); L.pointermove({ clientX: 810, clientY: 150 }); let esc = false; kd.keydown({ key: 'Escape', stopPropagation() { esc = true; }, preventDefault() {} }); assert.ok(esc && calls.length === 0);
  ctx.start({ ...ev, button: 2 }, card, handle); assert.ok(!L.pointermove);
  ctx.window.innerWidth = 800; ctx.start(ev, card, handle); assert.ok(!L.pointermove); assert.ok(calls.some(c => c[0] === 'toast' && /wider screen/.test(c[1])));
});

test('browser: committing a placement writes the draft of the right list, redraws the preview and never calls the server', async () => {
  const mk = (over = {}) => {
    const log = { toasts: [], redraws: [], painted: 0 };
    const ctx = vm.createContext({ log, currentDashType: 'psa', ddScope: 'all', ddDraft: null, dashData: null, dashCatalog: { psa: [], adviser: [] }, clone: o => JSON.parse(JSON.stringify(o)), isSubAdminUI: () => false, formName: id => id.toUpperCase(),
      ddSnapshot: () => ({ forms: {} }), paintDataSettings() { log.painted++; }, toast: m => log.toasts.push(m), switchDashboardTab: async t => { log.redraws.push(t); }, document: { querySelector: () => ({ scrollTop: 7 }) },
      dashPlaceRows: () => [['a', 'b'], ['c']], ...over });
    vm.runInContext(grab('const DASH_SIZES', '\n// Puts the charts into rows') + '\n' + grab('const ddCatalog =', '\nfunction ddSetList') + '\n' + grab('function ddSetList(', '\n// where "Choose') + '\n' + grab('function ddStart(', '\nfunction paintDataSettings') + '\n' + grab('const DASH_LINE_MAX', 'function dashPlaceRows') + '\n' + grab('function dashPlaceBuild(', '// the chart under (or nearest to) the pointer') + '\nthis.go = dashPlaceCommit; this.reset = dashPlaceReset;', ctx);
    return ctx;
  };
  const E = () => [{ src: 'kpi:total' }, { src: 'a', chart: 'bar' }, { src: 'b', chart: 'bar' }, { src: 'c', chart: 'bar' }];
  // the form's own list changes; Settings follows it; the All list is untouched
  let c = mk(); c.ddDraft = { forms: { psa: E() }, all: E() }; c.ddScope = 'adviser';
  await c.go('c', 'a', 'left');
  assert.deepEqual(clean(c.ddDraft.forms.psa).filter(e => e.chart).map(e => e.src), ['c', 'a', 'b']); assert.equal(c.ddScope, 'psa'); assert.deepEqual(c.ddDraft.all, E());
  assert.deepEqual(clean(c.dashData), clean(c.ddDraft)); assert.deepEqual(c.log.redraws, ['psa']);
  // follows All and Settings edits All → All changes
  c = mk(); c.ddDraft = { forms: {}, all: E() }; await c.go('c', 'b', 'right'); assert.deepEqual(clean(c.ddDraft.all).filter(e => e.chart).map(e => e.src), ['a', 'b', 'c']); assert.equal(c.ddDraft.all[3].w, 2); assert.deepEqual(c.ddDraft.forms, {});
  // follows All, Settings is on another form → a copy for this form, All untouched, a note
  c = mk(); c.ddDraft = { forms: {}, all: E() }; c.ddScope = 'adviser'; c.dashCatalog = { psa: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'kpi:total', card: true }] };
  await c.go('c', 'a', 'top'); assert.ok(c.ddDraft.forms.psa); assert.deepEqual(c.ddDraft.all, E()); assert.ok(c.log.toasts.some(t => /own layout/.test(t)));
  // the original layout (no list): a hint, nothing changes
  c = mk(); c.ddDraft = { forms: {} }; await c.go('c', 'a', 'top'); assert.deepEqual(c.ddDraft, { forms: {} }); assert.ok(c.log.toasts.some(t => /Choose what to show/.test(t))); assert.equal(c.log.redraws.length, 0);
  // a full line gets a hint, and the scope Settings was on is not switched
  c = mk({ dashPlaceRows: () => [['a', 'b', 'x1', 'x2', 'x3', 'x4'], ['c']] }); c.ddDraft = { forms: { psa: E() } }; c.ddScope = 'adviser'; await c.go('c', 'a', 'left');
  assert.equal(c.ddScope, 'adviser'); assert.ok(c.log.toasts.some(t => /up to 6/.test(t))); assert.deepEqual(c.ddDraft.forms.psa, E());
  // Reset lines removes only the breaks
  c = mk(); const withNl = E(); withNl[1].nl = true; withNl[3].nl = true; withNl[3].w = 2; c.ddDraft = { forms: { psa: withNl } }; c.ddScope = 'psa';
  await c.reset(); assert.deepEqual(clean(c.ddDraft.forms.psa).map(e => [e.src, e.nl, e.w]), [['kpi:total', undefined, undefined], ['a', undefined, undefined], ['b', undefined, undefined], ['c', undefined, 2]]);
  await c.reset(); assert.ok(c.log.toasts.some(t => /no lines/.test(t)), 'nothing to reset → a hint');
});

test('browser: the preview header explains placing, offers Reset lines, and the Help page documents combination graphs', () => {
  assert.ok(html.includes('Drag the corner of a chart to resize it.'));   // the sentence the resize feature already had stays as it was
  const open = grab('async function dashPreviewOpen()', 'function dashPreviewClose');
  assert.ok(open.includes('onclick="dashPlaceReset()"') && /beside another chart to share a line/.test(open));
  assert.ok(html.includes('id="set-combo-card"') && html.includes('<b>Combination graphs</b> put several measurements in one chart'));
  assert.ok(html.includes('How do I combine data in one graph and place it where I want?'));
});

/* ── line look (brightness + point size) and sideways scrolling of crowded charts ── */
test('line look: lb 20–200 (not 100) and ps 0–12 are kept on charts only; anything else is dropped; nothing stored = nothing extra', () => {
  const d = S.sanitizeDashboardData({ all: [
    { src: 'trend', chart: 'line', lb: 60, ps: 0 }, { src: 'person', chart: 'radar', lb: 200, ps: 12 }, { src: 'missed', chart: 'pie', lb: 19, ps: 13 },
    { src: 'criteria', chart: 'line', lb: 100, ps: -1 }, { src: 'sections', chart: 'line', lb: '80', ps: 2.5 }, combo({ lb: 150, ps: 6 }), { src: 'kpi:total', lb: 50, ps: 3 }] });
  assert.deepEqual(clean(d.all.map(e => [e.src, e.lb, e.ps])), [['trend', 60, 0], ['person', 200, 12], ['missed', null, null], ['criteria', null, null], ['sections', null, null], ['combo:abc', 150, 6], ['kpi:total', null, null]]);
  assert.equal(JSON.stringify(S.sanitizeDashboardData({ all: [{ src: 'trend', chart: 'line' }] })), JSON.stringify({ v: 2, forms: {}, all: [{ src: 'trend', chart: 'line' }] }));
});
test('line look: saved by an admin and read back as written', async () => {
  const put = await call('admin', 'PUT', { query: { dashboard_data: '1' }, body: { data: { all: [{ src: 'trend', chart: 'line', lb: 70, ps: 7 }, combo({ lb: 120 })], forms: {} } } });
  assert.equal(put.code, 200); const got = (await call('auditor', 'GET', { query: { dashboard_data: '1' } })).body.data.all;
  assert.deepEqual(clean(got.map(e => [e.lb, e.ps])), [[70, 7], [120, null]]);
});

const lookCtx = () => {
  const ctx = vm.createContext({});
  vm.runInContext(grab('const DASH_AXIS_W', '/* ── Resize charts by dragging') + '\nthis.tint = dashTint; this.apply = dashApplyLineLooks; this.scroll = dashScrollCfg;', ctx);
  return ctx;
};
test('browser: brightness fades below 100 and lightens above 100, for hex, short hex, rgb(a) and one-colour-per-point lists', () => {
  const c = lookCtx();
  assert.equal(c.tint('#5B7A5D', 100), '#5B7A5D', '100 = untouched');
  assert.equal(c.tint('#5B7A5D', 50), 'rgba(91,122,93,0.5)');
  assert.equal(c.tint('#000000', 200), 'rgba(166,166,166,1)', 'the most it lightens is 65% of the way to white');
  assert.equal(c.tint('#000000', 150), 'rgba(83,83,83,1)');
  assert.equal(c.tint('#fff', 40), 'rgba(255,255,255,0.4)');
  assert.equal(c.tint('rgba(10,20,30,0.5)', 50), 'rgba(10,20,30,0.25)', 'keeps the alpha it had');
  assert.equal(c.tint('rgb(0,0,0)', 20), 'rgba(0,0,0,0.2)');
  assert.deepEqual(clean(c.tint(['#000000', '#ffffff'], 50)), ['rgba(0,0,0,0.5)', 'rgba(255,255,255,0.5)']);
  assert.equal(c.tint('red', 50), 'red', 'a colour it cannot read is left alone'); assert.equal(c.tint(undefined, 50), undefined);
});
test('browser: the line look restyles line / area / radar datasets and the line series of a combination — not columns, not the pass-mark line, not untouched charts', () => {
  const c = lookCtx(), updates = [];
  const mkChart = (type, datasets) => ({ config: { type, data: { datasets } }, update: m => updates.push(m) });
  const line = () => ({ borderColor: '#000000', pointBackgroundColor: ['#000000', '#ffffff'], pointBorderColor: '#000000', pointRadius: 2, pointHoverRadius: 3 });
  const charts = new Map(), cards = [];
  const card = (src, ch) => { const cv = { id: src }; charts.set(cv, ch); cards.push({ _dashSrc: src, cv }); };
  card('trend', mkChart('line', [line()]));
  card('combo:x', mkChart('bar', [{ type: 'bar', backgroundColor: '#000000' }, { type: 'line', ...line() }, { type: 'line', _pass: true, ...line(), pointRadius: 0 }]));
  card('person', mkChart('radar', [line()]));
  card('missed', mkChart('pie', [{ backgroundColor: ['#000000'] }]));
  card('sections', mkChart('bar', [{ backgroundColor: '#000000' }]));
  card('result', mkChart('line', [line()]));   // no setting for this one
  Object.assign(c, { window: { Chart: {} }, document: { querySelectorAll: () => cards.map(x => ({ _dashSrc: x._dashSrc, cv: x.cv })) }, dashChartCanvas: k => k.cv });
  c.Chart = { getChart: cv => charts.get(cv) }; c.window.Chart = c.Chart;
  vm.runInContext('window = this.window; Chart = this.Chart; dashChartCanvas = this.dashChartCanvas; document = this.document;', c);
  c.apply([{ src: 'trend', chart: 'line', lb: 50, ps: 0 }, { src: 'combo:x', chart: 'combo', lb: 100 + 100, ps: 9 }, { src: 'person', chart: 'radar', ps: 6 }, { src: 'missed', chart: 'pie', lb: 50, ps: 5 }, { src: 'sections', chart: 'bar', lb: 50, ps: 5 }, { src: 'result', chart: 'line' }]);
  const ds = k => charts.get(cards.find(x => x._dashSrc === k).cv).config.data.datasets;
  assert.equal(ds('trend')[0].borderColor, 'rgba(0,0,0,0.5)'); assert.deepEqual(clean(ds('trend')[0].pointBackgroundColor), ['rgba(0,0,0,0.5)', 'rgba(255,255,255,0.5)']); assert.equal(ds('trend')[0].pointRadius, 0); assert.equal(ds('trend')[0].pointHoverRadius, 3);
  const [col, ln, pass] = ds('combo:x');
  assert.equal(col.backgroundColor, '#000000', 'columns are not touched'); assert.equal(ln.borderColor, 'rgba(166,166,166,1)'); assert.equal(ln.pointRadius, 9); assert.equal(ln.pointHoverRadius, 12);
  assert.equal(pass.borderColor, '#000000'); assert.equal(pass.pointRadius, 0, 'the pass-mark line keeps its look');
  assert.equal(ds('person')[0].borderColor, '#000000', 'only the point size was set'); assert.equal(ds('person')[0].pointRadius, 6);
  assert.equal(ds('missed')[0].backgroundColor[0], '#000000'); assert.equal(ds('sections')[0].backgroundColor, '#000000'); assert.equal(ds('result')[0].borderColor, '#000000');
  assert.equal(updates.length, 3, 'only the charts that were restyled are redrawn');
  c.apply(null); c.apply([]);   // nothing chosen → nothing happens, nothing throws
});

test('browser: a crowded column / line chart gets a scroll area and fixed side axes; one that fits is left exactly as it was', () => {
  const c = lookCtx(), mkEl = () => ({ style: {}, dataset: {}, children: [], appendChild(x) { if (x.parentElement) x.parentElement.children.splice(x.parentElement.children.indexOf(x), 1); this.children.push(x); x.parentElement = this; }, getContext: () => ({}) });
  const dom = []; 
  const mkHost = width => { const host = mkEl(); host.clientWidth = width; host.insertBefore = (n, ref) => { if (n.parentElement) n.parentElement.children.splice(n.parentElement.children.indexOf(n), 1); host.children.splice(Math.max(0, host.children.indexOf(ref)), 0, n); n.parentElement = host; }; const cv = mkEl(); cv.id = 'chart-x-0'; host.appendChild(cv); return { host, cv }; };
  Object.assign(c, { document: { createElement: t => { const e = mkEl(); e.tag = t; dom.push(e); return e; }, getElementById: () => null } });
  vm.runInContext('document = this.document;', c);
  const cfg = (n, extra = {}) => ({ type: 'bar', data: { labels: Array.from({ length: n }, (_, i) => 'L' + i), datasets: [] }, options: { scales: { x: {}, y: { ticks: { color: '#t' }, grid: {} } } }, ...extra });
  // fits: nothing changes at all
  let { host, cv } = mkHost(900), cf = cfg(5); const before = JSON.stringify(cf);
  assert.equal(c.scroll(cv, cf, 60), false); assert.equal(JSON.stringify(cf), before); assert.equal(host.style.display, undefined); assert.equal(host.children.length, 1);
  // crowded: scroll area with the width every point needs; the in-chart axis labels are switched off and side canvases hold them
  ({ host, cv } = mkHost(900)); cf = cfg(40);
  assert.equal(c.scroll(cv, cf, 60), true);
  assert.equal(host.style.display, 'flex'); assert.equal(cv.dataset.scrolled, '1');
  const inner = cv.parentElement, scroll = inner.parentElement;
  assert.match(inner.style.cssText, new RegExp(`width:${40 * 60}px`)); assert.match(scroll.style.cssText, /overflow-x:auto/);
  assert.deepEqual(host.children.map(x => x.id || x.tag), ['chart-x-0-axis', 'div'], 'one fixed axis on the left, then the scroll area');
  assert.equal(cf.options.scales.y.ticks.display, false); assert.equal(cf.options.scales.y.ticks.color, '#t', 'the rest of the axis settings stay'); assert.equal(cf.options.scales.y.border.display, false);
  assert.deepEqual(clean(cf.plugins.map(p => p.id)), ['fixedYAxisSide'], 'named so the enlarged copy drops it');
  assert.equal(c.scroll(cv, cf, 60), false, 'never wrapped twice');
  // two value axes (combination): one fixed on each side
  ({ host, cv } = mkHost(900)); cf = cfg(40); cf.options.scales.y1 = { position: 'right', ticks: {} };
  assert.equal(c.scroll(cv, cf, 72), true); assert.deepEqual(host.children.map(x => x.id || x.tag), ['chart-x-0-axis', 'div', 'chart-x-0-r-axis']);
  assert.ok(cf.options.scales.y1.ticks.display === false && cf.options.scales.y.ticks.display === false);
  // never for bars drawn sideways, radial / radar charts, or a chart with no value axis
  for (const bad of [cfg(40, { options: { indexAxis: 'y', scales: { y: {} } } }), cfg(40, { type: 'pie' }), cfg(40, { type: 'radar' }), cfg(40, { options: { scales: { r: {} } } })]) { ({ host, cv } = mkHost(900)); assert.equal(c.scroll(cv, bad, 60), false); }
  ({ host, cv } = mkHost(0)); assert.equal(c.scroll(cv, cfg(40), 60), false, 'a hidden card (no width yet) is left alone');
  // wired in: the generic chart and the combination graph use it, the enlarged copy shows the count axis too, and the line look is applied after every draw
  assert.ok(grab('function drawDashChart(', '\n/* ── Resize charts').includes('dashScrollCfg(cv, cfg, 60)'));
  assert.ok(grab('function drawComboChart(', '\n/* ═══').includes('dashScrollCfg(cv, cfg, 72)'));
  assert.ok(grab('function dashZoomOpen(', 'function dashZoomKey').includes('y1.ticks'));
  assert.ok(grab('async function switchDashboardTab(', '/* ── Chart sizes').includes('dashApplyLineLooks(choice)'));
});

test('browser: the Settings sliders are offered for line / area / radar charts and combinations with a line, and write lb / ps into the draft', () => {
  const ctx = vm.createContext({ esc: s => String(s), clone: o => JSON.parse(JSON.stringify(o)), ddScope: 'all', paintDataSettings() {}, dashCatalog: { all: [{ id: 'trend' }, { id: 'kpi:total', card: true }] },
    ddDraft: { forms: {}, all: [{ src: 'kpi:total' }, { src: 'trend', chart: 'line' }, { src: 'missed', chart: 'pie' }, combo()] } });
  vm.runInContext(grab('const ddCatalog =', '\nfunction ddSetList') + '\n' + grab('function ddSetList(', '\n// where "Choose') + '\n' + grab('function ddStart(', '\nfunction paintDataSettings') + '\n' + grab('const DD_LINE_KINDS', '/* ── Settings → Dashboard → Combination graphs'), ctx);
  const run = c => vm.runInContext(c, ctx), look = id => run(`ddLookHtml('${id}', ddDraft.all.find(e => e.src === '${id}'))`);
  assert.match(look('trend'), /Brightness[\s\S]*Point size/); assert.match(look('trend'), /Original/); assert.match(look('trend'), /Auto/); assert.doesNotMatch(look('trend'), /Reset/);
  assert.equal(look('missed'), '', 'a pie has no line'); assert.match(look('combo:abc'), /Point size/);
  run("ddDraft.all[3].combo.series = [{ m: 'avg', kind: 'bar' }, { m: 'pass', kind: 'line' }]"); assert.equal(look('combo:abc'), '', 'columns + the pass-mark line: no line to style');
  for (const k of ['line', 'area', 'radar']) assert.equal(run(`ddHasLine({ chart: '${k}' })`), true); assert.equal(run("ddHasLine({ chart: 'bar' })"), false);
  run("ddLook('trend','lb','60'); ddLook('trend','ps','0')"); assert.deepEqual(clean(run('ddDraft.all[1]')), { src: 'trend', chart: 'line', lb: 60, ps: 0 });
  assert.match(look('trend'), /60%/); assert.match(look('trend'), /0 px/); assert.match(look('trend'), /Reset/);
  run("ddLook('trend','lb','100')"); assert.equal(run('ddDraft.all[1].lb'), undefined, '100% is the original look: nothing stored');
  run("ddLook('trend','ps','99'); ddLook('trend','ps','abc')"); assert.equal(run('ddDraft.all[1].ps'), undefined, 'a bad value clears it rather than storing it');
  run("ddLook('trend','lb','150'); ddLook('trend','ps','5'); ddLookReset('trend')"); assert.deepEqual(clean(run('ddDraft.all[1]')), { src: 'trend', chart: 'line' });
  run("ddLook('kpi:total','lb','50')"); assert.deepEqual(clean(run('ddDraft.all[0]')), { src: 'kpi:total' }, 'number cards have no line');
  const el = { value: '8', nextElementSibling: { textContent: '' } }; run('0'); ctx.el = el; run("ddLookLive(el, ' px')"); assert.equal(el.nextElementSibling.textContent, '8 px');
  // where they appear
  assert.ok(grab('function paintDataSettings()', '/* Arrange: the order').includes('ddLookHtml(c.id, cur)'));
  assert.ok(grab('function paintComboSettings()', '\n/* pictures').includes('ddLookHtml(e.src, e)'));
  assert.ok(html.includes('Line look'));
});
