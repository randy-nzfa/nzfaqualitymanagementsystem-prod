/**
 * Unified Stats API
 *
 * GET /api/stats?type=psa|adviser         → org-wide analytics (admin/auditor/viewer)
 * GET /api/stats?type=psa|adviser&mine=1  → the logged-in psa/adviser's own analytics
 *
 * Optional filters (all scopes): year, month, date_from, date_to, case_type,
 * associate (psa only), adviser (adviser only), q (free-text search, mine scope).
 *
 * Every payload also carries `dash` = { criteria, fields } — the average result of each criterion and, for each
 * category field of the form (Program, Case Type, Insurer, Auditor, a drop-down added in the Form Builder …), the
 * average score and number of audits per value. They feed the Dashboard's selectable data (see "Dashboard data").
 *
 * GET /api/stats?dashboard_data=1   any approved user → { data }  (admin also gets `catalog`, what each form can show)
 * PUT /api/stats?dashboard_data=1   admin only        { data: { all, forms } }
 */

import { readTable } from './_db.js';
import { verifySessionLive, verifyAdmin, sameName } from './_auth.js';
import { getSetting, setSetting } from './_settings.js';
import { withActivityLog } from './_activity.js';
import { accessFor } from './_roles.js';
import { featureOk, isSubAdmin, adminMayUseForm } from './_admin.js';
import { ensureBootstrap } from './_bootstrap.js';
import { featureBlocked } from './_features.js';
import { getForm, loadForms, criteriaBreakdown, passMarkOf, passRequiredOf, activeSections, categoricalFields, itemAverages, fieldValue } from './_forms.js';

const num = v => Number(v) || 0;

function buildRangeFilters(req) {
  const year = req.query.year || 'all';
  const month = req.query.month || 'all';
  const dateFrom = req.query.date_from || '';
  const dateTo = req.query.date_to || '';
  const period = req.query.period || 'all'; // 'month' | 'quarter' | 'all' (personal scope shortcut)
  const q = (req.query.q || '').trim().toLowerCase();

  const now = new Date();
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
  const startOfQuarter = new Date(now.getFullYear(), Math.floor(now.getMonth() / 3) * 3, 1);
  const fromDate = dateFrom ? new Date(dateFrom + 'T00:00:00') : null;
  const toDate = dateTo ? new Date(dateTo + 'T23:59:59') : null;

  const matchesYearMonth = d => {
    if (year === 'all') return true;
    if (d.getFullYear() !== Number(year)) return false;
    if (month !== 'all' && (d.getMonth() + 1) !== Number(month)) return false;
    return true;
  };

  return function matches(dateStr) {
    const d = new Date(dateStr);
    if (fromDate && d < fromDate) return false;
    if (toDate && d > toDate) return false;
    if (!fromDate && !toDate) {
      if (period === 'month' && d < startOfMonth) return false;
      if (period === 'quarter' && d < startOfQuarter) return false;
      if (period === 'all' && !matchesYearMonth(d)) return false;
    }
    return true;
  };
}

function missedActionsBreakdown(rows) {
  const map = {};
  rows.forEach(r => {
    const m = r.missed_actions;
    if (!m || m === 'None') return;
    m.split('|').map(t => t.trim()).filter(t => t && t !== 'None').forEach(tag => { map[tag] = (map[tag] || 0) + 1; });
  });
  return Object.entries(map).map(([label, count]) => ({ label, count })).sort((a, b) => b.count - a.count);
}

/**
 * Builds the 12-month trend series. When `year` is 'all' (no Year filter
 * applied), this always shows the trailing 12 months from today, regardless
 * of any other dashboard filter (Month, Date Range, Program, Case Type,
 * Associate/Adviser) — the trend is meant to be a stable, always-visible
 * baseline. The one exception is the Year filter itself: when a specific
 * year is selected, the trend switches to showing Jan–Dec of that year
 * instead, so the "12-Month Trend" chart actually reflects the chosen year.
 */
/**
 * Builds the 12-month trend series. Always scoped to a single calendar year
 * (Jan-Dec) rather than a rolling window — a rolling "trailing 12 months from
 * today" can straddle two different years (e.g. Apr 2025 - Mar 2026), which
 * mixes two years' worth of month labels on one chart and makes it feel
 * crowded/confusing. When `year` is 'all' (no Year filter applied), this
 * defaults to the CURRENT calendar year; when a specific year is selected, it
 * shows Jan-Dec of that year instead.
 */
function monthlyTrend(rows, dateField = 'date_of_assessment', year = 'all') {
  // A specific Year picked -> scope to that one calendar year (Jan-Dec), and
  // since every bucket then shares the same year, the month label alone is
  // enough (no need to repeat the year on every tick).
  // Year left on "All" -> show every month across every year present in the
  // data instead of restricting to just one year (the chart gets horizontal
  // scroll on the frontend to stay readable when this spans many months), and
  // since months now span multiple years, each label includes its year to
  // tell e.g. "Jan 2025" apart from "Jan 2026".
  const singleYear = year !== 'all';
  const rangeStart = singleYear ? new Date(Number(year), 0, 1) : null;
  const rangeEnd = singleYear ? new Date(Number(year), 11, 31, 23, 59, 59) : null;

  const buckets = {};
  rows.forEach(r => {
    const d = new Date(r[dateField]);
    if (isNaN(d)) return;
    if (singleYear && (d < rangeStart || d > rangeEnd)) return;
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
    if (!buckets[key]) buckets[key] = { sum: 0, count: 0, date: new Date(d.getFullYear(), d.getMonth(), 1) };
    buckets[key].sum += num(r.score); buckets[key].count++;
  });
  return Object.values(buckets).sort((a, b) => a.date - b.date)
    .map(b => ({
      month_label: b.date.toLocaleDateString('en-US', singleYear ? { month: 'short' } : { month: 'short', year: 'numeric' }),
      avg_score: round2(b.sum / b.count), count: b.count
    }));
}

