/**
 * Form import — reads an audit form somebody already has (an Excel / CSV sheet, or text pasted from Word / PDF — the browser turns
 * either into a plain GRID of cells) and fits it to the Form Builder's model: detail fields, sections, criteria, answer types,
 * weights, critical flags, missed actions, passing rate and how comments are written.
 *
 * analyzeGrid(grid, { fileName, sheetName, options }) never saves anything. It returns
 *   { model, definition, error? }
 *   model      what the system understood — for the review screen (layout, fields, sections, a plain-language report)
 *   definition the Form Builder definition built from it, already cleaned by sanitizeDefinition (what you see is what saves);
 *              null when nothing usable was found (error says why)
 * `options` are the user's manual corrections — every one is optional and wins over the automatic guess:
 *   headerRow            index of the row that holds the column names (-1 = the table has none)
 *   columns              { section, criterion, guide, weight, points, mode, critical, comments } → column index (-1 = none)
 *   name · passMark · defaultMode ('compliance' | 'compliance_na' | 'passfail' | 'score') · commentMode
 *   fields               { <key>: { include, label, type, ref, options, required } }       (key = what the model reported)
 *   personKey · identifierKey
 *   sections             { <id>: { include, title } }
 *
 * What the system does to make an unfamiliar format fit: titles / guides are trimmed to the limits, long sections are split, numbering
 * ("1.", "2.1", "a)") is stripped from criteria, "Date" and "Auditor" are matched to the form's built-in fields, names / reference
 * numbers / programs are matched to the right reference lists, sections get an icon, answer types come from the columns the sheet
 * already has (Yes / No / N/A, Pass / Fail, Points …), and a section nobody can tell apart from a heading is kept as one section.
 */

import { sanitizeDefinition, starterDefinition, keyFromLabel, REF_CATEGORIES, SCORE_DEFAULT_MAX, MAX_WEIGHT } from './_forms.js';

export const IMPORT_LIMITS = { rows: 600, cols: 40, cell: 400 };
const MAX_FIELDS = 38, MAX_SECTIONS = 30, MAX_PER_SECTION = 60, MAX_ITEMS = 200, MAX_MISSED = 40;
export const IMPORT_ROLES = ['section', 'criterion', 'guide', 'weight', 'points', 'mode', 'critical', 'comments'];
export const IMPORT_MODES = ['compliance', 'compliance_na', 'passfail', 'score'];

/* ── small helpers ── */
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const norm = s => String(s ?? '').toLowerCase().replace(/[^a-z0-9%/ ]+/g, ' ').replace(/\s+/g, ' ').trim();
const isNum = s => /^-?\d+(\.\d+)?$/.test(String(s).replace(/[,%\s]/g, ''));
const num = s => Number(String(s).replace(/[,%\s]/g, ''));
const TRUE_RE = /^(y|yes|true|x|✓|✔|1|critical|auto ?fail|fatal)$/i;

/** The grid as clean strings, within the limits. Row / column positions are kept (the review screen points at them). */
export function cleanGrid(grid) {
  const rows = (Array.isArray(grid) ? grid : []).slice(0, IMPORT_LIMITS.rows)
    .map(r => (Array.isArray(r) ? r : []).slice(0, IMPORT_LIMITS.cols).map(c => clip(c, IMPORT_LIMITS.cell)));
  while (rows.length && rows[rows.length - 1].every(c => c === '')) rows.pop();
  return rows;
}
const filledCount = r => r.filter(c => c !== '').length;
const firstFilled = r => r.find(c => c !== '') || '';

/* ── column roles, recognised from header words ── */
const ROLE_RE = {
  section: /^(section|category|area|group|topic|theme|module|domain|heading|stage)( name| title)?$/,
  criterion: /^(criteria|criterion|question|questions|item|items|check|checks|checkpoint|check point|requirement|requirements|standard|audit point|audit item|audit question|audit criteria|parameter|parameters|attribute|statement|control|test|measure|description of check|what is checked|behaviou?r|competency)( name| description| text)?$/,
  guide: /^(guide|guidance|guideline|guidelines|how to|what to check|what to look for|look for|instructions?|explanation|evidence|expected|description|details|detail|notes? to auditor|assessment guide|scoring guide|definition)$/,
  weight: /^(weight|weighting|weightage|importance|% weight|weight %|weight \(%\))$/,
  points: /^(points?|marks?|max|max points?|max score|maximum|maximum score|max marks?|score|scoring|rating|out of|total points?|available)$/,
  mode: /^(result|answer|answer type|response|response type|rating type|scale|options|compliance|type of answer|scoring type|assessment)$/,
  critical: /^(critical|critical\?|auto ?fail|auto fail|fatal|fatal error|knock ?out|zero tolerance|deal ?breaker)$/,
  comments: /^(comment|comments|remark|remarks|auditor comments?|auditor notes?|findings|observations?|evidence found|notes)$/
};
const MARKER_RE = { yes: /^(yes|y|pass|compliant|met)$/, no: /^(no|n|fail|non compliant|not met)$/, na: /^(n\/a|na|n a|not applicable)$/ };
function roleOf(header) {
  const h = norm(header);
  if (!h || h.length > 40) return '';
  for (const role of IMPORT_ROLES) if (ROLE_RE[role].test(h)) return role;
  return '';
}

