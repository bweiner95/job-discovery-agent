// ─────────────────────────────────────────────────────────────────────────────────
// CANDIDATE PROFILE — EXAMPLE FILE
//
// This file shows what a complete, well-written profile looks like.
// The fictional "Alex Chen" example below demonstrates the level of
// detail that produces accurate scoring.
//
// TO GET STARTED:
//   Run:  npm run setup
//
// The setup wizard will ask you questions and generate your personal
// src/candidate-profile.js automatically. No manual editing required.
//
// If you prefer to set up manually:
//   1. Copy this file:  cp src/candidate-profile.example.js src/candidate-profile.js
//   2. Replace ALL of the content below with your own background
//   3. candidate-profile.js is git-ignored — your data stays local
//
// TIPS FOR ACCURATE SCORING:
//   • Include real company names, titles, and dates
//   • Add quantified achievements where possible (revenue, users, %, $)
//   • Be specific about what you want to AVOID — as important as what you want
//   • List every title variant you'd consider (they vary a lot across companies)
// ─────────────────────────────────────────────────────────────────────────────────

export const CANDIDATE_PROFILE = `
CANDIDATE: Alex Chen
TOTAL EXPERIENCE: ~8 years

WORK HISTORY (most recent first):

1. DUOLINGO — Senior Manager, Growth Strategy & Operations (Jan 2023 – Present, Pittsburgh PA / Remote)
   Scope: Senior IC leading growth strategy for the core learning product (500M+ registered users)
   - Owns DAU/MAU growth strategy across free tier; drove 12% YoY DAU improvement in 2024
   - Built the first-ever cross-functional growth operating cadence: weekly leadership reviews,
     monthly growth council, quarterly OKR alignment across product, marketing, and data science
   - Led a 6-month initiative to redesign the streak mechanics system; resulted in +8% 30-day
     retention improvement across English learners (company's largest segment)
   - Partners directly with VP Product and CPO on strategic planning and board-level narratives
   - Manages a $4M experimentation budget; owns prioritization framework for 40+ active A/B tests
   - Tools: SQL, Amplitude, Looker, Python (light), Figma

2. HINGE — Growth Strategy Manager (Mar 2021 – Dec 2022, New York NY)
   - Designed and launched Hinge's re-engagement strategy, reducing 90-day churn by 18%
   - Led cross-functional teams across product, engineering, and CRM to ship 6 lifecycle features
   - Built revenue forecasting models that informed a $25M annual marketing budget allocation
   - Partnered with data science to develop a propensity-to-churn model (74% accuracy);
     used to trigger personalized re-engagement flows for 3M+ at-risk users

3. MCKINSEY & COMPANY — Business Analyst → Consultant (Jul 2018 – Feb 2021, New York NY)
   - Delivered 8 engagements across consumer digital, telecom, and retail sectors
   - Led a digital growth strategy for a top-5 US wireless carrier; identified $600M+ in
     incremental revenue opportunities from cross-sell and digital channel migration
   - Built a market-entry model for a consumer fintech client expanding into Latin America;
     recommended 3-country rollout sequence adopted by the CEO and board

WHAT MAKES THIS CANDIDATE DISTINCTIVE:
  • Rare combination of consulting rigor and operator experience at consumer tech companies
  • Owns full-funnel growth metrics (acquisition through retention) — not just one slice
  • Data-driven: writes SQL, runs analysis independently, doesn't rely on data teams for insights
  • Has operated at both scale (Duolingo, 500M users) and early stage (Hinge pre-hypergrowth)
  • Cross-functional range: works fluidly with product, engineering, data science, finance, and exec team
  • Built 0→1 processes (growth council, OKR frameworks, experimentation prioritization)

TARGET ROLES (strong match):
  Head of Growth, Director of Growth, VP Growth, Senior Director of Growth,
  Head of User Growth, Director of User Growth, Senior Manager Growth Strategy,
  Director of Strategy & Operations, Head of Strategy & Operations,
  Head of Product Strategy, Growth Strategy Lead, Head of Retention

IDEAL COMPANY PROFILES:
  • Consumer tech companies where DAU/MAU retention and engagement are core success metrics
  • Mobile-first products: social, health/wellness, gaming, dating, productivity, entertainment
  • Companies at the intersection of product-led growth and performance marketing
  • Series B through large public companies — growth function must be a real, staffed team
  • Strong preference for data-driven cultures with mature experimentation programs

NOT A GOOD FIT:
  • Pure B2B or enterprise SaaS with no consumer product
  • Companies where "growth" means sales/revenue ops only (no product growth component)
  • Healthcare, biotech, legal, or government sectors
  • Roles that are primarily people management without strategic scope (20+ directs, purely operational)
  • Early-stage pre-product-market-fit startups where the role is undefined

SALARY TARGET: $200,000+ base
LOCATIONS: New York, NY · San Francisco Bay Area · Remote-friendly hybrid
  — Fully remote considered for roles at strong companies with excellent scope
`.trim();

