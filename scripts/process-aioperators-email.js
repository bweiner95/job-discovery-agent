/**
 * scripts/process-aioperators-email.js
 *
 * Parses an AI Operators weekly newsletter email body, extracts each
 * listing, resolves the Substack redirect links to real application
 * URLs, and inserts them into jobs.db with source='aioperators'.
 *
 * AI Operators is curated by Evan Lee — focused on Chief of Staff and
 * BizOps roles at AI startups across all stages. Companion newsletter
 * to Ali Rohde Jobs.
 *
 * Input JSON (stdin):
 * {
 *   "subject": "Vol. 027 // AI Operators: 41 Chief of Staff & BizOps jobs in AI",
 *   "messageId": "19e6f3740581abf8",
 *   "date": "2026-05-28",
 *   "body": "...plain text body of the email..."
 * }
 *
 * Output JSON (stdout):
 * { "vol": 27, "totalParsed": 41, "new": 38, "dupes": 0, "resolved": 41 }
 *
 * Listing line format (company-first; different from Ali Rohde):
 *   Company (Stage, Industry, Location), Title [substack-redirect-url]
 *   e.g. "Altara (Seed, Scientific intelligence platform, SF), Chief of Staff [https://...]"
 *
 * Notes:
 * - Listings are deduped per-volume by (company, normalized-title).
 * - Substack redirects are followed to capture the real apply URL as
 *   external_url. Fetched in parallel with a small concurrency cap.
 * - Cross-source dedup is applied at the end so a role already found
 *   via Ashby/Greenhouse/Lever/alirohde gets merged onto the canonical
 *   row instead of cluttering the dashboard as a separate card.
 */

import { hasJob, insertJob, findCrossSourceDuplicate, markAsDuplicate, findJobBySourceAndJobId } from '../src/db.js';

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim();
}

function parseVolume(subject) {
  // Matches "Vol. 027" / "Vol 27" / "Volume 27"
  const m = (subject || '').match(/vol(?:ume)?\.?\s+(\d+)/i);
  return m ? Number(m[1]) : null;
}

function normalize(s) {
  return (s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
}

/**
 * Parse a single AI Operators listing line.
 * Returns { company, stage, industry, location, title, substackUrl } or
 * null if the line doesn't match the standard format (spotlight bullets,
 * social links, etc. all fail this regex and are skipped silently).
 */
function parseListingLine(line) {
  // Anchored: Company (parens content), Title [url] ...
  // We capture title non-greedily up to the first `[`. Trailing content
  // after `]` (like Evan's "- DM if interested" note) is ignored.
  const m = line.match(/^(.+?)\s*\(([^)]+)\)\s*,\s*(.+?)\s*\[(https?:\/\/[^\]]+)\]/);
  if (!m) return null;

  const company = m[1].trim();
  const parens  = m[2].trim();
  const title   = m[3].trim();
  const substackUrl = m[4].trim();

  // Parse the parens content: typically "Stage, Industry, Location"
  // Examples:
  //   "Series E, AI for housing & healthcare, NY"  → 3 segments
  //   "Seed, Verification layer for RL, Remote"    → 3 segments
  //   "AI workforce platform for agriculture, NY"  → 2 segments (no stage)
  // We take the last segment as location and join the rest as stage+industry.
  const segments = parens.split(',').map(s => s.trim()).filter(Boolean);
  let stageIndustry = '';
  let location = '';
  if (segments.length >= 2) {
    location = segments[segments.length - 1];
    stageIndustry = segments.slice(0, -1).join(', ');
  } else if (segments.length === 1) {
    stageIndustry = segments[0];
  }

  return { company, stage: stageIndustry, location, title, substackUrl };
}

// Gmail's plain-text rendering (both the claude.ai connector and some MCP
// servers) pads Substack links as "[ https://… ]". The listing regexes expect
// "[https://…]", so strip the padding before parsing.
function normalizeLinkBrackets(body) {
  return body
    .replace(/\[\s+(https?:\/\/)/g, '[$1')
    .replace(/(https?:\/\/[^\s\]]+)\s+\]/g, '$1]');
}

