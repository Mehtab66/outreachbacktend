import { Router } from 'express';
import { many, one, query } from '../db.js';

const router = Router();

router.get('/stats/overview', async (req, res) => {
  const days = Math.min(90, Math.max(7, Number(req.query.days) || 14));
  const uid = req.uid;
  const cid = req.query.campaign_id ? Number(req.query.campaign_id) : null;
  // $1 = days, $2 = user, $3 = campaign (optional)
  const params = cid ? [String(days), uid, cid] : [String(days), uid];
  const cf = (col) => `${col}user_id=$2${cid ? ` AND ${col}campaign_id=$3` : ''}`;

  const totals = await one(
    `SELECT
       count(*) FILTER (WHERE status IN ('sent','bounced'))::int AS sent,
       count(*) FILTER (WHERE status='sent')::int AS delivered,
       count(*) FILTER (WHERE first_opened_at IS NOT NULL)::int AS opened,
       count(*) FILTER (WHERE first_clicked_at IS NOT NULL)::int AS clicked,
       count(*) FILTER (WHERE replied_at IS NOT NULL)::int AS replied,
       count(*) FILTER (WHERE status='bounced')::int AS bounced,
       count(*) FILTER (WHERE status='failed')::int AS failed,
       count(DISTINCT contact_id) FILTER (WHERE status IN ('sent','bounced'))::int AS people_contacted
     FROM messages WHERE created_at >= now() - ($1 || ' days')::interval AND ${cf('')}`,
    params
  );
  totals.unsubscribed = (await one(
    `SELECT count(*)::int AS n FROM events WHERE type='unsubscribe' AND created_at >= now() - ($1 || ' days')::interval AND ${cf('')}`, params)).n;
  totals.unread_replies = (await one(`SELECT count(*)::int AS n FROM replies WHERE user_id=$1 AND NOT is_read AND NOT is_auto_reply`, [uid])).n;
  totals.active_campaigns = (await one(`SELECT count(*)::int AS n FROM campaigns WHERE user_id=$1 AND status='active'`, [uid])).n;
  totals.contacts = (await one(`SELECT count(*)::int AS n FROM contacts WHERE user_id=$1`, [uid])).n;

  const series = await many(
    `WITH d AS (SELECT generate_series(date_trunc('day', now()) - (($1::int - 1) || ' days')::interval, date_trunc('day', now()), '1 day') AS day)
     SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
       (SELECT count(*) FROM events e WHERE e.type='sent' AND date_trunc('day', e.created_at)=d.day AND ${cf('e.')})::int AS sent,
       (SELECT count(DISTINCT e.message_id) FROM events e WHERE e.type='open' AND NOT (e.meta ? 'suspected_bot') AND date_trunc('day', e.created_at)=d.day AND ${cf('e.')})::int AS opened,
       (SELECT count(DISTINCT e.message_id) FROM events e WHERE e.type='click' AND date_trunc('day', e.created_at)=d.day AND ${cf('e.')})::int AS clicked,
       (SELECT count(*) FROM events e WHERE e.type='reply' AND date_trunc('day', e.created_at)=d.day AND ${cf('e.')})::int AS replied,
       (SELECT count(*) FROM events e WHERE e.type='bounce' AND date_trunc('day', e.created_at)=d.day AND ${cf('e.')})::int AS bounced
     FROM d ORDER BY d.day`,
    params
  );
  res.json({ days, totals, series });
});

router.get('/activity', async (req, res) => {
  const limit = Math.min(200, Number(req.query.limit) || 40);
  const params = [limit, req.uid];
  const where = ['ev.user_id=$2', `ev.type <> 'open' OR NOT (ev.meta ? 'suspected_bot')`];
  if (req.query.campaign_id) { params.push(req.query.campaign_id); where.push(`ev.campaign_id=$${params.length}`); }
  if (req.query.type) { params.push(req.query.type); where.push(`ev.type=$${params.length}`); }
  const rows = await many(
    `SELECT ev.id, ev.type, ev.meta, ev.created_at, ev.contact_id, ev.campaign_id, ev.message_id,
       c.email, c.first_name, c.last_name, c.company, cp.name AS campaign_name, m.step_number, m.subject
     FROM events ev LEFT JOIN contacts c ON c.id=ev.contact_id LEFT JOIN campaigns cp ON cp.id=ev.campaign_id LEFT JOIN messages m ON m.id=ev.message_id
     WHERE ${where.map((w) => `(${w})`).join(' AND ')}
     ORDER BY ev.created_at DESC LIMIT $1`,
    params
  );
  res.json(rows);
});

router.get('/replies', async (req, res) => {
  const where = ['r.user_id=$1'];
  if (req.query.filter === 'unread') where.push('NOT r.is_read AND NOT r.is_auto_reply');
  if (req.query.filter === 'auto') where.push('r.is_auto_reply');
  if (req.query.filter !== 'auto' && req.query.filter !== 'all') where.push('NOT r.is_auto_reply');
  const rows = await many(
    `SELECT r.*, c.first_name, c.last_name, c.company, cp.name AS campaign_name, mb.email AS mailbox_email, m.step_number
     FROM replies r LEFT JOIN contacts c ON c.id=r.contact_id LEFT JOIN campaigns cp ON cp.id=r.campaign_id
     LEFT JOIN mailboxes mb ON mb.id=r.mailbox_id LEFT JOIN messages m ON m.id=r.message_id
     WHERE ${where.join(' AND ')}
     ORDER BY r.received_at DESC LIMIT 300`,
    [req.uid]
  );
  res.json(rows);
});

router.post('/replies/:id/read', async (req, res) => {
  await query('UPDATE replies SET is_read=$2 WHERE id=$1 AND user_id=$3', [req.params.id, req.body?.read !== false, req.uid]);
  res.json({ ok: true });
});

export default router;
