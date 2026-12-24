// Background queue for AI work, so researching 200 companies doesn't block the app.
// Jobs live in the ai_jobs table; the worker process picks them up a few at a time.
import { query, one, many, pool } from '../db.js';
import { config } from '../config.js';
import { aiConfigured } from './ai.js';
import { researchCompany, researchPerson, writeContactEmails, DEFAULT_STEP_COUNT } from './aiTasks.js';
import { crawlSite, siteDigest, crawlSummary } from './crawler.js';

const addUsage = (a, b = {}) => ({
  input_tokens: (a.input_tokens || 0) + (b.input_tokens || 0),
  output_tokens: (a.output_tokens || 0) + (b.output_tokens || 0),
  search_calls: (a.search_calls || 0) + (b.search_calls || 0),
});

const MAX_ATTEMPTS = 3;
let inFlight = 0;

export async function enqueue(type, refIds) {
  if (!refIds.length) return 0;
  const { rowCount } = await query(
    `INSERT INTO ai_jobs (type, ref_id)
     SELECT $1, x FROM unnest($2::int[]) AS x
     WHERE NOT EXISTS (SELECT 1 FROM ai_jobs j WHERE j.type=$1 AND j.ref_id=x AND j.status IN ('queued','running'))`,
    [type, refIds]
  );
  return rowCount;
}

async function runResearch(job) {
  const company = await one('SELECT * FROM companies WHERE id=$1', [job.ref_id]);
  if (!company) return {};
  const brief = await one('SELECT * FROM briefs WHERE id=$1', [company.brief_id]);
  if (!brief) throw Object.assign(new Error('Pick a brief before researching'), { retryable: false });
  await query(`UPDATE companies SET status='researching', error=NULL WHERE id=$1`, [company.id]);
  const contacts = await many('SELECT first_name, title FROM contacts WHERE company_id=$1 LIMIT 5', [company.id]);
  // Read their website first, so the research is based on what their pages actually say
  const site = company.website || (company.domain ? `https://${company.domain}` : '');
  let crawl = null;
  if (site) {
    try { crawl = await crawlSite(site); } catch (err) { crawl = { pages: [], page_count: 0, error: err.message }; }
    await query(`UPDATE companies SET crawl=$2 WHERE id=$1`, [company.id, crawl.pages ? crawlSummary({ ...crawl, tech: crawl.tech || [], social: crawl.social || [], emails: crawl.emails || [], external_domains: crawl.external_domains || [] }) : null]);
  }
  const { research, sources, usage } = await researchCompany({ company, brief, contacts, siteText: siteDigest(crawl), crawl });
  // Pages we read count as sources too
  const allSources = [...new Set([...(crawl?.pages || []).slice(0, 8).map((p) => p.url), ...sources])].slice(0, 20);
  await query(
    `UPDATE companies SET status='review', research=$2, ai_research=$2, sources=$3, edited=FALSE, researched_at=now(), error=NULL WHERE id=$1`,
    [company.id, research, JSON.stringify(allSources)]
  );
  return usage;
}

async function runWriting(job) {
  const draft = await one('SELECT * FROM contact_drafts WHERE id=$1', [job.ref_id]);
  if (!draft) return {};
  const [contact, company, brief] = await Promise.all([
    one('SELECT * FROM contacts WHERE id=$1', [draft.contact_id]),
    draft.company_id ? one('SELECT * FROM companies WHERE id=$1', [draft.company_id]) : null,
    one('SELECT * FROM briefs WHERE id=$1', [draft.brief_id]),
  ]);
  if (!contact || !brief) return {};
  await query(`UPDATE contact_drafts SET status='writing', error=NULL WHERE id=$1`, [draft.id]);
  let usage = {};
  // Has a LinkedIn link: look the person up first (once; re-writing the emails reuses it)
  let person = draft.person_research;
  if (contact.linkedin && !person) {
    const r = await researchPerson({ contact, company, brief });
    person = r.person;
    usage = addUsage(usage, r.usage);
    await query(`UPDATE contact_drafts SET person_research=$2, person_sources=$3 WHERE id=$1`, [draft.id, person, JSON.stringify(r.sources)]);
  }
  const w = await writeContactEmails({ contact, company, research: company?.research, person, brief, stepCount: DEFAULT_STEP_COUNT });
  const steps = w.steps;
  usage = addUsage(usage, w.usage);
  await query(
    `UPDATE contact_drafts SET status='review', steps=$2, ai_steps=$2, edited=FALSE, generated_at=now(), error=NULL WHERE id=$1`,
    [draft.id, JSON.stringify(steps)]
  );
  return usage;
}

