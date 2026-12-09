/**
 * GET    /api/audit-checklist              → list all checklist items (admin/auditor). Also
 *                                             reconciles any not-yet-audited item against the
 *                                             "Audits" tab (Activity Name <-> Policy Number) and
 *                                             flips it to audited if a match is found.
 * POST   /api/audit-checklist              → bulk-add items from an uploaded file (admin/auditor)
 *                                             body: { program: 'cactus'|'blanket_scheme', rows: object[],
 *                                                     columns?: string[], source_file?, batch_id?,
 *                                                     total_rows?, positional? }
 *                                             `rows` are the parsed spreadsheet rows keyed by the file's own
 *                                             headers; `columns` is the header list in the order the user
 *                                             ARRANGED it. With positional=true that order is the contract:
 *                                             column 1 = Policy Number (Activity Name), 2 = Client's Name,
 *                                             3 = Case Type (Activity Type), 4 = Policy Service Associate
 *                                             (Assigned To). Every cell is also kept (raw_data) so the table
 *                                             can be rebuilt exactly as arranged. Large files are sent in
 *                                             chunks; later chunks pass back the batch_id.
 * PUT    /api/audit-checklist              → manual override: toggle the "audited" flag on one
 *                                             item (admin/auditor). Not used by the checklist UI
 *                                             anymore — audited status is now automatic (see
 *                                             api/audits.js and reconcileAuditedStatus below) —
 *                                             kept for edge cases / scripting.
 * DELETE /api/audit-checklist?id=N         → remove one item (admin/auditor)
 *                                             also accepts body { ids: [N, ...] } to remove several
 *                                             at once (used by the checklist's "Delete Selected")
 *
 * Categorization rule (per the person's spec):
 *  - program === 'cactus'         → every item is tagged Program = "Cactus", no further checks
 *  - program === 'blanket_scheme' → each Activity Name is checked in order:
 *                                     contains "BAL"          → Program = "Blanket"
 *                                     contains "BIL"          → Program = "Scheme"
 *                                     neither, but has "PER"  → Program = "Scheme"
 *                                     neither, and no "PER"   → Program = "Blanket"
 *                                     (every row is captured — nothing is skipped for this reason;
 *                                     the only rows ever skipped now are ones with a blank Activity Name)
 *
 * Column matching: normalize headers
 * (lowercase, strip non-alphanumerics) and match against known aliases, so small
 * differences in how the export labeled its columns still resolve correctly.
 */

import { withActivityLog } from './_activity.js';
import { readTable, appendRow, appendRows, updateRow, updateRows, deleteRows, normAlnum } from './_db.js';
import { verifyRole } from './_auth.js';
import { auditorMayUse } from './_roles.js';
import { featureOk } from './_admin.js';
import { ensureBootstrap } from './_bootstrap.js';
import { featureBlocked } from './_features.js';

// Internal field key -> possible column header aliases (normalized) found in the uploaded file
const FIELD_MAP = [
  ['assigned_to', ['assignedto', 'assignee']],
  ['activity_name', ['activityname']],
  ['activity_type', ['activitytype']],
  ['activity_status', ['activitystatus']],
  ['client_id', ['clientid', 'clientno', 'clientnumber']],
  ['client_name', ['clientname', 'customername']],
  ['mobile', ['mobile', 'mobilenumber', 'phone', 'phonenumber', 'contactnumber']],
  ['city', ['city']],
  ['lead_origin', ['leadorigin']],
  ['lead_gen', ['leadgen', 'leadgeneration']],
  ['contact_type', ['contacttype']],
  ['fg_adviser', ['fgadviser', 'fandgadviser']],
  ['contact_status', ['contactstatus']],
  ['lr', ['lr']],
  ['mortgage', ['mortgage']],
  ['fg', ['fg']],
  ['kiwisaver', ['kiwisaver', 'kiwi saver']],
  ['created_by', ['createdby']],
  ['create_date', ['createdate', 'createddate']],
  ['due_date', ['duedate']],
  ['completed_date', ['completeddate', 'datecompleted']],
];