/** Finds the row that holds the column names: the first row (in the top 60) where at least two different roles are named — or the
 *  criteria column alone — followed by something to read. Returns { row, columns } or null. */
function detectHeader(g) {
  let best = null;
  for (let i = 0; i < Math.min(g.length, 60); i++) {
    const roles = {}, markers = [];
    g[i].forEach((c, ci) => {
      const r = roleOf(c); if (r && roles[r] === undefined) roles[r] = ci;
      const n = norm(c); for (const [k, re] of Object.entries(MARKER_RE)) if (re.test(n)) markers.push(k);
    });
    const kinds = Object.keys(roles).length;
    const hasCrit = roles.criterion !== undefined;
    const below = g.slice(i + 1, i + 6).filter(r => filledCount(r) > 0).length;
    if (!below) continue;
    const score = kinds + (markers.length >= 2 ? 1 : 0) + (hasCrit ? 2 : 0);
    if ((hasCrit || kinds >= 2) && (!best || score > best.score)) { best = { row: i, columns: roles, markers, score }; if (score >= 5) break; }
  }
  return best;
}

/* ── detail fields (the lines above the table: "Auditor: ____   Date: ____   Policy No: ____") ── */
const CORE_DATE = /^(date|date of (the )?(audit|assessment|review|evaluation|call|check)|(audit|assessment|review|evaluation|call|check) date|date (audited|assessed|reviewed))$/;
const CORE_AUDITOR = /^(auditor|auditor name|audited by|assessor|assessed by|reviewer|reviewed by|evaluator|evaluated by|checked by|qa|qa analyst|quality analyst|completed by)$/;
const PERSON_RE = /(name of|agent|associate|adviser|advisor|broker|staff|employee|handler|consultant|analyst|representative|rep\b|person|team member|assessee|underwriter|processor|officer|colleague|audited)/;
const ID_WORD = /(number|no|num|#|id|ref|reference)$/;
const ID_RECORD = /(policy|reference|ref|case|ticket|claim|file|account|call|contact|record|application|quote|loan|order|invoice|transaction|matter|incident)/;
const NUMBER_RE = /(amount|premium|value|total|count|qty|quantity|duration|minutes|seconds|hours|age|balance|price|cost|\$)/;
const COMMENT_LABEL = /^(comments?|remarks?|notes?|overall comments?|auditor comments?|general comments?|summary|signature|signed|auditor signature)$/;
const SKIP_ROW = /^(total|total score|overall score|overall result|final score|final result|score|result|grand total|percentage|percent|rating|signature|signed|date signed|sign off|sign-off|approved by|reviewed by manager)$/;

function splitOptions(v) {
  const parts = String(v || '').split(/\s*[\/|,;]\s*|\s+or\s+/i).map(s => s.trim()).filter(Boolean);
  return parts.length >= 2 && parts.length <= 12 && parts.every(p => p.length <= 30 && !/[_.]{3,}/.test(p)) ? [...new Set(parts)] : null;
}
const blankValue = v => v === '' || /^[_.\-–—\s]+$/.test(v) || /^(\[ ?\]|\(\s*\))$/.test(v);

/** Reads label / value pairs out of one row. A label ends with ":" or is followed by an empty (or underscore) cell. */
const TITLEISH = /\b(audit|checklist|form|scorecard|score card|evaluation|assessment|review|template|sheet)\b/;
function labelPairs(row) {
  const out = [];
  for (let c = 0; c < row.length; c++) {
    const cell = row[c]; if (!cell) continue;
    const colon = cell.indexOf(':');
    if (colon > 0 && colon <= 60 && !/\?/.test(cell.slice(0, colon))) {                      // "Auditor:" or "Auditor: ______" or "Type: Renewal / New Business"
      const label = cell.slice(0, colon).trim(), rest = cell.slice(colon + 1).trim();
      const sep = !rest && row[c + 1] !== undefined && row[c + 1] !== '';
      out.push({ label, value: rest || (row[c + 1] || ''), sep }); if (!rest && row[c + 1] !== undefined) c++;
    } else if (cell.length <= 40 && !/[?.]$/.test(cell) && row.length > 1 && (c + 1 >= row.length || blankValue(row[c + 1] || ''))
      && (!TITLEISH.test(norm(cell)) || CORE_DATE.test(norm(cell)))) {                       // a short label followed by an empty cell — a title line is not a label
      out.push({ label: cell, value: '', sep: false }); c++;
    }
  }
  return out;
}
/** The pairs of a row that is a "fields row" (mostly labels and their values), else null. */
function fieldsRow(row) {
  const pairs = labelPairs(row); if (!pairs.length) return null;
  const other = filledCount(row) - pairs.length - pairs.filter(p => p.sep).length;   // cells that are neither a label nor its value
  return other > pairs.length ? null : pairs;
}

function fieldFromLabel(rawLabel, value, taken) {
  const label = clip(rawLabel.replace(/[:*]+$/, ''), 80), n = norm(label);
  if (!label || label.length < 2) return null;
  if (CORE_DATE.test(n)) return { core: 'date', label };
  if (CORE_AUDITOR.test(n)) return { core: 'auditor', label };
  if (COMMENT_LABEL.test(n)) return { skip: 'comments', label };
  const f = { label, type: 'text', required: false, role: '' };
  if (/^program(me)?$/.test(n)) { f.type = 'ref'; f.ref = 'program'; }
  else if (/(case|activity|request|call) type$/.test(n)) { f.type = 'ref'; f.ref = 'case_type'; }
  else if (/(insurer|carrier|underwriter)/.test(n)) { f.type = 'ref'; f.ref = 'insurer'; }
  else if (/(advis(e|o)r|broker)/.test(n) && PERSON_RE.test(n)) { f.type = 'ref'; f.ref = 'adviser'; f.role = 'person'; f.required = true; }
  else if (ID_RECORD.test(n) && (ID_WORD.test(n) || n.split(' ').length === 1)) { f.type = 'text'; f.role = 'identifier'; }
  else if (PERSON_RE.test(n)) { f.type = 'ref'; f.ref = 'associate'; f.role = 'person'; f.required = true; }
  else if (/date|dob/.test(n)) f.type = 'date';
  else if (NUMBER_RE.test(n)) f.type = 'number';
  else if (/(comment|remark|note|description|detail|summary|observation)/.test(n)) f.type = 'textarea';
  if (f.type === 'text') { const opts = splitOptions(value); if (opts) { f.type = 'select'; f.options = opts; } }
  return f;
}

function detectFields(rowsUpTo, g, skipRows) {
  const fields = [], coreSeen = [], skipped = [], seenLabels = new Set(), taken = ['date_of_assessment', 'auditor'];
  for (let i = 0; i < rowsUpTo; i++) {
    if (skipRows.has(i)) continue;
    const row = g[i]; if (!filledCount(row)) continue;
    const pairs = fieldsRow(row);   // a row whose cells are mostly NOT labels (a sentence, a table) is not a fields row
    if (!pairs) continue;
    for (const p of pairs) {
      const f = fieldFromLabel(p.label, p.value, taken); if (!f) continue;
      const k = norm(f.label); if (seenLabels.has(k)) continue; seenLabels.add(k);
      if (f.core) { coreSeen.push(f); continue; }
      if (f.skip) { skipped.push(f.label); continue; }
      f.key = keyFromLabel(f.label, taken); taken.push(f.key);
      fields.push(f);
    }
  }
  return { fields: fields.slice(0, MAX_FIELDS), coreSeen, skipped, dropped: Math.max(0, fields.length - MAX_FIELDS) };
}

/* ── missed actions / pass mark blocks ── */
const MISSED_HEAD = /^(missed actions?|exceptions?|findings|deficienc(y|ies)|common (errors|misses|mistakes)|errors|issues|failure reasons?|reasons? for failure|non ?conformances?)$/;
const PASS_RE = /pass(ing)?\s*(mark|rate|score|threshold|percentage|grade|%)/i;

function findMissed(g, from, skip) {
  for (let i = from; i < g.length; i++) {
    const row = g[i];
    if (filledCount(row) !== 1 || !MISSED_HEAD.test(norm(firstFilled(row).replace(/:$/, '')))) continue;
    const options = []; let j = i + 1;
    for (; j < g.length && options.length < MAX_MISSED; j++) {
      if (!filledCount(g[j])) { if (options.length) break; else continue; }
      if (filledCount(g[j]) > 2) break;
      const t = clip(firstFilled(g[j]), 80).replace(/^[-•*\d.)\s]+/, '');
      if (t && !/\|/.test(t) && norm(t) !== 'none') options.push(t);
    }
    if (options.length) { for (let k = i; k < j; k++) skip.add(k); return [...new Set(options)]; }
  }
  return null;
}
function findPassMark(g, skip) {
  for (let i = 0; i < g.length; i++) {
    for (let c = 0; c < g[i].length; c++) {
      if (!PASS_RE.test(g[i][c])) continue;
      const m = g[i][c].match(/(\d{1,3}(?:\.\d+)?)\s*%?/g), cand = (m && m.length ? m[m.length - 1] : '') || (g[i].slice(c + 1).find(x => isNum(x)) || '');
      const v = Number(String(cand).replace('%', ''));
      if (Number.isFinite(v) && v >= 1 && v <= 100) { skip.add(i); return v; }
    }
  }
  return null;
}

