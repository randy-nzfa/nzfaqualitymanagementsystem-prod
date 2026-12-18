// GENERATED from db/schema.sql by scripts/build-schema.mjs — edit the .sql file, then run `npm run build:schema`.
export const SCHEMA_SQL = String.raw`-- ============================================================================
-- QMS database schema (Neon / PostgreSQL)
-- Safe to run more than once: every statement is IF NOT EXISTS.
-- The app runs this automatically on start-up (see api/_schema.js, which is
-- generated from this file by npm run build:schema).
-- ============================================================================

-- ── Audit records you keep ────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS psa_audits (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  policy_number text,
  program text,
  case_type text,
  policy_service_associate text,
  date_of_assessment date,
  auditor text,
  insurer text,
  adhering_to_timeframes numeric(6,2),
  communication numeric(6,2),
  accurate_data_entry numeric(6,2),
  oversight_of_process numeric(6,2),
  customer_client_outcome numeric(6,2),
  score numeric(6,2),
  comments text,
  missed_actions text,
  month_name text,
  week_of_year int,
  week_of_month int,
  year int,
  criteria_answers jsonb,
  deleted_at timestamptz,
  client_name text,
  answers jsonb,
  section_scores jsonb,
  details jsonb,
  form_version int
);
CREATE INDEX IF NOT EXISTS psa_policy_idx ON psa_audits (policy_number);
CREATE INDEX IF NOT EXISTS psa_associate_idx ON psa_audits (policy_service_associate);
CREATE INDEX IF NOT EXISTS psa_client_idx ON psa_audits (client_name);
CREATE INDEX IF NOT EXISTS psa_date_idx ON psa_audits (date_of_assessment);

CREATE TABLE IF NOT EXISTS adviser_audits (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  adviser_name text,
  policy_number text,
  date_of_assessment date,
  auditor text,
  referring_ar_validation numeric(6,2),
  commission_accuracy numeric(6,2),
  referral_notification numeric(6,2),
  score numeric(6,2),
  comments text,
  missed_actions text,
  month_name text,
  week_of_year int,
  week_of_month int,
  year int,
  deleted_at timestamptz,
  client_name text,
  transaction_type text,
  answers jsonb,
  section_scores jsonb,
  details jsonb,
  form_version int
);
CREATE INDEX IF NOT EXISTS adv_adviser_idx ON adviser_audits (adviser_name);
CREATE INDEX IF NOT EXISTS adv_policy_idx ON adviser_audits (policy_number);
CREATE INDEX IF NOT EXISTS adv_date_idx ON adviser_audits (date_of_assessment);

-- ── Accounts and settings ─────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  username text NOT NULL,
  email text,
  password_hash text,
  password_salt text,
  role text,
  status text,
  linked_name text,
  notes text,
  approved_by text,
  approved_at timestamptz,
  avatar text,
  role_ids jsonb,
  form_access jsonb,
  admin_level text,
  admin_access jsonb
);
CREATE UNIQUE INDEX IF NOT EXISTS users_username_uq ON users (lower(username));
CREATE UNIQUE INDEX IF NOT EXISTS users_email_uq ON users (lower(email))
  WHERE email IS NOT NULL AND email <> '';

CREATE TABLE IF NOT EXISTS allowed_email_domains (
  domain text PRIMARY KEY
    CHECK (domain = lower(domain) AND domain ~ '^[a-z0-9-]+(\.[a-z0-9-]+)+$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by text
);

CREATE TABLE IF NOT EXISTS roles (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz,
  name text,
  description text,
  forms jsonb,
  all_forms boolean,
  scope text,
  active boolean,
  created_by text
);

CREATE TABLE IF NOT EXISTS app_settings (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  key text NOT NULL,
  value text,
  updated_by text,
  updated_at timestamptz
);
CREATE INDEX IF NOT EXISTS app_settings_key_idx ON app_settings (key);

CREATE TABLE IF NOT EXISTS app_assets (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  key text NOT NULL,
  mime text,
  size bigint,
  updated_by text,
  upload text,
  data text
);
CREATE INDEX IF NOT EXISTS app_assets_key_idx ON app_assets (key);

-- ── Forms (Form Builder) and dropdown lists ───────────────────────────────
CREATE TABLE IF NOT EXISTS audit_forms (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz,
  name text,
  kind text,
  storage_tab text,
  status text,
  sort_order int,
  version int,
  definition jsonb,
  archived_at timestamptz,
  created_by text,
  submit_active boolean
);

-- One shared table for the records of every form built in the Form Builder
-- (replaces the old per-form "AF_..." sheet tabs).
CREATE TABLE IF NOT EXISTS form_records (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  form_id text NOT NULL REFERENCES audit_forms(id) ON DELETE CASCADE,
  date_of_assessment date,
  auditor text,
  person_name text,
  identifier text,
  score numeric(6,2),
  comments text,
  missed_actions text,
  month_name text,
  week_of_year int,
  week_of_month int,
  year int,
  details jsonb,
  answers jsonb,
  section_scores jsonb,
  form_version int,
  deleted_at timestamptz
);
CREATE INDEX IF NOT EXISTS form_records_form_idx ON form_records (form_id, date_of_assessment);
CREATE INDEX IF NOT EXISTS form_records_person_idx ON form_records (person_name);

CREATE TABLE IF NOT EXISTS reference_data (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  category text NOT NULL,
  value text NOT NULL,
  active boolean,
  color text
);
CREATE INDEX IF NOT EXISTS reference_data_cat_idx ON reference_data (category);

CREATE TABLE IF NOT EXISTS reference_lists (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  key text NOT NULL,
  name text,
  active boolean,
  created_by text
);

-- ── Disputes ──────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS disputes (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz,
  audit_type text,
  audit_id text,
  raised_by_id text,
  raised_by_name text,
  raised_by_type text,
  subject text,
  status text,
  resolved_at timestamptz,
  resolved_by text,
  system_notified boolean,
  portal_notified boolean
);
CREATE INDEX IF NOT EXISTS disputes_audit_idx ON disputes (audit_type, audit_id);
CREATE INDEX IF NOT EXISTS disputes_status_idx ON disputes (status);

CREATE TABLE IF NOT EXISTS dispute_messages (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  dispute_id text,
  sender_type text,
  sender_name text,
  message text
);
CREATE INDEX IF NOT EXISTS dispute_messages_idx ON dispute_messages (dispute_id);

CREATE TABLE IF NOT EXISTS dispute_files (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  dispute_id text,
  message_id text,
  uploaded_by text,
  uploader_type text,
  name text,
  mime text,
  size bigint
);
CREATE INDEX IF NOT EXISTS dispute_files_idx ON dispute_files (dispute_id);

CREATE TABLE IF NOT EXISTS dispute_file_data (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  file_id text,
  data text
);
CREATE INDEX IF NOT EXISTS dispute_file_data_idx ON dispute_file_data (file_id);

CREATE TABLE IF NOT EXISTS password_reset_requests (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id text,
  username text,
  display_name text,
  message text,
  status text,
  resolved_by text,
  resolved_at timestamptz
);

-- ── Logs and chatbot feedback ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS activity_log (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  user_id text,
  username text,
  role text,
  category text,
  action text,
  target text,
  detail text,
  result text,
  ip text
);
CREATE INDEX IF NOT EXISTS activity_log_created_idx ON activity_log (created_at DESC);

CREATE TABLE IF NOT EXISTS chat_feedback (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  username text,
  role text,
  rating text,
  mode text,
  question text,
  answer text,
  sources text,
  comment text
);

-- ── Audit checklists (uploaded from files) ────────────────────────────────
CREATE TABLE IF NOT EXISTS audit_checklist (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  uploaded_by text,
  audited boolean,
  assigned_to text,
  activity_name text,
  program text,
  activity_type text,
  activity_status text,
  client_id text,
  client_name text,
  mobile text,
  city text,
  lead_origin text,
  lead_gen text,
  contact_type text,
  fg_adviser text,
  contact_status text,
  lr text,
  mortgage text,
  fg text,
  kiwisaver text,
  created_by text,
  create_date text,
  due_date text,
  completed_date text,
  audited_date text,
  batch_id text,
  raw_data text
);
CREATE INDEX IF NOT EXISTS audit_checklist_batch_idx ON audit_checklist (batch_id);

CREATE TABLE IF NOT EXISTS audit_checklist_batches (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  uploaded_by text,
  source_file text,
  columns text,
  policy_column text,
  row_count int,
  program text,
  layout text
);

CREATE TABLE IF NOT EXISTS adviser_audit_checklist (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  uploaded_by text,
  audited boolean,
  audited_date text,
  sales_team text,
  policy_team text,
  policy_number text,
  client_name text,
  type text,
  posted_date text,
  effective_date text,
  to_date text,
  invoice_total text,
  portfolio text,
  batch_id text,
  raw_data text
);
CREATE INDEX IF NOT EXISTS adviser_checklist_batch_idx ON adviser_audit_checklist (batch_id);

CREATE TABLE IF NOT EXISTS adviser_checklist_batches (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  uploaded_by text,
  source_file text,
  columns text,
  policy_column text,
  row_count int,
  layout text
);

CREATE TABLE IF NOT EXISTS form_checklist (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  form_id text,
  batch_id text,
  uploaded_by text,
  audited boolean,
  audited_date text,
  item_key text,
  raw_data text
);
CREATE INDEX IF NOT EXISTS form_checklist_form_idx ON form_checklist (form_id, batch_id);

CREATE TABLE IF NOT EXISTS form_checklist_batches (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  form_id text,
  uploaded_by text,
  source_file text,
  columns text,
  slots text,
  key_column text,
  row_count int
);
`;
