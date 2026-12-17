---
name: daily-job-hunt
description: Daily job search and pipeline tracker — scrapes new roles, scores them, scans Gmail for application emails, and delivers a unified daily briefing.
---

# Daily Job Hunt + Pipeline Tracker

Runs the full daily job search and application tracking pipeline.

- **Candidate:** <CANDIDATE_NAME> — <TARGET_ROLES_AND_INDUSTRIES>
- **Jobs DB:** `<YOUR_PROJECT_PATH>/jobs.db`
- **Pipeline DB:** `<YOUR_PROJECT_PATH>/pipeline.db`
- **Dashboard:** `http://localhost:3033` (always running via pm2)

---

## Part 1 — Job Discovery

### Step 1 — Greenhouse + Lever + Ashby

```bash
cd "<YOUR_PROJECT_PATH>" && node src/index.js --run-now
```

This single command runs all three ATS scrapers (Greenhouse, Lever, Ashby) in parallel along with the LinkedIn guest-API scraper and SerpAPI (if configured). The output reports per-source counts. Ashby returns full job descriptions inline, so jobs from Ashby will have richer context for scoring than Greenhouse/Lever ones.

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

### Step 2.5 — Ali Rohde Jobs Substack (weekly, Fridays)

Ali Rohde sends a weekly Substack newsletter ("Edition N: Ali Rohde Jobs") with curated Chief of Staff / BizOps / VC roles. Search for the most recent edition not yet processed; parse and store.

Search Gmail (see **Gmail tools** in Part 2): `from:alirohdejobs@substack.com after:YYYY/MM/DD`

For each unprocessed edition (compare subject "Edition NNN" against most recent `e{NNN}-...` job_id in DB), fetch the full plain-text body and pipe it to the processor:

```bash
cd "<YOUR_PROJECT_PATH>"
# Save the plain-text body verbatim to a temp file first (e.g. /tmp/newsletter.txt), then:
node -e 'const fs=require("fs");process.stdout.write(JSON.stringify({subject:process.argv[1],messageId:process.argv[2],date:process.argv[3],body:fs.readFileSync(process.argv[4],"utf8")}))' "<SUBJECT>" "<MSG_ID>" "YYYY-MM-DD" /tmp/newsletter.txt | node scripts/process-alirohde-email.js
```

The processor parses the listings, resolves each Substack redirect to the real ATS URL, and inserts new jobs with `source='alirohde'`. Output reports `{ edition, totalParsed, new, dupes, crossSourceDupes, resolved }`.

If the search returns nothing newer than the most recent edition already in the DB, skip this step silently.

### Step 2.5b — AI Operators Substack (bi-weekly, Wednesdays)

AI Operators (Evan Lee) sends a bi-weekly Substack newsletter ("Vol. NNN // AI Operators: N Chief of Staff & BizOps jobs in AI") with curated CoS / BizOps roles at AI startups across all stages. Search and process same as Ali Rohde:

Search Gmail (see **Gmail tools** in Part 2): `from:aioperators@substack.com after:YYYY/MM/DD`

For each unprocessed volume (compare subject "Vol. NNN" against most recent `v{NNN}-...` job_id in DB), fetch the body and pipe to the processor:

```bash
cd "<YOUR_PROJECT_PATH>"
# Save the plain-text body verbatim to a temp file first (e.g. /tmp/newsletter.txt), then:
node -e 'const fs=require("fs");process.stdout.write(JSON.stringify({subject:process.argv[1],messageId:process.argv[2],date:process.argv[3],body:fs.readFileSync(process.argv[4],"utf8")}))' "<SUBJECT>" "<MSG_ID>" "YYYY-MM-DD" /tmp/newsletter.txt | node scripts/process-aioperators-email.js
```

The line format is **company-first** (different from Ali Rohde):
`Company (Stage, Industry, Location), Title [substack-redirect-url]`

The processor parses listings under the "Roundup of N new AI roles" header, resolves Substack redirects, and inserts with `source='aioperators'`. Output: `{ vol, totalParsed, new, dupes, crossSourceDupes, resolved }`. Both parsers strip Gmail's `[ url ]` link padding themselves, so pass the body exactly as fetched.

Skip silently if no new volume since the last processed `v{NNN}` in the DB.

### Step 2.6 — Backfill salary + years-of-experience

```bash
cd "<YOUR_PROJECT_PATH>" && node scripts/backfill-salary.js
```

Re-fetches the Greenhouse/Ashby/Lever boards and fills the `salary` and
`years_experience` columns for any row still missing them (matched by
`source` + `job_id`, so `applied`/`not_fit` statuses are preserved). New
scrapes already populate these inline; this pass only catches older rows
or postings that published a range after first capture. Output reports
per-source coverage. Fast and idempotent — safe to run every time.

