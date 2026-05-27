// Shared salary helpers for ATS scrapers.
//
// Two paths:
//   1. formatMoney() — normalize a structured min/max (Greenhouse
//      pay_input_ranges, Ashby compensation components) into a clean
//      "$150K – $200K" string.
//   2. extractSalary() — regex fallback that pulls a pay range out of a
//      free-text JD body (most CA / NYC / WA / CO postings embed one to
//      comply with pay-transparency law).
//
// Both return null when nothing usable is found so callers can keep
// `salary: <result> || null`.

function toDollars(n) {
  if (n == null || !Number.isFinite(n)) return null;
  // Greenhouse uses *_cents; Ashby uses whole dollars. Anything that
  // looks like cents (≥ 1,000,000 for a salary) gets divided down.
  return n >= 1_000_000 ? Math.round(n / 100) : Math.round(n);
}

function compact(dollars) {
  if (dollars == null) return null;
  if (dollars >= 1000) {
    const k = dollars / 1000;
    // 150 → "$150K", 152.5 → "$153K" (round to nearest K for readability)
    return `$${Math.round(k)}K`;
  }
  return `$${dollars}`;
}

/**
 * Format a structured comp range. min/max may be in cents or dollars.
 * Returns "$150K – $200K", "$150K+", or null.
 */
export function formatMoney(min, max, currency = 'USD') {
  const lo = toDollars(typeof min === 'number' ? min : Number(min));
  const hi = toDollars(typeof max === 'number' ? max : Number(max));
  // Ignore obvious non-salary noise (equity-only rows have null/0 values,
  // hourly rows come through far too small).
  const valid = (v) => v != null && v >= 30_000 && v <= 2_000_000;
  const okLo = valid(lo);
  const okHi = valid(hi);
  if (!okLo && !okHi) return null;
  const suffix = currency && currency !== 'USD' ? ` ${currency}` : '';
  if (okLo && okHi) {
    if (lo === hi) return `${compact(lo)}${suffix}`;
    return `${compact(lo)} – ${compact(hi)}${suffix}`;
  }
  return `${compact(okLo ? lo : hi)}+${suffix}`;
}

// Matches: $150,000 - $200,000 | $150K–$200K | $150,000 to $200,000 USD
//          $150K+ | up to $200,000 | $195,000
const RANGE_RE =
  /\$\s?(\d{2,3}(?:,\d{3})*(?:\.\d+)?)\s?([kK])?\s?(?:-|–|—|to)\s?\$?\s?(\d{2,3}(?:,\d{3})*(?:\.\d+)?)\s?([kK])?/;
const SINGLE_RE =
  /\$\s?(\d{2,3}(?:,\d{3})*)\s?([kK])?(?:\s?\+|\s?\/\s?(?:yr|year)|\s?per\s?year|\s?annually|\s?USD)?/i;

function num(raw, kFlag) {
  let n = parseFloat(String(raw).replace(/,/g, ''));
  if (kFlag) n *= 1000;
  return n;
}

/**
/**
 * Tolerant parser for a CALLER-SUPPLIED salary string (LinkedIn ld+json
 * baseSalary, detail-pane pay insight). Unlike extractSalary() this is
 * NOT scanning arbitrary prose, so it can safely accept plain integer
 * amounts with no commas / K suffix ("$210000 - $250000/yr",
 * "$210000", "210000-250000"). Routes through formatMoney() so the
 * 30K–2M sanity band still rejects hourly/equity noise. Returns a clean
 * "$210K – $250K" string or null.
 */
export function parseLooseSalary(raw) {
  if (!raw) return null;
  const s = String(raw).replace(/,/g, '');
  const nums = [...s.matchAll(/\$?\s?(\d{2,7})\s?([kK])?/g)]
    .map((m) => (m[2] ? parseFloat(m[1]) * 1000 : parseFloat(m[1])))
    .filter((n) => Number.isFinite(n));
  if (nums.length === 0) return null;
  if (nums.length === 1) return formatMoney(nums[0], nums[0]);
  // Use the smallest as min and largest as max (handles "min - max").
  return formatMoney(Math.min(...nums), Math.max(...nums));
}

/**
 * Pull a salary range out of free JD text. Returns a clean string or null.
 * Only accepts numbers in a plausible annual-salary band so it doesn't
 * grab "$5 trial" or "$1B GDP" style noise from marketing copy.
 */
