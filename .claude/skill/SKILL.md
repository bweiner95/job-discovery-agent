---
name: job-hunt
description: >
  Runs the full job search pipeline: scrapes new roles, scores them, scans Gmail for
  application updates, and opens the unified dashboard.
  Trigger whenever the user says "run job hunt", "check for new jobs", "find jobs",
  "job search", "any new jobs today", "check my pipeline", "update pipeline",
  "application tracker", "job tracker", "any new emails about jobs", "pipeline status",
  "where are my applications", or asks about their job search status or active applications.
---

# Job Hunt Skill

Runs the complete job search and application tracking pipeline at
`<YOUR_PROJECT_PATH>`.

**Two pipelines run together:**
1. **Job Discovery** — scrapes Greenhouse, Lever, Ashby, LinkedIn, and optionally Google Jobs
2. **Application Pipeline** — scans Gmail for job emails and updates application status

---

## Part 1 — Job Discovery

### Step 1 — Run Greenhouse + Lever + Ashby scrapers

```bash
cd "<YOUR_PROJECT_PATH>" && node src/index.js --run-now
```

This runs all three ATS scrapers (Greenhouse, Lever, Ashby) plus the LinkedIn guest-API scraper and SerpAPI (if configured). Ashby returns full job descriptions inline, so its jobs come into the DB with richer context.

Note the output: per-source counts and total fetched, new vs. duplicates.

### Step 2 — LinkedIn (Chrome MCP)

**Availability:** Chrome MCP may not be connected in unattended runs. Check first with `list_connected_browsers`. Depending on the install, the tool prefix is `mcp__Claude_in_Chrome__` or `mcp__claude-in-chrome__`; use whichever is loaded.
- **Not connected:** skip this step, report LinkedIn new jobs = 0, and continue to Step 2.5.
- **Connected:** open one new tab (`navigate` with `newTab: true`), do every search in it, and close it at the end.

**LinkedIn's logged-in search changed (Dec 2026).** `/jobs/search/?…` now redirects to `/jobs/search-results/`. The new page behaves differently:
- It **keeps** `keywords=` and `f_TPR=` (`r604800` = past week).
- It **ignores** `location=`. Use `geoId=` instead: SF Bay Area `90000084`, Los Angeles Metro `90000049`, New York City Metro `90000070`, United States `103644278`.
- It **ignores** `f_WT=2` (remote). For a URL that contains `f_WT=2`, apply the filter by hand after the page loads. Take a screenshot, real-click **Workplace type**, tick **Remote**, then click **Show results**. Confirm the cards now say "(Remote)". LinkedIn doesn't write this filter back into the URL.
- Job cards are `div[role=button][componentkey^="job-card-component-ref-<jobId>"]`. Read their text from **text nodes**: `innerText` collapses into one run-on line when the tab isn't on screen.

