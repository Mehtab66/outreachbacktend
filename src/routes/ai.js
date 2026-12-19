// AI outreach API: briefs, smart import, company research review, personalised email review,
// and creating campaigns from what you approved. Nothing here sends email by itself.
import { Router } from 'express';
import multer from 'multer';
import { parse } from 'csv-parse/sync';
import ExcelJS from 'exceljs';
import { many, one, query, tx, logEvent } from '../db.js';
import { HttpError } from '../lib/auth.js';
import { config } from '../config.js';
import { aiConfigured, aiMock } from '../services/ai.js';
import { mapHeaders, writeGeneralSequence, normaliseResearch, DEFAULT_STEP_COUNT, FIELDS } from '../services/aiTasks.js';
import { enqueue, aiUsage } from '../services/aiQueue.js';
import { ruleMapHeaders, applyMapping, EMAIL_RE, domainFromWebsite, emailDomain, isFreeEmail, nameFromDomain } from '../lib/fields.js';
import { enrollContacts } from './campaigns.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const DEFAULT_DELAYS = [0, 3, 4, 5]; // first email, then follow-ups after 3, 4 and 5 more days

/* Every /<thing>/:id route only works on the current user's own records */
function ownGuard(table, label) {
  return async (req, res, next) => {
    try {
      if (!/^\d+$/.test(req.params.id)) return next(); // e.g. /companies/research
      const own = await one(`SELECT id FROM ${table} WHERE id=$1 AND user_id=$2`, [req.params.id, req.uid]);
      if (!own) return res.status(404).json({ error: `${label} not found` });
      next();
    } catch (err) { next(err); }
  };
}
router.use('/briefs/:id', ownGuard('briefs', 'Brief'));
router.use('/companies/:id', ownGuard('companies', 'Company'));
router.use('/drafts/:id', ownGuard('contact_drafts', 'Draft'));
router.use('/imports/:id', ownGuard('imports', 'Import'));

/* =========================== Status =========================== */
router.get('/status', async (req, res) => {
  const companies = await one(`SELECT ${['new', 'queued', 'researching', 'review', 'approved', 'rejected', 'failed'].map((s) => `count(*) FILTER (WHERE status='${s}')::int AS ${s}`).join(', ')} FROM companies WHERE user_id=$1`, [req.uid]);
  const drafts = await one(`SELECT ${['queued', 'writing', 'review', 'approved', 'rejected', 'failed'].map((s) => `count(*) FILTER (WHERE status='${s}')::int AS ${s}`).join(', ')} FROM contact_drafts WHERE user_id=$1`, [req.uid]);
  res.json({
    configured: aiConfigured(),
    mock: aiMock(),
    research_model: config.xaiResearchModel,
    writing_model: config.xaiWritingModel,
    workers: !config.disableAiWorker,
    usage: await aiUsage(30, req.uid),
    companies,
    drafts,
    briefs: (await one('SELECT count(*)::int AS n FROM briefs WHERE user_id=$1', [req.uid])).n,
    sequences_pending: await many(`SELECT c.id, c.name, (SELECT count(*) FROM enrollments e WHERE e.campaign_id=c.id)::int AS contacts
                                   FROM campaigns c WHERE c.user_id=$1 AND c.sequence_review='pending' ORDER BY c.created_at DESC`, [req.uid]),
  });
});

/* =========================== Briefs =========================== */
const BRIEF_FIELDS = ['name', 'product', 'audience', 'goal', 'value_props', 'tone', 'website', 'extra'];

router.get('/briefs', async (req, res) => {
  res.json(await many(`SELECT b.*, (SELECT count(*) FROM campaigns c WHERE c.brief_id=b.id)::int AS campaigns FROM briefs b WHERE b.user_id=$1 ORDER BY b.updated_at DESC`, [req.uid]));
});

