/**
 * Form Builder core — shared by api/forms.js, audits.js, adviser-audits.js, stats.js, reference.js, disputes.js
 * ───────────────────────────────────────────────────────────────────────────────────────────────────────────
 * An "audit form" is a JSON *definition* stored in the `AuditForms` tab:
 *
 *   {
 *     description,
 *     detailFields: [{ key, label, type, required, options?, ref?, core?, col?, removed?, autofill? }],   // autofill: false = NOT filled from the audit checklist (default: filled)
 *     personKey, identifierKey,          // which field is "the person audited" / "the reference number"
 *     sections: [{ id, title, short, icon, legacyCol?, removed?, items: [
 *                  { id, title, guide, short, mode: 'compliance'|'passfail'|'score', weight? (default 1; for 'score' it is the MAX weight, default 10), critical? (default false), legacyCol?, removed? } ] }],
 *     missedActions: { enabled, options: [] },
 *     passMark,                          // passing rate in % (1–100, default 85) — an audit passes at or above it
 *     passRequired?,                     // false = "no passing rate required": the form is scored but never PASS / FAIL. Only stored when false.
 *     commentMode?,                      // how the auditor comments: 'overall' (default — one box) | 'criteria' (a box under each
 *   }                                    //   criterion) | 'both'. Only stored when it is not 'overall'. A criterion's comment is kept
 *                                        //   in the record's `details` JSON under `_item_comments` ({ itemId: text }) — no new column.
 * A 'compliance' criterion may also carry `na: true`: the auditor is then offered Yes / N/A / No (N/A is left out of the score,
 * exactly as the engine always did). Without it the criterion is Yes / No as before.
 *
 * Two forms ship built in — 'psa' (stored in the Audits tab) and 'adviser' (AdviserAudits tab). They are seeded
 * from the rubric that used to be hard-coded in the app, can be edited like any other form, but their *core*
 * detail fields are locked because checklists, reference data and the portal's name matching
 * depend on them. Every form an admin creates gets its own tab ("AF_<name>") with the fixed layout CUSTOM_COLUMNS.
 *
 * RETIRING instead of deleting: when an admin removes a field / section / criterion that was already saved, it is
 * kept in the definition with `removed: true`. It disappears from new audits, but old records keep their answers
 * and can still be displayed, edited and exported.
 *
 * SCORING: each criterion has a WEIGHT (default 1; any number from 0 to 1000). A section = the weight of the passed
 * criteria ÷ the weight of the applicable ones (N/A ignored; a section whose applicable weight is 0 counts as 100); the
 * audit score is the plain average of the sections. With every weight at 1 this is exactly the original rubric.
 * NUMBER SCORE (mode 'score'): instead of Yes/No the auditor types a number from 0 up to the criterion's MAX WEIGHT (its
 * `weight`, set per criterion, default 10; decimals allowed). The number is the weight earned and the max weight is the
 * weight that applies, so e.g. 7 out of 10 adds 7 to the passed weight and 10 to the applicable weight of its section.
 * It mixes freely with Yes/No criteria in one section; N/A is allowed (ignored, like a compliance item). It can be CRITICAL too:
 * a critical Number-score criterion counts as failed when the auditor enters 0.
 * A criterion can be marked CRITICAL: if the auditor fails one, the audit score is forced to 0 (automatic fail).
 * Rounded to 2 decimals.
 */

import {
  readTable, appendRow, updateRow, registerDynamicSchema, ensureDynamicTabs
} from './_db.js';

export const PASS_MARK = 85;   // the default passing rate; each form can set its own (definition.passMark, 1–100)
/** The passing rate of a form definition: its own `passMark`, else the default. An audit passes at or above it. */
export function passMarkOf(def) {
  const n = Number(def && def.passMark);
  return Number.isFinite(n) && n >= 1 && n <= 100 ? n : PASS_MARK;
}
/** Does this form have a passing rate at all? `passRequired: false` means scores only — no PASS / FAIL anywhere. */
export function passRequiredOf(def) {
  return !(def && def.passRequired === false);
}
export const REF_CATEGORIES = ['associate', 'auditor', 'program', 'case_type', 'insurer', 'adviser'];
/** Keys of the lists admins created under Reference Data → Add list (they look like list_k3j9x0a1b). */
export const CUSTOM_LIST_KEY_RE = /^list_[a-z0-9]{4,24}$/;
export async function activeCustomListKeys() {
  return (await readTable('ReferenceLists')).filter(r => r.active !== false && CUSTOM_LIST_KEY_RE.test(String(r.key || ''))).map(r => r.key);
}
export const FIELD_TYPES = ['text', 'textarea', 'number', 'date', 'select', 'ref'];
export const ITEM_MODES = ['compliance', 'passfail', 'score'];
export const COMMENT_MODES = ['overall', 'criteria', 'both'];
export const ITEM_COMMENT_MAX = 1000;   // characters in one criterion's comment
/** How the auditor comments on a form: one overall box (the original behaviour), a box under each criterion, or both. */
export const commentModeOf = def => (def && COMMENT_MODES.includes(def.commentMode) ? def.commentMode : 'overall');
export const SCORE_DEFAULT_MAX = 10;   // the max weight a new Number-score criterion starts with
export const MAX_WEIGHT = 1000;
export const BUILTIN_IDS = ['psa', 'adviser'];

/** Fixed column layout of every admin-created form's tab. Detail-field values live in the `details` JSON. */
export const CUSTOM_COLUMNS = [
  'id', 'created_at', 'form_id', 'date_of_assessment', 'auditor', 'person_name', 'identifier',
  'score', 'comments', 'missed_actions', 'month_name', 'week_of_year', 'week_of_month', 'year',
  'details', 'answers', 'section_scores', 'form_version', 'deleted_at'
];

const LIMITS = {
  fields: 40, optionsPerField: 60, sections: 30, itemsPerSection: 60, activeItems: 200,
  missedOptions: 40, defChars: 45000 // kept well under the old 50,000-character limit
};

/* ── BUILT-IN DEFINITIONS ─────────────────────────────────────────────────── */