/**
 * Year-over-year companion to monthlyTrend() — one point per calendar year
 * instead of one per month, so the dashboard's trend chart can be toggled
 * between "Month Trend" (within one year) and "Year Trend" (across every
 * year present in the data). Deliberately ignores the Year filter entirely
 * — a "trend across years" view wouldn't make sense restricted to one year.
 */
function yearlyTrend(rows, dateField = 'date_of_assessment') {
  const buckets = {};
  rows.forEach(r => {
    const d = new Date(r[dateField]);
    if (isNaN(d)) return;
    const key = d.getFullYear();
    if (!buckets[key]) buckets[key] = { sum: 0, count: 0 };
    buckets[key].sum += num(r.score); buckets[key].count++;
  });
  return Object.entries(buckets).sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([yr, v]) => ({ month_label: yr, avg_score: round2(v.sum / v.count), count: v.count }));
}

/**
 * Week companion to monthlyTrend() — one point per calendar week (Monday–Sunday), labelled with the Monday that
 * starts it. Follows the Year filter the same way the month trend does: a specific year shows only that year's weeks,
 * "All" shows every week present in the data (with the year in the label, since weeks then span several years).
 * Date strings (YYYY-MM-DD) are read as plain calendar dates, so a week never shifts with the server's time zone.
 */
function weeklyTrend(rows, dateField = 'date_of_assessment', year = 'all') {
  const singleYear = year !== 'all';
  const buckets = {};
  rows.forEach(r => {
    const raw = String(r[dateField] || '');
    const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
    const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : (() => { const x = new Date(raw); return isNaN(x) ? x : new Date(Date.UTC(x.getFullYear(), x.getMonth(), x.getDate())); })();
    if (isNaN(d)) return;
    if (singleYear && d.getUTCFullYear() !== Number(year)) return;
    const monday = new Date(d); monday.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
    const key = monday.toISOString().slice(0, 10);
    if (!buckets[key]) buckets[key] = { sum: 0, count: 0, date: monday };
    buckets[key].sum += num(r.score); buckets[key].count++;
  });
  return Object.values(buckets).sort((a, b) => a.date - b.date)
    .map(b => ({
      month_label: b.date.toLocaleDateString('en-US', singleYear ? { month: 'short', day: 'numeric', timeZone: 'UTC' } : { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }),
      week_start: b.date.toISOString().slice(0, 10),
      avg_score: round2(b.sum / b.count), count: b.count
    }));
}

// Keeps 6 decimals (name kept for the many call sites). The dashboard cuts values to 1 decimal for display,
// so they must not be rounded to 2 decimals first (99.996 would otherwise turn into 100.00).
function round2(n) { return Math.round(n * 1e6) / 1e6; }

/** Filters rows to a specific calendar year (used only for the trend chart —
 * see the note on monthlyTrend() for why it's isolated from every other filter). */
function filterByYear(rows, year, dateField = 'date_of_assessment') {
  if (year === 'all') return rows;
  return rows.filter(r => { const d = new Date(r[dateField]); return !isNaN(d) && d.getFullYear() === Number(year); });
}


/* ── Dashboard chart types (admin-chosen) ───────────────────────────────────────────────────────────────
 * Each dashboard has three charts. Admin picks the chart type of each one in Settings → Dashboard charts:
 *   all   = the default for every dashboard,   forms[<form id>] = an override for one form's dashboard.
 * Stored as one JSON value (key "dashboard_charts") in AppSettings.
 *   GET /api/stats?chart_types=1   any approved user   → { charts, options }
 *   PUT /api/stats?chart_types=1   admin only          { charts: { all, forms } }
 */
export const CHART_OPTIONS = {
  trend:  ['area', 'line', 'bar'],
  missed: ['pie', 'doughnut', 'polar', 'bar', 'hbar'],
  by:     ['bar', 'hbar', 'line', 'radar']
};
export const CHART_DEFAULTS = { trend: 'area', missed: 'pie', by: 'bar' };
const CHART_SETTING_KEY = 'dashboard_charts';

export function sanitizeChartTypes(input, formIds = null) {
  const i = input && typeof input === 'object' ? input : {};
  const pickSet = (src, withFallback) => {
    const out = {};
    const o = src && typeof src === 'object' ? src : {};
    for (const slot of Object.keys(CHART_OPTIONS)) {
      if (CHART_OPTIONS[slot].includes(o[slot])) out[slot] = o[slot];
      else if (withFallback) out[slot] = CHART_DEFAULTS[slot];
    }
    return out;
  };
  const forms = {};
  const inForms = i.forms && typeof i.forms === 'object' ? i.forms : {};
  for (const [id, v] of Object.entries(inForms)) {
    if (formIds && !formIds.includes(id)) continue;
    const part = pickSet(v, false);
    if (Object.keys(part).length) forms[id] = part;
  }
  return { all: pickSet(i.all, true), forms };
}

async function readChartTypes() {
  let saved = null;
  try { saved = JSON.parse(await getSetting(CHART_SETTING_KEY, '')); } catch { saved = null; }
  return sanitizeChartTypes(saved);
}