/* ── mode / weight of one criterion ── */
function modeFromText(t, dflt) {
  const s = norm(t); if (!s) return null;
  if (/pass\s*\/?\s*fail|^p\/f$/.test(s)) return { mode: 'passfail' };
  const range = s.match(/(\d+)\s*(?:-|to|–)\s*(\d+)/), outOf = s.match(/out of (\d+)/);
  if (range || outOf || /(score|rating|scale|number|points|numeric)/.test(s)) return { mode: 'score', max: Number((range && range[2]) || (outOf && outOf[1])) || SCORE_DEFAULT_MAX };
  if (/n\/?a|not applicable/.test(s)) return { mode: 'compliance', na: true };
  if (/(yes\s*\/?\s*no|y\/n|compliance|compliant|met)/.test(s)) return { mode: 'compliance' };
  return null;
}
const DEFAULT_MODES = { compliance: { mode: 'compliance' }, compliance_na: { mode: 'compliance', na: true }, passfail: { mode: 'passfail' }, score: { mode: 'score', max: SCORE_DEFAULT_MAX } };

const ICONS = [
  [/time|sla|deadline|turnaround|speed|prompt|delay/, 'fa-clock'],
  [/communicat|email|letter|tone|written|phone|call|message/, 'fa-envelope'],
  [/complian|regulat|legal|privacy|fraud|aml|conduct|governance/, 'fa-scale-balanced'],
  [/risk|safety|security|control|breach/, 'fa-shield-halved'],
  [/accura|data|record|document|file|system|input|detail/, 'fa-file-lines'],
  [/customer|client|service|experience|empath|resolution|satisf/, 'fa-handshake'],
  [/process|procedure|workflow|step|handling/, 'fa-diagram-project'],
  [/sales|advice|needs|product|quote|premium|financial|pricing/, 'fa-chart-line'],
  [/people|team|behaviou?r|attitude|professional/, 'fa-user-check']
];
const iconFor = title => (ICONS.find(([re]) => re.test(norm(title))) || [0, 'fa-list-check'])[1];
const shortOf = t => { const s = clip(t, 120); if (s.length <= 30) return s; const cut = s.slice(0, 30), sp = cut.lastIndexOf(' '); return (sp > 12 ? cut.slice(0, sp) : cut).trim(); };
const stripNumbering = t => t.replace(/^(\(?\d{1,3}(?:\.\d{1,3})+\)?|\(?\d{1,3}[.):\-]|\(?[A-Za-z]\d{0,2}[.)])\s+/, '').trim() || t;   // "1.", "2.1", "a)" — but not "3 business days"