const PSA_SECTIONS = [
  {
    "id": "s1",
    "title": "Adherence to Timeframe (SLA Compliance)",
    "short": "Timeframes",
    "icon": "fa-clock",
    "legacyCol": "adhering_to_timeframes",
    "items": [
      {
        "id": "p01",
        "title": "Emails acknowledged within same business day",
        "guide": "Was the email acknowledged within the same business day? If not, was there a valid reason documented?",
        "mode": "compliance"
      },
      {
        "id": "p02",
        "title": "Unresolved referrals escalated after 2 business days",
        "guide": "Was the referral escalated after 2 business days if unresolved? Was the escalation done to the correct party?",
        "mode": "compliance"
      },
      {
        "id": "p03",
        "title": "Follow-ups performed within 2 business days of no response",
        "guide": "Was the follow-up action performed within the required timeframe? Was consistent follow-up maintained until resolution?",
        "mode": "compliance"
      },
      {
        "id": "p04",
        "title": "MTAs/Cancellations sent to client on same day of update",
        "guide": "Was the client updated on the same day of processing? Was any delay communicated or justified?",
        "mode": "compliance"
      },
      {
        "id": "p05",
        "title": "Renewal/New Business follow-ups after 5 business days of no adviser response",
        "guide": "Was follow-up completed after 5 business days of no response? Was escalation considered when necessary?",
        "mode": "compliance"
      },
      {
        "id": "p06",
        "title": "Claims history and rate increases checked prior to actioning",
        "guide": "Was the claims history and rate impact reviewed before processing? Were findings considered in the final decision?",
        "mode": "compliance"
      }
    ]
  },
  {
    "id": "s2",
    "title": "Communication Quality & Accuracy",
    "short": "Communication",
    "icon": "fa-envelope",
    "legacyCol": "communication",
    "items": [
      {
        "id": "p07",
        "title": "Correct internal and external email templates used",
        "guide": "Was the correct template used for the request type? Was the template applied correctly and completely?",
        "mode": "compliance"
      },
      {
        "id": "p08",
        "title": "No unclear acronyms used when communicating with clients",
        "guide": "Were any acronyms used that may confuse the client? Was the language client-friendly and easy to understand?",
        "mode": "compliance"
      },
      {
        "id": "p09",
        "title": "Clear next steps included; details complete and accurate",
        "guide": "Were next steps clearly stated in the email? Was the client/adviser guided on what happens next?",
        "mode": "compliance"
      },
      {
        "id": "p10",
        "title": "Emails sent to correct recipients (clients, advisers, internal teams)",
        "guide": "Were all intended recipients correctly included? Was any key stakeholder missed?",
        "mode": "compliance"
      },
      {
        "id": "p11",
        "title": "Relevant internal stakeholders properly CC'd",
        "guide": "Were relevant internal teams properly CC'd? Was CC usage appropriate and necessary?",
        "mode": "compliance"
      },
      {
        "id": "p12",
        "title": "Policy number and key identifiers included in subject line",
        "guide": "Was the policy number included in the subject line? Were key identifiers complete and accurate?",
        "mode": "compliance"
      },
      {
        "id": "p13",
        "title": "Required documents attached (Invoice, COC, Closing docs, etc.)",
        "guide": "Were all required documents attached? Were attachments correct and relevant to the request?",
        "mode": "compliance"
      }
    ]
  },
  {
    "id": "s3",
    "title": "Accurate Data Entry & System Updates",
    "short": "Data Entry",
    "icon": "fa-pen-to-square",
    "legacyCol": "accurate_data_entry",
    "items": [
      {
        "id": "p14",
        "title": "All changes updated and necessary details correctly entered across all relevant systems",
        "guide": "Were all systems updated consistently and were all required details entered into the appropriate system? Were any systems missed or outdated?",
        "mode": "compliance"
      },
      {
        "id": "p15",
        "title": "Adviser/Sales Team data mirrored correctly in renewal master sheets",
        "guide": "Does the master sheet match system records? Were discrepancies identified and corrected?",
        "mode": "compliance"
      },
      {
        "id": "p16",
        "title": "Proper notes recorded for MTAs, cancellations, renewals, and new business",
        "guide": "Are notes complete, clear, and accurate? Do notes reflect the full action taken?",
        "mode": "compliance"
      },
      {
        "id": "p17",
        "title": "Uploaded documents accurate and correctly labelled",
        "guide": "Are uploaded documents correct and relevant? Were naming conventions followed properly?",
        "mode": "compliance"
      },
      {
        "id": "p18",
        "title": "Renewal, MTA, cancellation, and new business confirmations saved and sent appropriately",
        "guide": "Was the confirmation properly saved and sent? Was it sent to the correct parties?",
        "mode": "compliance"
      },
      {
        "id": "p19",
        "title": "Correct naming conventions followed (files, PDFs, activity logs)",
        "guide": "Were naming conventions consistently applied? Are files easily traceable and standardised?",
        "mode": "compliance"
      }
    ]
  },
  {
    "id": "s4",
    "title": "Process Oversight & End-to-End Validation",
    "short": "Oversight",
    "icon": "fa-shield-halved",
    "legacyCol": "oversight_of_process",
    "items": [
      {
        "id": "p20",
        "title": "Premium calculations verified and accurate",
        "guide": "Was the premium calculation checked for accuracy? Were any discrepancies identified?",
        "mode": "compliance"
      },
      {
        "id": "p21",
        "title": "Correct quote provided to adviser/client",
        "guide": "Was the correct quote issued? Did it match client requirements and policy details?",
        "mode": "compliance"
      },
      {
        "id": "p22",
        "title": "Referral instructions followed accurately",
        "guide": "Were referral instructions correctly followed? Was any deviation justified?",
        "mode": "compliance"
      },
      {
        "id": "p23",
        "title": "Bank detail requests forwarded when required",
        "guide": "Was the request forwarded appropriately? Was the timing within SLA?",
        "mode": "compliance"
      },
      {
        "id": "p24",
        "title": "Actions align with client intent (MTA, Cancellation, Renewal, New Business, etc.)",
        "guide": "Does the action match the client's request? Were there any misinterpretations?",
        "mode": "compliance"
      },
      {
        "id": "p25",
        "title": "Refund/Offset approvals escalated to Support",
        "guide": "Was the escalation completed to the correct approvers? Was approval obtained before processing?",
        "mode": "compliance"
      }
    ]
  },
  {
    "id": "s5",
    "title": "Customer Outcome & Experience",
    "short": "Outcome",
    "icon": "fa-heart",
    "legacyCol": "customer_client_outcome",
    "items": [
      {
        "id": "p26",
        "title": "Communication clear, simple, and client-friendly",
        "guide": "Was the message easy for the client to understand? Was the tone professional and appropriate?",
        "mode": "compliance"
      },
      {
        "id": "p27",
        "title": "Errors or incorrect steps acknowledged and corrected",
        "guide": "Were issues or mistakes properly identified? Was corrective action taken promptly?",
        "mode": "compliance"
      },
      {
        "id": "p28",
        "title": "Client impact assessed (financial, timing, coverage, etc.)",
        "guide": "Was client impact assessed before the final action? Were risks or consequences considered?",
        "mode": "compliance"
      },
      {
        "id": "p29",
        "title": "Final outcome aligns with client request and expectations",
        "guide": "Did the final outcome meet client expectations? Was the request fully and correctly resolved?",
        "mode": "compliance"
      }
    ]
  }
];