Read the URLs:
```bash
cd "<YOUR_PROJECT_PATH>"
node --input-type=module -e "import('./src/candidate-profile.js').then(p => console.log(JSON.stringify(p.LINKEDIN_SEARCH_URLS ?? [])))"
```
If the array is empty or undefined (setup hasn't been run), skip Step 2.

**2a. Reset the scratch store** once, on any linkedin.com page, before the first URL:
```javascript
localStorage.removeItem('__jobhunt_li'); 'reset';
```

**2b. For each URL:** navigate, apply the Remote filter if the URL has `f_WT=2`, then run this script with `javascript_tool`. It scrolls the list, extracts the cards, clicks **Next** once (a JS `.click()` works for pagination), and extracts page 2. Results accumulate in `localStorage`, so they survive navigation between URLs.
```javascript
await new Promise(r => setTimeout(r, 3000));
const KEY = '__jobhunt_li', store = JSON.parse(localStorage.getItem(KEY) || '{}');
const sel = 'div[role=button][componentkey^="job-card-component-ref-"]';
const SKIP = /^(Promoted|Easy Apply|Viewed|Applied|Saved|Actively reviewing applicants|·|Dismiss|Be an early applicant|\(Verified job\)|Verified job)$|connections? work|alumni works?|school alumni|^Posted |ago$|^Reposted|applicants?$|benefits?$|^\d+$/i;
const parse = c => { const w = document.createTreeWalker(c, NodeFilter.SHOW_TEXT); const parts = []; let n;
  while ((n = w.nextNode())) { const t = n.nodeValue.trim().replace(/^Selected,\s*/, '').replace(/\s*\(Verified job\)\s*$/i, ''); if (t && !SKIP.test(t)) parts.push(t); }
  const lines = parts.filter((s, i) => i === 0 || s !== parts[i - 1]);
  const salary = lines.find(l => /\$[\d,.]+K?\s*\/\s*(yr|hr)/i.test(l)) || null; const rest = lines.filter(l => l !== salary);
  return { title: rest[0] || '', company: rest[1] || '', location: rest[2] || '', salary }; };
const extract = async () => { let el = document.querySelector(sel);
  while (el && el !== document.body) { const s = getComputedStyle(el); if (/(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 10) break; el = el.parentElement; }
  if (el && el !== document.body) for (let i = 1; i <= 16; i++) { el.scrollTop = el.scrollHeight * i / 16; await new Promise(r => setTimeout(r, 450)); }
  let added = 0; for (const c of document.querySelectorAll(sel)) { const id = c.getAttribute('componentkey').replace('job-card-component-ref-', ''); const p = parse(c); if (p.title && !store[id]) { store[id] = { job_id: id, ...p }; added++; } }
  localStorage.setItem(KEY, JSON.stringify(store)); return added; };
const log = ['p1 +' + await extract()];
const next = [...document.querySelectorAll('button')].find(b => /^next$/i.test((b.getAttribute('aria-label') || b.innerText || '').trim()));
if (next && !next.disabled) { const before = document.querySelector(sel)?.getAttribute('componentkey'); next.click();
  for (let t = 0; t < 20; t++) { await new Promise(r => setTimeout(r, 500)); if (document.querySelector(sel)?.getAttribute('componentkey') !== before) break; }
  await new Promise(r => setTimeout(r, 1500)); log.push('p2 +' + await extract()); }
JSON.stringify({ log, total: Object.keys(store).length });
```
Spot-check: `total` should grow by about 25 per page. If it stays at 0, take a screenshot. A login wall or a changed card selector are the usual causes.

**2c. Get the data out.** `javascript_tool` output is truncated at about 1 KB, and results containing query strings are blocked. Instead, render the JSON into the page and read it back with `get_page_text`:
```javascript
const jobs = Object.values(JSON.parse(localStorage.getItem('__jobhunt_li') || '{}'));
document.body.innerHTML = ''; const pre = document.createElement('pre');
pre.textContent = 'BEGINJSON' + JSON.stringify(jobs) + 'ENDJSON'; document.body.appendChild(pre); jobs.length;
```
Call `get_page_text` and take the text between `BEGINJSON` and `ENDJSON`. Then run `localStorage.removeItem('__jobhunt_li')` and close the tab.

**2d. Store.** Save the extracted array to a temp file, for example `/tmp/li.json`, and map it into the store format:
```bash
cd "<YOUR_PROJECT_PATH>"
node -e 'const a=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(JSON.stringify(a.filter(j=>j.title&&j.company).map(j=>({job_id:j.job_id,title:j.title,company:j.company,location:j.location,salary:j.salary||null,url:"https://www.linkedin.com/jobs/view/"+j.job_id+"/",external_url:null,source:"linkedin",posted_at:null,description:null}))))' /tmp/li.json | node scripts/store-linkedin-jobs.js
```

**Descriptions:** skip enrichment. The old click-to-load `.jobs-description__content` pane doesn't exist on the new page. LinkedIn rows are scored on title, company, location and salary (salary is captured from the card when LinkedIn shows it). `scripts/enrich-linkedin-descriptions.js` still works if a future method recovers the descriptions.

### Step 2.5 — Ali Rohde Jobs Substack (weekly)

Search Gmail (see **Gmail tools** in Part 2) for `from:alirohdejobs@substack.com after:YYYY/MM/DD`. For each new edition (compare subject "Edition NNN" against existing `e{NNN}-...` job_ids in the DB), fetch the full body and pass to:

```bash
cd "<YOUR_PROJECT_PATH>"
# Save the plain-text body verbatim to a temp file first (e.g. /tmp/newsletter.txt), then:
node -e 'const fs=require("fs");process.stdout.write(JSON.stringify({subject:process.argv[1],messageId:process.argv[2],date:process.argv[3],body:fs.readFileSync(process.argv[4],"utf8")}))' "<SUBJECT>" "<MSG_ID>" "YYYY-MM-DD" /tmp/newsletter.txt | node scripts/process-alirohde-email.js
```

The processor parses listings, resolves Substack redirects to real ATS URLs, and inserts with `source='alirohde'`. Output: `{ edition, totalParsed, new, dupes, crossSourceDupes, resolved }`.

Skip silently if no new editions are found.

### Step 2.5b — AI Operators Substack (bi-weekly)

Same shape as Ali Rohde, different sender + line format. Search `from:aioperators@substack.com after:YYYY/MM/DD`. For each new volume (compare subject "Vol. NNN" against existing `v{NNN}-...` job_ids in the DB), fetch and pipe to:

```bash
cd "<YOUR_PROJECT_PATH>"
# Save the plain-text body verbatim to a temp file first (e.g. /tmp/newsletter.txt), then:
node -e 'const fs=require("fs");process.stdout.write(JSON.stringify({subject:process.argv[1],messageId:process.argv[2],date:process.argv[3],body:fs.readFileSync(process.argv[4],"utf8")}))' "<SUBJECT>" "<MSG_ID>" "YYYY-MM-DD" /tmp/newsletter.txt | node scripts/process-aioperators-email.js
```

Line format is **company-first** (different from Ali Rohde): `Company (Stage, Industry, Location), Title [substack-redirect-url]`. Parser triggers on the "Roundup of N new AI roles" header. Both parsers strip Gmail's `[ url ]` link padding themselves, so pass the body exactly as fetched. Inserts with `source='aioperators'`. Output: `{ vol, totalParsed, new, dupes, crossSourceDupes, resolved }`.

Skip silently if no new volume since the last processed `v{NNN}`.

### Step 2.6 — Backfill salary + years-of-experience

```bash
cd "<YOUR_PROJECT_PATH>" && node scripts/backfill-salary.js
```

Re-fetches the Greenhouse/Ashby/Lever boards and fills `salary` and
`years_experience` for any row still missing them (matched by `source` +
`job_id`, so `applied`/`not_fit` statuses are preserved). New scrapes
populate these inline; this only catches older rows or ranges published
after first capture. Idempotent and fast — run every time.

### Step 3 — Score new jobs natively

Read `src/candidate-profile.js`. **First, query recent user feedback on jobs they marked "not a fit"** so you can use it as context when scoring:

```bash
cd "<YOUR_PROJECT_PATH>"
node --input-type=module << 'EOF'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('jobs.db');
const feedback = db.prepare("SELECT title, company, location, score, not_fit_reason FROM jobs WHERE status = 'not_fit' AND not_fit_reason IS NOT NULL AND not_fit_reason != '' ORDER BY id DESC LIMIT 30").all();
console.log(JSON.stringify(feedback, null, 2));
db.close();
EOF
```

Use this feedback as additional context — if the user repeatedly rejects similar roles, score similar new roles lower. If a strong pattern emerges, surface a rubric-update suggestion in the final summary (do NOT auto-edit the profile).

**Auto-archive low scores, stale LinkedIn, AND high-YOE listings** after scoring. Low-score auto-archive (≤ 3) catches obvious non-fits. Stale-LinkedIn removes listings >14 days old (LinkedIn's r604800 filter only surfaces past-week jobs, so older listings are almost always closed/filled). High-YOE removes postings whose parsed `years_experience` floor exceeds the candidate's `MAX_YOE_FLOOR` (set in `candidate-profile.js` — if unset or null, the YOE pass is skipped). All three run after the scoring `UPDATE`:

```bash
cd "<YOUR_PROJECT_PATH>"
node --input-type=module << 'EOF'
import { DatabaseSync } from 'node:sqlite';
import { yoeFloor } from './src/scrapers/salary.js';
const profile = await import('./src/candidate-profile.js').catch(() => ({}));
const MAX_YOE = Number.isFinite(profile.MAX_YOE_FLOOR) ? profile.MAX_YOE_FLOOR : null;
const db = new DatabaseSync('jobs.db');
const lowScore = db.prepare(`
  UPDATE jobs SET status = 'not_fit',
    not_fit_reason = COALESCE(score_reason, 'Auto-archived: score ' || score || ' below fit threshold')
  WHERE score <= 3 AND (status IS NULL OR status = 'active') AND duplicate_of IS NULL
`).run();
const stale = db.prepare(`
  UPDATE jobs SET status = 'not_fit',
    not_fit_reason = 'Auto-archived: LinkedIn listing >14 days old, likely no longer accepting applications'
  WHERE source='linkedin' AND (status IS NULL OR status='active') AND duplicate_of IS NULL
    AND created_at < datetime('now', '-14 days')
`).run();
let yoeCount = 0;
if (MAX_YOE != null) {
  const yoeRows = db.prepare(`SELECT id, years_experience FROM jobs WHERE status='active' AND years_experience IS NOT NULL AND duplicate_of IS NULL`).all();
  const yoeUpd = db.prepare(`UPDATE jobs SET status='not_fit', not_fit_reason = COALESCE(not_fit_reason, 'Auto-archived: YOE requirement exceeds ' || ? || ' years (' || years_experience || ')') WHERE id = ?`);
  for (const r of yoeRows) { const f = yoeFloor(r.years_experience); if (f != null && f > MAX_YOE) { yoeUpd.run(MAX_YOE, r.id); yoeCount++; } }
}
console.log('Auto-archived', lowScore.changes, 'low-scored +', stale.changes, 'stale LinkedIn +', yoeCount, 'high-YOE');
db.close();
EOF
```

Query unscored jobs:
```bash
cd "<YOUR_PROJECT_PATH>"
node --input-type=module << 'EOF'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('jobs.db');
const jobs = db.prepare("SELECT id, title, company, location, description, salary FROM jobs WHERE score IS NULL AND (status IS NULL OR status NOT IN ('not_fit', 'applied'))").all();
console.log(JSON.stringify(jobs));
db.close();
EOF
```

Score each job 1–10 using CANDIDATE_PROFILE and SCORING_RUBRIC. Update DB:
```bash
cd "<YOUR_PROJECT_PATH>"
node --input-type=module << 'EOF'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('jobs.db');
// db.prepare("UPDATE jobs SET score=?, score_reason=? WHERE id=?").run(SCORE, 'REASON', ID);
db.close();
EOF
```

---

## Part 2 — Application Pipeline

### Step 4 — Determine Gmail scan window

```bash
cd "<YOUR_PROJECT_PATH>"
node --input-type=module <<'EOF'
import { isFirstRun } from './src/pipeline/db.js';
const first = isFirstRun();
const FLOOR = new Date('2026-04-01');
const incremental = new Date(Date.now() - 24 * 60 * 60 * 1000);
const since = first ? FLOOR : (incremental > FLOOR ? incremental : FLOOR);
console.log(JSON.stringify({ firstRun: first, since: since.toISOString().split('T')[0] }));
EOF
```

### Step 5 — Check Gmail auth, then search

**Gmail tools.** Two Gmail connectors may be installed. Use them in this order:
1. **claude.ai Gmail connector.** Its tool names end in `__search_threads` and `__get_message`, and the server name is a UUID. Find it with ToolSearch: `gmail search_threads`. Search with `search_threads` (`query`, `pageSize` up to 50). Read with `get_message`, passing the message `id` from the search and `messageFormat: "PLAIN_TEXT"`. The body is in `plaintextBody`.
2. **Local `mcp__gmail__*` server.** Use `search_emails` and `read_email`. As of 2026-12 it returns `invalid_grant` until it's re-authorized, so treat it as a fallback only.

Map either connector's results to `{ threadId, messageId, subject, from, to, body, snippet, date }` for the processors below.

**IMPORTANT: Before using Gmail, verify auth is working.**

Health check: search `from:me` for 1 result with the claude.ai Gmail connector (see **Gmail tools** above). If it isn't installed, use `mcp__gmail__search_emails` instead.

- If it **succeeds**: proceed to the full search below.
- If it **fails with any auth error** (invalid_grant, invalid_request, unauthorized, etc.):
  1. Use `mcp__Claude_in_Chrome__navigate` to open `https://claude.ai/settings/connections` in Chrome.
  2. Also run: `open -a "Claude"` to bring the Claude app to focus.
  3. Skip the Gmail steps and note the auth failure in the Step 10 summary.

If auth is healthy, run **two** searches with the Gmail tool that passed the health check (replace DATE with `since` from Step 4, format `YYYY/MM/DD`):

**Search 1 — Inbound (recruiters / ATS):**
```
(subject:(application OR interview OR offer OR rejection OR "thank you for applying" OR "moving forward" OR "next steps" OR recruiter OR "your application" OR "phone screen" OR "we'd like to" OR "position has been filled" OR "take home" OR "assignment" OR "case study") OR from:(greenhouse.io OR lever.co OR workday.com OR ashbyhq.com OR taleo.net OR icims.com OR jobvite.com OR smartrecruiters.com OR bamboohr.com OR dover.com)) after:DATE
```

**Search 2 — Outbound (user-sent thank-you notes after interviews):**
```
from:me (subject:(thank OR "great speaking" OR "great chatting" OR "great meeting" OR "following up" OR "looking forward" OR "appreciate") OR "thank you for taking the time" OR "really enjoyed our" OR "looking forward to next steps") after:DATE
```

Retrieve up to 100 results from each. Dedup by messageId when combining.

### Step 6 — Fetch email bodies

For each email, fetch the full plain-text body (claude.ai connector: `get_message` with `messageFormat: "PLAIN_TEXT"`; local server: `mcp__gmail__read_email`). Build a JSON array:
```json
[
  {
    "threadId": "...",
    "messageId": "...",
    "subject": "...",
    "from": "sender@company.com",
    "to": "...",
    "body": "plain text body...",
    "snippet": "...",
    "date": "2026-04-20"
  }
]
```

### Step 7 — Classify and store

Pass `USER_EMAIL` so the classifier can correctly identify outbound thank-you notes as `interview_follow_up` events:

```bash
cd "<YOUR_PROJECT_PATH>"
USER_EMAIL=your.email@gmail.com node scripts/process-emails.js << 'EMAILEOF'
[PASTE COMBINED JSON ARRAY HERE — inbound + outbound emails]
EMAILEOF
```

### Step 8 — Get pipeline summary

```bash
cd "<YOUR_PROJECT_PATH>"
node scripts/get-pipeline.js
```

---

## Step 8.5 — LinkedIn connection scan (optional, manual trigger)

NOT part of every agent run. Trigger when the user asks for "connections at X" / "who do I know at X" / "find referrals for X", or wants intro paths before applying to a high-score role.

```bash
# 1. Build the work queue
node scripts/connections-queue.js --companies "Apple,Discord,MrBeast"   # explicit
# or:
node scripts/connections-queue.js --from-pipeline-active                # active apps
node scripts/connections-queue.js --from-jobs-min-score 7               # pre-apply

# 2. For each company missing linkedin_id, resolve once and cache:
#    Navigate Chrome to https://www.linkedin.com/company/{slug}/, grab the
#    first urn:li:fsd_company:N from page source, then:
node scripts/store-connections.js cache-id "Apple" "162479" "https://www.linkedin.com/company/apple/"
```

For each pass in the queue, navigate to the URL, scroll a few times, extract results via Chrome MCP JS:

```javascript
// Result-row detection: walk up each /in/ link until the ancestor DIV
// contains exactly 4 /in/ links (current LinkedIn signature). Dedupe by
// WeakSet of containers + Set of slugs.
// Name: lines[0] with trailing " • 1st"/"• 2nd" stripped.
// Headline: first line after name that is NOT a degree marker
// (^[•·]?\s*(1st|2nd|3rd)) or CTA (Connect/Message/Follow).
// Degree: capture from the degree-marker line (1/2).
```

Then pipe to storage. **For Pass B (2nd-degree via prior employer), set `is_priority_prior_employer: true` and `prior_employer_match` to the prior employer's LinkedIn company ID.**

```bash
echo '[{"company":"Apple","name":"...","headline":"...","profile_url":"https://www.linkedin.com/in/SLUG/","degree":1,"is_priority_prior_employer":false}]' | node scripts/store-connections.js connections
```

Pace 4–5 sec between LinkedIn navigations. Don't paginate beyond first page in v1.

## Step 9 — Refresh dashboard

The dashboard runs persistently via pm2:

```bash
pm2 restart job-dashboard
```

If pm2 is not running it:
```bash
cd "<YOUR_PROJECT_PATH>" && pm2 start scripts/serve-dashboard.js --name job-dashboard
```

Dashboard: **http://localhost:3033**

---

## Step 10 — Report summary

```
Run complete ✓  (timestamp)

  JOB DISCOVERY
  Greenhouse/Lever/Ashby:  X new · Y duplicates (G:n · L:n · A:n)
  LinkedIn (NY/SF/LA): X new jobs
  Total in database:  N jobs

  APPLICATION PIPELINE
  Emails scanned:  N
  New applications: N
  Status updates:  N
  📝 Case Study/Assignment: N
  Cold (🥶 14+ days): N

  Dashboard → http://localhost:3033
```

When listing standout new roles, only include jobs where `status = 'active'` or `status IS NULL` — exclude `status = 'applied'` and `status = 'not_fit'`. Query:
```sql
SELECT title, company, location, score FROM jobs
WHERE score >= 7 AND (status IS NULL OR status = 'active')
ORDER BY score DESC, created_at DESC LIMIT 15
```

Highlight any standout new roles (score 8+) and notable pipeline activity (new interviews, offers, take-home assignments).
