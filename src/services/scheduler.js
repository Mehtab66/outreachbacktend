// The heart of the system: every tick it finds contacts whose next email is due and sends it,
// respecting send windows, per-mailbox daily limits, warm-up ramp and gaps between emails.
import crypto from 'node:crypto';
import { query, many, one, logEvent } from '../db.js';
import { renderVars, spin, buildEmail, unsubscribeUrl } from '../lib/template.js';
import { sendMail, isRecipientRejection, isAuthError } from './mailer.js';
import { recordBounce } from './outcomes.js';

const DAY = 86400000;
const MAX_FAILS = 3;
const MIN_SENDS_FOR_BOUNCE_CHECK = 20;

let running = false;

export function inSendWindow(campaign, now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: campaign.timezone || 'UTC', weekday: 'short', hour: 'numeric', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value])
  );
  const day = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(parts.weekday);
  const hour = Number(parts.hour);
  return campaign.send_days.includes(day) && hour >= campaign.start_hour && hour < campaign.end_hour;
}

/** Warm-up: new mailboxes start low and climb by ramp_step per day until daily_limit */
export function effectiveLimit(mb, now = new Date()) {
  if (!mb.ramp_enabled) return mb.daily_limit;
  const days = Math.floor((now - new Date(mb.created_at)) / DAY);
  return Math.min(mb.daily_limit, mb.ramp_start + days * mb.ramp_step);
}

async function loadMailboxes(campaignId) {
  return many(
    `SELECT m.*,
       (SELECT count(*) FROM messages x WHERE x.mailbox_id=m.id AND x.status IN ('sent','bounced') AND x.sent_at >= date_trunc('day', now()))::int AS sent_today
     FROM mailboxes m JOIN campaign_mailboxes cm ON cm.mailbox_id=m.id
     WHERE cm.campaign_id=$1 AND m.is_active`,
    [campaignId]
  );
}

const mailboxReady = (mb) =>
  mb.sent_today < effectiveLimit(mb) && (!mb.next_available_at || new Date(mb.next_available_at) <= new Date());

/** Auto-pause a campaign whose bounce rate is too high (protects your domain reputation) */
async function bounceGuard(campaign) {
  const s = await one(
    `SELECT count(*) FILTER (WHERE status IN ('sent','bounced'))::int AS sent, count(*) FILTER (WHERE status='bounced')::int AS bounced
     FROM messages WHERE campaign_id=$1`,
    [campaign.id]
  );
  if (s.sent < MIN_SENDS_FOR_BOUNCE_CHECK) return false;
  const rate = (s.bounced / s.sent) * 100;
  if (rate <= Number(campaign.max_bounce_rate)) return false;
  const reason = `Auto-paused: bounce rate ${rate.toFixed(1)}% is above your limit of ${campaign.max_bounce_rate}%. Clean your list before resuming.`;
  await query(`UPDATE campaigns SET status='paused', paused_reason=$2, updated_at=now() WHERE id=$1`, [campaign.id, reason]);
  await logEvent('campaign_paused', { campaignId: campaign.id, meta: { reason } });
  console.warn(`[scheduler] ${reason}`);
  return true;
}