export function builtinDefinition(id) {
  if (id === 'psa') {
    return {
      description: 'Policy Service Associate audit — five scored categories (Yes / No / Not applicable).',
      detailFields: [
        { key: 'policy_number', label: 'Policy Number', type: 'text', required: true, core: true, col: 'policy_number' },
        { key: 'client_name', label: "Client's Name", type: 'text', required: false, core: true, col: 'client_name' },
        { key: 'program', label: 'Program', type: 'ref', ref: 'program', required: true, core: true, col: 'program' },
        { key: 'case_type', label: 'Case Type', type: 'ref', ref: 'case_type', required: true, core: true, col: 'case_type' },
        { key: 'policy_service_associate', label: 'Policy Service Associate', type: 'ref', ref: 'associate', required: true, core: true, col: 'policy_service_associate' },
        { key: 'date_of_assessment', label: 'Date of Assessment', type: 'date', required: true, core: true, col: 'date_of_assessment' },
        { key: 'auditor', label: 'Auditor', type: 'ref', ref: 'auditor', required: true, core: true, col: 'auditor' },
        { key: 'insurer', label: 'Insurer', type: 'ref', ref: 'insurer', required: true, core: true, col: 'insurer' }
      ],
      personKey: 'policy_service_associate',
      identifierKey: 'policy_number',
      sections: JSON.parse(JSON.stringify(PSA_SECTIONS)),
      missedActions: { enabled: true, options: ['Missing CRM Note', 'Process not Followed', 'No email sent', 'Incorrect Email Sent', 'Wrong data Entry'] }
    };
  }
  if (id === 'adviser') {
    return {
      description: 'Adviser referral audit — strict pass / fail checks, no partial credit.',
      detailFields: [
        { key: 'policy_number', label: 'Policy Number', type: 'text', required: false, core: true, col: 'policy_number' },
        { key: 'client_name', label: "Client's Name", type: 'text', required: false, core: true, col: 'client_name' },
        { key: 'adviser_name', label: 'Adviser Name', type: 'ref', ref: 'adviser', required: true, core: true, col: 'adviser_name' },
        { key: 'transaction_type', label: 'Transaction Type', type: 'text', required: false, core: true, col: 'transaction_type' },
        { key: 'date_of_assessment', label: 'Date of Assessment', type: 'date', required: true, core: true, col: 'date_of_assessment' },
        { key: 'auditor', label: 'Auditor', type: 'ref', ref: 'auditor', required: true, core: true, col: 'auditor' }
      ],
      personKey: 'adviser_name',
      identifierKey: 'policy_number',
      sections: [{
        id: 's1', title: 'Referral Checks — Pass / Fail Only', short: 'Referral Checks', icon: 'fa-list-check',
        items: [
          { id: 'a1', title: 'Referring Adviser (AR) Validation', guide: 'Was the referring adviser correctly validated before processing?', short: 'Referring AR', mode: 'passfail', legacyCol: 'referring_ar_validation' },
          { id: 'a2', title: 'Commission Accuracy', guide: 'Was commission calculated and recorded accurately?', short: 'Commission', mode: 'passfail', legacyCol: 'commission_accuracy' },
          { id: 'a3', title: 'Referral Notification', guide: 'Was an email notification sent via CRM for this referral?', short: 'Referral Notify', mode: 'passfail', legacyCol: 'referral_notification' }
        ]
      }],
      missedActions: { enabled: true, options: ['Incorrect referring adviser', 'Incorrect Commission', 'No email sent via CRM'] }
    };
  }
  return null;
}

export const BUILTIN_META = {
  psa: { name: 'PSA Audit', tab: 'Audits', sort: 1 },
  adviser: { name: 'Adviser Audit', tab: 'AdviserAudits', sort: 2 }
};

/** Starting point for a brand-new form created from scratch. */
export function starterDefinition() {
  return {
    description: '',
    detailFields: [
      { key: 'date_of_assessment', label: 'Date of Assessment', type: 'date', required: true, core: true, col: 'date_of_assessment' },
      { key: 'auditor', label: 'Auditor', type: 'ref', ref: 'auditor', required: true, core: true, col: 'auditor' },
      { key: 'reference_no', label: 'Reference Number', type: 'text', required: false },
      { key: 'person_audited', label: 'Person Audited', type: 'ref', ref: 'associate', required: true }
    ],
    personKey: 'person_audited',
    identifierKey: 'reference_no',
    sections: [{
      id: 's1', title: 'Section 1', short: 'Section 1', icon: 'fa-list-check',
      items: [
        { id: 'i1', title: 'Criterion 1', guide: 'Describe what the auditor should check.', mode: 'compliance' },
        { id: 'i2', title: 'Criterion 2', guide: 'Describe what the auditor should check.', mode: 'compliance' }
      ]
    }],
    missedActions: { enabled: true, options: [] }
  };
}

/* ── SCORING ENGINE ───────────────────────────────────────────────────────────
 * NOTE: public/index.html carries a copy between the FORM-ENGINE-START / END markers.
 * tests/forms.test.mjs runs both on the same inputs, so keep the two in sync. */

export const r2 = x => Number(Number(x).toFixed(2));

export function activeSections(def) {
  return (def.sections || []).filter(s => !s.removed)
    .map(s => ({ ...s, items: (s.items || []).filter(i => !i.removed) }))
    .filter(s => s.items.length);
}

/** The weight of a criterion: a number >= 0 (1 when not set). For a Number-score criterion this is its MAX weight (10 when not set). */
export const weightOf = it => {
  const raw = it && it.weight, dflt = it && it.mode === 'score' ? SCORE_DEFAULT_MAX : 1;
  if (raw === undefined || raw === null || raw === '') return dflt;
  const w = Number(raw);
  return Number.isFinite(w) && w >= 0 ? w : dflt;
};

/** '1' = yes/pass, '0' = no/fail, 'N/A' = not applicable (not for pass/fail items). Number-score items hold the number
 *  entered ("0" ... the max weight, clamped, 2 decimals); an empty / invalid value counts as full marks, like the "yes" default. */
export function normAnswer(v, item) {
  if (item && item.mode === 'score') {
    const raw = String(v ?? '').trim();
    if (raw === 'N/A') return 'N/A';
    const max = weightOf(item), n = raw === '' ? NaN : Number(raw);
    return String(Number.isFinite(n) ? r2(Math.min(Math.max(n, 0), max)) : max);
  }
  const s = String(v ?? '1');
  if (s === 'N/A' && item.mode !== 'passfail') return 'N/A';
  return s === '0' ? '0' : '1';
}

