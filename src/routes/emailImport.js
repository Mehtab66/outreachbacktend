// Import emails you already wrote: one row per contact, with their first email and each follow-up.
// Creates a "write each email myself" campaign with every email filled in. It stays a draft until you launch.
import { Router } from 'express';
import multer from 'multer';
import { readSpreadsheet } from '../lib/spreadsheet.js';
import { many, one, tx } from '../db.js';
import { HttpError } from '../lib/auth.js';
import { ruleField, EMAIL_RE, normKey, isLinkedinUrl, normLinkedin } from '../lib/fields.js';
import { enrollContacts } from './campaigns.js';

const router = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 25 * 1024 * 1024 } });
export const MAX_STEPS = 10;
const CONTACT_FIELDS = ['email', 'first_name', 'last_name', 'full_name', 'company', 'website', 'linkedin', 'title', 'phone'];
const ORDINAL = { first: 1, '1st': 1, initial: 1, opening: 1, opener: 1, intro: 1, second: 2, '2nd': 2, third: 3, '3rd': 3, fourth: 4, '4th': 4, fifth: 5, '5th': 5, sixth: 6, '6th': 6, seventh: 7, '7th': 7, eighth: 8, '8th': 8, ninth: 9, '9th': 9, tenth: 10, '10th': 10 };
const DEFAULT_DELAYS = [0, 3, 4, 5, 5, 6, 7, 7, 7, 7];

/** What one column holds: a contact field, "stepN_subject", "stepN_body", "custom" or "ignore". */
export function detectColumns(headers, rows) {
  const sample = rows.slice(0, 200);
  const info = headers.map((h) => {
    const values = sample.map((r) => String(r[h] ?? '').trim()).filter(Boolean);
    const emailRatio = values.length ? values.filter((v) => EMAIL_RE.test(v.toLowerCase())).length / values.length : 0;
    const avgLen = values.length ? values.reduce((a, v) => a + v.length, 0) / values.length : 0;
    return { h, low: String(h).toLowerCase().replace(/[_\-.]+/g, ' ').replace(/\s+/g, ' ').trim(), emailRatio, avgLen, empty: !values.length };
  });
  const mapping = {};
  const used = new Set();
  let autoFollow = 1; // "Follow up" columns without a number count up from the 2nd email
  for (const c of info) {
    const { low } = c;
    let field = null;
    const isSubject = /\bsubject\b|\bsubj\b|subject line|\bsl\b/.test(low);
    const follow = /follow|\bfu(\b|\d)|f\/u|\bbump\b|reminder|nudge/.test(low);
    const numM = low.match(/(\d+)/);
    let num = numM ? Number(numM[1]) : null;
    if (num === null) for (const [w, n] of Object.entries(ORDINAL)) if (new RegExp(`\\b${w}\\b`).test(low)) { num = n; break; }
    const bodyish = /body|message|\bmsg\b|content|text|copy|e ?mail|\bmail\b|step|touch|template|pitch|follow|\bfu(\b|\d)|initial|opener|opening|intro|first|second|third|fourth|fifth|\b\d+(st|nd|rd|th)\b/.test(low);
    const addressLike = c.emailRatio >= 0.7 || /address/.test(low);

    const asContact = ruleField(c.h);
    const contactish = ['first_name', 'last_name', 'full_name', 'company', 'website', 'linkedin', 'title', 'phone'].includes(asContact)
      && !/body|message|content|copy|subject|follow|step|touch|template|e ?mail\s*#?\s*\d/.test(low) && c.avgLen < 80;
    if (c.empty) field = 'ignore';
    else if (addressLike && !isSubject && c.avgLen < 80) field = 'email';
    else if (contactish) field = asContact;
    else if (follow && !/(email|message|step|touch|mail)\s*#?\s*\d/.test(low)) {
      const n = num !== null ? num + 1 : (isSubject ? autoFollow + 1 : ++autoFollow);
      field = `step${n}_${isSubject ? 'subject' : 'body'}`;
    } else if (num !== null && (bodyish || isSubject)) field = `step${num}_${isSubject ? 'subject' : 'body'}`;
    else if (isSubject) field = 'step1_subject';
    else if (bodyish && c.avgLen >= 40) field = 'step1_body';
    else {
      const r = ruleField(c.h);
      field = r === 'email' ? (c.avgLen >= 40 ? 'step1_body' : 'custom') : r;
    }
    const m = field.match(/^step(\d+)_/);
    if (m && (Number(m[1]) < 1 || Number(m[1]) > MAX_STEPS)) field = 'custom';
    if ((CONTACT_FIELDS.includes(field) || /^step/.test(field)) && used.has(field)) field = 'custom';
    if (field !== 'custom' && field !== 'ignore') used.add(field);
    mapping[c.h] = field;
  }
  return mapping;
}