async function chartTypesRoute(req, res) {
  if (req.method === 'GET') {
    const session = await verifySessionLive(req, res);
    if (!session) return;
    return res.status(200).json({ status: 'success', charts: await readChartTypes(), options: CHART_OPTIONS, defaults: CHART_DEFAULTS });
  }
  if (req.method === 'PUT') {
    const admin = await verifyAdmin(req, res, 'settings');
    if (!admin) return;
    const body = req.body || {};
    if (!body.charts || typeof body.charts !== 'object') return res.status(400).json({ status: 'error', message: 'Chart settings are missing.' });
    const ids = (await loadForms()).map(f => String(f.id));
    let charts = sanitizeChartTypes(body.charts, ids);
    if (isSubAdmin(admin)) {   // an Operations Administrator changes only its own departments' dashboards — the default and every other form stay exactly as they are
      const saved = await readChartTypes();
      const next = { all: saved.all, forms: { ...saved.forms } };
      for (const id of ids.filter(id => adminMayUseForm(admin, id))) { if (charts.forms[id]) next.forms[id] = charts.forms[id]; else delete next.forms[id]; }
      charts = next;
    }
    await setSetting(CHART_SETTING_KEY, JSON.stringify(charts), admin.username);
    return res.status(200).json({ status: 'success', charts, message: 'Dashboard chart types saved.' });
  }
  return res.status(405).json({ status: 'error', message: 'Method not allowed' });
}

/* ── Dashboard data (admin-chosen) ──────────────────────────────────────────────────────────────────────
 * Which statistics a Dashboard shows, as which kind of chart — any number of them (multi-select):
 *   data.all          = the choice for every dashboard         (absent = the original Dashboard layout)
 *   data.forms[<id>]  = the choice for one form's dashboard    (absent = follows `all`)
 * A choice is an ordered list of { src, chart } — the order IS the arrangement of the dashboard. `src` is one of DATA_SOURCES, or "field:<key>" for a category field
 * of that form (what a form can offer depends on its own definition — see dataSourcesFor()). Stored as one JSON
 * value (key "dashboard_data") in AppSettings. Nothing saved = every dashboard looks exactly as it always did.
 * Besides charts, the number CARDS on top of a dashboard are selectable too (`card: true` — they have no chart type,
 * so their entry is just { src }): the four summary cards (Total Audits, Avg Score, Pass Rate, Failed) and the row of
 * score cards (one per section / criterion, e.g. Timeframes, Communication). In a chosen selection anything that is
 * not ticked is not shown — nothing stays on the dashboard behind the admin's back.
 * Each CHART entry can also carry an optional `size` (one of CHART_SIZES: sm · md · lg · full) — how much room that chart takes on
 * the dashboard. No `size` = "Auto": the layout the chart always had. Number cards never carry a size.
 * Layout, both optional and both chosen in Settings → Dashboard data:
 *   · a CHART entry can carry `w` (1–6: how many of the desktop's six columns it takes) and `h` (its height in px, 120–900) — set by dragging
 *     the chart's corner in the Dashboard preview; they win over `size`. No `w` / `h` = the size (or Auto) decides, exactly as before.
 *   · data.rows = { all?: n, forms?: { <id>: n } } with n = 1 | 2 | 3 | "all" — "Charts per line": how many charts that have no size of their own
 *     share one line; "all" puts every chart on ONE line (equal widths, scrolling sideways when they do not fit, tablets and larger).
 *     Absent = Auto (the original arrangement). A form without its own value follows `all`.
 *   · a chart drawn as a line, area or radar (and a combination graph with a line / area series) can carry `lb` (line brightness in %, 20–200,
 *     100 = the original colour: below 100 fades the line, above 100 lightens it) and `ps` (size of the points on the line in px, 0–12, 0 = none).
 *     Absent = the look the chart always had. They only change how the line is painted, never the data.
 *   · a CHART entry can carry `nl: true` — "this chart starts a new line". It is written when the admin places charts by dragging them in the
 *     Dashboard preview (a chart dropped beside another one shares its line; above / below it gets a line of its own). No `nl` anywhere = the
 *     lines are worked out from the widths, exactly as before.
 * Combination graphs: one chart that draws several measurements of ONE grouping together. It is a list entry like any other, with the
 * definition inside it:  { src: 'combo:<id>', chart: 'combo', combo: { name, base, series: [{ m, kind }] } }
 *   · base   = what the graph is grouped by — COMBO_BASES (trend · sections · criteria · person) or a category field of the form ("field:<key>")
 *   · series = 2–3 measures of that grouping — avg (average score, %), count (number of audits), pass (the pass-mark line) — each drawn as
 *              bar · line · area. At least one of avg / count must be there.
 *   It lives in the list of the scope it was made for, so it is ordered, sized, saved and discarded together with everything else.
 * Saved data carries `v: 2`. A choice saved before the cards were selectable has no `v`; reading it ADDS the cards to
 * each list, so those dashboards keep looking the way they did until an admin unticks them.
 */
