# Job Discovery Agent — Claude Instructions

## First-time setup

Run `/job-hunt-setup` in Claude Code. It handles everything interactively:
reads your resume, asks about target titles/cities/salary/industries, writes
`src/candidate-profile.js`, updates location filters, patches skill files. No API key needed.

## Candidate profile

Your personal profile lives in `src/candidate-profile.js` (git-ignored).
Edit that file to update your background, target roles, salary, or scoring rubric.
The example template is at `src/candidate-profile.example.js`.

## Skill / scheduled-task sync

This project ships two Claude integration files that need to be kept in sync
with their live system copies after any edit:

| File in this repo | Live system copy |
|---|---|
| `.claude/scheduled-task/SKILL.md` | `~/.claude/scheduled-tasks/daily-job-hunt/SKILL.md` |
| `.claude/skill/SKILL.md` | Skills live dir (repackage after edits — see below) |

**After any change to `.claude/scheduled-task/SKILL.md`**, run:
```bash
npm run install-task -- --email <your-gmail-address>
```
Don't `cp` it. The repo copy is generic, with placeholders like
`<YOUR_PROJECT_PATH>`, and a raw copy leaves the live task unable to find
the project. `scripts/install-scheduled-task.js` fills the path (always the
main checkout, even when run from a worktree), name, target roles and email.
It also backs up the previous live file to `SKILL.md.bak-<date>`. The
scheduled task runs the **main checkout's** scripts, so script fixes only
take effect once they're merged to `main`.

**After any change to `.claude/skill/SKILL.md`**, repackage the skill.
The skill creator path is specific to your Claude installation — find it at:
`~/Library/Application Support/Claude/local-agent-mode-sessions/skills-plugin/`

Then double-click the `.skill` file to reinstall in Claude.

> **Note:** The `.skill` file is git-ignored. Reinstall it locally after cloning.

## Project layout

```
src/
  index.js                  orchestrator + cron scheduler
  db.js                     jobs.db SQLite helpers (uses node:sqlite)
  scorer.js                 Claude scoring (imports from candidate-profile.js)
  candidate-profile.js      YOUR profile — git-ignored, never committed
  candidate-profile.example.js  template for new users
  email.js                  SendGrid HTML digest
  scrapers/
    serpapi.js              Google Jobs (optional, requires SERPAPI_KEY)
    linkedin.js             LinkedIn guest API + cheerio
    greenhouse.js           ~70 companies across target industries
    lever.js                ~35 companies across target industries
    ashby.js                ~30 companies (returns full descriptions inline)
  pipeline/
    db.js                   pipeline.db SQLite helpers (applications + events)
    classifier.js           heuristic email classifier (inbound + outbound)
.claude/
  skill/SKILL.md            source for /job-hunt slash command
  skill/SETUP.md            source for /job-hunt-setup (first-time setup wizard)
  scheduled-task/SKILL.md   source for daily-job-hunt scheduled task
scripts/
  setup.js                  terminal fallback for setup (non-Claude Code users)
  serve-dashboard.js        local HTTP dashboard server (port 3033)
  store-linkedin-jobs.js    stores LinkedIn scrape results to jobs.db
  process-emails.js         classifies fetched emails → upserts pipeline.db
  get-pipeline.js           prints pipeline summary JSON for the briefing
jobs.db                     job listings (git-ignored, auto-created)
pipeline.db                 application pipeline (git-ignored, auto-created)
```

## Key facts

- Node.js ≥ 22.15.0 required (uses built-in `node:sqlite`)
- No native compiled dependencies
- First run fetches all available jobs (no 24 h filter); subsequent runs filter to last 24 h
- Only jobs scored 7+ are emailed; all jobs stored in `jobs.db` regardless of score
- Dashboard runs on port 3033 via `node scripts/serve-dashboard.js`
- Scoring is done natively by the Claude session when using the `/job-hunt` skill; the
  `ANTHROPIC_API_KEY` in `.env` is used only in standalone daemon mode (`npm start`)

## Updating your profile

Edit `src/candidate-profile.js` — change `CANDIDATE_PROFILE` (your background) and/or
`SCORING_RUBRIC` (how Claude should evaluate fit). Changes take effect on the next run.

