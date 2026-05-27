// Lever public postings API
// Endpoint: https://api.lever.co/v0/postings/{company}?mode=json
//
// To add or remove companies, edit the COMPANIES array below.
// The slug is usually the company's lowercase name as it appears in their Lever URL:
// https://jobs.lever.co/{slug}

import { formatMoney, extractSalary, extractYOE } from './salary.js';

// Small generic fallback used only when src/candidate-profile.js doesn't
// export LEVER_COMPANIES (e.g., before setup runs). Edit your own list
// in src/candidate-profile.js, not here.
const FALLBACK_COMPANIES = [
  'netflix', 'spotify', 'figma', 'notion', 'instacart',
];

let _companies = null;
async function getCompanies() {
  if (_companies) return _companies;
  try {
    const profile = await import('../candidate-profile.js');
    _companies = Array.isArray(profile.LEVER_COMPANIES) && profile.LEVER_COMPANIES.length
      ? profile.LEVER_COMPANIES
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

// Generic baseline of off-target title substrings. Personal additions
// (e.g. "product manager", "consultant", "marketing") go in
// candidate-profile.js as `ROLE_EXCLUSIONS` — merged in at scrape time.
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

export async function fetchLeverJobs(cutoffOrFirstRun) {
  const jobs = [];
  const cutoff = (cutoffOrFirstRun === true || cutoffOrFirstRun == null)
    ? null
    : (cutoffOrFirstRun instanceof Date ? cutoffOrFirstRun : new Date(cutoffOrFirstRun));

  const COMPANIES = await getCompanies();
  const EXCLUSIONS = await getExclusions();
  for (const slug of COMPANIES) {
    try {
      const res = await fetch(
        `https://api.lever.co/v0/postings/${slug}?mode=json`,
        { headers: { Accept: 'application/json' } },
      );
      if (!res.ok) continue;

      const data = await res.json();
      if (!Array.isArray(data)) continue;

      for (const job of data) {
        if (!matchesRole(job.text, EXCLUSIONS)) continue;
        if (!matchesLocation(job.categories?.location)) continue;

        if (cutoff) {
          const createdAt = new Date(job.createdAt);
          if (createdAt < cutoff) continue;
        }

        jobs.push({
          source:      'lever',
          job_id:      job.id,
          title:       job.text                  || '',
          company:     job.company               || slug,
          location:    job.categories?.location  || '',
          url:         job.hostedUrl || job.applyUrl || '',
          salary:
            (job.salaryRange &&
              formatMoney(job.salaryRange.min, job.salaryRange.max,
                job.salaryRange.currency || 'USD')) ||
            extractSalary(
              [job.descriptionPlain, job.additionalPlain,
                job.descriptionBody, job.description].filter(Boolean).join(' '),
            ) ||
            null,
          years_experience: extractYOE(
            [job.descriptionPlain, job.additionalPlain,
              job.descriptionBody, job.description].filter(Boolean).join(' '),
          ) || null,
          description: job.descriptionBody || job.description || '',
          posted_at:   job.createdAt
            ? new Date(job.createdAt).toISOString()
            : null,
        });
      }
    } catch {
      // Skip silently — company not on Lever or API shape changed
    }

    await sleep(200);
  }

  console.log(`  Lever: ${jobs.length} matching jobs across ${COMPANIES.length} companies`);
  return jobs;
}