export function scoreAnswers(def, answers) {
  const secs = activeSections(def);
  const sectionScores = {}, failures = [], criticalFailures = [];
  let total = 0;
  for (const s of secs) {
    let pass = 0, applicable = 0;
    for (const it of s.items) {
      const v = normAnswer(answers && answers[it.id], it), w = weightOf(it);
      if (it.mode === 'score') {   // Number score: the number is the weight earned, the max weight is what applies
        if (v !== 'N/A') { const got = Number(v); pass += got; applicable += w; if (got < w) failures.push(it.title); if (it.critical && got === 0) criticalFailures.push(it.title); }
        continue;
      }
      if (v === '1') { pass += w; applicable += w; }
      else if (v === '0') { applicable += w; failures.push(it.title); if (it.critical) criticalFailures.push(it.title); }
    }
    const avg = applicable > 0 ? (pass / applicable) * 100 : 100;
    sectionScores[s.id] = r2(avg);
    total += avg;
  }
  const final = secs.length ? total / secs.length : 100;
  // failing a CRITICAL criterion fails the whole audit: the score becomes 0 (the real average stays in rawScore)
  return { score: criticalFailures.length ? 0 : r2(final), rawScore: r2(final), sectionScores, failures, criticalFailures };
}

/* ── DEFINITION VALIDATION ────────────────────────────────────────────────── */

const KEY_RE = /^[a-z][a-z0-9_]{0,39}$/;
const ID_RE = /^[A-Za-z0-9_-]{1,40}$/;
const ICON_RE = /^fa-[a-z0-9-]{2,40}$/;
const str = (v, max) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const bool = v => v === true || v === 'true';

/** `<base>_<4 random chars>` style stable key used when a field is created from a label. */
export function keyFromLabel(label, taken = []) {
  let base = String(label || 'field').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 28);
  if (!/^[a-z]/.test(base)) base = 'f_' + base;
  let key = base, n = 2;
  while (taken.includes(key)) key = `${base.slice(0, 34)}_${n++}`;
  return key;
}

/**
 * Cleans an admin-submitted definition. `base` is the stored definition (for edits) — it supplies the locked core
 * fields and the retired items. Returns { definition } or { error }.
 */
