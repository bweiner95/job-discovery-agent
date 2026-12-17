/**
 * scripts/serve-dashboard.js
 *
 * Local HTTP dashboard — matches the original card-grid layout.
 * Three tabs: Open Roles · Pipeline · Not a Fit
 * Port: DASHBOARD_PORT env var, default 3033
 */

import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const JOBS_DB_PATH     = process.env.JOBS_DB_PATH || resolve(__dirname, '..', 'jobs.db');
const PIPELINE_DB_PATH = process.env.PIPELINE_DB_PATH || resolve(__dirname, '..', 'pipeline.db');
const PORT             = Number(process.env.DASHBOARD_PORT) || 3033;
import { readFileSync, accessSync } from 'node:fs';

// Resolve claude binary: env override → common install locations → PATH fallback
const CLAUDE_BIN = process.env.CLAUDE_BIN || (() => {
  const candidates = [
    `${process.env.HOME}/.local/bin/claude`,
    '/usr/local/bin/claude',
    '/opt/homebrew/bin/claude',
  ];
  for (const p of candidates) {
    try { accessSync(p); return p; } catch {}
  }
  return 'claude'; // rely on PATH
})();

let activeRun = null; // guard against concurrent runs

// ─── DB helpers ───────────────────────────────────────────────────────────────

function openJobsDb() {
  try {
    const db = new DatabaseSync(JOBS_DB_PATH);
    try { db.exec(`ALTER TABLE jobs ADD COLUMN status TEXT DEFAULT 'active'`); } catch {}
    try { db.exec(`ALTER TABLE jobs ADD COLUMN not_fit_reason TEXT`); } catch {}
    try { db.exec(`ALTER TABLE jobs ADD COLUMN duplicate_of INTEGER`); } catch {}
    try { db.exec(`ALTER TABLE jobs ADD COLUMN years_experience TEXT`); } catch {}
    return db;
  } catch { return null; }
}

function openPipelineDb() {
  try { return new DatabaseSync(PIPELINE_DB_PATH); } catch { return null; }
}