function stepsFromMapping(mapping) {
  const steps = new Set();
  for (const f of Object.values(mapping)) { const m = /^step(\d+)_body$/.exec(f); if (m) steps.add(Number(m[1])); }
  return Math.max(0, ...steps);
}
const hasSubjectCol = (mapping, n) => Object.values(mapping).includes(`step${n}_subject`);

function summarise(mapping, rows) {
  const count = stepsFromMapping(mapping);
  const emailCol = Object.keys(mapping).find((h) => mapping[h] === 'email');
  const cols = (f) => Object.keys(mapping).filter((h) => mapping[h] === f);
  let complete = 0; let valid = 0;
  const seen = new Set();
  for (const r of rows) {
    const email = String(r[emailCol] || '').trim().toLowerCase();
    if (!emailCol || !EMAIL_RE.test(email) || seen.has(email)) continue;
    seen.add(email);
    valid++;
    let ok = count > 0;
    for (let n = 1; n <= count && ok; n++) {
      if (!cols(`step${n}_body`).some((h) => String(r[h] || '').trim())) ok = false;
    }
    if (ok) complete++;
  }
  return { steps: count, valid_rows: valid, complete_rows: complete };
}

// Step 1: upload -> columns, a guess of what each one is, and a sample
router.post('/preview', upload.single('file'), async (req, res) => {
  const { headers, rows } = await readSpreadsheet(req.file);
  if (!headers.length || !rows.length) throw new HttpError(400, 'The file is empty');
  const mapping = detectColumns(headers, rows);
  res.json({
    filename: req.file.originalname, headers, row_count: rows.length,
    sample: rows.slice(0, 3), mapping, ...summarise(mapping, rows),
    max_steps: MAX_STEPS, default_delays: DEFAULT_DELAYS,
  });
});