export function sanitizeDefinition(input, { base = null, builtinId = null, retire = true, customLists = [] } = {}) {
  if (!input || typeof input !== 'object') return { error: 'Form definition is missing.' };
  const builtin = builtinId ? builtinDefinition(builtinId) : null;
  const baseDef = base || builtin;

  /* ── detail fields ── */
  const inFields = Array.isArray(input.detailFields) ? input.detailFields : [];
  if (inFields.length > LIMITS.fields) return { error: `A form can have at most ${LIMITS.fields} detail fields.` };

  const coreFields = baseDef ? (baseDef.detailFields || []).filter(f => f.core).map(f => ({ ...f })) : [];
  const coreKeys = new Set(coreFields.map(f => f.key));
  const seen = new Set(coreKeys);
  const extras = [];
  for (const raw of inFields) {
    if (!raw || typeof raw !== 'object') continue;
    const key = String(raw.key || '');
    if (coreKeys.has(key)) {
      // key, label, type and storage column stay locked (taken from the stored definition) — but a reference-list
      // field may be pointed at any list the admin chooses
      const cf = coreFields.find(c => c.key === key);
      if (cf && cf.type === 'ref' && raw.ref !== undefined && raw.ref !== cf.ref) {
        if (!REF_CATEGORIES.includes(raw.ref) && !customLists.includes(raw.ref)) return { error: `Field \"${cf.label}\" must point to one of the reference lists.` };
        cf.ref = raw.ref;
      }
      continue;
    }
    if (!KEY_RE.test(key)) return { error: `Invalid field key "${key}".` };
    if (seen.has(key)) return { error: `Two fields share the key "${key}".` };
    seen.add(key);
    const label = str(raw.label, 80);
    if (!label) return { error: 'Every field needs a label.' };
    const type = String(raw.type || 'text');
    if (!FIELD_TYPES.includes(type)) return { error: `Unknown field type "${type}" on "${label}".` };
    const f = { key, label, type, required: bool(raw.required) };
    if (raw.autofill === false) f.autofill = false;   // only stored when switched off — every older form keeps filling all its fields
    if (type === 'select') {
      const opts = [...new Set((Array.isArray(raw.options) ? raw.options : []).map(o => str(o, 100)).filter(Boolean))];
      if (opts.length > LIMITS.optionsPerField) return { error: `"${label}" has too many options (max ${LIMITS.optionsPerField}).` };
      if (!opts.length && !bool(raw.removed)) return { error: `Dropdown field "${label}" needs at least one option.` };
      f.options = opts;
    }
    if (type === 'ref') {
      if (!REF_CATEGORIES.includes(raw.ref) && !customLists.includes(raw.ref)) return { error: `Field "${label}" must point to one of the reference lists.` };
      f.ref = raw.ref;
    }
    if (bool(raw.removed)) f.removed = true;
    extras.push(f);
  }
  // Fields that existed before but were left out are retired (hidden, data kept), never silently dropped
  if (baseDef && retire) {
    for (const bf of baseDef.detailFields || []) {
      if (bf.core || seen.has(bf.key)) continue;
      extras.push({ ...bf, removed: true });
      seen.add(bf.key);
    }
  }
  const detailFields = [...coreFields, ...extras];

  const liveKeys = new Set(detailFields.filter(f => !f.removed).map(f => f.key));
  const typeOf = k => (detailFields.find(f => f.key === k) || {}).type;
  let personKey = '', identifierKey = '';
  if (builtin) { personKey = builtin.personKey; identifierKey = builtin.identifierKey; }
  else {
    personKey = String(input.personKey || ''); identifierKey = String(input.identifierKey || '');
    if (personKey && !liveKeys.has(personKey)) return { error: 'The "person audited" field must be one of the form\'s fields.' };
    if (personKey && !['text', 'ref', 'select'].includes(typeOf(personKey))) return { error: 'The "person audited" field must be a text, dropdown or reference-list field.' };
    if (identifierKey && !liveKeys.has(identifierKey)) return { error: 'The "reference number" field must be one of the form\'s fields.' };
    if (personKey && personKey === identifierKey) return { error: 'The person and the reference number must be different fields.' };
  }

  /* ── sections & criteria ── */
  const inSections = Array.isArray(input.sections) ? input.sections : [];
  if (inSections.length > LIMITS.sections) return { error: `A form can have at most ${LIMITS.sections} sections.` };
  const baseSecById = new Map(((baseDef && baseDef.sections) || []).map(s => [s.id, s]));
  const baseItemById = new Map();
  for (const s of (baseDef && baseDef.sections) || []) for (const it of s.items || []) baseItemById.set(it.id, it);

  const usedIds = new Set();
  const sections = [];
  for (const raw of inSections) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '');
    if (!ID_RE.test(id)) return { error: 'A section has an invalid id.' };
    if (usedIds.has(id)) return { error: `Duplicate section id "${id}".` };
    usedIds.add(id);
    const title = str(raw.title, 120);
    if (!title) return { error: 'Every section needs a title.' };
    const bs = baseSecById.get(id);
    const sec = { id, title, short: str(raw.short, 30) || title.slice(0, 30), icon: ICON_RE.test(String(raw.icon || '')) ? raw.icon : 'fa-list-check', items: [] };
    if (bs && bs.legacyCol) sec.legacyCol = bs.legacyCol;
    // A section retired by an earlier save comes back from the browser still flagged `removed`: keep it retired (like fields do)
    if (bool(raw.removed)) sec.removed = true;
    const inItems = Array.isArray(raw.items) ? raw.items : [];
    if (inItems.length > LIMITS.itemsPerSection) return { error: `Section "${title}" has too many criteria (max ${LIMITS.itemsPerSection}).` };
    for (const ri of inItems) {
      if (!ri || typeof ri !== 'object') continue;
      const iid = String(ri.id || '');
      if (!ID_RE.test(iid)) return { error: `A criterion in "${title}" has an invalid id.` };
      if (usedIds.has(iid)) return { error: `Duplicate criterion id "${iid}".` };
      usedIds.add(iid);
      const ititle = str(ri.title, 250);
      if (!ititle) return { error: `A criterion in "${title}" has no text.` };
      const bi = baseItemById.get(iid);
      const item = {
        id: iid, title: ititle, guide: str(ri.guide, 500), short: str(ri.short, 30) || ititle.slice(0, 30),
        mode: ITEM_MODES.includes(ri.mode) ? ri.mode : 'compliance'
      };
      if (item.mode === 'compliance' && bool(ri.na)) item.na = true;   // offer Yes / N/A / No on the audit form
      // weight: how much this criterion counts inside its section (blank = 1). Only stored when it is not the default.
      if (item.mode === 'score') {
        // Number score: the weight is the MAX the auditor can enter - always stored, must be above 0
        const mRaw = ri.weight === undefined || ri.weight === null || ri.weight === '' ? SCORE_DEFAULT_MAX : Number(ri.weight);
        if (!Number.isFinite(mRaw) || mRaw <= 0 || mRaw > MAX_WEIGHT) return { error: `The max weight of "${ititle.slice(0, 60)}" must be a number above 0 and up to ${MAX_WEIGHT}.` };
        item.weight = r2(mRaw);
        if (bool(ri.critical)) item.critical = true;
      } else {
        const wRaw = ri.weight === undefined || ri.weight === null || ri.weight === '' ? 1 : Number(ri.weight);
        if (!Number.isFinite(wRaw) || wRaw < 0 || wRaw > MAX_WEIGHT) return { error: `The weight of "${ititle.slice(0, 60)}" must be a number from 0 to ${MAX_WEIGHT}.` };
        if (r2(wRaw) !== 1) item.weight = r2(wRaw);
        if (bool(ri.critical)) item.critical = true;
      }
      if (bi && bi.legacyCol) item.legacyCol = bi.legacyCol;
      if (sec.removed || bool(ri.removed)) item.removed = true;   // same for a retired criterion: it must not be revived by the next save
      sec.items.push(item);
    }
    sections.push(sec);
  }
  // Retire what was left out
  for (const [sid, bs] of retire ? baseSecById : []) {
    if (!usedIds.has(sid)) {
      sections.push({ ...bs, removed: true, items: (bs.items || []).map(i => ({ ...i, removed: true })) });
      usedIds.add(sid);
      for (const i of bs.items || []) usedIds.add(i.id);
    }
  }
  for (const [iid, bi] of retire ? baseItemById : []) {
    if (usedIds.has(iid)) continue;
    // Its section still exists: keep the retired item inside it
    const home = [...baseSecById.values()].find(s => (s.items || []).some(i => i.id === iid));
    const target = home && sections.find(s => s.id === home.id);
    if (target) { target.items.push({ ...bi, removed: true }); usedIds.add(iid); }
  }
  const activeItems = sections.filter(s => !s.removed).reduce((n, s) => n + s.items.filter(i => !i.removed).length, 0);
  if (activeItems < 1) return { error: 'A form needs at least one scored criterion.' };
  if (activeItems > LIMITS.activeItems) return { error: `A form can have at most ${LIMITS.activeItems} criteria.` };

  /* ── missed actions ── */
  const ma = input.missedActions || {};
  const options = [...new Set((Array.isArray(ma.options) ? ma.options : []).map(o => str(o, 80)).filter(Boolean))];
  if (options.some(o => o.includes('|'))) return { error: 'Missed-action options cannot contain the "|" character.' };
  if (options.some(o => o.toLowerCase() === 'none')) return { error: '"None" is added automatically — remove it from the missed-action options.' };
  if (options.length > LIMITS.missedOptions) return { error: `At most ${LIMITS.missedOptions} missed-action options.` };

  /* ── passing rate (per form) ── */
  let passMark = passMarkOf(baseDef);
  if (input.passMark !== undefined && input.passMark !== null && input.passMark !== '') {
    const n = Number(input.passMark);
    if (!Number.isFinite(n) || n < 1 || n > 100) return { error: 'The passing rate must be a number from 1 to 100.' };
    passMark = Math.round(n * 100) / 100;
  }
  // "No passing rate required": the browser sends passRequired:false; anything else (or nothing at all) keeps what the form had
  let passRequired = passRequiredOf(baseDef);
  if (input.passRequired !== undefined && input.passRequired !== null && input.passRequired !== '') passRequired = !(input.passRequired === false || input.passRequired === 'false');

  /* ── how comments are written (per form) ── */
  let commentMode = commentModeOf(baseDef);
  if (input.commentMode !== undefined && input.commentMode !== null && input.commentMode !== '') {
    if (!COMMENT_MODES.includes(input.commentMode)) return { error: 'The comment option must be overall, criteria or both.' };
    commentMode = input.commentMode;
  }

  const definition = {
    description: str(input.description, 300), passMark, detailFields, personKey, identifierKey, sections,
    missedActions: { enabled: ma.enabled === undefined ? true : bool(ma.enabled), options }
  };
  if (!passRequired) definition.passRequired = false;   // only stored when switched off, so every existing form stays byte-for-byte the same
  if (commentMode !== 'overall') definition.commentMode = commentMode;   // the default is not stored, so existing forms stay byte-for-byte the same
  if (JSON.stringify(definition).length > LIMITS.defChars) return { error: 'This form is too large to save. Remove some criteria or shorten their text.' };
  return { definition };
}

