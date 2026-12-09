/**
 * Unified Auth Endpoint — routed by ?action=
 *
 *   POST /api/auth?action=login      → body: { username, password }
 *   GET  /api/auth?action=email-check&email=…
 *                                     → public: is this work email allowed to register? { ok, message, name }
 *                                       (name = complete name suggested from first.last@domain, or '')
 *   POST /api/auth?action=register   → body: { complete_name, username, password, email }
 *                                       email must belong to one of the allowed domains (see api/_domains.js);
 *                                       creates a pending account; the admin then approves it and picks the
 *                                       account type / roles
 *   POST /api/auth?action=change     → self-service password change (logged in)
 *                                       body: { current_password, new_password }
 *   POST /api/auth?action=forgot     → public forgot-password request
 *                                       body: { username, message? }
 *   GET  /api/auth?action=requests   → list password reset requests (admin only)
 *   PUT  /api/auth?action=requests   → resolve a request, set new password (admin only)
 *                                       body: { id, new_password } — new_password must differ
 *                                       from the account's current (old) password
 *   DEL  /api/auth?action=requests   → dismiss a request (admin only)
 *                                       query: id
 */

import { withActivityLog } from './_activity.js';
import { readTable, appendRow, updateRow } from './_db.js';
import {
  hashPassword, verifyPassword, createToken, checkRateLimit, recordFailedAttempt,
  clearAttempts, getClientIp, verifySessionLive, verifyAdmin, invalidateLiveStatusCache, verifyToken
} from './_auth.js';
import { ensureBootstrap } from './_bootstrap.js';
import { brandingRoute } from './_branding.js';
import { accessSummary, loadRoles, accountInScope } from './_roles.js';
import { isSubAdmin, publicAdminAccess, isEnvAdmin } from './_admin.js';
import { checkWorkEmail, nameFromEmail } from './_domains.js';
import { featureBlocked, publicBlocked, getOff, PUBLIC_BEFORE_LOGIN } from './_features.js';

function sanitize(v) { return v ? String(v).trim() : ''; }

