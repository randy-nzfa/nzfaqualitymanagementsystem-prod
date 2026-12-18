// Builds public/tailwind.css (the pre-built replacement for the Tailwind "Play CDN" script) and stamps a content hash on the
// stylesheet links in public/index.html, so the browser can keep them for a year and still pick up every change at once.
//   npm run build:assets      ← run after changing public/site.css, tailwind.config.js, or any class names in public/index.html
import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tailwindcss.cmd' : 'tailwindcss');
if (!fs.existsSync(bin)) { console.error('Run "npm install" first (tailwindcss is a dev dependency).'); process.exit(1); }
execFileSync(bin, ['-c', 'tailwind.config.js', '-i', 'tailwind.input.css', '-o', 'public/tailwind.css', '--minify'], { cwd: root, stdio: 'inherit' });

const hash = file => crypto.createHash('md5').update(fs.readFileSync(path.join(root, 'public', file))).digest('hex').slice(0, 10);
const indexPath = path.join(root, 'public', 'index.html');
let html = fs.readFileSync(indexPath, 'utf8');
for (const file of ['site.css', 'tailwind.css']) {
  const re = new RegExp(`href="/${file.replace('.', '\\.')}(\\?v=[0-9a-f]+)?"`);
  if (!re.test(html)) throw new Error(`index.html has no link to /${file}`);
  html = html.replace(re, `href="/${file}?v=${hash(file)}"`);
}
fs.writeFileSync(indexPath, html);
console.log('stylesheet links updated:', ['site.css', 'tailwind.css'].map(f => `${f}?v=${hash(f)}`).join(', '));
