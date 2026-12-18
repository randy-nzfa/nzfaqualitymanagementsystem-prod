/**
 * Adviser Audit Checklist API — same idea as api/audit-checklist.js but for
 * the Adviser referral workflow: a straight file upload (no program-type
 * selection) laid out with SalesTeam / PolicyTeam / Policy Number / Client
 * Name / Type / Posted Date / Effective Date / To Date / Invoice Total /
 * Portfolio columns.
 *
 * GET    /api/adviser-audit-checklist              → list all checklist items (admin/auditor). Also
 *                                                     reconciles any not-yet-audited item against the
 *                                                     "AdviserAudits" tab (Policy Number <-> Policy Number)
 *                                                     and flips it to audited if a match is found.
 * POST   /api/adviser-audit-checklist              → bulk-add items from an uploaded file (admin/auditor)
 *                                                     body: { rows: object[], columns?: string[],
 *                                                             policy_column?: string, source_file?: string,
 *                                                             batch_id?: string, total_rows?: number }
 *                                                     `rows` are the parsed spreadsheet rows keyed by whatever
 *                                                     headers the file used; `columns` is that file's header
 *                                                     list IN ORDER. Every cell is stored as-is (raw_data) so the
 *                                                     checklist table can rebuild itself to match each file's
 *                                                     layout, while the well-known fields (Policy Number, Client
 *                                                     Name …) are still picked out for audit matching /
 *                                                     autofill. Large files are sent in chunks: the first call
 *                                                     returns a batch_id which later chunks pass back.
 * PUT    /api/adviser-audit-checklist              → manual override: toggle the "audited" flag on one
 *                                                     item (admin/auditor). Not used by the checklist UI
 *                                                     anymore — audited status is now automatic (see
 *                                                     api/adviser-audits.js and reconcileAdviserAuditedStatus
 *                                                     below) — kept for edge cases / scripting.
 * DELETE /api/adviser-audit-checklist?id=N         → remove one item (admin/auditor)
 *                                                     also accepts body { ids: [N, ...] } to remove
 *                                                     several at once (used by "Delete Selected")
 *
 * Column matching works the same way as api/audit-checklist.js:
 * normalize headers (lowercase, strip
 * non-alphanumerics) and match against known aliases, so small differences
 * in how the export labeled its columns still resolve correctly.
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
  ['sales_team', ['salesteam', 'sales']],
  ['policy_team', ['policyteam', 'policyservicingteam']],
  ['policy_number', ['policynumber', 'policyno', 'policynum', 'policyref', 'policyid', 'policy']],
  ['client_name', ['clientname', 'customername', 'clientsname', 'insuredname', 'policyholder', 'client', 'customer']],
  ['type', ['type', 'transactiontype']],
  ['posted_date', ['posteddate', 'dateposted']],
  ['effective_date', ['effectivedate', 'dateeffective']],
  ['to_date', ['todate', 'enddate']],
  ['invoice_total', ['invoicetotal', 'invoiceamount', 'total']],
  ['portfolio', ['portfolio']],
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
// match as a substring against another Policy Number (risk of false positives).
const MIN_MATCH_LEN = 4;

/**
 * Cross-checks any not-yet-audited checklist item against the "AdviserAudits"
 * tab and flips it to audited with the matching audit's Date of Assessment.
 * This is what backs the checklist's "Audited" status now (no more manual
 * checkbox) — it catches items whose matching audit was saved before this
 * feature existed or through any other path, in addition to the immediate
 * mark done at audit-save time in api/adviser-audits.js.
 * Both sides are normalized (uppercase, letters/digits only) and matched as a
 * substring either way, so minor formatting differences (dashes, spacing,
 * case) don't prevent a match. Mutates and returns the same array.
 *
 * Performance note: every matched item is written in ONE batched
 * updateRows() call rather than one updateRow() per item — see the same note
 * on api/audit-checklist.js's reconcileAuditedStatus for why that matters.
 */
