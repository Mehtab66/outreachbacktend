// Super admin only: manage accounts and see an overview of everyone. Never changes users' data.
import { Router } from 'express';
import { many, one, query, tx } from '../db.js';
import { HttpError, hashPassword, validatePassword, tempPassword, publicUser, OWNED_TABLES } from '../lib/auth.js';
import { EMAIL_RE } from '../lib/fields.js';

const router = Router();

const USER_STATS = `
  SELECT u.id, u.email, u.name, u.role, u.is_active, u.must_change_password, u.last_login_at, u.created_at,
    (SELECT count(*) FROM campaigns c WHERE c.user_id=u.id)::int AS campaigns,
    (SELECT count(*) FROM campaigns c WHERE c.user_id=u.id AND c.status='active')::int AS active_campaigns,
    (SELECT count(*) FROM contacts c WHERE c.user_id=u.id)::int AS contacts,
    (SELECT count(*) FROM mailboxes m WHERE m.user_id=u.id)::int AS mailboxes,
    (SELECT count(*) FROM messages m WHERE m.user_id=u.id AND m.status IN ('sent','bounced'))::int AS emails_sent,
    (SELECT count(*) FROM messages m WHERE m.user_id=u.id AND m.status='sent')::int AS delivered,
    (SELECT count(*) FROM messages m WHERE m.user_id=u.id AND m.first_opened_at IS NOT NULL)::int AS opened,
    (SELECT count(*) FROM messages m WHERE m.user_id=u.id AND m.replied_at IS NOT NULL)::int AS replied,
    (SELECT count(*) FROM messages m WHERE m.user_id=u.id AND m.status='bounced')::int AS bounced,
    (SELECT max(sent_at) FROM messages m WHERE m.user_id=u.id) AS last_sent_at
  FROM users u`;

router.get('/users', async (req, res) => {
  res.json(await many(`${USER_STATS} ORDER BY (u.role='super_admin') DESC, u.created_at`));
});

router.get('/overview', async (req, res) => {
  const days = Math.min(90, Math.max(7, Number(req.query.days) || 30));
  const users = await many(`${USER_STATS} WHERE u.role='user' ORDER BY u.created_at`);
  const totals = users.reduce((t, u) => {
    for (const k of ['campaigns', 'active_campaigns', 'contacts', 'mailboxes', 'emails_sent', 'delivered', 'opened', 'replied', 'bounced']) t[k] = (t[k] || 0) + u[k];
    return t;
  }, { users: users.length, active_users: users.filter((u) => u.is_active).length });
  const series = await many(
    `WITH d AS (SELECT generate_series(date_trunc('day', now()) - (($1::int - 1) || ' days')::interval, date_trunc('day', now()), '1 day') AS day)
     SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
       (SELECT count(*) FROM events e WHERE e.type='sent' AND date_trunc('day', e.created_at)=d.day)::int AS sent,
       (SELECT count(DISTINCT e.message_id) FROM events e WHERE e.type='open' AND NOT (e.meta ? 'suspected_bot') AND date_trunc('day', e.created_at)=d.day)::int AS opened,
       (SELECT count(DISTINCT e.message_id) FROM events e WHERE e.type='click' AND date_trunc('day', e.created_at)=d.day)::int AS clicked,
       (SELECT count(*) FROM events e WHERE e.type='reply' AND date_trunc('day', e.created_at)=d.day)::int AS replied,
       (SELECT count(*) FROM events e WHERE e.type='bounce' AND date_trunc('day', e.created_at)=d.day)::int AS bounced
     FROM d ORDER BY d.day`, [days]);
  const activity = await many(
    `SELECT ev.id, ev.type, ev.meta, ev.created_at, ev.contact_id, ev.campaign_id, ev.user_id,
       c.email, c.first_name, c.last_name, cp.name AS campaign_name, m.step_number, u.name AS user_name, u.email AS user_email
     FROM events ev LEFT JOIN contacts c ON c.id=ev.contact_id LEFT JOIN campaigns cp ON cp.id=ev.campaign_id
     LEFT JOIN messages m ON m.id=ev.message_id LEFT JOIN users u ON u.id=ev.user_id
     WHERE ev.type <> 'open' OR NOT (ev.meta ? 'suspected_bot')
     ORDER BY ev.created_at DESC LIMIT 40`);
  res.json({ days, totals, users, series, activity });
});

