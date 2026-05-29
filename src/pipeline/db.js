import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// pipeline.db lives at the project root (same level as jobs.db)
const DB_PATH = path.join(__dirname, '..', '..', 'pipeline.db');

let _db = null;

function getDb() {
  if (!_db) {
    _db = new DatabaseSync(DB_PATH);
    initSchema(_db);
  }
  return _db;
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS applications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      gmail_thread_id TEXT UNIQUE,
      company TEXT NOT NULL,
      role TEXT,
      date_applied TEXT,
      current_status TEXT DEFAULT 'applied',
      last_activity_date TEXT,
      next_step TEXT,
      notes TEXT,
      is_cold INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS email_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      application_id INTEGER REFERENCES applications(id),
      gmail_message_id TEXT UNIQUE,
      event_type TEXT,
      event_date TEXT,
      subject TEXT,
      snippet TEXT,
      processed_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ran_at TEXT DEFAULT (datetime('now')),
      emails_scanned INTEGER DEFAULT 0,
      new_applications INTEGER DEFAULT 0,
      updated_applications INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    -- LinkedIn ID cache: target-company name → LinkedIn company ID. We
    -- resolve once via Chrome MCP and reuse forever after, since IDs are
    -- stable. Lets the people-search filter use the precise currentCompany
    -- ID rather than fuzzy keyword matching.
    CREATE TABLE IF NOT EXISTS linkedin_companies (
      name TEXT PRIMARY KEY,            -- normalized company name (lowercase)
      display_name TEXT,                -- as the user typed it
      linkedin_id TEXT NOT NULL,
      linkedin_url TEXT,
      resolved_at TEXT DEFAULT (datetime('now'))
    );

    -- Connections found at target companies. The point: surface 1st-degree
    -- LinkedIn connections (and 2nd-degree via prior employers like Snap)
    -- at companies the candidate is targeting, so they can ask for warm
    -- referrals before / during the application.
    CREATE TABLE IF NOT EXISTS connections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      company TEXT NOT NULL,            -- target company at scan time
      target_title TEXT,                -- role title used for relevance scoring (optional)
      name TEXT NOT NULL,
      headline TEXT,                    -- their current title text
      profile_url TEXT,                 -- LinkedIn profile URL (used as join key)
      degree INTEGER,                   -- 1 = direct, 2 = second-degree
      is_priority_prior_employer INTEGER DEFAULT 0,
      prior_employer_match TEXT,        -- the prior-employer ID that matched (Snap etc.)
      relevance_score INTEGER DEFAULT 0,
      notes TEXT,                       -- user-editable
      outreach_status TEXT DEFAULT 'none',  -- none / drafted / sent / replied
      outreach_sent_at TEXT,
      scanned_at TEXT DEFAULT (datetime('now')),
      UNIQUE(company, profile_url)
    );
    CREATE INDEX IF NOT EXISTS idx_connections_company ON connections(company);
    CREATE INDEX IF NOT EXISTS idx_connections_relevance ON connections(relevance_score DESC);
  `);
  // max_stage_reached column: separate from current_status so the
  // analytics funnel doesn't shrink when an app moves to rejection.
  // Idempotent — noop if the column already exists.
  try { db.exec(`ALTER TABLE applications ADD COLUMN max_stage_reached TEXT`); } catch { /* column exists */ }
}

// ─── Run tracking ────────────────────────────────────────────────────────────

export function isFirstRun() {
  const db = getDb();
  const row = db.prepare(`SELECT value FROM settings WHERE key = 'last_run_at'`).get();
  return !row || !row.value;
}

export function recordRun(stats = {}) {
  const db = getDb();
  db.prepare(`
    INSERT INTO runs (emails_scanned, new_applications, updated_applications)
    VALUES (?, ?, ?)
  `).run(
    stats.emailsScanned ?? 0,
    stats.newApplications ?? 0,
    stats.updatedApplications ?? 0
  );
  db.prepare(`
    INSERT INTO settings (key, value) VALUES ('last_run_at', datetime('now'))
    ON CONFLICT(key) DO UPDATE SET value = datetime('now')
  `).run();
}

// ─── Application CRUD ────────────────────────────────────────────────────────

export function getApplication(threadId) {
  const db = getDb();
  return db.prepare(`SELECT * FROM applications WHERE gmail_thread_id = ?`).get(threadId) ?? null;
}

/**
 * Find the most recent active application for a company. Used when a sent
 * thank-you note creates a new Gmail thread that doesn't match the existing
 * recruiter thread — we still want to advance the existing application's status
 * rather than create a duplicate row.
 */
export function findActiveApplicationByCompany(company) {
  if (!company) return null;
  const db = getDb();
  return db.prepare(`
    SELECT * FROM applications
    WHERE LOWER(company) = LOWER(?)
      AND current_status NOT IN ('rejection', 'offer')
    ORDER BY last_activity_date DESC, id DESC
    LIMIT 1
  `).get(company) ?? null;
}

/**
 * Insert or update an application record.
 */
export function upsertApplication(data) {
  const db = getDb();
  const existing = getApplication(data.gmail_thread_id);

  // Status priority — shared between current-status merge and
  // max_stage_reached bumping. 'rejection' shares priority with offer
  // for purposes of bumping current_status (terminal state), but it is
  // deliberately EXCLUDED from max_stage_reached because reaching
  // rejection isn't itself a funnel milestone.
  const statusPriority = {
    applied: 0,
    application_submitted: 0,
    application_viewed: 1,
    recruiter_outreach: 2,
    interview_follow_up: 3,
    interview_scheduled: 4,
    take_home_submitted: 5,
    offer: 6,
    rejection: 6,
    unknown: -1,
  };

  // The new app's funnel-progress stage (ignore rejection — it doesn't
  // contribute to "highest stage reached").
  function funnelStage(s) { return s === 'rejection' ? null : s; }
  function bumpMax(prevMax, candidate) {
    const c = funnelStage(candidate);
    if (!c) return prevMax;
    const pp = statusPriority[prevMax] ?? -1;
    const cp = statusPriority[c] ?? -1;
    return cp > pp ? c : prevMax;
  }

  if (!existing) {
    const initialMax = funnelStage(data.current_status ?? 'applied') ?? 'applied';
    const result = db.prepare(`
      INSERT INTO applications
        (gmail_thread_id, company, role, date_applied, current_status,
         last_activity_date, next_step, notes, max_stage_reached)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      data.gmail_thread_id,
      data.company,
      data.role ?? null,
      data.date_applied ?? null,
      data.current_status ?? 'applied',
      data.last_activity_date ?? null,
      data.next_step ?? null,
      data.notes ?? null,
      initialMax
    );
    return { id: result.lastInsertRowid, isNew: true };
  }

  const existingPriority = statusPriority[existing.current_status] ?? 0;
  const newPriority = statusPriority[data.current_status] ?? 0;
  const updatedStatus = newPriority > existingPriority
    ? data.current_status
    : existing.current_status;

  // Bump max_stage_reached if the incoming or merged status is further
  // along the funnel than what we've seen before.
  const prevMax = existing.max_stage_reached || funnelStage(existing.current_status) || 'applied';
  const newMax = bumpMax(bumpMax(prevMax, data.current_status), updatedStatus);

  db.prepare(`
    UPDATE applications SET
      company = COALESCE(?, company),
      role = COALESCE(?, role),
      date_applied = COALESCE(date_applied, ?),
      current_status = ?,
      last_activity_date = COALESCE(?, last_activity_date),
      next_step = COALESCE(?, next_step),
      notes = COALESCE(?, notes),
      max_stage_reached = ?,
      updated_at = datetime('now')
    WHERE gmail_thread_id = ?
  `).run(
    data.company ?? null,
    data.role ?? null,
    data.date_applied ?? null,
    updatedStatus,
    data.last_activity_date ?? null,
    data.next_step ?? null,
    data.notes ?? null,
    newMax,
    data.gmail_thread_id
  );

  return { id: existing.id, isNew: false };
}