// ─────────────────────────────────────────────────────────────────────────────────
// SCORING RUBRIC
//
// Customize these bands to match your seniority expectations and priorities.
// Claude uses this rubric alongside your profile when scoring each job 1–10.
// ─────────────────────────────────────────────────────────────────────────────────

export const SCORING_RUBRIC = `
YEARS-OF-EXPERIENCE GATE (apply FIRST, before any other rule):
  Candidate has ~8 years of total experience.   /* ← edit to match yours */
  Always check the JD for an explicit minimum YOE requirement
  ("X+ years", "minimum X years", "at least X years"). YOE is the
  primary seniority signal — title is descriptive but does not
  override it.

  • JD requires ≤ 7 years       → no penalty
  • JD requires 8–9 years       → no penalty (perfect match)
  • JD requires 10 years        → cap final score at 7 (mild stretch)
  • JD requires 11–12 years     → cap final score at 5 (significant gap)
  • JD requires 13+ years       → cap final score at 3
  • JD requires 15+ years (VP)  → cap final score at 2

  If JD doesn't state YOE: infer from typical seniority for the function in your
  target industries and apply the cap above.

  Re-anchor the YOE numbers above to your actual years.

TITLE IS DESCRIPTIVE, NOT A SCORE INPUT:
  Title alone (Manager, Senior Manager, Lead, Director, VP, Head, Chief of Staff)
  never raises or lowers the score by itself. Titles vary wildly across companies
  and industries — what matters is the underlying YOE requirement, salary, function,
  and scope described in the JD. A "Manager" role at a strong company with your YOE
  and at-floor salary is the same fit signal as a "Director" role with identical
  YOE/salary expectations. Use title to UNDERSTAND the role, not to RATE it.

SCORE 9–10 (near-perfect): All of the following are true —
  • Function is squarely on target (use your target role list as the reference)
  • YOE requirement aligns with your experience
  • Salary listed at or above your floor (or not listed at a senior role where typical)
  • Company is a consumer-facing tech company with meaningful scale (DAU/MAU matter)
    Examples: social, health/wellness, marketplace, gaming, entertainment, dating apps
  • Location is New York or SF Bay Area (or remote-friendly)
  • Description signals a data-driven, product-led culture with real experimentation
  • Scope is both strategy AND execution ownership — not just advisory

SCORE 7–8 (strong match): Most of the following are true —
  • Function fits target buckets (title wording may vary)
  • YOE requirement is within ±2 years of yours
  • Company is consumer-facing but adjacent to ideal (fintech with consumer product,
    B2C SaaS, large DTC brand, or well-known consumer platform)
  • Location matches or remote option is available
  • Some evidence of metrics ownership or data-driven culture in the description

SCORE 5–6 (moderate fit): One or more meaningful gaps —
  • Right function but primarily a B2B company — consumer angle is thin or unclear
  • Right company but scope is too narrowly operational (e.g. campaign ops, channel ops)
  • Salary listed clearly below your floor
  • Geography is ambiguous or city isn't in target list

SCORE 1–4 (poor fit): Any of these —
  • Wrong function: sales ops, revenue ops, finance, HR, engineering, pure data science,
    facilities/real estate, compliance, legal
  • Industry mismatch: healthcare, biotech, legal, government, pure enterprise
  • Scope is clearly entry-level (analyst, associate, coordinator) regardless of title
  • No consumer product element whatsoever
  • Outside target geography with no remote option stated

SALARY GUIDANCE:
  If salary is listed and clearly below $175K, deduct 1–2 points.
  If salary is not listed, do NOT penalize — most senior roles omit it.
  If salary is listed at $200K+, note it as a positive signal in the reason.

NOTE: When in doubt between 6 and 7 for a consumer tech company, choose 7.
A missed great opportunity is worse than reviewing one borderline result.
`.trim();

