import { Router } from 'express';
import multer from 'multer';
import { readSpreadsheet } from '../lib/spreadsheet.js';
import { many, one, query, tx } from '../db.js';
import { HttpError } from '../lib/auth.js';
import { isLinkedinUrl, normLinkedin } from '../lib/fields.js';
import { enrollContacts } from './campaigns.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

const ALIASES = {
  email: ['email', 'e_mail', 'email_address', 'mail', 'work_email'],
  first_name: ['first_name', 'firstname', 'first', 'given_name'],
  last_name: ['last_name', 'lastname', 'last', 'surname', 'family_name'],
  company: ['company', 'company_name', 'organization', 'organisation', 'account', 'business'],
  title: ['title', 'job_title', 'position', 'role', 'designation'],
  website: ['website', 'domain', 'url', 'company_website'],
  linkedin: ['linkedin', 'linkedin_url', 'linkedin_profile', 'linkedin_link', 'linkedin_profile_url', 'profile_url', 'li_url'],
  phone: ['phone', 'phone_number', 'mobile', 'telephone'],
};
const norm = (h) => String(h).trim().toLowerCase().replace(/[\s\-/.]+/g, '_');

function mapRow(row) {
  const out = { custom: {} };
  const used = new Set();
  const keys = Object.keys(row);
  for (const [field, names] of Object.entries(ALIASES)) {
    const k = keys.find((key) => names.includes(norm(key)));
    if (k) { out[field] = String(row[k] ?? '').trim(); used.add(k); }
  }
  const nameKey = keys.find((k) => ['name', 'full_name', 'contact_name'].includes(norm(k)));
  if (nameKey && !out.first_name) {
    const [first, ...rest] = String(row[nameKey] || '').trim().split(/\s+/);
    out.first_name = first || '';
    out.last_name = out.last_name || rest.join(' ');
    used.add(nameKey);
  }
  for (const k of keys) if (!used.has(k) && String(row[k] ?? '').trim() !== '') out.custom[norm(k)] = String(row[k]).trim();
  if (out.website && isLinkedinUrl(out.website)) { if (!out.linkedin) out.linkedin = out.website; out.website = ''; }
  out.linkedin = normLinkedin(out.linkedin);
  return out;
}

const STATUS_FILTER = {
  all: 'TRUE',
  subscribed: 'c.unsubscribed_at IS NULL AND c.bounced_at IS NULL',
  unsubscribed: 'c.unsubscribed_at IS NOT NULL',
  bounced: 'c.bounced_at IS NOT NULL',
  replied: 'EXISTS (SELECT 1 FROM enrollments e WHERE e.contact_id=c.id AND e.replied_at IS NOT NULL)',
};

