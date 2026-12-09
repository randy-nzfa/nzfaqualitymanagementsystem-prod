/**
 * Load speed: the first screen must not wait for third-party scripts, the stylesheets are pre-built and fingerprinted, and
 * they are cached for a year. Guards against someone editing styles or class names without rebuilding (npm run build:assets).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
const html = read('public/index.html');
const head = html.split('</head>')[0];
const md5 = f => crypto.createHash('md5').update(fs.readFileSync(path.join(root, 'public', f))).digest('hex').slice(0, 10);

test('assets: no Tailwind "Play CDN" script and no run-time Tailwind configuration in the page', () => {
  assert.ok(!/cdn\.tailwindcss\.com/.test(html), 'the CDN is gone');
  assert.ok(!/tailwind\.config/.test(html), 'no run-time config');
  assert.ok(!head.includes('preconnect" href="https://cdn.tailwindcss.com'), 'no preconnect to it either');
});

test('assets: the page links the pre-built stylesheets with a hash that matches the files (rebuild with npm run build:assets if this fails)', () => {
  for (const f of ['site.css', 'tailwind.css']) {
    const m = head.match(new RegExp(`<link rel="stylesheet" href="/${f.replace('.', '\\.')}\\?v=([0-9a-f]+)">`));
    assert.ok(m, `${f} is linked with a version`);
    assert.equal(m[1], md5(f), `${f}: the version in index.html matches the file`);
  }
  assert.ok(head.indexOf('/site.css?v=') < head.indexOf('/tailwind.css?v='), 'tailwind.css comes last, as the CDN styles used to');
  assert.ok(fs.statSync(path.join(root, 'public', 'tailwind.css')).size < 120 * 1024, 'the stylesheet stays small');
});

test('assets: tailwind.css is up to date with the classes used in the page', () => {
  const tmp = path.join(os.tmpdir(), `tw-${process.pid}.css`);
  const bin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tailwindcss.cmd' : 'tailwindcss');
  execFileSync(bin, ['-c', 'tailwind.config.js', '-i', 'tailwind.input.css', '-o', tmp, '--minify'], { cwd: root, stdio: 'pipe' });
  const fresh = fs.readFileSync(tmp, 'utf8'); fs.unlinkSync(tmp);
  assert.equal(fresh, read('public/tailwind.css'), 'public/tailwind.css is stale — run: npm run build:assets');
  // the custom colours and the kinds of classes the page relies on are really in there
  for (const needle of ['.bg-navy', '.text-coral', '.md\\:grid-cols-2', '.max-w-\\[95vw\\]', '.bg-coral\\/15', '.hover\\:bg-gray-50:hover']) assert.ok(fresh.includes(needle), needle);
});

test('assets: icons and fonts do not hold up the first paint, Chart.js is deferred, the Excel reader is not loaded up front', () => {
  for (const url of ['https://cdnjs.cloudflare.com/ajax/libs/font-awesome', 'https://fonts.googleapis.com/css2']) {
    const re = new RegExp(`<link rel="preload" as="style" href="${url.replace(/[./]/g, '\\$&')}[^"]*" onload="this\\.onload=null;this\\.rel='stylesheet'">`);
    assert.ok(re.test(head), url + ' loads without blocking');
    assert.ok(new RegExp(`<noscript><link rel="stylesheet" href="${url.replace(/[./]/g, '\\$&')}`).test(head), url + ' has a no-script fallback');
    assert.ok(!new RegExp(`<link[^>]+rel="stylesheet"[^>]+href="${url.replace(/[./]/g, '\\$&')}`).test(head.replace(/<noscript>[\s\S]*?<\/noscript>/g, '')), url + ' is not a blocking stylesheet');
  }
  assert.ok(head.includes('chart.umd.min.js" defer'));
  assert.ok(!/<script[^>]+src=[^>]*(?<!chart\.umd\.min)\.js/.test(head.replace(/<script src="https:\/\/cdn\.jsdelivr\.net\/npm\/chart\.js[^>]*>/, '')), 'no other script is fetched before the page starts');
});

test('assets: the fingerprinted files are cached for a year; the page itself is always re-checked', () => {
  const v = JSON.parse(read('vercel.json'));
  const rule = src => v.headers.find(h => h.source === src);
  assert.match(rule('/(site|tailwind).css').headers.find(h => h.key === 'Cache-Control').value, /max-age=31536000, immutable/);
  assert.ok(!v.headers.some(h => /index|\(\.\*\)|^\/$/.test(h.source)), 'index.html keeps the default (revalidate on every visit)');
});
