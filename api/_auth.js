/**
 * Core Authentication Utilities — Hub v4
 * ────────────────────────────────────────
 * Same PBKDF2 + HMAC-signed token approach as the original two apps, now
 * unified over one `Users` sheet/tab that holds every account type:
 *
 *   role='admin'   → full access (was System's admin)
 *   role='auditor' → submit/edit audits, disputes inbox (was System's auditor)
 *   role='psa'     → personal portal, own PSA audit results (was Portal's psa)
 *   role='adviser' → personal portal, own adviser audit results (was Portal's adviser)
 *   role='viewer_l1' → agent level: sees ONLY the PSA / Adviser audits whose name
 *                      matches the account's complete name (stored in linked_name)
 *   role='member'  → no built-in access of its own: what the account may view comes ONLY from the
 *                      custom roles an admin created and assigned (Users.role_ids, see api/_roles.js).
 *                      A role covers chosen forms and is either "all records" or "own records only".
 *                      (The retired Viewer L2 / plain 'viewer' accounts are migrated to a role by api/_roles.js.)
 *   role='pending' → registered, awaiting admin approval
 *
 * `status` is 'pending' | 'approved' | 'revoked' for all account types.
 */

import crypto from 'crypto';
import { readTable } from './_db.js';
import { isSubAdmin, adminCan } from './_admin.js';

/**
 * The key that signs sign-in tokens. There is deliberately NO built-in fallback: a secret written in the source code would let
 * anybody who has read it forge a login for any account. Without a proper SESSION_SECRET (16+ characters) the app refuses to run.
 */
export function sessionSecret() {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 16 || /^(change-this|fallback|secret$|test-secret$)/i.test(s) && process.env.NODE_ENV === 'production') {
    throw new Error('Set SESSION_SECRET to a long random string (at least 16 characters, e.g. from "openssl rand -hex 32") in the hosting environment variables, then redeploy.');
  }
  return s;
}
const TOKEN_TTL_MS = 8 * 60 * 60 * 1000; // 8 hours

export const INTERNAL_ROLES = ['admin', 'auditor'];
export const PORTAL_ROLES = ['psa', 'adviser', 'viewer_l1', 'member'];
export const ALL_ROLES = ['pending', 'viewer_l1', 'member', 'auditor', 'admin', 'psa', 'adviser'];

/** Built-in roles that read the full (unscoped) audit lists and dashboards of every form.
 *  Everyone else is decided per form by accessFor() in api/_roles.js. */
export const FULL_READ_ROLES = ['admin', 'auditor'];

/**
 * Normalises a person's name for comparison: case-insensitive, trims, collapses
 * repeated spaces and ignores a "Last, First" comma — so "Dela Cruz, Juan" typed
 * at sign-up still matches "dela cruz  juan" in the audit sheet.
 */
export function normName(v) {
  return String(v || '').toLowerCase().replace(/[,]/g, ' ').replace(/\s+/g, ' ').trim();
}
export function sameName(a, b) {
  const x = normName(a), y = normName(b);
  return !!x && x === y;
}

/* ── PASSWORD HASHING (PBKDF2, built into Node, no dependency) ── */
export function hashPassword(password, salt = null) {
  const useSalt = salt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, useSalt, 100000, 64, 'sha512').toString('hex');
  return { hash, salt: useSalt };
}

export function verifyPassword(password, salt, expectedHash) {
  const { hash } = hashPassword(password, salt);
  const hashBuf = Buffer.from(hash, 'hex');
  const expBuf = Buffer.from(expectedHash || '', 'hex');
  if (hashBuf.length !== expBuf.length) return false;
  return crypto.timingSafeEqual(hashBuf, expBuf);
}

/* ── SESSION TOKENS ──────────────────────────────────────────── */
export function createToken(user) {
  const payload = JSON.stringify({
    id: user.id, username: user.username, role: user.role,
    linked_name: user.linked_name || '', iat: Date.now()
  });
  const b64payload = Buffer.from(payload).toString('base64');
  const sig = crypto.createHmac('sha256', sessionSecret()).update(b64payload).digest('hex');
  return `${b64payload}.${sig}`;
}

export function verifyToken(token) {
  if (!token) return { ok: false, message: 'No session token provided.' };
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false, message: 'Malformed token.' };

  const [b64payload, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', sessionSecret()).update(b64payload).digest('hex');

  const sigBuf = Buffer.from(sig, 'hex');
  const expBuf = Buffer.from(expectedSig, 'hex');
  if (sigBuf.length !== expBuf.length) return { ok: false, message: 'Invalid token.' };
  if (!crypto.timingSafeEqual(sigBuf, expBuf)) return { ok: false, message: 'Invalid token.' };

  let payload;
  try { payload = JSON.parse(Buffer.from(b64payload, 'base64').toString()); }
  catch { return { ok: false, message: 'Corrupt token payload.' }; }

  if (Date.now() - payload.iat > TOKEN_TTL_MS) {
    return { ok: false, message: 'Session expired. Please log in again.' };
  }

  return { ok: true, id: payload.id, username: payload.username, role: payload.role, linked_name: payload.linked_name };
}