export function validName(name) {
  const n = str(name, 60);
  if (n.length < 2) return { error: 'Give the form a name (at least 2 characters).' };
  return { name: n };
}

/** Storage name for a new form (rows of form_records are tagged with it): AF_<letters/digits/underscores>, unique (case-insensitive). */
export function tabNameFor(name, takenTabs = []) {
  const slug = String(name).normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'Form';
  const taken = new Set(takenTabs.map(t => t.toLowerCase()));
  let tab = `AF_${slug}`, n = 2;
  while (taken.has(tab.toLowerCase())) tab = `AF_${slug}_${n++}`;
  return tab;
}

export function newFormId() {
  return 'f' + Date.now().toString(36) + Math.floor(Math.random() * 1296).toString(36).padStart(2, '0');
}

/** A copy of any form's definition usable as the starting point of a NEW custom form. */
export function duplicateDefinition(src, srcId) {
  const d = JSON.parse(JSON.stringify(src));
  // Built-in "core" detail fields become ordinary fields (date + auditor stay locked, like every custom form)
  d.detailFields = (d.detailFields || []).filter(f => !f.removed).map(f => {
    const keep = f.key === 'date_of_assessment' || f.key === 'auditor';
    const out = { key: f.key, label: f.label, type: f.type, required: !!f.required };
    if (f.options) out.options = f.options;
    if (f.ref) out.ref = f.ref;
    if (f.autofill === false) out.autofill = false;
    if (keep) { out.core = true; out.col = f.key; out.required = true; }
    return out;
  });
  d.sections = (d.sections || []).filter(s => !s.removed).map(s => ({
    id: s.id, title: s.title, short: s.short, icon: s.icon,
    items: (s.items || []).filter(i => !i.removed).map(i => ({ id: i.id, title: i.title, guide: i.guide, short: i.short, mode: i.mode, ...(i.na ? { na: true } : {}) }))
  }));
  d.missedActions = d.missedActions || { enabled: true, options: [] };
  return d;
}

/**
 * Checklist auto-fill slots of a form: its live detail fields in form order, except the date and the auditor
 * (those are filled by the person doing the audit) and any field the admin switched off with `autofill: false`
 * in Form Builder. Position 1 of an uploaded checklist fills slot 1, and so on.
 */
export function checklistSlots(def) {
  return (def.detailFields || []).filter(f => !f.removed && f.autofill !== false && f.key !== 'date_of_assessment' && f.key !== 'auditor');
}

/* ── LOADING FORMS ────────────────────────────────────────────────────────── */

function parseFormRow(r) {
  let definition;
  try { definition = JSON.parse(r.definition); } catch { console.error('[forms] bad definition JSON for form', r.id); return null; }
  if (!definition || typeof definition !== 'object') return null;
  return {
    id: r.id, name: r.name, kind: r.kind === 'builtin' ? 'builtin' : 'custom', status: r.status === 'archived' ? 'archived' : 'active',
    active: String(r.submit_active ?? '').toUpperCase() !== 'FALSE',   // false = hidden from Submit Audit (history stays visible)
    storage_tab: r.storage_tab, sort_order: Number(r.sort_order) || 0, version: Number(r.version) || 1,
    created_at: r.created_at, updated_at: r.updated_at, archived_at: r.archived_at, created_by: r.created_by,
    definition
  };
}

/**
 * Reads every form (cached ~15 s like all reads), registers the custom tabs with the data layer and makes sure
 * they exist. Every API route that touches a custom form's records calls this first.
 */
export async function loadForms({ fresh = false } = {}) {
  const rows = await readTable('AuditForms', { fresh });
  const seen = new Set();
  const forms = [];
  for (const r of rows) {
    if (seen.has(r.id)) continue; // a double-seed race can leave a duplicate row — first one wins
    seen.add(r.id);
    const f = parseFormRow(r);
    if (f) forms.push(f);
  }
  forms.sort((a, b) => a.sort_order - b.sort_order || String(a.created_at).localeCompare(String(b.created_at)));
  const tabs = {};
  for (const f of forms) if (f.kind === 'custom' && f.storage_tab) { registerDynamicSchema(f.storage_tab, CUSTOM_COLUMNS); tabs[f.storage_tab] = CUSTOM_COLUMNS; }
  if (Object.keys(tabs).length) await ensureDynamicTabs(tabs);
  return forms;
}

export async function getForm(id, { includeArchived = false, fresh = false } = {}) {
  const forms = await loadForms({ fresh });
  const f = forms.find(x => String(x.id) === String(id));
  if (!f) return null;
  if (f.status === 'archived' && !includeArchived) return null;
  return f;
}

/** Writes the two built-in forms the first time the app runs. Never overwrites an existing row. */
export async function ensureBuiltinForms() {
  const rows = await readTable('AuditForms', { fresh: true });
  const have = new Set(rows.map(r => r.id));
  for (const id of BUILTIN_IDS) {
    if (have.has(id)) continue;
    const meta = BUILTIN_META[id];
    const now = new Date().toISOString();
    await appendRow('AuditForms', {
      id, created_at: now, updated_at: now, name: meta.name, kind: 'builtin', storage_tab: meta.tab,
      status: 'active', sort_order: meta.sort, version: 1, definition: JSON.stringify(builtinDefinition(id)), created_by: 'system'
    });
  }
}

/** Used by the PSA / Adviser write routes: false only when an admin has deleted (archived) that built-in form. */
export async function isFormActive(id) {
  try {
    const row = (await readTable('AuditForms')).find(r => r.id === id);
    return !row || row.status !== 'archived';
  } catch { return true; } // never block saving because of a database hiccup
}

/**
 * Can NEW audits be submitted on this form? 'ok' | 'archived' (deleted by an admin) | 'inactive' (admin switched it off).
 * Editing audits that already exist is never blocked by this. Never blocks because of a database hiccup.
 */
export async function formAvailability(id) {
  try {
    const row = (await readTable('AuditForms')).find(r => String(r.id) === String(id));
    if (!row) return 'ok';
    if (row.status === 'archived') return 'archived';
    return String(row.submit_active ?? '').toUpperCase() === 'FALSE' ? 'inactive' : 'ok';
  } catch { return 'ok'; }
}
export const INACTIVE_MESSAGE = name => `The "${name}" form is not active, so new audits cannot be submitted on it. An administrator can switch it on in Form Builder.`;

/* ── ROW HELPERS ──────────────────────────────────────────────────────────── */