async function reconcileAdviserAuditedStatus(items) {
  const pending = items.filter(it => !it.audited && it.policy_number);
  if (!pending.length) return items;

  let audits;
  try {
    audits = await readTable('AdviserAudits');
  } catch (err) {
    console.error('[adviser-audit-checklist] could not read AdviserAudits for reconciliation:', err.message);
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
    const itemKey = normAlnum(item.policy_number);
    if (!itemKey || itemKey.length < MIN_MATCH_LEN) continue;
    const match = candidates.find(c => itemKey.includes(c.key) || c.key.includes(itemKey));
    if (!match) continue;
    toUpdate.push({ matchValue: item.id, updates: { audited: true, audited_date: match.date }, _item: item, _date: match.date });
  }
  if (!toUpdate.length) return items;

  try {
    await updateRows('AdviserAuditChecklist', toUpdate.map(({ matchValue, updates }) => ({ matchValue, updates })));
    for (const { _item, _date } of toUpdate) { _item.audited = true; _item.audited_date = _date; }
  } catch (err) {
    console.error('[adviser-audit-checklist] reconcile updateRows failed:', err.message);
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
  if (!auditorMayUse(session, 'adviser')) return res.status(403).json({ status: 'error', message: 'You do not have access to this form.' });
  if (!featureOk(session, res, 'submit')) return;   // the checklist belongs to the Submit Audit page

  if (req.method === 'GET') {
    try {
      let rows = await readTable('AdviserAuditChecklist', { fresh: true });
      rows = await reconcileAdviserAuditedStatus(rows);
      const sorted = rows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
      // Each upload's own column layout — the frontend uses it to build the table headers
      const usedBatchIds = new Set(sorted.map(r => String(r.batch_id || '')).filter(Boolean));
      let batches = [];
      if (usedBatchIds.size) {
        try {
          batches = (await readTable('AdviserChecklistBatches', { fresh: true }))
            .filter(b => usedBatchIds.has(String(b.id)))
            .map(({ _row, ...b }) => {
              let cols = [];
              try { cols = JSON.parse(b.columns || '[]'); } catch { cols = []; }
              return { id: String(b.id), created_at: b.created_at, source_file: b.source_file, policy_column: b.policy_column, layout: b.layout || '', columns: cols };
            });
        } catch (err) {
          console.error('[adviser-audit-checklist] could not read batches:', err.message);
        }
      }
      const items = sorted.map(({ _row, raw_data, ...r }) => {
        let values = null;
        if (raw_data) { try { values = JSON.parse(raw_data); } catch { values = null; } }
        return { ...r, values };
      });
      return res.status(200).json({ status: 'success', items, batches });
    } catch (err) {
      console.error('[GET /api/adviser-audit-checklist]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  if (req.method === 'POST') {
    const { rows, columns, policy_column, source_file, batch_id, total_rows, positional } = req.body || {};
    if (!Array.isArray(rows) || !rows.length) {
      return res.status(400).json({ status: 'error', message: 'No rows provided.' });
    }

    // Column layout of THIS file: continue an existing batch (later chunks of the same file)
    // or work it out from the first chunk.
    let batchId = batch_id ? String(batch_id) : null;
    let fileHeaders, policyHeader;
    if (batchId) {
      let batch;
      try {
        batch = (await readTable('AdviserChecklistBatches', { fresh: true })).find(b => String(b.id) === batchId);
      } catch (err) {
        return res.status(500).json({ status: 'error', message: err.message });
      }
      if (!batch) return res.status(400).json({ status: 'error', message: 'Upload batch not found — please upload the file again.' });
      try { fileHeaders = JSON.parse(batch.columns || '[]'); } catch { fileHeaders = []; }
      policyHeader = batch.policy_column;
    } else {
      fileHeaders = (Array.isArray(columns) && columns.length ? columns : Object.keys(rows[0] || {}))
        .map(c => String(c)).filter(c => c !== '');
      policyHeader = fileHeaders.includes(policy_column) ? policy_column : findHeader(fileHeaders, FIELD_MAP.find(f => f[0] === 'policy_number')[1]);
      if (!policyHeader) {
        return res.status(400).json({
          status: 'error',
          message: `Could not tell which column holds the Policy Number. Found columns: ${fileHeaders.join(', ')}`
        });
      }
    }

    // Pick out the well-known fields (used for audit matching + autofill).
    // Positional layout: the user arranged the columns so that column 1 = Policy Number,
    // 2 = Client's Name, 3 = Adviser Name (policy team), 4 = Transaction Type — use exactly those.
    // Otherwise (older uploads) guess from the header names.
    const headerMap = { policy_number: policyHeader };
    const used = new Set([policyHeader]);
    const isPositional = !!positional;
    if (isPositional) {
      [['client_name', 1], ['policy_team', 2], ['type', 3]].forEach(([field, idx]) => {
        if (fileHeaders[idx] !== undefined) { headerMap[field] = fileHeaders[idx]; used.add(fileHeaders[idx]); }
      });
    }
    for (const [field, aliases] of FIELD_MAP) {
      if (headerMap[field]) continue;
      if (isPositional && ['client_name', 'policy_team', 'type'].includes(field)) continue;
      const match = findHeader(fileHeaders, aliases, used);
      if (match) { headerMap[field] = match; used.add(match); }
    }

    const isPositionalNew = !!positional;
    if (!batchId) {
      try {
        const batch = await appendRow('AdviserChecklistBatches', {
          uploaded_by: session.username,
          source_file: String(source_file || '').slice(0, 200),
          columns: JSON.stringify(fileHeaders),
          policy_column: policyHeader,
          row_count: Number(total_rows) || rows.length,
          layout: isPositionalNew ? 'positional' : ''
        });
        batchId = String(batch.id);
      } catch (err) {
        console.error('[POST /api/adviser-audit-checklist] batch', err.message);
        return res.status(500).json({ status: 'error', message: err.message });
      }
    }

    const items = [];
    for (const row of rows) {
      const policyNumber = String(row[policyHeader] ?? '').trim();
      if (!policyNumber) continue;

      const item = {
        uploaded_by: session.username, audited: false, policy_number: policyNumber,
        batch_id: batchId,
        raw_data: packRawValues(fileHeaders.map(h => String(row[h] ?? '').trim()))
      };
      for (const [field] of FIELD_MAP) {
        if (field === 'policy_number') continue;
        const header = headerMap[field];
        item[field] = header ? String(row[header] ?? '').trim() : '';
      }
      items.push(item);
    }

    if (!items.length) {
      return res.status(400).json({ status: 'error', message: `No usable rows found — none had a value in the "${policyHeader}" column.` });
    }

    try {
      await appendRows('AdviserAuditChecklist', items);
      return res.status(200).json({ status: 'success', added: items.length, skipped: rows.length - items.length, batch_id: batchId });
    } catch (err) {
      console.error('[POST /api/adviser-audit-checklist]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  if (req.method === 'PUT') {
    const { id, audited } = req.body || {};
    if (!id) return res.status(400).json({ status: 'error', message: 'id required.' });
    try {
      const updated = await updateRow('AdviserAuditChecklist', id, { audited: !!audited });
      if (!updated) return res.status(404).json({ status: 'error', message: 'Item not found.' });
      return res.status(200).json({ status: 'success' });
    } catch (err) {
      console.error('[PUT /api/adviser-audit-checklist]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  if (req.method === 'DELETE') {
    const idsFromBody = Array.isArray(req.body?.ids) ? req.body.ids : null;
    const ids = idsFromBody || (req.query.id ? [req.query.id] : []);
    if (!ids.length) return res.status(400).json({ status: 'error', message: 'id(s) required.' });
    try {
      // One fresh read + one batched Sheets call for all ids, instead of
      // looping deleteRow() (a fresh full-table read + a write per id).
      const deleted = await deleteRows('AdviserAuditChecklist', ids);
      if (!deleted) return res.status(404).json({ status: 'error', message: 'Item(s) not found.' });
      // Best-effort: drop upload layouts that no remaining row uses any more
      try {
        const left = await readTable('AdviserAuditChecklist', { fresh: true });
        const stillUsed = new Set(left.map(r => String(r.batch_id || '')).filter(Boolean));
        const batches = await readTable('AdviserChecklistBatches', { fresh: true });
        const orphans = batches.filter(b => !stillUsed.has(String(b.id))).map(b => b.id);
        if (orphans.length) await deleteRows('AdviserChecklistBatches', orphans);
      } catch (err) {
        console.error('[adviser-audit-checklist] batch cleanup skipped:', err.message);
      }
      return res.status(200).json({ status: 'success', deleted });
    } catch (err) {
      console.error('[DELETE /api/adviser-audit-checklist]', err.message);
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  return res.status(405).json({ status: 'error', message: 'Method not allowed' });
}

export default withActivityLog('adviser-audit-checklist', handler);
