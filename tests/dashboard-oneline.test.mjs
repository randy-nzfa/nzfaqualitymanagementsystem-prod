/**
 * Dashboard — "All in one line" (Settings → Dashboard → Charts per line, and the quick control inside Preview Dashboard).
 * The server side is checked directly; the page's own layout / placing / resizing code is run for real in a VM.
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
const F = await imp('_forms.js');
const S = await imp('stats.js');
const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
const grab = (start, end) => { const i = html.indexOf(start); assert.ok(i > -1, start); const j = html.indexOf(end, i); assert.ok(j > -1, end); return html.slice(i, j); };

/* ───────── server: what may be saved ───────── */
test('server: "all" is a valid Charts per line value (for all dashboards and per form); anything else is dropped', () => {
  const map = new Map([['f1', {}], ['f2', {}]]);
  const keep = S.sanitizeDashboardData({ all: [], rows: { all: 'all', forms: { f1: 'all', f2: 2 } } }, map);
  assert.deepEqual(keep.rows, { all: 'all', forms: { f1: 'all', f2: 2 } });
  for (const bad of [4, 5, 6, 0, '4', 'ALL', 'All', true, null, ['all'], {}]) {
    const d = S.sanitizeDashboardData({ all: [], rows: { all: bad, forms: { f1: bad } } }, map);
    assert.ok(!('rows' in d), 'dropped: ' + JSON.stringify(bad));
  }
  assert.deepEqual(S.sanitizeDashboardData({ all: [], rows: { all: 3 } }, map).rows, { all: 3 });          // the old values still work
  assert.deepEqual(S.sanitizeDashboardData({ all: [], rows: { forms: { gone: 'all', f1: 'all' } } }, map).rows, { forms: { f1: 'all' } });  // a deleted form is forgotten
  assert.deepEqual(S.ROW_COUNTS, [1, 2, 3, 'all']);
});

let tokens;
beforeEach(async () => {
  fake.reset(); sheets.resetCaches();
  await sheets.ensureSchema(); await F.ensureBuiltinForms();
  tokens = { admin: await auth.createToken(await sheets.appendRow('Users', { id: 'u-a', username: 'admin', role: 'admin', status: 'approved', linked_name: '' })) };
});
test('server: saved through the real endpoint and read back; "everyone sees it"', async () => {
  const call = async (method, body) => { const res = { code: 200, status(c) { this.code = c; return this; }, json(o) { this.body = o; return this; }, end() { return this; } };
    await S.default({ method, query: { dashboard_data: '1' }, body, headers: { 'x-session-token': tokens.admin } }, res); return res; };
  const put = await call('PUT', { data: { all: [{ src: 'trend', chart: 'bar' }, { src: 'missed', chart: 'pie' }], rows: { all: 'all' } } });
  assert.equal(put.code, 200, JSON.stringify(put.body));
  assert.equal(put.body.data.rows.all, 'all');
  assert.equal((await call('GET')).body.data.rows.all, 'all');
});

/* ───────── the page: layout ───────── */
function layoutCtx(perRow) {
  const els = {}, gridCls = new Set(['md:grid-cols-2']);
  const grid = { classList: { add: c => gridCls.add(c), remove: c => gridCls.delete(c), contains: c => gridCls.has(c) } };
  const mk = () => { const vars = {}, cls = new Set(); const card = { style: { setProperty: (k, v) => { vars[k] = v; } }, classList: { add: c => cls.add(c), remove: c => cls.delete(c) }, vars, cls, parentElement: grid }; return { card, canvas: { closest: () => card } }; };
  for (const id of ['chart-trend', 'chart-missed', 'chart-by', 'chart-x-0', 'chart-x-1']) els[id] = mk();
  const ctx = vm.createContext({ dashPerRow: () => perRow.v, document: { getElementById: id => (els[id] ? els[id].canvas : null) } });
  vm.runInContext(grab('function arrangeDashCards(', '\n/* ── Selectable Dashboard data') + '\nthis.go = arrangeDashCards;', ctx);
  return { ctx, els, gridCls };
}
const EXTRAS = [{ src: 'field:program', wide: false }, { src: 'criteria', wide: true }];
const CHOICE = [{ src: 'trend' }, { src: 'missed' }, { src: 'person' }, { src: 'field:program' }, { src: 'criteria' }];

