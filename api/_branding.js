/**
 * Branding & appearance settings (admin-controlled; read by the public login page too).
 *
 *   GET    /api/auth?branding=1        → { branding }  (public: the login page needs it before anyone signs in)
 *   PUT    /api/auth?branding=1        → save the login-page texts and the theme       (admin)
 *   GET    /api/auth?asset=logo|login_image   → the picture itself (public, cached; URL carries ?v=<version>)
 *   POST   /api/auth?asset=logo|login_image   → upload a picture  { name, data (base64) }   (admin)
 *   DELETE /api/auth?asset=logo|login_image   → remove it (back to the default)             (admin)
 *
 * The settings are one JSON value in the AppSettings tab (key "branding"); the two pictures live in AppAssets
 * (one row each, the base64 text in the `data` column).
 * A GIF can be up to 20 MB: the browser sends it in 2 MB parts (one request each, staying under the host's 4.5 MB request
 * limit) — parts 1…n-1 first, each saved as its own row  <asset>~<upload id>~<n>, then part 0 which saves the main row
 * and switches the picture over. The picture is read back by joining the rows and streamed out in slices.
 * Everything a user can type is validated here: colours must be #RRGGBB, fonts / sizes must come from the lists
 * below — nothing is ever put into a stylesheet unchecked.
 * Pictures: png / jpg / webp / gif only (no SVG — it could carry script), checked against the file's first bytes.
 */

import { readTable, appendRow, updateRow, readRowWhere, writeRowAt, listColumn } from './_db.js';
import { verifyAdmin } from './_auth.js';
import { getSetting, setSetting } from './_settings.js';

export const FONT_NAMES = ['Poppins', 'Inter', 'Montserrat', 'Roboto', 'Open Sans', 'Lato', 'Nunito', 'DM Sans', 'Source Sans 3', 'Work Sans',
  'Merriweather', 'Lora', 'Playfair Display', 'System UI'];
export const SIZE_NAMES = ['small', 'default', 'large', 'xlarge'];
export const PRESET_NAMES = ['cactus', 'ocean', 'royal', 'forest', 'crimson', 'slate', 'custom'];
// max = limit for PNG / JPG / WebP (the browser shrinks those first); gifMax = limit for an animated GIF, which is stored exactly as uploaded
export const ASSET_KEYS = { logo: { max: 400000, gifMax: 20000000, label: 'logo' }, login_image: { max: 2000000, gifMax: 20000000, label: 'login image' } };
export const CHUNK_BYTES = 2000000;              // a big GIF is sent in parts of 2,000,000 bytes (a single request body is capped by the host), one row per part
const STREAM_ABOVE = 4000000, STREAM_SLICE = 1000000;   // bigger pictures are written to the response in slices (the host caps a normal response at 4.5 MB)
const chunkKey = (asset, upload, i) => `${asset}~${upload}~${i}`;
const BLANK_PARTS = { data: '' };
const partsOf = buf => ({ data: buf.toString('base64') });
const joinParts = row => Buffer.from(row.data || '', 'base64');
// write one row by key (update in place, or append) without reading the whole tab
async function putRow(key, fields) {
  const existing = await readRowWhere('AppAssets', 'key', key);
  if (existing) await writeRowAt('AppAssets', existing._row, { id: existing.id, created_at: existing.created_at, key, ...BLANK_PARTS, ...fields });
  else await appendRow('AppAssets', { key, ...BLANK_PARTS, ...fields });
}
// blank every continuation row of this picture except the ones belonging to keepUpload
async function dropChunks(asset, keepUpload) {
  for (const r of await listColumn('AppAssets', 'key')) {
    if (!r.value.startsWith(asset + '~')) continue;
    if (keepUpload && r.value.startsWith(`${asset}~${keepUpload}~`)) continue;
    await writeRowAt('AppAssets', r.rowNo, {});
  }
}
const HEX = /^#[0-9a-fA-F]{6}$/;
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };

export const DEFAULT_BRANDING = {
  app_name: 'Audit Hub', tagline: 'Blanket Cactus',
  welcome_title: 'Login', welcome_subtitle: '',
  theme: { font: 'Poppins', heading_font: 'Playfair Display', size: 'default', preset: 'cactus', primary: '#142A45', secondary: '#5B7A5D', accent: '#E8935E' },
  logo_v: '', image_v: ''
};

const text = (v, max, fallback) => { const s = String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, max); return s || fallback; };