## Upstream update check

Every agent run quietly checks GitHub for newer commits to the upstream repo
(`bweiner95/job-discovery-agent`). The check is throttled to once per 7 days
and stores its state in `.update-check` (git-ignored). If updates exist, the
agent prints a one-time banner with the recent commits and a `git pull` hint
— it never auto-pulls. Manual re-check: `npm run check-updates -- --force`.

The check is implemented in `scripts/check-updates.js` and called as the
first step of `runAgent()` in `src/index.js`. Failures (offline, GitHub
rate-limit, etc.) are tolerated silently.

## Personalization knobs in `candidate-profile.js`

Everything specific to a single user's background or preferences lives
in `src/candidate-profile.js` (gitignored). The shared code reads these
exports at runtime — none of them are hardcoded into the public files:

| Export | Purpose |
|---|---|
| `CANDIDATE_PROFILE` | Free-text background passed to Claude when scoring |
| `SCORING_RUBRIC` | Rubric Claude uses alongside the profile |
| `LINKEDIN_SEARCH_URLS` | Per-city LinkedIn search URLs |
| `GREENHOUSE_COMPANIES` / `LEVER_COMPANIES` / `ASHBY_COMPANIES` | ATS slug lists |
| `ROLE_EXCLUSIONS` | Personal off-target title substrings (merged with the scrapers' generic baseline of engineer/designer/recruiter/etc.) — e.g. `'product manager'` for a non-PM candidate |
| `MAX_YOE_FLOOR` | Auto-archive postings whose stated minimum YOE exceeds this. `null` = skip. Reasonable default: `YOE + 2` |

The setup wizard captures most of these; users can hand-edit the file
afterward. `candidate-profile.example.js` is the public template with
commented-out placeholders.

## Adding companies to scrape

Company slugs live in `src/candidate-profile.js` (git-ignored), NOT in the
scraper files. Edit the `GREENHOUSE_COMPANIES`, `LEVER_COMPANIES`, and
`ASHBY_COMPANIES` arrays there. The scrapers import them at runtime; the
slug lists hardcoded in `src/scrapers/*.js` are tiny generic fallbacks only.

- Greenhouse slugs: `https://boards.greenhouse.io/{slug}`
- Lever slugs: `https://jobs.lever.co/{slug}`
- Ashby slugs: `https://jobs.ashbyhq.com/{slug}` (Ashby returns full
  descriptions inline → more accurate scoring than GH/Lever)

**Slug rot is real.** Companies migrate between ATS providers and change
slugs. A dead slug isn't fatal (the scraper skips it) but wastes a request
+ 250ms per run. Run `node scripts/verify-slugs.js` periodically (monthly)
to see which slugs are live vs dead, and `node scripts/verify-slugs.js --dead`
to get a prune list. As of 2026-05-15, Lever has rotted heavily for consumer
companies — most have moved to Greenhouse/Ashby.

## Application pipeline tracking

Beyond job discovery, the agent tracks the user's application pipeline by
scanning Gmail for both **inbound** recruiter emails and **outbound** thank-you
notes the user sends after interviews. Classification is heuristic (no LLM)
and lives in `src/pipeline/classifier.js`.

When a sent thank-you note doesn't match an existing Gmail thread, the
classifier merges into the most-recent active application for the same company
via `findActiveApplicationByCompany()` so a fresh thread doesn't create
a duplicate row.

Pass `USER_EMAIL=<your-email>` to `process-emails.js` so it can identify
outbound emails reliably.

## Years-of-Experience gate

The `SCORING_RUBRIC` in `src/candidate-profile.js` opens with a YOE gate
that caps the final score when a job description's stated minimum
experience exceeds the candidate's actual years. The thresholds (no
penalty within ±2, cap at 7 / 5 / 3 / 2 for progressively larger gaps)
are anchored to **the user's actual YOE** — `/job-hunt-setup` collects
this in Step 2g and writes the gate parameterized to that number.

If a user hand-edits `candidate-profile.js` from the example without
running the wizard, the example template includes a working version
defaulted to ~8 years with a comment to re-anchor.

## Salary + years-of-experience extraction