test('page: All in one line puts every chart in one row, in order, ignoring sizes and dragged widths', () => {
  const perRow = { v: 'all' }, { ctx, els, gridCls } = layoutCtx(perRow);
  ctx.go([{ src: 'trend', size: 'lg' }, { src: 'missed', w: 2 }, { src: 'person', nl: true }, { src: 'field:program' }, { src: 'criteria' }], EXTRAS);
  assert.ok(gridCls.has('dash-oneline') && !gridCls.has('dash-sized') && !gridCls.has('md:grid-cols-2'));
  const ids = ['chart-trend', 'chart-missed', 'chart-by', 'chart-x-0', 'chart-x-1'];
  assert.deepEqual(ids.map(i => els[i].card.style.order), [0, 1, 2, 3, 4]);
  assert.ok(ids.every(i => els[i].card.style.gridColumn === 'auto' && !els[i].card.cls.has('dash-span') && els[i].card.vars['--dspan'] === undefined), 'no column spans: equal widths');
  // the arranged order is respected
  ctx.go([{ src: 'criteria' }, { src: 'trend' }], EXTRAS);
  assert.deepEqual([els['chart-x-1'].card.style.order, els['chart-trend'].card.style.order], [0, 1]);
});

test('page: the other layouts are untouched, and going back from one line restores the grid', () => {
  const perRow = { v: 'all' }, { ctx, els, gridCls } = layoutCtx(perRow);
  ctx.go(CHOICE, EXTRAS);
  assert.ok(gridCls.has('dash-oneline'));
  perRow.v = 2; ctx.go(CHOICE, EXTRAS);
  assert.ok(gridCls.has('dash-sized') && !gridCls.has('dash-oneline'));
  assert.deepEqual(['chart-trend', 'chart-missed', 'chart-by'].map(i => els[i].card.vars['--dspan']), [3, 3, 3], '2 per line = half a row each, as before');
  assert.ok(['chart-trend', 'chart-missed'].every(i => els[i].card.style.gridColumn === ''), 'the one-line inline column is cleared');
  perRow.v = 3; ctx.go(CHOICE.slice(0, 3), EXTRAS);
  assert.deepEqual(['chart-trend', 'chart-missed', 'chart-by'].map(i => els[i].card.vars['--dspan']), [2, 2, 2]);
  perRow.v = 0; ctx.go(CHOICE.slice(0, 2), EXTRAS);                              // Auto + nothing sized: the original arrangement (no sized grid at all)
  assert.ok(!gridCls.has('dash-oneline'));
});

/* ───────── the page: dragging ───────── */
const placeCtx = () => { const ctx = vm.createContext({}); vm.runInContext(grab('const DASH_SIZES', '\n// Puts the charts into rows') + '\nconst DASH_LINE_MAX = 6;\n' + grab('function dashPlaceBuild(', '\n// which list a placement changes') + '\nthis.build = dashPlaceBuild;', ctx); return ctx; };
const E = n => Array.from({ length: n }, (_, i) => ({ src: 's' + i, chart: 'bar' }));
const ROW = n => [Array.from({ length: n }, (_, i) => 's' + i)];

test('page: dragging in the one-line layout has no six-chart limit and writes no widths', () => {
  const ctx = placeCtx();
  assert.deepEqual(ctx.build(E(7), ROW(7), 's6', 's6', 'right', true), null, 'dropping a chart on itself changes nothing');
  const r = ctx.build(E(8), ROW(8), 's7', 's0', 'left', true);                   // move the 8th chart to the front of a line of eight
  assert.ok(r && !r.error);
  assert.deepEqual(r.list.map(e => e.src), ['s7', 's0', 's1', 's2', 's3', 's4', 's5', 's6']);
  assert.deepEqual(r.rows, [['s7', 's0', 's1', 's2', 's3', 's4', 's5', 's6']]);
  assert.ok(r.list.every(e => e.w === undefined), 'no dragged widths: every chart keeps equal width');
  assert.equal(r.list.filter(e => e.nl).length, 1); assert.equal(r.list[0].nl, true);
  const after = ctx.build(E(8), ROW(8), 's0', 's7', 'right', true);              // …or to the very end
  assert.deepEqual(after.list.map(e => e.src), ['s1', 's2', 's3', 's4', 's5', 's6', 's7', 's0']);
});