function norm(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}
function findHeader(actualHeaders, aliases, used = new Set()) {
  const normAliases = aliases.map(norm);
  const free = actualHeaders.filter(h => !used.has(h));
  let match = free.find(h => normAliases.includes(norm(h)));
  if (match) return match;
  match = free.find(h => {
    const nh = norm(h);
    return nh && normAliases.some(a => a && (nh.includes(a) || a.includes(nh)));
  });
  return match || null;
}

// keep each row's raw_data JSON a sensible size (the old sheet allowed 50,000 characters per cell).
const RAW_DATA_MAX = 45000;
function packRawValues(values) {
  let json = JSON.stringify(values);
  if (json.length <= RAW_DATA_MAX) return json;
  json = JSON.stringify(values.map(v => (String(v).length > 300 ? String(v).slice(0, 300) + '…' : v)));
  return json.length <= RAW_DATA_MAX ? json : JSON.stringify(values.map(v => String(v).slice(0, 60)));
}

// Below this length, a normalized Policy Number is too ambiguous to safely
// match as a substring inside an Activity Name (risk of false positives).
const MIN_MATCH_LEN = 4;

/**
 * Cross-checks any not-yet-audited checklist item against the "Audits" tab
 * and flips it to audited with the matching audit's Date of Assessment. This
 * is what backs the checklist's "Audited" status now (no more manual
 * checkbox) — it catches items whose matching audit was saved before this
 * feature existed or through any other path, in addition to the immediate
 * mark done at audit-save time in api/audits.js.
 *
 * Activity Name usually carries extra prefix text the Policy Number field
 * doesn't (e.g. Activity Name "BIL MTAN PER-P1234564" vs. Policy Number
 * "PER-P1234564"), so this is a normalized *substring* match, not an exact
 * match: both sides are uppercased and stripped of everything but letters/
 * digits, then we check whether the Policy Number appears anywhere inside
 * the Activity Name. Mutates and returns the same array.
 *
 * Performance note: every matched item is written in ONE batched
 * updateRows() call rather than one updateRow() per item — updateRow() does
 * its own fresh full-table read before writing, so looping it here would
 * mean a fresh read of AuditChecklist for every single match, on every
 * single checklist page load. With N matches that's N pointless extra
 * round-trips to the database; batching keeps it to one read + one write
 * no matter how many items match.
 */
async function reconcileAuditedStatus(items) {
  const pending = items.filter(it => !it.audited && it.activity_name);
  if (!pending.length) return items;

  let audits;
  try {
    audits = await readTable('Audits');
  } catch (err) {
    console.error('[audit-checklist] could not read Audits for reconciliation:', err.message);
    return items;
  }

  const candidates = [];
  for (const a of audits) {
    if (a.deleted_at) continue;
    const key = normAlnum(a.policy_number);
    if (key.length >= MIN_MATCH_LEN) candidates.push({ key, date: a.date_of_assessment || a.created_at });
  }

  const toUpdate = [];
  for (const item of pending) {
    const itemKey = normAlnum(item.activity_name);
    if (!itemKey) continue;
    const match = candidates.find(c => itemKey.includes(c.key));
    if (!match) continue;
    toUpdate.push({ matchValue: item.id, updates: { audited: true, audited_date: match.date }, _item: item, _date: match.date });
  }
  if (!toUpdate.length) return items;

  try {
    await updateRows('AuditChecklist', toUpdate.map(({ matchValue, updates }) => ({ matchValue, updates })));
    for (const { _item, _date } of toUpdate) { _item.audited = true; _item.audited_date = _date; }
  } catch (err) {
    console.error('[audit-checklist] reconcile updateRows failed:', err.message);
  }
  return items;
}

