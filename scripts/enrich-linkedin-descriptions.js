/**
 * scripts/enrich-linkedin-descriptions.js
 *
 * Reads a JSON array of { job_id, description, salary? } objects from
 * stdin and updates the corresponding LinkedIn rows in jobs.db. Used
 * after the agent navigates into each LinkedIn job page and extracts the
 * description text (and, when available, the pay range from the detail
 * pane / JobPosting ld+json).
 *
 * Beyond storing the description, this also derives salary and
 * years-of-experience from the enriched JD text using the shared ATS
 * parsing helpers — LinkedIn list cards almost never show pay, but the
 * full JD body usually states a range (pay-transparency) and a minimum
 * YOE. An explicit `salary` from the caller (ld+json / detail pane) wins
 * over the regex fallback. Only fills columns that are currently empty,
 * so re-runs never clobber better data.
 *
 * Input shape:
 * [
 *   { "job_id": "4404502134", "description": "About the role: ...",
 *     "salary": "$180K – $220K" },   // salary optional
 *   ...
 * ]
 *
 * Output: { updated, skipped, total, salaryFilled, yoeFilled }
 */

import { DatabaseSync } from 'node:sqlite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractSalary, extractYOE, parseLooseSalary } from '../src/scrapers/salary.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DB_PATH = resolve(__dirname, '..', 'jobs.db');

// Normalize a caller-supplied salary string ("$180,000/yr - $220,000")
// through the shared formatter so LinkedIn pay reads like every other
// source ("$180K – $220K"). Falls back to the raw string if it can't
// be parsed but clearly contains a dollar figure.
function normalizeSalary(raw) {
  if (!raw) return null;
  return parseLooseSalary(raw) || extractSalary(String(raw)) || null;
}

async function main() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString('utf8').trim();

  let items;
  try {
    items = JSON.parse(raw);
  } catch {
    process.stderr.write('ERROR: Could not parse JSON array from stdin\n');
    process.exit(1);
  }

  if (!Array.isArray(items)) {
    process.stderr.write('ERROR: Input must be a JSON array\n');
    process.exit(1);
  }

  const db = new DatabaseSync(DB_PATH);
  let updated = 0;
  let skipped = 0;
  let salaryFilled = 0;
  let yoeFilled = 0;

  // Fill salary/years_experience on the linkedin row + its canonical
  // duplicate, but only where currently empty.
  function fillMeta(jobId, canonicalId, salary, yoe) {
    if (salary) {
      const a = db.prepare(`
        UPDATE jobs SET salary = ?
        WHERE source = 'linkedin' AND job_id = ?
          AND (salary IS NULL OR salary = '')
      `).run(salary, String(jobId));
      if (canonicalId) {
        db.prepare(`UPDATE jobs SET salary = ? WHERE id = ? AND (salary IS NULL OR salary = '')`)
          .run(salary, canonicalId);
      }
      if (a.changes > 0) salaryFilled++;
    }
    if (yoe) {
      const b = db.prepare(`
        UPDATE jobs SET years_experience = ?
        WHERE source = 'linkedin' AND job_id = ?
          AND (years_experience IS NULL OR years_experience = '')
      `).run(yoe, String(jobId));
      if (canonicalId) {
        db.prepare(`UPDATE jobs SET years_experience = ? WHERE id = ? AND (years_experience IS NULL OR years_experience = '')`)
          .run(yoe, canonicalId);
      }
      if (b.changes > 0) yoeFilled++;
    }
  }

  for (const item of items) {
    if (!item.job_id || !item.description) { skipped++; continue; }
    const desc = String(item.description).slice(0, 8000);
    // Update both the linkedin row AND any cross-source canonical row that
    // references it (so a Whatnot Director duplicate still gets the JD).
    const r = db.prepare(`
      UPDATE jobs SET description = ?
      WHERE source = 'linkedin' AND job_id = ?
        AND (description IS NULL OR length(description) < ?)
    `).run(desc, String(item.job_id), desc.length);

    // Also propagate to canonical row if this LinkedIn row is a duplicate
    const linkedinRow = db.prepare(`SELECT id, duplicate_of FROM jobs WHERE source = 'linkedin' AND job_id = ?`).get(String(item.job_id));
    if (linkedinRow?.duplicate_of) {
      db.prepare(`
        UPDATE jobs SET description = ?
        WHERE id = ? AND (description IS NULL OR length(description) < ?)
      `).run(desc, linkedinRow.duplicate_of, desc.length);
    }

    // Derive salary (caller-provided wins, else mine the JD body) + YOE.
    const salary = normalizeSalary(item.salary) || extractSalary(desc) || null;
    const yoe = extractYOE(desc) || null;
    fillMeta(item.job_id, linkedinRow?.duplicate_of || null, salary, yoe);

    if (r.changes > 0) updated++; else skipped++;
  }

  db.close();
  process.stdout.write(JSON.stringify({
    updated, skipped, total: items.length, salaryFilled, yoeFilled,
  }));
}

main().catch(err => { process.stderr.write(`ERROR: ${err.message}\n`); process.exit(1); });
