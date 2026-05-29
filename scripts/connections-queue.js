/**
 * scripts/connections-queue.js
 *
 * Build a work queue of LinkedIn searches to run for connection-scraping.
 * Output is a JSON array Claude can iterate through, driving Chrome MCP.
 *
 * Inputs (pick one or combine):
 *   --companies "Apple,Discord,MrBeast"   Explicit list of target companies.
 *   --from-pipeline-active                Include all active-status apps
 *                                         (not applied/rejected/cold).
 *   --from-pipeline-recent N              Include apps active in last N days.
 *   --from-jobs-min-score N               Include open jobs scoring >= N
 *                                         (good for pre-apply scanning).
 *   --limit N                             Cap total companies (default 10).
 *
 * For each company, emits one or more passes:
 *   Pass A — 1st-degree at the target
 *   Pass B(i) — 2nd-degree at the target who previously worked at a
 *               PRIORITY_PRIOR_EMPLOYERS entry
 *
 * The LinkedIn URL templates assume a logged-in session (Chrome MCP).
 * Where we have a cached LinkedIn company ID for the target, the URL
 * uses the precise `currentCompany` filter. Otherwise we fall back to
 * a keyword search and the queue includes a `resolve_id` instruction
 * so Claude can resolve once and cache it.
 *
 * Output shape (stdout):
 * {
 *   "companies": [
 *     {
 *       "company": "Apple",
 *       "target_title": "WW Retail Commercial Manager",
 *       "needs_id_resolution": true,
 *       "resolve_url": "https://www.linkedin.com/search/companies/?keywords=Apple",
 *       "passes": [
 *         {
 *           "pass": "first_degree",
 *           "url": "https://www.linkedin.com/search/people/?currentCompany=%5B%22162479%22%5D&network=%5B%22F%22%5D",
 *           "degree": 1,
 *           "prior_employer": null
 *         },
 *         {
 *           "pass": "second_degree_via_snap",
 *           "url": "https://www.linkedin.com/search/people/?currentCompany=%5B%22162479%22%5D&pastCompany=%5B%2214064%22%5D&network=%5B%22S%22%5D",
 *           "degree": 2,
 *           "prior_employer": { "id": "14064", "name": "Snap Inc." }
 *         }
 *       ]
 *     }
 *   ]
 * }
 */

import { DatabaseSync } from 'node:sqlite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');

function args() {
  const a = process.argv.slice(2);
  const out = { companies: null, fromPipelineActive: false, fromPipelineRecent: null, fromJobsMinScore: null, limit: 10 };
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--companies') out.companies = (a[++i] || '').split(',').map(s => s.trim()).filter(Boolean);
    else if (a[i] === '--from-pipeline-active') out.fromPipelineActive = true;
    else if (a[i] === '--from-pipeline-recent') out.fromPipelineRecent = parseInt(a[++i], 10);
    else if (a[i] === '--from-jobs-min-score') out.fromJobsMinScore = parseInt(a[++i], 10);
    else if (a[i] === '--limit') out.limit = parseInt(a[++i], 10);
  }
  return out;
}

function buildCompanyList(opts) {
  const list = new Map(); // normalized name → { name, target_title }

  if (opts.companies) {
    for (const name of opts.companies) {
      list.set(name.toLowerCase(), { name, target_title: null });
    }
  }

  if (opts.fromPipelineActive || opts.fromPipelineRecent) {
    const db = new DatabaseSync(`${ROOT}/pipeline.db`);
    const where = opts.fromPipelineActive
      ? `current_status NOT IN ('rejection') OR is_cold = 0`
      : `last_activity_date >= date('now', '-' || ? || ' days')`;
    const params = opts.fromPipelineRecent ? [opts.fromPipelineRecent] : [];
    const rows = db.prepare(`
      SELECT company, role
      FROM applications
      WHERE ${where}
      ORDER BY
        CASE current_status
          WHEN 'offer' THEN 1
          WHEN 'interview_scheduled' THEN 2
          WHEN 'take_home_submitted' THEN 3
          WHEN 'interview_follow_up' THEN 4
          WHEN 'recruiter_outreach' THEN 5
          ELSE 6
        END,
        last_activity_date DESC
    `).all(...params);
    for (const r of rows) {
      const key = (r.company || '').toLowerCase();
      if (!key || list.has(key)) continue;
      list.set(key, { name: r.company, target_title: r.role || null });
    }
  }

  if (opts.fromJobsMinScore != null) {
    const db = new DatabaseSync(`${ROOT}/jobs.db`);
    const rows = db.prepare(`
      SELECT company, title FROM jobs
      WHERE status = 'active' AND duplicate_of IS NULL AND score >= ?
      ORDER BY score DESC, created_at DESC
    `).all(opts.fromJobsMinScore);
    for (const r of rows) {
      const key = (r.company || '').toLowerCase();
      if (!key || list.has(key)) continue;
      list.set(key, { name: r.company, target_title: r.title || null });
    }
  }

  return [...list.values()].slice(0, opts.limit || 10);
}