function parseBody(body) {
  const lines = normalizeLinkBrackets(body).split(/\r?\n/).map(l => l.trim());
  const results = [];
  // Trigger: AI Operators always introduces the main roundup with a line
  // like "Roundup of N new AI roles in BizOps, ordered by stage..."
  // Skip the spotlight section ahead of that line (it doesn't conform to
  // the standard line format anyway).
  let inRoundup = false;
  for (const line of lines) {
    if (!line) continue;
    if (/^roundup of\s+\d+\s+new\s+/i.test(line)) { inRoundup = true; continue; }
    if (/^in case you missed/i.test(line)) break;
    if (!inRoundup) continue;
    if (!/\[https?:\/\/substack\.com\/redirect/.test(line)) continue;
    const parsed = parseListingLine(line);
    if (parsed) results.push(parsed);
  }
  return results;
}

async function resolveRedirect(url, timeoutMs = 6000) {
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    const res = await fetch(url, {
      method: 'HEAD',
      redirect: 'manual',
      signal: ctl.signal,
      headers: { 'User-Agent': 'job-discovery-agent' },
    });
    clearTimeout(t);
    const loc = res.headers.get('location');
    if (loc) return loc;
    const r2 = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      signal: ctl.signal,
      headers: { 'User-Agent': 'job-discovery-agent' },
    });
    return r2.url || url;
  } catch {
    return url;
  }
}

async function resolveAll(items, concurrency = 8) {
  const out = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (true) {
      const i = idx++;
      if (i >= items.length) return;
      out[i] = await resolveRedirect(items[i].substackUrl);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
  return out;
}

async function main() {
  const raw = await readStdin();
  let input;
  try { input = JSON.parse(raw); }
  catch { process.stderr.write('ERROR: Could not parse JSON input\n'); process.exit(1); }

  const { subject = '', body = '', date = '' } = input;
  const vol = parseVolume(subject);
  if (!vol) {
    process.stderr.write('ERROR: Could not detect volume number in subject\n');
    process.exit(1);
  }

  const listings = parseBody(body);
  if (listings.length === 0) {
    process.stdout.write(JSON.stringify({ vol, totalParsed: 0, new: 0, dupes: 0, resolved: 0 }));
    return;
  }

  const realUrls = await resolveAll(listings);

  let newCount = 0;
  let dupeCount = 0;
  let crossSourceDupes = 0;

  for (let i = 0; i < listings.length; i++) {
    const l = listings[i];
    const realUrl = realUrls[i];
    // Stable per-volume job id so dupes across runs collapse
    const job_id = `v${vol}-${normalize(l.company)}-${normalize(l.title)}`;

    if (hasJob('aioperators', job_id)) { dupeCount++; continue; }

    insertJob({
      source: 'aioperators',
      job_id,
      title: l.title,
      company: l.company,
      location: l.location || null,
      url: realUrl || l.substackUrl,
      external_url: realUrl || null,
      salary: null,
      description: l.stage ? `Stage/industry: ${l.stage}` : null,
      posted_at: date || null,
    });
    newCount++;

    const canonical = findCrossSourceDuplicate({
      company: l.company,
      title: l.title,
      sourceToSkip: 'aioperators',
    });
    if (canonical) {
      const inserted = findJobBySourceAndJobId('aioperators', job_id);
      if (inserted) {
        markAsDuplicate(inserted.id, canonical.id);
        crossSourceDupes++;
      }
    }
  }

  process.stdout.write(JSON.stringify({
    vol,
    totalParsed: listings.length,
    new: newCount,
    dupes: dupeCount,
    crossSourceDupes,
    resolved: realUrls.filter(u => u && !u.includes('substack.com/redirect')).length,
  }));
}

main().catch(err => {
  process.stderr.write(`ERROR: ${err.message}\n${err.stack}\n`);
  process.exit(1);
});
