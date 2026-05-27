// Greenhouse public job boards API
// Queries a curated list of consumer-focused tech, DTC, retail, and travel companies.
// Each company's board is at: https://boards-api.greenhouse.io/v1/boards/{slug}/jobs
//
// To add or remove companies, edit the COMPANIES array below.
// Find a company's Greenhouse slug at: https://boards.greenhouse.io/{slug}

import { fromGreenhouseRanges, extractSalary, extractYOE } from './salary.js';

// Small generic fallback used only when src/candidate-profile.js doesn't
// export GREENHOUSE_COMPANIES (e.g., before setup runs). Edit your own
// list in src/candidate-profile.js, not here.
const FALLBACK_COMPANIES = [
  'airbnb', 'discord', 'stripe', 'doordash', 'pinterest',
];

let _companies = null;
async function getCompanies() {
  if (_companies) return _companies;
  try {
    const profile = await import('../candidate-profile.js');
    _companies = Array.isArray(profile.GREENHOUSE_COMPANIES) && profile.GREENHOUSE_COMPANIES.length
      ? profile.GREENHOUSE_COMPANIES
      : FALLBACK_COMPANIES;
  } catch {
    _companies = FALLBACK_COMPANIES;
  }
  return _companies;
}

const ROLE_KEYWORDS = [
  'growth',
  'strategy',
  'gtm',
  'go-to-market',
  'product operations',
  'strategic operations',
  'strategic initiatives',
  'chief of staff',
  'user acquisition',
];

// Generic baseline of off-target title substrings — anyone running this
// agent is almost certainly not pursuing pure engineering, design,
// recruiting, or junior-analyst roles. Personal additions (e.g. "product
// manager", "consultant", "marketing") go in candidate-profile.js as
// `ROLE_EXCLUSIONS` — they get merged in at scrape time below.
const BASELINE_EXCLUSIONS = [
  'engineer', 'developer', 'designer', 'accountant', 'counsel',
  'recruiter', 'talent', 'finance', 'data engineer', 'analyst i',
  'analyst ii', 'junior', 'associate analyst',
];

let _exclusions = null;
async function getExclusions() {
  if (_exclusions) return _exclusions;
  try {
    const profile = await import('../candidate-profile.js');
    const extra = Array.isArray(profile.ROLE_EXCLUSIONS) ? profile.ROLE_EXCLUSIONS : [];
    _exclusions = [...BASELINE_EXCLUSIONS, ...extra.map((s) => String(s).toLowerCase())];
  } catch {
    _exclusions = BASELINE_EXCLUSIONS;
  }
  return _exclusions;
}

const LOCATION_KEYWORDS = [
  'new york', 'los angeles', 'san francisco', 'bay area', 'remote',
];

function matchesRole(title = '', exclusions = BASELINE_EXCLUSIONS) {
  const t = title.toLowerCase();
  if (exclusions.some((ex) => t.includes(ex))) return false;
  return ROLE_KEYWORDS.some((k) => t.includes(k));
}

function matchesLocation(location = '') {
  if (!location) return true;
  const l = location.toLowerCase();
  return LOCATION_KEYWORDS.some((k) => l.includes(k));
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function fetchGreenhouseJobs(cutoffOrFirstRun) {
  // Back-compat: callers may pass a boolean (legacy first-run flag) or a
  // Date/null (new style, computed via db.getScraperCutoff()). null/true
  // means "no cutoff, fetch all".
  const jobs = [];
  const cutoff = (cutoffOrFirstRun === true || cutoffOrFirstRun == null)
    ? null
    : (cutoffOrFirstRun instanceof Date ? cutoffOrFirstRun : new Date(cutoffOrFirstRun));

  const COMPANIES = await getCompanies();
  const EXCLUSIONS = await getExclusions();
  for (const slug of COMPANIES) {
    try {
      const res = await fetch(
        `https://boards-api.greenhouse.io/v1/boards/${slug}/jobs?content=true&pay_transparency=true`,
        { headers: { Accept: 'application/json' } },
      );
      if (!res.ok) continue;

      const data = await res.json();
      const companyName = data.company?.name || slug;

      for (const job of data.jobs || []) {
        if (!matchesRole(job.title, EXCLUSIONS)) continue;
        if (!matchesLocation(job.location?.name)) continue;

        if (cutoff) {
          const updatedAt = new Date(job.updated_at);
          if (updatedAt < cutoff) continue;
        }

        const contentText = (job.content || '')
          .replace(/<[^>]+>/g, ' ')
          .replace(/&amp;/g, '&').replace(/&nbsp;/g, ' ')
          .replace(/&#36;|&#x24;/g, '$').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
        const salary =
          fromGreenhouseRanges(job.pay_input_ranges) ||
          extractSalary(contentText) ||
          null;

        jobs.push({
          source:      'greenhouse',
          job_id:      String(job.id),
          title:       job.title          || '',
          company:     companyName,
          location:    job.location?.name || '',
          url:         job.absolute_url   || '',
          salary,
          years_experience: extractYOE(contentText) || null,
          description: job.content        || '',
          posted_at:   job.updated_at     || null,
        });
      }
    } catch {
      // Network errors or unexpected API shapes — skip silently
    }

    await sleep(250);
  }

  console.log(`  Greenhouse: ${jobs.length} matching jobs across ${COMPANIES.length} companies`);
  return jobs;
}
