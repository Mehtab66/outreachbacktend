// Central place where a contact's state changes (bounce / reply / unsubscribe / open / click),
// so the scheduler, the inbox sync and the tracking endpoints all behave the same way.
import { tx, one, logEvent } from '../db.js';

const SOFT_BOUNCE_LIMIT = 3;

export async function recordBounce({ message, contactId, type = 'hard', reason = '' }) {
  return tx(async (c) => {
    const cid = contactId || message?.contact_id;
    if (!cid) return;
    if (type === 'soft') {
      const { rows } = await c.query('UPDATE contacts SET soft_bounces = soft_bounces + 1 WHERE id=$1 RETURNING soft_bounces', [cid]);
      await logEvent('soft_bounce', { messageId: message?.id, enrollmentId: message?.enrollment_id, campaignId: message?.campaign_id, contactId: cid, meta: { reason } }, c);
      if ((rows[0]?.soft_bounces || 0) < SOFT_BOUNCE_LIMIT) return;
      reason = `${SOFT_BOUNCE_LIMIT} soft bounces: ${reason}`;
    }
    if (message) {
      await c.query(
        `UPDATE messages SET status='bounced', bounced_at=COALESCE(bounced_at, now()), bounce_type=$2, bounce_reason=$3 WHERE id=$1`,
        [message.id, type === 'soft' ? 'soft' : 'hard', reason.slice(0, 1000)]
      );
    }
    await c.query('UPDATE contacts SET bounced_at=COALESCE(bounced_at, now()) WHERE id=$1', [cid]);
    // A dead address is dead everywhere: stop it in every campaign
    await c.query(`UPDATE enrollments SET status='bounced', next_send_at=NULL WHERE contact_id=$1 AND status IN ('active','paused','completed')`, [cid]);
    await logEvent('bounce', { messageId: message?.id, enrollmentId: message?.enrollment_id, campaignId: message?.campaign_id, contactId: cid, meta: { type, reason: reason.slice(0, 500) } }, c);
  });
}

export async function recordReply({ message, replyAt = new Date(), replyId = null }) {
  return tx(async (c) => {
    await c.query('UPDATE messages SET replied_at=COALESCE(replied_at,$2) WHERE id=$1', [message.id, replyAt]);
    const camp = (await c.query('SELECT stop_on_reply FROM campaigns WHERE id=$1', [message.campaign_id])).rows[0];
    await c.query(
      `UPDATE enrollments SET replied_at=COALESCE(replied_at,$2),
         status = CASE WHEN $3 AND status IN ('active','paused','completed') THEN 'replied' ELSE status END,
         next_send_at = CASE WHEN $3 THEN NULL ELSE next_send_at END
       WHERE id=$1`,
      [message.enrollment_id, replyAt, camp?.stop_on_reply !== false]
    );
    // Someone who replied should not keep getting automated emails from other campaigns either
    await c.query(
      `UPDATE enrollments e SET status='stopped', next_send_at=NULL
       FROM campaigns c WHERE e.campaign_id=c.id AND c.stop_on_reply AND e.contact_id=$1 AND e.id<>$2 AND e.status IN ('active','paused')`,
      [message.contact_id, message.enrollment_id]
    );
    await logEvent('reply', { messageId: message.id, enrollmentId: message.enrollment_id, campaignId: message.campaign_id, contactId: message.contact_id, meta: { reply_id: replyId } }, c);
  });
}

export async function recordUnsubscribe(messageId, meta = {}) {
  const message = await one('SELECT * FROM messages WHERE id=$1', [messageId]);
  if (!message) return null;
  await tx(async (c) => {
    const { rowCount } = await c.query('UPDATE contacts SET unsubscribed_at=now() WHERE id=$1 AND unsubscribed_at IS NULL', [message.contact_id]);
    await c.query(`UPDATE enrollments SET status='unsubscribed', next_send_at=NULL WHERE contact_id=$1 AND status IN ('active','paused','completed')`, [message.contact_id]);
    if (rowCount) await logEvent('unsubscribe', { messageId, enrollmentId: message.enrollment_id, campaignId: message.campaign_id, contactId: message.contact_id, meta }, c);
  });
  return message;
}

// Opens within this many seconds of sending are almost always security scanners, not humans
const SCANNER_WINDOW_SECONDS = 30;

export async function recordOpen(messageId, { ip, userAgent }) {
  const message = await one('SELECT id, enrollment_id, campaign_id, contact_id, sent_at FROM messages WHERE id=$1', [messageId]);
  if (!message) return;
  const ua = userAgent || '';
  const meta = {};
  if (/GoogleImageProxy/i.test(ua)) meta.proxy = 'gmail';
  if (message.sent_at && Date.now() - new Date(message.sent_at).getTime() < SCANNER_WINDOW_SECONDS * 1000) meta.suspected_bot = true;

  if (!meta.suspected_bot) {
    await one(
      `UPDATE messages SET open_count=open_count+1, first_opened_at=COALESCE(first_opened_at, now()), last_opened_at=now() WHERE id=$1`,
      [messageId]
    );
  }
  await logEvent('open', { messageId, enrollmentId: message.enrollment_id, campaignId: message.campaign_id, contactId: message.contact_id, meta, ip, userAgent: ua });
}

export async function recordClick(messageId, url, { ip, userAgent }) {
  const message = await one('SELECT id, enrollment_id, campaign_id, contact_id FROM messages WHERE id=$1', [messageId]);
  if (!message) return;
  // A click proves the email was opened even if images were blocked
  await one(
    `UPDATE messages SET click_count=click_count+1, first_clicked_at=COALESCE(first_clicked_at, now()),
       open_count=GREATEST(open_count,1), first_opened_at=COALESCE(first_opened_at, now()), last_opened_at=COALESCE(last_opened_at, now())
     WHERE id=$1`,
    [messageId]
  );
  await logEvent('click', { messageId, enrollmentId: message.enrollment_id, campaignId: message.campaign_id, contactId: message.contact_id, meta: { url }, ip, userAgent });
}
