# PSA Audit Hub

One merged app (System + Portal) running on **Vercel serverless functions**, with all of its data in a
**Neon PostgreSQL** database. Everything the system stores — users, audits, disputes, checklists, forms,
settings — is in ordinary database tables (see `db/schema.sql`).

Everyone signs in at the same URL. What they see depends on their role:

| Role      | Access |
|-----------|--------|
| `admin`   | Everything — submit audits, records, disputes, user management, reference data, password resets |
| `auditor` | Submit audits, records, disputes inbox |
| `member` | **Custom roles** — no built-in access; the account sees only what the roles an admin assigned allow (see *Custom roles* below). Replaces the retired Viewer L2 |
| `viewer_l1` | Agent level — sees **only** the audits whose name matches the account's complete name: PSA records, Adviser records, or both, depending on where the name appears. Also gets My Stats and My Disputes |
| `psa` / `adviser` | Older personal-portal roles — still work for existing accounts, but are no longer offered for new ones |

**Creating an account:** people register with their **work email** (see *Work-email registration* below). The sign-up form
asks for Work email, Complete name (filled in from the address when it looks like `first.last@company.com`, and always
editable), Username and Password. The account starts as `pending`; an admin approves it in *User Management* and picks
**Associate**, or **Custom roles** and ticks the role(s) to give. For Associate the complete name is matched (ignoring
capitalisation and extra spaces) against the *Policy Service Associate* and *Adviser* columns of the audit records.

---

## 1. Set up the database (Neon)

You only need to do this once per environment.

1. Sign in at https://console.neon.tech and click **Create project** (or **New project**).
2. **Project name:** anything you will recognise (e.g. `qms-prod`; use a `-test` name for a practice project).
3. **Region:** choose the one **closest to the people who use the system**. For New Zealand that is *AWS Asia Pacific (Sydney)*
   when your account offers it, otherwise *Singapore*. **A project's region cannot be changed later** — moving means creating a
   new project and copying the data across (see *Backups and moving the database*).
4. Open the project's **Connect** dialog, switch **Connection pooling ON** and copy the connection string. It starts with
   `postgresql://` and its host contains `-pooler`. It contains your database password — **never paste it into chat, e-mail or GitHub.**
5. That's all. **You do not create tables by hand**: the first time the app runs it creates every missing table (`db/schema.sql`,
   every statement is `IF NOT EXISTS`, so it is safe to run again). If you prefer, you can run `db/schema.sql` yourself in
   Neon's **SQL Editor** first.
6. To check your connection from your own computer (Node 20.6 or newer): put `DATABASE_URL` in a `.env` file and run
   `npm install && npm run db:check`. It says whether it connected, whether the connection is pooled, and how many tables and rows
   there are — it never prints the password.

> **Real client data and the region.** If a client requires their data to stay in a particular country, confirm the region
> *before* loading real records. Build and test with sample data only until then.

---

## 2. Environment variables

Copy `.env.example` to `.env` for local testing, and set the same values in Vercel (Project → Settings → Environment Variables).

| Variable | What to put |
|---|---|
| `DATABASE_URL` | The **pooled** Neon connection string from step 1 |
| `SESSION_SECRET` | **Required.** A long random string, at least 16 characters (e.g. run `openssl rand -hex 32`) — signs sign-in tokens. There is no built-in default: without it the app refuses to run, because a default written in the code would let anyone forge a login. |
| `FIRST_ADMIN_USERNAME` | The username of the first administrator. **Required.** |
| `FIRST_ADMIN_PASSWORD` | Its password, **at least 8 characters**. **Required** — there is no built-in default password; without these two variables the app refuses to start and says so. |
| `FIRST_ADMIN_EMAIL` | Optional |
| `APP_TIMEZONE` | Time zone used to decide what "today" is for the dispute window (IANA name). Use `Pacific/Auckland` for a New Zealand team. Default `Asia/Manila`. |
| `ANTHROPIC_API_KEY`, `CHATBOT_MODEL`, `CHATBOT_DAILY_LIMIT` | Optional — see *Portal Assistant* below |

**The first administrator.** The first time any API route runs against an empty database, it creates the administrator from
`FIRST_ADMIN_USERNAME` / `FIRST_ADMIN_PASSWORD`. Everyone else is created through the app (sign-up + approval, or
*User Management*). This account is special in one way: it is the **only** account allowed to *import old audit records*
(see below), and the server checks that on every request. Keep its username as it is, and change its password after the first
sign-in (user menu → Change Password).

---

## 3. Push to GitHub

```bash
git init
git add .
git commit -m "Initial commit — PSA Audit Hub"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/YOUR_REPO.git
git push -u origin main
```

(Create the empty repo on GitHub first — github.com/new. `.env` is in `.gitignore`; never commit it.)

---

## 4. Deploy to Vercel

1. Go to https://vercel.com/new and import the GitHub repo.
2. Before clicking Deploy, open **Environment Variables** and add the variables from section 2.
3. Click **Deploy**.
4. **Function region.** `vercel.json` runs the server code in **Singapore (`sin1`)** so it sits next to a Singapore database.
   If your Neon project is in Sydney, change it to `["syd1"]` in `vercel.json` and redeploy. The two should always match —
   every page makes several database calls, and distance is what makes them slow.
5. Open the URL and sign in with `FIRST_ADMIN_USERNAME` / `FIRST_ADMIN_PASSWORD`.

Every later `git push` to `main` redeploys automatically. Vercel's free (Hobby) plan allows 12 serverless functions per
project; this project uses 11 (the files in `api/` that do not start with `_`) — keep that in mind before adding a new
top-level file there.

---

## 5. Work-email registration

New people register themselves with their **company email address**; you decide which domains are accepted.

**Set the allowed domains.** Sign in as an Executive Administrator → **Sign-up & Import** → *Company email domains allowed to
register* → type a domain such as `company.com` (no `@`) → **Add domain**. Add as many as you need (for example
`companya.com`, `companyb.co.nz`). Matching is exact and ignores capitalisation: `mail.company.com` is **not** `company.com`.
**While the list is empty nobody can register.** Removing a domain stops *new* sign-ups from it; existing accounts stay.

**What the person sees.** As they type their email the form checks it straight away: an address outside the allowed domains is
refused with a clear message. If the address looks like `first.last@company.com` (also `first_last@` or `first-last@`), their
**complete name is filled in** ("Maria Santos"). Addresses like `msantos@` or `maria.s@` cannot give a reliable name, so the box
stays empty and they type it. The name is **always editable** — it must match how they appear in the audit records, because
that is how an Associate is connected to their own audits.