// ─── Email events ─────────────────────────────────────────────────────────────

export function addEmailEvent(data) {
  const db = getDb();
  try {
    db.prepare(`
      INSERT INTO email_events
        (application_id, gmail_message_id, event_type, event_date, subject, snippet)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      data.application_id,
      data.gmail_message_id,
      data.event_type ?? null,
      data.event_date ?? null,
      data.subject ?? null,
      data.snippet ?? null
    );
    return true;
  } catch (err) {
    // UNIQUE constraint on gmail_message_id — already processed
    if (err.message?.includes('UNIQUE')) return false;
    throw err;
  }
}

// ─── Queries ──────────────────────────────────────────────────────────────────

export function getAllApplications() {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM applications ORDER BY last_activity_date DESC, created_at DESC
  `).all();
}

export function getApplicationsByStatus(status) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM applications WHERE current_status = ?
    ORDER BY last_activity_date DESC
  `).all(status);
}

/**
 * Flag applications with no activity in `dayThreshold` days as cold.
 * Uses company-level recency: if ANY thread for a company has recent activity,
 * none of that company's applications are marked cold.
 */
export function markColdApplications(dayThreshold = 14) {
  const db = getDb();
  // Reset all
  db.prepare(`UPDATE applications SET is_cold = 0`).run();
  // Mark cold: non-terminal statuses AND company has no recent activity across any thread
  db.prepare(`
    UPDATE applications SET is_cold = 1
    WHERE current_status NOT IN ('offer', 'rejection', 'take_home_submitted')
      AND company NOT IN (
        SELECT DISTINCT company FROM applications
        WHERE last_activity_date IS NOT NULL
          AND julianday('now') - julianday(last_activity_date) < ?
      )
  `).run(dayThreshold);
}

// ─── Settings ─────────────────────────────────────────────────────────────────

export function getSetting(key) {
  const db = getDb();
  const row = db.prepare(`SELECT value FROM settings WHERE key = ?`).get(key);
  return row?.value ?? null;
}

export function setSetting(key, value) {
  const db = getDb();
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = ?
  `).run(key, value, value);
}

