/**
 * Tests for the Reference Data API (api/reference.js) — run with `npm test`.
 * Offline: the sheets / auth layers are replaced by an in-memory stub.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

function buildModule() {
  let src = fs.readFileSync(path.join(root, 'api/reference.js'), 'utf8');
  const stub = `
const readTable = async (t) => (globalThis.__REF[t] || []).map(r => ({ ...r }));
const appendRows = async (t, objs) => { const out = objs.map((o, i) => ({ id: 'n' + (globalThis.__REF.__seq = (globalThis.__REF.__seq || 100) + 1), created_at: 'now', ...o })); (globalThis.__REF[t] = globalThis.__REF[t] || []).push(...out); return out; };
const appendRow = async (t, o) => (await appendRows(t, [o]))[0];
const updateRow = async (t, id, upd) => { const r = (globalThis.__REF[t] || []).find(x => String(x.id) === String(id)); if (!r) return null; Object.assign(r, upd); return { ...r }; };
const updateRows = async (t, items) => { for (const it of items) { const r = (globalThis.__REF[t] || []).find(x => String(x.id) === String(it.matchValue)); if (r) Object.assign(r, it.updates); } return items; };
const verifySessionLive = async (req) => req.__session || null;
const verifyAdmin = async (req, res) => { if (req.__session && req.__session.role === 'admin') return req.__session; res.status(403).json({ status: 'error', message: 'Admin only' }); return null; };
const ensureBootstrap = async () => {};
// mirrors api/_admin.js (these tests only use the top-level admin)
const isSubAdmin = u => !!u && u.role === 'admin' && String(u.admin_level || '').trim().toLowerCase() === 'sub';
const adminForms = () => null;
const loadForms = async () => globalThis.__REF.forms || [];
const withActivityLog = (name, h) => h;
const featureBlocked = async () => false;   // feature switches are tested in tests/features.test.mjs
const parseJson = (s, f) => { if (s === undefined || s === null || s === '') return f; try { return JSON.parse(s) ?? f; } catch { return f; } };
`;
  src = src.replace(/import \{[^}]*\} from '\.\/_features\.js';/, '').replace(/import \{[^}]*\} from '\.\/_db\.js';/, '').replace(/import \{[^}]*\} from '\.\/_auth\.js';/, '').replace(/import \{[^}]*\} from '\.\/_bootstrap\.js';/, '').replace(/import \{[^}]*\} from '\.\/_admin\.js';/, '').replace(/import \{[^}]*\} from '\.\/_forms\.js';/, '').replace(/import \{[^}]*\} from '\.\/_activity\.js';/, '');
  const out = path.join(here, '.build');
  fs.mkdirSync(out, { recursive: true });
  const file = path.join(out, 'reference_under_test.mjs');
  fs.writeFileSync(file, stub + src);
  return pathToFileURL(file).href;
}

const R = (id, category, value, active = true) => ({ id, category, value, active });
const AU = (id, who, extra = {}) => ({ id, policy_service_associate: who, auditor: 'Ann', program: 'Scheme', case_type: 'Renewal call', insurer: 'Acme', deleted_at: '', ...extra });
const AD = (id, who) => ({ id, adviser_name: who, auditor: 'Ben', deleted_at: '' });
function fresh() {
  globalThis.__REF = {
    ReferenceData: [
      R('1', 'associate', 'Juan Dela Cruz'), R('2', 'associate', 'Dela Cruz, Juan'), R('3', 'associate', 'Maria Santos'), R('4', 'associate', 'Maria Santoss'),
      R('5', 'associate', 'Pedro Reyes'), R('6', 'associate', 'Old Person', false),
      R('7', 'program', 'Team 1'), R('8', 'program', 'Team 2'), R('9', 'program', 'Scheme'),
      R('10', 'adviser', 'Ana Lim'), R('11', 'auditor', 'Ann'), R('12', 'case_type', 'Renewal call')
    ],
    Audits: [AU('a1', 'Juan Dela Cruz'), AU('a2', 'juan dela cruz'), AU('a3', 'Dela Cruz, Juan'), AU('a4', 'Maria Santos'), AU('a5', 'Maria Santoss'), AU('a6', 'Pedro Reyes'),
      AU('a7', 'Unlisted Person'), AU('a8', 'Dela Cruz,  Juan'), AU('a9', 'Maria Santos', { deleted_at: '2026-01-01' })],
    AdviserAudits: [AD('v1', 'Ana Lim'), AD('v2', 'Brand New Adviser')]
  };
}
const admin = { id: '1', role: 'admin', username: 'admin' }, agent = { id: '7', role: 'viewer_l1', username: 'juan' };
fresh();
const mod = await import(buildModule());
const mkRes = () => { const r = { code: 200 }; r.status = c => { r.code = c; return r; }; r.json = o => { r.body = o; return r; }; r.end = () => r; return r; };
const call = async (method, { query = {}, body = {}, who = admin } = {}) => { const res = mkRes(); await mod.default({ method, query, body, __session: who }, res); return res; };
const row = (tab, id) => globalThis.__REF[tab].find(r => r.id === id);

test('plain GET: active values only, any logged-in user', async () => {
  fresh(); const r = await call('GET', { who: agent });
  assert.equal(r.code, 200); assert.ok(!r.body.data.associate.some(i => i.value === 'Old Person')); assert.equal(r.body.data.associate.length, 5);
});
test('admin GET is admin-only', async () => { fresh(); assert.equal((await call('GET', { query: { admin: '1' }, who: agent })).code, 403); });

test('usage counts ignore case / commas / spacing and deleted audits', async () => {
  fresh(); const r = await call('GET', { query: { admin: '1' } });
  const get = v => r.body.data.associate.find(i => i.value === v).uses;
  assert.equal(get('Juan Dela Cruz'), 2);       // "Juan Dela Cruz" + "juan dela cruz"
  assert.equal(get('Dela Cruz, Juan'), 2);      // "Dela Cruz, Juan" + "Dela Cruz,  Juan"
  assert.equal(get('Maria Santos'), 1);         // the soft-deleted audit is not counted
});
test('auditor usage spans PSA and Adviser audits', async () => {
  fresh(); globalThis.__REF.AdviserAudits.push({ ...AD('v3', 'Ana Lim'), auditor: 'Ann' });
  const r = await call('GET', { query: { admin: '1' } });
  assert.equal(r.body.data.auditor[0].uses, 8 + 1);   // 8 live PSA audits by Ann + 1 adviser audit
});

test('duplicates: same name written differently and typos are grouped; "Team 1/2" are not', async () => {
  fresh(); const r = await call('GET', { query: { admin: '1' } });
  const groups = r.body.duplicates.associate.map(g => g.items.map(i => i.value).sort());
  assert.ok(groups.some(g => g.join('|') === 'Dela Cruz, Juan|Juan Dela Cruz'));
  assert.ok(groups.some(g => g.join('|') === 'Maria Santos|Maria Santoss'));
  assert.equal(r.body.duplicates.program.length, 0);
  const g = r.body.duplicates.associate.find(x => x.items.some(i => i.value === 'Maria Santos'));
  assert.equal(g.suggested_keep_id, g.items[0].id);   // the most-used spelling is suggested
  assert.equal(g.items[0].value, 'Maria Santos');
});

test('names written in audits but missing from the list are found, with a hint for look-alikes', async () => {
  fresh(); const r = await call('GET', { query: { admin: '1' } });
  const u = r.body.unlisted.associate.find(x => x.value === 'Unlisted Person');
  assert.equal(u.uses, 1); assert.equal(u.suggest, null);
  assert.ok(r.body.unlisted.adviser.some(x => x.value === 'Brand New Adviser'));
  assert.equal(r.body.totals.unlisted_values >= 2, true);
});

test('removed items are listed and can be restored', async () => {
  fresh(); let r = await call('GET', { query: { admin: '1' } });
  assert.deepEqual(r.body.removed.associate.map(i => i.value), ['Old Person']);
  const back = await call('PATCH', { body: { id: '6', restore: true } });
  assert.equal(back.code, 200); assert.equal(row('ReferenceData', '6').active, true);
});
test('restore is refused when the same value is already active', async () => {
  fresh(); globalThis.__REF.ReferenceData.push(R('20', 'associate', 'old person'));
  assert.equal((await call('PATCH', { body: { id: '6', restore: true } })).code, 409);
});

test('rename: only the list by default, "everywhere" also fixes the audits', async () => {
  fresh();
  let r = await call('PATCH', { body: { id: '3', value: 'Maria S. Santos' } });
  assert.equal(r.code, 200); assert.equal(r.body.records_updated, 0); assert.equal(row('Audits', 'a4').policy_service_associate, 'Maria Santos');
  r = await call('PATCH', { body: { id: '5', value: 'Pedro A. Reyes', update_records: true } });
  assert.equal(r.body.records_updated, 1); assert.equal(row('Audits', 'a6').policy_service_associate, 'Pedro A. Reyes');
});
test('rename into an existing value is refused', async () => { fresh(); assert.equal((await call('PATCH', { body: { id: '3', value: 'pedro reyes' } })).code, 409); });

test('merge: removes the duplicates and (when asked) rewrites the audits', async () => {
  fresh();
  const r = await call('POST', { body: { action: 'merge', category: 'associate', keep_id: '1', remove_ids: ['2'], update_records: true } });
  assert.equal(r.code, 200); assert.equal(r.body.merged, 1); assert.equal(r.body.records_updated, 2);
  assert.equal(row('ReferenceData', '2').active, false);
  assert.equal(row('Audits', 'a3').policy_service_associate, 'Juan Dela Cruz'); assert.equal(row('Audits', 'a8').policy_service_associate, 'Juan Dela Cruz');
});
test('merge without the option leaves the audits alone', async () => {
  fresh(); await call('POST', { body: { action: 'merge', category: 'associate', keep_id: '3', remove_ids: ['4'] } });
  assert.equal(row('Audits', 'a5').policy_service_associate, 'Maria Santoss'); assert.equal(row('ReferenceData', '4').active, false);
});
test('merge validates its input', async () => {
  fresh();
  assert.equal((await call('POST', { body: { action: 'merge', category: 'associate', keep_id: '1', remove_ids: [] } })).code, 400);
  assert.equal((await call('POST', { body: { action: 'merge', category: 'associate', keep_id: '1', remove_ids: ['999'] } })).code, 404);
  assert.equal((await call('POST', { body: { action: 'merge', category: 'program', keep_id: '1', remove_ids: ['7'] } })).code, 404);   // item 1 is not a program
});

test('fix_unlisted points audits at a listed value', async () => {
  fresh(); globalThis.__REF.Audits.push(AU('a10', 'Cruz Juan Dela'));
  const r = await call('POST', { body: { action: 'fix_unlisted', category: 'associate', from: 'Cruz Juan Dela', to_id: '1' } });
  assert.equal(r.body.records_updated, 1); assert.equal(row('Audits', 'a10').policy_service_associate, 'Juan Dela Cruz');
});

test('bulk add: new, already-there, repeated, removed (restored) and too-long values', async () => {
  fresh();
  const r = await call('POST', { body: { action: 'bulk', category: 'associate', values: ['New One', 'new one', 'maria santos', 'Old Person', '  ', 'x'.repeat(101), 'Another  New'] } });
  assert.equal(r.code, 200); assert.equal(r.body.added, 2); assert.equal(r.body.skipped, 2); assert.equal(r.body.restored, 1); assert.equal(r.body.invalid, 1);
  assert.equal(row('ReferenceData', '6').active, true);
  assert.ok(globalThis.__REF.ReferenceData.some(x => x.value === 'Another New'));
});

test('add one: duplicates are refused, removed values come back', async () => {
  fresh();
  assert.equal((await call('POST', { body: { category: 'associate', value: 'JUAN dela cruz' } })).code, 409);
  const r = await call('POST', { body: { category: 'associate', value: 'Old Person' } });
  assert.equal(r.body.restored, true);
  assert.equal((await call('POST', { body: { category: 'nope', value: 'x' } })).code, 400);
});

test('every change is admin-only', async () => {
  fresh();
  for (const [m, b, q] of [['POST', { category: 'associate', value: 'Zed' }], ['POST', { action: 'bulk', category: 'associate', values: ['a'] }],
    ['PATCH', { id: '1', value: 'x' }], ['DELETE', {}, { id: '1' }]]) {
    assert.equal((await call(m, { body: b, query: q || {}, who: agent })).code, 403);
  }
});

test('remove several values at once: all are removed together, can be restored, and the audits keep their names', async () => {
  fresh();
  const r = await call('POST', { body: { action: 'remove_many', category: 'associate', ids: ['1', '3', '5'] } });
  assert.equal(r.code, 200); assert.equal(r.body.removed, 3);
  for (const id of ['1', '3', '5']) assert.equal(row('ReferenceData', id).active, false, id);
  assert.equal(row('ReferenceData', '2').active, true);                                  // the others stay
  assert.equal(globalThis.__REF.Audits.filter(a => a.policy_service_associate === 'Maria Santos').length, 2);   // audits untouched
  const list = await call('GET', { query: { admin: '1' } });
  assert.ok(!list.body.data.associate.some(i => ['Juan Dela Cruz', 'Maria Santos', 'Pedro Reyes'].includes(i.value)));
  assert.ok(list.body.removed.associate.some(i => i.value === 'Maria Santos'), 'listed under "removed"');
  assert.equal((await call('PATCH', { body: { id: '3', restore: true } })).code, 200);   // each one can be brought back
  assert.equal(row('ReferenceData', '3').active, true);
});

test('remove several values: validates its input and never touches another list', async () => {
  fresh();
  const bad = async body => (await call('POST', { body: { action: 'remove_many', category: 'associate', ...body } }));
  assert.equal((await bad({ ids: [] })).code, 400);
  assert.equal((await bad({})).code, 400);
  assert.equal((await bad({ ids: ['1', 'nope'] })).code, 404);
  assert.equal((await bad({ ids: ['7'] })).code, 404, 'id 7 belongs to another list');
  assert.equal((await bad({ ids: ['6'] })).code, 404, 'already removed');
  assert.equal((await bad({ ids: Array.from({ length: 1001 }, (_, i) => String(i)) })).code, 400);
  assert.equal(row('ReferenceData', '1').active, true, 'a refused request changes nothing');
  assert.equal(row('ReferenceData', '7').active, true);
  assert.equal((await call('POST', { body: { action: 'remove_many', category: 'ghost', ids: ['1'] } })).code, 400);
  assert.equal((await call('POST', { body: { action: 'remove_many', category: 'associate', ids: ['1'] }, who: agent })).code, 403);
  const dup = await call('POST', { body: { action: 'remove_many', category: 'associate', ids: ['1', '1', '3'] } });
  assert.equal(dup.body.removed, 2, 'a repeated id counts once');
});

test('names list: lists + audits merged with PSA / Adviser counts', async () => {
  fresh(); const r = await call('GET', { query: { names: '1' } });
  const juan = r.body.people.find(p => p.name === 'Juan Dela Cruz');
  assert.equal(juan.psa, 2); assert.equal(juan.listed, true);
  const ana = r.body.people.find(p => p.name === 'Ana Lim'); assert.equal(ana.adviser, 1);
  const ghost = r.body.people.find(p => p.name === 'Unlisted Person'); assert.equal(ghost.listed, false);
  assert.equal((await call('GET', { query: { names: '1' }, who: agent })).code, 403);
});

test('a built-in list can be deleted when no form uses it, and is then gone everywhere', async () => {
  fresh(); globalThis.__REF.ReferenceLists = []; globalThis.__REF.forms = [];
  let r = await call('POST', { body: { action: 'delete_list', key: 'insurer' } });
  assert.equal(r.code, 200);
  r = await call('GET', { query: { admin: '1' } });
  assert.ok(!('insurer' in r.body.data));
  r = await call('GET', { who: agent });
  assert.ok(!('insurer' in r.body.data));
  assert.ok('program' in r.body.data);
});

test('a built-in list still used by a form is refused', async () => {
  fresh(); globalThis.__REF.ReferenceLists = [];
  globalThis.__REF.forms = [{ id: 'psa', name: 'PSA Audit', kind: 'builtin', storage_tab: 'Audits', definition: { detailFields: [{ key: 'insurer', type: 'ref', ref: 'insurer', core: true, col: 'insurer' }] } }];
  const r = await call('POST', { body: { action: 'delete_list', key: 'insurer' } });
  assert.equal(r.code, 409);
});

test('rename a built-in list: only its name changes — key, values and usage counts stay; the new name is served to everyone', async () => {
  fresh();
  const r = await call('POST', { body: { action: 'rename_list', key: 'program', name: '  Business   Units ' } });
  assert.equal(r.code, 200); assert.deepEqual(r.body.list, { key: 'program', name: 'Business Units' });
  const adm = (await call('GET', { query: { admin: '1' } })).body;
  assert.deepEqual(adm.builtin_names, { program: 'Business Units' });
  assert.equal(adm.data.program.length, 3);                                   // the values are untouched
  assert.equal(adm.data.program.find(i => i.value === 'Scheme').uses, 8);                // 8 live PSA audits use it — same as before the rename
  const pub = (await call('GET', { who: agent })).body;
  assert.deepEqual(pub.builtin_names, { program: 'Business Units' });
  assert.equal(pub.data.program.length, 3);
  assert.deepEqual(pub.lists, []);                                            // it is still a built-in list, not a custom one
  // renaming again updates the same record instead of adding another
  await call('POST', { body: { action: 'rename_list', key: 'program', name: 'Teams' } });
  assert.equal(globalThis.__REF.ReferenceLists.filter(x => x.key === 'name_program').length, 1);
  assert.deepEqual((await call('GET', { who: agent })).body.builtin_names, { program: 'Teams' });
});

test('rename a built-in list: needs a name, refuses a name another list has, admin only', async () => {
  fresh();
  const rn = (key, name, who) => call('POST', { who, body: { action: 'rename_list', key, name } });
  assert.equal((await rn('insurer', '   ')).code, 400);
  assert.equal((await rn('insurer', 'x'.repeat(41))).code, 400);
  assert.equal((await rn('insurer', 'Programs')).code, 409);                  // another built-in list's name
  assert.equal((await rn('insurer', ' case types ')).code, 409);              // ignoring case and spacing
  assert.equal((await call('POST', { body: { action: 'create_list', name: 'Branches' } })).code, 200);
  assert.equal((await rn('insurer', 'Branches')).code, 409);                  // a list the admin created
  assert.equal((await rn('insurer', 'Carriers', agent)).code, 403);
  assert.equal((await rn('insurer', 'Insurers')).code, 200);                  // its own current name is fine
  assert.equal((await rn('program', 'Insurers')).code, 409);                  // …and now it is taken
  assert.equal((await call('POST', { body: { action: 'create_list', name: 'Carriers' } })).code, 200);
  assert.equal((await rn('insurer', 'Carriers')).code, 409);
});

test('a renamed built-in name is reserved: no new list can take it; renaming a custom list still works as before', async () => {
  fresh();
  await call('POST', { body: { action: 'rename_list', key: 'program', name: 'Departments' } });
  assert.equal((await call('POST', { body: { action: 'create_list', name: 'Departments' } })).code, 409);
  const made = (await call('POST', { body: { action: 'create_list', name: 'Branches' } })).body.list;
  assert.equal((await call('POST', { body: { action: 'rename_list', key: made.key, name: 'Offices' } })).code, 200);
  assert.equal((await call('POST', { body: { action: 'rename_list', key: made.key, name: 'Departments' } })).code, 409);
  assert.deepEqual((await call('GET', { who: agent })).body.lists, [{ key: made.key, name: 'Offices' }]);
});

test('a deleted built-in list cannot be renamed', async () => {
  fresh();
  assert.equal((await call('POST', { body: { action: 'delete_list', key: 'insurer' } })).code, 200);
  assert.equal((await call('POST', { body: { action: 'rename_list', key: 'insurer', name: 'Carriers' } })).code, 404);
});

/* ───────── designated colour per item (shown on the forms and in the records) ───────── */