**You still approve everyone.** Every new account starts as `pending` and cannot sign in until an administrator approves it in
*User Management* (the list shows each person's email and complete name, so a wrong name or an unexpected address is easy to spot).
An allowed domain does **not** prove the person owns that mailbox — somebody could type a colleague's address — so
the approval step is the safeguard. (A verification link sent to the mailbox can be added later; it needs an email service.)

Accounts you create yourself in *User Management* do not need an email, and are not limited to the allowed domains.
Each email can be used by one account only.

---

## 6. Importing old PSA and Adviser audits

Only the administrator created from `FIRST_ADMIN_USERNAME` sees the import (Sign-up & Import → *Import old audit records*).
It exists to carry the old Google Sheet's audits across once, or again later if more turn up.

1. In the old Google Sheet open the **Audits** tab (PSA) or the **AdviserAudits** tab, then **File → Download → Comma Separated
   Values (.csv)**. Use the download, not copy-and-paste: long comments can contain line breaks that a paste would split.
2. In the system choose *PSA audits* or *Adviser audits*, then **Choose the .csv file**. The page reads the file in your browser
   and shows how many rows it found. (It checks that the file is the right tab — for example it will tell you if you picked the
   Adviser file under PSA.)
3. Click **Import**. Rows are sent in batches of 250 and a progress bar shows how far it is. Keep the page open until it ends.
4. Read the summary: **Imported**, **Already there**, **Deleted rows left out**, **Not imported**.

How the import behaves:

* **Nothing is guessed.** A row with an invalid date (the file must use `YYYY-MM-DD`; `6/9/2025` is refused because it could mean
  June 9 *or* September 6), a score that is not a number, JSON that is broken, or no id, is **not imported**. It is listed with its
  row number in the sheet and the reason; **Download list** saves that list. Fix those rows in the sheet, export again and
  import again — rows already imported are simply skipped.
* **Safe to repeat.** A record whose id already exists is never overwritten or duplicated, so uploading the same file twice is harmless.
* **Deleted rows are left out.** Rows with a date in `deleted_at` (deleted in the old sheet) are not imported.
* **Old and new records live together.** Imported audits are ordinary rows in the same tables as audits saved in the system, so they
  appear in Records, dashboards, scores, disputes and each person's *My Records*. New audits always get ids that sort after the old ones.
* **Names must match.** An Associate sees their old audits through their complete name, so the name they confirm at sign-up must be
  spelled like `policy_service_associate` (PSA) or `adviser_name` (Adviser) in the old data.
* **Two kinds of old rows.** Older rows only have the five criteria scores; newer rows (Form Builder era) also carry the answers.
  Both load into the same table. If a heading appears twice in the sheet (the old Audits tab repeats `details` and `form_version`),
  the first cell that has a value is used.
* Each batch that changes something is recorded in the **Activity Log**.

---

## 7. Feature switches (environment administrator only)

The administrator account created from `FIRST_ADMIN_USERNAME` has an extra menu item, **Feature Switches**. It lists the parts of
the system that can be switched **off** while they are being fixed or are not needed, each with an On/Off switch and an optional
**message for people**.

**What "off" does.** Everyone else stops seeing the feature (its menu entry, page and buttons) **and the server refuses its requests**, so
it cannot be reached through an old open tab, a bookmark or a hand-made request. If somebody still tries, they see your message (or
"This feature is switched off for now."). Your own account still sees and can use the feature, marked **off**, with a banner on
the page. Other administrators — Executive and Operations — are treated like everyone else. A change reaches everyone within a few
seconds (the browser re-checks every 30 seconds and whenever the person comes back to the tab).

| Switch | What it removes | Still works while it is off |
|---|---|---|
| **Sign up** | Registering from the login page | Existing accounts; creating accounts in User Management |
| **Forgot password** | The link and sending reset requests | The Password Resets page for administrators |
| **Profile photo** | Adding or changing a picture | Pictures already set |
| **Submit Audit** | Saving new PSA, Adviser and custom-form audits | Reading, printing and editing existing records |
| **Dashboards** | Dashboard, My Stats and their charts | Everything else |
| **Recycle Bin** | Opening the bin, restoring, deleting for good | Normal Records; moving a record to the bin |
| **Disputes** | Raising, answering, resolving, the notification bell | The audit records themselves |
| **Dispute evidence files** | Attaching and downloading files in a dispute | The disputes themselves |
| **Audit Checklists** | Uploading and using the PSA, Adviser and form checklists | Submitting audits without a checklist |
| **Portal Assistant** | The chat button and its answers | Everything else |
| **Reference Data** | The page, and adding / renaming / removing values | The dropdowns everyone uses keep their values |
| **Form Builder** | Creating, editing, copying, importing, deleting forms | People can still submit audits on existing forms |
| **User Management** | Approving, editing, removing accounts and custom roles | Everyone's own sign-in |
| **Password Resets** | The Password Reset Requests page | People can still request a reset (unless *Forgot password* is off) |
| **Activity Log** | The history page | Activities are still recorded |

Things worth knowing:

* **You cannot lock yourself out.** The Feature Switches page and the sign-up domains page are never switchable, and your account always
  passes every switch, so you can always turn things back on.
* **Switch off *User Management* with care**: nobody but you can then approve new sign-ups until it is on again.
* **Dashboards** also covers the dashboard preview and chart choices on the Settings page, and **Disputes** also covers the dispute-window
  setting there, because they use the same part of the server.
* **The message** (up to 200 characters) is plain text, shown when somebody opens the page or tries the action; the login page shows the
  *Sign up* and *Forgot password* messages under the form.
* Each switch is stored in the `app_settings` table (key `feature_switches`); every change is written to the **Activity Log**.
* **Adding a switch for a new feature:** add it to `FEATURES` in `api/_features.js`, put `if (await featureBlocked(req, res, 'your_id')) return;` at the
  top of the route that serves it, and — for a menu page — list its menu id in `NAV_FEATURE` in `public/index.html`. The test suite
  fails if a switch exists that no route enforces, or a route names a switch that does not exist.

---

## 8. Speed

What the system does to load quickly, and what still depends on the hosting:

* **No heavy scripts before the first screen.** The Tailwind "Play CDN" script (large, and it works out styles in the browser on every
  change) was replaced by a pre-built stylesheet, `public/tailwind.css` (about 26 KB, 5 KB compressed). Icons (Font Awesome) and fonts
  load without holding up the first paint, Chart.js is deferred, and the Excel reader is only fetched when somebody imports a file.
* **Cached by the browser.** `site.css` and `tailwind.css` carry a content hash in their link (`?v=…`) and are kept for a year; a
  new release changes the hash, so everyone gets the new styles at once. `index.html` is always re-checked.
* **Requests that do not depend on each other run together** at start-up (who you are, the feature switches, the forms list, the chart
  choice and the first dashboard are asked for at the same time).
* **Cold starts are lighter.** A server that wakes up no longer re-runs the whole database set-up script: it makes one quick version
  check (the schema is stamped in `app_settings` as `schema_version`), so the five requests of the first screen do not queue behind
  each other. A read that fails because the database closed an idle connection is tried once more, quietly.
* **Moving between pages is safe.** Opening a second page while the first is still loading can no longer crash or paint the wrong page
  ("Cannot set properties of null (setting 'innerHTML')").

**Check it on your own computer.** Open the browser console (F12) after signing in; the system prints one line:
`[QMS] first screen ready … ms after the page started`. Open the **Network** tab to see which request is slow.

**What the code cannot change** (and what to do about it):

* **Neon wakes up from sleep.** On the free plan the database is switched off after a few minutes without use, and the first request
  afterwards waits for it to start (typically a second or two). Staff who open the system first thing in the morning feel this once.
  To avoid it, ask a free uptime monitor (for example UptimeRobot) to open `https://YOUR-ADDRESS/api/auth?action=features` every
  5 minutes during working hours — that request touches the database and keeps both the server and Neon awake. A paid Neon plan can
  also turn the sleep off.
* **Distance.** Keep the Vercel function region (`vercel.json`) and the Neon region the same, and as close to your users as possible.
* **Very large lists.** *Records* loads every record of the chosen form at once (for 6,000 PSA audits that is a few MB, compressed in
  transit). It is fast enough for thousands of rows; if it ever becomes slow, tell us — paging the list on the server is the next step.
* **After changing styles or class names** in `public/index.html`, `public/site.css` or `tailwind.config.js`, run
  `npm run build:assets` and commit the result; the test suite fails if `public/tailwind.css` or the `?v=` hashes are out of date.

---

## 9. Day-to-day usage notes

- **Approving new accounts**: self-registrations land in **User Management** with status `pending`. Approve from there, or use the quick-approve button.
- **Reference Data**: the dropdowns for Associates, Auditors, Programs, Case Types, Insurers, and Advisers are managed under **Reference Data** (admin only) — add names there before staff try to select them.
- **Recycle Bin**: deleting an audit record moves it to a recycle bin (Records → Recycle Bin) rather than deleting it immediately. Permanent delete is a separate, deliberate action from there.
- **Performance**: reads are cached for ~15 seconds per server instance to keep the app fast, so a change made by someone else can take that long to show up.
- **Your data is in Neon**: use Neon's **Tables** view or **SQL Editor** to look at the raw data, and its **Backup & Restore** (point-in-time restore) to recover from a mistake.

---

## 10. Backups and moving the database

* **Backups.** Neon keeps a history of changes you can restore to a point in time (the length depends on your Neon plan). For an
  extra copy at any time, run `pg_dump "$DATABASE_URL" > backup.sql` from any computer that has PostgreSQL's tools.
* **Moving to another region (or another Postgres server).** Create the new Neon project in the right region, run
  `pg_dump` on the old one and `psql`/`pg_restore` into the new one, then change `DATABASE_URL` in Vercel (and the function
  region in `vercel.json`) and redeploy. Nothing in the code changes — it uses standard PostgreSQL. Pause data entry for the few
  minutes the copy takes. The system also works with a client's own PostgreSQL server: only `DATABASE_URL` differs.

---

## 11. Database reference and tests

* **Schema:** `db/schema.sql` is the single description of every table. `api/_schema.js` is generated from it
  (`npm run build:schema`) so the app can create missing tables on start-up. To **add a column later**, add it to the `CREATE TABLE`
  *and* add an `ALTER TABLE … ADD COLUMN IF NOT EXISTS …` line in `db/schema.sql` (the app only creates missing *tables*; it never
  changes existing ones by itself), run `npm run build:schema`, and list the column in `SCHEMAS` in `api/_db.js`.
* **Data layer:** every API file reads and writes through `api/_db.js` (`readTable`, `appendRow`, `updateRow`, …). It returns values
  as text (and true/false for yes/no flags) exactly like the old sheet did, so screens did not have to change. Invalid values — for
  example text that is not JSON in a JSON column — are refused by the database instead of being stored.
* **Old tabs → tables:** `Users`→`users`, `Roles`→`roles`, `Audits`→`psa_audits`, `AdviserAudits`→`adviser_audits`, `AuditForms`→`audit_forms`,
  `ReferenceData`→`reference_data`, `ReferenceLists`→`reference_lists`, `AppSettings`→`app_settings`, `AppAssets`→`app_assets`,
  `ActivityLog`→`activity_log`, `Disputes`/`DisputeMessages`/`DisputeFiles`/`DisputeFileData`→`disputes`/`dispute_messages`/`dispute_files`/`dispute_file_data`,
  `PasswordResetRequests`→`password_reset_requests`, `ChatFeedback`→`chat_feedback`, the six checklist tabs→`audit_checklist`, `audit_checklist_batches`,
  `adviser_audit_checklist`, `adviser_checklist_batches`, `form_checklist`, `form_checklist_batches`. The per-form `AF_<name>` tabs are gone:
  **every Form Builder form's records are rows of `form_records`**, told apart by `form_id`. New: `allowed_email_domains`.
* **Tests:** `npm install && npm test`. The tests run the real API code and the real data layer against **PGlite** (a real PostgreSQL
  engine running inside Node, `tests/helpers/fake-db.mjs`) — no network, no database account, no credentials.

---

## 12. What changed from the Google Sheets version

- Google Sheets → **Neon PostgreSQL** (real tables, constraints and indexes; no per-cell limits; no more "one tab per form").
- Sign-up is by **work email with admin-managed allowed domains**; the name is suggested from the address; admin approval stays.
- **Import** of old PSA / Adviser audits for the environment administrator.
- **Faster loading**: pre-built stylesheet instead of the Tailwind CDN script, non-blocking icons and fonts, cached assets, parallel start-up, lighter cold starts (see *Speed*).
- **Safer page loading and sign-in**: moving between pages while one is still loading can no longer crash or paint the wrong page; `SESSION_SECRET` is required (no built-in fallback); the unused public list of names was removed.
- **Dashboard templates**: the admin chooses the template the Dashboard uses for everyone — *Narrative report 1 (Quality Report)*, *Narrative report 2* or the *Executive scorecard* (see *Dashboard templates*).
- **Feature Switches** for the environment administrator (turn a feature off for everyone else, with a message).
- **No default administrator password.** `FIRST_ADMIN_USERNAME` and `FIRST_ADMIN_PASSWORD` must be set.
- The "Scheme Blanket Cover Raw" policy lookup and the PSA / Adviser form search buttons were removed.
- Pictures (logo, login image) and dispute files are stored in a single `data` column instead of being split over 60 columns.
- Everything else — scoring rubric, disputes, recycle bin, analytics, Form Builder, roles — works as before.

## Adviser Audit Checklist — uploads in any layout

The Adviser checklist no longer expects a fixed set of columns. When you upload a file:

1. The header row is detected automatically (title rows or blank rows above it are skipped). A preview shows the
   detected headers, and you can correct the **Header row #** or pick another **Sheet** if the guess is wrong.
2. The **Policy Number** column is detected, or you choose it from a dropdown. It is used to match rows to saved
   Adviser Audits (the "Audited" status) and to autofill the Adviser Audit form.
3. The checklist table is rebuilt from the file's own columns, in the file's own order. If several uploads with
   different layouts exist, the table shows the union of their columns (newest upload first), and a *Source File*
   filter appears. Filters are generated from the columns that have a few repeating values.

Storage: two extra columns (`batch_id`, `raw_data`) on the `adviser_audit_checklist` table and the
`adviser_checklist_batches` table (one row per uploaded file's column layout). Both are created automatically on the
next start; rows uploaded before this change keep the original fixed columns.

**Auto-fill positions (Select for Adviser Audit):** in the upload preview the columns are arranged by drag and drop so that
position 1 = Policy Number, 2 = Client's Name, 3 = Adviser Name, 4 = Transaction Type (a starting arrangement is guessed from
the headings). Select for Adviser Audit fills the form from exactly those four columns. Re-arranging the checklist table later
changes the positions accordingly (use *Reset column order* to go back). Uploads made before this change still use header-name matching.

## PSA Audit Checklist — same arrangement feature

The PSA checklist works the same way as the Adviser one: any file layout, drag the *Header* marker to the header row, drag the
column headings so positions 1–4 are **Policy Number (Activity Name), Client's Name, Case Type (Activity Type), Policy Service
Associate (Assigned To)**. *Select for PSA Audit* fills the form from exactly those four columns. Program stays automatic
(Cactus, or Blanket/Scheme from the Policy Number rules) and is shown as the last column. Dragging the checklist table's headings
later changes the positions accordingly (*Reset column order* undoes it). Storage: `batch_id` / `raw_data` on the `AuditChecklist`
tab plus a new `AuditChecklistBatches` tab, created automatically. Older rows keep working with the fields saved at upload time.

## Portal Assistant (chatbot)

A chat button (bottom-right, after login) opens the **Portal Assistant**. It answers *how do I…* questions (accounts and roles,
dashboards, records and downloads, submitting audits, checklists, disputes, scoring) and looks up numbers from the data:
average score, pass rate, failed audits, latest audits, a policy number, open disputes — and, for supervisors / auditors / admins,
who has the lowest or highest average. Ask for any period: "this month", "September", "September 2025", "Q2", "January to March", "last 30 days", "September 15", "2025", or "audits per month". The answer always names the period it used (e.g. *September 2026*), leads with the count when you ask "how many", and — when a period has no audits — lists the months that do. "This month" uses the user's own clock.

* **Access is the same as the portal:** agent accounts (Associate / PSA / Adviser) only get answers about audits matching their own
  complete name and their own disputes; role-based accounts have no dispute data in the assistant.
* **Built-in mode (default):** no setup or cost — answers (`api/chat.js`) come from a scored topic list: the question is cleaned up (typos, contractions, common phrases), every topic is scored, the best match wins, and when it isn't sure it says what it understood and offers the closest topics. It also handles people's names (supervisors/auditors/admins), policy numbers, periods ("this month"…) and how-to vs. data questions.
* **AI mode (optional) — ChatGPT/Gemini-style, but only from your data:** set `ANTHROPIC_API_KEY` (and optionally `CHATBOT_MODEL`,
  default is a small fast model; use a larger one for deeper analysis). The assistant is then a conversational AI that **looks things
  up with tools** — query audits (count / average / pass rate / per month, person, program, case type, auditor… / lists / missed actions),
  disputes, people, checklists, user accounts (admin only) and the portal help. The server runs each lookup on the system's data,
  **limited to what the logged-in user may see**, and the AI explains the result in natural language. It handles follow-ups
  ("what about October?"), comparisons, typos and Taglish, and shows a *"Based on: …"* line naming the data it used. If the AI call
  fails or the daily cap is reached (`CHATBOT_DAILY_LIMIT`, default 150 messages per user per day) the built-in assistant answers instead.
* **What is sent to the AI provider (Anthropic):** the question, recent chat turns, and the lookup results needed to answer
  (counts, averages, names, policy numbers, scores and — only when the question needs them — an audit's comments / missed actions).
  Never passwords, password hashes or other people's data for agent accounts. AI mode uses paid API calls, so leave the key out if
  you don't want that.
* Limits: 500 characters per message, 20 messages per minute per user.

### How the assistant stays accurate and reliable

* **Answers come from lookups, not memory.** In AI mode every figure is fetched from the database by a server-side tool, limited to what the
  user may see; the AI only words the result. Temperature is 0 so the same question gives the same answer.
* **Answers are checked before they're shown.** The server compares every number and policy number in the AI's reply with the lookup
  results (and simple arithmetic on them, such as "7.5 points higher" or "4 out of 7"). An unsupported figure sends the AI back for one
  correction; if it still can't be supported the answer is shown with a ⚠ "please double-check" note. A "✓ figures checked against the
  data" line appears under verified answers, next to "Based on: …" naming the data used.
* **Ambiguity is surfaced, not guessed.** Lookups report when the year was assumed ("September" → September 2026), when a period couldn't
  be understood, or when a name matches several people — and the AI is told to say so or ask.
* **Honest fallbacks.** If the AI is unavailable or the daily cap is reached, the built-in assistant answers and the chat says it's a
  standard answer. The built-in assistant also remembers the previous question for short follow-ups ("what about October?").
* **Feedback loop.** Every answer has 👍 / 👎 (👎 asks what went wrong). Feedback is saved in the `chat_feedback` table. Admins can ask the
  assistant *"show chatbot feedback"* to see the latest 👎 with the question and comment, and fix what's missing.
* **Regression tests.** `npm test` runs ~75 offline checks (question routing, dates and counts, privacy scoping, the AI loop with a simulated
  AI, the answer checker, feedback, and that every screen/button the help text mentions still exists in the app). Run it after changing
  `api/chat.js` or renaming anything in the UI.

## Reference Data (admin)

The lists behind the dropdowns on the audit forms (Associates, Advisers, Auditors, Programs, Case Types, Insurers). Pick a list on the left:

* **Search, sort and usage** — every name shows how many saved audits use it ("12 audits" / "Not used yet"); sort A→Z, most used, least used or unused first;
  the search box at the top searches all lists at once.
* **Possible duplicates** — spots the same name written differently ("Juan Dela Cruz" / "Dela Cruz, Juan") and likely typos. **Merge** keeps one
  spelling, removes the others and (optional tick-box) rewrites the past audits to the kept spelling. "Not the same" hides a suggestion.
* **Found in audits but not in this list** — names written in saved audits that aren't listed: add them in one click, or **fix records**
  that just spell a listed name another way.
* **Add many** — paste a list (one per line) or load a .txt / .csv / .xlsx file; shows how many are new, already there, or will be restored.
* **Rename** — optionally also updates the past audits that use the old name, so dashboards and people's records show the new one.
* **Show removed / Restore** — removed names are kept and can be brought back.
* **Associate accounts** — on the account form the *Complete Name* is picked from the names found in your lists and audits, with a live check
  ("✓ matches 8 PSA audits and 2 Adviser audits" or "⚠ no audits use this name — did you mean …?"). The Users table also shows a ✓ / ⚠ badge per
  Associate account.

Nothing in saved audits is ever changed unless the matching tick-box is ticked. API details are in the header of `api/reference.js`;
`npm test` covers it (`tests/reference.test.mjs`).

## Form Builder (admin)

**Form Builder** (admin menu) lets an admin change the audit forms and add new ones without touching code.

| Action | What it does |
|---|---|
| **New Form** | Name it and start blank or from a copy of any form. Its records are stored in the shared `form_records` table, tagged with the form (its storage name is `AF_<name>`), and it gets its own tab on Submit Audit, Records, Dashboard and My Stats. |
| **Edit** | Change the *details to capture* (text, long text, number, date, your own dropdown, or a Reference Data list), the *sections and criteria* (Yes/No or Pass/Fail only), and the *missed-action options*. **Preview** shows the form exactly as auditors will see it; **Save form** applies it. |
| **Duplicate** | Copies a form as a starting point. |
| **Delete** | Hides the form for everyone. Nothing is erased — the records are kept. **Deleted forms → Restore** brings it back. |
| **Delete permanently** | Custom forms only: erases the form *and all its records*. The form must be deleted first and its exact name typed. |

**The built-in PSA and Adviser forms are editable too.** Their rubric is seeded into a new `AuditForms` tab on first run (the same wording as before). Their *core* fields (policy number, associate/adviser, program, etc.) are locked because checklists, policy look-up, reference data and the portal's name matching depend on them; criteria, sections, missed actions and extra fields are fully editable. They can be hidden but never permanently erased.

**How changes affect existing data**
- Changes apply to **new** audits. Saved scores are never recalculated.
- Removing a field, criterion or section *retires* it: it disappears from new audits, but old records keep their answers and still show them (marked "removed") in the detail view and CSV export.
- Editing an old record after the form changed loads its answers into the current form; criteria added since are set to the default and you get a warning to review them.
- Two admins editing at once: the second save is refused with "changed by someone else" instead of overwriting.
- The score is **always recomputed on the server** from the answers (section = passed ÷ applicable; audit = average of sections; 85 % passes).

**Where the data lives**
- `audit_forms` table — one row per form; `definition` holds its JSON.
- `form_records` table for every custom form (rows tagged by `form_id`) — fixed columns (`id, date_of_assessment, auditor, person_name, identifier, score, …`); each detail field's value is in the `details` JSON column and each criterion's answer in `answers`. Use **Records → Download CSV** for a flat, labelled export.
- PSA / Adviser tabs gained four columns (`answers, section_scores, details, form_version`), added automatically on the next request.

**Also updated for custom forms:** dashboard (criteria cards per section/criterion, trend, exception drivers, "by person"), records + recycle bin + CSV, My Records / My Stats for Associate (matched by the form's *person audited* field), disputes, Reference Data usage counts / rename / merge, and the Portal Assistant's help.

**Known limits**
- **One API file.** Everything lives in `api/forms.js` because Vercel's free plan allows 12 serverless functions and the app now uses exactly 12. Don't add another file under `api/` without upgrading or merging routes (files starting with `_` don't count).
- Audit **checklists** and **policy look-up** exist for the PSA and Adviser forms only.
- The pass mark is a single 85 % for every form.
- The Portal Assistant's *data* answers (scores, counts, rankings) cover PSA and Adviser audits; it does not yet read custom-form records.

**Tests:** `npm test` includes `tests/forms.test.mjs`, which runs the real API code and data layer against an in-memory PostgreSQL (PGlite, `tests/helpers/`), including a check that the scoring engine in `public/index.html` matches the server's.

## Custom roles (replaces Viewer L2)

Admins create roles in **User Management → Roles** and assign them to accounts. A role has a name, the **forms** whose Records and Dashboard it can view (or *All forms*, including ones created later) and a **scope**: *All records* of those forms, or *Only the person's own records* (matched by the account's complete name, like Associate). An account of type **Custom roles** can hold several roles; the forms add up and *all records* beats *own records*. An Associate can also be given extra roles. Roles are view-only — writing stays with admin / auditor.

- Menu: **Dashboard** and **Records** show only the forms the account has *all-records* access to; **My Stats** / **My Records** show the forms it has *own-records* access to.
- Enforced on the server (`api/_roles.js` → `accessFor`) for records, dashboards, disputes and the assistant, not just hidden in the menu. `GET /api/auth?action=me` tells the app what to show.
- Deleting a role takes it off every account straight away.
- **Migration:** anyone still on Viewer L2 (or the very old `viewer`) is moved automatically, on the next start, to a role named *Former Viewer L2 (all forms)* with the same visibility. Edit or delete that role whenever you like.

### Disputes for role-based accounts

They can raise disputes on audits of any form their roles let them view (**Records → View → Raise a Dispute**). They get **My Disputes**, an unread-reply badge and see **only their own** disputes. Auditors and admins handle them in **Disputes**; a role-based account cannot resolve disputes, edit audits or see that inbox. One open dispute per audit per person.

## Submit Audit — form dropdown + a checklist for every form

* **Form dropdown.** *Submit Audit* now picks the form from an **Audit Form** dropdown (PSA, Adviser and every form created in
  Form Builder) instead of a row of tabs, so it stays tidy however many forms exist.
* **Audit Checklist for every form.** The *Audit Checklist* button is shown for all forms. PSA and Adviser keep their original
  checklists; forms created in Form Builder get the same feature, driven by the form's own fields:
  1. **Upload** any .xlsx / .xls / .csv. Drag the green *Header* marker to the heading row.
  2. **Drag the column headings** so position 1 = the form's 1st detail field, 2 = the 2nd, … (*Date of Assessment* and *Auditor* are
     skipped — the auditor fills those). The preview names each position and pre-arranges columns whose heading matches a field label.
  3. The checklist **table's columns can be dragged** at any time (saved per form in the browser; *Reset column order* undoes it).
  4. The checkbox button on a row **auto-fills the Audit Details** box of the form from that arrangement (dates and numbers are
     tidied to fit their field type; Reference-list and dropdown fields take the text as-is).
  5. A row turns **Audited** automatically when a saved record has the same *reference number* field (the field chosen as
     "reference number" in Form Builder).
* **Choose which fields the checklist fills.** In Form Builder → *Details to capture*, every field of an admin-created form has an **Auto-fill from checklist** switch
  (on by default, so existing forms behave exactly as before). Ticked fields are filled, in the order shown, from the first columns of the uploaded file and show their
  column number (*Column 1, 2…*); unticked fields are left for the auditor. The setting is stored on the field as `autofill: false` (only when switched off) and is
  honoured by both the Audit Checklist screen and the server (`checklistSlots` in `api/_forms.js`). The PSA and Adviser forms keep their fixed checklists.
  Files uploaded before the setting was changed keep their column order, so re-upload them if the positions no longer line up.
* **Storage / API.** Tables `form_checklist` and `form_checklist_batches` (created automatically). Routes live in `api/forms.js`
  (`?checklist=1&form=<id>`: GET / POST / DELETE, admin + auditor) so the app stays at 12 serverless functions.
* **Tests.** `npm test` now includes the checklist flow (upload, chunking, permissions, audited matching, per-form isolation).

## Dispute evidence files

Anyone in a dispute — the person who raised it, auditors and admins — can attach files to help validate the disputed audit.

* **Raise a Dispute** has an optional *Evidence* box; every reply in a dispute thread has a **paperclip** button. Chosen files appear as removable chips.
* Attached files show under the message as chips. Click one: images and PDFs open in a new tab, Word / Excel / CSV / text download.
* **Limits:** up to 5 files per message, 2 MB each; images, PDF, Word (.doc/.docx), Excel (.xls/.xlsx), CSV and text only. Large photos / screenshots
  are shrunk in the browser automatically. No new uploads once a dispute is resolved (existing files stay readable).
* **Who can see them:** the same people who can see the dispute — a requester only ever sees files on their own disputes.
* **Safety:** the type comes from the file extension *and* the file's first bytes must match; SVG / HTML / scripts / executables are refused, and the
  stored type never comes from the browser, so a downloaded file cannot run code in the portal.
* **Where files live:** in the database — tables `dispute_files` (name, type, size, who) and `dispute_file_data` (the content as text, one row per file,
  split over cells). Created automatically. No Drive setup or extra cost. Each download reads just that one row. If you expect many large files, keep an
  eye on the database's size (Neon's free plan has a storage limit).
* **API:** `POST /api/disputes?upload=1` (one file per request, after the message), `GET /api/disputes?file=ID`; details in the header of `api/disputes.js`.

## Dashboard templates — chosen by the admin, the same for everyone

The Dashboard (and **My Stats**) is drawn with **one template that an admin chooses for everybody**. People no longer switch it for themselves.

| Template | What it shows |
|---|---|
| **Narrative report 1 — Quality Report** | A one-page report: *Reports* heading with the period (**Quality Report — November 2026**) and the filters in use, a dark **Summary** sentence, four **key numbers** (Audits completed, Average score, Pass rate, **Below pass mark** — how many audits did not meet the form's pass mark; the first two and the last are compared with the previous period), **Average score by month** (every month from the first audit, with a sideways scroll bar), **Pass versus fail** with a breakdown **By case type**, **Score by associate / adviser / person** (orange = below the form's pass mark), **Most missed criteria** (top 5) and **Needs attention** (every audit that did not score 100%, lowest first — see *Needs attention* below — with **View all records**) |
| **Narrative report 2** (the default) | The classic report: Summary, Key numbers cards, Section scores, your arranged **Charts**, and Needs attention |
| **Executive scorecard** | A dark one-page view: **Overall score** ring and status (On target / Watch / Below target), **Section scorecard** against the target, **What went well / Needs attention**, and your charts |

* **Choosing it.** Executive Administrators: *Settings → Dashboard* (editing *All dashboards*) → **Dashboard template** — pick one, untick any part that should not show, then **Save changes**. Everyone sees it the next time the Dashboard is drawn. **Preview Dashboard** shows the template you picked, saved or not. Nothing saved = Narrative report 2, exactly as before.
* **A template for each form.** In the same card, set **Apply to** to a single form and the **Dashboard template** panel appears for that form too: pick **Same as All dashboards** (the default — the form follows whatever is set for *All dashboards*) or give the form its own *Narrative report 1*, *Narrative report 2* or *Executive scorecard*, with its own hidden parts and score target. A form with its own template uses all of its own choices; every other form is unchanged. Operations Administrators can set the template of their own forms only (never the *All dashboards* default). Stored as `styles: { <formId>: { template, hidden?, target? } }` in the Dashboard data; `sanitizeDashboardData` drops unknown forms and invalid values.
* **What people can still do:** use the filters, and **Print / PDF** (Narrative report 1 has **Export PDF** in its own header, which does the same). The old *style buttons* and *Customize* panel are gone; anything an older version kept in a browser is ignored and removed.
* **Narrative report 1 specifics.**
  * **Month / Quarter / Year** buttons set the Dashboard filters (the latest month with audits is the starting point; *Quarter* uses calendar quarters). The button that is lit follows the period the filters select. The comparison text ("up 2.1 points on October", "+36 vs October") uses the period just before it — previous month, quarter or year, or a range of the same length — and is left out when that period has no audits or when no period is chosen.
  * **The month trend scrolls sideways.** The % scale stays fixed on the left, the months scroll (mouse, touch, scroll bar or the arrow keys), and it opens on the newest month. It shows every month from the first audit to the end of the chosen period — at least 6, at most 60 — and the months carry their year once they span two. Code: `rpTrendSvg()` / `rpFitTrend()`.
  * **Printing / Export PDF (made for an executive reader).** Page 1 holds the title with the period, filters and *Printed* date, the summary, the four number cards (4 across) and the month trend; the rest follows (pass vs fail, then *Score by associate* beside *Most missed criteria*, then *Needs attention*). Cards and table rows are never cut by a page break. The form picker, Filters button, menus, footer help line and chat button are left off, the summary box is light instead of navy (saves ink), and a portal in dark mode is switched to light while the print dialog is open. On paper the trend is a separate copy of the chart: the **latest 12 months**, sized to the page, **every month labelled with its exact value**, and a note of the scale used (*Scale 97%–100%*). On screen and on paper the % scale is zoomed to the data (1, 2, 5, 10 or 20-point steps, at most 6 gridlines), so scores that sit at 98–100% still show their ups and downs. Margins come from `@page` (12 mm); for the best result keep *Background graphics* ticked in the browser's print dialog.
  * **Needs attention — every audit below 100%** (Narrative report 1 *and* 2). The table lists **all** audits of what the Dashboard is showing (period and filters apply) whose score is not 100%, lowest first (ties: newest first). Columns: the **person audited**, the **policy / reference number**, **client name**, **program**, **case type**, **date of audit**, **score**, **main issue** (every missed action) and **comment** (the overall comment plus any comments written under individual criteria). The columns come from each form's own definition, so every form — the built-in PSA and Adviser forms, forms that exist today and forms built later in the Form Builder — shows the ones it has and leaves out the ones it doesn't (e.g. the Adviser form has no Program or Case Type). Fields are found by their key, their reference list or their label (*Client's Name* / *Customer Name* …, *Program*, *Case Type*), and headings use the form's own wording. On screen it is paged 20 at a time with a **search box** (any column); **on paper every row is printed**, on landscape A4 pages with the header repeated on each page. A search that is active also limits what prints. With nothing below 100% it says *Every audit in this period scored 100%.* The server sends at most 2,000 rows (the lowest) and says how many there really are; comments are shortened to 600 characters (full text on hover). Code: `attentionColumns()` / `attentionTable()` in `api/stats.js` (payload field `attention`), `dashAttentionBlock()` in `public/index.html`. The older `lowest` field (five lowest) is still sent.
  * **Share link** copies the web address of the portal. People must sign in, and they then see the same template; the chosen period is not part of the link.
  * **Below pass mark** counts the audits in the period whose score is under the form's pass mark (the same audits the *Pass rate* card shows as a percentage), with their share of all audits and — when the previous period has audits — how many fewer or more there were (fewer is shown in green). With no failures it reads *All audits met the 85% pass mark*. A form without a passing rate has no Pass rate or Below pass mark card, and the summary sentence says nothing about the pass mark. The summary ends with the same figure (*37 audits did not meet the 85% pass mark.*).
  * **By case type** shows the pass rate of the form's *Case Type* field (or its first category field); a form with no passing rate shows the average score. **Most missed criteria** are the form's missed-action tags. This template draws its own panels, so the number cards and charts chosen under *Dashboard data* do not change it (they still drive the other two templates).
  * The parts that can be left out are *Summary, Key numbers, Average score by month, Pass versus fail, Score by person, Most missed criteria, Needs attention*.
* **Where the numbers come from.** Every stats response carries a `report` block (`period`, `prev` (with its `failed` count), `months` (all months up to 60), `anchor`, `groups` — see the comment above `buildReport` in `api/stats.js`); each part is worked out separately, so one failing never breaks the Dashboard. The template is stored as `template` (`narrative` · `report` · `scorecard`) and the hidden parts as `hidden` in the same `dashboard_data` setting as before. Code: `dashQualityReportHtml()` and the `rp…` functions in `public/index.html`, `.rp-*` rules in `public/site.css`. Tests: `tests/dashboard-styles.test.mjs`.

---

## Dashboard — one dropdown for the stats

The Dashboard (and **My Stats** for agents) now chooses which form's stats to show from a single **Stats** dropdown — PSA, Adviser and every
Form Builder form — instead of a row of tabs. Each form still keeps its own filters.

## Reference Data — add your own lists

Besides the six built-in lists (Associates, Advisers, Auditors, Programs, Case Types, Insurers), an admin can now create **new lists with a name of their own**.

* **Reference Data → Add list** (bottom of the left menu): type a name (1–40 characters, e.g. *Departments*) and the list is created and opened, ready for values.
* A new list works like the built-in ones: **Add**, **Add many** (paste or upload), search, sort, rename a value everywhere, duplicates check, removed items and **Restore**.
* **Use it in a form:** Form Builder → add a field of type **Reference list** → pick your list in the dropdown next to it. The audit form then shows a searchable
  dropdown filled from that list, and the list page shows which forms use it and how many audits use each value.
* **Rename** a list any time (forms keep working — they point at a permanent key). **Delete list** is refused while a form still uses it.
* Names must be unique (a built-in list's name counts too); up to 40 extra lists.
* Stored in the `reference_lists` table; the values themselves are in `reference_data`.

## Activity Log

**Activity Log** (admins only, last item in the navigation) records what every user did in the portal — newest first.

* **What is recorded:** sign-ins (including wrong-password attempts), sign-outs, new accounts and password changes / resets, audits submitted / edited / deleted / restored
  (PSA, Adviser and every Form Builder form), checklist uploads and deletions, disputes raised / replied to / resolved / files attached, user-account changes,
  Reference Data changes (values and lists), and Form Builder changes. Each entry has the time, the user and role, a category, the action, the target
  (e.g. the policy / reference number) and details (e.g. the score), plus the IP address.
* **What is not recorded:** just looking at pages (reads), the Portal Assistant chat, and anything sensitive — **never** passwords, message text or file contents.
* **Using it:** search, filter by category / user / result / date range, *Load more* to page back through history, and **Export CSV** for the current filter (up to the
  newest 5,000 matches).
* **How it works:** `api/_activity.js` wraps each API route that changes data and writes one row to the `activity_log` table *before* the response is sent
  (a failing log write never blocks the action). Admins read it through `GET /api/users?activity=1` — no extra serverless function.
* **Keeping it small:** the log only grows. In a busy portal, now and then export old rows and delete them from `activity_log` — or ask for an
  "archive entries older than…" button.

## Checklist filters

In every Audit Checklist (PSA, Adviser and Form Builder forms) the **Filters** panel now offers a filter for **every column that has data**. Columns with up to 60 different
values are dropdowns; columns with more (policy / reference numbers, names…) are a **Contains…** text box. Before, a column was left out when most of its rows had different
values and only the first 8 columns were offered, so small and medium tables often showed too few filters.

**Filter panels stay on screen.** The Filters panel of the checklists and the Activity Log is now sized to the room that is actually left in the window (it opens
downward, or upward when there is more room above, and scrolls inside itself). Before, with only a few rows the checklist window was short and centred, which pushed the
lower filters off the bottom of the screen where they could not be scrolled to.

## Submit Audit — Auditor starts as the signed-in person

For **Admin** and **Auditor** accounts, the *Auditor* box of every audit form (PSA, Adviser and Form Builder forms) starts filled with the signed-in person's **complete name**
(not the username). It is the "Complete Name" of the account — asked at sign-up and editable in **User Management** — and is read at sign-in, so a changed name shows after the
next sign-in. The box stays fully editable (type or pick another auditor). It is only filled for a **new** audit: editing a saved audit keeps the saved auditor, an account with no
complete name starts blank, and other roles are unaffected. A prefilled name that you did not change does not count as an unsaved draft.

Tip: Reference Data → *Auditors* lists the allowed names. If your auditors' complete names are not on that list, they will appear under "unlisted values" until you add them.

## Submit Audit — Date of Assessment is always today

On a **new** audit, *Date of Assessment* is always today's date and cannot be changed — on the PSA form, the Adviser form, every Form Builder form, and any form you create later (the
date is a built-in field of every form). It is also set again at the moment you press **Submit**, so a page left open overnight still saves the real day, and a restored draft
never brings back an old date. "Today" is the user's own calendar day (the previous version used the UTC day, which read as yesterday during the first hours of the day in the Philippines).
**Editing** a saved audit leaves its original date as it was, and it can still be corrected there.

Note: this is enforced in the browser (the box is locked and re-set on save). The server still accepts whatever date it is sent, so imports and old data keep working.

## Dispute window (how long a dispute can be raised)

An **admin** sets how many days after an audit's **Date of Assessment** a dispute can still be raised. Once those days have passed, the dispute option is **unavailable** for that audit.

* **Setting it:** *Disputes* → the **Dispute window** card at the top → **Change**. Choose *No time limit* or 1–365 days. The default is no time limit, so nothing changes until an admin sets it.
* **A different limit for every form:** every form has its own review process, so the same dialog lists each audit type (PSA, Adviser and every Form Builder form) with **Use the default**, **No time limit** or **Its own limit…** (1–365 days). A form that is left on *Use the default* follows the default above. The card names the forms whose limit differs from the default, and each audit is judged by *its own form's* limit — in the detail window, in the closed notice and on the server.
* **Counting:** an audit dated Oct 1 with a 7-day window can be disputed through the **end of Oct 8** (the last day is included).
* **What agents / role-based accounts see:** in an audit's detail window, a line such as *"You can dispute this audit until Oct 8, 2026 — 3 days left"* above **Raise a Dispute**. After the window, the button is replaced by
  *"Dispute window closed"* with the last day. The card at the top of *My Disputes* shows the rule. The server refuses late disputes too, so it cannot be bypassed.
* **Not affected:** a dispute that was raised in time stays fully usable after the window closes — replies and evidence files continue until an auditor/admin resolves it. Auditors and admins can always reply and resolve.
* **"Today"** is the calendar day in the time zone `APP_TIMEZONE` (default `Asia/Manila`; set it in the Vercel environment variables if your team is elsewhere — see `.env.example`).
* An audit whose date can't be found is never blocked. Changing the window is recorded in the **Activity Log**. The setting is stored in the `app_settings` table.
* This is one window for all forms. A separate window per form is possible if you need it.

## New login page, logo, fonts and colour theme (Settings)

**Login page.** A full-screen background with a **frosted-glass card** in the middle: *Login*, underline-style **Username** and **Password** fields (the eye button shows / hides the password),
**Remember me**, **Forgot Password?**, a **Login** button and *Don't have an account? **Register***. Create-account and reset-password open in the same card. The header has the logo and name on the left and the
dark / light mode button on the right. *Remember me* keeps only the
**username** in that browser (never the password) and fills it in next time; untick it to forget. Until a background is uploaded, a forest scene drawn in the system colours is shown. On short screens the page scrolls.

**Settings** (admin only — last item of the menu):
* **Logo & login background** — upload / replace / remove. Both are shrunk in the browser first (logo ≤ 512 px, background ≤ 1920 px) and saved the moment you choose them.
  PNG, JPG, WebP or GIF only (no SVG, for safety).
* **Login page** — portal name, tagline, the card heading (default *Login*) and an optional line under it.
* **Appearance** — **text font** and **heading font** (14 choices), **text size** (Small / Default / Large / Extra large — the whole interface scales, including small print and icons),
  and the **colour theme**: six presets or your own *main*, *second* and *accent* colours (menu / buttons / links / active item / charts all follow; shades and readable text colours are worked out
  for you, and a hint appears if a colour is too light). Everything previews live on the Settings page; **Save changes** keeps it for everyone, **Discard changes** (or leaving the page) puts the
  saved look back, **Reset to defaults** restores the original look. Dark mode still works on top of any theme.

**How it works.** The settings are one row in the `app_settings` table and the two pictures are two rows in `app_assets`. The login page reads them through
public endpoints on `/api/auth` (`?branding=1`, `?asset=logo|login_image`) — no new serverless function. Everything is validated on the server (colours must be `#RRGGBB`, fonts / sizes come from a fixed
list, links must be http(s), pictures are checked by their first bytes). The last saved look is cached in the browser so the page doesn't flash the old one. Changes appear in the Activity Log under *Settings*.
Fonts other than Poppins / Playfair Display / System UI are loaded from Google Fonts when chosen, so they need internet access in the browser.

**Records pages.** *Records* and *My Records* now choose the form (PSA, Adviser, and every Form Builder form) from a compact dropdown — the same as *Stats* on the Dashboard and *Audit Form* on Submit Audit — instead of a row of tabs.

## Form Builder — criterion weights, critical criteria and active forms

* **Weight (per criterion).** Every criterion has a **Weight** box (default 1; any number from 0 to 1000, decimals allowed). A section scores *weight of the passed criteria ÷ weight of the criteria that apply*
  (Not Applicable is left out; a weight of 0 means "not scored"), and the audit score is still the **average of the sections**, so a form that leaves every weight at 1 scores exactly as before — PSA and Adviser included.
  A criterion's weight only counts against the others **in its own section**.
* **Critical criterion.** Tick **Critical criterion** on a criterion when failing it must fail the whole audit. If the auditor answers *No / Fail* on a critical criterion, the **audit score becomes 0** (so it counts as a fail
  everywhere: records, dashboard, disputes). *Not Applicable* is not a failure. On the Submit Audit form, critical criteria carry a red **Critical** badge, weights other than 1 show as **×3**, and a red notice says
  *"Critical criterion failed — the audit score is set to 0 (80.00% without it)"*. The per-section percentages still show the real result.
* **Active form.** Each form has an **Active form** checkbox in its editor and an **Active — shown in Submit Audit** checkbox on the forms list. Only active forms appear in the *Audit Form* dropdown of Submit Audit; an
  inactive form shows an *Inactive* tag in Form Builder and **cannot take new audits** (the server refuses them too). Its existing records, dashboard, checklist and disputes are untouched, and an existing audit of an inactive
  form can still be edited. This is different from **Delete**, which hides a form everywhere. New and copied forms start active; PSA and Adviser can be switched off too.
* Saved audits are never recalculated — changing weights or critical flags affects new audits (and edits) only.
* Technical: the setting lives in the `submit_active` column of the `audit_forms` table; weights and critical flags are part of the form definition.


## Passing rate per form, and no more N/A

* **Passing rate.** In *Form Builder → Edit*, every form has a **Passing rate** box (1–100, default 85). An audit passes when its score is at or above it. It drives PASS / FAIL on the audit form, the Dashboard (*Pass Rate*, *Failed*, by-person pass rates, green/red scores), Records, My Records and the assistant — for each form separately. Pass / fail is worked out from the saved score, so changing the rate also re-labels past records of that form; scores themselves are never recalculated.
* **GIF logo / login background.** *Settings → Logo & login picture* accepts animated **GIF** files up to **20 MB** (logo and login background). A GIF is stored exactly as uploaded — the browser does not resize it, because redrawing would keep only the first frame. Because the host limits one request to about 4.5 MB and a Sheets row holds about 2 MB, a GIF over 2 MB is sent in **2 MB parts**: parts 1…n-1 are saved as their own `AppAssets` rows (`<asset>~<upload id>~<n>`), then part 0 saves the main row and switches the picture over (so a half-finished upload never changes what people see). It is read back by joining the rows and **streamed** out in 1 MB slices, since a normal response may not exceed 4.5 MB. Old part rows are cleared when a picture is replaced or removed; `api/auth.js` gets `maxDuration: 60` in `vercel.json` for the many Sheets calls. PNG / JPG / WebP are still shrunk automatically as before (logo 400 KB, background 2 MB). The file's first bytes are still checked, so a disguised file is refused. `AppAssets` gained one column, `upload` (added automatically).
* **Loading.** The app no longer fires everything at once. Opening the app requests only what the first screen needs; the housekeeping (dispute / approval badges, the assistant's status check) is queued as *background* work and starts one request at a time, **1 second apart** (`BG_GAP_MS` in `public/index.html`). Anything the person triggers — a click, a page change, a save — is a *page* request and goes straight out; background work holds back while one is loading, for 1.5 s after any click / key press, and while the tab is hidden. The chart choice and the forms list are reused for 30 s instead of being downloaded again on every Dashboard visit.
* **Auditor form access (User Management).** When an admin creates or edits an **Auditor** account, *Forms this auditor can work with* offers **All forms** (the default — nothing changes for existing auditors, new forms included) or **Only the forms I tick**. The ticked forms are the only ones that auditor can **submit, edit, delete, see in Records and see in the Dashboard**, plus the checklists and **disputes** of those forms; every other form is invisible to them and refused by the server (HTTP 403 / not found), including the built-in PSA and Adviser forms and the assistant's answers. Other auditors and admins are unaffected, and only an admin can change it. The list is stored on the account (`Users.form_access`, a JSON array of form ids — empty = all forms; the column is added automatically), enforced by `auditorMayUse()` / `accessFor()` in `api/_roles.js`, and shown as chips in the Users table. At least one form must be ticked when restricting; a form the admin deletes simply drops out of the list.
* **Faster start-up.** (1) The page no longer waits for the ~900 KB Excel reader — it is loaded the first time a file is imported (`ensureXlsx()`), Chart.js is `defer`red and the CDNs are pre-connected, so the page can draw sooner. (2) At sign-in the first screen's requests start **together** — the forms list, the chart choice and (for staff) the stats of the first Dashboard tab — instead of forms → then stats; a request that is already running is shared, never repeated (`loadForms`, `loadChartPrefs`, `statsFor`). In a test with 400 ms of server delay the Dashboard drew after 0.6 s instead of 1.1 s. (3) The Dashboard's stats read the form and the records at the same time on the server. (4) The app never calls a private endpoint without a sign-in, drops background loads that were waiting when someone signs out, and shows a lapsed-session notice once — so "No session token provided." can no longer pop up repeatedly on the login page.
* **Number score criteria.** In the Form Builder (*Scoring sections & criteria*) the answer type of a criterion can be **Yes / No**, **Pass / Fail only** or **Number score**. A Number-score criterion has an editable **Max weight** (default 10, any number above 0 up to 1000, set per criterion): the auditor types a number from 0 to that max, and the system computes the criterion as *number entered ÷ max weight* inside its section (e.g. 7 of 10 adds 7 to the earned weight and 10 to the applicable weight). It mixes with Yes / No criteria in the same section, can be marked **Critical** (entering 0 then fails the whole audit, score 0 — same function as a critical Yes / No), and the server rejects numbers above the max. Records show it as "7 / 10" and the CSV export holds the number. Stored as `mode: 'score'` with `weight` = the max weight.
* **Week Trend.** The Dashboard's trend card has a **Week Trend** option next to *Month Trend* and *Year Trend*: one point per week (Monday–Sunday, labelled with the Monday). It follows the Year filter like the month trend — a chosen year shows that year's weeks, *All* shows every week in the data (the chart scrolls sideways when there are many). The data comes from `trendWeekly` in `GET /api/stats`.
* **Settings is arranged in sections (admin).** *Settings* has three tabs so related things sit together: **Login page** (logo & login picture, the words on the login screen), **Appearance** (fonts, text size, colours) and **Dashboard** (*Dashboard charts*, then *Dashboard data* with its Arrange panel). The Save bar at the bottom is shared: **Save changes** saves every section, and a small dot on a tab shows which section holds unsaved changes. The section you were on is kept while you work.
* **Dashboard chart types (admin).** *Settings → Dashboard charts* lets an admin choose the kind of chart for each Dashboard statistic — **Trend over time** (area · line · columns), **Exception Drivers** (pie · doughnut · polar area · columns · bars) and **Breakdown by person** (columns · bars · line · radar). Pick *All dashboards* for a default, or a single form to give its dashboard its own look (*Default* follows the All-dashboards choice). The choice is saved for everyone (one JSON value, key `dashboard_charts`, in `AppSettings`) and is read through `GET /api/stats?chart_types=1`; only an admin can change it (`PUT` on the same URL). The defaults (area · pie · columns) are exactly the original look.
* **Dashboard data (admin).** *Settings → Dashboard data* lets an admin choose **what** a Dashboard shows — tick any number of items (multi-select) or use **Select all** / **Clear**. The **number cards** on top are part of the selection (**Total Audits**, **Avg Score**, **Pass Rate**, **Failed** and the **score cards** such as Timeframes / Communication — checkbox only) and so is every chart, each with its own chart type; whatever is not ticked is not shown. A choice saved before the cards were selectable keeps showing them until they are unticked. **Arrange:** the admin also decides *where* each item sits — in the card's *Arrange* panel rows are dragged (or moved with the arrows) within their group: the number cards run across the top in their order, then the charts follow in theirs, two to a row (a chart that would be left alone in its row, or is wide by nature such as a long Criteria list, takes the full width). The order of the saved list is the layout. What is offered depends on the form: **Score trend**, **Missed Actions**, **Sections** (forms with two or more sections), **Criteria**, **By person**, **Pass vs Fail**, and one entry for every category field the form has — for PSA that is **Program**, **Case Type**, **Insurer** and **Auditor**; a Form Builder form also offers any drop-down the admin added. Pick *All dashboards* for a default or a single form for its own selection; *Original layout* / *Same as All dashboards* go back to the previous behaviour. Until an admin saves a choice, every dashboard looks exactly as before. The choice is one JSON value (key `dashboard_data`, in `AppSettings`) read through `GET /api/stats?dashboard_data=1` (an admin also receives the `catalog` of what each form can offer) and changed with `PUT` on the same URL (admin only). Every stats response carries `dash` (`criteria` and `fields`) with the numbers these charts need.
* **Yes / No only.** The answer boxes are now **Yes / No** (or **Pass / Fail**). *N/A* is no longer offered. Old audits that already hold an N/A answer keep scoring and displaying as before; opening one for editing shows “Previously answered N/A — pick Yes or No”.

## Dashboard — empty charts are hidden

On the Dashboard (and My Stats), a chart that has nothing to draw is no longer shown. **Month / Year Trend**, **Exception Drivers** and the **By Associate / Adviser / Person** bars each
appear only when there is data behind them (for example, a form with *Missed actions* turned off never shows an empty Exception Drivers pie). When one chart of the top row is hidden, the other
takes the full width. If there is nothing to chart at all (no audits, or the filters match none), a short "No chart data yet" note is shown under the summary cards, which always stay. On the PSA tab, if
the chosen *By Program / Case Type* breakdown is empty but another breakdown has data, the bars show that one instead (your choice is remembered and returns once it has data).

## Disputes — a dispute opens as a page

Clicking a dispute in **Disputes** (or **My Disputes**) now opens it as a **whole page inside the portal**, the same way Records or Settings open, instead of a pop-up.

* The page **covers the whole main-content area** — full width and the full height under the header (it follows window resizes, and on a phone leaves room for the bottom menu) — rather than a box in the middle. The menu item stays selected and the **Back** button in the page's header bar returns to the list (freshly loaded, so unread dots and statuses are current).
* The conversation fills the page and scrolls to the newest message. Under it is a small **message box**: **Enter** sends, **Shift+Enter** starts a new line, and the **paperclip** attaches evidence as before.
* **Resolve** (auditors / admins) sits in the page header; once a dispute is resolved the message box is hidden, as before.
* Clicking the audit number in the header still opens that audit's details (as a pop-up over the page, so you keep your place).
* Nothing else changed: raising a dispute, the dispute window, evidence rules and notifications work exactly as before.

## Help & FAQs

Every account has a **Help** item at the end of the menu (and **Help & FAQs** in the name menu at the top right, which also works on a phone where the bottom bar has only five slots).

The page is built from what the signed-in account can actually do, so nobody is told about a screen they cannot open:

* **"Who am I" paragraph** — Admin, Auditor, Agent (Associate) or Custom roles; for custom roles it names the roles and the forms they cover (all records vs only their own).
* **Your menu at a glance** — one card per menu item the account has; click a card to go there.
* **How-to guides** — one for each of the account's menu items (Dashboard, Submit Audit, Records, Disputes, User Management, Reference Data, Form Builder, Password Resets, Activity Log, Settings, My Stats, My Records, My Disputes), worded for the account (e.g. staff can edit and delete records, view-only accounts cannot), plus guides for everyone on the account menu, how scores and pass marks work, and the Portal Assistant.
* **FAQs** — general ones for everyone, plus groups for agents / role-based accounts (disputes, "no matching records"), auditors and admins (drafts, checklists, approving accounts, roles, forms, the dispute window…).
* **Search** — one box filters the menu cards, guides and FAQs together and opens the matches.

Where the text lives: `HELP_TOPICS`, `HELP_FAQS`, `HELP_MENU` and `HELP_INTRO` in `public/index.html` (between the `HELP-START` / `HELP-END` markers). To change what a group of users reads, edit the `show` condition of an FAQ or the guide's text; to document a new menu item, add it to `HELP_MENU` and `HELP_TOPICS` (a test fails if a menu item has no guide). `npm test` checks that each kind of account gets only its own guides and FAQs.


## Admin levels (Executive Administrator & Operations Administrators)

**User Management → Administrators & access levels** (Executive Administrator only).

| Level | What it can do |
|---|---|
| **Executive Administrator** | Everything. The only level that creates / edits / deletes admins and roles, branding, new / deleted forms, shared Reference lists and the default settings. Every admin that existed before this feature is an Executive Administrator automatically — nothing to migrate. |
| **Operations Administrator** | Only what an Executive Administrator assigned: **features** (Dashboard, Submit Audit, Records, Disputes, User Management, Approve sign-ups, Reference Data, Form Builder, Password Resets, Activity Log, Settings), **departments** (one or many audit forms — PSA, Adviser, any Form Builder form, or "all"), the **account types** it may manage (Auditor, Associate, Custom roles) and the **roles** it may hand out. |

Rules (enforced by the API, not just the menu):

* Every feature applies **only to the Operations Administrator's departments** — other forms don't exist for it (lists, records, dashboards, disputes, checklists, settings).
* An Operations Administrator **never sees an admin account or any admin's access**, and sees/manages only accounts that lie *entirely* inside its departments, account types and roles. It cannot create admins, promote anyone, or hand out more than it has.
* One Operations Administrator's changes never change another's view: dashboard / dispute-window settings are saved per form (only its own forms' entries are replaced); Reference lists shared with another department (e.g. *Auditors* used by both PSA and Adviser) stay Executive Administrator-only.
* Anything not explicitly granted is refused; an unreadable access cell grants nothing. Revoking an Operations Administrator takes effect within seconds. At least one approved Executive Administrator must always remain.

Data: two columns of the `users` table (`admin_level`, `admin_access`) hold this. Code: `api/_admin.js` (permission rules), enforced in `api/users.js`, `_roles.js`, `_auth.js` and each feature's route. Tests: `tests/admin-levels.test.mjs`.

### Names shown on screen vs. values stored in the database

| Shown to people | Stored value (unchanged) |
|---|---|
| Executive Administrator | `Users.role = admin`, `admin_level = super` (or empty) |
| Operations Administrator | `Users.role = admin`, `admin_level = sub` |
| Associate | `Users.role = viewer_l1` |

Only the wording on screen was renamed. No stored data needs to change, and the code still uses the stored values.

### Help & FAQs

* One entry point: **Help** in the main menu (it is on every account's menu and in the phone's bottom bar). The name menu at the top right keeps only account actions (Dark Mode, Change Photo, Change Password, Sign Out).
* The chat assistant answers from the same Help & FAQs entries the Help page shows, so they never disagree and the text always fits the account asking. A question that is plainly one of the FAQs is answered straight from it; every other question is answered exactly as before, and only when the assistant recognises nothing does it look through the Help entries before saying it is not sure. "Open Help & FAQs" (or "FAQs", "user guide") opens the page. Code: the `HELPBOT` block in `public/index.html`; tests: `tests/help-chat.test.mjs`.

### Reference Data: deleting

* **Remove several values at once:** tick values in a list (or "Select all"), then **Remove selected**. It is the same soft removal as removing one value: the audits keep their names and every value can be brought back from **Show removed**. API: `POST /api/reference { action:'remove_many', category, ids }`.
* **Delete a list:** your own lists (the ones made with **Add list**) have a trash icon in the list menu and a **Delete this list** section under the list. A list that a form still uses is not deleted: the screen says which form uses it and offers Form Builder. The six built-in lists (Associates, Advisers, Auditors, Programs, Case Types, Insurers) cannot be deleted because the built-in forms depend on them, but their values can be removed.
* Operations Administrators can remove values only in lists that belong to their departments, and cannot delete or add lists.

## Audit comments, Yes / N/A / No criteria and Print record

* **Comment option (Form Builder → Edit → panel 5, "Audit comments").** Each form chooses how auditors comment: **Comments for overall (one comment box)** — the default, exactly as before; **Comment for each criterion** — a box under every criterion and no overall box; or **Overall comment plus a comment for each criterion**. It applies to new audits and edits; comments already saved are never removed, and a record always shows what was written on it. Stored as `commentMode` in the form definition (`criteria` or `both`; the default `overall` is not stored). A criterion's comment (max 1000 characters) is kept in the record's `details` JSON under `_item_comments` (`{ criterionId: text }`) — no new sheet column. Send it as `itemComments` on `POST`/`PUT` of `/api/audits`, `/api/adviser-audits` and `/api/forms?records=1`; a request that omits it leaves the stored comments untouched, and an empty text clears that criterion's comment. Forms that use per-criterion comments get an extra **Criteria Comments** column in the Records CSV.
* **Yes / N/A / No.** The answer type of a criterion can now be **Yes / N/A / No**. The auditor sees **Yes, N/A, No**; N/A is left out of the score (the scoring engine is unchanged). Stored as `mode: 'compliance'` plus `na: true`. Yes / No, Pass / Fail only and Number score work as before.
* **Print record.** A **Print** button in the record window (Records, My Records and disputes) and a print icon on every record row print the whole audit form: details, every section and criterion with its result and comment, section and overall scores, PASS / FAIL, overall comments and missed actions.

## Settings → Dashboard → Preview

* **Preview Dashboard** (a card at the top of *Settings → Dashboard*, and a button in the Save bar while that section is open) shows the real Dashboard full-screen using the choices on the page **as they are right now — saved or not**: chart types, *Dashboard data* ticks and the Arrange order. A badge says whether it shows unsaved changes or the saved Dashboard. It opens on the form being edited below, and the usual form dropdown, filters and charts all work inside it.
* Previewing **saves nothing and sends nothing to the server**. Close it with *Close preview* or **Esc**; the saved choices, filters and chart state are put back exactly as they were, and your unsaved changes stay on the Settings page, ready to **Save changes** or **Discard changes**.
* Technical: while the preview is open `chartPrefs` / `dashData` hold the drafts and `loadChartPrefs()` / `loadDashData()` leave them alone (`dashPreview` is set); `dashPreviewClose()` restores everything it touched.

## Dashboard — chart sizes (Settings → Dashboard → Dashboard data)

Under **Choose what to show**, every ticked **chart** now has a **Size** row below its chart type. Pick one per chart:

| Size | Width on a desktop | Height |
|---|---|---|
| **Auto** (default) | the layout the chart always had — half a row, or the whole row for wide charts (e.g. a long Criteria list, By person) | as before |
| **Small** | one third of the row | 240 px |
| **Medium** | half of the row | 300 px |
| **Large** | two thirds of the row | 360 px |
| **Full width** | the whole row | 420 px |

* **Number cards have no size** (they stay a row of cards across the top). Charts in the *Arrange* list show their size next to the chart type.
* **Rows fill in the arranged order.** Charts are placed left-to-right in the order of the *Arrange* list; a chart that does not fit in the rest of the row starts the next one (e.g. Small + Small + Small = one row; Large + Small = one row). An **Auto** chart that ends a row short stretches over the gap, as a lone chart always did. A chart with a chosen size is never stretched, so a Small chart on its own row leaves the rest empty.
* **Other screens.** Tablets (768–1023 px) use two columns (Small / Medium = half, Large / Full width = whole row); phones stay one column (only the height changes). A list of bars never gets less height than its rows need.
* **Per dashboard or for all.** Like the rest of *Dashboard data*, sizes are set for *All dashboards* or for one form, saved with **Save changes**, shown in **Preview Dashboard** before saving, and seen by everyone.
* **Nothing changes until an admin picks a size.** No size = the original layout and heights exactly. Saved choices from before this feature keep working.
* Technical: a chart entry in the `dashboard_data` setting is now `{ src, chart, size? }` with `size` one of `sm | md | lg | full` (`CHART_SIZES` in `api/stats.js`; anything else is dropped on save). The layout is `arrangeSizedCards()` / `dashPack()` and `DASH_SIZES` in `public/index.html`; the sized grid CSS is `.dash-sized`. No new API route or sheet column. Tests: `tests/dashboard-data.test.mjs`.

## Form Builder — import an audit form from a file

* **Import from file** (button next to *New Form*, top-level administrators only). Upload the audit form you already use — **Excel (.xlsx, .xls) or CSV**, or use **Paste text** for a Word / PDF form (copy its table or list; tabs, `|` and plain lines are understood). The browser only turns it into a grid of cells; `POST /api/forms?import=1` (admin) reads the grid with `api/_formimport.js` and returns `{ model, definition, error? }`. **Analysing never saves anything.**
* **What the system recognises.** Lines above the table such as *Auditor:*, *Date:*, *Policy Number:*, *Agent Name:* → detail fields (Date and Auditor use the built-in locked fields; names, programs, case types and insurers are matched to the right **reference lists**; the first person-like field is the *person audited* and the first reference-like one the *reference number*). Column names such as *Section, Criteria, Guidance, Weight, Points, Critical, Comments, Answer type* and *Yes / No / N/A* columns → sections, guidance, weights, **Number-score** criteria (max = the points), **Pass/Fail**, **N/A** answers, critical flags and a comment box under each criterion. Headings (ALL CAPS, ending in “:”, “Section 1 …”, or set apart by blank lines) → sections, which also get an icon from their words. *Pass mark: 85%* → the passing rate; a *Missed actions* list → the missed-action options. Numbering (“1.”, “2.1”, “a)”), totals, signatures and comment lines are left out.
* **Fitted to the system.** Titles and guidance are trimmed to the limits, sections of more than 60 criteria are split, the 30-section / 200-criterion limits are enforced (and reported), and the result goes through the same `sanitizeDefinition` that saving a form uses — what the review screen shows is what is saved. Anything unclear is said in plain words (“This layout was not recognised clearly …”).
* **Two ways to finish.** **Create form automatically** builds the form from the system's best reading. **Adjust manually** lets the admin correct it first: the form name, passing rate, default answer type and comment style; the **header row** (click a row) and **what each column holds**; each detail field (include, label, type, list or options, and whether it is the person / reference); each section (include, rename). Every correction re-reads the file on the server, and the count under the screen updates. Either way the new form opens in the normal editor for any last change. Creating uses the ordinary `POST /api/forms` with the definition (and `imported_from` for the Activity Log: *Created a form from a file*; analysing is not logged).
* Not supported: Word / PDF files themselves (paste their text instead) and scanned images.

## Dashboard — charts per line and resizing by dragging (Settings → Dashboard → Dashboard data)

* **Charts per line.** In *Dashboard data*, once a selection is chosen, **Charts per line** (Auto · 1 · 2 · 3 · **All in one line**) lines the charts up side by side in equal columns. It applies to charts that have no size of their own and ignores "wide by nature"; a short last line keeps the same width instead of stretching. **Auto** is the original arrangement. It is set for *All dashboards* or for one form (a form without its own value follows *All dashboards*) and is stored as `rows` (`{ all, forms: { <formId>: n } }`, with `n` = 1, 2, 3 or `"all"`) inside the same `dashboard_data` value.

* **All in one line.** Puts **every** chart of the dashboard on a single line, in the arranged order, each with the same width (at least about 21 rem wide). When they do not all fit across the screen the line **scrolls sideways**. It applies from tablet size up; a phone keeps one chart per row. In this layout the chart sizes and dragged widths are not used (the charts are equal), dragging a chart's corner changes only its **height**, and dragging a chart by its handle only decides whether it goes **before** or **after** another chart — there is no six-per-line limit. Choose **Auto** or **1 / 2 / 3** again and the charts return to their sizes and dragged widths, which were never erased.
* **Pick the layout inside the preview.** The top bar of **Preview Dashboard** has its own **Charts per line** buttons (Auto · 1 · 2 · 3 · All in one line), so you can see the result straight away while you drag, resize and place charts. The button that is lit is what the dashboard being previewed uses. It follows the same rule as dragging: the form's own choice, the *All dashboards* one when Settings is editing it, otherwise a copy is made for this form. It changes only the unsaved draft — press **Save changes** to keep it.
* **Resize by dragging.** In **Preview Dashboard**, every chart of a chosen selection has a handle in its bottom-right corner. Drag it sideways to change how many of the desktop's six columns the chart takes (it snaps to whole columns) and up / down for its height (steps of 10 px, 160–900); a dashed outline shows the result and releasing writes it into the unsaved draft. The arrow keys on the focused handle do the same, **Escape** cancels a drag. Nothing is saved until **Save changes**. The result is stored on the chart's entry as `w` (1–6) and `h` (px) and **wins over its Size**; picking Auto or a size in the Size row replaces it (the row shows **Custom** meanwhile). On screens under 1024 px only the height can be changed.
* **Which list changes.** The form's own choice; or *All dashboards* when that is what Settings is editing and the form follows it; otherwise a copy of the choice is made for that form (so resizing one dashboard never silently changes the others). A dashboard still on the **Original layout** has no handles — choose what it shows first. An Operations Administrator only ever changes its own forms.
* Nothing set = the dashboard looks exactly as before. Saving goes through the same `PUT /api/stats?dashboard_data=1`; unknown or out-of-range values are dropped.

## Dashboard — combination graphs and placing charts (Settings → Dashboard)

* **Combination graphs (admin).** *Settings → Dashboard → Combination graphs* draws several measurements of **one grouping** in a single chart. Press **New combination graph**, give it a name, choose what it is **grouped by** — *Score trend* (follows Week / Month / Year Trend), *Sections*, *Criteria*, *By person*, or — when *Apply to* is a single form — any category field such as *Program* or *Case Type* — and tick **what is combined** (at least two, one of them the score or the number of audits): **Average score** (%, left axis), **Number of audits** (own axis on the right) and the **Pass-mark line** (only drawn when the form has a passing rate). Each measurement is drawn as **Columns**, **Line** or **Area**. A graph can be changed (**Edit**), given a **Size** like any chart, or removed; up to 10 per list. It is drawn only where there is data, follows the Dashboard filters, and opens full-size when clicked like every other chart.
* **It is one more entry of the Dashboard-data list**, so *Apply to*, *Arrange*, *Size*, *Charts per line*, the preview, **Save changes** and **Discard** all work on it unchanged. The definition travels inside the entry: `{ src: "combo:<id>", chart: "combo", combo: { name, base, series: [{ m: "avg" | "count" | "pass", kind: "bar" | "line" | "area" }] } }` (`base` = `trend`, `sections`, `criteria`, `person` or `field:<key>`). `sanitizeDashboardData` drops anything unusable (unknown grouping, fewer than two measurements, no score / count).
* **Original layout.** Adding a graph to a dashboard that is still on its original layout turns on *Choose what to show* with everything it shows today ticked (the By Associate / Program / Case Type drop-down of the PSA bar chart is a plain title in a chosen selection, as before). *Choose for this form* keeps the combination graphs of *All dashboards* whose grouping the form has.
* **Placing charts by dragging.** In **Preview Dashboard** every chart has a handle (⠿, next to the enlarge button). Drag it and drop it **on the left / right edge of another chart** to put the two on the **same line** (up to six per line; the line's width is split between them unless the charts already have widths that fit) or on the **upper / lower half** of another chart to give it a **line of its own** above / below. A bar shows where it will land, the page scrolls when the pointer is near its top / bottom edge, **Escape** cancels, and it works with a finger or pen too (preview window at least 1024 px wide — below that the dashboard is one / two columns). It applies to **every** chart, not only combination graphs, and only inside the preview; nothing is saved until **Save changes**. **Reset lines** (preview header) forgets the lines made by dragging; the order and the sizes stay.
* **How a line is stored.** Dropping writes the new order into the list and an optional `nl: true` ("starts a new line") on the first chart of every line, plus `w` (1–6 columns) on charts that had to share a line. A list with no `nl` lays out exactly as before. Which list changes follows the same rule as resizing (the form's own; *All dashboards* when Settings is editing it; otherwise a copy for that form). Saving goes through the same `PUT /api/stats?dashboard_data=1`.
* **Crowded charts scroll sideways.** A column / line chart whose points would not fit its card (combination graphs, *Sections*, *Criteria*, a category field, … — the Trend and *By person* charts always did) gets a comfortable width per point and a scroll bar. The value axis (both axes of a combination graph) stays in view beside the scroll area, so it can still be read while scrolling. A chart that fits is left exactly as it was; the enlarged view shows everything at once as before.
* **Line look.** Every chart drawn as a **line, area or radar**, and every combination graph with a line / area series, has **Line look** sliders under it in *Settings → Dashboard* (in *Dashboard data* for the usual charts, in *Combination graphs* for those): **Brightness** (20–200 %; 100 % = the original colour, less fades the line, more makes it lighter and more vivid) and **Point size** (0–12 px; 0 hides the points). *Reset* returns to the original look. Stored as optional `lb` and `ps` on the list entry; absent = the look the chart always had. Only the line is restyled — columns and the pass-mark line are not — and it is applied after the chart is drawn, so the data and the enlarged view are unaffected.
* Tests: `tests/combo-graphs.test.mjs`.

## Records, My Records and the Activity Log — no sideways scrolling

The three tables fit the card: long text (client names, the Activity Log's *Target* and *Details*, …) **wraps onto more lines instead of being cut off or pushed off the right edge**, so every column is visible at once on a laptop or tablet. The View / Print buttons stay together; words are kept whole (only a string too long for its column is broken). On a **phone (under 720 px)** a table of 6–8 columns cannot fit, so each row becomes its own small card of *column name — value* lines. The tables are drawn exactly as before — the CSS class `fit-table` on `#records-body`, `#my-records-body` and `#act-body` does the work, and `fitTableLabels()` (re-run by one `MutationObserver` on the page content whenever a table is drawn again) copies each column's name onto its cells for the phone layout. Tests: `tests/fit-tables.test.mjs`.

## Dashboard — click a chart to enlarge it

* **Click any chart** on a Dashboard (or use the small corner button that appears when you point at a chart card) and it opens as a large **floating window** over the page, with a dimmed background. It shows the same chart — same type, colours and tooltips — drawn bigger, with its y-axis on the chart itself. Charts with many points scroll sideways inside the window; long lists of bars keep their row height.
* Close it with the **X**, **Esc** or a click on the dim background. It works the same inside *Settings → Dashboard → Preview*; there Esc closes the enlarged chart first, then the preview.
* **Nothing else changed:** on *By Associate / By Adviser* a click on a bar or point still filters the whole dashboard to that person — only a click on the empty part of the chart (or the corner button) opens the window, and the enlarged copy never filters anything. The window only looks; it saves nothing and does not call the server.
* Technical: `dashDecorateCharts()` adds the buttons after each dashboard draw; `dashZoomOpen()` builds the copy from `chart.config` (`dashCloneCfg`), drops the side-canvas axis plugins (`fixedYAxis*`) and switches the hidden y-axis on, and removes `onClick` / `onHover` from the copy.