test('page: the normal layouts keep their rules (six charts per line at most, widths split between charts that share a line)', () => {
  const ctx = placeCtx();
  const full = ctx.build(E(7), [ROW(6)[0], ['s6']], 's6', 's0', 'right');
  assert.equal(full && full.error, 'full', 'a seventh chart cannot join a line of six');
  const two = ctx.build(E(2), [['s0'], ['s1']], 's1', 's0', 'right');
  assert.deepEqual(two.list.map(e => e.w), [3, 3], 'two charts that share a line split the six columns');
});

test('page: in one-line mode a drop is only "before" or "after" a chart, and resizing changes only the height', () => {
  assert.ok(html.includes("classList.contains('dash-oneline')) zone = x < r.left + r.width / 2 ? 'left' : 'right'"), 'drop zones');
  assert.ok(html.includes("wide: window.innerWidth >= 1024 && !(grid.classList && grid.classList.contains('dash-oneline'))"), 'no width resize in one line');
  assert.ok(html.includes("dashPerRow(sc.scope) === 'all'"), 'the placement code is told when the layout is one line');
  const ctx = vm.createContext({ window: { innerWidth: 1400 }, getComputedStyle: () => ({ columnGap: '16px' }), dashChartCanvas: () => ({ parentElement: { offsetHeight: 300 } }) });
  vm.runInContext(grab('function dashResizeMetrics(', '\nfunction dashResizeStart') + '\nthis.m = dashResizeMetrics;', ctx);
  const card = (oneLine) => { const grid = { classList: { contains: c => oneLine && c === 'dash-oneline' }, getBoundingClientRect: () => ({ width: 1000 }) };
    return { parentElement: grid, getBoundingClientRect: () => ({ width: 330, left: 0, top: 0, height: 360 }) }; };
  assert.equal(ctx.m(card(false)).wide, true, 'normal layout: width can be dragged on a desktop');
  assert.equal(ctx.m(card(true)).wide, false, 'one line: only the height');
});

/* ───────── the page: the controls ───────── */
test('page: Settings → Charts per line stores "all", and the choice is read per form with a fallback to all dashboards', () => {
  const ctx = vm.createContext({ ddDraft: {}, ddScope: 'all', clone: x => JSON.parse(JSON.stringify(x)), paintDataSettings: () => {} });
  vm.runInContext(grab('const ddRows =', '\nasync function ddSave') + '\nthis.rows = () => ddRows(); this.set = ddSetRows; this.scope = s => { ddScope = s; };', ctx);
  ctx.set('all'); assert.equal(ctx.rows(), 'all');
  ctx.set(2); assert.equal(ctx.rows(), 2);
  for (const bad of [4, 'ALL', 'x', null, undefined]) { ctx.set('all'); ctx.set(bad); assert.equal(ctx.rows(), 0, 'cleared by ' + String(bad)); }
  ctx.scope('f1'); ctx.set('all'); assert.equal(ctx.rows(), 'all');
  ctx.scope('all'); assert.equal(ctx.rows(), 0, 'a per-form choice does not change All dashboards');
  const pick = vm.createContext({ dashData: { rows: { all: 'all', forms: { x: 2 } } }, currentDashType: 'y' });
  vm.runInContext(grab('const dashPerRow =', '\nconst isBuiltinId') + '\nthis.f = dashPerRow;', pick);
  assert.equal(pick.f('x'), 2); assert.equal(pick.f('y'), 'all'); assert.equal(pick.f(), 'all');
  assert.ok(html.includes("onclick=\"ddSetRows('all')\"") && html.includes('All in one line</button>`;') && html.includes('${lineBtn(3, \'3 charts\')}${allLineBtn}'), 'the Settings button is there, beside Auto / 1 / 2 / 3');
});

