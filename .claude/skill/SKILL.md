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

### Step 2 — Scrape LinkedIn via Chrome (3 cities)

**If Chrome MCP errors occur** (disconnect, batch failure, JS timeout): do NOT skip — fall back to `navigate` + `get_page_text` and extract job titles/companies/locations from the page text. Less precise but keeps LinkedIn in the run.

Read the user's LinkedIn search URLs from `src/candidate-profile.js` — the `LINKEDIN_SEARCH_URLS` array contains one URL per target city, each pre-built with the user's keywords and the past-week filter. Iterate through each URL.

```bash
cd "<YOUR_PROJECT_PATH>"
node --input-type=module -e "import('./src/candidate-profile.js').then(p => console.log(JSON.stringify(p.LINKEDIN_SEARCH_URLS ?? [])))"
```

If the array is empty or undefined (user hasn't run setup yet), skip Step 2 entirely.

**For each URL**, run this extraction script via `mcp__Claude_in_Chrome__javascript_tool` after navigating:

```javascript
// Scroll the jobs list panel to load more cards
const panels = [...document.querySelectorAll('*')].filter(el => {
  const s = window.getComputedStyle(el);
  return (s.overflowY === 'auto' || s.overflowY === 'scroll')
    && el.scrollHeight > el.clientHeight + 50
    && !el.className.includes('job-details');
});
if (panels[0]) { panels[0].scrollTop = panels[0].scrollHeight; }

const results = [];
const seen = new Set();

document.querySelectorAll('[data-job-id], .job-card-container').forEach(card => {
  const linkEl = card.querySelector('a[href*="/jobs/view/"]');
  if (!linkEl) return;
  const url = linkEl.href.split('?')[0];
  if (seen.has(url)) return;
  seen.add(url);

  const jobId = url.match(/\/jobs\/view\/(\d+)/)?.[1] || url;

  const titleEl = card.querySelector('[class*="job-card-list__title"]') || card.querySelector('strong');
  const title = (titleEl?.innerText || linkEl?.innerText || '')
    .split('\n')[0].replace(/\s*with verification\s*$/i, '').trim();

  const companyEl = card.querySelector('[class*="subtitle"]') || card.querySelector('[class*="primary-description"]');
  const company = companyEl?.innerText?.trim() || '';

  const allSpans = [...card.querySelectorAll('span, li')];
  const locationEl = allSpans.find(el =>
    /\b(NY|CA|WA|TX|FL|IL|remote|New York|San Francisco|Los Angeles|Chicago|Austin|Seattle|Boston|hybrid|on-site|Mountain View|San Jose|Menlo Park|Culver City|Santa Monica)\b/i.test(el.innerText?.trim())
  );

  const cardText = card.innerText || '';
  const salaryMatch = cardText.match(/\$[\d,]+(?:K)?(?:\s*[-–]\s*\$[\d,]+(?:K)?)?(?:\s*(?:yr|\/yr|per year|annually|a year))?/i);

  results.push({
    job_id: jobId,
    title,
    company,
    location: locationEl?.innerText?.trim() || '',
    salary: salaryMatch?.[0] || null,
    url,
    external_url: null,
    source: 'linkedin',
    posted_at: null,
    description: null
  });
});

JSON.stringify(results)
```

Store the list, then **enrich each job with its real apply URL** by clicking into each card and running:

```javascript
const applyBtn = [...document.querySelectorAll('a[href]')]
  .find(a => a.href && !a.href.includes('linkedin.com') && a.href.startsWith('http') &&
    /apply|career|job|greenhouse|lever|workday|ashby|icims|taleo|myworkdayjobs|smartrecruiters/i.test(a.href));

const jsonLdUrl = (() => {
  try {
    const ld = [...document.querySelectorAll('script[type="application/ld+json"]')]
      .map(s => { try { return JSON.parse(s.innerText); } catch { return null; } })
      .filter(Boolean).find(d => d.url && !d.url.includes('linkedin.com'));
    return ld?.url || null;
  } catch { return null; }
})();

JSON.stringify({
  job_id: location.pathname.match(/\/jobs\/view\/(\d+)/)?.[1],
  external_url: applyBtn?.href || jsonLdUrl || null
})
```

If `external_url` found, update DB:
```bash
cd "<YOUR_PROJECT_PATH>"
node --input-type=module << 'EOF'
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('jobs.db');
// db.prepare("UPDATE jobs SET external_url=? WHERE source='linkedin' AND job_id=?").run('URL', 'JOB_ID');
db.close();
EOF
```

Store results:
```bash
cd "<YOUR_PROJECT_PATH>"
node scripts/store-linkedin-jobs.js << 'JOBSEOF'
[PASTE JSON ARRAY HERE]
JOBSEOF
```

**Description enrichment (important for accurate scoring):** Right after extracting each city's job cards, harvest descriptions while still on that search page. The JD lazy-loads in the right detail pane only after a real click.

**Critical constraints:**
- `/jobs/view/{id}/` standalone URL does NOT render the JD. Don't go there.
- Description only loads on `/jobs/search/?...&currentJobId={id}` AND only after a real `mcp__Claude_in_Chrome__computer` `left_click` (programmatic `.click()` won't trigger LinkedIn's React handlers).
- Wait 5 seconds after clicking before extracting.

**Per visible card on the city's search page:**
1. Get its bounding rect via JS:
   ```javascript
   const card = document.querySelector('[data-job-id="<JOB_ID>"]');
   if (card) card.scrollIntoView({ block: 'center' });
   const r = card?.getBoundingClientRect();
   JSON.stringify({ x: r ? Math.round(r.x + r.width/2) : null, y: r ? Math.round(r.y + r.height/2) : null });
   ```
2. Real click via `mcp__Claude_in_Chrome__computer { action: "left_click", coordinate: [x, y] }`.
3. Wait + extract description **and salary** (grab the pay range while
   the detail pane is open — prefer JobPosting ld+json `baseSalary`,
   else the pane's pay insight; LinkedIn list cards rarely show it):
   ```javascript
   (async () => {
     await new Promise(r => setTimeout(r, 5000));
     const el = document.querySelector('.jobs-description__content');
     let salary = null;
     try {
       const ld = [...document.querySelectorAll('script[type="application/ld+json"]')]
         .map(s => { try { return JSON.parse(s.innerText); } catch { return null; } })
         .filter(Boolean).find(d => d['@type'] === 'JobPosting' && d.baseSalary);
       const v = ld?.baseSalary?.value;
       if (v && (v.minValue || v.value)) {
         const lo = v.minValue ?? v.value, hi = v.maxValue ?? v.value;
         salary = lo && hi && lo !== hi ? `$${lo} - $${hi}` : `$${lo || hi}`;
       }
     } catch {}
     if (!salary) {
       const pane = [...document.querySelectorAll('.job-details-jobs-unified-top-card__job-insight, .jobs-details__salary-main-rail-card, [class*="salary"]')]
         .map(n => n.innerText || '').join(' ');
       const m = pane.match(/\$[\d,]+K?(?:\s*\/\s*(?:yr|hr))?(?:\s*[-–]\s*\$[\d,]+K?(?:\s*\/\s*(?:yr|hr))?)?/);
       salary = m ? m[0] : null;
     }
     return JSON.stringify({ job_id: '<JOB_ID>', description: (el?.innerText ?? '').slice(0, 8000), salary });
   })()
   ```

After all 3 cities, batch-write (include the `salary` from step 3 — pass
`null` if none found):
```bash
cd "<YOUR_PROJECT_PATH>"
node scripts/enrich-linkedin-descriptions.js << 'EOF'
[{"job_id":"...","description":"...","salary":"$180K - $220K"},...]
EOF
```
The enricher stores the description, normalizes the salary, and also
mines the JD body for salary (if none passed) + years-of-experience via
the shared parser, so enriched LinkedIn rows get salary/YOE chips like
ATS rows. Output: `{ updated, skipped, salaryFilled, yoeFilled }`.

**Limit:** only currently-visible jobs (~21/run total) get enriched. Older LinkedIn jobs that fell out of the past-week filter cannot be enriched and will keep scoring on title/company alone. This is a known constraint of LinkedIn's gating.

**After all 3 cities are scraped, descriptions enriched, and stored**, close the LinkedIn tab so it doesn't linger in the user's browser. Call `mcp__Claude_in_Chrome__tabs_close_mcp` with the `tabId` from the earlier `tabs_context_mcp` call. If the close fails (tab already closed, etc.), continue silently.

### Step 2.5 — Ali Rohde Jobs Substack (weekly)

Search `mcp__gmail__search_emails` for `from:alirohdejobs@substack.com after:YYYY/MM/DD`. For each new edition (compare subject "Edition NNN" against existing `e{NNN}-...` job_ids in the DB), fetch the full body and pass to:

```bash
cd "<YOUR_PROJECT_PATH>"
python3 -c "
import json
print(json.dumps({'subject': '<SUBJECT>', 'messageId': '<MSG_ID>', 'date': 'YYYY-MM-DD', 'body': '''<BODY>'''}))
" | node scripts/process-alirohde-email.js
```

The processor parses listings, resolves Substack redirects to real ATS URLs, and inserts with `source='alirohde'`. Output: `{ edition, totalParsed, new, dupes, crossSourceDupes, resolved }`.

Skip silently if no new editions are found.

### Step 2.5b — AI Operators Substack (bi-weekly)

Same shape as Ali Rohde, different sender + line format. Search `from:aioperators@substack.com after:YYYY/MM/DD`. For each new volume (compare subject "Vol. NNN" against existing `v{NNN}-...` job_ids in the DB), fetch and pipe to:

```bash
cd "<YOUR_PROJECT_PATH>"
python3 -c "
import json
print(json.dumps({'subject': '<SUBJECT>', 'date': 'YYYY-MM-DD', 'body': '''<BODY>'''}))
" | node scripts/process-aioperators-email.js
```

Line format is **company-first** (different from Ali Rohde): `Company (Stage, Industry, Location), Title [substack-redirect-url]`. Parser triggers on the "Roundup of N new AI roles" header. Same Substack `[ url ]` → `[url]` whitespace normalization applies. Inserts with `source='aioperators'`. Output: `{ vol, totalParsed, new, dupes, crossSourceDupes, resolved }`.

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

**IMPORTANT: Before using Gmail, verify auth is working.**

Call `mcp__gmail__search_emails` with query `from:me` and maxResults 1 as a health check.

- If it **succeeds**: proceed to the full search below.
- If it **fails with any auth error** (invalid_grant, invalid_request, unauthorized, etc.):
  1. Use `mcp__Claude_in_Chrome__navigate` to open `https://claude.ai/settings/connections` in Chrome.
  2. Also run: `open -a "Claude"` to bring the Claude app to focus.
  3. Skip the Gmail steps and note the auth failure in the Step 10 summary.

If auth is healthy, run **two** searches via `mcp__gmail__search_emails` (replace DATE with `since` from Step 4, format `YYYY/MM/DD`):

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

For each email, call `mcp__gmail__read_email` to get the full message. Build a JSON array:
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