router.post('/briefs', async (req, res) => {
  const b = req.body || {};
  if (!String(b.name || '').trim()) throw new HttpError(400, 'Give the brief a name');
  if (!String(b.product || '').trim()) throw new HttpError(400, 'Describe what you are marketing');
  const row = await one(
    `INSERT INTO briefs (${BRIEF_FIELDS.join(',')}, user_id) VALUES (${BRIEF_FIELDS.map((_, i) => `$${i + 1}`).join(',')}, $${BRIEF_FIELDS.length + 1}) RETURNING *`,
    [...BRIEF_FIELDS.map((f) => String(b[f] ?? (f === 'tone' ? 'Friendly, short and professional' : ''))), req.uid]
  );
  res.status(201).json(row);
});

router.put('/briefs/:id', async (req, res) => {
  const b = req.body || {};
  const sets = []; const vals = [req.params.id];
  for (const f of BRIEF_FIELDS) if (b[f] !== undefined) { vals.push(String(b[f])); sets.push(`${f}=$${vals.length}`); }
  const row = await one(`UPDATE briefs SET ${sets.join(', ') || 'name=name'}, updated_at=now() WHERE id=$1 RETURNING *`, vals);
  if (!row) throw new HttpError(404, 'Brief not found');
  res.json(row);
});

