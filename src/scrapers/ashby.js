// Ashby public job board API
// Endpoint: https://api.ashbyhq.com/posting-api/job-board/{slug}
// Find a company's Ashby slug at: https://jobs.ashbyhq.com/{slug}
//
// To add or remove companies, edit the COMPANIES array below.

import { fromAshbyCompensation, extractSalary, extractYOE } from './salary.js';

// Small generic fallback used only when src/candidate-profile.js doesn't
// export ASHBY_COMPANIES (e.g., before setup runs). Edit your own list
// in src/candidate-profile.js, not here.
const FALLBACK_COMPANIES = [
  'whatnot', 'linear', 'openai', 'anthropic', 'mercury',
];

let _companies = null;
async function getCompanies() {
  if (_companies) return _companies;
  try {
    const profile = await import('../candidate-profile.js');
    _companies = Array.isArray(profile.ASHBY_COMPANIES) && profile.ASHBY_COMPANIES.length
      ? profile.ASHBY_COMPANIES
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
  'business operations',
  'biz ops',
];

// Generic baseline of off-target title substrings. Personal additions
// (e.g. "product manager", "consultant", "marketing") go in
// candidate-profile.js as `ROLE_EXCLUSIONS` — merged in at scrape time.
const BASELINE_EXCLUSIONS = [
  'engineer', 'developer', 'designer', 'accountant', 'counsel',
  'recruiter', 'talent', 'data engineer', 'analyst i', 'analyst ii',
  'junior', 'associate analyst', 'engineering', 'sales development',
  'sdr ', 'bdr ', 'account executive', 'customer success',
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
  'nyc', 'sf ', 'ny,', 'ca,', 'oakland', 'mountain view', 'palo alto',
  'menlo park', 'san jose', 'culver city', 'santa monica',
];

function matchesRole(title = '', exclusions = BASELINE_EXCLUSIONS) {
  const t = title.toLowerCase();
  if (exclusions.some((ex) => t.includes(ex))) return false;
  return ROLE_KEYWORDS.some((k) => t.includes(k));
}

function matchesLocation(location = '', secondaryLocations = [], isRemote = false) {
  if (isRemote) return true;
  const all = [location, ...(secondaryLocations || []).map(l => l.location || l)]
    .filter(Boolean)
    .map(s => String(s).toLowerCase());
  if (all.length === 0) return true; // no location info — include
  return all.some(l => LOCATION_KEYWORDS.some((k) => l.includes(k)));
}

function stripHtml(html) {
  return (html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

async function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export async function fetchAshbyJobs(cutoffOrFirstRun) {
  const jobs = [];
  const cutoff = (cutoffOrFirstRun === true || cutoffOrFirstRun == null)
    ? null
    : (cutoffOrFirstRun instanceof Date ? cutoffOrFirstRun : new Date(cutoffOrFirstRun));

  const COMPANIES = await getCompanies();
  const EXCLUSIONS = await getExclusions();
  for (const slug of COMPANIES) {
    try {
      const res = await fetch(
        `https://api.ashbyhq.com/posting-api/job-board/${slug}?includeCompensation=true`,
        { headers: { Accept: 'application/json' } },
      );
      if (!res.ok) continue;

      const data = await res.json();
      const companyName = slug
        .split('-')
        .map(w => w.charAt(0).toUpperCase() + w.slice(1))
        .join(' ');

      for (const job of data.jobs || []) {
        if (job.isListed === false) continue;
        if (!matchesRole(job.title, EXCLUSIONS)) continue;
        if (!matchesLocation(job.location, job.secondaryLocations, job.isRemote)) continue;

        if (cutoff) {
          const publishedAt = new Date(job.publishedAt);
          if (publishedAt < cutoff) continue;
        }

        // Build location string: primary + secondary
        const locParts = [job.location].filter(Boolean);
        if (job.secondaryLocations?.length) {
          for (const sl of job.secondaryLocations) {
            const lstr = sl.location || sl;
            if (lstr) locParts.push(lstr);
          }
        }
        if (job.isRemote) locParts.push('Remote');

        jobs.push({
          source:      'ashby',
          job_id:      String(job.id),
          title:       job.title         || '',
          company:     companyName,
          location:    locParts.join(' · ') || '',
          url:         job.jobUrl         || '',
          external_url: job.applyUrl     || null,
          salary:      fromAshbyCompensation(job.compensation) ||
                       extractSalary(job.descriptionPlain || stripHtml(job.descriptionHtml)) ||
                       null,
          years_experience: extractYOE(job.descriptionPlain || stripHtml(job.descriptionHtml)) || null,
          description: (job.descriptionPlain || stripHtml(job.descriptionHtml) || '').slice(0, 4000),
          posted_at:   job.publishedAt   || null,
        });
      }
    } catch {
      // Network errors or unexpected API shapes — skip silently
    }

    await sleep(250);
  }

  console.log(`  Ashby: ${jobs.length} matching jobs across ${COMPANIES.length} companies`);
  return jobs;
}
