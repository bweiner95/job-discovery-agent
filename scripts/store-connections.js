/**
 * scripts/store-connections.js
 *
 * Two roles depending on subcommand:
 *
 *   node scripts/store-connections.js cache-id <company> <linkedin_id> [<linkedin_url>]
 *     Cache the LinkedIn company ID once. Subsequent connection scrapes
 *     for this company use the cached ID directly.
 *
 *   node scripts/store-connections.js connections
 *     Read a JSON array of { company, target_title, name, headline,
 *     profile_url, degree, is_priority_prior_employer, prior_employer_match }
 *     from stdin and upsert each into the connections table. Returns
 *     summary { inserted, updated, total }.
 *
 * Relevance score is computed per row by the data layer using
 * computeRelevanceScore() so display ordering is consistent.
 */

import {
  upsertConnection,
  setLinkedinCompany,
} from '../src/pipeline/db.js';

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function main() {
  const cmd = process.argv[2];

  if (cmd === 'cache-id') {
    const [, , , company, linkedin_id, linkedin_url] = process.argv;
    if (!company || !linkedin_id) {
      process.stderr.write('Usage: node store-connections.js cache-id <company> <linkedin_id> [<linkedin_url>]\n');
      process.exit(1);
    }
    setLinkedinCompany({ name: company, display_name: company, linkedin_id, linkedin_url });
    process.stdout.write(JSON.stringify({ cached: { company, linkedin_id, linkedin_url: linkedin_url || null } }));
    return;
  }

  if (cmd === 'connections' || !cmd) {
    const raw = await readStdin();
    let items;
    try { items = JSON.parse(raw); }
    catch { process.stderr.write('ERROR: Could not parse JSON\n'); process.exit(1); }
    if (!Array.isArray(items)) {
      process.stderr.write('ERROR: Input must be a JSON array of connection objects\n');
      process.exit(1);
    }

    let count = 0;
    for (const it of items) {
      if (!it.company || !it.name) continue;
      upsertConnection({
        company: it.company,
        target_title: it.target_title ?? null,
        name: it.name,
        headline: it.headline ?? null,
        profile_url: it.profile_url ?? null,
        degree: typeof it.degree === 'number' ? it.degree : Number(it.degree) || null,
        is_priority_prior_employer: !!it.is_priority_prior_employer,
        prior_employer_match: it.prior_employer_match ?? null,
      });
      count++;
    }
    process.stdout.write(JSON.stringify({ processed: count, total_in_input: items.length }));
    return;
  }

  process.stderr.write('Unknown subcommand. Use "cache-id" or "connections".\n');
  process.exit(1);
}

main().catch(err => {
  process.stderr.write(`ERROR: ${err.message}\n${err.stack}\n`);
  process.exit(1);
});
