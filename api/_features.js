/**
 * Feature switches — the administrator account created from FIRST_ADMIN_USERNAME can switch a feature OFF.
 *
 * While a feature is off:
 *   • every other account (administrators included) no longer sees it in the menus and screens, AND the server refuses
 *     its requests with { code: 'feature_off', message } — so it cannot be reached by an old open tab, a bookmark or a
 *     hand-made request;
 *   • the environment administrator still sees and can use it, marked "off".
 * Each off feature can carry a short message for people (shown when they try it).
 *
 * Stored as ONE row in app_settings: key "feature_switches", value {"disputes":{"message":"Back on Monday"}, …} —
 * a feature that is not in the object is ON. Reads are cached for a few seconds, so a change reaches everyone quickly.
 */
import { dbQuery } from './_db.js';
import { setSetting } from './_settings.js';
import { verifySessionLive } from './_auth.js';
import { isEnvAdmin } from './_admin.js';

/** Everything that can be switched. `nav` lists the menu items that disappear with it (see public/index.html). */
export const FEATURES = [
  { id: 'registration',     group: 'Signing in',      label: 'Sign up',                 desc: 'New people registering with their work email from the login page.' },
  { id: 'forgot_password',  group: 'Signing in',      label: 'Forgot password',         desc: 'The Forgot Password link and sending password reset requests.' },
  { id: 'profile_photo',    group: 'Signing in',      label: 'Profile photo',           desc: 'Adding or changing a profile picture.' },
  { id: 'submit_audit',     group: 'Audits',          label: 'Submit Audit',            desc: 'Saving new audits (PSA, Adviser and your own forms). Existing records stay visible.' },
  { id: 'dashboards',       group: 'Audits',          label: 'Dashboards',              desc: 'The Dashboard and My Stats pages and their charts.' },
  { id: 'recycle_bin',      group: 'Audits',          label: 'Recycle Bin',             desc: 'Opening the Recycle Bin, restoring records and deleting them for good.' },
  { id: 'disputes',         group: 'Disputes',        label: 'Disputes',                desc: 'Raising, answering and resolving disputes, and the notification bell.' },
  { id: 'dispute_files',    group: 'Disputes',        label: 'Dispute evidence files',  desc: 'Attaching and downloading files inside a dispute.' },
  { id: 'audit_checklists', group: 'Checklists',      label: 'Audit Checklists',        desc: 'Uploading and using the PSA, Adviser and form checklists.' },
  { id: 'assistant',        group: 'Assistant',       label: 'Portal Assistant',        desc: 'The chat assistant button and its answers.' },
  { id: 'reference_data',   group: 'Admin tools',     label: 'Reference Data',          desc: 'The Reference Data page: adding, renaming and removing dropdown values.' },
  { id: 'form_builder',     group: 'Admin tools',     label: 'Form Builder',            desc: 'Creating, editing, copying, importing and deleting audit forms.' },
  { id: 'user_management',  group: 'Admin tools',     label: 'User Management',         desc: 'Approving, editing and removing accounts, and custom roles.' },
  { id: 'password_resets',  group: 'Admin tools',     label: 'Password Resets',         desc: 'The Password Reset Requests page.' },
  { id: 'activity_log',     group: 'Admin tools',     label: 'Activity Log',            desc: 'The history of what people have done in the system.' }
];
const IDS = new Set(FEATURES.map(f => f.id));
/** The switches the login page needs before anybody is signed in. */
export const PUBLIC_BEFORE_LOGIN = ['registration', 'forgot_password'];
const KEY = 'feature_switches';
const DEFAULT_MESSAGE = 'This feature is switched off for now.';
const TTL_MS = 4000;

let _cache = null;
export function resetFeatureCache() { _cache = null; }

function parse(text) {
  const off = {};
  try {
    const o = JSON.parse(text || '{}');
    for (const f of FEATURES) if (o && o[f.id]) off[f.id] = { message: String(o[f.id].message || '') };
  } catch { /* an unreadable value means "nothing is off" */ }
  return off;
}

/** { featureId: { message } } for every feature that is currently OFF. */
export async function getOff() {
  if (_cache && Date.now() - _cache.at < TTL_MS) return _cache.off;
  const r = await dbQuery(`SELECT value FROM app_settings WHERE key = $1 ORDER BY created_at, id LIMIT 1`, [KEY]);
  const off = parse(r.rows[0] && r.rows[0].value);
  _cache = { at: Date.now(), off };
  return off;
}

/** The environment administrator turns a feature on or off. Returns the new { off } map. */
export async function setSwitch(id, on, message, by) {
  if (!IDS.has(id)) throw Object.assign(new Error('Unknown feature.'), { code: 'unknown_feature' });
  const r = await dbQuery(`SELECT value FROM app_settings WHERE key = $1 ORDER BY created_at, id LIMIT 1`, [KEY]);
  const off = parse(r.rows[0] && r.rows[0].value);
  if (on) delete off[id];
  else off[id] = { message: String(message || '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200) };
  await setSetting(KEY, JSON.stringify(off), by);
  resetFeatureCache();
  return off;
}

const refuse = (res, id, off) => res.status(403).json({ status: 'error', code: 'feature_off', feature: id, message: off[id].message || DEFAULT_MESSAGE });

/**
 * Put at the top of a route: `if (await featureBlocked(req, res, 'disputes')) return;`
 * Does nothing (and costs nothing but a cached read) while the feature is on. While it is off, the environment
 * administrator passes and everybody else gets the refusal (a 401 first if they are not signed in at all).
 */
export async function featureBlocked(req, res, id) {
  const off = await getOff();
  if (!off[id]) return false;
  const session = await verifySessionLive(req, res);   // answers 401 itself when nobody is signed in
  if (!session) return true;
  if (isEnvAdmin(session)) return false;
  refuse(res, id, off);
  return true;
}

/** Same, for routes used before anybody is signed in (sign up, forgot password). */
export async function publicBlocked(res, id) {
  const off = await getOff();
  if (!off[id]) return false;
  refuse(res, id, off);
  return true;
}

/** What the browser needs: the catalogue with each feature's state (environment administrator's page). */
export async function catalogue() {
  const off = await getOff();
  return FEATURES.map(f => ({ ...f, on: !off[f.id], message: off[f.id] ? off[f.id].message : '' }));
}