export function parseJson(s, fallback) {
  if (s === undefined || s === null || s === '') return fallback;
  if (typeof s === 'object') return s;
  try { const v = JSON.parse(s); return v ?? fallback; } catch { return fallback; }
}

/** Order of the 29 PSA criteria as the original app stored them in `criteria_answers`. */
const PSA_LEGACY_ORDER = PSA_SECTIONS.flatMap(s => s.items.map(i => i.id));

/** itemId → '1' | '0' | 'N/A' for a stored row, falling back to the pre-Form-Builder columns for old PSA/Adviser records. */
export function rowAnswers(form, row) {
  const stored = parseJson(row.answers, null);
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) return stored;
  const out = {};
  if (form.id === 'psa') {
    const arr = parseJson(row.criteria_answers, null);
    if (Array.isArray(arr) && arr.length === PSA_LEGACY_ORDER.length) arr.forEach((v, i) => { out[PSA_LEGACY_ORDER[i]] = String(v); });
  } else if (form.id === 'adviser') {
    for (const s of form.definition.sections || []) for (const it of s.items || []) {
      if (it.legacyCol && row[it.legacyCol] !== '' && row[it.legacyCol] !== undefined) out[it.id] = it.mode === 'score' ? String(r2(Number(row[it.legacyCol]) / 100 * weightOf(it))) : (Number(row[it.legacyCol]) === 0 ? '0' : '1');
    }
  }
  return out;
}

export function rowSectionScores(form, row) {
  const stored = parseJson(row.section_scores, null);
  if (stored && typeof stored === 'object' && !Array.isArray(stored)) return stored;
  const out = {};
  for (const s of form.definition.sections || []) {
    if (s.legacyCol && row[s.legacyCol] !== '' && row[s.legacyCol] !== undefined) out[s.id] = Number(row[s.legacyCol]);
  }
  return out;
}

/**
 * Average per criterion (forms with ONE section — the Adviser style) or per section (several sections — the PSA
 * style), over the given rows. Powers the dashboard's criteria cards for every form.
 */
export function criteriaBreakdown(form, rows) {
  const secs = activeSections(form.definition);
  const round = n => Math.round(n * 1e6) / 1e6;
  if (secs.length === 1) {
    const list = secs[0].items.map(it => ({ id: it.id, label: it.short || it.title, sum: 0, count: 0, score: it.mode === 'score' ? weightOf(it) : 0 }));
    for (const r of rows) {
      const ans = rowAnswers(form, r);
      for (const e of list) {
        const v = ans[e.id];
        if (e.score) { if (v !== undefined && v !== 'N/A' && v !== '' && !isNaN(Number(v))) { e.sum += Math.min(Number(v) / e.score, 1) * 100; e.count++; } }   // Number score: % of its max
        else if (v === '1') { e.sum += 100; e.count++; } else if (v === '0') e.count++;
      }
    }
    return { mode: 'item', list: list.map(e => ({ id: e.id, label: e.label, avg: e.count ? round(e.sum / e.count) : 0, count: e.count })) };
  }
  const list = secs.map(s => ({ id: s.id, label: s.short || s.title, sum: 0, count: 0 }));
  for (const r of rows) {
    const ss = rowSectionScores(form, r);
    for (const e of list) if (ss[e.id] !== undefined && ss[e.id] !== '' && !isNaN(Number(ss[e.id]))) { e.sum += Number(ss[e.id]); e.count++; }
  }
  return { mode: 'section', list: list.map(e => ({ id: e.id, label: e.label, avg: e.count ? round(e.sum / e.count) : 0, count: e.count })) };
}

/**
 * Average result of EVERY criterion (over all sections), over the given rows — the Dashboard's "Criteria" data.
 * (criteriaBreakdown() gives one average per section for a form with several sections.) Same rules as there:
 * Yes / Pass = 100, No / Fail = 0, N/A is left out, a number score counts as its share of the max weight.
 */
export function itemAverages(form, rows) {
  const list = [];
  for (const s of activeSections(form.definition)) for (const it of s.items) list.push({ id: it.id, label: it.short || it.title, score: it.mode === 'score' ? weightOf(it) : 0, sum: 0, count: 0 });
  for (const r of rows) {
    const ans = rowAnswers(form, r);
    for (const e of list) {
      const v = ans[e.id];
      if (e.score) { if (v !== undefined && v !== 'N/A' && v !== '' && !isNaN(Number(v))) { e.sum += Math.min(Number(v) / e.score, 1) * 100; e.count++; } }
      else if (v === '1') { e.sum += 100; e.count++; } else if (v === '0') e.count++;
    }
  }
  const round = n => Math.round(n * 1e6) / 1e6;
  return list.map(e => ({ id: e.id, label: e.label, avg: e.count ? round(e.sum / e.count) : 0, count: e.count }));
}

/**
 * The fields of a form that sort its audits into a handful of groups — drop-downs and reference lists such as Program,
 * Case Type, Insurer or Auditor, plus any drop-down an admin added in the Form Builder. The person audited and the date
 * are not included (the person has its own "By person" data; a date is not a category).
 */
export function categoricalFields(def) {
  return (def.detailFields || []).filter(f => !f.removed && (f.type === 'select' || f.type === 'ref') && f.key !== def.personKey && f.key !== 'date_of_assessment');
}

/** Value of one of the form's detail fields on a stored row. */
export function fieldValue(form, field, row) {
  if (field.col) return row[field.col] ?? '';
  const details = parseJson(row.details, {});
  return details[field.key] ?? '';
}

/** Shape sent to the browser for a record of an admin-created form. */
export function customRecordShape(form, r) {
  return {
    id: r.id, created_at: r.created_at, Form_Id: form.id,
    Date_of_Assessment: r.date_of_assessment, Auditor: r.auditor,
    Person: r.person_name || '', Identifier: r.identifier || '',
    Score: Number(r.score), Comments: r.comments, Missed_Actions: r.missed_actions,
    Details: parseJson(r.details, {}), Answers: rowAnswers(form, r), Section_Scores: rowSectionScores(form, r),
    Form_Version: Number(r.form_version) || 1
  };
}

/** Browser shape for forms: definition + meta (storage tab is admin-only detail). */
export function publicForm(f, { admin = false } = {}) {
  const out = {
    id: f.id, name: f.name, kind: f.kind, status: f.status, active: f.active !== false, sort_order: f.sort_order, version: f.version,
    updated_at: f.updated_at, definition: f.definition
  };
  if (admin) { out.storage_tab = f.storage_tab; out.created_at = f.created_at; out.archived_at = f.archived_at; }
  return out;
}