test('item colours: an admin sets and clears one; everyone gets it with the list, the admin screen shows it', async () => {
  fresh();
  const set = await call('PATCH', { body: { id: '9', color: '#1E88E5' } });
  assert.equal(set.code, 200); assert.equal(set.body.item.color, '#1e88e5');          // stored lower-case
  assert.equal(row('ReferenceData', '9').color, '#1e88e5');
  // the plain list every signed-in user loads carries it — only on the items that have one
  const list = (await call('GET', { who: agent })).body.data.program;
  assert.equal(list.find(i => i.value === 'Scheme').color, '#1e88e5');
  assert.ok(list.filter(i => i.value !== 'Scheme').every(i => !('color' in i)));
  // …and the admin screen
  assert.equal((await call('GET', { query: { admin: '1' } })).body.data.program.find(i => i.id === '9').color, '#1e88e5');
  // "No color" clears it
  assert.equal((await call('PATCH', { body: { id: '9', color: '' } })).code, 200);
  assert.ok(!('color' in (await call('GET', { who: agent })).body.data.program.find(i => i.value === 'Scheme')));
});

test('item colours: only real #rrggbb colours, only admins, only active items', async () => {
  fresh();
  for (const bad of ['red', '#12', '#12345g', 'javascript:alert(1)', '#1e88e5; background:url(x)', 5]) {
    const r = await call('PATCH', { body: { id: '9', color: bad } });
    assert.equal(r.code, 400, String(bad)); assert.equal(row('ReferenceData', '9').color, undefined);
  }
  assert.equal((await call('PATCH', { body: { id: '9', color: '#1e88e5' }, who: agent })).code, 403);
  assert.equal((await call('PATCH', { body: { id: '6', color: '#1e88e5' } })).code, 404);   // a removed item
  // a damaged value in storage is served as "no colour", never passed on to the page
  row('ReferenceData', '9').color = 'url(javascript:1)';
  assert.ok(!('color' in (await call('GET', { who: agent })).body.data.program.find(i => i.value === 'Scheme')));
});