/* ── the main entry point ── */
export function analyzeGrid(rawGrid, { fileName = '', sheetName = '', options = {}, customLists = [] } = {}) {
  const g = cleanGrid(rawGrid), opt = options && typeof options === 'object' ? options : {};
  const report = [], say = (level, text) => report.push({ level, text });
  if (!g.length || g.every(r => !filledCount(r))) return { model: emptyModel(report, say, 'The file has no readable content.'), definition: null, error: 'The file has no readable content.' };

  /* 1 · layout: where the header row is, which column plays which role */
  const skip = new Set();
  const passMark = findPassMark(g, skip);
  const auto = detectHeader(g);
  let headerRow = Number.isInteger(opt.headerRow) ? opt.headerRow : (auto ? auto.row : -1);
  if (headerRow >= g.length) headerRow = -1;
  const columns = {}, width = Math.max(1, ...g.map(r => r.length));
  const markerCols = {};
  if (headerRow >= 0) {
    g[headerRow].forEach((c, ci) => {
      const r = roleOf(c); if (r && columns[r] === undefined) columns[r] = ci;
      const n = norm(c); for (const [k, re] of Object.entries(MARKER_RE)) if (re.test(n) && markerCols[k] === undefined) markerCols[k] = ci;
    });
  }
  const userCols = opt.columns && typeof opt.columns === 'object' ? opt.columns : {};
  for (const role of IMPORT_ROLES) {
    if (!(role in userCols)) continue;
    const v = Number(userCols[role]);
    if (v >= 0 && v < width) { for (const k of Object.keys(columns)) if (k !== role && columns[k] === v && !(k in userCols)) delete columns[k]; columns[role] = v; }   // a column the user gave a role leaves its automatic one
    else delete columns[role];
  }

  const topEnd = headerRow >= 0 ? headerRow : firstTableRow(g);   // the lines above the table are title / "Label:" lines
  const start = headerRow >= 0 ? headerRow + 1 : topEnd;
  // numbering-only columns ("1", "1.1", "a)") are not criteria
  const numbering = c => g.slice(start).filter(r => r[c]).length > 1 && g.slice(start).filter(r => r[c]).every(r => /^[\dA-Za-z]{0,3}[.)]?\d*[.)]?$/.test(r[c]) && r[c].length <= 6);
  const numCols = new Set(); for (let c = 0; c < width; c++) if (!Object.values(columns).includes(c) && numbering(c)) numCols.add(c);
  if (columns.criterion === undefined) {
    let bestC = -1, bestLen = 0;
    for (let c = 0; c < width; c++) {
      if (Object.values(columns).includes(c) || numCols.has(c)) continue;
      const cells = g.slice(start).map(r => r[c] || '').filter(Boolean); if (!cells.length) continue;
      const textual = cells.filter(x => !isNum(x)); if (textual.length < cells.length * 0.6) continue;
      const avg = textual.reduce((a, x) => a + x.length, 0) / textual.length;
      if (avg > bestLen) { bestLen = avg; bestC = c; }
    }
    if (bestC >= 0) { columns.criterion = bestC; say('info', `Couldn't tell which column holds the criteria — using column ${String.fromCharCode(65 + (bestC % 26))}.`); }
  }
  if (columns.comments !== undefined) {   // a "Comments" column that is filled in is really the guidance
    const filled = g.slice(start).filter(r => r[columns.comments]).length, total = g.slice(start).filter(r => filledCount(r) > 0).length;
    if (total && filled / total > 0.5 && columns.guide === undefined && !('comments' in userCols)) { columns.guide = columns.comments; delete columns.comments; }
  }

  /* 2 · the lines above the table → detail fields; missed actions; pass mark */
  const missedFound = findMissed(g, topEnd, skip);
  const det = detectFields(topEnd, g, skip);

  /* 3 · sections and criteria */
  const passHeader = markerCols.yes !== undefined && headerRow >= 0 && /pass/.test(norm(g[headerRow][markerCols.yes]));
  const defaultMode = IMPORT_MODES.includes(opt.defaultMode) ? opt.defaultMode : (passHeader ? 'passfail' : markerCols.na !== undefined ? 'compliance_na' : 'compliance');
  const secs = [], notes = { skipped: 0 };
  let cur = null;
  const rows = [];
  for (let i = start; i < g.length; i++) rows.push({ i, cells: g[i], n: g[i].filter((c, ci) => c !== '' && !numCols.has(ci)).length });
  const critCol = columns.criterion;
  const critText = r => (critCol !== undefined ? r.cells[critCol] : firstFilled(r.cells)) || '';
  const decimalSub = rows.some(r => r.n === 1 && /^\d+\.\d+/.test(critText(r)));
  const blankBefore = ri => ri === 0 || rows[ri - 1].n === 0;
  const groupSize = ri => { let k = 0; for (let j = ri + 1; j < rows.length && rows[j].n > 0; j++) k++; return k; };
  const isHeading = (r, ri) => {
    if (r.n !== 1) return false;
    const t = critText(r); if (!t) return true;     // a lone cell outside the criteria column: a heading
    if (columns.section !== undefined && !/(:|^section|^part)/i.test(t)) return false;
    let score = 0;
    if (/^(section|part|category|area|module|topic|domain|theme|stage)\b/i.test(t)) score += 3;
    if (/:$/.test(t)) score += 3;
    if (t.length >= 3 && /[A-Z]/.test(t) && t === t.toUpperCase() && t.length <= 70) score += 2;
    if (decimalSub && /^(\d+|[A-Z])[.)]\s/.test(t) && !/^\d+\.\d+/.test(t)) score += 3;
    if (blankBefore(ri) && ri > 0) score += 1;
    if (score >= 2) return true;
    return score === 1 && t.length <= 60 && groupSize(ri) >= 2;
  };
  rows.forEach((r, ri) => {
    if (skip.has(r.i) || r.n === 0) return;
    const t = clip(critText(r), 400);
    if (!t) {
      const sName = columns.section !== undefined ? clip(r.cells[columns.section], 120) : '';
      const onlyCol = r.cells.findIndex((c, ci) => c !== '' && !numCols.has(ci)), onlyText = r.cells[onlyCol] || '';
      const dataCols = Object.entries(columns).filter(([k]) => k !== 'section').map(([, v]) => v);
      if (SKIP_ROW.test(norm(onlyText)) || COMMENT_LABEL.test(norm(onlyText.replace(/:$/, '')))) { if (onlyText) notes.skipped++; return; }
      if (sName) cur = openSection(secs, sName);
      else if (r.n === 1 && onlyCol >= 0 && !dataCols.includes(onlyCol) && !isNum(onlyText)) cur = openSection(secs, clip(onlyText.replace(/:$/, ''), 120));   // a lone text in a free column: a heading
      return;                                                                                                                                                      // anything else (a stray note, a continuation line) is ignored
    }
    if (SKIP_ROW.test(norm(t)) || COMMENT_LABEL.test(norm(t.replace(/:$/, '')))) { notes.skipped++; return; }
    if (isHeading(r, ri)) { cur = openSection(secs, t.replace(/:$/, '')); return; }
    if (columns.section !== undefined) {
      const sName = clip(r.cells[columns.section], 120);
      if (sName && (!cur || cur.title !== sName)) cur = openSection(secs, sName);
    }
    if (!cur) cur = openSection(secs, '');
    const item = { title: stripNumbering(t), guide: clip(columns.guide !== undefined ? r.cells[columns.guide] : '', 500), mode: 'compliance' };
    const mDef = DEFAULT_MODES[defaultMode];
    const textMode = columns.mode !== undefined ? modeFromText(r.cells[columns.mode], defaultMode) : null;
    const ptsRaw = columns.points !== undefined ? r.cells[columns.points] : '', wtRaw = columns.weight !== undefined ? r.cells[columns.weight] : '';
    let pick = textMode;
    if (!pick && ptsRaw && isNum(ptsRaw) && num(ptsRaw) > 0 && num(ptsRaw) <= MAX_WEIGHT) pick = { mode: 'score', max: num(ptsRaw) };
    if (!pick) pick = mDef;
    item.mode = pick.mode;
    if (pick.mode === 'score') item.weight = pick.max || SCORE_DEFAULT_MAX;
    else if (wtRaw && isNum(wtRaw) && num(wtRaw) >= 0 && num(wtRaw) <= MAX_WEIGHT) item.weight = num(wtRaw);
    if (pick.na && pick.mode === 'compliance') item.na = true;
    if (columns.critical !== undefined && TRUE_RE.test(norm(r.cells[columns.critical]))) item.critical = true;
    cur.items.push(item);
  });
  const emptied = secs.filter(s => !s.items.length).length;
  let sections = secs.filter(s => s.items.length);
  if (!sections.length) say('warn', 'No criteria were found. Pick the row that holds the column names and the column that holds the criteria in the next step.');

  /* 4 · fit to the system: split long sections, enforce limits, icons, ids */
  const fitted = [];
  for (const s of sections) {
    const title = s.title || sheetOrName(sheetName, fileName) || 'Criteria';
    for (let k = 0; k < s.items.length; k += MAX_PER_SECTION) fitted.push({ title: k ? `${title} (${k / MAX_PER_SECTION + 1})` : title, items: s.items.slice(k, k + MAX_PER_SECTION) });
  }
  let droppedSecs = Math.max(0, fitted.length - MAX_SECTIONS), droppedItems = 0;
  let outSecs = fitted.slice(0, MAX_SECTIONS), budget = MAX_ITEMS;
  outSecs = outSecs.map(s => { const keep = s.items.slice(0, Math.max(0, budget)); droppedItems += s.items.length - keep.length; budget -= keep.length; return { ...s, items: keep }; }).filter(s => s.items.length);
  let n = 0;
  const modelSections = outSecs.map((s, si) => ({
    id: 's' + (si + 1), title: clip(s.title, 120), icon: iconFor(s.title), include: true,
    items: s.items.map(it => ({ id: 'i' + (++n), ...it, title: clip(it.title, 250) }))
  }));
  // the user's section edits
  const secEdits = opt.sections && typeof opt.sections === 'object' ? opt.sections : {};
  for (const s of modelSections) {
    const e = secEdits[s.id] || {};
    if (e.include === false) s.include = false;
    if (typeof e.title === 'string' && clip(e.title, 120)) s.title = clip(e.title, 120);
  }

  /* 5 · detail fields: automatic + the user's edits */
  const fEdits = opt.fields && typeof opt.fields === 'object' ? opt.fields : {};
  const fields = det.fields.map(f => {
    const e = fEdits[f.key] && typeof fEdits[f.key] === 'object' ? fEdits[f.key] : {};
    const out = { ...f, include: e.include !== false, auto: { label: f.label, type: f.type, ref: f.ref || '' } };
    if (typeof e.label === 'string' && clip(e.label, 80)) out.label = clip(e.label, 80);
    if (['text', 'textarea', 'number', 'date', 'select', 'ref'].includes(e.type)) { out.type = e.type; if (e.type !== 'ref') delete out.ref; if (e.type !== 'select') delete out.options; }
    const refOk = r => REF_CATEGORIES.includes(r) || customLists.includes(r);   // the built-in lists and the ones admins added
    if (out.type === 'ref') out.ref = refOk(e.ref) ? e.ref : (out.ref && refOk(out.ref) ? out.ref : 'associate');
    if (out.type === 'select') { const o = Array.isArray(e.options) ? e.options.map(x => clip(x, 100)).filter(Boolean) : out.options; out.options = o && o.length ? [...new Set(o)] : ['Option 1', 'Option 2']; }
    if (typeof e.required === 'boolean') out.required = e.required;
    return out;
  });
  const live = fields.filter(f => f.include);
  let personKey = typeof opt.personKey === 'string' ? opt.personKey : (live.find(f => f.role === 'person') || {}).key || '';
  let identifierKey = typeof opt.identifierKey === 'string' ? opt.identifierKey : (live.find(f => f.role === 'identifier') || {}).key || '';
  if (!live.some(f => f.key === personKey && ['text', 'ref', 'select'].includes(f.type))) personKey = '';
  if (!live.some(f => f.key === identifierKey)) identifierKey = '';
  if (personKey && personKey === identifierKey) identifierKey = '';
  for (const f of fields) f.role = f.key === personKey ? 'person' : f.key === identifierKey ? 'identifier' : '';

  /* 6 · form settings */
  const title = formTitle(g, topEnd);
  const name = clip(typeof opt.name === 'string' && opt.name.trim() ? opt.name : (title || sheetOrName(sheetName, fileName) || 'Imported audit form'), 60);
  let pm = passMark;
  if (opt.passMark !== undefined && opt.passMark !== null && opt.passMark !== '') { const v = Number(opt.passMark); if (Number.isFinite(v) && v >= 1 && v <= 100) pm = v; }
  const commentMode = ['overall', 'criteria', 'both'].includes(opt.commentMode) ? opt.commentMode : (columns.comments !== undefined ? 'criteria' : 'overall');
  const missed = Array.isArray(opt.missed) ? opt.missed.map(x => clip(x, 80)).filter(Boolean) : missedFound;

  /* 7 · the plain-language report */
  const liveSecs = modelSections.filter(s => s.include), nItems = liveSecs.reduce((a, s) => a + s.items.length, 0);
  if (nItems) say('ok', `Found ${liveSecs.length} section${liveSecs.length === 1 ? '' : 's'} with ${nItems} criteri${nItems === 1 ? 'on' : 'a'}.`);
  if (headerRow >= 0) say('info', `Column names are on row ${headerRow + 1}${auto && auto.row === headerRow && !('headerRow' in opt) ? '' : ' (set by you)'}.`);
  else if (nItems) say('info', 'The sheet has no column-name row — every line in the criteria column was read as a criterion or a section heading.');
  if (nItems && headerRow < 0 && !secs.some(s => s.title)) say('warn', 'This layout was not recognised clearly — please check the criteria, or choose the column names row and columns yourself.');
  if (liveSecs.length === 1 && !secs.some(s => s.title) && nItems > 1) say('info', 'No section headings were found, so all criteria are in one section. Split them in the editor if you like.');
  const modes = {}; liveSecs.forEach(s => s.items.forEach(it => { const k = it.mode === 'score' ? 'Number score' : it.mode === 'passfail' ? 'Pass / Fail' : it.na ? 'Yes / N/A / No' : 'Yes / No'; modes[k] = (modes[k] || 0) + 1; }));
  if (nItems) say('info', 'Answer types: ' + Object.entries(modes).map(([k, v]) => `${v} × ${k}`).join(', ') + '.');
  const weighted = liveSecs.flatMap(s => s.items).filter(it => it.mode !== 'score' && it.weight !== undefined && it.weight !== 1).length;
  if (weighted) say('info', `${weighted} criteri${weighted === 1 ? 'on has' : 'a have'} their own weight.`);
  else if (columns.weight === undefined && columns.points === undefined && nItems) say('info', 'No weights or points were found: every criterion counts equally.');
  const crit = liveSecs.flatMap(s => s.items).filter(it => it.critical).length;
  if (crit) say('info', `${crit} criteri${crit === 1 ? 'on is' : 'a are'} critical (a failed one fails the whole audit).`);
  if (det.coreSeen.length) say('ok', `${det.coreSeen.map(f => `“${f.label}”`).join(' and ')} matched the form's built-in ${det.coreSeen.map(f => f.core === 'date' ? 'Date of Assessment' : 'Auditor').join(' / ')} field${det.coreSeen.length > 1 ? 's' : ''}.`);
  if (live.length) say('ok', `${live.length} detail field${live.length === 1 ? '' : 's'}: ${live.map(f => f.label).join(', ')}.`);
  else say('info', 'No header lines such as “Policy Number:” were found, so the form starts with the standard Date, Auditor and Person fields.');
  if (!personKey && live.length) say('info', 'No “person audited” field was recognised — choose one in the editor if you want results by person.');
  if (pm) say('ok', `Passing rate ${pm}% found in the file.`); else say('info', 'No passing rate found — the default of 85% is used.');
  if (missed && missed.length) say('ok', `${missed.length} missed-action option${missed.length === 1 ? '' : 's'} found.`);
  if (commentMode === 'criteria') say('info', 'The sheet has a comments column, so auditors get a comment box under each criterion.');
  if (det.skipped.length) say('info', `Comment / signature lines (${det.skipped.join(', ')}) were left out — the form has its own overall comments box.`);
  if (notes.skipped) say('info', `${notes.skipped} total / result / signature line${notes.skipped === 1 ? ' was' : 's were'} left out (the system calculates the score).`);
  if (emptied) say('info', `${emptied} heading${emptied === 1 ? '' : 's'} with nothing under ${emptied === 1 ? 'it was' : 'them were'} ignored.`);
  if (det.dropped) say('warn', `Only the first ${MAX_FIELDS} detail fields were kept.`);
  if (droppedSecs) say('warn', `A form can have ${MAX_SECTIONS} sections: ${droppedSecs} further section${droppedSecs === 1 ? ' was' : 's were'} left out.`);
  if (droppedItems) say('warn', `A form can have ${MAX_ITEMS} criteria: ${droppedItems} further criteri${droppedItems === 1 ? 'on was' : 'a were'} left out.`);

  const model = {
    name, passMark: pm, commentMode, defaultMode, missed: missed || [],
    layout: { headerRow, columns, width, autoHeaderRow: auto ? auto.row : -1, markers: markerCols },
    fields, core: det.coreSeen.map(f => ({ core: f.core, label: f.label })), personKey, identifierKey,
    sections: modelSections, report
  };
  const built = buildDefinition(model, fileName, customLists);
  return { model, definition: built.definition || null, ...(built.error ? { error: built.error } : {}) };
}