// ─── LinkedIn ID cache ────────────────────────────────────────────────────────

function normCompanyName(s) {
  return (s || '').toLowerCase().trim().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ');
}

export function getLinkedinCompany(name) {
  const db = getDb();
  return db.prepare(`SELECT * FROM linkedin_companies WHERE name = ?`).get(normCompanyName(name)) ?? null;
}

export function setLinkedinCompany({ name, linkedin_id, linkedin_url, display_name }) {
  const db = getDb();
  db.prepare(`
    INSERT INTO linkedin_companies (name, display_name, linkedin_id, linkedin_url)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET
      display_name = excluded.display_name,
      linkedin_id  = excluded.linkedin_id,
      linkedin_url = excluded.linkedin_url,
      resolved_at  = datetime('now')
  `).run(normCompanyName(name), display_name || name, linkedin_id, linkedin_url || null);
}

// ─── Connections ──────────────────────────────────────────────────────────────

// Score a connection's likely usefulness for warm-intro purposes.
// Higher = more useful. The user explicitly does NOT want non-matching
// headlines to be excluded — they can still help with a referral — so
// this only sorts, never filters.
export function computeRelevanceScore({ degree, is_priority_prior_employer, headline, target_title }) {
  let score = 0;
  if (degree === 1) score += 50;
  else if (degree === 2) score += 20;
  if (is_priority_prior_employer) score += 30;

  const stop = new Set([
    'manager','senior','sr','jr','junior','lead','director','head','vp','chief',
    'of','the','and','to','at','in','for','a','an','&','or','staff','principal',
    'associate','specialist','program','project','team',
  ]);
  const kw = (target_title || '').toLowerCase().split(/[^a-z]+/)
    .filter(w => w.length > 2 && !stop.has(w));
  const head = (headline || '').toLowerCase();
  for (const k of kw) if (head.includes(k)) score += 10;
  return score;
}

export function upsertConnection(c) {
  const db = getDb();
  const relevance_score = computeRelevanceScore(c);
  const r = db.prepare(`
    INSERT INTO connections
      (company, target_title, name, headline, profile_url, degree,
       is_priority_prior_employer, prior_employer_match, relevance_score)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(company, profile_url) DO UPDATE SET
      headline = COALESCE(excluded.headline, headline),
      degree = MIN(degree, excluded.degree),
      is_priority_prior_employer = MAX(is_priority_prior_employer, excluded.is_priority_prior_employer),
      prior_employer_match = COALESCE(excluded.prior_employer_match, prior_employer_match),
      relevance_score = MAX(relevance_score, excluded.relevance_score),
      target_title = COALESCE(target_title, excluded.target_title),
      scanned_at = datetime('now')
  `).run(
    c.company,
    c.target_title || null,
    c.name,
    c.headline || null,
    c.profile_url || null,
    c.degree ?? null,
    c.is_priority_prior_employer ? 1 : 0,
    c.prior_employer_match || null,
    relevance_score,
  );
  return r.changes > 0;
}

export function getConnectionsByCompany(company) {
  const db = getDb();
  return db.prepare(`
    SELECT * FROM connections WHERE company = ?
    ORDER BY relevance_score DESC, degree ASC, name ASC
  `).all(company);
}

export function getConnectionCountsByCompany() {
  const db = getDb();
  return db.prepare(`
    SELECT
      company,
      COUNT(*) AS total,
      SUM(CASE WHEN degree = 1 THEN 1 ELSE 0 END) AS first_degree,
      SUM(CASE WHEN degree = 2 AND is_priority_prior_employer = 1 THEN 1 ELSE 0 END) AS second_degree_priority,
      SUM(CASE WHEN degree = 2 THEN 1 ELSE 0 END) AS second_degree_total,
      MAX(scanned_at) AS last_scanned_at
    FROM connections
    GROUP BY company
  `).all();
}

export function updateConnectionOutreach(id, status, notes) {
  const db = getDb();
  db.prepare(`
    UPDATE connections SET
      outreach_status = ?,
      outreach_sent_at = CASE WHEN ? = 'sent' THEN datetime('now') ELSE outreach_sent_at END,
      notes = COALESCE(?, notes)
    WHERE id = ?
  `).run(status, status, notes ?? null, id);
}
