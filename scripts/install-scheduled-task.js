#!/usr/bin/env node
/**
 * scripts/install-scheduled-task.js
 *
 * Installs the repo's generic `.claude/scheduled-task/SKILL.md` as the live
 * Claude scheduled task, filling in the personal placeholders. A plain `cp`
 * leaves `<YOUR_PROJECT_PATH>` in place, so the task can't find the project
 * and every step fails.
 *
 *   <YOUR_PROJECT_PATH>           → the main checkout (never a .claude/worktrees/* copy,
 *                                   because jobs.db and candidate-profile.js live there)
 *   <CANDIDATE_NAME>              → "CANDIDATE:" line of CANDIDATE_PROFILE
 *   <TARGET_ROLES_AND_INDUSTRIES> → "TARGET ROLES" heading of CANDIDATE_PROFILE (or --targets)
 *   your.email@gmail.com          → --email, else $USER_EMAIL, else USER_EMAIL in .env
 *
 * Per-run template slots (<JOB_ID>, <MSG_ID>, <SUBJECT>, …) are left alone.
 *
 * Usage:
 *   node scripts/install-scheduled-task.js [--email you@example.com] [--targets "…"]
 *                                          [--dest <path>] [--dry-run]
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, copyFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}
const DRY = process.argv.includes('--dry-run');

// The main checkout is the parent of the shared git dir, which also works from a worktree.
function mainCheckout() {
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'],
      { cwd: repoRoot, encoding: 'utf8' }).trim();
    return path.dirname(common);
  } catch {
    return repoRoot;
  }
}

function envFileValue(file, key) {
  if (!existsSync(file)) return undefined;
  const m = readFileSync(file, 'utf8').match(new RegExp(`^${key}=(.*)$`, 'm'));
  return m ? m[1].trim().replace(/^["']|["']$/g, '') : undefined;
}

const project = mainCheckout();
const profilePath = path.join(project, 'src', 'candidate-profile.js');
if (!existsSync(profilePath)) {
  console.error(`No candidate profile at ${profilePath}. Run /job-hunt-setup first.`);
  process.exit(1);
}
const { CANDIDATE_PROFILE = '' } = await import(profilePath);

const name = (CANDIDATE_PROFILE.match(/^CANDIDATE:\s*(.+)$/m) || [])[1]?.trim();
const targets = arg('targets')
  || (CANDIDATE_PROFILE.match(/^TARGET ROLES[^\n]*?[—-]\s*([^\n]+?):?\s*$/m) || [])[1]?.trim();
const email = arg('email') || process.env.USER_EMAIL || envFileValue(path.join(project, '.env'), 'USER_EMAIL');

const src = path.join(repoRoot, '.claude', 'scheduled-task', 'SKILL.md');
const dest = arg('dest') || path.join(homedir(), '.claude', 'scheduled-tasks', 'daily-job-hunt', 'SKILL.md');

let text = readFileSync(src, 'utf8').replaceAll('<YOUR_PROJECT_PATH>', project);
const warnings = [];
if (name) text = text.replaceAll('<CANDIDATE_NAME>', name); else warnings.push('no "CANDIDATE:" line in profile');
if (targets) text = text.replaceAll('<TARGET_ROLES_AND_INDUSTRIES>', targets); else warnings.push('no TARGET ROLES heading; pass --targets');
if (email) text = text.replaceAll('your.email@gmail.com', email); else warnings.push('no email; pass --email (needed to classify outbound thank-you notes)');

const left = [...new Set(text.match(/<YOUR_[A-Z_]+>|<CANDIDATE_NAME>|<TARGET_ROLES_AND_INDUSTRIES>|your\.email@gmail\.com/g) || [])];

console.log(`source:  ${path.relative(process.cwd(), src) || src}`);
console.log(`dest:    ${dest}`);
console.log(`project: ${project}`);
console.log(`filled:  name=${name ? 'yes' : 'NO'} targets=${targets ? 'yes' : 'NO'} email=${email ? 'yes' : 'NO'}`);
for (const w of warnings) console.warn(`warning: ${w}`);
if (left.length) console.warn(`unfilled placeholders: ${left.join(', ')}`);

if (DRY) { console.log('dry run: nothing written'); process.exit(0); }

mkdirSync(path.dirname(dest), { recursive: true });
if (existsSync(dest)) {
  const backup = `${dest}.bak-${new Date().toISOString().slice(0, 10)}`;
  copyFileSync(dest, backup);
  console.log(`backup:  ${backup}`);
}
writeFileSync(dest, text);
console.log('installed ✓');
