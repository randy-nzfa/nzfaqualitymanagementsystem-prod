/**
 * Import of old PSA / Adviser audit records (uploaded by the administrator from the CSV exported out of the old
 * Google Sheet). Used by api/audits.js:  POST /api/audits?import=psa|adviser
 *
 * The browser reads the CSV and sends the rows in small chunks:  { rows: [{ line, data: { id, created_at, … } }, …] }
 *   - nothing is guessed: a row with a bad date, a non-numeric score or broken JSON is REJECTED and reported with its
 *     line number, so it can be fixed in the file and uploaded again
 *   - rows that were deleted in the old sheet (deleted_at filled) are skipped
 *   - a row whose id already exists is skipped (never overwritten), so uploading the same file twice is harmless
 * Only the administrator account created from the FIRST_ADMIN_USERNAME environment variable may do this.
 */
import { insertIgnore } from './_db.js';
import { isEnvAdmin } from './_admin.js';

export const MAX_ROWS_PER_REQUEST = 500;

const T = 'text', N = 'numeric', I = 'int', D = 'date', TS = 'ts', J = 'json';
export const IMPORT_SPECS = {
  psa: {
    tab: 'Audits', label: 'PSA',
    cols: {
      policy_number: T, program: T, case_type: T, policy_service_associate: T, date_of_assessment: D, auditor: T, insurer: T,
      adhering_to_timeframes: N, communication: N, accurate_data_entry: N, oversight_of_process: N, customer_client_outcome: N,
      score: N, comments: T, missed_actions: T, month_name: T, week_of_year: I, week_of_month: I, year: I,
      criteria_answers: J, client_name: T, answers: J, section_scores: J, details: J, form_version: I
    }
  },
  adviser: {
    tab: 'AdviserAudits', label: 'Adviser',
    cols: {
      adviser_name: T, policy_number: T, date_of_assessment: D, auditor: T,
      referring_ar_validation: N, commission_accuracy: N, referral_notification: N, score: N,
      comments: T, missed_actions: T, month_name: T, week_of_year: I, week_of_month: I, year: I,
      client_name: T, transaction_type: T, answers: J, section_scores: J, details: J, form_version: I
    }
  }
};

const show = v => JSON.stringify(String(v).slice(0, 40));

/** "2026-06-21 22:31:14.277958+00" / "2026-12-02T03:13:26.672Z" / "2026-12-02T03:13:26" (no zone = UTC) → ISO string, or null. */
export function parseTimestamp(v) {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)\s*(Z|[+-]\d{2}(?::?\d{2})?)?$/i.exec(String(v).trim());
  if (!m) return null;
  let zone = (m[3] || 'Z').toUpperCase();
  if (zone !== 'Z') { const d = zone.replace(':', ''); zone = d.slice(0, 3) + ':' + (d.slice(3) || '00'); }
  const time = m[2].length === 5 ? m[2] + ':00' : m[2];
  const d = new Date(`${m[1]}T${time}${zone}`);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
function validDate(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(v).trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** One uploaded row → { row } to insert, { skip: 'deleted' }, or { error: 'why it was refused' }. */
export function normalizeRow(type, raw) {
  const spec = IMPORT_SPECS[type];
  const get = k => (raw[k] === undefined || raw[k] === null ? '' : String(raw[k]));
  const id = get('id').trim();
  if (!id) return { error: 'The id is empty.' };
  if (id.length > 64 || /\s/.test(id)) return { error: `The id ${show(id)} is not valid.` };
  if (get('deleted_at').trim()) return { skip: 'deleted' };

  const row = { id };
  const created = parseTimestamp(get('created_at'));
  if (!created) return { error: `created_at ${show(get('created_at'))} is not a date and time (expected like 2026-12-02T03:13:26.672Z).` };
  row.created_at = created;

  for (const [col, kind] of Object.entries(spec.cols)) {
    const v = get(col);
    const t = v.trim();
    if (kind === T) { row[col] = v; continue; }
    if (t === '') {
      if (col === 'date_of_assessment') return { error: 'date_of_assessment is empty.' };
      row[col] = ''; continue;
    }
    if (kind === N) { const n = t.replace(/%$/, ''); if (!/^-?\d+(\.\d+)?$/.test(n)) return { error: `${col} ${show(v)} is not a number.` }; row[col] = n; }
    else if (kind === I) { if (!/^-?\d+(\.0+)?$/.test(t)) return { error: `${col} ${show(v)} is not a whole number.` }; row[col] = t.split('.')[0]; }
    else if (kind === D) { const d = validDate(t); if (!d) return { error: `${col} ${show(v)} is not a date in the form YYYY-MM-DD.` }; row[col] = d; }
    else if (kind === J) { try { JSON.parse(t); } catch { return { error: `${col} is not valid JSON.` }; } row[col] = t; }
  }
  return { row };
}

/** POST /api/audits?import=psa|adviser — `session` is already a live, logged-in session. */
export async function importRoute(req, res, session) {
  if (req.method !== 'POST') return res.status(405).json({ status: 'error', message: 'Method not allowed' });
  if (!isEnvAdmin(session)) {
    return res.status(403).json({ status: 'error', message: 'Only the administrator account created for this system (from its hosting settings) can import records.' });
  }
  const type = String(req.query.import);
  const spec = IMPORT_SPECS[type];
  if (!spec) return res.status(400).json({ status: 'error', message: 'import must be psa or adviser.' });
  const rows = req.body && req.body.rows;
  if (!Array.isArray(rows) || !rows.length) return res.status(400).json({ status: 'error', message: 'No rows were sent.' });
  if (rows.length > MAX_ROWS_PER_REQUEST) return res.status(400).json({ status: 'error', message: `Send at most ${MAX_ROWS_PER_REQUEST} rows at a time.` });

  const good = [], rejected = [];
  let skippedDeleted = 0;
  for (const item of rows) {
    const data = item && typeof item.data === 'object' && item.data ? item.data : {};
    const r = normalizeRow(type, data);
    if (r.error) rejected.push({ line: item && item.line, id: String(data.id || ''), reason: r.error });
    else if (r.skip) skippedDeleted++;
    else good.push(r.row);
  }
  try {
    const inserted = good.length ? await insertIgnore(spec.tab, good) : 0;
    return res.status(200).json({ status: 'success', type, inserted, skippedExisting: good.length - inserted, skippedDeleted, rejected });
  } catch (err) {
    console.error('[audits?import]', err.message);
    return res.status(500).json({ status: 'error', message: 'The records could not be saved: ' + err.message });
  }
}
