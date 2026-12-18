/**
 * The assistant answers from Help & FAQs — the same entries the Help page shows.
 * The page code is loaded straight from public/index.html (the HELP and HELPBOT blocks) into a bare VM.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(here, '..', 'public', 'index.html'), 'utf8');
const pick = (a, b) => html.split(a)[1].split(b)[0];

const mk = o => ({ role: '', admin: false, auditor: false, staff: false, agent: false, member: false, seesAll: false, seesOwn: false, canRaise: false, roleNames: [], allForms: [], ownForms: [], ...o });
const ACCOUNTS = {
  admin: { c: mk({ role: 'admin', admin: true, staff: true }), nav: ['dashboard', 'submit', 'records', 'disputes', 'users', 'reference', 'forms', 'password-requests', 'activity', 'settings'] },
  agent: { c: mk({ role: 'viewer_l1', agent: true, seesOwn: true, canRaise: true }), nav: ['my-dashboard', 'my-records', 'my-disputes'] }
};
/** the page code with `who` as the signed-in account */
function bot(who) {
  const a = ACCOUNTS[who];
  const ctx = vm.createContext({ helpContext: () => a.c, navItems: () => [...a.nav.map(id => [id, id, '']), ['help', 'Help', '']] });
  vm.runInContext(pick('/* HELP-START */', '/* HELP-END */') + '\n' + pick('/* HELPBOT-START */', '/* HELPBOT-END */') +
    '\nthis.f = { helpBotLocal, helpBotFallback, helpBotFind, helpBotOpenRequest, helpBotText };', ctx);
  return ctx.f;
}

test('a question that is plainly one of the FAQs is answered from it, in the chat\'s format', () => {
  const b = bot('admin');
  const pass = b.helpBotLocal('What counts as a pass?');
  assert.ok(pass && /\*\*What counts as a pass\?\*\*/.test(pass.reply) && /85%/.test(pass.reply) && /From Help & FAQs/.test(pass.reply));
  assert.doesNotMatch(pass.reply, /<\/?[a-z]/i, 'no HTML leaks into the chat');
  assert.equal(JSON.stringify(pass.suggestions), JSON.stringify(['Open Help & FAQs']));
  const pw = b.helpBotLocal('I forgot my password');
  assert.ok(pw && /Forgot Password\?/.test(pw.reply));
  assert.match(b.helpBotLocal('I forgot my password. What do I do?').reply, /Password Resets/, 'an admin is told where the request appears');
  assert.match(bot('agent').helpBotLocal('I forgot my password').reply, /admin sets a new password/, 'other accounts get their own wording');
});

test('opening Help: "open help", "FAQs", "help & faqs" — but a bare "help" and other questions keep their usual answer', () => {
  const b = bot('admin');
  for (const t of ['open help', 'Open Help & FAQs', 'FAQs', 'faq', 'help & faqs', 'go to the help page', 'show the user guide', 'Take me to FAQs?']) assert.ok(b.helpBotOpenRequest(t), t);
  for (const t of ['help', 'What can you help with?', 'help me with my password', 'How do I raise a dispute?', 'open the records']) assert.ok(!b.helpBotOpenRequest(t), t);
  const r = b.helpBotLocal('open help');
  assert.equal(r.open, true); assert.match(r.reply, /Help & FAQs/);
  assert.equal(b.helpBotLocal('help'), null);
});

test('questions about the numbers, and questions the assistant already answers, are not taken over by Help', () => {
  const b = bot('admin');
  for (const q of ['What is my average score?', 'How many audits this month?', 'Who has the lowest score?', 'Show my latest audits', 'trend for 2026']) {
    assert.equal(b.helpBotFind(q), null, q);
    assert.equal(b.helpBotLocal(q), null, q);
  }
  // a loose match is never answered straight from Help — the assistant answers first
  assert.equal(b.helpBotLocal('How do I change my password?'), null);
  assert.equal(b.helpBotLocal('How do I raise a dispute?'), null);
  assert.equal(b.helpBotLocal('hello there'), null);
});

test('when the assistant recognised nothing, a fitting Help entry is offered instead of "I\'m not sure"', () => {
  const b = bot('admin');
  const dm = b.helpBotFallback('can I use dark mode on this site');
  assert.ok(dm && /dark mode/i.test(dm.reply), 'dark mode FAQ');
  const out = b.helpBotFallback('numbers look out of date');
  assert.ok(out && /out of date/i.test(out.reply));
  assert.equal(b.helpBotFallback('zzqx blorptang wibble'), null, 'gibberish still gets the usual reply');
  assert.equal(b.helpBotFallback('banana'), null);
});

test('Help answers fit the account: the guides an account does not have are never offered', () => {
  const admin = bot('admin').helpBotFallback('where can I approve a pending user account in user management');
  assert.ok(admin && /User Management/.test(admin.reply));
  const agent = bot('agent').helpBotFallback('where can I approve a pending user account in user management');
  assert.ok(!agent || !/User Management/.test(agent.reply), 'an agent has no User Management guide');
});

test('Help text converts to the chat format: bold, italics and lists', () => {
  const b = bot('admin');
  const t = b.helpBotText('<b>Hi</b> and <i>there</i> &amp; more<ol class="x"><li>one</li><li>two</li></ol>');
  assert.match(t, /\*\*Hi\*\*/); assert.match(t, /\*there\*/); assert.match(t, /& more/);
  assert.match(t, /- one\n- two/);
});

test('the page wires it up: Help first for FAQs, the server flag for the fallback, the profile menu has no second Help link', () => {
  assert.ok(html.includes('const help = helpBotLocal(text);'));
  assert.ok(html.includes("json.mode !== 'ai' && json.unmatched ? helpBotFallback(text) : null"));
  assert.ok(html.includes("changeView('help'); if(window.innerWidth < 768) toggleChatbot(false)"));
  assert.ok(!html.includes("closeHeaderUserMenu(); changeView('help')"));
});