async function handler(req, res) {
  if (req.method === 'OPTIONS') return res.status(200).end();
  const action = req.query.action || '';

  try {
    await ensureBootstrap();
  } catch (err) {
    return res.status(500).json({ status: 'error', message: 'Server storage is not configured yet: ' + err.message });
  }

  /* ══════════════════ BRANDING & APPEARANCE (login-page texts, logo, picture, fonts, colours) ══════════════════ */
  if (req.query.branding || req.query.asset) return brandingRoute(req, res);

  /* ══════════════════ LOGIN ══════════════════ */
  if (action === 'login') {
    if (req.method !== 'POST') return res.status(405).json({ status: 'error', message: 'Method not allowed' });

    const ip = getClientIp(req);
    const rl = checkRateLimit(ip);
    if (!rl.allowed) {
      return res.status(429).json({ status: 'error', message: `Too many failed attempts. Try again in ${rl.remaining} minute(s).` });
    }

    const { username, password } = req.body || {};
    if (!username || !password) {
      return res.status(400).json({ status: 'error', message: 'Username and password are required.' });
    }

    try {
      const users = await readTable('Users', { fresh: true });
      const user = users.find(u => String(u.username).toLowerCase() === username.trim().toLowerCase());

      if (!user || !verifyPassword(password, user.password_salt, user.password_hash)) {
        recordFailedAttempt(ip);
        return res.status(401).json({ status: 'error', message: 'Invalid username or password.' });
      }

      if (user.status === 'pending') {
        return res.status(403).json({ status: 'error', message: 'Your account is awaiting admin approval. Please check back later.' });
      }
      if (user.status === 'revoked') {
        return res.status(403).json({ status: 'error', message: 'Your access has been revoked. Contact an administrator.' });
      }

      clearAttempts(ip);
      const token = createToken(user);

      return res.status(200).json({
        status: 'success', token,
        username: user.username, role: user.role,
        linked_name: user.linked_name || '', avatar: user.avatar || ''
      });
    } catch (err) {
      console.error('[auth?action=login]', err.message);
      return res.status(500).json({ status: 'error', message: 'Server error. Please try again.' });
    }
  }

  /* ══════════════════ LOGOUT (only so the Activity Log can record it; the token itself is dropped by the browser) ══════════════════ */
  if (action === 'logout') {
    if (req.method !== 'POST') return res.status(405).json({ status: 'error', message: 'Method not allowed' });
    return res.status(200).json({ status: 'success' });
  }

  /* ══════════════════ REGISTER (self sign-up) ══════════════════ */
  /* ══════════════════ FEATURE SWITCHES — which features are off (the browser hides them) ══════════════════ */
  if (action === 'features') {
    if (req.method !== 'GET') return res.status(405).json({ status: 'error', message: 'Method not allowed' });
    const signedIn = verifyToken(req.headers['x-session-token']).ok;
    const out = {};
    for (const [id, v] of Object.entries(await getOff())) if (signedIn || PUBLIC_BEFORE_LOGIN.includes(id)) out[id] = { message: v.message };
    return res.status(200).json({ status: 'success', off: out });
  }

  /* ══════════════════ EMAIL CHECK (public — used live by the sign-up form) ══════════════════ */
  if (action === 'email-check') {
    if (await publicBlocked(res, 'registration')) return;
    if (req.method !== 'GET') return res.status(405).json({ status: 'error', message: 'Method not allowed' });
    if (!checkRateLimit(getClientIp(req)).allowed) return res.status(429).json({ status: 'error', message: 'Too many attempts. Try again later.' });
    try {
      const r = await checkWorkEmail(req.query.email);
      return res.status(200).json({ status: 'success', ok: r.ok, message: r.message, name: r.ok ? r.name : '' });
    } catch (err) { return res.status(500).json({ status: 'error', message: 'Server error. Please try again.' }); }
  }

  if (action === 'register') {
    if (await publicBlocked(res, 'registration')) return;
    if (req.method !== 'POST') return res.status(405).json({ status: 'error', message: 'Method not allowed' });

    const ip = getClientIp(req);
    const rl = checkRateLimit(ip);
    if (!rl.allowed) {
      return res.status(429).json({ status: 'error', message: `Too many attempts. Try again in ${rl.remaining} minute(s).` });
    }

    const body = req.body || {};
    // Preserve exactly what the person typed (e.g. "Path" stays "Path", not "path")
    // — login and uniqueness checks are already case-insensitive elsewhere (they
    // compare both sides lowercased), so forcing lowercase on save served no
    // purpose other than silently rewriting what people entered.
    const username = sanitize(body.username);
    const password = body.password;
    const email = sanitize(body.email);
    // The person's complete name — used later to match them to their own audit records
    // (Associate). It is NOT checked against the audit sheet here, so someone who has not
    // been audited yet can still sign up; the admin picks their account type / roles on approval.
    let completeName = sanitize(body.complete_name || body.linked_name).replace(/\s+/g, ' ');

    if (!username || username.length < 3 || !/^[a-zA-Z0-9._-]+$/.test(username)) {
      return res.status(400).json({ status: 'error', message: 'Username must be at least 3 characters (letters, numbers, dots, dashes, underscores only).' });
    }
    if (!password || password.length < 8) {
      return res.status(400).json({ status: 'error', message: 'Password must be at least 8 characters.' });
    }
    // the work email must belong to an allowed domain (the administrator manages the list)
    const mail = await checkWorkEmail(email);
    if (!mail.ok) return res.status(mail.status).json({ status: 'error', message: mail.message });
    // the person normally confirms/corrects the name suggested from their address; if they sent none, use the suggestion
    if (!completeName) completeName = nameFromEmail(email).replace(/\s+/g, ' ');
    if (!completeName || completeName.length < 3 || completeName.length > 100) {
      return res.status(400).json({ status: 'error', message: 'Please enter your complete name (at least 3 characters).' });
    }

    try {
      const users = await readTable('Users', { fresh: true });
      const existing = users.find(u => String(u.username).toLowerCase() === username.toLowerCase());
      if (existing) {
        recordFailedAttempt(ip);
        return res.status(409).json({ status: 'error', message: 'That username is already taken.' });
      }
      if (users.some(u => u.email && String(u.email).toLowerCase() === email.toLowerCase())) {
        recordFailedAttempt(ip);
        return res.status(409).json({ status: 'error', message: 'An account with that email address already exists.' });
      }

      // Every self-registered account starts as pending with no role; an admin approves it
      // and chooses Associate (agent) or assigns custom roles.
      const newUser = {
        username, email: email.toLowerCase(), role: 'pending', status: 'pending', linked_name: completeName,
        notes: 'Self-registered with a work email, awaiting admin approval and role.'
      };

      const { hash, salt } = hashPassword(password);
      newUser.password_hash = hash;
      newUser.password_salt = salt;

      await appendRow('Users', newUser);

      clearAttempts(ip);
      return res.status(200).json({
        status: 'success',
        message: 'Account created. An administrator must approve your access before you can sign in.'
      });
    } catch (err) {
      if (err && err.code === '23505') return res.status(409).json({ status: 'error', message: 'That username or email address is already registered.' });   // two sign-ups at the same moment
      console.error('[auth?action=register]', err.message);
      return res.status(500).json({ status: 'error', message: 'Server error. Please try again.' });
    }
  }

  /* ══════════════════ ME (what the signed-in account may view — drives the menu, dashboards and records) ══════════════════ */
  if (action === 'me') {
    if (req.method !== 'GET') return res.status(405).json({ status: 'error', message: 'Method not allowed' });
    const session = await verifySessionLive(req, res);
    if (!session) return;
    try {
      const { access, roles } = await accessSummary(session);
      // admin: the account's own level and what it may use (an Operations Administrator's menu is built from it) — never anything about another admin
      return res.status(200).json({ status: 'success', role: session.role, linked_name: session.linked_name || '', access, roles, admin: publicAdminAccess(session), env_admin: isEnvAdmin(session) });
    } catch (err) {
      return res.status(500).json({ status: 'error', message: err.message });
    }
  }

  /* ══════════════════ NAMES (public dropdown for registration) ══════════════════ */
  /* ══════════════════ CHANGE PASSWORD (self-service) ══════════════════ */
  if (action === 'change') {
    if (req.method !== 'POST') return res.status(405).json({ status: 'error', message: 'Method not allowed' });

    const session = await verifySessionLive(req, res);
    if (!session) return;

    const { current_password, new_password } = req.body || {};
    if (!current_password || !new_password) {
      return res.status(400).json({ status: 'error', message: 'Current and new password are required.' });
    }
    if (new_password.length < 8) {
      return res.status(400).json({ status: 'error', message: 'New password must be at least 8 characters.' });
    }
    if (new_password === current_password) {
      return res.status(400).json({ status: 'error', message: 'New password must be different from your current password.' });
    }

    try {
      const users = await readTable('Users', { fresh: true });
      const user = users.find(u => String(u.id) === String(session.id));
      if (!user) return res.status(404).json({ status: 'error', message: 'Account not found.' });

      if (!verifyPassword(current_password, user.password_salt, user.password_hash)) {
        return res.status(400).json({ status: 'error', message: 'Current password is incorrect.' });
      }

      const { hash, salt } = hashPassword(new_password);
      await updateRow('Users', user.id, { password_hash: hash, password_salt: salt });
      invalidateLiveStatusCache(session.id);

      return res.status(200).json({ status: 'success', message: 'Password updated successfully.' });
    } catch (err) {
      console.error('[auth?action=change]', err.message);
      return res.status(500).json({ status: 'error', message: 'Server error.' });
    }
  }

  /* ══════════════════ AVATAR UPLOAD (self-service) ══════════════════ */
  if (action === 'avatar') {
    if (req.method !== 'POST') return res.status(405).json({ status: 'error', message: 'Method not allowed' });
    if (await featureBlocked(req, res, 'profile_photo')) return;

    const session = await verifySessionLive(req, res);
    if (!session) return;

    const { image } = req.body || {};
    // Client resizes/compresses to a small square JPEG before sending, but we still enforce
    // a hard cap here to keep pictures small, so a generous
    // margin under that keeps this safely within bounds no matter what the client sends.
    if (image) {
      if (typeof image !== 'string' || !image.startsWith('data:image/')) {
        return res.status(400).json({ status: 'error', message: 'Invalid image data.' });
      }
      if (image.length > 45000) {
        return res.status(400).json({ status: 'error', message: 'Image is too large after compression. Try a smaller/simpler photo.' });
      }
    }

    try {
      const updated = await updateRow('Users', session.id, { avatar: image || '' });
      if (!updated) return res.status(404).json({ status: 'error', message: 'Account not found.' });
      return res.status(200).json({ status: 'success', avatar: updated.avatar || '' });
    } catch (err) {
      console.error('[auth?action=avatar]', err.message);
      return res.status(500).json({ status: 'error', message: 'Server error saving your photo.' });
    }
  }

  /* ══════════════════ FORGOT PASSWORD (public request) ══════════════════ */
  if (action === 'forgot') {
    if (await publicBlocked(res, 'forgot_password')) return;
    if (req.method !== 'POST') return res.status(405).json({ status: 'error', message: 'Method not allowed' });

    const ip = getClientIp(req);
    const rl = checkRateLimit(ip);
    if (!rl.allowed) {
      return res.status(429).json({ status: 'error', message: `Too many attempts. Try again in ${rl.remaining} minute(s).` });
    }

    const username = sanitize(req.body?.username);
    const message = sanitize(req.body?.message).slice(0, 500);
    if (!username) return res.status(400).json({ status: 'error', message: 'Username is required.' });

    try {
      const users = await readTable('Users', { fresh: true });
      const user = users.find(u => String(u.username).toLowerCase() === username.toLowerCase());
      if (!user) {
        recordFailedAttempt(ip);
        return res.status(404).json({ status: 'error', message: 'No account found with that username.' });
      }

      const requests = await readTable('PasswordResetRequests');
      const existingPending = requests.find(r => String(r.user_id) === String(user.id) && r.status === 'pending');
      if (existingPending) {
        return res.status(200).json({
          status: 'success',
          message: 'You already have a pending password reset request. An administrator will reach out shortly.'
        });
      }

      await appendRow('PasswordResetRequests', {
        user_id: user.id, username: user.username, display_name: user.linked_name || user.username,
        message: message || '', status: 'pending'
      });

      clearAttempts(ip);
      return res.status(200).json({ status: 'success', message: 'Request received. An administrator will set a new password for you shortly.' });
    } catch (err) {
      console.error('[auth?action=forgot]', err.message);
      return res.status(500).json({ status: 'error', message: 'Server error.' });
    }
  }

  /* ══════════════════ RESET REQUEST QUEUE (admin only) ══════════════════ */
  if (action === 'requests') {
    if (await featureBlocked(req, res, 'password_resets')) return;
    const admin = await verifyAdmin(req, res, 'password_resets');
    if (!admin) return;
    // An Operations Administrator handles only the requests of accounts it manages (never an admin's, never an account outside its scope)
    const sub = isSubAdmin(admin);
    let scopeIds = null;
    if (sub) {
      try {
        const [roles, all] = await Promise.all([loadRoles({ fresh: true }), readTable('Users', { fresh: true })]);
        scopeIds = new Set(all.filter(u => u.role !== 'pending' && accountInScope(admin, u, roles)).map(u => String(u.id)));
      } catch (e) { return res.status(500).json({ status: 'error', message: e.message }); }
    }
    const mine = r => !scopeIds || scopeIds.has(String(r.user_id));

    if (req.method === 'GET') {
      try {
        const rows = (await readTable('PasswordResetRequests', { fresh: true })).filter(mine);
        rows.sort((a, b) => {
          if (a.status !== b.status) return a.status === 'pending' ? -1 : 1;
          return new Date(b.created_at) - new Date(a.created_at);
        });
        return res.status(200).json({ status: 'success', data: rows.map(({ _row, ...r }) => r) });
      } catch (e) {
        return res.status(500).json({ status: 'error', message: e.message });
      }
    }

    if (req.method === 'PUT') {
      const { id, new_password } = req.body || {};
      if (!id) return res.status(400).json({ status: 'error', message: 'Request ID is required.' });
      if (!new_password || new_password.length < 8) {
        return res.status(400).json({ status: 'error', message: 'New password must be at least 8 characters.' });
      }
      try {
        const requests = await readTable('PasswordResetRequests', { fresh: true });
        const reqRow = requests.find(r => String(r.id) === String(id));
        if (!reqRow || !mine(reqRow)) return res.status(404).json({ status: 'error', message: 'Request not found.' });
        if (reqRow.status !== 'pending') {
          return res.status(400).json({ status: 'error', message: 'This request has already been handled.' });
        }

        const users = await readTable('Users', { fresh: true });
        const targetUser = users.find(u => String(u.id) === String(reqRow.user_id));
        if (!targetUser) return res.status(404).json({ status: 'error', message: 'Linked account no longer exists.' });
        // Same rule as the self-service "Change Password" flow: don't let the
        // account end up with the exact password it's being reset away from.
        if (verifyPassword(new_password, targetUser.password_salt, targetUser.password_hash)) {
          return res.status(400).json({ status: 'error', message: 'New password must be different from the old password.' });
        }

        const { hash, salt } = hashPassword(new_password);
        const updatedUser = await updateRow('Users', reqRow.user_id, { password_hash: hash, password_salt: salt });
        if (!updatedUser) return res.status(404).json({ status: 'error', message: 'Linked account no longer exists.' });
        invalidateLiveStatusCache(reqRow.user_id);

        await updateRow('PasswordResetRequests', reqRow.id, {
          status: 'resolved', resolved_by: admin.username, resolved_at: new Date().toISOString()
        });

        return res.status(200).json({ status: 'success', message: 'Password updated for ' + reqRow.username + '.' });
      } catch (e) {
        console.error('[PUT auth?action=requests]', e.message);
        return res.status(500).json({ status: 'error', message: e.message });
      }
    }

    if (req.method === 'DELETE') {
      const id = req.query.id;
      if (!id) return res.status(400).json({ status: 'error', message: 'Request ID is required.' });
      try {
        const requests = await readTable('PasswordResetRequests', { fresh: true });
        const reqRow = requests.find(r => String(r.id) === String(id) && r.status === 'pending');
        if (!reqRow || !mine(reqRow)) return res.status(404).json({ status: 'error', message: 'Request not found or already handled.' });
        await updateRow('PasswordResetRequests', reqRow.id, {
          status: 'dismissed', resolved_by: admin.username, resolved_at: new Date().toISOString()
        });
        return res.status(200).json({ status: 'success' });
      } catch (e) {
        return res.status(500).json({ status: 'error', message: e.message });
      }
    }

    return res.status(405).json({ status: 'error', message: 'Method not allowed' });
  }

  return res.status(400).json({ status: 'error', message: 'Unknown or missing action.' });
}

export default withActivityLog('auth', handler);