// Step 2: create the contacts and the campaign, with each person's emails filled in
router.post('/commit', upload.single('file'), async (req, res) => {
  const { rows } = await readSpreadsheet(req.file);
  let opts;
  try { opts = JSON.parse(req.body.options || '{}'); } catch { throw new HttpError(400, 'Bad options'); }
  const mapping = opts.mapping || {};
  const emailCol = Object.keys(mapping).find((h) => mapping[h] === 'email');
  if (!emailCol) throw new HttpError(400, 'Choose which column has the email address');
  const count = stepsFromMapping(mapping);
  if (!count || !Object.values(mapping).includes('step1_body')) throw new HttpError(400, 'Choose which column has the first email (Email 1 text)');
  for (let n = 1; n <= count; n++) if (!Object.values(mapping).includes(`step${n}_body`)) throw new HttpError(400, `There is no column for email ${n}. Choose one, or remove the later emails.`);
  const name = String(opts.name || '').trim();
  if (!name) throw new HttpError(400, 'Give the campaign a name');
  const defaultSubject = String(opts.default_subject || '').trim();
  const delays = Array.from({ length: count }, (_, i) => Math.max(0, Math.min(365, Number(opts.delays?.[i] ?? DEFAULT_DELAYS[i] ?? 5) || 0)));
  const mailboxIds = Array.isArray(opts.mailbox_ids) ? opts.mailbox_ids.map(Number).filter(Boolean) : null;

  const s = { total_rows: rows.length, invalid: [], invalid_count: 0, duplicates_in_file: 0, contacts_created: 0, contacts_updated: 0, enrolled: 0, complete: 0, incomplete: [], incomplete_count: 0, skipped_unsubscribed: 0, steps: count };
  const seen = new Set();
  const people = []; // { contactId, steps }
  const val = (r, h) => String(r[h] ?? '').replace(/\r\n?/g, '\n').trim();

  const campaignId = await tx(async (c) => {
    // The campaign: timing only; the text lives with each person
    const { rows: [camp] } = await c.query(
      `INSERT INTO campaigns (name, description, kind, timezone, user_id) VALUES ($1,$2,'manual',$3,$4) RETURNING id`,
      [name, String(opts.description || `Emails imported from ${req.file.originalname}`), String(opts.timezone || 'UTC'), req.uid]
    );
    for (let n = 1; n <= count; n++) {
      // A follow-up with its own subject column is sent as a new email; otherwise as a reply in the same thread
      const thread = n > 1 && !hasSubjectCol(mapping, n);
      await c.query(`INSERT INTO sequence_steps (campaign_id, step_number, delay_days, subject, body, thread_reply) VALUES ($1,$2,$3,'','',$4)`, [camp.id, n, delays[n - 1], thread]);
    }
    const mb = mailboxIds
      ? (await c.query('SELECT id FROM mailboxes WHERE id = ANY($1) AND user_id=$2', [mailboxIds, req.uid])).rows
      : (await c.query('SELECT id FROM mailboxes WHERE is_active AND user_id=$1 ORDER BY id', [req.uid])).rows;
    for (const m of mb) await c.query('INSERT INTO campaign_mailboxes VALUES ($1,$2) ON CONFLICT DO NOTHING', [camp.id, m.id]);

    const tag = `emails-import-${camp.id}`;
    for (const [i, r] of rows.entries()) {
      const email = val(r, emailCol).toLowerCase();
      if (!EMAIL_RE.test(email)) { s.invalid_count++; if (s.invalid.length < 30) s.invalid.push({ row: i + 2, email }); continue; }
      if (seen.has(email)) { s.duplicates_in_file++; continue; }
      seen.add(email);
      const f = { custom: {} };
      for (const [h, field] of Object.entries(mapping)) {
        const v = val(r, h);
        if (!v || field === 'ignore' || /^step/.test(field)) continue;
        if (field === 'custom') f.custom[normKey(h)] = v;
        else if (CONTACT_FIELDS.includes(field) && !f[field]) f[field] = v;
      }
      if (f.full_name && !f.first_name) { const [a, ...b] = f.full_name.split(/\s+/); f.first_name = a; f.last_name = f.last_name || b.join(' '); }
      if (f.website && isLinkedinUrl(f.website)) { f.linkedin = f.linkedin || f.website; f.website = ''; }
      const { rows: [ct] } = await c.query(
        `INSERT INTO contacts (email, first_name, last_name, company, title, website, phone, linkedin, custom, tags, user_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (user_id, (lower(email))) DO UPDATE SET
           first_name = COALESCE(NULLIF(EXCLUDED.first_name,''), contacts.first_name),
           last_name  = COALESCE(NULLIF(EXCLUDED.last_name,''),  contacts.last_name),
           company    = COALESCE(NULLIF(EXCLUDED.company,''),    contacts.company),
           title      = COALESCE(NULLIF(EXCLUDED.title,''),      contacts.title),
           website    = COALESCE(NULLIF(EXCLUDED.website,''),    contacts.website),
           phone      = COALESCE(NULLIF(EXCLUDED.phone,''),      contacts.phone),
           linkedin   = COALESCE(NULLIF(EXCLUDED.linkedin,''),   contacts.linkedin),
           custom     = contacts.custom || EXCLUDED.custom,
           tags       = ARRAY(SELECT DISTINCT unnest(contacts.tags || EXCLUDED.tags))
         RETURNING id, (xmax = 0) AS inserted`,
        [email, f.first_name || '', f.last_name || '', f.company || '', f.title || '', f.website || '', f.phone || '', normLinkedin(f.linkedin), f.custom, [tag], req.uid]
      );
      ct.inserted ? s.contacts_created++ : s.contacts_updated++;
      // This person's emails, exactly as written in the file
      const steps = [];
      let complete = true;
      for (let n = 1; n <= count; n++) {
        const body = Object.keys(mapping).filter((h) => mapping[h] === `step${n}_body`).map((h) => val(r, h)).find(Boolean) || '';
        const subjCol = Object.keys(mapping).find((h) => mapping[h] === `step${n}_subject`);
        const needsSubject = n === 1 || hasSubjectCol(mapping, n);
        let subject = subjCol ? val(r, subjCol) : '';
        if (n === 1 && !subject) subject = defaultSubject;
        if (!body || (needsSubject && !subject)) complete = false;
        steps.push(body ? { subject: needsSubject ? subject : '', body } : null);
      }
      people.push({ contactId: ct.id, email, steps, complete });
    }
    return camp.id;
  });

  // Add them to the campaign, then attach each person's own emails
  s.enrolled = await enrollContacts(campaignId, people.map((p) => p.contactId));
  const enrolled = new Set((await many('SELECT contact_id FROM enrollments WHERE campaign_id=$1', [campaignId])).map((e) => e.contact_id));
  for (const p of people) {
    if (!enrolled.has(p.contactId)) { s.skipped_unsubscribed++; continue; }
    await one('UPDATE enrollments SET custom_steps=$3 WHERE campaign_id=$1 AND contact_id=$2 RETURNING id', [campaignId, p.contactId, JSON.stringify(p.steps)]);
    if (p.complete) s.complete++;
    else { s.incomplete_count++; if (s.incomplete.length < 30) s.incomplete.push(p.email); }
  }
  res.status(201).json({ campaign_id: campaignId, summary: s });
});

export default router;
