/**
 * Bootstrap Helper
 * ─────────────────
 * Called at the start of every entry-point route (login, register, etc).
 * Makes sure the database tables exist, and creates the first admin account
 * (from the FIRST_ADMIN_USERNAME / FIRST_ADMIN_PASSWORD environment variables)
 * if the Users table is empty. This is the "chicken and egg" fix: you need an
 * admin to approve sign-ups, but no admin exists yet on a fresh database.
 * That account is also the only one that may import old audit records.
 *
 * Cached per warm instance so it only does this work once in a while — not on
 * every request.
 */

import { ensureSchema, readTable, appendRow } from './_db.js';
import { hashPassword, sessionSecret } from './_auth.js';
import { ensureBuiltinForms } from './_forms.js';
import { migrateLegacyViewers } from './_roles.js';

let bootstrapped = false;
let bootstrapPromise = null;

export async function ensureBootstrap() {
  if (bootstrapped) return;
  if (bootstrapPromise) return bootstrapPromise;

  bootstrapPromise = (async () => {
    sessionSecret();   // refuse to run without a proper SESSION_SECRET (says so in the response)
    await ensureSchema();
    await ensureBuiltinForms(); // Form Builder: makes sure the PSA + Adviser forms exist as editable definitions

    const users = await readTable('Users', { fresh: true });
    if (users.length === 0) {
      const username = String(process.env.FIRST_ADMIN_USERNAME || '').trim();
      const password = process.env.FIRST_ADMIN_PASSWORD || '';
      const email = process.env.FIRST_ADMIN_EMAIL || '';
      // there is deliberately no built-in default password: without these two variables no account is created
      if (!username || password.length < 8) {
        throw new Error('Set FIRST_ADMIN_USERNAME and FIRST_ADMIN_PASSWORD (at least 8 characters) in the hosting environment variables, then redeploy.');
      }
      const { hash, salt } = hashPassword(password);

      await appendRow('Users', {
        username, email, password_hash: hash, password_salt: salt,
        role: 'admin', status: 'approved', linked_name: '',
        notes: 'Auto-created first admin account.', approved_by: 'system', approved_at: new Date().toISOString()
      });
    }

    // Viewer L2 was retired: whoever still has it becomes a role-based account with the same visibility
    try { await migrateLegacyViewers(); } catch (err) { console.error('[bootstrap] legacy viewer migration failed:', err.message); }

    bootstrapped = true;
  })();

  try {
    await bootstrapPromise;
  } finally {
    bootstrapPromise = null;
  }
}