/** Turns anything into a complete, safe branding object (unknown / invalid values fall back to the current or default ones) */
export function sanitizeBranding(input, base = DEFAULT_BRANDING) {
  const i = input && typeof input === 'object' ? input : {};
  const t = i.theme && typeof i.theme === 'object' ? i.theme : {};
  const bt = base.theme || DEFAULT_BRANDING.theme;
  const pick = (v, list, fb) => (list.includes(v) ? v : fb);
  const hex = (v, fb) => (HEX.test(String(v)) ? String(v).toUpperCase() : fb);
  return {
    app_name: text(i.app_name, 40, base.app_name), tagline: i.tagline === '' ? '' : text(i.tagline, 40, base.tagline),
    welcome_title: text(i.welcome_title, 60, base.welcome_title), welcome_subtitle: i.welcome_subtitle === '' ? '' : text(i.welcome_subtitle, 160, base.welcome_subtitle),
    theme: {
      font: pick(t.font, FONT_NAMES, bt.font), heading_font: pick(t.heading_font, FONT_NAMES, bt.heading_font), size: pick(t.size, SIZE_NAMES, bt.size),
      preset: pick(t.preset, PRESET_NAMES, bt.preset),
      primary: hex(t.primary, bt.primary), secondary: hex(t.secondary, bt.secondary), accent: hex(t.accent, bt.accent)
    },
    logo_v: String(base.logo_v || ''), image_v: String(base.image_v || '')   // versions change only when a picture is uploaded / removed
  };
}

export async function getBranding() {
  let saved = null;
  try { saved = JSON.parse(await getSetting('branding', '')); } catch { saved = null; }
  return sanitizeBranding(saved || {}, { ...DEFAULT_BRANDING, ...(saved || {}), theme: { ...DEFAULT_BRANDING.theme, ...((saved || {}).theme || {}) } });
}
async function saveBranding(b, username) { await setSetting('branding', JSON.stringify(b), username); }

/* ── pictures ── */
function startsWith(buf, bytes, at = 0) { return bytes.every((b, i) => buf[at + i] === b); }
function looksLike(ext, buf) {
  if (ext === 'png') return startsWith(buf, [0x89, 0x50, 0x4e, 0x47]);
  if (ext === 'jpg' || ext === 'jpeg') return startsWith(buf, [0xff, 0xd8, 0xff]);
  if (ext === 'gif') return startsWith(buf, [0x47, 0x49, 0x46, 0x38]);
  if (ext === 'webp') return startsWith(buf, [0x52, 0x49, 0x46, 0x46]) && startsWith(buf, [0x57, 0x45, 0x42, 0x50], 8);
  return false;
}
const fail = (res, code, message) => res.status(code).json({ status: 'error', message });