// Normalized grouping key — same role at the same company regardless of
// location/source. Used to collapse multi-location postings into one card.
function roleKey(company, title) {
  const n = (s) => (s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return n(company) + '|' + n(title);
}

// Abbreviate the three primary target metros (NYC / SF / LA) wherever
// they appear in a location string, preserving any work-mode suffix
// ("(Hybrid)", "(On-site)", "(Remote)") and leaving other cities,
// "Remote", and joined " · " lists intact. Idempotent — safe to apply
// more than once (e.g. demo data + collapsed data).
function abbrevLoc(loc) {
  if (!loc) return loc;
  let s = String(loc);
  const rules = [
    [/Los Angeles Metropolitan Area/gi, 'LA'],
    [/Los Angeles County(?:,?\s*(?:CA|California))?(?:,\s*United States)?/gi, 'LA'],
    [/Los Angeles,?\s*(?:CA|California)(?:,\s*United States)?/gi, 'LA'],
    [/Los Angeles/gi, 'LA'],
    [/San Francisco Bay Area/gi, 'SF'],
    [/SF Bay Area/gi, 'SF'],
    [/San Francisco,?\s*(?:CA|California)(?:,\s*United States)?/gi, 'SF'],
    [/San Francisco/gi, 'SF'],
    [/New York City/gi, 'NYC'],
    [/New York,?\s*(?:NY|New York)(?:,\s*United States)?/gi, 'NYC'],
    [/New York/gi, 'NYC'],
  ];
  for (const [re, to] of rules) s = s.replace(re, to);
  return s
    .replace(/\b(NYC|SF|LA),\s*United States/g, '$1')
    .replace(/\b(NYC|SF|LA)(?:\s*[·,]\s*\1\b)+/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+,/g, ',')
    .trim();
}

// Collapse rows that are the same role at the same company into a single
// card, merging their distinct locations. Rows are assumed pre-sorted so
// the first occurrence is the best representative (highest score / newest).
function collapseByRole(rows) {
  const groups = new Map();
  for (const r of rows) {
    const key = roleKey(r.company, r.title);
    if (!groups.has(key)) {
      groups.set(key, { ...r, _locs: [], group_ids: [] });
    }
    const g = groups.get(key);
    g.group_ids.push(r.id);
    const loc = abbrevLoc((r.location || '').trim());
    if (loc && !g._locs.some((l) => l.toLowerCase() === loc.toLowerCase())) {
      g._locs.push(loc);
    }
    // Backfill missing fields from any sibling so the card stays rich.
    if (!g.salary && r.salary) g.salary = r.salary;
    if (!g.years_experience && r.years_experience) g.years_experience = r.years_experience;
    if (!g.score_reason && r.score_reason) g.score_reason = r.score_reason;
  }
  return [...groups.values()].map((g) => {
    g.location = g._locs.join(' · ');
    g.group_count = g.group_ids.length;
    delete g._locs;
    return g;
  });
}

function getJobs() {
  const db = openJobsDb();
  if (!db) return [];
  try {
    const rows = db.prepare(`
      SELECT * FROM jobs
      WHERE (status IS NULL OR status = 'active')
        AND duplicate_of IS NULL
      ORDER BY score DESC NULLS LAST, created_at DESC
    `).all();
    // Attach the count of additional sources this job was seen on
    const jobIds = rows.map(r => r.id);
    if (jobIds.length) {
      const placeholders = jobIds.map(() => '?').join(',');
      const dupes = db.prepare(`SELECT duplicate_of, source FROM jobs WHERE duplicate_of IN (${placeholders})`).all(...jobIds);
      const sourceMap = {};
      for (const d of dupes) {
        sourceMap[d.duplicate_of] = sourceMap[d.duplicate_of] || [];
        sourceMap[d.duplicate_of].push(d.source);
      }
      for (const r of rows) r.also_on = sourceMap[r.id] || [];
    }
    db.close();
    return collapseByRole(rows);
  } catch { return []; }
}

function getNotFitJobs() {
  const db = openJobsDb();
  if (!db) return [];
  try {
    const rows = db.prepare(`SELECT * FROM jobs WHERE status = 'not_fit' AND duplicate_of IS NULL ORDER BY created_at DESC`).all();
    db.close();
    return collapseByRole(rows);
  } catch { return []; }
}

function getAppliedJobs() {
  const db = openJobsDb();
  if (!db) return [];
  try {
    const rows = db.prepare(`SELECT * FROM jobs WHERE status = 'applied' AND duplicate_of IS NULL ORDER BY score DESC NULLS LAST, created_at DESC`).all();
    db.close();
    return collapseByRole(rows);
  } catch { return []; }
}

function getApplications() {
  const db = openPipelineDb();
  if (!db) return [];
  try {
    const rows = db.prepare(`SELECT * FROM applications ORDER BY last_activity_date DESC, created_at DESC`).all();
    db.close();
    return rows;
  } catch { return []; }
}

// All connections, grouped by company. Used by the Network tab + the
// connection chip on pipeline/applied/open-roles cards.
function getConnectionsByCompany() {
  const db = openPipelineDb();
  if (!db) return { groups: [], byCompany: {} };
  try {
    const groups = db.prepare(`
      SELECT company,
        COUNT(*) AS total,
        SUM(CASE WHEN degree = 1 THEN 1 ELSE 0 END) AS first_degree,
        SUM(CASE WHEN degree = 2 AND is_priority_prior_employer = 1 THEN 1 ELSE 0 END) AS second_priority,
        SUM(CASE WHEN degree = 2 THEN 1 ELSE 0 END) AS second_total,
        MAX(scanned_at) AS last_scanned_at
      FROM connections
      GROUP BY company
      ORDER BY first_degree DESC, second_priority DESC, total DESC
    `).all();
    const all = db.prepare(`
      SELECT * FROM connections
      ORDER BY relevance_score DESC, degree ASC, name ASC
    `).all();
    db.close();
    const byCompany = {};
    for (const c of all) {
      (byCompany[c.company] = byCompany[c.company] || []).push(c);
    }
    return { groups, byCompany };
  } catch { return { groups: [], byCompany: {} }; }
}

// Build a quick lookup of {normalizedCompanyName → counts} so cards can
// render a chip without re-querying per-card. Normalization is loose
// (lowercase + collapse non-alphanumeric) so "MrBeast", "Mr. Beast", and
// "Mr Beast" all collide.
function normCompanyKey(s) {
  return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
}
function indexConnectionCounts(groups) {
  const idx = {};
  for (const g of groups || []) idx[normCompanyKey(g.company)] = g;
  return idx;
}

// Group multiple pipeline rows that represent the same logical application
// (same company + role, often arriving via different Gmail threads — e.g., a
// recruiter email + a calendar invite + a follow-up reply all for the same
// interview process). Keeps the row with the most-advanced status; if all are
// terminal, prefers offer > rejection.
function dedupeApplications(applications) {
  const STAGE_PRIORITY = {
    offer: 8,
    interview_follow_up: 7,
    take_home_submitted: 6,
    interview_scheduled: 5,
    recruiter_outreach: 4,
    application_viewed: 3,
    applied: 2,
    rejection: 1, // terminal but lower than active stages so e.g. an interview-then-rejection still counts under interview
    unknown: 0,
  };
  function norm(s) {
    return (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();
  }
  // Generic "round name" patterns that aren't real role titles — these often
  // come from email subjects like "Builders interview" or "Phone screen with
  // Faire" and should NOT be treated as a separate role. Group these by
  // company alone so they merge with the actual application.
  const ROUND_NAME_PATTERN = /^(builders|phone\s*screen|recruiter\s*screen|technical\s*screen|onsite|on\s*site|virtual|in\s*person|final\s*round|hiring\s*manager|behavioral|culture\s*fit)?\s*(interview|screen|round|panel|chat|conversation|call)?$/i;
  function isRoundName(role) {
    if (!role) return true;
    if (role.length < 4) return true;
    return ROUND_NAME_PATTERN.test(role.trim());
  }

  // Two-pass dedupe so that round-name entries ("Builders interview",
  // "Phone screen") always collapse into the canonical role-named entry
  // for the same company, even if their group keys would otherwise differ.

  const groups = new Map(); // key → app
  const realRoleAppsByCompany = new Map(); // company → first app with a real role

  function pickWinner(a, b) {
    const ap = STAGE_PRIORITY[a.current_status] ?? 0;
    const bp = STAGE_PRIORITY[b.current_status] ?? 0;
    if (bp > ap) return b;
    if (bp < ap) return a;
    const ad = new Date(a.last_activity_date || 0);
    const bd = new Date(b.last_activity_date || 0);
    return bd > ad ? b : a;
  }

  for (const app of applications) {
    const company = norm(app.company);
    const role = norm(app.role);
    if (!company) continue;

    const isRound = isRoundName(app.role);

    if (isRound) {
      // Try to find an existing real-role entry for this company first.
      const target = realRoleAppsByCompany.get(company);
      if (target) {
        // Merge into that entry: pick the more advanced of the two.
        const existing = groups.get(target.key);
        if (existing) {
          groups.set(target.key, pickWinner(existing, app));
          continue;
        }
      }
      // No real-role entry exists yet for this company — fall back to
      // company-only key so any future real-role entry won't collide
      // with it. This will be retroactively rerouted if a real role
      // shows up later in the loop.
      const key = `${company}::`;
      const existing = groups.get(key);
      groups.set(key, existing ? pickWinner(existing, app) : app);
    } else {
      // Real role name — record it for future round-name lookups
      const key = `${company}::${role}`;
      const existing = groups.get(key);
      groups.set(key, existing ? pickWinner(existing, app) : app);
      realRoleAppsByCompany.set(company, { ...app, key });

      // Also: pull in any earlier company-only round entries for this company
      const companyOnlyKey = `${company}::`;
      const stray = groups.get(companyOnlyKey);
      if (stray) {
        groups.set(key, pickWinner(groups.get(key), stray));
        groups.delete(companyOnlyKey);
      }
    }
  }
  return Array.from(groups.values());
}

function computeAnalytics(rawApplications) {
  // Dedupe before computing so same-role multi-row noise doesn't inflate counts
  const applications = dedupeApplications(rawApplications);
  const total = applications.length;
  if (total === 0) return null;

  // Funnel counts
  const STAGES = ['applied', 'application_viewed', 'recruiter_outreach', 'interview_scheduled', 'take_home_submitted', 'interview_follow_up', 'offer'];
  const counts = Object.fromEntries(STAGES.map(s => [s, 0]));
  let rejections = 0;

  for (const a of applications) {
    if (a.current_status === 'rejection') rejections++;
    // Use max_stage_reached (highest funnel stage this app ever hit) so
    // rejections don't shrink advanced-stage counts. Falls back to
    // current_status for legacy rows or rows that never had a stage
    // beyond rejection ⇒ credit 'applied' at minimum.
    const funnelStage = a.max_stage_reached
      || (a.current_status === 'rejection' ? 'applied' : a.current_status);
    const idx = STAGES.indexOf(funnelStage);
    if (idx >= 0) {
      for (let i = 0; i <= idx; i++) counts[STAGES[i]]++;
    } else if (a.current_status === 'rejection') {
      counts['applied']++;
    }
  }

  // Response rate: any movement past 'applied'
  const responded = applications.filter(a =>
    !['applied'].includes(a.current_status) && a.current_status !== 'unknown'
  ).length;
  const responseRate = total > 0 ? Math.round((responded / total) * 100) : 0;

  // Time-to-first-response: median days from date_applied to last_activity_date
  // for apps that responded
  const responseTimes = [];
  for (const a of applications) {
    if (!a.date_applied || !a.last_activity_date) continue;
    if (['applied', 'unknown'].includes(a.current_status)) continue;
    const applied = new Date(a.date_applied);
    const activity = new Date(a.last_activity_date);
    const days = Math.floor((activity - applied) / 86400000);
    if (days >= 0 && days < 365) responseTimes.push(days);
  }
  const medianResponseDays = responseTimes.length
    ? Math.round(responseTimes.sort((a, b) => a - b)[Math.floor(responseTimes.length / 2)])
    : null;

  // Application velocity: apps per week, last 8 weeks
  const now = new Date();
  const velocityWeeks = [];
  for (let w = 7; w >= 0; w--) {
    const weekEnd = new Date(now.getTime() - w * 7 * 86400000);
    const weekStart = new Date(weekEnd.getTime() - 7 * 86400000);
    const count = applications.filter(a => {
      if (!a.date_applied) return false;
      const d = new Date(a.date_applied);
      return d >= weekStart && d < weekEnd;
    }).length;
    velocityWeeks.push({
      label: weekEnd.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
      count,
    });
  }

  // Top companies
  const companyMap = {};
  for (const a of applications) {
    if (!a.company) continue;
    const stage = ['offer', 'interview_follow_up', 'take_home_submitted', 'interview_scheduled'].includes(a.current_status) ? 'advanced'
                : a.current_status === 'rejection' ? 'rejected' : 'pending';
    companyMap[a.company] = companyMap[a.company] || { company: a.company, total: 0, advanced: 0, rejected: 0, pending: 0 };
    companyMap[a.company].total++;
    companyMap[a.company][stage]++;
  }
  const topCompanies = Object.values(companyMap)
    .sort((a, b) => b.total - a.total || b.advanced - a.advanced)
    .slice(0, 12);

  // Cold rate
  const coldCount = applications.filter(a =>
    a.is_cold && !['offer', 'rejection'].includes(a.current_status)
  ).length;
  const activeCount = applications.filter(a => !['offer', 'rejection'].includes(a.current_status)).length;
  const coldRate = activeCount > 0 ? Math.round((coldCount / activeCount) * 100) : 0;

  // Rejection rate
  const rejectionRate = total > 0 ? Math.round((rejections / total) * 100) : 0;

  // Stage-group counts: one count per unique company+role, using the highest
  // stage reached across ALL raw entries for that role. This prevents the
  // dedupeApplications pickWinner (which uses current_status, not max_stage_reached)
  // from discarding a higher max_stage_reached on a losing sibling entry.
  const PEAK_RANK = {
    accepted: 8, offer: 7, interview_follow_up: 6, take_home_submitted: 5,
    interview_scheduled: 4, recruiter_outreach: 3, application_viewed: 2, applied: 1,
  };

  const normRole = s => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  // Use the round-name pattern from dedupeApplications so lone round-name entries
  // (no matching real-role entry) still count under a company-only key.
  const ROUND_RE = /^(builders|phone\s*screen|recruiter\s*screen|technical\s*screen|onsite|on\s*site|virtual|in\s*person|final\s*round|hiring\s*manager|behavioral|culture\s*fit)?\s*(interview|screen|round|panel|chat|conversation|call)?$/i;
  const isRoundEntry = r => !r || r.length < 4 || ROUND_RE.test(r.trim());

  // Pass 1: record the best real-role key per company so round-name entries can join it.
  const bestRoleKeyByCompany = new Map(); // normCompany → key used by the real-role entry
  for (const a of rawApplications) {
    if (!a.company || isRoundEntry(a.role)) continue;
    const c = normRole(a.company);
    const key = `${c}::${normRole(a.role)}`;
    if (!bestRoleKeyByCompany.has(c)) bestRoleKeyByCompany.set(c, key);
  }

  // Pass 2: for every raw entry, find its canonical key and track peak stage.
  const peakByRole = new Map(); // key → highest PEAK_RANK value seen
  for (const a of rawApplications) {
    if (!a.company) continue;
    const c = normRole(a.company);
    const key = isRoundEntry(a.role)
      ? (bestRoleKeyByCompany.get(c) ?? `${c}::`) // merge into the real-role key
      : `${c}::${normRole(a.role)}`;
    const r1 = PEAK_RANK[a.max_stage_reached] ?? 0;
    const r2 = PEAK_RANK[a.current_status]    ?? 0;
    const rank = Math.max(r1, r2);
    if (!peakByRole.has(key) || rank > peakByRole.get(key)) peakByRole.set(key, rank);
  }

  let initialInterviews = 0;
  let laterInterviews   = 0;
  let offerCount        = 0;

  for (const rank of peakByRole.values()) {
    if (rank >= PEAK_RANK.offer)               offerCount++;
    if (rank >= PEAK_RANK.take_home_submitted) laterInterviews++;
    if (rank >= PEAK_RANK.recruiter_outreach)  initialInterviews++;
  }

  return {
    total,
    funnel: counts,
    rejections,
    responseRate,
    rejectionRate,
    medianResponseDays,
    velocityWeeks,
    topCompanies,
    coldRate,
    coldCount,
    activeCount,
    initialInterviews,
    laterInterviews,
    offerCount,
  };
}

// ─── Demo mode data ──────────────────────────────────────────────────────────
// Returns a fully-populated dashboard view with realistic mock data so the
// user can screenshot/share without exposing their real pipeline. Visit
// http://localhost:3033/?demo=true to see it.
function getDemoData() {
  const today = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 19).replace('T', ' ');

  const jobs = [
    { id: 1001, source: 'ashby',      job_id: 'demo-1',  title: 'Director, Strategy & Operations', company: 'Notion',     location: 'San Francisco, CA · New York, NY · Remote', score: 9, score_reason: "Top consumer-adjacent productivity brand, Director title at right level, multi-city US with remote option. S&O role with cross-functional scope. Near-perfect fit.", salary: '$280K/yr', years_experience: '8+ yrs', url: 'https://example.com', external_url: 'https://example.com', created_at: daysAgo(0), status: 'active', also_on: [] },
    { id: 1002, source: 'linkedin',   job_id: 'demo-2',  title: 'Head of Growth',                  company: 'Replit',     location: 'San Francisco, CA (Hybrid)', score: 9, score_reason: "Replit is high-growth consumer dev tool. Head of Growth title fits target list, SF hybrid. Strong brand and category leader.", salary: '$260K/yr', url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(0), status: 'active', also_on: ['ashby'] },
    { id: 1003, source: 'greenhouse', job_id: 'demo-3',  title: 'Senior Director, Strategy & Growth Initiatives', company: 'Chime', location: 'San Francisco, CA', score: 9, score_reason: "Consumer fintech, Senior Director at right level for ~8y experience. Exact target function. SF on-site is acceptable.", salary: '$295K/yr', years_experience: '10+ yrs', url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(1), status: 'active', also_on: [] },
    { id: 1004, source: 'linkedin',   job_id: 'demo-4',  title: 'Head of C2C Activation, North America', company: 'eBay',    location: 'San Jose, CA (Hybrid)', score: 8, score_reason: "Top consumer marketplace, Head title, C2C marketplace growth scope. Bay Area Hybrid is workable.", salary: null,        url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(1), status: 'active', also_on: [] },
    { id: 1005, source: 'ashby',      job_id: 'demo-5',  title: 'Chief of Staff to CEO',           company: 'Linear',     location: 'Remote', score: 8, score_reason: "Linear is best-in-class dev tool, CoS to CEO at growth-stage, remote-friendly. Right level, strong brand, growth-strategy work.", salary: '$245K/yr', years_experience: '6–9 yrs', url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(2), status: 'active', also_on: ['alirohde'] },
    { id: 1006, source: 'linkedin',   job_id: 'demo-6',  title: 'Director, New Verticals Strategy & Operations', company: 'DoorDash', location: 'New York, NY (Hybrid)', score: 8, score_reason: "DoorDash is top consumer delivery, Director title at right level, NYC hybrid, S&O scope. Strong fit.", salary: null,         url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(2), status: 'active', also_on: [] },
    { id: 1007, source: 'greenhouse', job_id: 'demo-7',  title: 'Strategy & Operations Lead',     company: 'Discord',     location: 'New York, NY', score: 8, score_reason: "Discord is top consumer social, Lead title (Director-equivalent at consumer co with title compression), NYC.", salary: '$235K/yr', years_experience: '7+ yrs', url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(3), status: 'active', also_on: [] },
    { id: 1008, source: 'lever',      job_id: 'demo-8',  title: 'Director of Product Growth',     company: 'Spotify',     location: 'New York, NY', score: 8, score_reason: "Spotify is iconic consumer brand. Director of Product Growth fits target function. NYC. Strong consumer subscription growth context.", salary: '$270K/yr', url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(3), status: 'active', also_on: [] },
    { id: 1009, source: 'alirohde',   job_id: 'demo-9',  title: 'Business Operations & Strategy Manager', company: 'Figma', location: 'San Francisco, CA (Hybrid)', score: 7, score_reason: "Figma is leading design tool with consumer-adjacent brand recognition. BizOps & Strategy at SF hybrid, Manager title fine for level.", salary: null,        url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(4), status: 'active', also_on: [] },
    { id: 1010, source: 'linkedin',   job_id: 'demo-10', title: 'Director, Strategic Initiatives, Digital Gaming', company: 'Mattel', location: 'El Segundo, CA', score: 7, score_reason: "Mattel is iconic consumer brand (toys/gaming/Barbie momentum), Director title, $195K listed (at floor). LA-acceptable on-site.", salary: '$195K', url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(4), status: 'active', also_on: [] },
    { id: 1011, source: 'ashby',      job_id: 'demo-11', title: 'Senior Manager, Business Operations',    company: 'Whatnot',   location: 'Los Angeles, CA · New York, NY · Remote', score: 7, score_reason: "Whatnot is top consumer livestream marketplace, multi-city US. Sr Manager fits level. Active S&O hiring at growth-stage.", salary: '$210K/yr', years_experience: '5+ yrs', url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(5), status: 'active', also_on: ['linkedin'] },
    { id: 1012, source: 'linkedin',   job_id: 'demo-12', title: 'Manager, AV Strategy & Business Operations', company: 'Lyft',  location: 'San Francisco, CA (Hybrid)', score: 7, score_reason: "Lyft is consumer mobility brand, SF, AV is a strategic bet area. Manager title fine for ~8y if YOE/salary align.", salary: null,         url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(5), status: 'active', also_on: [] },
    { id: 1013, source: 'greenhouse', job_id: 'demo-13', title: 'Director, Strategy & Operations',         company: 'Pinterest', location: 'New York, NY (Hybrid)', score: 7, score_reason: "Pinterest is consumer social discovery, Director title, NYC hybrid. Right industry + level.", salary: null,         url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(6), status: 'active', also_on: [] },
    { id: 1014, source: 'alirohde',   job_id: 'demo-14', title: 'Chief of Staff',                  company: 'Cash App',     location: 'San Francisco, CA (Hybrid)', score: 7, score_reason: "Cash App (Block) is top consumer fintech, CoS title fits target, SF hybrid. Brand recognition + scale.", salary: null,         url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(6), status: 'active', also_on: [] },
    { id: 1015, source: 'lever',      job_id: 'demo-15', title: 'Head of Growth Marketing',         company: 'Hims & Hers',  location: 'New York, NY (Hybrid)', score: 7, score_reason: "Hims & Hers is consumer DTC health brand. Head of Growth Marketing scope is broad. NYC hybrid.", salary: '$250K/yr',  url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(7), status: 'active', also_on: [] },
  ];

  const appliedJobs = [
    { id: 2001, source: 'linkedin',   job_id: 'demo-a1', title: 'Director of Growth',              company: 'Webflow',    location: 'New York, NY (Hybrid)', score: 8, score_reason: "Strong fit.", salary: null, url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(8),  status: 'applied' },
    { id: 2002, source: 'ashby',      job_id: 'demo-a2', title: 'Strategy & Operations Lead',      company: 'Vercel',      location: 'San Francisco (Remote)', score: 8, score_reason: "Lead-level fit at consumer-adjacent dev tools.", salary: null, url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(10), status: 'applied' },
    { id: 2003, source: 'greenhouse', job_id: 'demo-a3', title: 'Senior Manager, Business Operations', company: 'Robinhood', location: 'New York, NY', score: 8, score_reason: "Consumer fintech + NYC + Sr Manager = strong.", salary: '$220K/yr', years_experience: '8+ yrs', url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(12), status: 'applied' },
  ];

  const notFitJobs = [
    { id: 3001, source: 'linkedin',   job_id: 'demo-n1', title: 'Senior Director, Strategy & Operations', company: 'Snowflake', location: 'San Mateo, CA', score: 6, score_reason: 'B2B enterprise data warehouse — outside consumer target.', salary: null, url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(9), status: 'not_fit', not_fit_reason: 'Wrong industry — pure B2B enterprise SaaS' },
    { id: 3002, source: 'ashby',      job_id: 'demo-n2', title: 'Manager, Revenue Operations',    company: 'Datadog',    location: 'New York, NY', score: 4, score_reason: 'Revenue Operations at B2B = sales focus, outside target function.', salary: null, url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(11), status: 'not_fit', not_fit_reason: 'RevOps at B2B — wrong function and industry' },
    { id: 3003, source: 'alirohde',   job_id: 'demo-n3', title: 'Chief of Staff',                  company: 'Oscar Health', location: 'New York, NY', score: 2, score_reason: 'Healthcare excluded.', salary: null, url: 'https://example.com/apply', external_url: 'https://example.com/apply', created_at: daysAgo(14), status: 'not_fit', not_fit_reason: 'Healthcare is excluded in profile' },
  ];

  // Pipeline applications across the funnel stages
  const applications = [
    { id: 'p1', company: 'Notion',    role: 'Director, Strategy & Operations',     current_status: 'offer',               last_activity_date: daysAgo(1), date_applied: daysAgo(28), is_cold: 0, gmail_thread_id: 'd-1', next_step: 'Reviewing offer terms', notes: null, created_at: daysAgo(28) },
    { id: 'p2', company: 'Linear',    role: 'Chief of Staff to CEO',               current_status: 'interview_follow_up', last_activity_date: daysAgo(3), date_applied: daysAgo(21), is_cold: 0, gmail_thread_id: 'd-2', next_step: 'Sent thank-you after final round', notes: null, created_at: daysAgo(21) },
    { id: 'p3', company: 'Spotify',   role: 'Director of Product Growth',          current_status: 'interview_scheduled', last_activity_date: daysAgo(2), date_applied: daysAgo(18), is_cold: 0, gmail_thread_id: 'd-3', next_step: 'Hiring manager interview next Tue', notes: null, created_at: daysAgo(18) },
    { id: 'p4', company: 'Replit',    role: 'Head of Growth',                       current_status: 'interview_scheduled', last_activity_date: daysAgo(4), date_applied: daysAgo(16), is_cold: 0, gmail_thread_id: 'd-4', next_step: 'Onsite scheduled Thu', notes: null, created_at: daysAgo(16) },
    { id: 'p5', company: 'Webflow',   role: 'Director of Growth',                   current_status: 'take_home_submitted', last_activity_date: daysAgo(5), date_applied: daysAgo(14), is_cold: 0, gmail_thread_id: 'd-5', next_step: 'Awaiting take-home feedback', notes: null, created_at: daysAgo(14) },
    { id: 'p6', company: 'Discord',   role: 'Strategy & Operations Lead',           current_status: 'recruiter_outreach',  last_activity_date: daysAgo(2), date_applied: null,        is_cold: 0, gmail_thread_id: 'd-6', next_step: 'Reply with availability', notes: null, created_at: daysAgo(2) },
    { id: 'p7', company: 'Whatnot',   role: 'Senior Manager, Business Operations', current_status: 'application_viewed',  last_activity_date: daysAgo(6), date_applied: daysAgo(11), is_cold: 0, gmail_thread_id: 'd-7', next_step: null, notes: null, created_at: daysAgo(11) },
    { id: 'p8', company: 'Cash App',  role: 'Chief of Staff',                       current_status: 'applied',             last_activity_date: daysAgo(7), date_applied: daysAgo(7),  is_cold: 0, gmail_thread_id: 'd-8', next_step: null, notes: null, created_at: daysAgo(7) },
    { id: 'p9', company: 'Vercel',    role: 'Strategy & Operations Lead',           current_status: 'applied',             last_activity_date: daysAgo(10), date_applied: daysAgo(10), is_cold: 0, gmail_thread_id: 'd-9', next_step: null, notes: null, created_at: daysAgo(10) },
    { id: 'p10', company: 'Robinhood', role: 'Senior Manager, Business Operations', current_status: 'applied',             last_activity_date: daysAgo(12), date_applied: daysAgo(12), is_cold: 0, gmail_thread_id: 'd-10', next_step: null, notes: null, created_at: daysAgo(12) },
    { id: 'p11', company: 'Pinterest',role: 'Director, Strategy & Operations',     current_status: 'applied',             last_activity_date: daysAgo(15), date_applied: daysAgo(15), is_cold: 1, gmail_thread_id: 'd-11', next_step: null, notes: null, created_at: daysAgo(15) },
    { id: 'p12', company: 'Mattel',   role: 'Director, Strategic Initiatives',     current_status: 'applied',             last_activity_date: daysAgo(20), date_applied: daysAgo(20), is_cold: 1, gmail_thread_id: 'd-12', next_step: null, notes: null, created_at: daysAgo(20) },
    { id: 'p13', company: 'Lyft',     role: 'Manager, AV Strategy & Business Ops', current_status: 'applied',             last_activity_date: daysAgo(22), date_applied: daysAgo(22), is_cold: 1, gmail_thread_id: 'd-13', next_step: null, notes: null, created_at: daysAgo(22) },
    { id: 'p14', company: 'Stripe',   role: 'Strategy & Operations Lead',           current_status: 'rejection',           last_activity_date: daysAgo(4), date_applied: daysAgo(19), is_cold: 0, gmail_thread_id: 'd-14', next_step: null, notes: null, created_at: daysAgo(19) },
    { id: 'p15', company: 'Snowflake',role: 'Senior Director, Strategy & Ops',     current_status: 'rejection',           last_activity_date: daysAgo(8), date_applied: daysAgo(25), is_cold: 0, gmail_thread_id: 'd-15', next_step: null, notes: null, created_at: daysAgo(25) },
    { id: 'p16', company: 'Oscar Health', role: 'Chief of Staff',                   current_status: 'rejection',           last_activity_date: daysAgo(13), date_applied: daysAgo(26), is_cold: 0, gmail_thread_id: 'd-16', next_step: null, notes: null, created_at: daysAgo(26) },
  ];

  const analytics = computeAnalytics(applications);

  const connections = getConnectionsByCompany();
  return { jobs, appliedJobs, notFitJobs, applications: dedupeApplications(applications), analytics, connections };
}

function updateJobStatus(id, status, reason = null) {
  const db = openJobsDb();
  if (!db) return false;
  try {
    // A card may represent several rows (same role, multiple locations).
    // Apply the status change to every sibling sharing the role key so the
    // grouped card behaves as one job.
    const target = db.prepare(`SELECT company, title, status FROM jobs WHERE id = ?`).get(id);
    let ids = [id];
    if (target) {
      const key = roleKey(target.company, target.title);
      const candidates = db.prepare(
        `SELECT id, company, title, status FROM jobs WHERE duplicate_of IS NULL`,
      ).all();
      ids = candidates
        .filter((r) => roleKey(r.company, r.title) === key)
        // Don't clobber an 'applied' sibling when dismissing as not-fit.
        .filter((r) => !(status === 'not_fit' && r.status === 'applied'))
        .map((r) => r.id);
      if (!ids.includes(id)) ids.push(id);
    }
    const ph = ids.map(() => '?').join(',');
    if (status === 'not_fit' && reason) {
      db.prepare(`UPDATE jobs SET status = ?, not_fit_reason = ? WHERE id IN (${ph})`).run(status, reason, ...ids);
    } else if (status !== 'not_fit') {
      // Clear reason when restoring/applying
      db.prepare(`UPDATE jobs SET status = ?, not_fit_reason = NULL WHERE id IN (${ph})`).run(status, ...ids);
    } else {
      db.prepare(`UPDATE jobs SET status = ? WHERE id IN (${ph})`).run(status, ...ids);
    }
    db.close();
    return true;
  } catch { return false; }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function esc(s) {
  return (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function scoreTier(score) {
  if (score == null) return 'none';
  if (score >= 9) return '9';
  if (score >= 7) return '7';
  if (score >= 5) return '5';
  return '1';
}

function scoreBadge(score) {
  return score != null
    ? `<span class="score-badge tier-${scoreTier(score)}">${score}<span>/10</span></span>`
    : '<span class="score-badge tier-none">—</span>';
}

// Inline SVG icons (stroke, 24-unit grid) so the page needs no icon font or network fetch.
const svg = (d, size = 14) => `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICON = {
  refresh:  svg('<path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/>'),
  search:   svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>', 15),
  external: svg('<path d="M7 17 17 7"/><path d="M8 7h9v9"/>', 12),
  close:    svg('<path d="M18 6 6 18"/><path d="m6 6 12 12"/>', 14),
  chevron:  svg('<path d="m6 9 6 6 6-6"/>', 14),
  up:       svg('<path d="M12 19V5"/><path d="m5 12 7-7 7 7"/>', 16),
};

// SQLite's datetime('now') stores UTC as "YYYY-MM-DD HH:MM:SS" with no zone marker,
// which JS would read as local time (cards showed "-1d ago"). Treat it as UTC.
function parseDbDate(d) {
  if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(d)) return new Date(d.replace(' ', 'T') + 'Z');
  return new Date(d);
}

function fmtDate(d) {
  if (!d) return '';
  try {
    const date = parseDbDate(d);
    const now = new Date();
    const diffMs = now - date;
    const diffDays = Math.floor(diffMs / 86400000);
    if (diffDays === 0) return 'today';
    if (diffDays === 1) return 'yesterday';
    if (diffDays < 7) return `${diffDays}d ago`;
    return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  } catch { return ''; }
}

// "👥 3 · 🎯 2" style chip: 1st-degree count then 2nd-degree-via-priority-employer count.
// Both default to 0; if neither is present, returns empty string.
function connectionsChip(company, index) {
  if (!company) return '';
  const g = index?.[normCompanyKey(company)];
  if (!g) return '';
  const f = g.first_degree || 0;
  const sp = g.second_priority || 0;
  if (f === 0 && sp === 0) return '';
  const parts = [];
  if (f > 0) parts.push(`👥 ${f}`);
  if (sp > 0) parts.push(`🎯 ${sp}`);
  const title = `${f} 1st-degree · ${sp} 2nd-degree via priority prior employer · ${g.total} total at ${esc(company)}`;
  return `<span class="chip chip-conn" title="${title}" data-company="${esc(company)}" onclick="event.stopPropagation();showTab('network',document.querySelector('.tab[data-tab=network]'));setNetworkFilter(this.dataset.company);">${parts.join(' · ')}</span>`;
}

function sourceLabel(source) {
  const map = { greenhouse: 'Greenhouse', lever: 'Lever', linkedin: 'LinkedIn', serpapi: 'Google', ashby: 'Ashby', alirohde: 'Newsletters', aioperators: 'Newsletters' };
  return map[source] || source;
}

function stripHtml(html) {
  return (html || '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
}

function applyUrl(job) {
  return job.external_url || job.url || '#';
}

function viewButtonLabel(source) {
  const map = { linkedin: 'LinkedIn', greenhouse: 'Greenhouse', lever: 'Lever', serpapi: 'View job', ashby: 'Ashby', alirohde: 'Apply', aioperators: 'Apply' };
  return map[source] || 'View job';
}

const STATUS_META = {
  offer:               { color: '#0E6B3F', bg: '#E5F5EC', label: 'Offer',       section: 'Offers' },
  interview_scheduled: { color: '#2A44B5', bg: '#EDF1FE', label: 'Interview',   section: 'Interviews' },
  take_home_submitted: { color: '#2A44B5', bg: '#EDF1FE', label: 'Assignment',  section: 'Case study / assignment' },
  interview_follow_up: { color: '#6D28D9', bg: '#F3EEFE', label: 'Follow-up',   section: 'Interview follow-ups' },
  recruiter_outreach:  { color: '#8A5A00', bg: '#FCF3DA', label: 'Recruiter',   section: 'Recruiter outreach' },
  application_viewed:  { color: '#0E7490', bg: '#E4F5F8', label: 'Viewed',      section: 'Application viewed' },
  applied:             { color: '#4B5563', bg: '#EEF0F3', label: 'Applied',     section: 'Applied' },
  rejection:           { color: '#B42318', bg: '#FDECEA', label: 'Rejected',    section: 'Rejected' },
};

function statusBadge(status, isCold) {
  const m = STATUS_META[status] ?? { color: '#4B5563', bg: '#EEF0F3', label: status };
  const coldFlag = isCold && !['offer', 'rejection'].includes(status) ? '<span class="cold-tag">Cold</span>' : '';
  return `<span class="status-badge" style="--c:${m.color};--b:${m.bg}"><span class="status-dot"></span>${esc(m.label)}${coldFlag}</span>`;
}

// ─── Page render ──────────────────────────────────────────────────────────────

// Read first name from candidate-profile.js for the dashboard title
function getCandidateFirstName() {
  try {
    const text = readFileSync(resolve(__dirname, '..', 'src', 'candidate-profile.js'), 'utf8');
    const m = text.match(/CANDIDATE:\s+([^\n,]+)/);
    if (m) return m[1].trim().split(/\s+/)[0]; // first word = first name
  } catch {}
  return 'My';
}
const CANDIDATE_FIRST_NAME = getCandidateFirstName();

function renderPage(jobs, notFitJobs, appliedJobs, applications, analytics, connections) {
  const connGroups = connections?.groups || [];
  const connByCompany = connections?.byCompany || {};
  const connIndex = indexConnectionCounts(connGroups);
  const total    = jobs.length;
  const scores   = jobs.map(j => j.score).filter(s => s != null);
  const avgScore = scores.length ? (scores.reduce((a, b) => a + b, 0) / scores.length).toFixed(1) : '—';
  const count9   = jobs.filter(j => j.score >= 9).length;
  const count7   = jobs.filter(j => j.score >= 7 && j.score <= 8).length;
  const countToday = jobs.filter(j => fmtDate(j.created_at) === 'today').length;
  const countLever      = jobs.filter(j => j.source === 'lever').length;
  const countLinkedIn   = jobs.filter(j => j.source === 'linkedin').length;
  const countGreenhouse = jobs.filter(j => j.source === 'greenhouse').length;
  const countAshby      = jobs.filter(j => j.source === 'ashby').length;
  const countNewsletters = jobs.filter(j => j.source === 'alirohde' || j.source === 'aioperators').length;

  const lastUpdated = (() => {
    const dates = jobs.map(j => j.created_at).filter(Boolean).sort().reverse();
    if (!dates[0]) return '';
    try {
      return parseDbDate(dates[0]).toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
    } catch { return ''; }
  })();

  // Pipeline stats
  const pStats = {};
  for (const a of applications) pStats[a.current_status] = (pStats[a.current_status] || 0) + 1;

  const STATUS_ORDER = ['offer','interview_scheduled','take_home_submitted','interview_follow_up','recruiter_outreach','application_viewed','applied','rejection'];
  const grouped = {};
  for (const s of STATUS_ORDER) grouped[s] = [];
  for (const a of applications) {
    const key = STATUS_META[a.current_status] ? a.current_status : 'applied';
    grouped[key].push(a);
  }

  // Build job cards
  const jobCards = jobs.map(job => {
    const score      = job.score;
    const url        = applyUrl(job);
    const hasUrl     = url && url !== '#';
    const rationale  = (job.score_reason || '').trim();
    const dateStr    = fmtDate(job.created_at);
    const src        = job.source || '';
    const isApplied  = job.status === 'applied';

    const alsoOn = (job.also_on || []).filter(s => s);
    return `
<div class="job-card card-clickable${isApplied ? ' is-applied' : ''}" data-score="${score ?? 0}" data-source="${esc(src)}" data-id="${job.id}" data-date="${esc(job.created_at || '')}" data-loc="${esc((job.location || '').toLowerCase())}" onclick="openJdPanel(event, ${job.id})">
  <div class="card-head">
    ${scoreBadge(score)}
    <div class="card-company">${esc(job.company || '')}${alsoOn.length ? ` <span class="also-on">· also on ${alsoOn.map(s => sourceLabel(s)).join(', ')}</span>` : ''}</div>
    <button class="dismiss-btn" title="Not a fit" aria-label="Not a fit" onclick="event.stopPropagation();markNotFit(${job.id})">${ICON.close}</button>
  </div>
  <div class="card-body">
    <div class="card-title">${esc(job.title || '')}</div>
    <div class="card-chips">
      ${job.location ? `<span class="chip chip-loc">${esc(abbrevLoc(job.location))}</span>` : ''}
      <span class="chip chip-src chip-${esc(src)}">${sourceLabel(src)}</span>
      ${job.salary ? `<span class="chip chip-salary">${esc(job.salary)}</span>` : ''}
      ${job.years_experience ? `<span class="chip chip-yoe" title="Experience required by the job description">${esc(job.years_experience)}</span>` : ''}
      ${connectionsChip(job.company, connIndex)}
    </div>
    ${rationale ? `<div class="card-snippet">${esc(rationale)}</div>` : ''}
    <div class="card-footer">
      <span class="card-date">${dateStr}</span>
      <div class="card-actions">
        <button class="btn-applied${isApplied ? ' active' : ''}" onclick="event.stopPropagation();toggleApplied(this, ${job.id})">${isApplied ? '✓ Applied' : 'Mark applied'}</button>
        ${hasUrl ? `<a class="btn-view" href="${esc(url)}" target="_blank" rel="noopener" onclick="event.stopPropagation()">${viewButtonLabel(src)} ${ICON.external}</a>` : ''}
      </div>
    </div>
  </div>
</div>`;
  }).join('');

  // Not a Fit cards
  const notFitCards = notFitJobs.length === 0
    ? '<div class="empty-state">No jobs marked as "Not a Fit" yet.</div>'
    : notFitJobs.map(job => `
<div class="job-card dimmed" data-id="${job.id}">
  <div class="card-head">
    ${scoreBadge(job.score)}
    <div class="card-company">${esc(job.company || '')}</div>
  </div>
  <div class="card-body">
    <div class="card-title">${esc(job.title || '')}</div>
    <div class="card-chips">
      ${job.location ? `<span class="chip chip-loc">${esc(abbrevLoc(job.location))}</span>` : ''}
      <span class="chip chip-src chip-${esc(job.source || '')}">${sourceLabel(job.source || '')}</span>
      ${job.years_experience ? `<span class="chip chip-yoe" title="Experience required by the job description">${esc(job.years_experience)}</span>` : ''}
      ${connectionsChip(job.company, connIndex)}
    </div>
    ${job.not_fit_reason ? `<div class="card-snippet">${esc(job.not_fit_reason)}</div>` : ''}
    <div class="card-footer">
      <span class="card-date">${fmtDate(job.created_at)}</span>
      <div class="card-actions">
        <button class="btn-applied" onclick="restoreJob(${job.id})">Restore</button>
      </div>
    </div>
  </div>
</div>`).join('');

  // Applied cards
  const appliedCards = appliedJobs.length === 0
    ? '<div class="empty-state">No jobs marked as Applied yet.</div>'
    : appliedJobs.map(job => {
      const url = applyUrl(job);
      const hasUrl = url && url !== '#';
      return `
<div class="job-card is-applied" data-id="${job.id}">
  <div class="card-head">
    ${scoreBadge(job.score)}
    <div class="card-company">${esc(job.company || '')}</div>
  </div>
  <div class="card-body">
    <div class="card-title">${esc(job.title || '')}</div>
    <div class="card-chips">
      ${job.location ? `<span class="chip chip-loc">${esc(abbrevLoc(job.location))}</span>` : ''}
      <span class="chip chip-src chip-${esc(job.source || '')}">${sourceLabel(job.source || '')}</span>
      ${job.salary ? `<span class="chip chip-salary">${esc(job.salary)}</span>` : ''}
      ${job.years_experience ? `<span class="chip chip-yoe" title="Experience required by the job description">${esc(job.years_experience)}</span>` : ''}
      ${connectionsChip(job.company, connIndex)}
    </div>
    <div class="card-footer">
      <span class="card-date">${fmtDate(job.created_at)}</span>
      <div class="card-actions">
        <button class="btn-applied" onclick="restoreJob(${job.id})">Unapply</button>
        ${hasUrl ? `<a class="btn-view" href="${esc(url)}" target="_blank" rel="noopener">${viewButtonLabel(job.source || '')} ${ICON.external}</a>` : ''}
      </div>
    </div>
  </div>`;
    }).join('');

  // Pipeline sections (grouped by status)
  const pipelineSections = STATUS_ORDER.flatMap(status => {
    const apps = grouped[status];
    if (!apps.length) return [];
    const m = STATUS_META[status];
    const rows = apps.map(app => {
      const isCold = app.is_cold && !['offer','rejection'].includes(status);
      return `
<tr class="${isCold ? 'cold-row' : ''}">
  <td><strong>${esc(app.company || '')}</strong> ${connectionsChip(app.company, connIndex)}</td>
  <td>${app.role ? esc(app.role) : '<span class="muted-em">Role not captured</span>'}</td>
  <td>${fmtDate(app.last_activity_date)}${isCold ? '<span class="cold-tag">Cold</span>' : ''}</td>
</tr>`;
    }).join('');
    return [`
<div class="pipeline-section">
  <div class="pipeline-section-header" onclick="toggleSection(this)">
    <span class="ps-icon-label">
      <span class="status-dot" style="--c:${m.color}"></span>
      <span class="ps-name">${m.section}</span>
    </span>
    <span class="ps-count" style="background:${m.bg};color:${m.color}">${apps.length}</span>
    <span class="ps-chevron">${ICON.chevron}</span>
  </div>
  <div class="pipeline-section-body">
    <table class="pipeline-table">
      <tbody>${rows}</tbody>
    </table>
  </div>
</div>`];
  }).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(CANDIDATE_FIRST_NAME)}'s Job Search</title>
<style>
/* ── Tokens ── */
:root{
  --bg:#F5F6F8; --surface:#FFFFFF; --surface-2:#F0F2F5; --surface-3:#E7EAEE;
  --border:#E4E7EB; --border-strong:#D3D8DE;
  --ink:#0F1115; --ink-2:#3A404A; --muted:#6A717D; --faint:#99A0AB;
  --accent:#3654D6; --accent-soft:#EDF1FE; --accent-ink:#2A44B5;
  --pos:#0E6B3F; --pos-soft:#E5F5EC;
  --info:#1D5FA8; --info-soft:#E7F0FB;
  --warn:#8A5A00; --warn-soft:#FCF3DA;
  --neg:#B42318; --neg-soft:#FDECEA;
  --radius:12px; --radius-sm:8px;
  --shadow-1:0 1px 2px rgba(15,17,21,.05),0 0 0 1px rgba(15,17,21,.02);
  --shadow-2:0 10px 30px -12px rgba(15,17,21,.18),0 2px 6px rgba(15,17,21,.05);
  --shadow-3:0 24px 60px -20px rgba(15,17,21,.35),0 4px 12px rgba(15,17,21,.08);
  --ease-out:cubic-bezier(0.23,1,0.32,1);
  --ease-in-out:cubic-bezier(0.77,0,0.175,1);
  --ease-drawer:cubic-bezier(0.32,0.72,0,1);
  --font:-apple-system,BlinkMacSystemFont,"SF Pro Text","Inter","Segoe UI",system-ui,sans-serif;
  --mono:ui-monospace,"SF Mono",Menlo,Consolas,monospace;
}

/* ── Reset ── */
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
button{font:inherit;color:inherit;background:none;border:0;cursor:pointer}
svg{flex-shrink:0}

/* ── Base ── */
html{-webkit-text-size-adjust:100%}
body{font-family:var(--font);background:var(--bg);color:var(--ink);font-size:14px;line-height:1.5;letter-spacing:-0.003em;-webkit-font-smoothing:antialiased;-moz-osx-font-smoothing:grayscale;font-variant-numeric:tabular-nums}
a{color:var(--accent);text-decoration:none}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:6px}
.wrap{max-width:1360px;margin:0 auto;padding:0 32px}

/* ── Header (translucent material; edge appears only once content scrolls under it) ── */
.app-header{position:sticky;top:0;z-index:20;background:rgba(245,246,248,.78);-webkit-backdrop-filter:blur(18px) saturate(180%);backdrop-filter:blur(18px) saturate(180%);box-shadow:0 1px 0 transparent;transition:box-shadow 200ms ease}
body.scrolled .app-header{box-shadow:0 1px 0 var(--border)}
.header-row{display:flex;align-items:center;justify-content:space-between;gap:16px;padding-top:18px;padding-bottom:10px}
.brand{display:flex;align-items:center;gap:12px;min-width:0}
.brand-mark{width:32px;height:32px;border-radius:9px;background:var(--ink);color:#fff;display:grid;place-items:center;font-size:15px;font-weight:650;letter-spacing:-0.02em;box-shadow:inset 0 1px 0 rgba(255,255,255,.12)}
.brand h1{font-size:17px;font-weight:650;letter-spacing:-0.018em;line-height:1.2;color:var(--ink)}
.brand .updated{font-size:12px;color:var(--muted);margin-top:1px}
.run-btn{display:inline-flex;align-items:center;gap:7px;height:34px;padding:0 14px;border-radius:9px;background:var(--surface);color:var(--ink-2);font-size:13px;font-weight:550;box-shadow:var(--shadow-1),inset 0 0 0 1px var(--border);transition:transform 160ms var(--ease-out),box-shadow 150ms ease,color 150ms ease}
.run-btn:active{transform:scale(.97)}
.run-btn.running{color:var(--muted);pointer-events:none}
.run-btn.running::before{content:'';width:12px;height:12px;border-radius:50%;border:2px solid var(--border-strong);border-top-color:var(--accent);animation:spin 700ms linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}

/* ── Tabs ── */
.tabs{display:flex;gap:2px;overflow-x:auto;scrollbar-width:none}
.tabs::-webkit-scrollbar{display:none}
.tab{position:relative;display:inline-flex;align-items:center;gap:7px;padding:9px 12px 11px;font-size:13.5px;font-weight:550;color:var(--muted);white-space:nowrap;transition:color 150ms ease;user-select:none}
.tab::after{content:'';position:absolute;left:12px;right:12px;bottom:0;height:2px;border-radius:2px;background:var(--ink);transform:scaleX(0);transition:transform 200ms var(--ease-out)}
.tab.active{color:var(--ink)}
.tab.active::after{transform:scaleX(1)}
.tab-count{font-size:11.5px;font-weight:550;min-width:20px;padding:1px 6px;border-radius:6px;background:var(--surface-3);color:var(--muted);text-align:center}
.tab.active .tab-count{background:var(--ink);color:#fff}

/* ── Stats ── */
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;padding-top:24px}
.stat{display:flex;flex-direction:column;align-items:flex-start;gap:4px;padding:14px 16px;background:var(--surface);border-radius:var(--radius);box-shadow:var(--shadow-1),inset 0 0 0 1px var(--border);text-align:left}
.stat-value{font-size:26px;font-weight:650;letter-spacing:-0.025em;line-height:1.1;color:var(--ink)}
.stat-label{font-size:12.5px;color:var(--muted);display:flex;align-items:center;gap:4px}
.stat-arrow{color:var(--faint);transition:transform 160ms var(--ease-out),color 150ms ease}
.stat-clickable{transition:transform 160ms var(--ease-out),box-shadow 150ms ease}
.stat-clickable:active{transform:scale(.98)}
.tier-9{color:var(--pos)} .tier-7{color:var(--info)}

/* ── Toolbar ── */
.toolbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:20px 0 14px}
.search-field{position:relative;flex:1 1 260px;max-width:340px}
.search-field svg{position:absolute;left:11px;top:50%;transform:translateY(-50%);color:var(--faint);pointer-events:none}
.search-input{width:100%;height:36px;padding:0 12px 0 34px;border:0;border-radius:9px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--border);font:inherit;font-size:13.5px;color:var(--ink);outline:none;transition:box-shadow 150ms ease}
.search-input::placeholder{color:var(--faint)}
.search-input:focus{box-shadow:inset 0 0 0 1px var(--accent),0 0 0 3px var(--accent-soft)}
.search-input::-webkit-search-cancel-button{-webkit-appearance:none}
.source-pills{display:inline-flex;gap:2px;padding:3px;border-radius:10px;background:var(--surface-3)}
.source-pill{display:inline-flex;align-items:center;gap:6px;height:30px;padding:0 11px;border-radius:8px;font-size:12.5px;font-weight:550;color:var(--muted);transition:color 150ms ease,background-color 150ms ease,box-shadow 150ms ease,transform 160ms var(--ease-out)}
.source-pill:active{transform:scale(.97)}
.source-pill .pill-n{color:var(--faint);font-weight:500}
.source-pill.active{background:var(--surface);color:var(--ink);box-shadow:var(--shadow-1)}
.source-pill.active .pill-n{color:var(--muted)}
.toolbar-end{display:flex;align-items:center;gap:8px;margin-left:auto;flex-wrap:wrap}
.filter-select{height:36px;padding:0 30px 0 12px;border:0;border-radius:9px;background:var(--surface) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%2399A0AB' stroke-width='2.5' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E") no-repeat right 10px center;box-shadow:inset 0 0 0 1px var(--border);font:inherit;font-size:13px;color:var(--ink-2);cursor:pointer;outline:none;-webkit-appearance:none;appearance:none;transition:box-shadow 150ms ease}
.filter-select:focus-visible{box-shadow:inset 0 0 0 1px var(--accent),0 0 0 3px var(--accent-soft)}
.showing{font-size:12.5px;color:var(--muted);padding-left:4px;white-space:nowrap}

/* ── Tab panels ── */
.tab-panel{display:none}
.tab-panel.active{display:block}

/* ── Job grid ── */
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(340px,100%),1fr));gap:14px;max-width:1360px;margin:0 auto;padding:6px 32px 64px}
.tab-panel>.grid:first-child{padding-top:28px}

/* ── Job card ── */
.job-card{min-width:0;position:relative;display:flex;flex-direction:column;background:var(--surface);border-radius:var(--radius);padding:16px 18px 14px;box-shadow:var(--shadow-1),inset 0 0 0 1px var(--border);transition:box-shadow 200ms var(--ease-out)}
.card-clickable{cursor:pointer}
.card-body{display:flex;flex-direction:column;flex:1}
.card-head{display:flex;align-items:center;gap:10px;margin-bottom:8px;min-width:0}
.score-badge{display:inline-flex;align-items:baseline;justify-content:center;min-width:36px;height:22px;padding:0 7px;border-radius:6px;font-size:12.5px;font-weight:650;line-height:22px;letter-spacing:-0.01em;flex-shrink:0}
.score-badge span{font-size:10.5px;font-weight:500;opacity:.6;margin-left:1px}
.score-badge.tier-9{background:var(--pos-soft);color:var(--pos)}
.score-badge.tier-7{background:var(--info-soft);color:var(--info)}
.score-badge.tier-5{background:var(--warn-soft);color:var(--warn)}
.score-badge.tier-1,.score-badge.tier-none{background:var(--surface-2);color:var(--muted)}
.card-company{flex:1;min-width:0;font-size:13px;font-weight:550;color:var(--ink-2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.card-company .also-on{font-weight:400;color:var(--faint)}
.dismiss-btn{width:26px;height:26px;margin:-4px -6px -4px 0;border-radius:7px;display:grid;place-items:center;color:var(--faint);transition:background-color 150ms ease,color 150ms ease,transform 160ms var(--ease-out);flex-shrink:0}
.dismiss-btn:active{transform:scale(.92)}
.card-title{font-size:15.5px;font-weight:620;line-height:1.35;letter-spacing:-0.014em;color:var(--ink);margin-bottom:10px;text-wrap:pretty}
.card-chips{display:flex;flex-wrap:wrap;gap:5px;margin-bottom:10px}
.chip{display:inline-flex;align-items:center;gap:6px;height:22px;padding:0 8px;border-radius:6px;font-size:12px;font-weight:500;background:var(--surface-2);color:var(--ink-2);white-space:nowrap}
.chip-loc{background:var(--surface-2);color:var(--ink-2)}
.chip-salary{background:var(--pos-soft);color:var(--pos)}
.chip-yoe{background:var(--surface-2);color:var(--muted)}
.chip-conn{background:var(--accent-soft);color:var(--accent-ink);cursor:pointer;transition:background-color 150ms ease}
.chip-src{--dot:var(--faint);background:transparent;color:var(--muted);box-shadow:inset 0 0 0 1px var(--border);padding:0 8px 0 7px}
.chip-src::before{content:'';width:6px;height:6px;border-radius:50%;background:var(--dot)}
.chip-linkedin{--dot:#0A66C2}
.chip-greenhouse{--dot:#1F8A4C}
.chip-lever{--dot:#B45309}
.chip-ashby{--dot:#6D28D9}
.chip-serpapi{--dot:#EA4335}
.chip-alirohde,.chip-aioperators{--dot:#E8590C}
.card-snippet{font-size:13px;line-height:1.5;color:var(--muted);margin-bottom:12px;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
.card-footer{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:auto;padding-top:12px;border-top:1px solid var(--surface-2)}
.card-date{font-size:12px;color:var(--faint)}
.card-actions{display:flex;gap:6px;align-items:center}
.btn-applied,.btn-view{display:inline-flex;align-items:center;gap:5px;height:30px;padding:0 11px;border-radius:8px;font-size:12.5px;font-weight:550;white-space:nowrap;transition:background-color 150ms ease,color 150ms ease,box-shadow 150ms ease,transform 160ms var(--ease-out)}
.btn-applied{color:var(--ink-2);box-shadow:inset 0 0 0 1px var(--border-strong)}
.btn-applied.active{background:var(--pos-soft);color:var(--pos);box-shadow:none}
.btn-view{background:var(--ink);color:#fff}
.btn-applied:active,.btn-view:active{transform:scale(.97)}
.job-card.is-applied{box-shadow:var(--shadow-1),inset 0 0 0 1px var(--border),inset 3px 0 0 var(--pos)}
.job-card.dimmed{background:var(--surface);opacity:.78}
.job-card.dimmed .card-snippet{-webkit-line-clamp:2}

/* ── Network tab ── */
.network-wrap{max-width:1040px;margin:0 auto;padding:28px 32px 64px}
.net-toolbar{display:flex;gap:12px;align-items:center;margin-bottom:20px;flex-wrap:wrap}
.net-search{flex:1;min-width:220px;height:36px;padding:0 12px;border:0;border-radius:9px;background:var(--surface);box-shadow:inset 0 0 0 1px var(--border);font:inherit;font-size:13.5px;outline:none}
.net-search:focus{box-shadow:inset 0 0 0 1px var(--accent),0 0 0 3px var(--accent-soft)}
.net-legend{font-size:12.5px;color:var(--muted)}
.net-company{background:var(--surface);border-radius:var(--radius);box-shadow:var(--shadow-1),inset 0 0 0 1px var(--border);padding:18px 20px;margin-bottom:12px}
.net-company-header{display:flex;justify-content:space-between;align-items:center;gap:12px;padding-bottom:12px;margin-bottom:4px;border-bottom:1px solid var(--surface-2)}
.net-company-name{font-size:16px;font-weight:650;letter-spacing:-0.015em;color:var(--ink)}
.net-company-meta{display:flex;align-items:center;gap:6px;font-size:12.5px;color:var(--muted)}
.net-conn-row{display:grid;grid-template-columns:1fr auto auto;gap:12px;padding:10px 0;border-bottom:1px solid var(--surface-2);align-items:center}
.net-conn-row:last-child{border-bottom:none}
.net-conn-name{font-weight:550;color:var(--ink)}
.net-conn-name a{color:var(--ink)}
.net-conn-headline{font-size:12.5px;color:var(--muted);margin-top:1px}
.net-conn-badges{display:flex;gap:6px;align-items:center}
.net-badge{font-size:11.5px;padding:2px 7px;border-radius:6px;font-weight:550}
.net-badge.b-1st{background:var(--accent-soft);color:var(--accent-ink)}
.net-badge.b-2nd{background:var(--surface-2);color:var(--muted)}
.net-badge.b-prior{background:var(--warn-soft);color:var(--warn)}
.net-conn-actions{font-size:12px;color:var(--muted)}
.net-empty{padding:80px 0;text-align:center;color:var(--muted)}
.net-empty code{font-family:var(--mono);font-size:12px;background:var(--surface-3);padding:2px 6px;border-radius:5px;color:var(--ink-2)}

/* ── Pipeline ── */
.pipeline-wrap{max-width:1000px;margin:0 auto;padding:28px 32px 64px;display:flex;flex-direction:column;gap:10px}
.pipeline-section{background:var(--surface);border-radius:var(--radius);box-shadow:var(--shadow-1),inset 0 0 0 1px var(--border);overflow:hidden}
.pipeline-section-header{display:flex;align-items:center;gap:10px;padding:13px 16px;cursor:pointer;user-select:none;transition:background-color 150ms ease}
.ps-icon-label{display:flex;align-items:center;gap:10px;flex:1;min-width:0}
.status-dot{width:8px;height:8px;border-radius:50%;flex-shrink:0;background:var(--c,var(--faint))}
.ps-name{font-size:14px;font-weight:620;letter-spacing:-0.01em;color:var(--ink)}
.ps-count{min-width:24px;text-align:center;padding:1px 8px;border-radius:6px;font-size:12px;font-weight:600}
.ps-chevron{display:grid;place-items:center;color:var(--faint);transition:transform 200ms var(--ease-out)}
.pipeline-section.collapsed .ps-chevron{transform:rotate(-90deg)}
.pipeline-section.collapsed .pipeline-section-body{display:none}
.pipeline-section-body{border-top:1px solid var(--surface-2)}
.pipeline-table{width:100%;border-collapse:collapse}
.pipeline-table td{padding:11px 16px;border-bottom:1px solid var(--surface-2);font-size:13.5px;color:var(--ink-2)}
.pipeline-table td:first-child{color:var(--ink)}
.pipeline-table td:first-child strong{font-weight:600}
.pipeline-table td:last-child{color:var(--muted);font-size:12.5px;text-align:right;white-space:nowrap}
.pipeline-table tr:last-child td{border-bottom:none}
.cold-row td{color:var(--faint)!important}
.muted-em{color:var(--faint)}
.cold-tag{display:inline-block;margin-left:6px;padding:0 6px;border-radius:5px;background:var(--info-soft);color:var(--info);font-size:11px;font-weight:600;line-height:18px}
.status-badge{display:inline-flex;align-items:center;gap:6px;padding:2px 8px;border-radius:6px;font-size:12px;font-weight:550;background:var(--b);color:var(--c)}
.empty-state{text-align:center;padding:72px 24px;color:var(--muted);font-size:14px}
.empty-state a{font-weight:550}

/* ── Back to top ── */
#back-to-top{position:fixed;right:28px;bottom:28px;width:40px;height:40px;border-radius:12px;background:var(--surface);color:var(--ink-2);display:grid;place-items:center;box-shadow:var(--shadow-2),inset 0 0 0 1px var(--border);opacity:0;visibility:hidden;transform:translateY(8px) scale(.96);transition:opacity 200ms var(--ease-out),transform 200ms var(--ease-out),visibility 0s linear 200ms;z-index:90}
#back-to-top.visible{opacity:1;visibility:visible;transform:none;transition:opacity 200ms var(--ease-out),transform 200ms var(--ease-out)}
#back-to-top:active{transform:scale(.95)}

/* ── Log drawer ── */
#log-drawer{position:fixed;bottom:0;left:0;right:0;height:340px;background:#0E1014;border-top:1px solid #23262C;transform:translateY(100%);transition:transform 320ms var(--ease-drawer);z-index:100;display:flex;flex-direction:column;box-shadow:0 -12px 40px rgba(0,0,0,.28)}
#log-drawer.open{transform:translateY(0)}
#log-drawer-header{display:flex;align-items:center;gap:10px;padding:10px 20px;border-bottom:1px solid #1D2026;flex-shrink:0}
#log-drawer-title{font-size:13px;font-weight:600;color:#E6E8EB;flex:1}
#log-drawer-status{font-size:12px;color:#8B93A1}
#log-drawer-close{width:28px;height:28px;border-radius:7px;color:#8B93A1;display:grid;place-items:center;transition:background-color 150ms ease,color 150ms ease}
#log-output{flex:1;overflow-y:auto;padding:12px 20px;font-family:var(--mono);font-size:12px;line-height:1.7;color:#C9CED6;word-break:break-word;white-space:pre-wrap}
#log-output .log-line-tool{color:#8AB4F8}
#log-output .log-line-done{color:#7EE2A8;font-weight:600}
#log-output .log-line-err{color:#F7A39B}
#log-progress{height:2px;background:#1D2026;flex-shrink:0;overflow:hidden}
#log-progress-bar{height:100%;background:var(--accent);width:0%;transition:width 600ms var(--ease-out)}
#log-progress-bar.indeterminate{animation:progress-slide 1.2s infinite linear;width:30%}
@keyframes progress-slide{0%{transform:translateX(-120%)}100%{transform:translateX(400%)}}

/* ── Analytics ── */
.analytics-wrap{max-width:1100px;margin:0 auto;padding:28px 32px 64px;display:flex;flex-direction:column;gap:14px}
.an-row{display:grid;grid-template-columns:repeat(4,1fr);gap:12px}
.an-row.two{grid-template-columns:repeat(2,1fr)}
.an-card,.an-section{background:var(--surface);border-radius:var(--radius);box-shadow:var(--shadow-1),inset 0 0 0 1px var(--border)}
.an-card{padding:16px 18px}
.an-card-label{font-size:12.5px;font-weight:500;color:var(--muted);margin-bottom:6px}
.an-card-value{font-size:28px;font-weight:650;letter-spacing:-0.025em;line-height:1.1;color:var(--ink)}
.an-card-sub{font-size:12px;color:var(--muted);margin-top:6px;line-height:1.45}
.an-section{padding:18px 20px}
.an-section h3{font-size:15px;font-weight:650;letter-spacing:-0.015em;color:var(--ink);margin-bottom:14px}
.funnel-bar{display:flex;align-items:center;gap:12px;margin:8px 0;font-size:13px}
.funnel-label{flex:0 0 200px;color:var(--ink-2)}
.funnel-track{flex:1;background:var(--surface-2);border-radius:5px;height:10px;overflow:hidden}
.funnel-fill{height:100%;border-radius:5px;background:var(--accent)}
.funnel-count{flex:0 0 72px;text-align:right;color:var(--ink);font-weight:600;font-size:12.5px}
.velocity-grid{display:grid;grid-template-columns:repeat(8,1fr);gap:10px;align-items:end;height:150px;margin-top:6px}
.velocity-col{display:flex;flex-direction:column;justify-content:flex-end;align-items:center;gap:6px;height:100%}
.velocity-bar{background:var(--accent);border-radius:5px 5px 2px 2px;width:100%;max-width:44px;min-height:2px;opacity:.9}
.velocity-label{font-size:11.5px;color:var(--faint)}
.velocity-value{font-size:12px;font-weight:600;color:var(--ink-2)}
.companies-table{width:100%;border-collapse:collapse;font-size:13.5px}
.companies-table th{text-align:left;padding:8px 10px;font-size:12px;font-weight:500;color:var(--muted);border-bottom:1px solid var(--border)}
.companies-table td{padding:10px;border-bottom:1px solid var(--surface-2);color:var(--ink-2)}
.companies-table td strong{color:var(--ink);font-weight:600}
.companies-table tr:last-child td{border-bottom:none}
.adv-pill,.rej-pill,.pen-pill{display:inline-block;min-width:22px;text-align:center;padding:1px 7px;border-radius:6px;font-size:12px;font-weight:600}
.adv-pill{background:var(--pos-soft);color:var(--pos)}
.rej-pill{background:var(--neg-soft);color:var(--neg)}
.pen-pill{background:var(--surface-2);color:var(--muted)}

/* ── JD side panel (enters and exits along the same edge) ── */
#jd-panel{position:fixed;top:0;right:0;height:100vh;height:100dvh;width:580px;max-width:92vw;background:var(--surface);box-shadow:var(--shadow-3);transform:translateX(100%);transition:transform 320ms var(--ease-drawer);z-index:150;display:flex;flex-direction:column}
#jd-panel.open{transform:translateX(0)}
#jd-overlay{position:fixed;inset:0;background:rgba(15,17,21,.32);opacity:0;pointer-events:none;transition:opacity 220ms ease;z-index:140}
#jd-overlay.open{opacity:1;pointer-events:auto}
#jd-header{padding:22px 24px 16px;flex-shrink:0;display:flex;align-items:flex-start;gap:12px;border-bottom:1px solid var(--surface-2)}
#jd-header h2{font-size:20px;font-weight:650;color:var(--ink);line-height:1.3;letter-spacing:-0.02em;margin-bottom:4px;padding-right:36px;text-wrap:balance}
#jd-header .jd-company{font-size:13.5px;font-weight:550;color:var(--ink-2);margin-bottom:10px}
#jd-header .jd-meta{display:flex;flex-wrap:wrap;gap:5px}
#jd-close{position:absolute;top:16px;right:16px;width:32px;height:32px;border-radius:9px;background:var(--surface-2);color:var(--ink-2);display:grid;place-items:center;transition:background-color 150ms ease,transform 160ms var(--ease-out)}
#jd-close:active{transform:scale(.94)}
#jd-score-row{margin:16px 24px 0;padding:12px 14px;background:var(--surface-2);border-radius:10px;display:flex;align-items:flex-start;gap:12px}
#jd-score-badge{padding:3px 9px;border-radius:7px;font-weight:650;font-size:13px;white-space:nowrap}
#jd-score-reason{font-size:13px;color:var(--ink-2);line-height:1.5}
#jd-body{flex:1;overflow-y:auto;padding:20px 24px}
#jd-body h4{font-size:12px;font-weight:600;color:var(--muted);margin-bottom:8px}
#jd-description{font-size:14px;line-height:1.65;color:var(--ink-2);white-space:pre-wrap;word-break:break-word}
#jd-description-empty{font-size:13px;color:var(--muted);padding:24px;text-align:center;background:var(--surface-2);border-radius:10px}
#jd-footer{padding:14px 24px;border-top:1px solid var(--surface-2);display:flex;gap:8px;flex-shrink:0;background:var(--surface)}
#jd-footer button,#jd-footer a{display:inline-flex;align-items:center;gap:6px;height:36px;padding:0 14px;border-radius:9px;font-size:13.5px;font-weight:550;transition:background-color 150ms ease,color 150ms ease,box-shadow 150ms ease,transform 160ms var(--ease-out)}
#jd-footer button:active,#jd-footer a:active{transform:scale(.97)}
.jd-btn-apply{background:var(--ink);color:#fff}
.jd-btn-view{color:var(--ink-2);box-shadow:inset 0 0 0 1px var(--border-strong)}
.jd-btn-dismiss{color:var(--neg);margin-left:auto}
.jd-also-on{font-size:12px;color:var(--muted);margin-top:8px}

/* ── Not-a-fit modal (centered; scales from center, not from a trigger) ── */
#nf-overlay{position:fixed;inset:0;background:rgba(15,17,21,.4);display:none;align-items:center;justify-content:center;z-index:200;-webkit-backdrop-filter:blur(4px);backdrop-filter:blur(4px)}
#nf-overlay.open{display:flex}
#nf-modal{background:var(--surface);border-radius:16px;padding:22px;max-width:460px;width:calc(100% - 32px);box-shadow:var(--shadow-3);animation:nf-pop 220ms var(--ease-out)}
@keyframes nf-pop{from{opacity:0;transform:scale(.96) translateY(6px)}to{opacity:1;transform:none}}
#nf-modal h3{font-size:17px;font-weight:650;letter-spacing:-0.018em;color:var(--ink);margin-bottom:2px}
#nf-modal .nf-job{font-size:13px;color:var(--muted);margin-bottom:16px}
#nf-modal label{font-size:12.5px;font-weight:600;color:var(--ink-2);margin-bottom:6px;display:block}
#nf-modal textarea{width:100%;padding:10px 12px;border:0;border-radius:10px;font:inherit;font-size:13.5px;line-height:1.5;resize:vertical;min-height:88px;outline:none;color:var(--ink);background:var(--surface-2);box-shadow:inset 0 0 0 1px var(--border);transition:box-shadow 150ms ease,background-color 150ms ease}
#nf-modal textarea:focus{background:var(--surface);box-shadow:inset 0 0 0 1px var(--accent),0 0 0 3px var(--accent-soft)}
#nf-modal textarea::placeholder{color:var(--faint)}
#nf-modal .nf-hint{font-size:12px;color:var(--muted);margin-top:8px}
#nf-modal .nf-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:18px}
#nf-modal button{height:34px;padding:0 14px;border-radius:9px;font-size:13px;font-weight:550;transition:background-color 150ms ease,color 150ms ease,transform 160ms var(--ease-out)}
#nf-modal button:active{transform:scale(.97)}
#nf-modal .nf-cancel,#nf-modal .nf-skip{color:var(--ink-2);box-shadow:inset 0 0 0 1px var(--border-strong)}
#nf-modal .nf-save{background:var(--ink);color:#fff}

/* ── Hover: only for real pointers, so taps on touch devices don't stick ── */
@media (hover:hover) and (pointer:fine){
  .run-btn:hover{color:var(--ink);box-shadow:var(--shadow-1),inset 0 0 0 1px var(--border-strong)}
  .tab:hover{color:var(--ink)}
  .stat-clickable:hover{box-shadow:var(--shadow-2),inset 0 0 0 1px var(--border-strong)}
  .stat-clickable:hover .stat-arrow{color:var(--ink-2);transform:translateX(2px)}
  .source-pill:not(.active):hover{color:var(--ink)}
  .search-input:hover:not(:focus),.filter-select:hover{box-shadow:inset 0 0 0 1px var(--border-strong)}
  .job-card:hover{box-shadow:var(--shadow-2),inset 0 0 0 1px var(--border-strong)}
  .job-card.is-applied:hover{box-shadow:var(--shadow-2),inset 0 0 0 1px var(--border-strong),inset 3px 0 0 var(--pos)}
  .dismiss-btn:hover{background:var(--surface-2);color:var(--ink-2)}
  .chip-conn:hover{background:#E0E7FD}
  .btn-applied:hover{background:var(--surface-2);color:var(--ink)}
  .btn-applied.active:hover{background:var(--pos-soft);color:var(--pos)}
  .btn-view:hover{background:#2A2F38}
  .pipeline-section-header:hover{background:var(--surface-2)}
  .pipeline-table tr:hover td{background:#FAFBFC}
  .net-conn-name a:hover{color:var(--accent)}
  #back-to-top:hover{color:var(--ink)}
  #log-drawer-close:hover{background:#1D2026;color:#E6E8EB}
  #jd-close:hover{background:var(--surface-3)}
  .jd-btn-apply:hover{background:#2A2F38}
  .jd-btn-view:hover{background:var(--surface-2)}
  .jd-btn-dismiss:hover{background:var(--neg-soft)}
  #nf-modal .nf-cancel:hover,#nf-modal .nf-skip:hover{background:var(--surface-2)}
  #nf-modal .nf-save:hover{background:#2A2F38}
}

/* ── Accessibility preferences ── */
@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{transition-duration:120ms!important;animation-duration:1ms!important;animation-iteration-count:1!important}
  #jd-panel,#log-drawer{transition:opacity 160ms ease!important;transform:none!important;opacity:0;pointer-events:none}
  #jd-panel.open,#log-drawer.open{opacity:1;pointer-events:auto}
  .run-btn.running::before{animation:spin 1.4s linear infinite!important;animation-iteration-count:infinite!important}
  .btn-applied:active,.btn-view:active,.run-btn:active,.source-pill:active,.stat-clickable:active{transform:none}
}
@media (prefers-reduced-transparency:reduce){
  .app-header{background:var(--bg);-webkit-backdrop-filter:none;backdrop-filter:none}
  #nf-overlay{-webkit-backdrop-filter:none;backdrop-filter:none;background:rgba(15,17,21,.55)}
}
@media (prefers-contrast:more){
  :root{--border:#B8BFC8;--border-strong:#8C95A1;--muted:#4B525C;--faint:#6A717D}
}

/* ── Narrow screens ── */
@media (max-width:720px){
  .wrap{padding:0 16px}
  .grid{padding-left:16px;padding-right:16px;grid-template-columns:minmax(0,1fr)}
  .card-footer{flex-wrap:wrap}
  .network-wrap,.pipeline-wrap,.analytics-wrap{padding-left:16px;padding-right:16px}
  .an-row{grid-template-columns:repeat(2,1fr)}
  .toolbar-end{margin-left:0}
  .search-field{max-width:none}
  .source-pills{overflow-x:auto;max-width:100%}
  .funnel-label{flex-basis:120px}
}
</style>
</head>
<body>

<!-- Not-a-fit feedback modal -->
<div id="nf-overlay" onclick="if(event.target===this)closeNfModal()">
  <div id="nf-modal">
    <h3>Why isn't this a fit?</h3>
    <div class="nf-job" id="nf-job-label"></div>
    <label for="nf-reason">Feedback (optional)</label>
    <textarea id="nf-reason" placeholder="e.g. wrong industry, too junior, too operational, location not viable…"></textarea>
    <div class="nf-hint">Your feedback is included in future scoring runs to refine which roles get suggested.</div>
    <div class="nf-actions">
      <button class="nf-cancel" onclick="closeNfModal()">Cancel</button>
      <button class="nf-skip" onclick="submitNfModal(true)">Skip & Dismiss</button>
      <button class="nf-save" onclick="submitNfModal(false)">Save & Dismiss</button>
    </div>
  </div>
</div>

<!-- Back to top -->
<button id="back-to-top" onclick="scrollToTop()" aria-label="Back to top" title="Back to top">${ICON.up}</button>

<!-- Log drawer -->
<div id="log-drawer">
  <div id="log-progress"><div id="log-progress-bar" class="indeterminate" style="display:none"></div></div>
  <div id="log-drawer-header">
    <span id="log-drawer-title">↻ Running /job-hunt…</span>
    <span id="log-drawer-status"></span>
    <button id="log-drawer-close" onclick="closeLogDrawer()" title="Close" aria-label="Close">${ICON.close}</button>
  </div>
  <div id="log-output"></div>
</div>

<!-- Header -->
<header class="app-header">
  <div class="wrap header-row">
    <div class="brand">
      <div class="brand-mark" aria-hidden="true">${esc(CANDIDATE_FIRST_NAME === 'My' ? 'J' : CANDIDATE_FIRST_NAME.charAt(0))}</div>
      <div>
        <h1>Job search</h1>
        ${lastUpdated ? `<div class="updated">Updated ${lastUpdated}</div>` : ''}
      </div>
    </div>
    <button class="run-btn" onclick="runAgent(this)" title="Fetch new jobs now">${ICON.refresh}<span>Refresh</span></button>
  </div>
  <nav class="wrap tabs" aria-label="Sections">
    <button class="tab active" onclick="showTab('roles',this)" data-tab="roles">Open roles <span class="tab-count">${total}</span></button>
    <button class="tab" onclick="showTab('pipeline',this)" data-tab="pipeline">Pipeline <span class="tab-count">${applications.length}</span></button>
    <button class="tab" onclick="showTab('network',this)" data-tab="network">Network <span class="tab-count">${connGroups.reduce((a,g)=>a+(g.total||0),0)}</span></button>
    <button class="tab" onclick="showTab('analytics',this)" data-tab="analytics">Analytics</button>
    <button class="tab" onclick="showTab('applied',this)" data-tab="applied">Applied <span class="tab-count">${appliedJobs.length}</span></button>
    <button class="tab" onclick="showTab('notfit',this)" data-tab="notfit">Not a fit <span class="tab-count">${notFitJobs.length}</span></button>
  </nav>
</header>

<!-- Open Roles -->
<div id="tab-roles" class="tab-panel active">
  <div class="wrap">
    <div class="stats">
      <div class="stat"><div class="stat-value">${total}</div><div class="stat-label">Open roles</div></div>
      <div class="stat"><div class="stat-value">${countToday}</div><div class="stat-label">New today</div></div>
      <button class="stat stat-clickable" onclick="setScoreFilter('9')" title="Show 9–10 only"><div class="stat-value tier-9">${count9}</div><div class="stat-label">Scored 9–10 <span class="stat-arrow">→</span></div></button>
      <button class="stat stat-clickable" onclick="setScoreFilter('7')" title="Show 7–8 only"><div class="stat-value tier-7">${count7}</div><div class="stat-label">Scored 7–8 <span class="stat-arrow">→</span></div></button>
      <div class="stat"><div class="stat-value">${avgScore}</div><div class="stat-label">Average score</div></div>
    </div>
    <div class="toolbar">
      <label class="search-field">${ICON.search}<input class="search-input" type="search" placeholder="Search roles, companies, locations" oninput="applyFilters()" aria-label="Search"></label>
      <div class="source-pills" role="group" aria-label="Source">
        <button class="source-pill active" onclick="filterSource('all',this)">All <span class="pill-n">${total}</span></button>
        ${[['linkedin', 'LinkedIn', countLinkedIn], ['greenhouse', 'Greenhouse', countGreenhouse], ['ashby', 'Ashby', countAshby], ['lever', 'Lever', countLever], ['newsletter', 'Newsletters', countNewsletters]]
          .filter(([, , n]) => n > 0)
          .map(([key, label, n]) => `<button class="source-pill" onclick="filterSource('${key}',this)">${label} <span class="pill-n">${n}</span></button>`).join('')}
      </div>
      <div class="toolbar-end">
        <select class="filter-select" onchange="applyFilters()" id="sort-select" aria-label="Sort">
          <option value="score">Highest score</option>
          <option value="newest">Newest</option>
        </select>
        <select class="filter-select" onchange="applyFilters()" id="score-select" aria-label="Score">
          <option value="all" selected>All scores</option>
          <option value="9">9–10</option>
          <option value="7">7–8</option>
          <option value="5">5–6</option>
          <option value="1">1–4</option>
        </select>
        <select class="filter-select" onchange="applyFilters()" id="loc-select" aria-label="Location">
          <option value="all">All locations</option>
          <option value="los angeles">Los Angeles</option>
          <option value="san francisco">San Francisco</option>
          <option value="remote">Remote</option>
          <option value="new york">New York</option>
        </select>
        <span class="showing" id="showing-count">Showing ${total}</span>
      </div>
    </div>
  </div>
  <!-- Grid -->
  <div class="grid" id="jobs-grid">
    ${jobCards}
    <div id="empty-state" class="empty-state" style="display:none;grid-column:1/-1">No roles match these filters. <a href="#" onclick="resetFilters();return false;">Clear filters</a></div>
  </div>
</div>

<!-- Pipeline -->
<div id="tab-pipeline" class="tab-panel">
  <div class="pipeline-wrap">
    ${applications.length === 0
      ? '<div class="empty-state">No pipeline data. Run /job-hunt to scan Gmail for application emails.</div>'
      : pipelineSections}
  </div>
</div>

<!-- Network -->
<div id="tab-network" class="tab-panel">
  <div class="network-wrap">
    <div class="net-toolbar">
      <input id="net-search" class="net-search" type="text" placeholder="Filter by company or name…" oninput="applyNetworkFilter()">
      <span class="net-legend">👥 1st-degree · 🎯 2nd-degree via a priority prior employer</span>
    </div>
    ${connGroups.length === 0 ? `
      <div class="net-empty">
        <div style="font-size:48px;margin-bottom:16px">👥</div>
        <div style="font-size:17px;font-weight:650;letter-spacing:-0.015em;color:var(--ink);margin-bottom:8px">No connections scanned yet</div>
        <div style="font-size:13.5px;color:var(--muted);max-width:520px;margin:0 auto;line-height:1.7">
          Run <code>node scripts/connections-queue.js --from-pipeline-active</code><br>
          to build a work queue, then drive LinkedIn through Chrome MCP and<br>
          pipe results to <code>node scripts/store-connections.js connections</code>.
        </div>
      </div>
    ` : connGroups.map(g => {
      const conns = connByCompany[g.company] || [];
      return `
      <div class="net-company" data-company="${esc(g.company)}">
        <div class="net-company-header">
          <div class="net-company-name">${esc(g.company)}</div>
          <div class="net-company-meta">
            ${g.first_degree > 0 ? `<span class="net-badge b-1st">👥 ${g.first_degree} 1st</span>` : ''}
            ${g.second_priority > 0 ? `<span class="net-badge b-prior">🎯 ${g.second_priority} ex-priority</span>` : ''}
            ${g.second_total > g.second_priority ? `<span class="net-badge b-2nd">${g.second_total - g.second_priority} 2nd</span>` : ''}
            <span style="margin-left:6px">Scanned ${fmtDate(g.last_scanned_at)}</span>
          </div>
        </div>
        ${conns.map(c => `
        <div class="net-conn-row" data-name="${esc((c.name || '').toLowerCase())}">
          <div>
            <div class="net-conn-name">${c.profile_url ? `<a href="${esc(c.profile_url)}" target="_blank" rel="noopener noreferrer">${esc(c.name)} ↗</a>` : esc(c.name)}</div>
            <div class="net-conn-headline">${esc(c.headline || '—')}</div>
          </div>
          <div class="net-conn-badges">
            ${c.degree === 1 ? '<span class="net-badge b-1st">1st</span>' : '<span class="net-badge b-2nd">2nd</span>'}
            ${c.is_priority_prior_employer ? '<span class="net-badge b-prior">ex-priority</span>' : ''}
          </div>
          <div class="net-conn-actions">
            ${c.outreach_status && c.outreach_status !== 'none' ? `<span style="font-weight:500">${c.outreach_status}</span>` : ''}
          </div>
        </div>`).join('')}
      </div>`;
    }).join('')}
  </div>
</div>

<!-- Analytics -->
<div id="tab-analytics" class="tab-panel">
  ${analytics ? `
  <div class="analytics-wrap">
    <div class="an-row">
      <div class="an-card">
        <div class="an-card-label">Total applications</div>
        <div class="an-card-value">${analytics.total}</div>
        <div class="an-card-sub">${analytics.activeCount} active · ${analytics.rejections} rejected</div>
      </div>
      <div class="an-card">
        <div class="an-card-label">Recruiter / 1st interview</div>
        <div class="an-card-value">${analytics.initialInterviews}</div>
        <div class="an-card-sub">${analytics.total > 0 ? Math.round((analytics.initialInterviews / analytics.total) * 100) : 0}% of applications · recruiter screens &amp; first interviews</div>
      </div>
      <div class="an-card">
        <div class="an-card-label">Later-round interviews</div>
        <div class="an-card-value">${analytics.laterInterviews}</div>
        <div class="an-card-sub">${analytics.total > 0 ? Math.round((analytics.laterInterviews / analytics.total) * 100) : 0}% of applications · panels, take-homes &amp; follow-ups</div>
      </div>
      <div class="an-card">
        <div class="an-card-label">Offers</div>
        <div class="an-card-value">${analytics.offerCount}</div>
        <div class="an-card-sub">${analytics.initialInterviews > 0 ? Math.round((analytics.offerCount / analytics.initialInterviews) * 100) : 0}% close rate from 1st interview</div>
      </div>
    </div>

    <div class="an-section">
      <h3>Conversion funnel</h3>
      ${(() => {
        const order = [
          ['applied', 'Applied'],
          ['application_viewed', 'Viewed by recruiter'],
          ['recruiter_outreach', 'Recruiter outreach'],
          ['interview_scheduled', 'Interview scheduled'],
          ['take_home_submitted', 'Take-home submitted'],
          ['interview_follow_up', 'Interview follow-up'],
          ['offer', 'Offer'],
        ];
        const max = analytics.funnel['applied'] || 1;
        return order.map(([k, label]) => {
          const n = analytics.funnel[k] || 0;
          const pct = (n / max) * 100;
          const conv = max > 0 ? ((n / max) * 100).toFixed(0) : 0;
          return `<div class="funnel-bar">
            <span class="funnel-label">${label}</span>
            <div class="funnel-track"><div class="funnel-fill" style="width:${pct}%"></div></div>
            <span class="funnel-count">${n} · ${conv}%</span>
          </div>`;
        }).join('');
      })()}
    </div>

    <div class="an-section">
      <h3>Application velocity · last 8 weeks</h3>
      <div class="velocity-grid">
        ${(() => {
          const max = Math.max(1, ...analytics.velocityWeeks.map(w => w.count));
          return analytics.velocityWeeks.map(w => {
            const h = (w.count / max) * 100;
            return `<div class="velocity-col">
              <span class="velocity-value">${w.count || ''}</span>
              <div class="velocity-bar" style="height:${h}%"></div>
              <span class="velocity-label">${w.label}</span>
            </div>`;
          }).join('');
        })()}
      </div>
    </div>

    <div class="an-section">
      <h3>Top companies by applications</h3>
      <table class="companies-table">
        <thead><tr><th>Company</th><th>Total</th><th>Advanced</th><th>Pending</th><th>Rejected</th></tr></thead>
        <tbody>
          ${analytics.topCompanies.map(c => `<tr>
            <td><strong>${esc(c.company)}</strong></td>
            <td>${c.total}</td>
            <td>${c.advanced ? `<span class="adv-pill">${c.advanced}</span>` : '—'}</td>
            <td>${c.pending ? `<span class="pen-pill">${c.pending}</span>` : '—'}</td>
            <td>${c.rejected ? `<span class="rej-pill">${c.rejected}</span>` : '—'}</td>
          </tr>`).join('')}
        </tbody>
      </table>
    </div>
  </div>
  ` : '<div class="empty-state">No application data yet. Run the agent to scan Gmail.</div>'}
</div>

<!-- JD preview side panel -->
<div id="jd-overlay" onclick="closeJdPanel()"></div>
<div id="jd-panel" role="dialog" aria-modal="true">
  <div id="jd-header" style="position:relative">
    <div style="flex:1">
      <h2 id="jd-title">—</h2>
      <div class="jd-company" id="jd-company">—</div>
      <div class="jd-meta" id="jd-meta"></div>
      <div class="jd-also-on" id="jd-also-on"></div>
    </div>
    <button id="jd-close" onclick="closeJdPanel()" aria-label="Close">${ICON.close}</button>
  </div>
  <div id="jd-score-row" style="display:none">
    <div id="jd-score-badge"></div>
    <div id="jd-score-reason"></div>
  </div>
  <div id="jd-body">
    <h4>Description</h4>
    <div id="jd-description"></div>
  </div>
  <div id="jd-footer">
    <a id="jd-btn-apply" class="jd-btn-apply" href="#" target="_blank" rel="noopener">Apply ${ICON.external}</a>
    <button class="jd-btn-view" onclick="markAppliedFromPanel()">Mark applied</button>
    <button class="jd-btn-dismiss" onclick="dismissFromPanel()">Not a fit</button>
  </div>
</div>

<!-- Applied -->
<div id="tab-applied" class="tab-panel">
  <div class="grid">${appliedCards}</div>
</div>

<!-- Not a Fit -->
<div id="tab-notfit" class="tab-panel">
  <div class="grid">${notFitCards}</div>
</div>

<script>
let activeSource = 'all';

// ── Init: run default filters on load ────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => applyFilters());

// ── Back-to-top button ───────────────────────────────────────────────────────
function scrollToTop() {
  window.scrollTo({ top: 0, behavior: 'smooth' });
}
window.addEventListener('scroll', () => {
  document.body.classList.toggle('scrolled', window.scrollY > 2);
  const btn = document.getElementById('back-to-top');
  if (!btn) return;
  if (window.scrollY > 400) btn.classList.add('visible');
  else btn.classList.remove('visible');
}, { passive: true });

// ── Tabs ─────────────────────────────────────────────────────────────────────
function showTab(name, el) {
  document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
  document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
  document.getElementById('tab-' + name).classList.add('active');
  (el || document.querySelector('.tab[data-tab="' + name + '"]'))?.classList.add('active');
}

// ── Network tab filter ───────────────────────────────────────────────────────
function applyNetworkFilter() {
  const q = (document.getElementById('net-search')?.value || '').toLowerCase().trim();
  document.querySelectorAll('.net-company').forEach(group => {
    const company = (group.dataset.company || '').toLowerCase();
    const rows = group.querySelectorAll('.net-conn-row');
    let visibleRows = 0;
    rows.forEach(r => {
      const name = r.dataset.name || '';
      const match = !q || company.includes(q) || name.includes(q);
      r.style.display = match ? '' : 'none';
      if (match) visibleRows++;
    });
    // Hide the whole company group if no rows match and the company name doesn't match either
    group.style.display = (!q || visibleRows > 0 || company.includes(q)) ? '' : 'none';
  });
}
function setNetworkFilter(companyName) {
  const el = document.getElementById('net-search');
  if (el) { el.value = companyName; applyNetworkFilter(); el.focus(); }
}

// ── Source filter ─────────────────────────────────────────────────────────────
function filterSource(src, btn) {
  activeSource = src;
  document.querySelectorAll('.source-pill').forEach(b => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  applyFilters();
}

// ── Score filter (from stat bar click) ───────────────────────────────────────
function setScoreFilter(val) {
  document.getElementById('score-select').value = val;
  applyFilters();
}

// ── Reset all filters ─────────────────────────────────────────────────────────
function resetFilters() {
  document.querySelector('.search-input').value = '';
  document.getElementById('score-select').value = 'all';
  document.getElementById('loc-select').value = 'all';
  document.getElementById('sort-select').value = 'score';
  activeSource = 'all';
  document.querySelectorAll('.source-pill').forEach((b, i) => b.classList.toggle('active', i === 0));
  applyFilters();
}

// ── Main filter + sort ────────────────────────────────────────────────────────
const LOC_PATTERNS = {
  'los angeles':   /\\b(la|los angeles|santa monica|culver city|playa vista|venice|marina del rey|el segundo|hollywood|west hollywood|burbank|glendale|pasadena|beverly hills|long beach|calabasas|torrance)\\b/,
  'san francisco': /\\b(sf|san francisco|bay area|oakland|berkeley|emeryville|palo alto|menlo park|mountain view|sunnyvale|san jose|santa clara|san mateo|san bruno|redwood city|foster city|cupertino|burlingame)\\b/,
  'new york':      /\\b(nyc|new york|brooklyn|manhattan)\\b/,
  'remote':        /remote/,
};

function applyFilters() {
  const q        = document.querySelector('.search-input').value.toLowerCase();
  const scoreMin = document.getElementById('score-select').value;
  const loc      = document.getElementById('loc-select').value;
  const sortBy   = document.getElementById('sort-select').value;

  const grid  = document.getElementById('jobs-grid');
  const cards = Array.from(grid.querySelectorAll('.job-card'));
  const empty = document.getElementById('empty-state');

  let shown = 0;
  cards.forEach(card => {
    const score = Number(card.dataset.score);
    const src   = card.dataset.source;
    const text  = card.innerText.toLowerCase();
    let ok = true;
    if (activeSource !== 'all') {
      if (activeSource === 'newsletter') {
        // The Newsletters pill is a union of all curated-newsletter sources.
        if (src !== 'alirohde' && src !== 'aioperators') ok = false;
      } else if (src !== activeSource) {
        ok = false;
      }
    }
    if (q && !text.includes(q)) ok = false;
    if (scoreMin !== 'all') {
      const min = Number(scoreMin);
      const max = min <= 1 ? 4 : min + 1;
      if (score < min || score > max) ok = false;
    }
    // Locations render abbreviated ("LA", "SF"), so match each metro by its abbreviation and its cities.
    if (loc !== 'all') {
      const re = LOC_PATTERNS[loc];
      const where = card.dataset.loc || text;
      if (re ? !re.test(where) : !where.includes(loc)) ok = false;
    }
    card.style.display = ok ? '' : 'none';
    if (ok) shown++;
  });

  // Sort visible cards. Both modes use the other field as a secondary
  // tiebreaker — sorting by Newest with score as the tiebreaker keeps
  // same-day picks ordered by quality.
  const sorted = [...cards].sort((a, b) => {
    if (sortBy === 'newest') {
      const dateCmp = (b.dataset.date || '').localeCompare(a.dataset.date || '');
      if (dateCmp !== 0) return dateCmp;
      return Number(b.dataset.score) - Number(a.dataset.score);
    }
    const diff = Number(b.dataset.score) - Number(a.dataset.score);
    return diff !== 0 ? diff : (b.dataset.date || '').localeCompare(a.dataset.date || '');
  });
  sorted.forEach(card => grid.appendChild(card));

  document.getElementById('showing-count').textContent = 'Showing ' + shown;
  if (empty) empty.style.display = shown === 0 ? '' : 'none';
}

// ── Job actions ───────────────────────────────────────────────────────────────
let _nfPendingId = null;

function markNotFit(id) {
  _nfPendingId = id;
  const card = document.querySelector('[data-id="' + id + '"]');
  const title = card?.querySelector('.card-title')?.textContent || '';
  const company = card?.querySelector('.card-company')?.textContent || '';
  document.getElementById('nf-job-label').textContent = (title && company) ? (title + ' — ' + company) : '';
  document.getElementById('nf-reason').value = '';
  document.getElementById('nf-overlay').classList.add('open');
  setTimeout(() => document.getElementById('nf-reason').focus(), 50);
}

function closeNfModal() {
  document.getElementById('nf-overlay').classList.remove('open');
  _nfPendingId = null;
}

function submitNfModal(skip) {
  const id = _nfPendingId;
  if (!id) return closeNfModal();
  const reason = skip ? '' : document.getElementById('nf-reason').value.trim();
  fetch('/api/jobs/' + id + '/notfit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reason }),
  }).then(() => {
    closeNfModal();
    const card = document.querySelector('[data-id="' + id + '"]');
    if (card) { card.style.transition = 'opacity 200ms'; card.style.opacity = '0'; setTimeout(() => { card.remove(); applyFilters(); }, 200); }
  });
}

// Escape key + Cmd/Ctrl-Enter to submit
document.addEventListener('keydown', e => {
  if (document.getElementById('nf-overlay').classList.contains('open')) {
    if (e.key === 'Escape') closeNfModal();
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') submitNfModal(false);
    return;
  }
  if (document.getElementById('jd-panel').classList.contains('open')) {
    if (e.key === 'Escape') closeJdPanel();
  }
});

// ── JD preview panel ─────────────────────────────────────────────────────────
let _jdCurrentId = null;

const SOURCE_LABELS = { greenhouse: 'Greenhouse', lever: 'Lever', linkedin: 'LinkedIn', serpapi: 'Google', ashby: 'Ashby', alirohde: 'Newsletters', aioperators: 'Newsletters' };

async function openJdPanel(ev, id) {
  if (ev?.target?.closest('button, a')) return; // ignore clicks on buttons/links inside card
  _jdCurrentId = id;
  document.getElementById('jd-overlay').classList.add('open');
  document.getElementById('jd-panel').classList.add('open');
  document.getElementById('jd-title').textContent = 'Loading…';
  document.getElementById('jd-company').textContent = '';
  document.getElementById('jd-meta').innerHTML = '';
  document.getElementById('jd-also-on').textContent = '';
  document.getElementById('jd-description').textContent = '';
  document.getElementById('jd-score-row').style.display = 'none';

  try {
    const res = await fetch('/api/jobs/' + id);
    if (!res.ok) throw new Error('fetch failed');
    const job = await res.json();
    document.getElementById('jd-title').textContent = job.title || '—';
    document.getElementById('jd-company').textContent = job.company || '—';

    const meta = [];
    if (job.location) meta.push('<span class="chip chip-loc">' + escapeHtml(job.location) + '</span>');
    if (job.source)   meta.push('<span class="chip chip-src chip-' + job.source + '">' + (SOURCE_LABELS[job.source] || job.source) + '</span>');
    if (job.salary)   meta.push('<span class="chip chip-salary">' + escapeHtml(job.salary) + '</span>');
    if (job.years_experience) meta.push('<span class="chip chip-yoe">' + escapeHtml(job.years_experience) + '</span>');
    document.getElementById('jd-meta').innerHTML = meta.join('');

    if (job.aliases && job.aliases.length) {
      document.getElementById('jd-also-on').textContent = 'Also seen on: ' + job.aliases.map(a => SOURCE_LABELS[a.source] || a.source).join(', ');
    }

    if (job.score != null) {
      const badge = document.getElementById('jd-score-badge');
      badge.textContent = job.score + '/10';
      badge.style.background = scoreBg(job.score);
      badge.style.color = scoreColor(job.score);
      document.getElementById('jd-score-reason').textContent = job.score_reason || '';
      document.getElementById('jd-score-row').style.display = 'flex';
    }

    const desc = (job.description || '').trim();
    if (desc) {
      document.getElementById('jd-description').textContent = desc;
    } else {
      document.getElementById('jd-description').innerHTML = '<div id="jd-description-empty">No description stored for this job. (LinkedIn jobs without enrichment, or older entries.) Click "Apply" to read on the source site.</div>';
    }

    const applyBtn = document.getElementById('jd-btn-apply');
    const url = job.external_url || job.url || '#';
    applyBtn.href = url;
    applyBtn.style.display = url === '#' ? 'none' : '';
  } catch {
    document.getElementById('jd-title').textContent = 'Error loading job';
  }
}

function closeJdPanel() {
  document.getElementById('jd-overlay').classList.remove('open');
  document.getElementById('jd-panel').classList.remove('open');
  _jdCurrentId = null;
}

function markAppliedFromPanel() {
  if (!_jdCurrentId) return;
  fetch('/api/jobs/' + _jdCurrentId + '/applied', { method: 'POST' }).then(r => {
    if (!r.ok) return;
    const card = document.querySelector('[data-id="' + _jdCurrentId + '"]');
    if (card) card.remove();
    closeJdPanel();
    applyFilters();
  });
}

function dismissFromPanel() {
  if (!_jdCurrentId) return;
  const id = _jdCurrentId;
  closeJdPanel();
  // Reuse the existing not-a-fit modal flow
  markNotFit(id);
}

function escapeHtml(s) {
  return (s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function scoreColor(s) {
  if (s == null) return '#6A717D';
  if (s >= 9) return '#0E6B3F';
  if (s >= 7) return '#1D5FA8';
  if (s >= 5) return '#8A5A00';
  return '#6A717D';
}
function scoreBg(s) {
  if (s == null) return '#F0F2F5';
  if (s >= 9) return '#E5F5EC';
  if (s >= 7) return '#E7F0FB';
  if (s >= 5) return '#FCF3DA';
  return '#F0F2F5';
}

function restoreJob(id) {
  fetch('/api/jobs/' + id + '/restore', { method: 'POST' }).then(() => location.reload());
}

function toggleApplied(btn, id) {
  fetch('/api/jobs/' + id + '/applied', { method: 'POST' }).then(r => {
    if (!r.ok) return;
    const card = btn.closest('.job-card');
    if (card) {
      card.style.transition = 'opacity 220ms, transform 220ms';
      card.style.opacity = '0';
      card.style.transform = 'translateY(-6px)';
      setTimeout(() => { card.remove(); applyFilters(); updateTabCounts(); }, 220);
    }
  });
}

function updateTabCounts() {
  // Decrement Open Roles count, increment Applied count
  const tabs = document.querySelectorAll('.tabs .tab');
  if (tabs[0]) {
    const c = tabs[0].querySelector('.tab-count');
    if (c) c.textContent = Math.max(0, Number(c.textContent) - 1);
  }
  if (tabs[2]) {
    const c = tabs[2].querySelector('.tab-count');
    if (c) c.textContent = Number(c.textContent) + 1;
  }
}

// ── Log drawer ────────────────────────────────────────────────────────────────
let _runEs = null;

function openLogDrawer() {
  document.getElementById('log-drawer').classList.add('open');
  document.getElementById('log-output').innerHTML = '';
  document.getElementById('log-drawer-status').textContent = '';
  document.getElementById('log-drawer-title').textContent = '↻ Running /job-hunt…';
  const bar = document.getElementById('log-progress-bar');
  bar.style.display = 'block';
  bar.style.width = '0%';
  bar.classList.add('indeterminate');
}

function closeLogDrawer() {
  document.getElementById('log-drawer').classList.remove('open');
  if (_runEs) { _runEs.close(); _runEs = null; }
}

function appendLog(text, cls) {
  const out = document.getElementById('log-output');
  const div = document.createElement('div');
  if (cls) div.className = cls;
  div.textContent = text;
  out.appendChild(div);
  out.scrollTop = out.scrollHeight;
}

// ── Run agent ─────────────────────────────────────────────────────────────────
function runAgent(btn) {
  if (btn.classList.contains('running')) return;
  btn.classList.add('running');
  btn.textContent = '↻ Running…';
  openLogDrawer();

  if (_runEs) { _runEs.close(); }
  _runEs = new EventSource('/api/run-stream');

  _runEs.onmessage = (e) => {
    try {
      const msg = JSON.parse(e.data);
      if (msg.type === 'log') {
        const text = msg.text.trimEnd();
        if (!text) return;
        const cls = /tool_use|tool_result|bash|mcp/i.test(text) ? 'log-line-tool'
                  : /error|failed|exception/i.test(text) ? 'log-line-err'
                  : null;
        appendLog(text, cls);
      } else if (msg.type === 'auth_error') {
        document.getElementById('log-output').innerHTML = '';
        appendLog('⚠  Claude CLI is not authenticated.', 'log-line-err');
        appendLog('', null);
        appendLog('The dashboard runs claude in the background, but it needs', null);
        appendLog('to be logged in separately from the Claude Desktop app.', null);
        appendLog('', null);
        appendLog('One-time fix — open Terminal and run:', null);
        appendLog('', null);
        appendLog('    claude login', 'log-line-tool');
        appendLog('', null);
        appendLog('Follow the browser prompt, then click Refresh again.', null);
      } else if (msg.type === 'done') {
        const bar = document.getElementById('log-progress-bar');
        bar.classList.remove('indeterminate');
        bar.style.width = '100%';
        const ok = msg.code === 0;
        document.getElementById('log-drawer-title').textContent = ok ? '✓ Run complete' : '⚠ Run finished with errors';
        const status = document.getElementById('log-drawer-status');
        if (ok) {
          appendLog('─── Done. Reloading dashboard in 4s… ───', 'log-line-done');
          status.textContent = 'Reloading…';
          setTimeout(() => location.reload(), 4000);
        } else {
          status.textContent = 'Check log for errors';
        }
        btn.textContent = ok ? '✓ Done' : '⚠ Error';
        btn.classList.remove('running');
        setTimeout(() => { btn.textContent = '↻ Refresh'; }, 5000);
        _runEs.close(); _runEs = null;
      } else if (msg.type === 'busy') {
        appendLog('A run is already in progress.', 'log-line-err');
        btn.classList.remove('running'); btn.textContent = '↻ Refresh';
        _runEs.close(); _runEs = null;
      }
    } catch {}
  };

  _runEs.onerror = () => {
    appendLog('Connection lost.', 'log-line-err');
    btn.classList.remove('running'); btn.textContent = '↻ Refresh';
    if (_runEs) { _runEs.close(); _runEs = null; }
  };
}

// ── Pipeline collapse ─────────────────────────────────────────────────────────
function toggleSection(header) {
  header.closest('.pipeline-section').classList.toggle('collapsed');
}
</script>
</body>
</html>`;
}

// ─── HTTP server ──────────────────────────────────────────────────────────────

// Same-origin guard: even though we bind to 127.0.0.1, browsers will happily
// send cross-origin POST/SSE requests from any tab the user has open. A
// malicious page on evil.com could trigger /api/run-stream (which spawns
// Claude Code with bypassPermissions) just by including an EventSource. We
// reject state-changing requests unless the Origin or Referer header points
// back at the dashboard. Cross-origin GET-only HTML loads are still fine
// (they don't carry an Origin header).
function isSameOriginRequest(req) {
  const allowed = [`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`];
  const origin  = req.headers['origin'];
  const referer = req.headers['referer'];
  if (origin)  return allowed.includes(origin);
  if (referer) return allowed.some(a => referer.startsWith(a + '/') || referer === a);
  return false;
}

const server = http.createServer((req, res) => {
  const url  = new URL(req.url, `http://localhost:${PORT}`);
  const path = url.pathname;

  // State-changing endpoints + the privileged SSE run-stream require same-origin.
  const isStateChanging = req.method !== 'GET' && req.method !== 'HEAD';
  const isPrivilegedSse = req.method === 'GET' && path === '/api/run-stream';
  if (isStateChanging || isPrivilegedSse) {
    if (!isSameOriginRequest(req)) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('Forbidden: cross-origin request blocked');
      return;
    }
  }

  if (req.method === 'POST' && /^\/api\/jobs\/(\d+)\/(notfit|restore|applied|unapplied)$/.test(path)) {
    const [, id, action] = path.match(/^\/api\/jobs\/(\d+)\/(notfit|restore|applied|unapplied)$/);
    const statusMap = { notfit: 'not_fit', restore: 'active', applied: 'applied', unapplied: 'active' };

    // Read optional JSON body for not_fit reason
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 4000) req.destroy(); });
    req.on('end', () => {
      let reason = null;
      if (body) {
        try { reason = (JSON.parse(body).reason || '').toString().trim().slice(0, 1000) || null; } catch {}
      }
      updateJobStatus(Number(id), statusMap[action], reason);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
    return;
  }

  if (req.method === 'GET' && path === '/api/run-stream') {
    if (activeRun) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive' });
      res.write(`data: ${JSON.stringify({ type: 'busy' })}\n\n`);
      res.end();
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
    });

    const stripAnsi = s => s.replace(/\x1B\[[0-9;]*[mGKHFJA-Z]/g, '').replace(/\x1B\][^\x07]*\x07/g, '').replace(/\r/g, '');
    const send = (type, extra = {}) => {
      try { res.write(`data: ${JSON.stringify({ type, ...extra })}\n\n`); } catch {}
    };

    import('node:child_process').then(({ spawn }) => {
      // Read the scheduled-task SKILL.md as the prompt so skills don't need to be packaged
      let prompt = 'Run the full job hunt pipeline: scrape Greenhouse and Lever for new jobs, check LinkedIn for new roles, score any unscored jobs, and scan Gmail for application updates. Then provide a summary.';
      try {
        let raw = readFileSync(resolve(__dirname, '..', '.claude', 'scheduled-task', 'SKILL.md'), 'utf8');
        // Strip YAML front matter (--- ... ---)
        if (raw.startsWith('---')) {
          const end = raw.indexOf('\n---', 3);
          if (end !== -1) raw = raw.slice(end + 4).trim();
        }
        if (raw.length > 50) prompt = raw;
      } catch {}

      const proc = spawn(CLAUDE_BIN, [
        '-p', prompt,
        '--permission-mode', 'bypassPermissions',
        '--chrome',
      ], {
        cwd: resolve(__dirname, '..'),
        env: { ...process.env, FORCE_COLOR: '0' },
      });
      activeRun = proc;
      send('log', { text: `[dashboard] Claude Code session started  (pid ${proc.pid})` });

      let buf = '';
      let fullOutput = '';
      const flush = (final = false) => {
        const lines = buf.split('\n');
        if (!final) buf = lines.pop();
        else buf = '';
        for (const line of lines) {
          const clean = stripAnsi(line);
          if (clean.trim()) send('log', { text: clean });
        }
      };

      const onData = chunk => { const s = chunk.toString(); buf += s; fullOutput += s; flush(); };
      proc.stdout.on('data', onData);
      proc.stderr.on('data', onData);

      proc.on('close', code => {
        flush(true);
        activeRun = null;
        // Detect auth error and send a friendly message
        if (/not logged in|please run \/login/i.test(fullOutput)) {
          send('auth_error', {});
        }
        send('done', { code: code ?? 0 });
        try { res.end(); } catch {}
      });

      req.on('close', () => {
        if (activeRun === proc) { proc.kill(); activeRun = null; }
      });
    });
    return;
  }

  if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
    // Demo mode: ?demo=true returns the dashboard populated with sanitized mock
    // data. Useful for screenshots / sharing without exposing the user's real
    // pipeline. Real DB is untouched.
    if (url.searchParams.get('demo') === 'true') {
      const demo = getDemoData();
      const html = renderPage(demo.jobs, demo.notFitJobs, demo.appliedJobs, demo.applications, demo.analytics);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }

    const jobs        = getJobs();
    const notFitJobs  = getNotFitJobs();
    const appliedJobs = getAppliedJobs();
    const rawApplications = getApplications();
    const applications = dedupeApplications(rawApplications);
    const analytics  = computeAnalytics(rawApplications);
    const connections = getConnectionsByCompany();
    const html = renderPage(jobs, notFitJobs, appliedJobs, applications, analytics, connections);
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
    return;
  }

  // API endpoint for the JD preview pane
  if (req.method === 'GET' && /^\/api\/jobs\/(\d+)$/.test(path)) {
    const id = Number(path.match(/^\/api\/jobs\/(\d+)$/)[1]);
    const db = openJobsDb();
    if (!db) { res.writeHead(500); res.end(); return; }
    try {
      const row = db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id);
      // Include any cross-source aliases
      const aliases = db.prepare(`SELECT source, url, external_url FROM jobs WHERE duplicate_of = ?`).all(id);
      db.close();
      if (!row) { res.writeHead(404); res.end(); return; }
      if (row.location) row.location = abbrevLoc(row.location);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...row, aliases }));
    } catch {
      res.writeHead(500); res.end();
    }
    return;
  }

  res.writeHead(404); res.end('Not found');
});

// Bind only to localhost (127.0.0.1). Without this, Node would listen on all
// interfaces, exposing the dashboard to anyone on the LAN. The dashboard has
// no auth and one of its endpoints (/api/run-stream) spawns Claude Code with
// bypassPermissions — must not be reachable from outside this machine.
server.listen(PORT, '127.0.0.1', () => {
  console.log(`Dashboard running at http://localhost:${PORT}`);
});
