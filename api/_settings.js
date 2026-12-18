/**
 * Small admin-controlled settings, kept as key → value rows in the app_settings table (tab name AppSettings in the code).
 * Used for the dispute window (how many days after an audit a dispute may still be raised).
 */
import { readTable, appendRow, updateRow } from './_db.js';

export async function getSetting(key, fallback = '') {
  const row = (await readTable('AppSettings')).find(r => r.key === key);
  return row ? String(row.value ?? '') : fallback;
}

export async function setSetting(key, value, username) {
  const row = (await readTable('AppSettings', { fresh: true })).find(r => r.key === key);
  const fields = { value: String(value), updated_by: username || '', updated_at: new Date().toISOString() };
  if (row) return updateRow('AppSettings', row.id, fields);
  return appendRow('AppSettings', { key, ...fields });
}