const CATEGORY_CHARTS = ['bar', 'hbar', 'line', 'radar', 'pie', 'doughnut', 'polar'];
export const DATA_SOURCES = {
  'kpi:total':  { label: 'Total Audits',  hint: 'Number of audits in the period',          card: true, charts: [], def: '' },
  'kpi:avg':    { label: 'Avg Score',     hint: 'Average score of the audits',              card: true, charts: [], def: '' },
  'kpi:pass':   { label: 'Pass Rate',     hint: 'Share of audits at or above the pass mark', card: true, charts: [], def: '' },
  'kpi:failed': { label: 'Failed',        hint: 'Number of audits below the pass mark',     card: true, charts: [], def: '' },
  scores:   { label: 'Score cards',     hint: 'The average of each section / criterion, as number cards (for example Timeframes, Communication)', card: true, charts: [], def: '' },
  trend:    { label: 'Score trend',    hint: 'Average score per week / month / year',    charts: ['area', 'line', 'bar'],                       def: 'area' },
  missed:   { label: 'Missed Actions', hint: 'The most common missed actions',            charts: ['pie', 'doughnut', 'polar', 'bar', 'hbar'], def: 'pie' },
  sections: { label: 'Sections',       hint: 'Average score of each section',             charts: CATEGORY_CHARTS,                              def: 'bar' },
  criteria: { label: 'Criteria',       hint: 'Average result of each criterion',          charts: CATEGORY_CHARTS,                              def: 'hbar' },
  person:   { label: 'By person',      hint: 'Average score of each person audited',      charts: ['bar', 'hbar', 'line', 'radar'],              def: 'bar' },
  result:   { label: 'Pass vs Fail',   hint: 'How many audits passed and how many failed', charts: ['doughnut', 'pie', 'bar', 'hbar', 'polar'], def: 'doughnut' }
};
export const CHART_SIZES = ['sm', 'md', 'lg', 'full'];
export const ROW_COUNTS = [1, 2, 3, 'all'];   // "Charts per line" (absent = Auto); 'all' = every chart on one line (scrolls sideways when they do not fit)
export const COMBO_BASES = ['trend', 'sections', 'criteria', 'person'];   // what a combination graph can be grouped by (plus any "field:<key>")
export const COMBO_MEASURES = { avg: 'bar', count: 'line', pass: 'line' };   // measure → the kind it is drawn as unless told otherwise
export const COMBO_KINDS = ['bar', 'line', 'area'];
const COMBO_SRC = /^combo:[A-Za-z0-9_]{1,24}$/;
const MAX_COMBOS = 10;
const lineBright = n => Number.isInteger(n) && n >= 20 && n <= 200 && n !== 100;   // "Line brightness" in %, 100 = the original colour (so it is never stored)
const pointSize = n => Number.isInteger(n) && n >= 0 && n <= 12;                   // "Point size" in px, 0 = no points
const chartWidth = w => Number.isInteger(w) && w >= 1 && w <= 6;           // columns of the desktop grid
const chartHeight = h => Number.isInteger(h) && h >= 120 && h <= 900;       // px   // small ⅓ · medium ½ · large ⅔ · the full row (absent = Auto)
const FIELD_SOURCE = { charts: CATEGORY_CHARTS, def: 'bar' };
const FIELD_SRC = /^field:[A-Za-z0-9_]{1,60}$/;
export const DEFAULT_DATA = ['kpi:total', 'kpi:avg', 'kpi:pass', 'kpi:failed', 'scores', 'trend', 'missed', 'person'];   // what a Dashboard shows until an admin chooses
const CARD_IDS = Object.keys(DATA_SOURCES).filter(id => DATA_SOURCES[id].card);
const DATA_SETTING_KEY = 'dashboard_data';

/** What one form's dashboard CAN show, in display order — only the data the form really has. */
export function dataSourcesFor(form) {
  const def = (form && form.definition) || {};
  const out = [], add = id => out.push({ id, ...DATA_SOURCES[id] });
  const secs = activeSections(def);
  for (const id of ['kpi:total', 'kpi:avg', 'kpi:pass', 'kpi:failed']) add(id);
  if (secs.length) {   // the row of score cards: one per section (several sections) or per criterion (one section)
    const names = (secs.length >= 2 ? secs : secs[0].items).map(x => x.short || x.title);
    out.push({ id: 'scores', ...DATA_SOURCES.scores, label: secs.length >= 2 ? 'Section score cards' : 'Criteria score cards', hint: `${names.slice(0, 4).join(', ')}${names.length > 4 ? ' …' : ''} — as number cards` });
  }
  add('trend');
  if ((def.missedActions || {}).enabled !== false) add('missed');
  if (secs.length >= 2) add('sections');
  if (secs.length) add('criteria');
  const pf = (def.detailFields || []).find(f => !f.removed && f.key === def.personKey);
  if (pf) out.push({ id: 'person', ...DATA_SOURCES.person, label: `By ${pf.label}` });
  add('result');
  for (const f of categoricalFields(def)) out.push({ id: `field:${f.key}`, label: f.label, hint: `Average score for each ${f.label}`, ...FIELD_SOURCE });
  return out;
}
const genericSources = () => Object.keys(DATA_SOURCES).map(id => ({ id, ...DATA_SOURCES[id] }));

/** A combination graph's definition, cleaned; null when it is not usable (unknown / not combinable grouping, fewer than two measures, no avg / count). */
function cleanCombo(c, baseOk) {
  if (!c || typeof c !== 'object') return null;
  const base = typeof c.base === 'string' ? c.base : '';
  if (!(COMBO_BASES.includes(base) || FIELD_SRC.test(base)) || !baseOk(base)) return null;
  const seen = new Set(), series = [];
  for (const s of (Array.isArray(c.series) ? c.series : []).slice(0, 8)) {
    const m = s && typeof s.m === 'string' ? s.m : '';
    if (!(m in COMBO_MEASURES) || seen.has(m)) continue;
    seen.add(m); series.push({ m, kind: COMBO_KINDS.includes(s.kind) ? s.kind : COMBO_MEASURES[m] });
  }
  if (series.length < 2 || !(seen.has('avg') || seen.has('count'))) return null;
  const name = String(c.name == null ? '' : c.name).replace(/\s+/g, ' ').trim().slice(0, 40) || 'Combination';
  return { name, base, series };
}

/**
 * Cleans a saved / submitted choice. `formsById` (Map id → form) = strict: a form that does not exist is dropped and a
 * form's list keeps only what that form can show. null = lenient (reading what is stored): the shape is checked but the
 * forms are not looked up. Each list is de-duplicated, keeps the ORDER it was given (that is the admin's arrangement:
 * the number cards show in that order across the top, the charts follow in that order), and an unknown chart falls back
 * to the data's default; a size that is not one of CHART_SIZES (or sits on a number card) is dropped = Auto.
 */
