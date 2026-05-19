/**
 * scripts/backfill-salary.js
 *
 * One-off / periodic maintenance: re-fetch the Greenhouse, Ashby, and
 * Lever boards for the companies in candidate-profile.js and fill in the
 * `salary` and `years_experience` columns for any existing row that
 * doesn't have them yet.
 *
 * The scrapers only set these on NEW inserts, so rows captured before
 * the parsing existed stay null until this runs. Matching is by
 * (source, job_id) so statuses (applied / not_fit) are preserved.
 *
 * Usage: node scripts/backfill-salary.js
 * Exit code is always 0 — informational maintenance tool.
 */

import { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fromGreenhouseRanges,
  fromAshbyCompensation,
  formatMoney,
  extractSalary,
  extractYOE,
} from '../src/scrapers/salary.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const db = new DatabaseSync(join(__dirname, '..', 'jobs.db'));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stripHtml = (h) =>
  (h || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
    .replace(/&#36;|&#x24;/g, '$').replace(/&lt;/g, '<').replace(/&gt;/g, '>');

let profile;
try {
  profile = await import('../src/candidate-profile.js');
} catch {
  console.error('Could not load src/candidate-profile.js — run setup first.');
  process.exit(0);
}

const updSalary = db.prepare(
  "UPDATE jobs SET salary = ? WHERE source = ? AND job_id = ? AND (salary IS NULL OR salary = '')",
);
const updYoe = db.prepare(
  "UPDATE jobs SET years_experience = ? WHERE source = ? AND job_id = ? AND (years_experience IS NULL OR years_experience = '')",
);

let salaryUpdated = 0;
let yoeUpdated = 0;
function apply(source, jobId, salary, yoe) {
  if (salary) {
    const r = updSalary.run(salary, source, String(jobId));
    if (r.changes > 0) salaryUpdated += r.changes;
  }
  if (yoe) {
    const r = updYoe.run(yoe, source, String(jobId));
    if (r.changes > 0) yoeUpdated += r.changes;
  }
}

async function backfillGreenhouse() {
  const slugs = profile.GREENHOUSE_COMPANIES || [];
  for (const slug of slugs) {
    try {
      const res = await fetch(
        `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true&pay_transparency=true`,
        { headers: { Accept: 'application/json' } },
      );
      if (!res.ok) { await sleep(200); continue; }
      const data = await res.json();
      for (const job of data.jobs || []) {
        const text = stripHtml(job.content);
        const salary =
          fromGreenhouseRanges(job.pay_input_ranges) ||
          extractSalary(text) ||
          null;
        apply('greenhouse', job.id, salary, extractYOE(text));
      }
    } catch { /* skip */ }
    await sleep(200);
  }
}

async function backfillAshby() {
  const slugs = profile.ASHBY_COMPANIES || [];
  for (const slug of slugs) {
    try {
      const res = await fetch(
        `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`,
        { headers: { Accept: 'application/json' } },
      );
      if (!res.ok) { await sleep(200); continue; }
      const data = await res.json();
      for (const job of data.jobs || []) {
        const text = job.descriptionPlain || stripHtml(job.descriptionHtml);
        const salary =
          fromAshbyCompensation(job.compensation) ||
          extractSalary(text) ||
          null;
        apply('ashby', job.id, salary, extractYOE(text));
      }
    } catch { /* skip */ }
    await sleep(200);
  }
}

async function backfillLever() {
  const slugs = profile.LEVER_COMPANIES || [];
  for (const slug of slugs) {
    try {
      const res = await fetch(
        `https://api.lever.co/v0/postings/${slug}?mode=json`,
        { headers: { Accept: 'application/json' } },
      );
      if (!res.ok) { await sleep(200); continue; }
      const data = await res.json();
      for (const job of Array.isArray(data) ? data : []) {
        const text = [job.descriptionPlain, job.additionalPlain,
          job.descriptionBody, job.description].filter(Boolean).join(' ');
        const salary =
          (job.salaryRange &&
            formatMoney(job.salaryRange.min, job.salaryRange.max,
              job.salaryRange.currency || 'USD')) ||
          extractSalary(text) ||
          null;
        apply('lever', job.id, salary, extractYOE(text));
      }
    } catch { /* skip */ }
    await sleep(200);
  }
}

console.log('Backfilling salary + years-of-experience for existing rows…');
await backfillGreenhouse();
await backfillAshby();
await backfillLever();

const cov = db
  .prepare(
    "SELECT source, COUNT(*) c, " +
      "SUM(CASE WHEN salary IS NOT NULL AND salary != '' THEN 1 ELSE 0 END) s, " +
      "SUM(CASE WHEN years_experience IS NOT NULL AND years_experience != '' THEN 1 ELSE 0 END) y " +
      "FROM jobs WHERE status='active' GROUP BY source",
  )
  .all();
console.log(`\nUpdated ${salaryUpdated} salary + ${yoeUpdated} YOE rows.`);
console.log('Active coverage by source (salary / YOE):');
for (const r of cov) console.log(`  ${r.source}: salary ${r.s}/${r.c} · YOE ${r.y}/${r.c}`);
process.exit(0);