router.get('/', async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(200, Number(req.query.limit) || 50);
  const params = [req.uid];
  const where = ['c.user_id=$1', STATUS_FILTER[req.query.status] || 'TRUE'];
  if (req.query.search) {
    params.push(`%${req.query.search}%`);
    where.push(`(c.email ILIKE $${params.length} OR c.first_name ILIKE $${params.length} OR c.last_name ILIKE $${params.length} OR c.company ILIKE $${params.length})`);
  }
  if (req.query.tag) { params.push(req.query.tag); where.push(`$${params.length} = ANY(c.tags)`); }
  const w = where.join(' AND ');
  const total = (await one(`SELECT count(*)::int AS n FROM contacts c WHERE ${w}`, params)).n;
  params.push(limit, (page - 1) * limit);
  const rows = await many(
    `SELECT c.*,
       (SELECT count(*) FROM messages m WHERE m.contact_id=c.id AND m.status IN ('sent','bounced'))::int AS emails_sent,
       (SELECT coalesce(sum(open_count),0) FROM messages m WHERE m.contact_id=c.id)::int AS opens,
       (SELECT coalesce(sum(click_count),0) FROM messages m WHERE m.contact_id=c.id)::int AS clicks,
       (SELECT max(replied_at) FROM enrollments e WHERE e.contact_id=c.id) AS replied_at,
       (SELECT max(sent_at) FROM messages m WHERE m.contact_id=c.id) AS last_contacted_at
     FROM contacts c WHERE ${w} ORDER BY c.created_at DESC, c.id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  res.json({ rows, total, page, limit });
});

router.get('/tags', async (req, res) => {
  res.json((await many(`SELECT DISTINCT unnest(tags) AS tag FROM contacts WHERE user_id=$1 ORDER BY 1`, [req.uid])).map((r) => r.tag));
});

router.post('/', async (req, res) => {
  const b = req.body || {};
  const email = String(b.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Valid email is required');
  const row = await one(
    `INSERT INTO contacts (email, first_name, last_name, company, title, website, phone, custom, tags, user_id, linkedin)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *`,
    [email, b.first_name || '', b.last_name || '', b.company || '', b.title || '', b.website || '', b.phone || '', b.custom || {}, b.tags || [], req.uid, normLinkedin(b.linkedin)]
  ).catch((e) => { if (e.code === '23505') throw new HttpError(409, 'This email is already in your contacts'); throw e; });
  res.status(201).json(row);
});

router.post('/import', upload.single('file'), async (req, res) => {
  const { rows } = await readSpreadsheet(req.file);
  if (!rows.length) throw new HttpError(400, 'The file has no rows under the header');
  const tags = String(req.body.tags || '').split(',').map((t) => t.trim()).filter(Boolean);
  const result = { total: rows.length, created: 0, updated: 0, invalid: [], duplicates_in_file: 0 };
  const seen = new Set();
  const ids = [];

  await tx(async (c) => {
    for (const [i, raw] of rows.entries()) {
      const r = mapRow(raw);
      const email = (r.email || '').toLowerCase();
      if (!EMAIL_RE.test(email)) { result.invalid.push({ row: i + 2, email: r.email || '' }); continue; }
      if (seen.has(email)) { result.duplicates_in_file++; continue; }
      seen.add(email);
      const { rows: [row] } = await c.query(
        `INSERT INTO contacts (email, first_name, last_name, company, title, website, phone, custom, tags, user_id, linkedin)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (user_id, (lower(email))) DO UPDATE SET
           linkedin   = COALESCE(NULLIF(EXCLUDED.linkedin,''),   contacts.linkedin),
           first_name = COALESCE(NULLIF(EXCLUDED.first_name,''), contacts.first_name),
           last_name  = COALESCE(NULLIF(EXCLUDED.last_name,''),  contacts.last_name),
           company    = COALESCE(NULLIF(EXCLUDED.company,''),    contacts.company),
           title      = COALESCE(NULLIF(EXCLUDED.title,''),      contacts.title),
           website    = COALESCE(NULLIF(EXCLUDED.website,''),    contacts.website),
           phone      = COALESCE(NULLIF(EXCLUDED.phone,''),      contacts.phone),
           custom     = contacts.custom || EXCLUDED.custom,
           tags       = ARRAY(SELECT DISTINCT unnest(contacts.tags || EXCLUDED.tags))
         RETURNING id, (xmax = 0) AS inserted`,
        [email, r.first_name || '', r.last_name || '', r.company || '', r.title || '', r.website || '', r.phone || '', r.custom, tags, req.uid, r.linkedin || '']
      );
      row.inserted ? result.created++ : result.updated++;
      ids.push(row.id);
    }
  });

  if (req.body.campaign_id) {
    const camp = await one('SELECT id FROM campaigns WHERE id=$1 AND user_id=$2', [Number(req.body.campaign_id), req.uid]);
    if (camp) result.enrolled = await enrollContacts(camp.id, ids);
  }
  res.json(result);
});

router.get('/:id', async (req, res) => {
  const contact = await one('SELECT * FROM contacts WHERE id=$1 AND user_id=$2', [req.params.id, req.uid]);
  if (!contact) throw new HttpError(404, 'Contact not found');
  const [enrollments, messages, events, replies] = await Promise.all([
    many(`SELECT e.*, c.name AS campaign_name, mb.email AS mailbox_email,
            (SELECT count(*) FROM sequence_steps s WHERE s.campaign_id=e.campaign_id)::int AS total_steps
          FROM enrollments e JOIN campaigns c ON c.id=e.campaign_id LEFT JOIN mailboxes mb ON mb.id=e.mailbox_id
          WHERE e.contact_id=$1 ORDER BY e.created_at DESC`, [contact.id]),
    many(`SELECT m.id, m.campaign_id, m.step_number, m.subject, m.body_html, m.status, m.sent_at, m.open_count, m.first_opened_at, m.last_opened_at,
            m.click_count, m.first_clicked_at, m.replied_at, m.bounced_at, m.bounce_type, m.bounce_reason, m.error, c.name AS campaign_name, mb.email AS mailbox_email
          FROM messages m LEFT JOIN campaigns c ON c.id=m.campaign_id LEFT JOIN mailboxes mb ON mb.id=m.mailbox_id
          WHERE m.contact_id=$1 ORDER BY m.created_at DESC`, [contact.id]),
    many(`SELECT ev.*, c.name AS campaign_name FROM events ev LEFT JOIN campaigns c ON c.id=ev.campaign_id
          WHERE ev.contact_id=$1 ORDER BY ev.created_at DESC LIMIT 300`, [contact.id]),
    many(`SELECT * FROM replies WHERE contact_id=$1 ORDER BY received_at DESC`, [contact.id]),
  ]);
  res.json({ contact, enrollments, messages, events, replies });
});

router.put('/:id', async (req, res) => {
  const b = req.body || {};
  const row = await one(
    `UPDATE contacts SET first_name=COALESCE($2,first_name), last_name=COALESCE($3,last_name), company=COALESCE($4,company),
       title=COALESCE($5,title), website=COALESCE($6,website), phone=COALESCE($7,phone), custom=COALESCE($8,custom), tags=COALESCE($9,tags),
       linkedin=COALESCE($11,linkedin)
     WHERE id=$1 AND user_id=$10 RETURNING *`,
    [req.params.id, b.first_name, b.last_name, b.company, b.title, b.website, b.phone, b.custom, b.tags, req.uid, b.linkedin === undefined ? null : normLinkedin(b.linkedin)]
  );
  if (!row) throw new HttpError(404, 'Contact not found');
  res.json(row);
});

router.post('/:id/unsubscribe', async (req, res) => {
  if (!(await one('SELECT id FROM contacts WHERE id=$1 AND user_id=$2', [req.params.id, req.uid]))) throw new HttpError(404, 'Contact not found');
  await tx(async (c) => {
    await c.query('UPDATE contacts SET unsubscribed_at=COALESCE(unsubscribed_at, now()) WHERE id=$1', [req.params.id]);
    await c.query(`UPDATE enrollments SET status='unsubscribed', next_send_at=NULL WHERE contact_id=$1 AND status IN ('active','paused')`, [req.params.id]);
    await c.query(`INSERT INTO events (type, contact_id, meta) VALUES ('unsubscribe', $1, '{"manual":true}')`, [req.params.id]);
  });
  res.json({ ok: true });
});

router.post('/:id/resubscribe', async (req, res) => {
  await query('UPDATE contacts SET unsubscribed_at=NULL WHERE id=$1 AND user_id=$2', [req.params.id, req.uid]);
  res.json({ ok: true });
});

router.post('/bulk-delete', async (req, res) => {
  const ids = (req.body.ids || []).map(Number).filter(Boolean);
  const { rowCount } = await query('DELETE FROM contacts WHERE id = ANY($1) AND user_id=$2', [ids, req.uid]);
  res.json({ ok: true, deleted: rowCount });
});

router.delete('/:id', async (req, res) => {
  await query('DELETE FROM contacts WHERE id=$1 AND user_id=$2', [req.params.id, req.uid]);
  res.json({ ok: true });
});

export default router;