// Data made before accounts existed sits with the super admin, who can only view it.
// It can be handed over once, in full, to a user account that will manage it.
const legacyCounts = (uid) => one(
  `SELECT (SELECT count(*) FROM campaigns WHERE user_id=$1) AS campaigns,
          (SELECT count(*) FROM contacts WHERE user_id=$1) AS contacts,
          (SELECT count(*) FROM mailboxes WHERE user_id=$1) AS mailboxes`, [uid]);

router.get('/legacy', async (req, res) => {
  const c = await legacyCounts(req.user.id);
  res.json({ ...c, has_data: c.campaigns + c.contacts + c.mailboxes > 0 });
});

async function handOver(fromId, toId) {
  await tx(async (client) => {
    for (const t of OWNED_TABLES) await client.query(`UPDATE ${t} SET user_id=$2 WHERE user_id=$1`, [fromId, toId]);
  }).catch((e) => {
    if (e.code === '23505') throw new HttpError(409, 'This user already has some of the same contacts or mailboxes. Give the existing data to a new, empty user instead.');
    throw e;
  });
}

router.post('/users/:id/take-over-existing-data', async (req, res) => {
  const u = await one(`SELECT * FROM users WHERE id=$1 AND role='user'`, [req.params.id]);
  if (!u) throw new HttpError(404, 'User not found');
  await handOver(req.user.id, u.id);
  res.json({ ok: true });
});

router.post('/users', async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const name = String(req.body?.name || '').trim();
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address');
  if (!name) throw new HttpError(400, 'Enter a name');
  const password = req.body.password ? String(req.body.password) : tempPassword();
  validatePassword(password);
  const row = await one(
    `INSERT INTO users (email, name, password_hash, role, must_change_password, created_by) VALUES ($1,$2,$3,'user',TRUE,$4) RETURNING *`,
    [email, name, await hashPassword(password), req.user.id]
  ).catch((e) => { if (e.code === '23505') throw new HttpError(409, 'An account with this email already exists'); throw e; });
  if (req.body.take_existing_data) await handOver(req.user.id, row.id);
  // The password is returned once so the admin can pass it on. The user must change it at first login.
  res.status(201).json({ user: publicUser(row), temporary_password: password });
});

router.put('/users/:id', async (req, res) => {
  const u = await one('SELECT * FROM users WHERE id=$1', [req.params.id]);
  if (!u) throw new HttpError(404, 'User not found');
  if (u.role === 'super_admin' && req.body.is_active === false) throw new HttpError(400, 'The super admin cannot be deactivated');
  const name = req.body.name !== undefined ? String(req.body.name).trim() : u.name;
  const email = req.body.email !== undefined ? String(req.body.email).trim().toLowerCase() : u.email;
  if (!EMAIL_RE.test(email)) throw new HttpError(400, 'Enter a valid email address');
  const row = await one(
    `UPDATE users SET name=$2, email=$3, is_active=$4, updated_at=now() WHERE id=$1 RETURNING *`,
    [u.id, name, email, req.body.is_active ?? u.is_active]
  ).catch((e) => { if (e.code === '23505') throw new HttpError(409, 'An account with this email already exists'); throw e; });
  // Deactivated users also stop sending: pause their running campaigns
  if (req.body.is_active === false) await query(`UPDATE campaigns SET status='paused', paused_reason='Paused because the account was deactivated' WHERE user_id=$1 AND status='active'`, [u.id]);
  res.json(publicUser(row));
});

router.post('/users/:id/reset-password', async (req, res) => {
  const u = await one('SELECT * FROM users WHERE id=$1', [req.params.id]);
  if (!u) throw new HttpError(404, 'User not found');
  const password = req.body?.password ? String(req.body.password) : tempPassword();
  validatePassword(password);
  await query(`UPDATE users SET password_hash=$2, must_change_password=$3, updated_at=now() WHERE id=$1`, [u.id, await hashPassword(password), u.id !== req.user.id]);
  res.json({ ok: true, temporary_password: password });
});

export default router;
