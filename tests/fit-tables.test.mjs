/** Records, My Records and Activity Log: the whole table fits the card (no sideways scrolling); on a phone every row is a small labelled card. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'index.html'), 'utf8');
const grab = (start, end) => { const i = html.indexOf(start); assert.ok(i > -1, start); const j = html.indexOf(end, i); assert.ok(j > i, end); return html.slice(i, j); };

test('fit tables: Records, My Records and the Activity Log are fit-tables; their tables are the same data tables as before', () => {
  for (const id of ['records-body', 'my-records-body', 'act-body']) assert.ok(html.includes(`<div id="${id}" class="card overflow-x-auto fit-table"></div>`), id);
  assert.equal((html.match(/class="card overflow-x-auto fit-table"/g) || []).length, 3, 'no other table is touched');
  assert.ok(grab('function actRender()', 'const actRole').includes('<table class="data-table whitespace-nowrap">'), 'the renderer is unchanged — the CSS does the work');
  assert.ok(grab("setHtml('records-body', `<table class=\"data-table\"><thead><tr><th>Associate</th>", '</tbody></table>`').length > 0);
});

test('fit tables: the CSS lets text wrap (including the cells forced to one line or cut off), keeps the View / Print buttons together, and stacks rows on a phone', () => {
  const css = grab('/* Records, My Records and Activity Log: the whole table fits the card', '/* ── Dialogs & toasts');
  const rule = sel => { const m = css.match(new RegExp(sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*\\{([^}]*)\\}')); assert.ok(m, sel); return m[1]; };
  const td = rule('html body .fit-table table.data-table td');
  for (const need of ['white-space:normal !important', 'overflow:visible !important', 'text-overflow:clip !important', 'max-width:none !important', 'overflow-wrap:break-word']) assert.ok(td.includes(need), need);   // beats .whitespace-nowrap, .truncate and .max-w-[22rem]
  assert.ok(!td.includes('anywhere'), 'words stay whole; only an oversized string is broken');
  assert.ok(rule('html body .fit-table table.data-table td.text-right').includes('white-space:nowrap !important'));
  assert.ok(rule('html body .fit-table table.data-table th').includes('white-space:normal'));
  const mobile = css.slice(css.indexOf('@media (max-width:720px)'));
  assert.ok(mobile.includes('thead{ display:none; }') && mobile.includes('content:attr(data-label)') && mobile.includes('td[data-label=""]::before{ display:none; }'));
  assert.ok(/tr\{ display:block; width:100%; box-sizing:border-box; \}/.test(mobile), 'padding never makes a row wider than the screen');
  assert.ok(mobile.includes('html.dark .fit-table'), 'dark mode');
});

test('fit tables: every cell learns its column name (for the phone layout), once per drawn table', () => {
  const mkTable = (heads, rows, done = false) => {
    const t = { attrs: done ? { 'data-labelled': '1' } : {}, setAttribute(k, v) { this.attrs[k] = v; },
      querySelectorAll(sel) { return sel === 'thead th' ? heads.map(h => ({ textContent: ' ' + h + ' ' })) : sel === 'tbody tr' ? trs : []; } };
    const trs = rows.map(cells => ({ children: cells.map(() => ({ attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } })) }));
    t.trs = trs; return t;
  };
  const fresh = mkTable(['When', 'User', ''], [[1, 2, 3], [1, 2, 3]]), old = mkTable(['A'], [[1]], true);
  const ctx = vm.createContext({ document: {} });
  vm.runInContext(grab('function fitTableLabels(', '(() => {   // the tables are drawn again'), ctx);
  const root = { querySelectorAll: sel => { assert.equal(sel, '.fit-table table.data-table:not([data-labelled])'); return [fresh, old].filter(t => !t.attrs['data-labelled']); } };
  ctx.fitTableLabels(root);
  assert.deepEqual(fresh.trs.map(r => r.children.map(c => c.attrs['data-label'])), [['When', 'User', ''], ['When', 'User', '']], 'trimmed header text; the buttons column gets an empty label');
  assert.equal(fresh.attrs['data-labelled'], '1'); assert.equal(old.trs[0].children[0].attrs['data-label'], undefined, 'a table already labelled is left alone');
  const extra = mkTable(['A'], [[1, 2]]); ctx.fitTableLabels({ querySelectorAll: () => [extra] });
  assert.deepEqual(extra.trs[0].children.map(c => c.attrs['data-label']), ['A', ''], 'a cell with no header gets an empty label rather than "undefined"');
});

test('fit tables: the labels follow every redraw (sorting, filtering, "Load more") through one observer on the page content', () => {
  const src = grab('(() => {   // the tables are drawn again', '/* ── User Management page');
  assert.ok(src.includes("getElementById('main-content')") && src.includes('childList:true, subtree:true') && src.includes('requestAnimationFrame'));
  assert.ok(!src.includes('attributes'), 'it watches what is drawn, not its own labels, so it cannot loop');
  let observed, cb; const calls = [];
  const ctx = vm.createContext({ document: { getElementById: () => ({ id: 'm' }) }, window: { MutationObserver: class { constructor(f) { cb = f; } observe(el, o) { observed = [el, o]; } } }, MutationObserver: class { constructor(f) { cb = f; } observe(el, o) { observed = [el, o]; } },
    requestAnimationFrame: f => { calls.push(f); return calls.length; }, fitTableLabels: r => calls.push(['labels', r.id]) });
  vm.runInContext(src, ctx);
  assert.deepEqual(JSON.parse(JSON.stringify(observed[1])), { childList: true, subtree: true });
  cb(); cb(); assert.equal(calls.filter(c => typeof c === 'function').length, 1, 'many changes in a row → one pass');
  calls[0](); assert.deepEqual(calls.filter(c => Array.isArray(c)), [['labels', 'm']]);
});