// ─────────────────────────────────────────────────────────────────────────────
// SEARCH / SCRAPER TARGETS
//
// Customize who and where the agent looks for jobs. The scrapers and skill
// files read these arrays at runtime — no need to edit code or markdown.
// The /job-hunt-setup wizard populates these for new users; edit any time
// afterward.
// ─────────────────────────────────────────────────────────────────────────────

// LinkedIn search URLs — one per target city. LinkedIn's current search
// page (/jobs/search-results/) ignores `location=`, so set the city with
// `geoId`: SF Bay Area 90000084, Los Angeles 90000049, NYC Metro 90000070,
// United States 103644278. For another city, search it on LinkedIn Jobs and
// copy geoId from the address bar. Keep f_TPR=r604800 (past week). For
// remote, add a US-wide URL with &f_WT=2. The page ignores that parameter,
// but the job-hunt run sees it and applies the Remote filter by hand.
export const LINKEDIN_SEARCH_URLS = [
  // 'https://www.linkedin.com/jobs/search-results/?keywords=YOUR%20KEYWORDS&geoId=90000084&f_TPR=r604800',
  // 'https://www.linkedin.com/jobs/search-results/?keywords=YOUR%20KEYWORDS&geoId=103644278&f_WT=2&f_TPR=r604800',
];

// Greenhouse company slugs to scrape. Find each at https://boards.greenhouse.io/{slug}
export const GREENHOUSE_COMPANIES = [
  // 'airbnb', 'discord', 'stripe',
];

// Lever company slugs. Find each at https://jobs.lever.co/{slug}
export const LEVER_COMPANIES = [
  // 'netflix', 'spotify', 'figma',
];

// Ashby company slugs. Find each at https://jobs.ashbyhq.com/{slug}
export const ASHBY_COMPANIES = [
  // 'whatnot', 'linear', 'notion',
];

// Additional title substrings to filter out (case-insensitive). Merged
// with the scrapers' generic BASELINE_EXCLUSIONS (engineer, designer,
// recruiter, junior-analyst, etc.). Use this for personal off-target
// functions — e.g. if you're not a Product Manager, add 'product
// manager'; if you're not a Marketer, add 'marketing'. Substring match,
// so 'product manager' filters PM/Sr PM/Staff PM/Technical PM but spares
// "Product Operations" or "Product Strategy" (neither contains the
// exact substring "product manager").
export const ROLE_EXCLUSIONS = [
  // 'product manager',
  // 'marketing',
  // 'consultant',
];

// Maximum YOE requirement you'll consider applying to. The auto-archive
// step parses each posting's stated minimum (e.g. "12+ yrs", "8–15 yrs")
// and moves rows whose floor exceeds this number to Not-a-Fit. Set to
// null to skip the YOE pass entirely. Reasonable default: your YOE + 2
// (so an "8 yrs" candidate would set MAX_YOE_FLOOR = 10 — "10+" stays
// visible, "12+" auto-archives).
export const MAX_YOE_FLOOR = null;

// Prior employers to prioritize when finding LinkedIn connections at
// target companies. When the connections scraper runs, 2nd-degree
// connections who previously worked at any of these get a relevance
// boost (alongside all 1st-degree connections). Useful for warm-intro
// chains via former colleagues at the target company.
//
// Each entry is a LinkedIn company ID. Find an ID by visiting the
// company page on LinkedIn — `/company/{slug}/` — and inspecting the
// "View all employees" link or the page source for `companyId` / `urn`.
// Examples:
//   Snap Inc.     → "14064"
//   McKinsey      → "1371"
//   Macy's        → "2920"
//   Anthropic     → "76402327"
//
// Leave as [] if you don't want prior-employer prioritization.
export const PRIORITY_PRIOR_EMPLOYERS = [
  // { id: '14064', name: 'Snap Inc.' },
];
