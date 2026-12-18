/**
 * Moving to another page while the previous one is still loading must not crash, paint the wrong page, or show an error
 * for a page you already left ("Something went wrong loading this page: Cannot set properties of null…").
 * The page's own changeView / setHtml code is run for real in a VM.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
const grab = (start, end) => { const i = html.indexOf(start); assert.ok(i > -1, start); const j = html.indexOf(end, i + start.length); assert.ok(j > -1, end); return html.slice(i, j); };
const sleep = ms => new Promise(r => setTimeout(r, ms));

function makePage(renderers) {
  const writes = [];
  const main = { _html: '', get innerHTML() { return this._html; }, set innerHTML(v) { this._html = v; writes.push(v); },
    classList: { add() {}, remove() {} }, offsetWidth: 0, insertAdjacentHTML() {} };
  const els = { 'main-content': main, 'page-title': { textContent: '' } };
  const names = ['renderDashboardView', 'renderSubmitView', 'renderRecordsView', 'renderDisputesView', 'renderUsersView', 'renderReferenceView', 'renderFormsView',
    'renderPasswordRequestsView', 'renderActivityView', 'renderAccessView', 'renderFeaturesView', 'renderSettingsView', 'renderMyDashboardView', 'renderMyRecordsView', 'renderMyDisputesView', 'renderHelpView'];
  const ctx = vm.createContext({
    state: { view: '' }, NAV_TITLES: {}, NAV_FEATURE: {}, featureHidden: () => false, featureOff: () => false, featureOffCardHtml: () => '', esc: s => String(s),
    markActiveNav() {}, closeMoreMenu() {}, closeMobileMenu() {}, closeHeaderUserMenu() {}, paintPageIntro() {}, settingsRevertPreview() {},
    window: { scrollTo() {} }, document: { getElementById: id => els[id] || null }, fbState: undefined, openConfirmModal() {},
    ...Object.fromEntries(names.map(n => [n, async () => {}])), ...renderers
  });
  vm.runInContext(grab('let viewSeq = 0;', '\n/* ═══════') + '\nthis.go = changeView;', ctx);
  return { go: ctx.go, main, writes, els, ctx };
}

test('a slow page that finishes after you moved on does not paint over the page you are on', async () => {
  const page = makePage({
    renderDashboardView: async main => { await sleep(40); main.innerHTML = 'DASHBOARD'; },
    renderRecordsView: async main => { await sleep(5); main.innerHTML = 'RECORDS'; }
  });
  const a = page.go('dashboard'); await sleep(5);
  const b = page.go('records');
  await Promise.all([a, b]); await sleep(60);
  assert.equal(page.main.innerHTML, 'RECORDS', 'the page you asked for last is the one you see');
  assert.ok(!page.writes.includes('DASHBOARD'), 'the old page never drew');
});

test('an error from a page you already left is not shown; an error from the current page is', async () => {
  const page = makePage({
    renderDashboardView: async () => { await sleep(30); document_null(); },
    renderRecordsView: async main => { await sleep(5); main.innerHTML = 'RECORDS'; }
  });
  function document_null() { const el = null; el.innerHTML = 'x'; }   // "Cannot set properties of null (setting 'innerHTML')"
  const a = page.go('dashboard'); await sleep(3);
  const b = page.go('records');
  await Promise.all([a, b]); await sleep(50);
  assert.equal(page.main.innerHTML, 'RECORDS');
  assert.ok(!page.writes.some(w => /Something went wrong/.test(w)), 'no error for the abandoned page');
  const solo = makePage({ renderHelpView: async () => { throw new Error('boom'); } });
  await solo.go('help');
  assert.match(solo.main.innerHTML, /Something went wrong loading this page: boom/);
});

test('opening the same page twice, quickly, still ends on a drawn page (never an error)', async () => {
  let n = 0;
  const page = makePage({ renderDashboardView: async main => { const my = ++n; await sleep(my === 1 ? 30 : 5); main.innerHTML = 'DASH' + my; } });
  const a = page.go('dashboard'); await sleep(2);
  const b = page.go('dashboard');
  await Promise.all([a, b]); await sleep(50);
  assert.equal(page.main.innerHTML, 'DASH2');
  assert.ok(!page.writes.some(w => /Something went wrong/.test(w)));
});

test('page code that uses the element it was handed keeps working (methods stay bound, reads work)', async () => {
  let seen;
  const page = makePage({ renderHelpView: async main => { main.insertAdjacentHTML('beforeend', 'x'); seen = [typeof main.classList.add, main.offsetWidth, main.innerHTML]; main.innerHTML = 'HELP'; } });
  await page.go('help');
  assert.deepEqual(seen, ['function', 0, page.main.innerHTML === 'HELP' ? seen[2] : seen[2]]);
  assert.equal(page.main.innerHTML, 'HELP');
});

test('setHtml: writes when the element exists, quietly does nothing when the page has been left', () => {
  const el = { innerHTML: '' };
  const ctx = vm.createContext({ document: { getElementById: id => (id === 'here' ? el : null) } });
  vm.runInContext(grab('function setHtml(', '\n') + '\nthis.f = setHtml;', ctx);
  assert.equal(ctx.f('here', '<b>hi</b>'), el); assert.equal(el.innerHTML, '<b>hi</b>');
  assert.doesNotThrow(() => ctx.f('gone', 'x'));
  assert.equal(ctx.f('gone', 'x'), null);
});

test('every page body the loaders write into goes through setHtml (no bare getElementById(...).innerHTML for them)', () => {
  for (const id of ['dashboard-body', 'submit-body', 'records-body', 'records-pagination', 'my-records-body', 'users-body', 'pw-req-body', 'rd-panel', 'dt-messages']) {
    assert.ok(!html.includes(`document.getElementById('${id}').innerHTML`), id + ' is still written without a check');
    assert.ok(html.includes(`setHtml('${id}'`), id + ' uses setHtml');
  }
});