function emptyModel(report, say, text) {
  say('warn', text);
  return { name: '', passMark: null, commentMode: 'overall', defaultMode: 'compliance', missed: [], layout: { headerRow: -1, columns: {}, width: 0, autoHeaderRow: -1, markers: {} }, fields: [], core: [], personKey: '', identifierKey: '', sections: [], report };
}
function sheetOrName(sheetName, fileName) {
  const s = clip(sheetName, 60); if (s && !/^(sheet\s*\d*|form|data|template|audit)$/i.test(s)) return s;
  return clip(String(fileName || '').replace(/\.[a-z0-9]{2,5}$/i, '').replace(/[_-]+/g, ' '), 60);
}
function formTitle(g, topEnd) {
  for (let i = 0; i < Math.min(topEnd > 0 ? topEnd : 6, 6, g.length); i++) {
    if (filledCount(g[i]) !== 1) continue;
    const t = firstFilled(g[i]);
    if (/(audit|form|checklist|review|assessment|scorecard|score card|evaluation|monitoring|qa)\b/i.test(t) && t.length <= 80 && !/:/.test(t)) return clip(t, 60);
  }
  return '';
}
function firstTableRow(g) {
  // no header row: the table starts at the first row that is not a title / "Label:" line
  for (let i = 0; i < g.length; i++) {
    const r = g[i]; if (!filledCount(r)) continue;
    const isTitle = filledCount(r) === 1 && /(audit|form|checklist|review|assessment|scorecard|evaluation)\b/i.test(firstFilled(r)) && !/:/.test(firstFilled(r));
    if (!isTitle && !fieldsRow(r)) return i;
  }
  return g.length;
}
function openSection(secs, title) {
  const last = secs[secs.length - 1];
  if (last && !last.items.length) { if (title) last.title = title; return last; }   // two headings in a row: the later one names it
  const s = { title: title || '', items: [] }; secs.push(s); return s;
}