export async function sendStep({ campaign, steps, step, enrollment, mailbox }) {
  const contact = await one('SELECT * FROM contacts WHERE id=$1', [enrollment.contact_id]);
  const written = enrollment.custom_steps?.[step.step_number - 1];
  if (written && String(written.body || '').trim()) {
    // You wrote this person's email yourself: send exactly that
    step = { ...step, subject: written.subject || step.subject, body: written.body };
  } else if (campaign.kind === 'manual') {
    // 'Write myself' campaign and this email isn't written yet: hold this person until it is
    await query(`UPDATE enrollments SET status='paused', waiting_for_emails=TRUE WHERE id=$1`, [enrollment.id]);
    await logEvent('failed', { enrollmentId: enrollment.id, campaignId: campaign.id, contactId: contact.id, meta: { error: `Email ${step.step_number} for this contact isn't written yet. Paused until you write it.` } });
    return { ok: false, error: 'email not written' };
  } else if (campaign.kind === 'personalized') {
    // Use this person's own approved emails instead of the shared template
    const draft = await one(`SELECT steps FROM contact_drafts WHERE contact_id=$1 AND brief_id=$2 AND status='approved'`, [contact.id, campaign.brief_id]);
    const own = draft?.steps?.[step.step_number - 1];
    if (!own) {
      const done = draft && step.step_number > 1;
      await query(`UPDATE enrollments SET status=$2, next_send_at=NULL WHERE id=$1`, [enrollment.id, done ? 'completed' : 'failed']);
      if (!done) await logEvent('failed', { enrollmentId: enrollment.id, campaignId: campaign.id, contactId: contact.id, meta: { error: 'No approved personal emails for this contact' } });
      return { ok: false, error: 'no approved draft' };
    }
    step = { ...step, subject: own.subject || step.subject, body: own.body };
  }
  const id = crypto.randomUUID();
  const domain = mailbox.email.split('@')[1];
  const messageIdHeader = `<${id}@${domain}>`;

  const threaded = step.step_number > 1 && step.thread_reply && enrollment.first_subject;
  const subject = threaded
    ? `Re: ${enrollment.first_subject.replace(/^re:\s*/i, '')}`
    : spin(renderVars(step.subject, contact, mailbox).text);
  const body = spin(renderVars(step.body, contact, mailbox).text);
  const signature = renderVars(mailbox.signature || '', contact, mailbox).text;
  const { html, text } = buildEmail({ body, signature, messageId: id, campaign });

  const previous = threaded
    ? (await many(`SELECT message_id_header FROM messages WHERE enrollment_id=$1 AND status='sent' ORDER BY sent_at`, [enrollment.id])).map((r) => r.message_id_header)
    : [];

  const headers = {};
  if (campaign.include_unsubscribe) {
    headers['List-Unsubscribe'] = `<${unsubscribeUrl(id)}>`;
    headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
  }

  await query(
    `INSERT INTO messages (id, enrollment_id, campaign_id, contact_id, mailbox_id, step_number, message_id_header, to_email, subject, body_html, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'queued')`,
    [id, enrollment.id, campaign.id, contact.id, mailbox.id, step.step_number, messageIdHeader, contact.email, subject, html]
  );

  // Small random jitter so sends don't look robotic
  const gapMs = mailbox.min_gap_seconds * 1000 * (0.8 + Math.random() * 0.7);

  try {
    await sendMail(mailbox, {
      to: contact.first_name ? { name: `${contact.first_name} ${contact.last_name}`.trim(), address: contact.email } : contact.email,
      subject, html, text, messageIdHeader, headers,
      inReplyTo: previous.at(-1),
      references: previous.length ? previous : undefined,
    });

    const next = steps.find((s) => s.step_number === step.step_number + 1);
    await query(`UPDATE messages SET status='sent', sent_at=now() WHERE id=$1`, [id]);
    await query(
      `UPDATE enrollments SET current_step=$2, mailbox_id=$3, first_subject=COALESCE(first_subject,$4), last_sent_at=now(), fail_count=0,
         next_send_at=$5, status=CASE WHEN status='active' THEN $6 ELSE status END
       WHERE id=$1`,
      [enrollment.id, step.step_number, mailbox.id, subject, next ? new Date(Date.now() + next.delay_days * DAY) : null, next ? 'active' : 'completed']
    );
    await query(`UPDATE mailboxes SET last_sent_at=now(), next_available_at=$2, last_error=NULL WHERE id=$1`, [mailbox.id, new Date(Date.now() + gapMs)]);
    await logEvent('sent', { messageId: id, enrollmentId: enrollment.id, campaignId: campaign.id, contactId: contact.id, meta: { step: step.step_number, mailbox: mailbox.email } });
    return { ok: true, messageId: id };
  } catch (err) {
    if (isRecipientRejection(err)) {
      await query(`UPDATE messages SET sent_at=now() WHERE id=$1`, [id]);
      await query(`UPDATE enrollments SET current_step=$2, mailbox_id=$3, last_sent_at=now() WHERE id=$1`, [enrollment.id, step.step_number, mailbox.id]);
      await recordBounce({ message: { id, enrollment_id: enrollment.id, campaign_id: campaign.id, contact_id: contact.id }, type: 'hard', reason: err.response || err.message });
      await query(`UPDATE mailboxes SET next_available_at=$2 WHERE id=$1`, [mailbox.id, new Date(Date.now() + gapMs)]);
      return { ok: false, bounced: true };
    }
    await query(`UPDATE messages SET status='failed', error=$2 WHERE id=$1`, [id, err.message]);
    if (isAuthError(err)) {
      // Mailbox problem: pause this mailbox for 15 minutes, don't blame the contact
      await query(`UPDATE mailboxes SET last_error=$2, next_available_at=now() + interval '15 minutes' WHERE id=$1`, [mailbox.id, `Login failed: ${err.message}`]);
    } else {
      const fails = enrollment.fail_count + 1;
      await query(
        `UPDATE enrollments SET fail_count=$2::int, next_send_at=now() + interval '30 minutes', status=CASE WHEN $2::int >= $3::int THEN 'failed' ELSE status END WHERE id=$1`,
        [enrollment.id, fails, MAX_FAILS]
      );
      await query(`UPDATE mailboxes SET last_error=$2, next_available_at=$3 WHERE id=$1`, [mailbox.id, err.message, new Date(Date.now() + gapMs)]);
    }
    await logEvent('failed', { messageId: id, enrollmentId: enrollment.id, campaignId: campaign.id, contactId: contact.id, meta: { error: err.message } });
    console.error(`[scheduler] send failed to ${contact.email}: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

async function processCampaign(campaign) {
  if (!inSendWindow(campaign)) return;
  if (await bounceGuard(campaign)) return;

  const steps = await many('SELECT * FROM sequence_steps WHERE campaign_id=$1 ORDER BY step_number', [campaign.id]);
  if (!steps.length) return;
  const mailboxes = await loadMailboxes(campaign.id);
  if (!mailboxes.length) return;

  const due = await many(
    `SELECT e.*, ct.unsubscribed_at, ct.bounced_at FROM enrollments e JOIN contacts ct ON ct.id=e.contact_id
     WHERE e.campaign_id=$1 AND e.status='active' AND e.next_send_at <= now()
     ORDER BY e.next_send_at LIMIT 50`,
    [campaign.id]
  );

  for (const enrollment of due) {
    if (enrollment.unsubscribed_at || enrollment.bounced_at) {
      await query(`UPDATE enrollments SET status=$2, next_send_at=NULL WHERE id=$1`, [enrollment.id, enrollment.unsubscribed_at ? 'unsubscribed' : 'bounced']);
      continue;
    }
    const step = steps.find((s) => s.step_number === enrollment.current_step + 1);
    if (!step) {
      await query(`UPDATE enrollments SET status='completed', next_send_at=NULL WHERE id=$1`, [enrollment.id]);
      continue;
    }
    // Follow-ups stay on the same mailbox so the thread makes sense; first emails go to the least-used ready mailbox
    let mailbox = enrollment.mailbox_id ? mailboxes.find((m) => m.id === enrollment.mailbox_id) : null;
    if (!mailbox) mailbox = mailboxes.filter(mailboxReady).sort((a, b) => a.sent_today - b.sent_today)[0];
    if (!mailbox || !mailboxReady(mailbox)) continue;

    await sendStep({ campaign, steps, step, enrollment, mailbox });
    // refresh local view of this mailbox's capacity
    const fresh = await one('SELECT next_available_at FROM mailboxes WHERE id=$1', [mailbox.id]);
    mailbox.sent_today += 1;
    mailbox.next_available_at = fresh.next_available_at;
    if (!mailboxes.some(mailboxReady)) break;
  }

  // Mark campaign completed when nobody is left in progress
  const left = await one(`SELECT count(*)::int AS n FROM enrollments WHERE campaign_id=$1 AND status IN ('active','paused')`, [campaign.id]);
  const total = await one(`SELECT count(*)::int AS n FROM enrollments WHERE campaign_id=$1`, [campaign.id]);
  if (total.n > 0 && left.n === 0) await query(`UPDATE campaigns SET status='completed', updated_at=now() WHERE id=$1`, [campaign.id]);
}

export async function tick() {
  if (running) return;
  running = true;
  try {
    const campaigns = await many(`SELECT * FROM campaigns WHERE status='active' ORDER BY id`);
    for (const c of campaigns) {
      try { await processCampaign(c); } catch (err) { console.error(`[scheduler] campaign ${c.id}:`, err.message); }
    }
  } finally {
    running = false;
  }
}
