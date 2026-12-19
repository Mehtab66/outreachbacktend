import { Router } from 'express';
import { many, one, query } from '../db.js';
import { encrypt } from '../lib/crypto.js';
import { HttpError } from '../lib/auth.js';
import { testMailbox, sendMail } from '../services/mailer.js';
import { syncMailbox } from '../services/inbox.js';
import { effectiveLimit } from '../services/scheduler.js';
import { buildEmail } from '../lib/template.js';

const router = Router();

const SELECT = `
  SELECT m.id, m.name, m.email, m.from_name, m.signature, m.smtp_host, m.smtp_port, m.smtp_secure, m.smtp_user,
         m.imap_host, m.imap_port, m.imap_secure, m.imap_user, m.daily_limit, m.min_gap_seconds,
         m.ramp_enabled, m.ramp_start, m.ramp_step, m.is_active, m.last_sent_at, m.last_sync_at, m.last_error, m.created_at,
    (SELECT count(*) FROM messages x WHERE x.mailbox_id=m.id AND x.status IN ('sent','bounced') AND x.sent_at >= date_trunc('day', now()))::int AS sent_today,
    (SELECT count(*) FROM messages x WHERE x.mailbox_id=m.id AND x.status IN ('sent','bounced'))::int AS total_sent,
    (SELECT count(*) FROM messages x WHERE x.mailbox_id=m.id AND x.status='bounced')::int AS total_bounced,
    (SELECT count(*) FROM messages x WHERE x.mailbox_id=m.id AND x.replied_at IS NOT NULL)::int AS total_replied
  FROM mailboxes m`;

const withLimit = (m) => m && { ...m, effective_limit: effectiveLimit(m) };

function clean(body, existing) {
  const b = body || {};
  const req = (k) => { if (!b[k] && !existing) throw new HttpError(400, `${k} is required`); return b[k] ?? existing?.[k]; };
  const email = String(req('email')).trim().toLowerCase();
  return {
    name: b.name || existing?.name || email,
    email,
    from_name: b.from_name ?? existing?.from_name ?? '',
    signature: b.signature ?? existing?.signature ?? '',
    smtp_host: req('smtp_host'),
    smtp_port: Number(b.smtp_port ?? existing?.smtp_port ?? 465),
    smtp_secure: b.smtp_secure ?? existing?.smtp_secure ?? true,
    smtp_user: b.smtp_user || existing?.smtp_user || email,
    imap_host: req('imap_host'),
    imap_port: Number(b.imap_port ?? existing?.imap_port ?? 993),
    imap_secure: b.imap_secure ?? existing?.imap_secure ?? true,
    imap_user: b.imap_user || existing?.imap_user || b.smtp_user || email,
    daily_limit: Math.max(1, Number(b.daily_limit ?? existing?.daily_limit ?? 40)),
    min_gap_seconds: Math.max(10, Number(b.min_gap_seconds ?? existing?.min_gap_seconds ?? 120)),
    ramp_enabled: b.ramp_enabled ?? existing?.ramp_enabled ?? true,
    ramp_start: Math.max(1, Number(b.ramp_start ?? existing?.ramp_start ?? 10)),
    ramp_step: Math.max(0, Number(b.ramp_step ?? existing?.ramp_step ?? 5)),
    is_active: b.is_active ?? existing?.is_active ?? true,
  };
}

router.get('/', async (req, res) => {
  res.json((await many(`${SELECT} WHERE m.user_id=$1 ORDER BY m.id`, [req.uid])).map(withLimit));
});

router.post('/', async (req, res) => {
  const d = clean(req.body);
  const password = req.body.password || req.body.smtp_password;
  if (!password) throw new HttpError(400, 'password is required');
  const smtpPass = encrypt(req.body.smtp_password || password);
  const imapPass = encrypt(req.body.imap_password || password);
  const row = await one(
    `INSERT INTO mailboxes (name,email,from_name,signature,smtp_host,smtp_port,smtp_secure,smtp_user,smtp_pass_enc,imap_host,imap_port,imap_secure,imap_user,imap_pass_enc,daily_limit,min_gap_seconds,ramp_enabled,ramp_start,ramp_step,is_active,user_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21) RETURNING id`,
    [d.name, d.email, d.from_name, d.signature, d.smtp_host, d.smtp_port, d.smtp_secure, d.smtp_user, smtpPass, d.imap_host, d.imap_port, d.imap_secure, d.imap_user, imapPass, d.daily_limit, d.min_gap_seconds, d.ramp_enabled, d.ramp_start, d.ramp_step, d.is_active, req.uid]
  ).catch((e) => { if (e.code === '23505') throw new HttpError(409, 'A mailbox with this email already exists'); throw e; });
  res.status(201).json(withLimit(await one(`${SELECT} WHERE m.id=$1`, [row.id])));
});