### Step 3 — Score new jobs

Read `src/candidate-profile.js`. **Before scoring, query recent user feedback on jobs they marked "not a fit"** so you can incorporate it into your scoring decisions:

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

Then query unscored jobs and score each 1–10 using CANDIDATE_PROFILE, SCORING_RUBRIC, **and the user feedback above**. Use the feedback as additional context — if the user repeatedly rejects similar roles, score similar new roles lower; if a pattern is strong enough that the rubric should be permanently updated, surface that suggestion in the briefing (don't auto-edit the profile). Update DB with scores.

**After scoring, run three auto-archive passes** so Open Roles stays signal-dense:

1. **Low scores (≤ 3)** — wrong geography, wrong industry, wrong function. Captures the score reason as the not_fit_reason so the user can verify in the Not a Fit tab.
2. **Stale LinkedIn listings (>14 days old)** — LinkedIn's `f_TPR=r604800` filter only surfaces past-week postings, so any LinkedIn job still in the DB after 14 days is very likely closed/filled.
3. **YOE floor > `MAX_YOE_FLOOR`** — postings whose parsed `years_experience` floor exceeds the candidate's `MAX_YOE_FLOOR` (set in `candidate-profile.js`) are archived. If `MAX_YOE_FLOOR` is unset or null, this pass is skipped.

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
  WHERE source = 'linkedin' AND (status IS NULL OR status = 'active') AND duplicate_of IS NULL
    AND created_at < datetime('now', '-14 days')
`).run();
let yoeCount = 0;
if (MAX_YOE != null) {
  const yoeRows = db.prepare(`SELECT id, years_experience FROM jobs WHERE status='active' AND years_experience IS NOT NULL AND duplicate_of IS NULL`).all();
  const yoeUpd = db.prepare(`UPDATE jobs SET status='not_fit', not_fit_reason = COALESCE(not_fit_reason, 'Auto-archived: YOE requirement exceeds ' || ? || ' years (' || years_experience || ')') WHERE id = ?`);
  for (const r of yoeRows) { const f = yoeFloor(r.years_experience); if (f != null && f > MAX_YOE) { yoeUpd.run(MAX_YOE, r.id); yoeCount++; } }
}
console.log('Auto-archived ' + lowScore.changes + ' low-scored + ' + stale.changes + ' stale LinkedIn + ' + yoeCount + ' high-YOE');
db.close();
EOF
```

Surface both counts in the final briefing so the user knows how many were filtered.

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

---

## Part 2 — Application Pipeline

### Step 4 — Scan window

```bash
cd "<YOUR_PROJECT_PATH>"
node --input-type=module <<'EOF'
import { isFirstRun } from './src/pipeline/db.js';
const first = isFirstRun();
const FLOOR = new Date('2026-04-01');
const incremental = new Date(Date.now() - 24 * 60 * 60 * 1000);
const since = first ? FLOOR : (incremental > FLOOR ? incremental : FLOOR);
console.log(JSON.stringify({ firstRun: first, sinceDate: since.toISOString().split('T')[0] }));
EOF
```

### Step 5 — Check Gmail auth, then search

**Gmail tools.** Two Gmail connectors may be installed. Use them in this order:
1. **claude.ai Gmail connector.** Its tool names end in `__search_threads` and `__get_message`, and the server name is a UUID. Find it with ToolSearch: `gmail search_threads`. Search with `search_threads` (`query`, `pageSize` up to 50). Read with `get_message`, passing the message `id` from the search and `messageFormat: "PLAIN_TEXT"`. The body is in `plaintextBody`.
2. **Local `mcp__gmail__*` server.** Use `search_emails` and `read_email`. As of 2026-12 it returns `invalid_grant` until it's re-authorized, so treat it as a fallback only.

Map either connector's results to `{ threadId, messageId, subject, from, to, body, snippet, date }` for the processors below.

**IMPORTANT: Before using Gmail, verify auth is working.**

Health check: search `from:me` for 1 result with the claude.ai Gmail connector (see **Gmail tools** above). If it isn't installed, use `mcp__gmail__search_emails` instead. If the claude.ai connector passes, skip the auto-reauth sequence below. That sequence is only for the local server.

- If it **succeeds**: proceed to the full Gmail search below.
- If it **fails with any auth error** (`invalid_grant`, `No access, refresh token`, `unauthorized`, etc.):

  **Auto-reauth sequence** (run these commands):

  ```bash
  # 1. Delete the stale token
  rm -f ~/.gmail-mcp/credentials.json

  # 2. Run the auth script — opens a browser OAuth window for the user to authorize
  GMAIL_MCP_JS=$(find ~/.npm/_npx -path "*server-gmail-autoauth-mcp/dist/index.js" 2>/dev/null | head -1)
  node "$GMAIL_MCP_JS" auth &
  AUTH_PID=$!
  sleep 30

  # 3. Check if credentials were written
  ls ~/.gmail-mcp/credentials.json 2>/dev/null && echo "AUTH_OK" || echo "AUTH_PENDING"
  ```

  - If `AUTH_OK`: kill the background process (`kill $AUTH_PID 2>/dev/null`), then **retry the Gmail health check** (`from:me`). If it passes, proceed with the full search below.
  - If `AUTH_PENDING` (unattended run — no one clicked authorize in the browser):
    1. Run: `open "https://claude.ai/settings/connections"` to alert the user
    2. Run: `open -a "Claude"` to bring Claude to focus
    3. Skip the Gmail steps and note the auth failure in the final briefing
    4. Continue with Step 7 (dashboard refresh) and Step 8 (briefing without pipeline data)

  **Note:** `mcp__Claude_in_Chrome__navigate` cannot open `claude.ai` or `mail.google.com` — those domains are blocked. Use `open` (Bash) instead.

If auth is healthy, run **two** searches with the Gmail tool that passed the health check, using `sinceDate` from Step 4 (format `after:YYYY/MM/DD`):

**Search 1 — Inbound (recruiters / ATS):**
```
(subject:(application OR interview OR offer OR rejection OR "thank you for applying" OR "moving forward" OR "next steps" OR recruiter OR "your application" OR "phone screen" OR "we'd like to" OR "position has been filled" OR "take home" OR "assignment" OR "case study") OR from:(greenhouse.io OR lever.co OR workday.com OR ashbyhq.com OR taleo.net OR icims.com OR jobvite.com OR smartrecruiters.com OR bamboohr.com OR dover.com)) after:YYYY/MM/DD
```

**Search 2 — Outbound (user's sent thank-you notes after interviews):**
```
from:me (subject:(thank OR "great speaking" OR "great chatting" OR "great meeting" OR "following up" OR "looking forward" OR "appreciate") OR "thank you for taking the time" OR "really enjoyed our" OR "looking forward to next steps") after:YYYY/MM/DD
```

Combine results from both searches (dedup by messageId). Fetch each full plain-text body (claude.ai connector: `get_message` with `messageFormat: "PLAIN_TEXT"`; local server: `mcp__gmail__read_email`). Up to 100 each.

### Step 6 — Classify and store

Pass `USER_EMAIL` so the classifier knows which emails are outbound (sent by the user) — outbound thank-you notes are mapped to `interview_follow_up` events:

```bash
cd "<YOUR_PROJECT_PATH>"
USER_EMAIL=your.email@gmail.com node scripts/process-emails.js << 'EMAILEOF'
[PASTE JSON ARRAY HERE — both inbound and outbound emails combined]
EMAILEOF
```

**After running process-emails.js, review the output `events` array for misidentified company names.** The classifier sometimes extracts the company name from the sender's email domain instead of the email content — e.g., `myworkday.com` → `"Myworkday"` instead of the actual company (Dyson, PwC, etc.), or `makenotion.com` → `"Makenotion"` instead of `"Notion"`.

For any misidentified entries, fix them directly in the DB:
```bash
cd "<YOUR_PROJECT_PATH>"
node --input-type=module << 'EOF'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('pipeline.db');
// Example fixes — adjust based on actual output:
// db.prepare("UPDATE applications SET company='Dyson', role='Chief of Staff' WHERE gmail_thread_id=?").run('THREAD_ID');
// db.prepare("UPDATE applications SET company='Notion', current_status='applied' WHERE company='Makenotion'").run();
db.close();
EOF
```

Also check for **skipped calendar invites and Google Calendar interview notifications** — the classifier may skip these with `unknown` confidence. Add them manually if needed:
```bash
node --input-type=module << 'EOF'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('<YOUR_PROJECT_PATH>/pipeline.db');
// db.prepare("INSERT INTO applications (gmail_thread_id, company, role, current_status, last_activity_date) VALUES (?,?,?,?,?)").run('THREAD_ID', 'Company', 'Role', 'interview_scheduled', 'YYYY-MM-DD');
db.close();
EOF
```

### Step 7 — Pipeline summary

```bash
cd "<YOUR_PROJECT_PATH>"
node scripts/get-pipeline.js
```

---

## Step 7.5 — LinkedIn connection scan (optional, manual trigger)

The user wants warm-intro paths at companies they're targeting. **This step is NOT run automatically every agent run** because LinkedIn scraping is expensive and the user explicitly invokes it. Trigger when:
- The user asks "find connections for X" or "scan my network at X"
- The user marks a high-score role as Applied and wants intro paths
- The user mentions an upcoming interview at a company we haven't scanned yet

**Workflow (Chrome MCP required, signed in to LinkedIn):**

1. Build the work queue:
   ```bash
   cd "<YOUR_PROJECT_PATH>"
   node scripts/connections-queue.js --companies "Apple,Discord,MrBeast"
   # or: --from-pipeline-active   (scan all active interview-stage apps)
   # or: --from-jobs-min-score 7  (pre-apply scan for top-scoring roles)
   ```
   Output is a JSON queue. Each company has `linkedin_id` (if cached) or `needs_id_resolution: true`.

2. **If `needs_id_resolution`**: navigate Chrome to `https://www.linkedin.com/company/{slug}/` for the target (try slug = lowercase company name, e.g. `apple`). Extract company ID via `mcp__Claude_in_Chrome__javascript_tool` with `document.documentElement.outerHTML.match(/urn:li:fsd_company:(\d+)/g)` — first ID is the canonical one. Cache it:
   ```bash
   node scripts/store-connections.js cache-id "Apple" "162479" "https://www.linkedin.com/company/apple/"
   ```

3. For each pass in the queue, navigate Chrome to the URL, wait 3–4 seconds, scroll a few times to trigger lazy-load, then extract result rows. The selector pattern (current as of 5/29/26): walk up each `a[href*="/in/"]` to find the DIV ancestor that contains exactly 4 `/in/` links — that's the result row. Extract name (line 0 with " • 1st" stripped), then iterate next lines skipping degree markers (`^[•·]?\s*(1st|2nd|3rd)`) and CTAs (Connect/Message/Follow) — first remaining line is headline.

4. After each pass, pipe results to:
   ```bash
   echo '[{"company":"Apple","name":"...","headline":"...","profile_url":"...","degree":1,"is_priority_prior_employer":false}, ...]' | node scripts/store-connections.js connections
   ```
   `is_priority_prior_employer` must be `true` for Pass B results (the user's `PRIORITY_PRIOR_EMPLOYERS` filter matched). Set `prior_employer_match` to the LinkedIn company ID of the matching prior employer.

5. Pace: ~4–5 seconds between LinkedIn navigations to avoid soft-throttling.

**Honest limitations to surface in the briefing:**
- LinkedIn returns at most ~10 results per page — pagination not yet supported, so we only see the first page per pass
- Chrome MCP's content filter may strip return values containing query strings; if `count: 0` despite a populated DOM, it's the filter — extract slugs-only, reconstruct URLs server-side
- "No results found" is a real answer (the intersection is genuinely empty), not always a parser bug

## Step 8 — Refresh dashboard

The dashboard runs persistently via pm2. Just restart it so it picks up any DB changes:

```bash
pm2 restart job-dashboard
```

If pm2 is not running the dashboard, start it:
```bash
cd "<YOUR_PROJECT_PATH>" && pm2 start scripts/serve-dashboard.js --name job-dashboard
```

## Step 9 — Daily briefing

When querying new roles for the briefing, only include jobs with `status = 'active'` or `status IS NULL` — exclude `status = 'applied'` and `status = 'not_fit'`. Example:
```bash
cd "<YOUR_PROJECT_PATH>"
node --input-type=module << 'EOF'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('jobs.db');
const newJobs = db.prepare("SELECT title, company, location, score FROM jobs WHERE score >= 7 AND (status IS NULL OR status = 'active') ORDER BY score DESC, created_at DESC LIMIT 15").all();
console.log(JSON.stringify(newJobs));
db.close();
EOF
```

Deliver a combined daily summary:

```
━━━ Daily Job Hunt Briefing — YYYY-MM-DD ━━━

📋 NEW ROLES (N new today)
  • [Title] — [Company], [Location]  Score: N/10
  • [Title] — [Company], [Location]  Score: N/10

📊 APPLICATION PIPELINE
  🏆 Offers: N
  📅 Interviews scheduled: N
  📝 Case Study / Assignment: N
  🔄 Interview follow-ups: N
  📣 Recruiter outreach: N
  👁 Application viewed: N
  📨 Applied: N
  ❌ Rejections: N
  🥶 Cold (14+ days no activity): N

📈 RUN STATS
  Greenhouse/Lever/Ashby: N new jobs (G:N · L:N · A:N)
  LinkedIn: N new jobs
  Emails scanned: N | New apps: N | Updates: N

🖥  Dashboard → http://localhost:3033
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
```

If Gmail auth failed and the auto-reauth did not complete, include at the top of the briefing:
⚠️ Gmail auth expired — pipeline data not updated. Open Claude → Settings → Connections to reconnect, or run `claude login` in Terminal.

Call out any new interviews, offers, take-home assignments, or top-scored roles (8+).