export function verifySession(req, res) {
  const token = req.headers['x-session-token'];
  const result = verifyToken(token);
  if (!result.ok) {
    res.status(401).json({ status: 'error', message: result.message });
    return null;
  }
  return result;
}

/**
 * Like verifySession(), but also re-checks the user's current status/role
 * against the Users sheet, so revoking access or changing a role takes
 * effect quickly instead of waiting for the 8h token to expire. Cached for
 * a short window per user to avoid re-reading the whole Users tab on every
 * single API call (Sheets reads are slower than a pooled Postgres query).
 */
const liveStatusCache = new Map(); // userId -> { role, status, linked_name, role_ids, form_access, admin_level, admin_access, expiresAt }
const LIVE_CACHE_MS = 15000;

export function invalidateLiveStatusCache(userId) {
  liveStatusCache.delete(userId);
}

export async function verifySessionLive(req, res) {
  const session = verifySession(req, res);
  if (!session) return null;

  const cached = liveStatusCache.get(session.id);
  if (cached && cached.expiresAt > Date.now()) {
    if (cached.status !== 'approved') {
      res.status(403).json({
        status: 'error',
        message: cached.status === 'pending'
          ? 'Your account is awaiting admin approval. Please check back later.'
          : 'Your access has been revoked. Contact an administrator.'
      });
      return null;
    }
    return { ...session, role: cached.role, status: cached.status, linked_name: cached.linked_name, role_ids: cached.role_ids, form_access: cached.form_access, admin_level: cached.admin_level, admin_access: cached.admin_access };
  }

  try {
    const users = await readTable('Users');
    const user = users.find(u => String(u.id) === String(session.id));
    if (!user) {
      res.status(401).json({ status: 'error', message: 'Account no longer exists. Please log in again.' });
      return null;
    }

    liveStatusCache.set(session.id, {
      role: user.role, status: user.status, linked_name: user.linked_name, role_ids: user.role_ids, form_access: user.form_access, admin_level: user.admin_level, admin_access: user.admin_access, expiresAt: Date.now() + LIVE_CACHE_MS
    });

    if (user.status !== 'approved') {
      res.status(403).json({
        status: 'error',
        message: user.status === 'pending'
          ? 'Your account is awaiting admin approval. Please check back later.'
          : 'Your access has been revoked. Contact an administrator.'
      });
      return null;
    }
    return { ...session, role: user.role, status: user.status, linked_name: user.linked_name, role_ids: user.role_ids, form_access: user.form_access, admin_level: user.admin_level, admin_access: user.admin_access };
  } catch (err) {
    res.status(500).json({ status: 'error', message: 'Server error verifying session: ' + err.message });
    return null;
  }
}

/**
 * Requires live session + admin role.
 *   verifyAdmin(req, res)             → the top-level (Super) admin only.  An Operations Administrator is refused — so every admin-only
 *                                       action that has not been opened to Operations Administrators stays closed to them.
 *   verifyAdmin(req, res, 'forms')    → the Executive Administrator, or an Operations Administrator who was given that feature (api/_admin.js);
 *                                       a list of features means any one of them is enough.
 *                                       The caller still limits what an Operations Administrator may touch to its own departments.
 */
export async function verifyAdmin(req, res, feature = null) {
  const session = await verifySessionLive(req, res);
  if (!session) return null;
  if (session.role !== 'admin') {
    res.status(403).json({ status: 'error', message: 'Admin access required.' });
    return null;
  }
  const wanted = [].concat(feature || []);   // one feature, or a list of which ANY one is enough
  if (isSubAdmin(session) && !wanted.some(f => adminCan(session, f))) {
    res.status(403).json({ status: 'error', message: wanted.length ? 'Your admin access does not include this feature.' : 'Only the top-level administrator can do this.' });
    return null;
  }
  return session;
}

/** Requires live session + one of the given roles. */
export async function verifyRole(req, res, roles) {
  const session = await verifySessionLive(req, res);
  if (!session) return null;
  if (!roles.includes(session.role)) {
    res.status(403).json({ status: 'error', message: 'Access denied.' });
    return null;
  }
  return session;
}

/* ── LOGIN RATE LIMITING (in-memory, per IP) ───────────────── */
const loginAttempts = new Map();
const MAX_ATTEMPTS = 5;
const LOCKOUT_MS = 15 * 60 * 1000;

export function checkRateLimit(ip) {
  const entry = loginAttempts.get(ip);
  if (!entry) return { allowed: true };
  if (entry.count >= MAX_ATTEMPTS) {
    const remaining = LOCKOUT_MS - (Date.now() - entry.firstAttempt);
    if (remaining > 0) return { allowed: false, remaining: Math.ceil(remaining / 60000) };
    loginAttempts.delete(ip);
  }
  return { allowed: true };
}

export function recordFailedAttempt(ip) {
  const entry = loginAttempts.get(ip) || { count: 0, firstAttempt: Date.now() };
  entry.count++;
  loginAttempts.set(ip, entry);
}

export function clearAttempts(ip) {
  loginAttempts.delete(ip);
}

export function getClientIp(req) {
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
}