export function extractSalary(text) {
  if (!text) return null;
  const t = String(text).replace(/\s+/g, ' ');
  // Prefer text near a comp keyword to avoid grabbing unrelated figures.
  const compIdx = t.search(
    /(base (?:salary|pay|compensation)|salary range|pay range|compensation range|annual (?:salary|base)|target (?:salary|compensation)|expected (?:salary|pay))/i,
  );
  const scopes = compIdx >= 0
    ? [t.slice(compIdx, compIdx + 400), t]   // try the focused window first
    : [t];

  for (const scope of scopes) {
    const m = scope.match(RANGE_RE);
    if (m) {
      const lo = num(m[1], m[2]);
      const hi = num(m[3], m[4]);
      const out = formatMoney(lo, hi);
      if (out) return out;
    }
  }
  // Single value fallback only inside a comp-keyword window (avoids noise).
  if (compIdx >= 0) {
    const m = t.slice(compIdx, compIdx + 200).match(SINGLE_RE);
    if (m) {
      const v = num(m[1], m[2]);
      const out = formatMoney(v, v);
      if (out) return out;
    }
  }
  return null;
}

// Years-of-experience extraction. Pulls the stated minimum YOE out of a
// JD body and returns a short label ("5+ yrs", "7–10 yrs") or null.
// Used for a card chip and as a signal alongside the scoring rubric.
const YOE_RANGE_RE =
  /(\d{1,2})\s?(?:-|–|—|to)\s?(\d{1,2})\+?\s*(?:years|yrs?)\b[^.]{0,40}?(?:experience|exp\b)/i;
const YOE_MIN_RE =
  /(?:minimum\s+(?:of\s+)?|at\s+least\s+|(?:a\s+)?minimum\s+)?(\d{1,2})\+?\s*(?:years|yrs?)\b[^.]{0,40}?(?:experience|exp\b|in\b|of\b|working|relevant|professional)/i;

/**
 * Read the lower bound (in years) from a label produced by extractYOE().
 * "8+ yrs" -> 8, "8–12 yrs" -> 8, "12+ yrs" -> 12. Returns null if not
 * parseable. Used by the auto-archive pass to drop postings whose
 * required minimum exceeds the candidate's comfortable range.
 */
export function yoeFloor(label) {
  if (!label) return null;
  const m = String(label).match(/(\d{1,2})/);
  return m ? parseInt(m[1], 10) : null;
}

export function extractYOE(text) {
  if (!text) return null;
  const t = String(text).replace(/\s+/g, ' ');
  const rng = t.match(YOE_RANGE_RE);
  if (rng) {
    const lo = parseInt(rng[1], 10);
    const hi = parseInt(rng[2], 10);
    if (lo >= 0 && hi <= 30 && hi >= lo) return `${lo}–${hi} yrs`;
  }
  const m = t.match(YOE_MIN_RE);
  if (m) {
    const n = parseInt(m[1], 10);
    if (n >= 1 && n <= 25) return `${n}+ yrs`;
  }
  return null;
}

/**
 * Greenhouse pay_input_ranges → string. Picks the USD range with the
 * highest max (handles multi-location postings that list several).
 */
export function fromGreenhouseRanges(ranges) {
  if (!Array.isArray(ranges) || ranges.length === 0) return null;
  const usable = ranges
    .filter((r) => r && (r.min_cents || r.max_cents))
    .filter((r) => !r.currency_type || r.currency_type === 'USD');
  if (usable.length === 0) return null;
  const best = usable.sort((a, b) => (b.max_cents || 0) - (a.max_cents || 0))[0];
  return formatMoney(best.min_cents, best.max_cents, best.currency_type || 'USD');
}

/**
 * Ashby compensation object → string. Prefers the pre-cleaned
 * scrapeableCompensationSalarySummary, then the salary summaryComponent.
 */
export function fromAshbyCompensation(comp) {
  if (!comp) return null;
  const s = comp.scrapeableCompensationSalarySummary;
  if (s && /\$\s?\d/.test(s)) {
    // Normalize "$257K - $335K" → "$257K – $335K"
    return s.replace(/\s*-\s*/, ' – ').trim();
  }
  const sal = (comp.summaryComponents || []).find(
    (c) => c.compensationType === 'Salary' && (c.minValue || c.maxValue),
  );
  if (sal) return formatMoney(sal.minValue, sal.maxValue, sal.currencyCode || 'USD');
  return null;
}