async function loadProfile() {
  try {
    const m = await import(`${ROOT}/src/candidate-profile.js`);
    return {
      priorityPriorEmployers: Array.isArray(m.PRIORITY_PRIOR_EMPLOYERS) ? m.PRIORITY_PRIOR_EMPLOYERS : [],
    };
  } catch {
    return { priorityPriorEmployers: [] };
  }
}

function normCompanyName(s) {
  return (s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ');
}

function loadCachedCompany(name) {
  try {
    const db = new DatabaseSync(`${ROOT}/pipeline.db`);
    const row = db.prepare(`SELECT * FROM linkedin_companies WHERE name = ?`).get(normCompanyName(name));
    return row ?? null;
  } catch {
    return null;
  }
}

function searchUrl({ currentCompanyId, pastCompanyId, network }) {
  // network: "F" = first-degree, "S" = second-degree
  const params = new URLSearchParams();
  if (currentCompanyId) params.set('currentCompany', JSON.stringify([currentCompanyId]));
  if (pastCompanyId)    params.set('pastCompany',    JSON.stringify([pastCompanyId]));
  if (network)          params.set('network',        JSON.stringify([network]));
  params.set('origin', 'FACETED_SEARCH');
  return `https://www.linkedin.com/search/people/?${params.toString()}`;
}

function resolveUrl(name) {
  return `https://www.linkedin.com/search/companies/?keywords=${encodeURIComponent(name)}`;
}

async function main() {
  const opts = args();
  const profile = await loadProfile();
  const targets = buildCompanyList(opts);

  if (targets.length === 0) {
    process.stderr.write('No companies to scan. Pass --companies, --from-pipeline-active, --from-pipeline-recent, or --from-jobs-min-score.\n');
    process.exit(0);
  }

  const queue = [];
  for (const t of targets) {
    const cached = loadCachedCompany(t.name);
    const entry = {
      company: t.name,
      target_title: t.target_title,
      linkedin_id: cached?.linkedin_id ?? null,
      needs_id_resolution: !cached,
      resolve_url: cached ? null : resolveUrl(t.name),
      passes: [],
    };

    if (cached?.linkedin_id) {
      // Pass A — 1st-degree at the target company
      entry.passes.push({
        pass: 'first_degree',
        url: searchUrl({ currentCompanyId: cached.linkedin_id, network: 'F' }),
        degree: 1,
        prior_employer: null,
      });
      // Pass B(i) — 2nd-degree at target who previously worked at PRIORITY_PRIOR_EMPLOYERS
      for (const pe of profile.priorityPriorEmployers) {
        if (!pe?.id) continue;
        entry.passes.push({
          pass: `second_degree_via_${normCompanyName(pe.name || pe.id).replace(/\s+/g, '_')}`,
          url: searchUrl({ currentCompanyId: cached.linkedin_id, pastCompanyId: pe.id, network: 'S' }),
          degree: 2,
          prior_employer: { id: pe.id, name: pe.name || null },
        });
      }
    }

    queue.push(entry);
  }

  process.stdout.write(JSON.stringify({
    generated_at: new Date().toISOString().slice(0, 10),
    priority_prior_employers: profile.priorityPriorEmployers,
    companies: queue,
  }, null, 2));
}

main().catch(err => {
  process.stderr.write(`ERROR: ${err.message}\n`);
  process.exit(1);
});