test('page: the preview has its own Charts per line control, which changes only the draft', async () => {
  assert.ok(html.includes('[[0, \'Auto\'], [1, \'1\'], [2, \'2\'], [3, \'3\'], [\'all\', \'All in one line\']]') && html.includes('onclick="dashPreviewLines('), 'buttons in the preview bar');
  const calls = [];
  const mkCtx = over => vm.createContext({ dashPreview: {}, ddDraft: {}, currentDashType: 'psa', ddScope: 'all', ddSnapshot: () => ({}), ddStart: () => ['start'], ddSetList: l => calls.push(['setList', l]),
    ddSetRows: n => calls.push(['rows', n]), dashPlaceFinish: async (t, c) => { calls.push(['finish', t, c]); }, dashPlaceNoScope: () => calls.push(['noScope']),
    dashPlaceScope: () => ({ scope: 'psa', copied: false }), ...over });
  const src = grab('async function dashPreviewLines(', '\nasync function dashPlaceReset') + '\nthis.go = dashPreviewLines;';
  let ctx = mkCtx({}); vm.runInContext(src, ctx);
  await ctx.go('all'); assert.deepEqual(calls.splice(0), [['rows', 'all'], ['finish', 'psa', false]]);
  assert.equal(ctx.ddScope, 'psa', 'the form\'s own choice is the one that changes');
  ctx = mkCtx({ dashPlaceScope: () => ({ scope: 'psa', copied: true }) }); vm.runInContext(src, ctx);
  await ctx.go(2); assert.deepEqual(calls.splice(0), [['setList', ['start']], ['rows', 2], ['finish', 'psa', true]], 'a dashboard that followed All dashboards gets its own copy first');
  ctx = mkCtx({ dashPlaceScope: () => null }); vm.runInContext(src, ctx);
  await ctx.go('all'); assert.deepEqual(calls.splice(0), [['noScope']], 'a dashboard still on the original layout explains what to do first');
  ctx = mkCtx({ dashPreview: null }); vm.runInContext(src, ctx);
  await ctx.go('all'); assert.deepEqual(calls.splice(0), [], 'nothing happens outside the preview');
  // the highlighted button follows what the dashboard uses
  const btns = ['0', '1', '2', '3', 'all'].map(v => { const on = new Set(); return { dataset: { lines: v }, classList: { toggle: (c, f) => (f ? on.add(c) : on.delete(c)) }, on }; });
  const paint = vm.createContext({ dashPreview: {}, dashPerRow: () => 'all', document: { querySelectorAll: () => btns } });
  vm.runInContext(grab('function dashPreviewPaintLines(', '\n/* Picks Charts per line') + '\nthis.p = dashPreviewPaintLines;', paint);
  paint.p(); assert.deepEqual(btns.map(b => b.on.has('on')), [false, false, false, false, true]);
  const closed = vm.createContext({ dashPreview: null, dashPerRow: () => { throw new Error('must not run'); }, document: {} });
  vm.runInContext(grab('function dashPreviewPaintLines(', '\n/* Picks Charts per line') + '\nthis.p = dashPreviewPaintLines;', closed);
  assert.doesNotThrow(() => closed.p(), 'does nothing when no preview is open');
});

test('page: the CSS for the one-line layout scrolls sideways, keeps equal columns, and leaves phones alone', () => {
  const css = grab('/* "All in one line" (Charts per line)', '</style>');
  assert.ok(/@media \(min-width:768px\)/.test(css) && /grid-auto-flow:column/.test(css) && /grid-auto-columns:minmax\(21rem,1fr\)/.test(css) && /overflow-x:auto/.test(css));
  assert.ok(/\.dash-oneline > \.card\{ grid-column:auto !important; \}/.test(css), 'inline spans cannot break the row');
});