export function sanitizeDashboardData(input, formsById = null) {
  const i = input && typeof input === 'object' ? input : {};
  const clean = (list, sources) => {                       // sources: array of { id, charts, def } — or null = lenient form list
    if (!Array.isArray(list)) return null;
    const lookup = id => sources ? sources.find(x => x.id === id) : (DATA_SOURCES[id] || (FIELD_SRC.test(id) ? FIELD_SOURCE : null));
    const picked = new Map();
    const layout = e => ({ ...(CHART_SIZES.includes(e.size) ? { size: e.size } : {}), ...(chartWidth(e.w) ? { w: e.w } : {}), ...(chartHeight(e.h) ? { h: e.h } : {}), ...(e.nl === true ? { nl: true } : {}), ...(lineBright(e.lb) ? { lb: e.lb } : {}), ...(pointSize(e.ps) ? { ps: e.ps } : {}) });
    let combos = 0;
    for (const e of list.slice(0, 60)) {
      const src = e && typeof e.src === 'string' ? e.src : '';
      if (COMBO_SRC.test(src)) {   // a combination graph: its definition travels inside the entry
        const combo = !picked.has(src) && combos < MAX_COMBOS ? cleanCombo(e.combo, base => (sources ? sources.some(x => x.id === base) : true)) : null;
        if (combo) { picked.set(src, { src, chart: 'combo', combo, ...layout(e) }); combos++; }
        continue;
      }
      const meta = lookup(src);
      if (meta && !picked.has(src)) picked.set(src, meta.card ? { src } : { src, chart: meta.charts.includes(e.chart) ? e.chart : meta.def, ...layout(e) });
    }
    return [...picked.values()];   // the order the admin arranged is the order of the list — it is kept, never re-sorted
  };
  const out = { v: 2, forms: {} };
  const all = clean(i.all, genericSources());
  if (all) out.all = all;
  const inForms = i.forms && typeof i.forms === 'object' && !Array.isArray(i.forms) ? i.forms : {};
  for (const [id, list] of Object.entries(inForms)) {
    const form = formsById ? formsById.get(id) : null;
    if (formsById && !form) continue;
    const cleaned = clean(list, form ? dataSourcesFor(form) : null);
    if (cleaned) out.forms[id] = cleaned;
  }
  // "Charts per line": only 1 / 2 / 3, and (when saving) only for forms that exist; nothing valid = no `rows` key at all
  const inRows = i.rows && typeof i.rows === 'object' && !Array.isArray(i.rows) ? i.rows : {};
  const rows = {};
  if (ROW_COUNTS.includes(inRows.all)) rows.all = inRows.all;
  const rowForms = inRows.forms && typeof inRows.forms === 'object' && !Array.isArray(inRows.forms) ? inRows.forms : {};
  const keptForms = {};
  for (const [id, n] of Object.entries(rowForms)) if (ROW_COUNTS.includes(n) && (!formsById || formsById.get(id))) keptForms[id] = n;
  if (Object.keys(keptForms).length) rows.forms = keptForms;
  if (Object.keys(rows).length) out.rows = rows;
  return out;
}

async function readDashboardData() {
  let saved = null;
  try { saved = JSON.parse(await getSetting(DATA_SETTING_KEY, '')); } catch { saved = null; }
  if (saved && typeof saved === 'object' && saved.v !== 2) {   // saved before the cards were selectable: keep showing them
    const withCards = list => Array.isArray(list) ? [...list, ...CARD_IDS.filter(id => !list.some(e => e && e.src === id)).map(src => ({ src }))] : list;
    saved = { ...saved, all: withCards(saved.all), forms: Object.fromEntries(Object.entries(saved.forms && typeof saved.forms === 'object' ? saved.forms : {}).map(([id, l]) => [id, withCards(l)])) };
  }
  return sanitizeDashboardData(saved);
}

async function dashboardDataRoute(req, res) {
  if (req.method === 'GET') {
    const session = await verifySessionLive(req, res);
    if (!session) return;
    const out = { status: 'success', data: await readDashboardData(), defaults: DEFAULT_DATA };
    if (session.role === 'admin') {   // the admin's picker needs to know what each form can offer (an Operations Administrator: only its own departments' forms)
      out.catalog = { all: genericSources() };
      for (const f of await loadForms()) if (adminMayUseForm(session, f.id)) out.catalog[f.id] = dataSourcesFor(f);
    }
    return res.status(200).json(out);
  }
  if (req.method === 'PUT') {
    const admin = await verifyAdmin(req, res, 'settings');
    if (!admin) return;
    const body = req.body || {};
    if (!body.data || typeof body.data !== 'object') return res.status(400).json({ status: 'error', message: 'The dashboard data choice is missing.' });
    const formsById = new Map((await loadForms()).map(f => [String(f.id), f]));
    let data = sanitizeDashboardData(body.data, formsById);
    if (isSubAdmin(admin)) {   // only its own departments' dashboards change; the default and every other form stay as they are
      const saved = await readDashboardData();
      const next = { ...saved, forms: { ...(saved.forms || {}) } };
      const nextRows = { ...(saved.rows || {}), forms: { ...((saved.rows || {}).forms || {}) } };
      for (const id of [...formsById.keys()].filter(id => adminMayUseForm(admin, id))) {
        if (data.forms[id]) next.forms[id] = data.forms[id]; else delete next.forms[id];
        const n = ((data.rows || {}).forms || {})[id];
        if (n) nextRows.forms[id] = n; else delete nextRows.forms[id];
      }
      if (!Object.keys(nextRows.forms).length) delete nextRows.forms;
      if (Object.keys(nextRows).length) next.rows = nextRows; else delete next.rows;
      data = next;
    }
    await setSetting(DATA_SETTING_KEY, JSON.stringify(data), admin.username);
    return res.status(200).json({ status: 'success', data, message: 'Dashboard data saved.' });
  }
  return res.status(405).json({ status: 'error', message: 'Method not allowed' });
}