const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
export function computeDateFields(dateStr) {
  const d = new Date(dateStr);
  const year = d.getFullYear();
  const monthName = MONTH_NAMES[d.getMonth()];
  const startOfYear = new Date(year, 0, 1);
  const dayOfYear = Math.floor((d - startOfYear) / 86400000);
  const weekOfYear = Math.ceil((dayOfYear + startOfYear.getDay() + 1) / 7);
  const firstOfMonth = new Date(year, d.getMonth(), 1);
  const weekOfMonth = Math.ceil((d.getDate() + firstOfMonth.getDay()) / 7);
  return { year, monthName, weekOfYear, weekOfMonth };
}

/**
 * Checks a missed-actions string ("A | B" or "None") against the form's options.
 * Tags that were already on the stored record are tolerated, so editing an old record never fails because an
 * option has since been removed from the form.
 */
export function validateMissed(form, value, existingValue = '') {
  const tags = String(value || 'None').split('|').map(t => t.trim()).filter(Boolean);
  if (!tags.length) return null;
  const allowed = new Set(['None', ...((form.definition.missedActions || {}).options || [])]);
  const old = new Set(String(existingValue || '').split('|').map(t => t.trim()).filter(Boolean));
  if (tags.some(t => !allowed.has(t) && !old.has(t))) return 'Invalid missed action tag.';
  if (tags.length > 1 && tags.includes('None')) return 'Invalid missed action tag.';
  return null;
}

/* ── SHARED RECORD VALIDATION (custom forms + the PSA / Adviser routes) ──────── */

const cleanStr = v => (v === null || v === undefined ? '' : String(v).trim());

/** Returns an error message for a detail-field value, or null when it is fine (empty values pass unless required). */
export function checkFieldValue(f, raw) {
  const v = cleanStr(raw);
  if (f.required && v === '') return `${f.label} is required.`;
  if (v === '') return null;
  if (f.type === 'number' && !Number.isFinite(Number(v))) return `${f.label} must be a number.`;
  if (f.type === 'date' && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(new Date(v)))) return `${f.label} must be a valid date.`;
  const max = f.type === 'textarea' ? 2000 : f.type === 'text' ? 300 : 200;
  if (v.length > max) return `${f.label} is too long (max ${max} characters).`;
  return null;
}

/**
 * Merges the answers sent by the browser over the stored ones. Answers for retired criteria are kept, answers that
 * were not sent fall back to the stored value (or the default "yes"). Returns { answers } or { error }.
 */
export function mergeAnswers(def, given, stored = {}) {
  const answers = { ...stored };
  const src = given && typeof given === 'object' ? given : {};
  for (const s of activeSections(def)) for (const it of s.items) {
    if (src[it.id] === undefined) { answers[it.id] = normAnswer(answers[it.id], it); continue; }
    const v = String(src[it.id]).trim();
    if (it.mode === 'score') {
      const max = weightOf(it), n = Number(v);
      if (v !== 'N/A' && (v === '' || !Number.isFinite(n) || n < 0 || n > max)) return { error: `"${it.title}" must be a number from 0 to ${max}.` };
      answers[it.id] = v === 'N/A' ? 'N/A' : String(r2(n));
      continue;
    }
    if (!['1', '0', 'N/A'].includes(v)) return { error: 'Invalid answer value.' };
    if (v === 'N/A' && it.mode === 'passfail') return { error: `"${it.title}" is pass / fail only.` };
    answers[it.id] = v;
  }
  return { answers };
}

/**
 * Per-criterion comments. `given` is { criterionId: text } from the browser (undefined = not sent, so the stored comments
 * stay as they are); only live criteria of the form can be written, comments of retired criteria are kept, and an empty text
 * removes that criterion's comment. Returns { comments } (only non-empty texts) or { error }.
 */
export function mergeItemComments(def, given, stored) {
  const out = {};
  const old = stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  for (const [k, v] of Object.entries(old)) if (typeof v === 'string' && v.trim()) out[k] = v;
  if (given === undefined || given === null) return { comments: out };
  if (typeof given !== 'object' || Array.isArray(given)) return { error: 'Invalid criterion comments.' };
  for (const s of activeSections(def)) for (const it of s.items) {
    if (!Object.prototype.hasOwnProperty.call(given, it.id)) continue;
    const v = cleanStr(given[it.id]);
    if (v.length > ITEM_COMMENT_MAX) return { error: `The comment on \"${it.title.slice(0, 60)}\" cannot exceed ${ITEM_COMMENT_MAX} characters.` };
    if (v) out[it.id] = v; else delete out[it.id];
  }
  return { comments: out };
}

/**
 * For the built-in PSA / Adviser routes when the browser sends Form-Builder data (`answers`, `fields`):
 * validates the admin-added extra fields and the answers, recomputes the score, and returns everything that must
 * be written — including the legacy per-category / per-criterion columns the older dashboards and chatbot read.
 */
export function buildBuiltinExtras(form, body, existing) {
  const def = form.definition;
  const incoming = body.fields && typeof body.fields === 'object' ? body.fields : {};
  const details = existing ? parseJson(existing.details, {}) : {};
  for (const f of def.detailFields.filter(x => !x.removed && !x.core)) {
    const err = checkFieldValue(f, incoming[f.key]);
    if (err) return { error: err };
    details[f.key] = cleanStr(incoming[f.key]);
  }
  const ic = mergeItemComments(def, body.itemComments, details._item_comments);
  if (ic.error) return { error: ic.error };
  if (Object.keys(ic.comments).length) details._item_comments = ic.comments; else delete details._item_comments;

  const merged = mergeAnswers(def, body.answers, existing ? rowAnswers(form, existing) : {});
  if (merged.error) return { error: merged.error };
  const { score, sectionScores } = scoreAnswers(def, merged.answers);

  const legacy = {};
  for (const s of def.sections || []) {
    if (s.legacyCol) legacy[s.legacyCol] = !s.removed && sectionScores[s.id] !== undefined ? sectionScores[s.id] : '';
    for (const it of s.items || []) {
      if (it.legacyCol) legacy[it.legacyCol] = (s.removed || it.removed) ? '' : it.mode === 'score' ? (normAnswer(merged.answers[it.id], it) === 'N/A' ? 100 : r2(Number(normAnswer(merged.answers[it.id], it)) / weightOf(it) * 100)) : (normAnswer(merged.answers[it.id], it) === '0' ? 0 : 100);
    }
  }

  let missed = 'None';
  if ((def.missedActions || {}).enabled !== false) {
    const bad = validateMissed(form, body.missedActions, existing && existing.missed_actions);
    if (bad) return { error: bad };
    missed = cleanStr(body.missedActions) || 'None';
  }
  return { score, sectionScores, answers: merged.answers, details, legacy, missed };
}