export async function brandingRoute(req, res) {
  const { branding, asset } = req.query;

  /* public reads */
  if (req.method === 'GET' && branding) {
    try { return res.status(200).json({ status: 'success', branding: await getBranding() }); }
    catch (e) { return fail(res, 500, e.message); }
  }
  if (req.method === 'GET' && asset) {
    if (!ASSET_KEYS[asset]) return fail(res, 404, 'Not found.');
    try {
      const row = await readRowWhere('AppAssets', 'key', asset);
      if (!row || !row.data) return fail(res, 404, 'No picture set.');   // a removed picture keeps its row, emptied
      const bufs = [joinParts(row)];
      const total = Number(row.size) || 0, count = row.upload ? Math.max(1, Math.ceil(total / CHUNK_BYTES)) : 1;
      for (let i = 1; i < count; i++) {                                   // a big GIF: the rest of it is in the part rows
        const part = await readRowWhere('AppAssets', 'key', chunkKey(asset, row.upload, i));
        if (!part || !part.data) return fail(res, 500, 'The picture is incomplete — please upload it again.');
        bufs.push(joinParts(part));
      }
      const buf = bufs.length === 1 ? bufs[0] : Buffer.concat(bufs);
      if (res.setHeader) {
        res.setHeader('Content-Type', row.mime || 'application/octet-stream');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', req.query.v ? 'public, max-age=31536000, immutable' : 'public, max-age=300');
        if (buf.length > STREAM_ABOVE) res.setHeader('Content-Length', String(buf.length));
      }
      res.status(200);
      if (buf.length > STREAM_ABOVE && typeof res.write === 'function') {   // streamed: a normal response may not exceed 4.5 MB on the host
        for (let off = 0; off < buf.length; off += STREAM_SLICE) res.write(buf.subarray(off, off + STREAM_SLICE));
        return res.end();
      }
      return res.end(buf);
    } catch (e) { return fail(res, 500, e.message); }
  }

  /* admin writes */
  const admin = await verifyAdmin(req, res);
  if (!admin) return;
  try {
    if (req.method === 'PUT' && branding) {
      const current = await getBranding();
      const next = sanitizeBranding(req.body, current);
      await saveBranding(next, admin.username);
      return res.status(200).json({ status: 'success', branding: next });
    }
    if (asset && ASSET_KEYS[asset] && req.method === 'POST') {
      const { name, data, upload, index, count, total } = req.body || {};
      const ext = (String(name || '').split('.').pop() || '').toLowerCase();
      if (!IMAGE_TYPES[ext]) return fail(res, 400, 'Use a PNG, JPG, WebP or GIF picture.');
      const b64 = String(data || '').replace(/^data:[^,]*,/, '').replace(/\s+/g, '');
      if (!b64 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) return fail(res, 400, 'The picture data is not valid.');
      const buf = Buffer.from(b64, 'base64');
      if (!buf.length) return fail(res, 400, 'The picture is empty.');
      const limit = ext === 'gif' ? ASSET_KEYS[asset].gifMax : ASSET_KEYS[asset].max;
      const tooLarge = `The ${ASSET_KEYS[asset].label} is too large — the limit is ${Math.round(limit / 1000)} KB${ext === 'gif' ? ' for a GIF' : ''}.`;
      const stamp = String(Date.now());
      const switchOver = async admin2 => {
        const current = await getBranding();
        const next = { ...current, [asset === 'logo' ? 'logo_v' : 'image_v']: stamp };
        await saveBranding(next, admin2.username);
        return res.status(200).json({ status: 'success', branding: next });
      };

      if (upload === undefined || upload === null || upload === '') {
        /* one request, one row: everything up to 2 MB (PNG / JPG / WebP, and small GIFs) */
        if (buf.length > limit) return fail(res, 400, tooLarge);
        if (!looksLike(ext, buf)) return fail(res, 400, `This does not look like a real .${ext} picture.`);
        if (buf.length > CHUNK_BYTES) return fail(res, 400, 'A picture over 2 MB has to be sent in parts.');
        const previous = await readRowWhere('AppAssets', 'key', asset);
        await putRow(asset, { mime: IMAGE_TYPES[ext], size: buf.length, updated_by: admin.username, upload: '', ...partsOf(buf) });
        if (previous && previous.upload) await dropChunks(asset, '');   // the old big GIF's part rows are no longer needed
        return switchOver(admin);
      }

      /* a big GIF, sent in parts of CHUNK_BYTES */
      if (ext !== 'gif') return fail(res, 400, 'Only a GIF is sent in parts.');
      const up = String(upload), cnt = Number(count), tot = Number(total), idx = Number(index);
      if (!/^[A-Za-z0-9]{6,40}$/.test(up)) return fail(res, 400, 'The upload id is not valid.');
      if (Number.isInteger(tot) && tot > limit) return fail(res, 400, tooLarge);
      if (!Number.isInteger(cnt) || !Number.isInteger(tot) || !Number.isInteger(idx) || cnt < 2 || cnt > Math.ceil(limit / CHUNK_BYTES)
        || tot <= (cnt - 1) * CHUNK_BYTES || tot > cnt * CHUNK_BYTES || idx < 0 || idx >= cnt) return fail(res, 400, 'The parts of the picture do not add up.');
      const sizeOf = i => (i < cnt - 1 ? CHUNK_BYTES : tot - (cnt - 1) * CHUNK_BYTES);
      if (buf.length !== sizeOf(idx)) return fail(res, 400, 'A part of the picture has the wrong size.');
      if (idx > 0) {
        await putRow(chunkKey(asset, up, idx), { mime: 'chunk', size: buf.length, updated_by: admin.username, upload: up, ...partsOf(buf) });
        return res.status(200).json({ status: 'success', part: idx });
      }
      // part 0 = the last request: check the picture and every part, then switch the picture over to this upload
      if (!looksLike('gif', buf)) return fail(res, 400, 'This does not look like a real .gif picture.');
      for (let i = 1; i < cnt; i++) {
        const part = await readRowWhere('AppAssets', 'key', chunkKey(asset, up, i));
        if (!part || String(part.upload) !== up || Number(part.size) !== sizeOf(i) || !part.data) return fail(res, 400, 'Some parts of the picture did not arrive — please upload it again.');
      }
      await putRow(asset, { mime: 'image/gif', size: tot, updated_by: admin.username, upload: up, ...partsOf(buf) });
      await dropChunks(asset, up);                                     // the previous big GIF's parts (and any abandoned upload's)
      return switchOver(admin);
    }
    if (asset && ASSET_KEYS[asset] && req.method === 'DELETE') {
      const existing = await readRowWhere('AppAssets', 'key', asset);
      if (existing) await writeRowAt('AppAssets', existing._row, { id: existing.id, created_at: existing.created_at, key: asset, updated_by: admin.username });   // emptied, row kept
      await dropChunks(asset, '');
      const current = await getBranding();
      const next = { ...current, [asset === 'logo' ? 'logo_v' : 'image_v']: '' };
      await saveBranding(next, admin.username);
      return res.status(200).json({ status: 'success', branding: next });
    }
    return fail(res, 405, 'Method not allowed');
  } catch (e) { return fail(res, 500, e.message); }
}