router.put('/:id', async (req, res) => {
  const existing = await one('SELECT * FROM mailboxes WHERE id=$1 AND user_id=$2', [req.params.id, req.uid]);
  if (!existing) throw new HttpError(404, 'Mailbox not found');
  const d = clean(req.body, existing);
  const pw = req.body.password;
  const smtpPass = req.body.smtp_password || pw ? encrypt(req.body.smtp_password || pw) : existing.smtp_pass_enc;
  const imapPass = req.body.imap_password || pw ? encrypt(req.body.imap_password || pw) : existing.imap_pass_enc;
  await query(
    `UPDATE mailboxes SET name=$2,email=$3,from_name=$4,signature=$5,smtp_host=$6,smtp_port=$7,smtp_secure=$8,smtp_user=$9,smtp_pass_enc=$10,
       imap_host=$11,imap_port=$12,imap_secure=$13,imap_user=$14,imap_pass_enc=$15,daily_limit=$16,min_gap_seconds=$17,
       ramp_enabled=$18,ramp_start=$19,ramp_step=$20,is_active=$21,last_error=NULL,updated_at=now() WHERE id=$1`,
    [existing.id, d.name, d.email, d.from_name, d.signature, d.smtp_host, d.smtp_port, d.smtp_secure, d.smtp_user, smtpPass, d.imap_host, d.imap_port, d.imap_secure, d.imap_user, imapPass, d.daily_limit, d.min_gap_seconds, d.ramp_enabled, d.ramp_start, d.ramp_step, d.is_active]
  );
  res.json(withLimit(await one(`${SELECT} WHERE m.id=$1`, [existing.id])));
});

router.delete('/:id', async (req, res) => {
  await query('DELETE FROM mailboxes WHERE id=$1 AND user_id=$2', [req.params.id, req.uid]);
  res.json({ ok: true });
});

router.post('/:id/test', async (req, res) => {
  const mb = await one('SELECT * FROM mailboxes WHERE id=$1 AND user_id=$2', [req.params.id, req.uid]);
  if (!mb) throw new HttpError(404, 'Mailbox not found');
  const result = await testMailbox(mb);
  await query('UPDATE mailboxes SET last_error=$2 WHERE id=$1', [mb.id,
    result.smtp.ok && result.imap.ok ? null : [result.smtp.error && `SMTP: ${result.smtp.error}`, result.imap.error && `IMAP: ${result.imap.error}`].filter(Boolean).join(' | ')]);
  res.json(result);
});

router.post('/:id/sync', async (req, res) => {
  const mb = await one('SELECT * FROM mailboxes WHERE id=$1 AND user_id=$2', [req.params.id, req.uid]);
  if (!mb) throw new HttpError(404, 'Mailbox not found');
  try {
    const processed = await syncMailbox(mb);
    await query('UPDATE mailboxes SET last_error=NULL WHERE id=$1', [mb.id]);
    res.json({ ok: true, processed });
  } catch (err) {
    throw new HttpError(502, `Inbox sync failed: ${err.responseText || err.message}`);
  }
});

router.post('/:id/send-test', async (req, res) => {
  const mb = await one('SELECT * FROM mailboxes WHERE id=$1 AND user_id=$2', [req.params.id, req.uid]);
  if (!mb) throw new HttpError(404, 'Mailbox not found');
  if (!req.body.to) throw new HttpError(400, 'to is required');
  const { html, text } = buildEmail({ body: 'This is a test email from your outreach system. If you can read this, sending works.', signature: mb.signature, tracking: false });
  try {
    await sendMail(mb, { to: req.body.to, subject: 'Test email from your outreach system', html, text, messageIdHeader: `<test-${Date.now()}@${mb.email.split('@')[1]}>` });
  } catch (err) {
    throw new HttpError(502, `Send failed: ${err.message}`);
  }
  res.json({ ok: true });
});

export default router;