/** The Form Builder definition for a model — through sanitizeDefinition, so it is exactly what would be saved. */
export function buildDefinition(model, fileName = '', customLists = []) {
  const base = starterDefinition();
  const live = model.fields.filter(f => f.include);
  const def = {
    description: clip(fileName ? `Imported from ${fileName}` : '', 300),
    detailFields: [
      ...base.detailFields.filter(f => f.core),
      ...live.map(f => ({ key: f.key, label: f.label, type: f.type, required: !!f.required, ...(f.type === 'ref' ? { ref: f.ref } : {}), ...(f.type === 'select' ? { options: f.options } : {}) }))
    ],
    personKey: model.personKey || '', identifierKey: model.identifierKey || '',
    sections: model.sections.filter(s => s.include).map(s => ({
      id: s.id, title: s.title, short: shortOf(s.title), icon: s.icon,
      items: s.items.map(it => ({ id: it.id, title: it.title, guide: it.guide || '', mode: it.mode, ...(it.weight !== undefined ? { weight: it.weight } : {}), ...(it.critical ? { critical: true } : {}), ...(it.na ? { na: true } : {}) }))
    })),
    missedActions: { enabled: true, options: model.missed || [] }
  };
  // when nothing named a person, the form keeps the standard "Person Audited" field (results by person need one)
  if (!def.personKey) {
    const extra = base.detailFields.find(f => f.key === 'person_audited');
    if (extra && !def.detailFields.some(f => f.key === 'person_audited')) def.detailFields.push({ key: extra.key, label: extra.label, type: extra.type, ref: extra.ref, required: true });
    def.personKey = 'person_audited';
  }
  if (model.passMark) def.passMark = model.passMark;
  if (model.commentMode && model.commentMode !== 'overall') def.commentMode = model.commentMode;
  const sane = sanitizeDefinition(def, { base, retire: false, customLists });
  return sane.error ? { error: sane.error } : { definition: sane.definition };
}