async function markFailed(job, err) {
  const table = job.type === 'research_company' ? 'companies' : 'contact_drafts';
  await query(`UPDATE ${table} SET status='failed', error=$2 WHERE id=$1`, [job.ref_id, err.message.slice(0, 500)]);
}

async function runJob(job) {
  try {
    const usage = job.type === 'research_company' ? await runResearch(job) : await runWriting(job);
    await query(
      `UPDATE ai_jobs SET status='done', finished_at=now(), error=NULL, input_tokens=$2, output_tokens=$3, search_calls=$4 WHERE id=$1`,
      [job.id, usage.input_tokens || 0, usage.output_tokens || 0, usage.search_calls || 0]
    );
  } catch (err) {
    const retry = err.retryable && job.attempts < MAX_ATTEMPTS;
    console.error(`[ai] ${job.type} #${job.ref_id} failed (attempt ${job.attempts}): ${err.message}`);
    if (retry) {
      await query(`UPDATE ai_jobs SET status='queued', error=$2, created_at=now() + ($3 || ' seconds')::interval WHERE id=$1`, [job.id, err.message, String(30 * job.attempts)]);
    } else {
      await query(`UPDATE ai_jobs SET status='failed', error=$2, finished_at=now() WHERE id=$1`, [job.id, err.message]);
      await markFailed(job, err);
    }
  }
}

/** Called every few seconds by the worker. Starts jobs until AI_CONCURRENCY are running. */
export async function aiTick() {
  if (!aiConfigured()) return;
  while (inFlight < config.aiConcurrency) {
    const client = await pool.connect();
    let job;
    try {
      await client.query('BEGIN');
      job = (await client.query(
        `SELECT * FROM ai_jobs WHERE status='queued' AND created_at <= now() ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`
      )).rows[0];
      if (job) {
        await client.query(`UPDATE ai_jobs SET status='running', attempts=attempts+1, started_at=now() WHERE id=$1`, [job.id]);
        job.attempts += 1;
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
    if (!job) return;
    inFlight++;
    runJob(job).finally(() => { inFlight--; });
  }
}

/** After a crash/restart, jobs that were "running" will never finish: put them back in the queue. */
export async function recoverStuckJobs() {
  // Only jobs stuck for 10+ minutes, so a restart of one container doesn't steal another container's running job
  const stuck = await many(`UPDATE ai_jobs SET status='queued' WHERE status='running' AND started_at < now() - interval '10 minutes' RETURNING type, ref_id`);
  const companies = stuck.filter((j) => j.type === 'research_company').map((j) => j.ref_id);
  const drafts = stuck.filter((j) => j.type === 'write_emails').map((j) => j.ref_id);
  if (companies.length) await query(`UPDATE companies SET status='queued' WHERE id = ANY($1) AND status='researching'`, [companies]);
  if (drafts.length) await query(`UPDATE contact_drafts SET status='queued' WHERE id = ANY($1) AND status='writing'`, [drafts]);
}

/** Tokens + searches used, and an estimated cost in USD (based on xAI's public prices, may change). */
export async function aiUsage(days = 30, uid = null) {
  // ai_jobs point at a company or a draft; count only the ones owned by this user
  const own = uid
    ? `AND ((type='research_company' AND ref_id IN (SELECT id FROM companies WHERE user_id=${Number(uid)}))
          OR (type='write_emails' AND ref_id IN (SELECT id FROM contact_drafts WHERE user_id=${Number(uid)})))`
    : '';
  const u = await one(
    `SELECT coalesce(sum(input_tokens),0)::bigint AS input_tokens, coalesce(sum(output_tokens),0)::bigint AS output_tokens,
            coalesce(sum(search_calls),0)::int AS search_calls,
            count(*) FILTER (WHERE type='research_company' AND status='done')::int AS researched,
            count(*) FILTER (WHERE type='write_emails' AND status='done')::int AS written,
            count(*) FILTER (WHERE status IN ('queued','running'))::int AS pending
     FROM ai_jobs WHERE created_at >= now() - ($1 || ' days')::interval ${own}`, [String(days)]);
  // Rough estimate: research model $2/$6 per 1M tokens, writing ~$1.25/$2.50, search $0.005 each. Use the higher rate to be safe.
  u.estimated_cost_usd = Number(((u.input_tokens * 2 + u.output_tokens * 6) / 1e6 + u.search_calls * 0.005).toFixed(2));
  return u;
}