Scrapers parse a pay range and a stated YOE minimum out of each posting and
store them in `jobs.salary` / `jobs.years_experience`, surfaced as chips on
the dashboard cards. Logic lives in `src/scrapers/salary.js`:

- **Greenhouse**: requests `&pay_transparency=true` → structured
  `pay_input_ranges`; falls back to a regex over the JD body.
- **Ashby**: requests `?includeCompensation=true` → structured
  `compensation.scrapeableCompensationSalarySummary`; regex fallback.
- **Lever**: optional `salaryRange` field + regex fallback.
- **YOE**: `extractYOE()` regex over the JD body (all ATS sources).
- LinkedIn/Newsletters carry no usable JD text → no salary/YOE (inherent
  source limitation, not a bug).

New scrapes populate these inline. For rows captured before this existed
(or postings that published a range later), run
`node scripts/backfill-salary.js` — re-fetches the boards and fills only
missing fields, matched by `source` + `job_id` so statuses are preserved.
Both skill files run this as Step 2.6 every agent run; also fine to run
manually like `verify-slugs` (monthly-ish).

## Multi-location card grouping

The dashboard collapses rows that are the same role at the same company
(normalized `company` + `title`, ignoring location/source) into one card,
merging their distinct locations into the location chip (`A · B · C`).
Implemented by `collapseByRole()` in `scripts/serve-dashboard.js`, applied
to Open Roles / Applied / Not-a-Fit. `updateJobStatus()` expands any
status change to all sibling rows sharing the role key (guarded so a
not-fit dismissal never clobbers an `applied` sibling), so a grouped card
behaves as a single job.

The three primary target metros are abbreviated for display by
`abbrevLoc()` in the same file — New York/NYC → `NYC`, San
Francisco / SF Bay Area → `SF`, Los Angeles (metro/county) → `LA` —
preserving any work-mode suffix (`(Hybrid)`/`(On-site)`/`(Remote)`) and
leaving other cities, `Remote`, and joined ` · ` lists intact. It is
idempotent and applied at render, inside `collapseByRole()` (so
variants like "San Francisco, CA" and "San Francisco Bay Area" dedupe
to one `SF`), and on the `/api/jobs/:id` JD-panel response. Display
only — the raw `jobs.location` value is never mutated, so scoring and
geography matching still see the full string.

## Auto-archive of low-scored jobs

After scoring, both skill files run three auto-archive passes that move
jobs to `status = 'not_fit'`:

1. **Score ≤ 3** — captures the `score_reason` as `not_fit_reason`. The
   ≤ 3 band reliably contains hard non-fits (wrong geography, wrong
   industry, wrong function); 4–6 still includes borderline-legitimate
   options worth surfacing.
2. **Stale LinkedIn (> 14 days)** — LinkedIn's `f_TPR=r604800` filter
   only surfaces past-week postings, so older rows are almost always
   closed.
3. **YOE floor > `MAX_YOE_FLOOR`** — using `yoeFloor()` from
   `src/scrapers/salary.js` to parse the human label (`"12+ yrs"`,
   `"15+ yrs"`, `"8–12 yrs"`). The threshold is read from
   `MAX_YOE_FLOOR` in `candidate-profile.js` (gitignored) and is
   anchored to the candidate's stated comfort range — a reasonable
   default is `YOE + 2`. Set to `null` to skip this pass. The rubric
   still penalizes high-YOE in scoring (gate at the top of
   `SCORING_RUBRIC`); this pass is the display-side enforcement so the
   dashboard doesn't surface roles the candidate wouldn't apply to.

The user can still find these in the Not a Fit tab and click ↩ Restore
to bring them back to Open Roles. The feature lives in the skill files
(both `scheduled-task/SKILL.md` and `skill/SKILL.md`) so any agent run
applies it consistently.

## Dashboard tabs

The dashboard at `http://localhost:3033` has four tabs:

- **Open Roles** — active jobs awaiting triage (excludes applied + not_fit)
- **Pipeline** — applications grouped by stage (offer / interview / applied / etc.)
- **Applied** — jobs the user marked applied; can be unapplied to restore
- **Not a Fit** — dismissed jobs with the optional feedback reason shown

The Not a Fit tab's captured `not_fit_reason` text is fed back into Claude
on the next scoring run so similar future roles score lower.