test('item colours: kept when the item is renamed, removed and brought back; can be given when adding', async () => {
  fresh();
  await call('PATCH', { body: { id: '5', color: '#e53935' } });
  assert.equal((await call('PATCH', { body: { id: '5', value: 'Pedro A. Reyes' } })).code, 200);
  assert.equal(row('ReferenceData', '5').color, '#e53935');
  assert.equal((await call('DELETE', { query: { id: '5' } })).code, 200);
  assert.equal((await call('PATCH', { body: { id: '5', restore: true } })).code, 200);
  assert.equal((await call('GET', { who: agent })).body.data.associate.find(i => i.id === '5').color, '#e53935');
  // add one with a colour / bad colour refused / bulk add has none
  const add = await call('POST', { body: { category: 'program', value: 'Team 9', color: '#8E24AA' } });
  assert.equal(add.code, 200); assert.equal(add.body.item.color, '#8e24aa');
  assert.equal((await call('POST', { body: { category: 'program', value: 'Team 10', color: 'purple' } })).code, 400);
  assert.equal((await call('POST', { body: { action: 'bulk', category: 'program', values: ['Team 11'] } })).code, 200);
  assert.ok(!('color' in (await call('GET', { who: agent })).body.data.program.find(i => i.value === 'Team 11')));
});
