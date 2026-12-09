/**
 * Work-email sign-up: the allowed email domains and the checks around them.
 *
 * An administrator decides which email domains may register (e.g. companya.com, companyb.co.nz — as many as needed).
 * At sign-up the part after the "@" must be one of them; anything else is refused. With NO domain on the list nobody
 * can sign up (registration stays closed until the administrator opens it). Matching is exact and case-insensitive:
 * mail.company.com is NOT company.com.
 *
 * The person's name is suggested from the address when it is shaped like first.last@domain — and only then, because
 * msantos@ or maria.s@ cannot give a reliable name. The person always sees it and can correct it before sending.
 */
import { dbQuery } from './_db.js';

const DOMAIN_RE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** "@Company.com " → "company.com" */
export function normalizeDomain(v) { return String(v || '').trim().toLowerCase().replace(/^@+/, ''); }
export function validDomain(d) {
  return d.length <= 100 && DOMAIN_RE.test(d) && !d.split('.').some(p => p.startsWith('-') || p.endsWith('-'));
}
export function emailDomain(email) {
  const e = String(email || '').trim();
  return e.split('@').length === 2 ? e.split('@')[1].toLowerCase() : '';
}

/** "maria.santos@x.com" → "Maria Santos". Anything not clearly first.last (or first_last / first-last) → "". */
export function nameFromEmail(email) {
  const local = String(email || '').trim().split('@')[0].split('+')[0];
  if (!/^[A-Za-z]+([._-][A-Za-z]+)+$/.test(local)) return '';
  const parts = local.split(/[._-]/);
  if (parts.length > 4 || parts.some(p => p.length < 2)) return '';
  return parts.map(p => p[0].toUpperCase() + p.slice(1).toLowerCase()).join(' ');
}

export async function listDomains() {
  const r = await dbQuery(`SELECT domain, to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS created_at, created_by FROM allowed_email_domains ORDER BY domain`);
  return r.rows.map(x => ({ domain: x.domain, created_at: x.created_at, created_by: x.created_by || '' }));
}
/** Returns false when the domain was already on the list. */
export async function addDomain(domain, by) {
  const r = await dbQuery('INSERT INTO allowed_email_domains (domain, created_by) VALUES ($1, $2) ON CONFLICT (domain) DO NOTHING', [domain, by || '']);
  return r.rowCount > 0;
}
export async function removeDomain(domain) {
  const r = await dbQuery('DELETE FROM allowed_email_domains WHERE domain = $1', [domain]);
  return r.rowCount > 0;
}

/** Is this address allowed to register?  → { ok, status, message, name } (name = the suggested complete name, or ''). */
export async function checkWorkEmail(email) {
  const e = String(email || '').trim();
  if (!e) return { ok: false, status: 400, message: 'Please enter your work email address.' };
  if (!EMAIL_RE.test(e) || e.split('@').length !== 2) return { ok: false, status: 400, message: 'Please enter a valid email address.' };
  const list = await listDomains();
  if (!list.length) return { ok: false, status: 403, message: 'Registration is not open yet. Please ask an administrator to add your company email domain.' };
  if (!list.some(d => d.domain === emailDomain(e))) return { ok: false, status: 403, message: 'That email domain is not allowed to register. Please use your work email address.' };
  return { ok: true, status: 200, message: '', name: nameFromEmail(e) };
}