async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();

  try {
    await ensureBootstrap();
  } catch (err) {
    return res.status(500).json({ status: 'error', message: 'Server storage is not configured yet: ' + err.message });
  }

  if (await featureBlocked(req, res, 'audit_checklists')) return;
  const session = await verifyRole(req, res, ['admin', 'auditor']);
  if (!session) return;
  if (!auditorMayUse(session, 'psa')) return res.status(403).json({ status: 'error', message: 'You do not have access to this form.' });
  if (!featureOk(session, res, 'submit')) return;   // the checklist belongs to the Submit Audit page

  if (req.method === 'GET') {
    try {
      let rows = await readTable('AuditChecklist', { fresh: true });
      rows = await reconcileAuditedStatus(rows);
      const sorted = rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      // Each upload's own column layout — the frontend uses it to build the table headers
      const usedBatchIds = new Set(sorted.map(r => String(r.batch_id || '')).filter(Boolean));
      let batches = [];
      if (usedBatchIds.size) {
        try {
          batches = (await readTable('AuditChecklistBatches', { fresh: true }))
            .filter(b => usedBatchIds.has(String(b.id)))
            .map(({ _row, ...b }) => {
              let cols = [];
              try { cols = JSON.parse(b.columns || '[]'); } catch { cols = []; }
              return { id: String(b.id), created_at: b.created_at, source_file: b.source_file, policy_column: b.policy_column, layout: b.layout || '', columns: cols };
            });
        } catch (err) {
          console.error('[audit-checklist] could not read batches:', err.message);
        }
      }
      const items = sorted.map(({ _row, raw_data, ...r }) => {
        let values = null;
        if (raw_data) { try { values = JSON.parse(raw_data); } catch { values = null; } }
        return { ...r, values };
      });
      return res.status(200).json({ status: 'success', items, batches });
    } catch (err) {
      console.error('[GET /api/audit-checklist]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  if (req.method === 'POST') {
    const { program, rows, columns, source_file, batch_id, total_rows, positional } = req.body || {};
    if (!['cactus', 'blanket_scheme'].includes(program)) {
      return res.status(400).json({ status: 'error', message: 'program must be "cactus" or "blanket_scheme".' });
    }
    if (!Array.isArray(rows) || !rows.length) {
      return res.status(400).json({ status: 'error', message: 'No rows provided.' });
    }

    // Column layout of THIS file: continue an existing batch (later chunks) or take it from the first chunk
    let batchId = batch_id ? String(batch_id) : null;
    let fileHeaders;
    if (batchId) {
      let batch;
      try {
        batch = (await readTable('AuditChecklistBatches', { fresh: true })).find(b => String(b.id) === batchId);
      } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
      }
      if (!batch) return res.status(400).json({ status: 'error', message: 'Upload batch not found — please upload the file again.' });
      try { fileHeaders = JSON.parse(batch.columns || '[]'); } catch { fileHeaders = []; }
    } else {
      fileHeaders = (Array.isArray(columns) && columns.length ? columns : Object.keys(rows[0] || {}))
        .map(c => String(c)).filter(c => c !== '');
    }

    // Which file column feeds which field
    const headerMap = {};
    const used = new Set();
    if (positional) {
      // The user arranged the columns: 1 = Activity Name (Policy Number), 2 = Client Name,
      // 3 = Activity Type (Case Type), 4 = Assigned To (Policy Service Associate)
      [['activity_name', 0], ['client_name', 1], ['activity_type', 2], ['assigned_to', 3]].forEach(([field, idx]) => {
        if (fileHeaders[idx] !== undefined) { headerMap[field] = fileHeaders[idx]; used.add(fileHeaders[idx]); }
      });
    }
    for (const [field, aliases] of FIELD_MAP) {
      if (headerMap[field]) continue;
      if (positional && ['activity_name', 'client_name', 'activity_type', 'assigned_to'].includes(field)) continue;
      const match = findHeader(fileHeaders, aliases, used);
      if (match) { headerMap[field] = match; used.add(match); }
    }
    if (!headerMap['activity_name']) {
      return res.status(400).json({
        status: 'error',
        message: `Could not find an "Activity Name" column. Found columns: ${fileHeaders.join(', ')}`
      });
    }

    if (!batchId) {
      try {
        const batch = await appendRow('AuditChecklistBatches', {
          uploaded_by: session.username,
          source_file: String(source_file || '').slice(0, 200),
          columns: JSON.stringify(fileHeaders),
          policy_column: headerMap['activity_name'],
          row_count: Number(total_rows) || rows.length,
          program,
          layout: positional ? 'positional' : ''
        });
        batchId = String(batch.id);
      } catch (err) {
        console.error('[POST /api/audit-checklist] batch', err.message);
        return res.status(500).json({ status: 'error', message: err.message });
      }
    }

    const items = [];
    let skipped = 0;
    for (const row of rows) {
      const activityName = String(row[headerMap['activity_name']] ?? '').trim();
      if (!activityName) { skipped++; continue; }

      let assignedProgram;
      if (program === 'cactus') {
        assignedProgram = 'Cactus';
      } else {
        const upper = activityName.toUpperCase();
        if (upper.includes('BAL')) assignedProgram = 'Blanket';
        else if (upper.includes('BIL')) assignedProgram = 'Scheme';
        // Neither BAL nor BIL found — fall back on whether "PER" appears, so every
        // row still gets captured instead of being skipped: no "PER" → Blanket,
        // has "PER" → Scheme.
        else if (upper.includes('PER')) assignedProgram = 'Scheme';
        else assignedProgram = 'Blanket';
      }

      const item = {
        activity_name: activityName, program: assignedProgram, uploaded_by: session.username, audited: false,
        batch_id: batchId,
        raw_data: packRawValues(fileHeaders.map(h => String(row[h] ?? '').trim()))
      };
      for (const [field] of FIELD_MAP) {
        if (field === 'activity_name') continue;
        const header = headerMap[field];
        item[field] = header ? String(row[header] ?? '').trim() : '';
      }
      items.push(item);
    }

    if (!items.length) {
      return res.status(400).json({
        status: 'error',
        message: `No usable rows found in the file — ${skipped} row(s) had a blank value in the "${headerMap['activity_name']}" column.`
      });
    }

    try {
      await appendRows('AuditChecklist', items);
      return res.status(200).json({ status: 'success', added: items.length, skipped, batch_id: batchId });
    } catch (err) {
      console.error('[POST /api/audit-checklist]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  if (req.method === 'PUT') {
    const { id, audited } = req.body || {};
    if (!id) return res.status(400).json({ status: 'error', message: 'id required.' });
    try {
      const updated = await updateRow('AuditChecklist', id, { audited: !!audited });
      if (!updated) return res.status(404).json({ status: 'error', message: 'Item not found.' });
      return res.status(200).json({ status: 'success' });
    } catch (err) {
      console.error('[PUT /api/audit-checklist]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  if (req.method === 'DELETE') {
    const idsFromBody = Array.isArray(req.body?.ids) ? req.body.ids : null;
    const ids = idsFromBody || (req.query.id ? [req.query.id] : []);
    if (!ids.length) return res.status(400).json({ status: 'error', message: 'id(s) required.' });
    try {
      // One fresh read + one batched Sheets call for all ids, instead of
      // looping deleteRow() (a fresh full-table read + a write per id) —
      // matters a lot for "Delete Selected" with many rows checked.
      const deleted = await deleteRows('AuditChecklist', ids);
      if (!deleted) return res.status(404).json({ status: 'error', message: 'Item(s) not found.' });
      // Best-effort: drop upload layouts that no remaining row uses any more
      try {
        const left = await readTable('AuditChecklist', { fresh: true });
        const stillUsed = new Set(left.map(r => String(r.batch_id || '')).filter(Boolean));
        const batches = await readTable('AuditChecklistBatches', { fresh: true });
        const orphans = batches.filter(b => !stillUsed.has(String(b.id))).map(b => b.id);
        if (orphans.length) await deleteRows('AuditChecklistBatches', orphans);
      } catch (err) {
        console.error('[audit-checklist] batch cleanup skipped:', err.message);
      }
      return res.status(200).json({ status: 'success', deleted });
    } catch (err) {
      console.error('[DELETE /api/audit-checklist]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  return res.status(405).json({ status: 'error', message: 'Method not allowed' });
}

export default withActivityLog('audit-checklist', handler);