/** The extra numbers the selectable Dashboard data needs: per-criterion averages and, per category field, the average score per value. */
function dashboardExtras(form, rows) {
  const fields = {};
  if (form) for (const f of categoricalFields(form.definition)) {
    const m = new Map();
    for (const r of rows) {
      const v = String(fieldValue(form, f, r) ?? '').trim() || 'Unknown';
      const e = m.get(v) || { sum: 0, count: 0 }; e.sum += num(r.score); e.count++; m.set(v, e);
    }
    const values = [...m].map(([name, v]) => ({ name, avg_score: round2(v.sum / v.count), count: v.count })).sort((a, b) => b.avg_score - a.avg_score);
    if (values.length) fields[f.key] = { label: f.label, values };
  }
  return { criteria: form ? itemAverages(form, rows) : [], fields };
}

async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const chartRoute = !!req.query.chart_types, dataRoute = !!req.query.dashboard_data;
  if (req.method !== 'GET' && !((chartRoute || dataRoute) && req.method === 'PUT')) return res.status(405).json({ status: 'error', message: 'Method not allowed' });

  try {
    await ensureBootstrap();
  } catch (err) {
    return res.status(500).json({ status: 'error', message: 'Server storage is not configured yet: ' + err.message });
  }

  if (await featureBlocked(req, res, 'dashboards')) return;

  if (chartRoute) {
    try { return await chartTypesRoute(req, res); }
    catch (err) { console.error('[/api/stats chart_types]', err.message); return res.status(500).json({ status: 'error', message: err.message }); }
  }
  if (dataRoute) {
    try { return await dashboardDataRoute(req, res); }
    catch (err) { console.error('[/api/stats dashboard_data]', err.message); return res.status(500).json({ status: 'error', message: err.message }); }
  }

  const session = await verifySessionLive(req, res);
  if (!session) return;

  if (!featureOk(session, res, 'dashboard')) return;   // an Operations Administrator needs the Dashboard feature

  const typeParam = String(req.query.type || 'psa');
  const isCustom = typeParam !== 'psa' && typeParam !== 'adviser'; // an admin-created form (Form Builder)
  const type = typeParam === 'adviser' ? 'adviser' : 'psa';
  const mine = !!req.query.mine;

  // own-records dashboard needs 'own' access to that form, the org-wide one needs 'all' (see api/_roles.js)
  if ((await accessFor(session, isCustom ? typeParam : type)) !== (mine ? 'own' : 'all')) {
    return res.status(403).json({ status: 'error', message: 'Access denied.' });
  }

  const matchesDate = buildRangeFilters(req);
  const yearFilter = req.query.year || 'all';
  const caseType = req.query.case_type || 'all';
  const q = (req.query.q || '').trim().toLowerCase();

  try {
    if (isCustom) {
      const form = await getForm(typeParam);
      if (!form || form.kind !== 'custom') return res.status(404).json({ status: 'error', message: 'This form no longer exists or has been deleted.' });
      return res.status(200).json(await customFormStats(form, { req, mine, session, matchesDate, yearFilter, q }));
    }

    if (type === 'adviser') {
      const [advPassForm, advRowsAll] = await Promise.all([getForm('adviser', { includeArchived: true }), readTable('AdviserAudits')]);   // independent reads — together
      const passMark = passMarkOf(advPassForm && advPassForm.definition);   // this form's own passing rate
      const passRequired = passRequiredOf(advPassForm && advPassForm.definition);   // false = this form has no passing rate (scores only)
      const allRows = advRowsAll.filter(r => !r.deleted_at);
      const scoped = mine ? allRows.filter(r => sameName(r.adviser_name, session.linked_name)) : allRows;
      const adviserFilter = req.query.adviser || 'all';
      const searchFields = ['auditor', 'comments', 'missed_actions', 'policy_number', 'client_name'];

      const rows = scoped.filter(r => {
        if (!mine && adviserFilter !== 'all' && r.adviser_name !== adviserFilter) return false;
        if (mine && q && !searchFields.some(f => String(r[f] || '').toLowerCase().includes(q))) return false;
        return matchesDate(r.date_of_assessment);
      });

      const total = rows.length;
      const avg = key => total > 0 ? round2(rows.reduce((s, r) => s + num(r[key]), 0) / total) : 0;
      const passCount = passRequired ? rows.filter(r => num(r.score) >= passMark).length : 0;

      const summary = {
        total_count: total, avg_score: avg('score'), pass_count: passCount, fail_count: passRequired ? total - passCount : 0, pass_mark: passRequired ? passMark : null, pass_required: passRequired,
        avg_score_exact: total > 0 ? rows.reduce((s, r) => s + num(r.score), 0) / total : 0,
        avg_referring_ar: avg('referring_ar_validation'), avg_commission: avg('commission_accuracy'),
        avg_referral_notification: avg('referral_notification')
      };

      // The trend stays independent of Month/Date-Range, but Year and clicking
      // a person's bar are both deliberate drill-downs, so they DO narrow the
      // trend too. (No Program/Case Type concept on the Adviser side.)
      const trendScope = (!mine && adviserFilter !== 'all') ? scoped.filter(r => r.adviser_name === adviserFilter) : scoped;
      const advForm = await getForm('adviser', { includeArchived: true });
      const result = {
        status: 'success', type: 'adviser', summary, missedActions: missedActionsBreakdown(rows),
        breakdown: advForm ? criteriaBreakdown(advForm, rows) : null,
        trend: monthlyTrend(filterByYear(trendScope, yearFilter), 'date_of_assessment', yearFilter),
        trendWeekly: weeklyTrend(filterByYear(trendScope, yearFilter), 'date_of_assessment', yearFilter),
        trendYearly: yearlyTrend(trendScope, 'date_of_assessment'),
        dash: dashboardExtras(advForm, rows)
      };

      if (!mine) {
        // Deliberately excludes the adviser filter itself — otherwise clicking one
        // adviser's bar would collapse this chart down to just that one bar, instead
        // of keeping everyone visible with the clicked one highlighted.
        const advMap = {};
        scoped.filter(r => matchesDate(r.date_of_assessment)).forEach(r => {
          const name = r.adviser_name || 'Unknown';
          if (!advMap[name]) advMap[name] = { sum: 0, count: 0, pass: 0 };
          advMap[name].sum += num(r.score); advMap[name].count++;
          if (num(r.score) >= passMark) advMap[name].pass++;
        });
        result.byAdviser = Object.entries(advMap)
          .map(([name, v]) => ({ name, avg_score: round2(v.sum / v.count), count: v.count, pass_rate: passRequired ? Math.round((v.pass / v.count) * 100) : null }))
          .sort((a, b) => a.avg_score - b.avg_score);
        result.advisers = [...new Set(allRows.map(r => r.adviser_name).filter(Boolean))].sort();
        result.years = [...new Set(allRows.map(r => new Date(r.date_of_assessment).getFullYear()).filter(y => !isNaN(y)))].sort((a, b) => b - a);
      }

      return res.status(200).json(result);
    }

    // ── PSA ──────────────────────────────────────────────────────────────
    const [psaPassForm, psaRowsAll] = await Promise.all([getForm('psa', { includeArchived: true }), readTable('Audits')]);   // independent reads — together
    const passMark = passMarkOf(psaPassForm && psaPassForm.definition);   // this form's own passing rate
    const passRequired = passRequiredOf(psaPassForm && psaPassForm.definition);   // false = this form has no passing rate (scores only)
    const allRows = psaRowsAll.filter(r => !r.deleted_at);
    const scoped = mine ? allRows.filter(r => sameName(r.policy_service_associate, session.linked_name)) : allRows;
    const associateFilter = req.query.associate || 'all';
    const programFilter = req.query.program || 'all';
    const searchFields = ['policy_number', 'program', 'case_type', 'auditor', 'insurer', 'comments', 'missed_actions', 'client_name'];

    const rows = scoped.filter(r => {
      if (!mine && associateFilter !== 'all' && r.policy_service_associate !== associateFilter) return false;
      if (caseType !== 'all' && r.case_type !== caseType) return false;
      if (programFilter !== 'all' && r.program !== programFilter) return false;
      if (mine && q && !searchFields.some(f => String(r[f] || '').toLowerCase().includes(q))) return false;
      return matchesDate(r.date_of_assessment);
    });

    const total = rows.length;
    const avg = key => total > 0 ? round2(rows.reduce((s, r) => s + num(r[key]), 0) / total) : 0;
    const passCount = passRequired ? rows.filter(r => num(r.score) >= passMark).length : 0;

    const summary = {
      total_count: total, avg_score: avg('score'), pass_count: passCount, fail_count: passRequired ? total - passCount : 0, pass_mark: passRequired ? passMark : null, pass_required: passRequired,
      avg_score_exact: total > 0 ? rows.reduce((s, r) => s + num(r.score), 0) / total : 0,
      avg_timeframes: avg('adhering_to_timeframes'), avg_communication: avg('communication'),
      avg_data_entry: avg('accurate_data_entry'), avg_oversight: avg('oversight_of_process'),
      avg_outcome: avg('customer_client_outcome')
    };

    const programMap = {};
    rows.forEach(r => {
      const p = r.program || 'Unknown';
      if (!programMap[p]) programMap[p] = { sum: 0, count: 0 };
      programMap[p].sum += num(r.score); programMap[p].count++;
    });
    const byProgram = Object.entries(programMap)
      .map(([program, v]) => ({ program, avg_score: round2(v.sum / v.count), count: v.count }))
      .sort((a, b) => b.avg_score - a.avg_score);

    // The trend stays independent of Month and Date-Range, but Year, Program,
    // Case Type, and clicking a person's bar are all deliberate drill-downs,
    // so they DO narrow the trend too.
    const trendScope = scoped.filter(r => {
      if (!mine && associateFilter !== 'all' && r.policy_service_associate !== associateFilter) return false;
      if (caseType !== 'all' && r.case_type !== caseType) return false;
      if (programFilter !== 'all' && r.program !== programFilter) return false;
      return true;
    });
    const psaForm = await getForm('psa', { includeArchived: true });
    const result = {
      status: 'success', type: 'psa', summary, missedActions: missedActionsBreakdown(rows),
      breakdown: psaForm ? criteriaBreakdown(psaForm, rows) : null,
      trend: monthlyTrend(filterByYear(trendScope, yearFilter), 'date_of_assessment', yearFilter),
      trendWeekly: weeklyTrend(filterByYear(trendScope, yearFilter), 'date_of_assessment', yearFilter),
        trendYearly: yearlyTrend(trendScope, 'date_of_assessment'), byProgram,
      dash: dashboardExtras(psaForm, rows),
      caseTypes: [...new Set(allRows.map(r => r.case_type).filter(Boolean))].sort(),
      programs: [...new Set(allRows.map(r => r.program).filter(Boolean))].sort()
    };

    if (!mine) {
      // Deliberately built from every filter EXCEPT the associate filter itself —
      // otherwise clicking one associate's bar would collapse this chart down to
      // just that one bar, instead of keeping everyone visible with the clicked
      // one highlighted (see the matching note on the Adviser branch above).
      const byAssociateRows = scoped.filter(r => {
        if (caseType !== 'all' && r.case_type !== caseType) return false;
        if (programFilter !== 'all' && r.program !== programFilter) return false;
        return matchesDate(r.date_of_assessment);
      });
      const assocMap = {};
      byAssociateRows.forEach(r => {
        const name = r.policy_service_associate || 'Unknown';
        if (!assocMap[name]) assocMap[name] = { sum: 0, count: 0 };
        assocMap[name].sum += num(r.score); assocMap[name].count++;
      });
      result.byAssociate = Object.entries(assocMap)
        .map(([associate, v]) => ({ associate, avg_score: round2(v.sum / v.count), count: v.count }))
        .sort((a, b) => b.avg_score - a.avg_score);
      // Extra breakdowns for the "By Associate / By Program / By Case Type"
      // dropdown. Each one leaves out its OWN filter (same idea as byAssociate
      // above) so every bar stays visible and the picked one is highlighted.
      const buildBreakdown = (rowsIn, keyFn, label) => {
        const m = {};
        rowsIn.forEach(r => {
          const k = keyFn(r) || 'Unknown';
          if (!m[k]) m[k] = { sum: 0, count: 0 };
          m[k].sum += num(r.score); m[k].count++;
        });
        return Object.entries(m)
          .map(([name, v]) => ({ [label]: name, avg_score: round2(v.sum / v.count), count: v.count }))
          .sort((a, b) => b.avg_score - a.avg_score);
      };
      result.byProgramChart = buildBreakdown(scoped.filter(r => {
        if (associateFilter !== 'all' && r.policy_service_associate !== associateFilter) return false;
        if (caseType !== 'all' && r.case_type !== caseType) return false;
        return matchesDate(r.date_of_assessment);
      }), r => r.program, 'program');
      result.byCaseTypeChart = buildBreakdown(scoped.filter(r => {
        if (associateFilter !== 'all' && r.policy_service_associate !== associateFilter) return false;
        if (programFilter !== 'all' && r.program !== programFilter) return false;
        return matchesDate(r.date_of_assessment);
      }), r => r.case_type, 'case_type');
      result.associates = [...new Set(allRows.map(r => r.policy_service_associate).filter(Boolean))].sort();
      result.years = [...new Set(allRows.map(r => new Date(r.date_of_assessment).getFullYear()).filter(y => !isNaN(y)))].sort((a, b) => b - a);
    }

    return res.status(200).json(result);
  } catch (err) {
    console.error('[GET /api/stats]', err.message);
    return res.status(500).json({ status: 'error', message: err.message });
  }
}