router.delete('/briefs/:id', async (req, res) => {
  await query('DELETE FROM briefs WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

/* =========================== Smart import =========================== */
async function readRows(file) {
  const name = (file.originalname || '').toLowerCase();
  if (name.endsWith('.xlsx')) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(file.buffer);
    const ws = wb.worksheets[0];
    if (!ws) throw new HttpError(400, 'The Excel file has no sheets');
    const cell = (c) => {
      const v = c.value;
      if (v == null) return '';
      if (typeof v === 'object') return v.text || v.hyperlink || (v.richText ? v.richText.map((r) => r.text).join('') : v.result ?? '');
      return String(v);
    };
    const headerRow = ws.getRow(1);
    const headers = [];
    headerRow.eachCell({ includeEmpty: true }, (c, i) => { headers[i - 1] = cell(c).trim() || `Column ${i}`; });
    const rows = [];
    ws.eachRow((row, n) => {
      if (n === 1) return;
      const obj = {};
      headers.forEach((h, i) => { obj[h] = cell(row.getCell(i + 1)).trim(); });
      if (Object.values(obj).some(Boolean)) rows.push(obj);
    });
    return { headers, rows };
  }
  if (name.endsWith('.xls')) throw new HttpError(400, 'Old .xls files are not supported. Save it as .xlsx or .csv first.');
  const text = file.buffer.toString('utf8');
  const delimiter = name.endsWith('.tsv') || (text.split('\n')[0].split('\t').length > text.split('\n')[0].split(',').length) ? '\t' : ',';
  let rows;
  try {
    rows = parse(text, { columns: (h) => h.map((x, i) => String(x).trim() || `Column ${i + 1}`), bom: true, skip_empty_lines: true, trim: true, relax_column_count: true, delimiter });
  } catch (err) {
    throw new HttpError(400, `Could not read the file: ${err.message}`);
  }
  const headers = rows.length ? Object.keys(rows[0]) : [];
  return { headers, rows };
}

// Step 1: upload -> headers, sample rows and a suggested column mapping (AI if available)
router.post('/import/preview', upload.single('file'), async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Upload a CSV or Excel file');
  const { headers, rows } = await readRows(req.file);
  if (!headers.length || !rows.length) throw new HttpError(400, 'The file is empty');
  let mapping = ruleMapHeaders(headers);
  let source = 'rules';
  let aiError = null;
  if (aiConfigured()) {
    try { mapping = (await mapHeaders(headers, rows)).mapping; source = 'ai'; } catch (err) { aiError = err.message; }
  }
  res.json({ filename: req.file.originalname, headers, sample: rows.slice(0, 5), row_count: rows.length, mapping, source, ai_error: aiError, fields: FIELDS });
});

// Step 2: import with the (reviewed) mapping -> contacts + companies + a summary
router.post('/import/commit', upload.single('file'), async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Upload the file again');
  let mapping;
  try { mapping = JSON.parse(req.body.mapping || '{}'); } catch { throw new HttpError(400, 'Bad column mapping'); }
  if (!Object.values(mapping).includes('email')) throw new HttpError(400, 'Choose which column has the email address');
  const briefId = req.body.brief_id && (await one('SELECT id FROM briefs WHERE id=$1 AND user_id=$2', [Number(req.body.brief_id), req.uid])) ? Number(req.body.brief_id) : null;
  const guess = req.body.guess_company !== 'false';
  const extraTags = String(req.body.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
  const { rows } = await readRows(req.file);

  const s = { total_rows: rows.length, created: 0, updated: 0, invalid: [], duplicates_in_file: 0, with_company: 0, without_company: 0, guessed_from_email: 0, free_email: 0, new_companies: 0, unique_companies: 0 };
  const companyIds = new Set();
  const seen = new Set();

  const importId = await tx(async (c) => {
    const { rows: [imp] } = await c.query('INSERT INTO imports (filename, brief_id, mapping, user_id) VALUES ($1,$2,$3,$4) RETURNING id', [req.file.originalname, briefId, mapping, req.uid]);
    const importTag = `import-${imp.id}`;

    for (const [i, raw] of rows.entries()) {
      const r = applyMapping(raw, mapping);
      if (!EMAIL_RE.test(r.email)) { if (s.invalid.length < 50) s.invalid.push({ row: i + 2, email: r.email }); else s.invalid.push(null); continue; }
      if (seen.has(r.email)) { s.duplicates_in_file++; continue; }
      seen.add(r.email);
      if (isFreeEmail(r.email)) s.free_email++;

      // Work out the company
      let domain = domainFromWebsite(r.website);
      let companyName = r.company || '';
      if (!domain && guess) domain = emailDomain(r.email);
      if (!companyName && domain && guess) { companyName = nameFromDomain(domain); s.guessed_from_email++; }
      if (!r.website && domain) r.website = `https://${domain}`;

      let companyId = null;
      if (companyName || domain) {
        const existing = domain
          ? (await c.query('SELECT id FROM companies WHERE user_id=$2 AND lower(domain)=lower($1)', [domain, req.uid])).rows[0]
          : (await c.query('SELECT id FROM companies WHERE user_id=$2 AND domain IS NULL AND lower(name)=lower($1)', [companyName, req.uid])).rows[0];
        if (existing) companyId = existing.id;
        else {
          const { rows: [co] } = await c.query(
            'INSERT INTO companies (name, domain, website, brief_id, user_id) VALUES ($1,$2,$3,$4,$5) RETURNING id',
            [companyName || nameFromDomain(domain), domain, r.website || '', briefId, req.uid]
          );
          companyId = co.id;
          s.new_companies++;
        }
        companyIds.add(companyId);
      }
      companyId ? s.with_company++ : s.without_company++;
      const tags = [...new Set([...extraTags, importTag, companyId ? 'has-company' : 'no-company'])];

      const { rows: [row] } = await c.query(
        `INSERT INTO contacts (email, first_name, last_name, company, title, website, phone, custom, tags, company_id, import_id, user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (user_id, (lower(email))) DO UPDATE SET
           first_name = COALESCE(NULLIF(EXCLUDED.first_name,''), contacts.first_name),
           last_name  = COALESCE(NULLIF(EXCLUDED.last_name,''),  contacts.last_name),
           company    = COALESCE(NULLIF(EXCLUDED.company,''),    contacts.company),
           title      = COALESCE(NULLIF(EXCLUDED.title,''),      contacts.title),
           website    = COALESCE(NULLIF(EXCLUDED.website,''),    contacts.website),
           phone      = COALESCE(NULLIF(EXCLUDED.phone,''),      contacts.phone),
           custom     = contacts.custom || EXCLUDED.custom,
           tags       = ARRAY(SELECT DISTINCT unnest(contacts.tags || EXCLUDED.tags)),
           company_id = COALESCE(EXCLUDED.company_id, contacts.company_id),
           import_id  = EXCLUDED.import_id
         RETURNING (xmax = 0) AS inserted`,
        [r.email, r.first_name || '', r.last_name || '', companyName, r.title || '', r.website || '', r.phone || '', r.custom, tags, companyId, imp.id, req.uid]
      );
      row.inserted ? s.created++ : s.updated++;
    }
    s.unique_companies = companyIds.size;
    s.invalid_count = s.invalid.length;
    s.invalid = s.invalid.filter(Boolean);
    s.valid = s.with_company + s.without_company;
    await c.query('UPDATE imports SET summary=$2 WHERE id=$1', [imp.id, s]);
    return imp.id;
  });
  res.json({ import_id: importId, summary: s, ai: aiConfigured() });
});

router.get('/imports/:id', async (req, res) => {
  const imp = await one('SELECT * FROM imports WHERE id=$1', [req.params.id]);
  if (!imp) throw new HttpError(404, 'Import not found');
  res.json(imp);
});

/* =========================== Company research =========================== */
const COMPANY_STATUSES = ['new', 'queued', 'researching', 'review', 'approved', 'rejected', 'failed'];

router.get('/companies', async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(200, Number(req.query.limit) || 50);
  const params = [req.uid];
  const where = ['co.user_id=$1'];
  if (req.query.import_id) { params.push(Number(req.query.import_id)); where.push(`EXISTS (SELECT 1 FROM contacts ct WHERE ct.company_id=co.id AND ct.import_id=$${params.length})`); }
  if (req.query.search) { params.push(`%${req.query.search}%`); where.push(`(co.name ILIKE $${params.length} OR co.domain ILIKE $${params.length})`); }
  if (req.query.fit) { params.push(req.query.fit); where.push(`co.research->>'fit' = $${params.length}`); }
  const base = where.join(' AND ');
  const counts = await one(`SELECT count(*)::int AS all, ${COMPANY_STATUSES.map((s) => `count(*) FILTER (WHERE co.status='${s}')::int AS ${s}`).join(', ')} FROM companies co WHERE ${base}`, params);
  const status = COMPANY_STATUSES.includes(req.query.status) ? req.query.status : null;
  const w = status ? `${base} AND co.status='${status}'` : base;
  const total = (await one(`SELECT count(*)::int AS n FROM companies co WHERE ${w}`, params)).n;
  params.push(limit, (page - 1) * limit);
  const rows = await many(
    `SELECT co.*, b.name AS brief_name,
       (SELECT count(*) FROM contacts ct WHERE ct.company_id=co.id)::int AS contact_count,
       (SELECT count(*) FROM contact_drafts d WHERE d.company_id=co.id AND d.status='approved')::int AS approved_drafts
     FROM companies co LEFT JOIN briefs b ON b.id=co.brief_id
     WHERE ${w}
     ORDER BY CASE co.status WHEN 'review' THEN 0 WHEN 'failed' THEN 1 WHEN 'researching' THEN 2 WHEN 'queued' THEN 3 WHEN 'new' THEN 4 WHEN 'approved' THEN 5 ELSE 6 END, co.id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  res.json({ rows, total, page, limit, counts });
});

router.get('/companies/:id', async (req, res) => {
  const company = await one('SELECT co.*, b.name AS brief_name FROM companies co LEFT JOIN briefs b ON b.id=co.brief_id WHERE co.id=$1', [req.params.id]);
  if (!company) throw new HttpError(404, 'Company not found');
  const contacts = await many(
    `SELECT ct.id, ct.email, ct.first_name, ct.last_name, ct.title, ct.unsubscribed_at, ct.bounced_at,
       d.id AS draft_id, d.status AS draft_status
     FROM contacts ct LEFT JOIN contact_drafts d ON d.contact_id=ct.id AND d.brief_id=$2
     WHERE ct.company_id=$1 ORDER BY ct.id`, [company.id, company.brief_id]);
  res.json({ company, contacts });
});

router.put('/companies/:id', async (req, res) => {
  const co = await one('SELECT * FROM companies WHERE id=$1', [req.params.id]);
  if (!co) throw new HttpError(404, 'Company not found');
  const b = req.body || {};
  const research = b.research ? normaliseResearch({ ...(co.research || {}), ...b.research }) : co.research;
  const edited = co.ai_research ? JSON.stringify(research) !== JSON.stringify(normaliseResearch(co.ai_research)) : false;
  const row = await one(
    `UPDATE companies SET name=COALESCE($2,name), website=COALESCE($3,website), research=$4, edited=$5 WHERE id=$1 RETURNING *`,
    [co.id, b.name || null, b.website ?? null, research, edited && !!co.ai_research]
  );
  res.json(row);
});

// Queue research for some companies (ids) or all companies with a given status
router.post('/companies/research', async (req, res) => {
  const b = req.body || {};
  if (!aiConfigured()) throw new HttpError(400, 'AI is not set up yet. Add XAI_API_KEY to server/.env and restart the server.');
  const brief = await one('SELECT id FROM briefs WHERE id=$1 AND user_id=$2', [b.brief_id, req.uid]);
  if (!brief) throw new HttpError(400, 'Choose which brief (product) to research for');
  let ids = (b.ids || []).map(Number).filter(Boolean);
  if (!ids.length && b.status) ids = (await many('SELECT id FROM companies WHERE status=$1 AND user_id=$2', [b.status, req.uid])).map((r) => r.id);
  if (!ids.length && b.import_id) ids = (await many(`SELECT DISTINCT company_id AS id FROM contacts WHERE import_id=$1 AND user_id=$2 AND company_id IS NOT NULL`, [b.import_id, req.uid])).map((r) => r.id);
  ids = (await many(`SELECT id FROM companies WHERE id = ANY($1) AND user_id=$2 AND status NOT IN ('queued','researching')`, [ids, req.uid])).map((r) => r.id);
  await query(`UPDATE companies SET status='queued', brief_id=$2, error=NULL WHERE id = ANY($1)`, [ids, brief.id]);
  const queued = await enqueue('research_company', ids);
  res.json({ queued });
});

async function setCompanyStatus(ids, status, uid) {
  const { rowCount } = await query(
    `UPDATE companies SET status=$2, reviewed_at=now() WHERE id = ANY($1) AND user_id=$3 AND research IS NOT NULL AND status IN ('review','approved','rejected')`,
    [ids, status, uid]
  );
  return rowCount;
}
router.post('/companies/approve', async (req, res) => res.json({ updated: await setCompanyStatus((req.body.ids || []).map(Number), 'approved', req.uid) }));
router.post('/companies/reject', async (req, res) => res.json({ updated: await setCompanyStatus((req.body.ids || []).map(Number), 'rejected', req.uid) }));
router.post('/companies/:id/approve', async (req, res) => {
  if (!(await setCompanyStatus([Number(req.params.id)], 'approved', req.uid))) throw new HttpError(400, 'Only researched companies can be approved');
  res.json({ ok: true });
});
router.post('/companies/:id/reject', async (req, res) => {
  if (!(await setCompanyStatus([Number(req.params.id)], 'rejected', req.uid))) throw new HttpError(400, 'Only researched companies can be rejected');
  res.json({ ok: true });
});
router.post('/companies/:id/undo', async (req, res) => {
  await query(`UPDATE companies SET status='review', reviewed_at=NULL WHERE id=$1 AND status IN ('approved','rejected')`, [req.params.id]);
  res.json({ ok: true });
});

/* =========================== Personalised emails =========================== */
const DRAFT_STATUSES = ['queued', 'writing', 'review', 'approved', 'rejected', 'failed'];

// Write emails for contacts at approved companies
router.post('/drafts/generate', async (req, res) => {
  const b = req.body || {};
  if (!aiConfigured()) throw new HttpError(400, 'AI is not set up yet. Add XAI_API_KEY to server/.env and restart the server.');
  const brief = await one('SELECT id FROM briefs WHERE id=$1 AND user_id=$2', [b.brief_id, req.uid]);
  if (!brief) throw new HttpError(400, 'Choose a brief');
  const params = [brief.id, req.uid];
  let filter = `co.status='approved' AND co.user_id=$2 AND ct.user_id=$2`;
  if (b.company_ids?.length) { params.push(b.company_ids.map(Number)); filter += ` AND co.id = ANY($${params.length})`; }
  if (b.contact_ids?.length) { params.push(b.contact_ids.map(Number)); filter += ` AND ct.id = ANY($${params.length})`; }
  const targets = await many(
    `SELECT ct.id AS contact_id, co.id AS company_id FROM contacts ct JOIN companies co ON co.id=ct.company_id
     WHERE ${filter} AND ct.unsubscribed_at IS NULL AND ct.bounced_at IS NULL
       AND NOT EXISTS (SELECT 1 FROM contact_drafts d WHERE d.contact_id=ct.id AND d.brief_id=$1 AND d.status IN ('approved','queued','writing','review'))`,
    params
  );
  const ids = [];
  for (const t of targets) {
    const d = await one(
      `INSERT INTO contact_drafts (contact_id, company_id, brief_id, status) VALUES ($1,$2,$3,'queued')
       ON CONFLICT (contact_id, brief_id) DO UPDATE SET status='queued', error=NULL, company_id=EXCLUDED.company_id RETURNING id`,
      [t.contact_id, t.company_id, brief.id]
    );
    ids.push(d.id);
  }
  const queued = await enqueue('write_emails', ids);
  res.json({ queued });
});

router.get('/drafts', async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(100, Number(req.query.limit) || 30);
  const params = [req.uid];
  const where = ['d.user_id=$1'];
  if (req.query.brief_id) { params.push(Number(req.query.brief_id)); where.push(`d.brief_id=$${params.length}`); }
  if (req.query.company_id) { params.push(Number(req.query.company_id)); where.push(`d.company_id=$${params.length}`); }
  if (req.query.search) { params.push(`%${req.query.search}%`); where.push(`(ct.email ILIKE $${params.length} OR ct.first_name ILIKE $${params.length} OR co.name ILIKE $${params.length})`); }
  const base = where.join(' AND ');
  const from = 'FROM contact_drafts d JOIN contacts ct ON ct.id=d.contact_id LEFT JOIN companies co ON co.id=d.company_id';
  const counts = await one(`SELECT count(*)::int AS all, ${DRAFT_STATUSES.map((s) => `count(*) FILTER (WHERE d.status='${s}')::int AS ${s}`).join(', ')} ${from} WHERE ${base}`, params);
  const status = DRAFT_STATUSES.includes(req.query.status) ? req.query.status : null;
  const w = status ? `${base} AND d.status='${status}'` : base;
  const total = (await one(`SELECT count(*)::int AS n ${from} WHERE ${w}`, params)).n;
  params.push(limit, (page - 1) * limit);
  const rows = await many(
    `SELECT d.*, ct.email, ct.first_name, ct.last_name, ct.title, co.name AS company_name, co.research->>'fit' AS fit, b.name AS brief_name,
       EXISTS (SELECT 1 FROM enrollments e JOIN campaigns c ON c.id=e.campaign_id WHERE e.contact_id=d.contact_id AND c.kind='personalized' AND c.brief_id=d.brief_id) AS in_campaign
     ${from} LEFT JOIN briefs b ON b.id=d.brief_id
     WHERE ${w} ORDER BY CASE d.status WHEN 'review' THEN 0 WHEN 'failed' THEN 1 WHEN 'writing' THEN 2 WHEN 'queued' THEN 3 WHEN 'approved' THEN 4 ELSE 5 END, d.id
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  res.json({ rows, total, page, limit, counts });
});

router.put('/drafts/:id', async (req, res) => {
  const d = await one('SELECT * FROM contact_drafts WHERE id=$1', [req.params.id]);
  if (!d) throw new HttpError(404, 'Draft not found');
  const steps = (req.body.steps || []).map((s, i) => ({ subject: i === 0 ? String(s.subject || '') : '', body: String(s.body || '') }));
  if (!steps.length || steps.some((s) => !s.body.trim())) throw new HttpError(400, 'Every email needs some text');
  if (!steps[0].subject.trim()) throw new HttpError(400, 'The first email needs a subject');
  const row = await one(
    `UPDATE contact_drafts SET steps=$2, edited=$3 WHERE id=$1 RETURNING *`,
    [d.id, JSON.stringify(steps), JSON.stringify(steps) !== JSON.stringify(d.ai_steps)]
  );
  res.json(row);
});

async function setDraftStatus(ids, status, uid) {
  const { rowCount } = await query(
    `UPDATE contact_drafts SET status=$2, reviewed_at=now() WHERE id = ANY($1) AND user_id=$3 AND status IN ('review','approved','rejected') AND jsonb_array_length(steps) > 0`,
    [ids, status, uid]
  );
  return rowCount;
}
router.post('/drafts/approve', async (req, res) => res.json({ updated: await setDraftStatus((req.body.ids || []).map(Number), 'approved', req.uid) }));
router.post('/drafts/:id/approve', async (req, res) => res.json({ updated: await setDraftStatus([Number(req.params.id)], 'approved', req.uid) }));
router.post('/drafts/:id/reject', async (req, res) => res.json({ updated: await setDraftStatus([Number(req.params.id)], 'rejected', req.uid) }));
router.post('/drafts/:id/undo', async (req, res) => {
  await query(`UPDATE contact_drafts SET status='review', reviewed_at=NULL WHERE id=$1 AND status IN ('approved','rejected')`, [req.params.id]);
  res.json({ ok: true });
});
router.post('/drafts/:id/regenerate', async (req, res) => {
  if (!aiConfigured()) throw new HttpError(400, 'AI is not set up yet');
  await query(`UPDATE contact_drafts SET status='queued', error=NULL WHERE id=$1 AND status NOT IN ('queued','writing')`, [req.params.id]);
  res.json({ queued: await enqueue('write_emails', [Number(req.params.id)]) });
});

/* =========================== Campaigns from AI work =========================== */

// Write one general sequence (returned for review, not saved)
router.post('/general-sequence', async (req, res) => {
  const brief = await one('SELECT * FROM briefs WHERE id=$1 AND user_id=$2', [req.body?.brief_id, req.uid]);
  if (!brief) throw new HttpError(400, 'Choose a brief');
  const { steps } = await writeGeneralSequence({ brief, stepCount: Number(req.body.steps) || DEFAULT_STEP_COUNT, audienceNote: req.body.audience_note || '' });
  res.json({ steps: steps.map((s, i) => ({ ...s, delay_days: DEFAULT_DELAYS[i] ?? 4, thread_reply: i > 0 })) });
});

// Track A: campaign for people WITHOUT a company. AI writes the sequence; it stays a draft for you to review.
router.post('/campaigns/general', async (req, res) => {
  const b = req.body || {};
  const brief = await one('SELECT * FROM briefs WHERE id=$1 AND user_id=$2', [b.brief_id, req.uid]);
  if (!brief) throw new HttpError(400, 'Choose a brief');
  let steps = null;
  let aiError = null;
  if (aiConfigured()) {
    try { steps = (await writeGeneralSequence({ brief, audienceNote: b.audience_note || '' })).steps; } catch (err) { aiError = err.message; }
  }
  const campaign = await tx(async (c) => {
    const { rows: [row] } = await c.query(
      `INSERT INTO campaigns (name, description, kind, brief_id, timezone, sequence_review, user_id) VALUES ($1,$2,'standard',$3,$4,'pending',$5) RETURNING *`,
      [b.name || `${brief.name} – no company`, `People without a company. Brief: ${brief.name}. ${brief.goal}`.trim(), brief.id, b.timezone || 'UTC', req.uid]
    );
    const list = steps || [
      { subject: 'Quick question, {{first_name|there}}', body: `Hi {{first_name|there}},\n\n${brief.product}\n\nWould a short call be useful?` },
      ...DEFAULT_DELAYS.slice(1).map(() => ({ subject: '', body: 'Hi {{first_name|there}},\n\nJust following up on my last note. Worth a quick chat?' })),
    ];
    for (const [i, s] of list.entries()) {
      await c.query(`INSERT INTO sequence_steps (campaign_id, step_number, delay_days, subject, body, thread_reply) VALUES ($1,$2,$3,$4,$5,$6)`,
        [row.id, i + 1, DEFAULT_DELAYS[i] ?? 4, s.subject, s.body, i > 0]);
    }
    const mb = (await c.query('SELECT id FROM mailboxes WHERE is_active AND user_id=$1 ORDER BY id', [req.uid])).rows;
    for (const m of mb) await c.query('INSERT INTO campaign_mailboxes VALUES ($1,$2) ON CONFLICT DO NOTHING', [row.id, m.id]);
    return row;
  });
  const contactIds = b.import_id
    ? (await many(`SELECT id FROM contacts WHERE import_id=$1 AND user_id=$2 AND company_id IS NULL`, [b.import_id, req.uid])).map((r) => r.id)
    : (await many(`SELECT id FROM contacts WHERE user_id=$1 AND company_id IS NULL`, [req.uid])).map((r) => r.id);
  const enrolled = await enrollContacts(campaign.id, contactIds);
  res.status(201).json({ campaign_id: campaign.id, enrolled, ai_written: !!steps, ai_error: aiError });
});

// Track B: campaign that sends each contact their own APPROVED emails
router.post('/campaigns/personalized', async (req, res) => {
  const b = req.body || {};
  const brief = await one('SELECT * FROM briefs WHERE id=$1 AND user_id=$2', [b.brief_id, req.uid]);
  if (!brief) throw new HttpError(400, 'Choose a brief');
  const delays = Array.isArray(b.delays) && b.delays.length ? b.delays.map((d) => Math.max(0, Number(d) || 0)) : DEFAULT_DELAYS;
  const campaign = await tx(async (c) => {
    const { rows: [row] } = await c.query(
      `INSERT INTO campaigns (name, description, kind, brief_id, timezone, user_id) VALUES ($1,$2,'personalized',$3,$4,$5) RETURNING *`,
      [b.name || `${brief.name} – researched companies`, b.description || `Researched companies with personalised, human-reviewed emails. ${brief.goal}`.trim(), brief.id, b.timezone || 'UTC', req.uid]
    );
    for (const [i, d] of delays.entries()) {
      await c.query(`INSERT INTO sequence_steps (campaign_id, step_number, delay_days, subject, body, thread_reply) VALUES ($1,$2,$3,'','',$4)`, [row.id, i + 1, d, i > 0]);
    }
    const mb = (await c.query('SELECT id FROM mailboxes WHERE is_active AND user_id=$1 ORDER BY id', [req.uid])).rows;
    for (const m of mb) await c.query('INSERT INTO campaign_mailboxes VALUES ($1,$2) ON CONFLICT DO NOTHING', [row.id, m.id]);
    return row;
  });
  const ids = (await many(`SELECT contact_id FROM contact_drafts WHERE brief_id=$1 AND user_id=$2 AND status='approved'`, [brief.id, req.uid])).map((r) => r.contact_id);
  const enrolled = await enrollContacts(campaign.id, ids);
  await logEvent('campaign_created', { campaignId: campaign.id, meta: { kind: 'personalized', enrolled } });
  res.status(201).json({ campaign_id: campaign.id, enrolled });
});

export default router;