/**
 * Analytics for an admin-created form — same payload shape as the Adviser tab (summary cards, trend, exception
 * drivers, "by person" bars) plus `breakdown`, the per-section / per-criterion averages for the form's own criteria.
 */
async function customFormStats(form, { req, mine, session, matchesDate, yearFilter, q }) {
  const allRows = (await readTable(form.storage_tab)).filter(r => !r.deleted_at);
  const scoped = mine ? allRows.filter(r => sameName(r.person_name, session.linked_name)) : allRows;
  const personFilter = req.query.person || 'all';
  const searchFields = ['auditor', 'comments', 'missed_actions', 'identifier', 'person_name'];

  const rows = scoped.filter(r => {
    if (!mine && personFilter !== 'all' && r.person_name !== personFilter) return false;
    if (mine && q && !searchFields.some(f => String(r[f] || '').toLowerCase().includes(q))) return false;
    return matchesDate(r.date_of_assessment);
  });

  const total = rows.length;
  const passMark = passMarkOf(form.definition);
  const passRequired = passRequiredOf(form.definition);   // false = this form has no passing rate (scores only)
  const passCount = passRequired ? rows.filter(r => num(r.score) >= passMark).length : 0;
  const sum = rows.reduce((s, r) => s + num(r.score), 0);
  const summary = {
    total_count: total, avg_score: total ? round2(sum / total) : 0, pass_count: passCount, fail_count: passRequired ? total - passCount : 0, pass_mark: passRequired ? passMark : null, pass_required: passRequired,
    avg_score_exact: total ? sum / total : 0
  };

  const trendScope = (!mine && personFilter !== 'all') ? scoped.filter(r => r.person_name === personFilter) : scoped;
  const result = {
    status: 'success', type: form.id, summary, missedActions: missedActionsBreakdown(rows),
    breakdown: criteriaBreakdown(form, rows),
    trend: monthlyTrend(filterByYear(trendScope, yearFilter), 'date_of_assessment', yearFilter),
    trendWeekly: weeklyTrend(filterByYear(trendScope, yearFilter), 'date_of_assessment', yearFilter),
        trendYearly: yearlyTrend(trendScope, 'date_of_assessment'),
    dash: dashboardExtras(form, rows)
  };

  if (!mine) {
    const map = {};
    scoped.filter(r => matchesDate(r.date_of_assessment)).forEach(r => {
      const name = r.person_name || 'Unknown';
      if (!map[name]) map[name] = { sum: 0, count: 0 };
      map[name].sum += num(r.score); map[name].count++;
    });
    result.byPerson = Object.entries(map).map(([name, v]) => ({ name, avg_score: round2(v.sum / v.count), count: v.count })).sort((a, b) => a.avg_score - b.avg_score);
    result.years = [...new Set(allRows.map(r => new Date(r.date_of_assessment).getFullYear()).filter(y => !isNaN(y)))].sort((a, b) => b - a);
  }
  return result;
}

export default withActivityLog('stats', handler);
