import { Router } from 'express';
import { many, one, query, tx, logEvent } from '../db.js';
import { HttpError } from '../lib/auth.js';
import { renderVars, spin, buildEmail } from '../lib/template.js';
import { sendMail } from '../services/mailer.js';

const router = Router();

/** Add contacts to a campaign (skips unsubscribed/bounced and people already in it). Returns count added. */
export async function enrollContacts(campaignId, contactIds) {
  if (!contactIds.length) return 0;
  const campaign = await one('SELECT kind, brief_id, user_id FROM campaigns WHERE id=$1', [campaignId]);
  if (!campaign) return 0;
  const first = await one('SELECT delay_days FROM sequence_steps WHERE campaign_id=$1 AND step_number=1', [campaignId]);
  const delay = first?.delay_days || 0;
  // Personalised campaigns only accept people whose own emails you approved
  const approvedOnly = campaign?.kind === 'personalized'
    ? `AND EXISTS (SELECT 1 FROM contact_drafts d WHERE d.contact_id=c.id AND d.brief_id=${Number(campaign.brief_id) || 0} AND d.status='approved')`
    : '';
  const { rowCount } = await query(
    `INSERT INTO enrollments (campaign_id, contact_id, next_send_at)
     SELECT $1, c.id, now() + ($3 || ' days')::interval FROM contacts c
     WHERE c.id = ANY($2) AND c.user_id = ${Number(campaign.user_id)} AND c.unsubscribed_at IS NULL AND c.bounced_at IS NULL ${approvedOnly}
     ON CONFLICT (campaign_id, contact_id) DO NOTHING`,
    [campaignId, contactIds, String(delay)]
  );
  return rowCount;
}

/** True when a contact in a 'write myself' campaign still needs one of its upcoming emails written */
const NEEDS_EMAILS_SQL = (e = 'e') => `EXISTS (
  SELECT 1 FROM sequence_steps s WHERE s.campaign_id=${e}.campaign_id AND s.step_number > ${e}.current_step AND (
    coalesce(btrim(${e}.custom_steps->(s.step_number-1)->>'body'),'') = ''
    OR ((s.step_number=1 OR NOT s.thread_reply) AND coalesce(btrim(${e}.custom_steps->(s.step_number-1)->>'subject'),'') = '')))`;

const STATS_SQL = `
  SELECT
    count(*)::int AS enrolled,
    count(*) FILTER (WHERE e.current_step > 0)::int AS contacted,
    count(*) FILTER (WHERE e.status='active')::int AS active,
    count(*) FILTER (WHERE e.status='paused')::int AS paused,
    count(*) FILTER (WHERE e.status='completed')::int AS completed,
    count(*) FILTER (WHERE e.replied_at IS NOT NULL)::int AS replied,
    count(*) FILTER (WHERE e.status='bounced')::int AS bounced,
    count(*) FILTER (WHERE e.status='unsubscribed')::int AS unsubscribed,
    count(*) FILTER (WHERE e.status='failed')::int AS failed,
    count(*) FILTER (WHERE EXISTS (SELECT 1 FROM messages m WHERE m.enrollment_id=e.id AND m.first_opened_at IS NOT NULL))::int AS opened,
    count(*) FILTER (WHERE EXISTS (SELECT 1 FROM messages m WHERE m.enrollment_id=e.id AND m.first_clicked_at IS NOT NULL))::int AS clicked,
    (SELECT count(*) FROM messages m WHERE m.campaign_id=$1 AND m.status IN ('sent','bounced'))::int AS emails_sent
  FROM enrollments e WHERE e.campaign_id=$1`;

async function loadCampaign(id) {
  const campaign = await one('SELECT * FROM campaigns WHERE id=$1', [id]);
  if (!campaign) throw new HttpError(404, 'Campaign not found');
  campaign.steps = await many('SELECT * FROM sequence_steps WHERE campaign_id=$1 ORDER BY step_number', [id]);
  campaign.mailboxes = await many(
    `SELECT m.id, m.email, m.from_name, m.name, m.is_active, m.last_error FROM mailboxes m
     JOIN campaign_mailboxes cm ON cm.mailbox_id=m.id WHERE cm.campaign_id=$1 ORDER BY m.id`, [id]);
  campaign.mailbox_ids = campaign.mailboxes.map((m) => m.id);
  campaign.stats = await one(STATS_SQL, [id]);
  campaign.brief = campaign.brief_id ? await one('SELECT id, name FROM briefs WHERE id=$1', [campaign.brief_id]) : null;
  if (campaign.kind === 'manual') {
    campaign.emails_missing = (await one(
      `SELECT count(*)::int AS n FROM enrollments e WHERE e.campaign_id=$1 AND e.status IN ('active','paused') AND ${NEEDS_EMAILS_SQL()}`, [id])).n;
  }
  if (campaign.kind === 'personalized') {
    // Approved personal emails for this brief that are not in this campaign yet
    campaign.approved_waiting = (await one(
      `SELECT count(*)::int AS n FROM contact_drafts d WHERE d.brief_id=$1 AND d.status='approved'
         AND NOT EXISTS (SELECT 1 FROM enrollments e WHERE e.campaign_id=$2 AND e.contact_id=d.contact_id)`,
      [campaign.brief_id, id])).n;
  }
  return campaign;
}

// Every /:id route only works on the current user's own campaigns
router.param('id', async (req, res, next, id) => {
  try {
    const own = /^\d+$/.test(id) && (await one('SELECT id FROM campaigns WHERE id=$1 AND user_id=$2', [id, req.uid]));
    if (!own) return res.status(404).json({ error: 'Campaign not found' });
    next();
  } catch (err) { next(err); }
});

router.get('/', async (req, res) => {
  const campaigns = await many('SELECT * FROM campaigns WHERE user_id=$1 ORDER BY created_at DESC', [req.uid]);
  for (const c of campaigns) {
    c.stats = await one(STATS_SQL, [c.id]);
    c.step_count = (await one('SELECT count(*)::int AS n FROM sequence_steps WHERE campaign_id=$1', [c.id])).n;
  }
  res.json(campaigns);
});

const SETTINGS = ['name', 'description', 'brief_id', 'timezone', 'send_days', 'start_hour', 'end_hour', 'track_opens', 'track_clicks', 'stop_on_reply', 'include_unsubscribe', 'unsubscribe_text', 'max_bounce_rate'];

async function saveCampaign(client, id, b) {
  const sets = [];
  const vals = [id];
  for (const k of SETTINGS) if (b[k] !== undefined) { vals.push(b[k]); sets.push(`${k}=$${vals.length}`); }
  if (b.start_hour !== undefined && b.end_hour !== undefined && Number(b.end_hour) <= Number(b.start_hour)) throw new HttpError(400, 'End hour must be after start hour');
  if (b.timezone) {
    try { new Intl.DateTimeFormat('en-US', { timeZone: b.timezone }); } catch { throw new HttpError(400, `Unknown timezone ${b.timezone}`); }
  }
  if (b.brief_id) {
    const ok = (await client.query('SELECT 1 FROM briefs WHERE id=$1 AND user_id=(SELECT user_id FROM campaigns WHERE id=$2)', [b.brief_id, id])).rowCount;
    if (!ok) throw new HttpError(400, 'Brief not found');
  }
  if (sets.length) await client.query(`UPDATE campaigns SET ${sets.join(', ')}, updated_at=now() WHERE id=$1`, vals);

  if (Array.isArray(b.steps)) {
    const kind = (await client.query('SELECT kind FROM campaigns WHERE id=$1', [id])).rows[0]?.kind;
    // Emails written by AI must be reviewed and approved before the campaign can launch
    if (b.ai_written && kind === 'standard') await client.query(`UPDATE campaigns SET sequence_review='pending', sequence_approved_at=NULL WHERE id=$1`, [id]);
    if (kind === 'standard') {
      b.steps.forEach((s, i) => { if (!String(s.body || '').trim()) throw new HttpError(400, `Step ${i + 1} has no body`); });
      if (b.steps[0] && !String(b.steps[0].subject || '').trim()) throw new HttpError(400, 'The first email needs a subject');
    }
    await client.query('DELETE FROM sequence_steps WHERE campaign_id=$1', [id]);
    for (const [i, s] of b.steps.entries()) {
      await client.query(
        `INSERT INTO sequence_steps (campaign_id, step_number, delay_days, subject, body, thread_reply) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, i + 1, Math.max(0, Number(s.delay_days) || 0), s.subject || '', s.body || '', s.thread_reply !== false]
      );
    }
  }
  if (Array.isArray(b.mailbox_ids)) {
    await client.query('DELETE FROM campaign_mailboxes WHERE campaign_id=$1', [id]);
    await client.query(`INSERT INTO campaign_mailboxes SELECT $1, m.id FROM mailboxes m WHERE m.id = ANY($2) AND m.user_id = (SELECT user_id FROM campaigns WHERE id=$1) ON CONFLICT DO NOTHING`, [id, b.mailbox_ids.map(Number)]);
  }
}

router.post('/', async (req, res) => {
  const b = req.body || {};
  if (!b.name) throw new HttpError(400, 'Campaign name is required');
  const id = await tx(async (c) => {
    const kind = b.kind === 'manual' ? 'manual' : 'standard';
    const { rows: [row] } = await c.query('INSERT INTO campaigns (name, user_id, kind) VALUES ($1,$2,$3) RETURNING id', [b.name, req.uid, kind]);
    await saveCampaign(c, row.id, b);
    return row.id;
  });
  res.status(201).json(await loadCampaign(id));
});

router.get('/:id', async (req, res) => {
  const campaign = await loadCampaign(req.params.id);
  campaign.step_stats = await many(
    `SELECT s.step_number, s.subject,
       count(m.id) FILTER (WHERE m.status IN ('sent','bounced'))::int AS sent,
       count(m.id) FILTER (WHERE m.first_opened_at IS NOT NULL)::int AS opened,
       count(m.id) FILTER (WHERE m.first_clicked_at IS NOT NULL)::int AS clicked,
       count(m.id) FILTER (WHERE m.replied_at IS NOT NULL)::int AS replied,
       count(m.id) FILTER (WHERE m.status='bounced')::int AS bounced
     FROM sequence_steps s LEFT JOIN messages m ON m.campaign_id=s.campaign_id AND m.step_number=s.step_number
     WHERE s.campaign_id=$1 GROUP BY s.step_number, s.subject ORDER BY s.step_number`,
    [campaign.id]
  );
  res.json(campaign);
});

router.put('/:id', async (req, res) => {
  await loadCampaign(req.params.id);
  await tx((c) => saveCampaign(c, Number(req.params.id), req.body || {}));
  res.json(await loadCampaign(req.params.id));
});

router.delete('/:id', async (req, res) => {
  await query('DELETE FROM campaigns WHERE id=$1', [req.params.id]);
  res.json({ ok: true });
});

router.post('/:id/approve-sequence', async (req, res) => {
  const c = await loadCampaign(req.params.id);
  if (!c.steps.length) throw new HttpError(400, 'There are no emails to approve');
  await query(`UPDATE campaigns SET sequence_review='approved', sequence_approved_at=now(), updated_at=now() WHERE id=$1`, [c.id]);
  await logEvent('sequence_approved', { campaignId: c.id });
  res.json(await loadCampaign(c.id));
});

router.post('/:id/start', async (req, res) => {
  const c = await loadCampaign(req.params.id);
  if (!c.steps.length) throw new HttpError(400, 'Add at least one email to the sequence first');
  if (c.sequence_review === 'pending') throw new HttpError(400, 'The AI wrote these emails. Review and approve them on the Emails tab before launching.');
  if (!c.mailbox_ids.length) throw new HttpError(400, 'Pick at least one mailbox to send from');
  if (!c.stats.enrolled) throw new HttpError(400, 'Add some contacts to this campaign first');
  if (c.kind === 'manual' && c.emails_missing) throw new HttpError(400, `${c.emails_missing} contact${c.emails_missing === 1 ? ' still needs' : 's still need'} their emails written. Open the Contacts tab and choose “Needs emails”.`);
  await query(`UPDATE campaigns SET status='active', paused_reason=NULL, updated_at=now() WHERE id=$1`, [c.id]);
  await logEvent('campaign_started', { campaignId: c.id });
  res.json(await loadCampaign(c.id));
});

router.post('/:id/pause', async (req, res) => {
  await query(`UPDATE campaigns SET status='paused', paused_reason='Paused manually', updated_at=now() WHERE id=$1`, [req.params.id]);
  await logEvent('campaign_paused', { campaignId: Number(req.params.id), meta: { reason: 'manual' } });
  res.json(await loadCampaign(req.params.id));
});

router.post('/:id/enroll', async (req, res) => {
  const c = await loadCampaign(req.params.id);
  let ids = (req.body.contact_ids || []).map(Number);
  if (req.body.tag) ids = ids.concat((await many('SELECT id FROM contacts WHERE $1 = ANY(tags) AND user_id=$2', [req.body.tag, req.uid])).map((r) => r.id));
  if (req.body.all) ids = (await many('SELECT id FROM contacts WHERE user_id=$1', [req.uid])).map((r) => r.id);
  if (req.body.approved_drafts && c.brief_id) ids = ids.concat((await many(`SELECT contact_id AS id FROM contact_drafts WHERE brief_id=$1 AND status='approved'`, [c.brief_id])).map((r) => r.id));
  const added = await enrollContacts(c.id, [...new Set(ids)]);
  if (c.status === 'completed' && added) await query(`UPDATE campaigns SET status='active' WHERE id=$1`, [c.id]);
  res.json({ added });
});

const ENROLL_FILTERS = {
  all: 'TRUE',
  active: `e.status='active'`,
  not_contacted: `e.current_step=0 AND e.status='active'`,
  not_opened: `e.current_step>0 AND e.status NOT IN ('bounced') AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.enrollment_id=e.id AND m.first_opened_at IS NOT NULL)`,
  opened: `EXISTS (SELECT 1 FROM messages m WHERE m.enrollment_id=e.id AND m.first_opened_at IS NOT NULL)`,
  opened_no_reply: `e.replied_at IS NULL AND EXISTS (SELECT 1 FROM messages m WHERE m.enrollment_id=e.id AND m.first_opened_at IS NOT NULL)`,
  clicked: `EXISTS (SELECT 1 FROM messages m WHERE m.enrollment_id=e.id AND m.first_clicked_at IS NOT NULL)`,
  replied: 'e.replied_at IS NOT NULL',
  bounced: `e.status='bounced'`,
  unsubscribed: `e.status='unsubscribed'`,
  completed: `e.status='completed'`,
  paused: `e.status='paused'`,
  needs_emails: `e.status IN ('active','paused') AND ${NEEDS_EMAILS_SQL()}`,
  own_emails: `EXISTS (SELECT 1 FROM jsonb_array_elements(e.custom_steps) x WHERE coalesce(btrim(x->>'body'),'') <> '')`,
  failed: `e.status IN ('failed','stopped')`,
};

router.get('/:id/enrollments', async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(200, Number(req.query.limit) || 50);
  const params = [req.params.id];
  const where = ['e.campaign_id=$1', ENROLL_FILTERS[req.query.filter] || 'TRUE'];
  if (req.query.search) {
    params.push(`%${req.query.search}%`);
    where.push(`(c.email ILIKE $2 OR c.first_name ILIKE $2 OR c.last_name ILIKE $2 OR c.company ILIKE $2)`);
  }
  const w = where.join(' AND ');
  const total = (await one(`SELECT count(*)::int AS n FROM enrollments e JOIN contacts c ON c.id=e.contact_id WHERE ${w}`, params)).n;
  params.push(limit, (page - 1) * limit);
  const rows = await many(
    `SELECT e.*, c.email, c.first_name, c.last_name, c.company, mb.email AS mailbox_email,
       (SELECT count(*)::int FROM jsonb_array_elements(e.custom_steps) x WHERE coalesce(btrim(x->>'body'),'') <> '') AS own_steps,
       ${NEEDS_EMAILS_SQL()} AS needs_emails,
       agg.opens, agg.clicks, agg.last_opened_at, agg.first_opened_at, agg.bounce_reason
     FROM enrollments e JOIN contacts c ON c.id=e.contact_id LEFT JOIN mailboxes mb ON mb.id=e.mailbox_id
     LEFT JOIN LATERAL (
       SELECT coalesce(sum(open_count),0)::int AS opens, coalesce(sum(click_count),0)::int AS clicks,
              max(last_opened_at) AS last_opened_at, min(first_opened_at) AS first_opened_at, max(bounce_reason) AS bounce_reason
       FROM messages m WHERE m.enrollment_id=e.id) agg ON TRUE
     WHERE ${w} ORDER BY e.last_sent_at DESC NULLS LAST, e.id DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  res.json({ rows, total, page, limit });
});

/* ---------- One contact's own emails (write them yourself) ---------- */
async function loadEnrollment(campaignId, eid) {
  const e = await one(
    `SELECT e.*, c.email, c.first_name, c.last_name, c.company, c.title FROM enrollments e JOIN contacts c ON c.id=e.contact_id WHERE e.id=$1 AND e.campaign_id=$2`,
    [eid, campaignId]);
  if (!e) throw new HttpError(404, 'This contact is not in the campaign');
  return e;
}

router.get('/:id/enrollments/:eid/emails', async (req, res) => {
  const c = await loadCampaign(req.params.id);
  const e = await loadEnrollment(c.id, req.params.eid);
  const sent = await many(`SELECT step_number, subject, body_html, sent_at FROM messages WHERE enrollment_id=$1 AND status IN ('sent','bounced') ORDER BY step_number`, [e.id]);
  const draft = c.kind === 'personalized'
    ? await one(`SELECT steps FROM contact_drafts WHERE contact_id=$1 AND brief_id=$2 AND status='approved'`, [e.contact_id, c.brief_id]) : null;
  const steps = c.steps.map((st, i) => {
    const own = e.custom_steps?.[i];
    const base = c.kind === 'personalized' ? (draft?.steps?.[i] || {}) : st;
    return {
      step_number: st.step_number, delay_days: st.delay_days, thread_reply: st.thread_reply,
      needs_subject: st.step_number === 1 || !st.thread_reply,
      template: c.kind === 'manual' ? null : { subject: base.subject || '', body: base.body || '' },
      own: own && String(own.body || '').trim() ? { subject: own.subject || '', body: own.body } : null,
      sent: sent.find((m) => m.step_number === st.step_number) || null,
    };
  });
  res.json({
    enrollment: { id: e.id, status: e.status, current_step: e.current_step, waiting_for_emails: e.waiting_for_emails },
    contact: { id: e.contact_id, email: e.email, first_name: e.first_name, last_name: e.last_name, company: e.company, title: e.title },
    kind: c.kind, steps,
  });
});

router.put('/:id/enrollments/:eid/emails', async (req, res) => {
  const c = await loadCampaign(req.params.id);
  const e = await loadEnrollment(c.id, req.params.eid);
  const input = Array.isArray(req.body?.steps) ? req.body.steps : [];
  const custom = c.steps.map((st, i) => {
    // Emails already sent can't be changed
    if (st.step_number <= e.current_step) return e.custom_steps?.[i] ?? null;
    const x = input[i] || {};
    const body = String(x.body || '').trim();
    const subject = String(x.subject || '').trim();
    const needsSubject = st.step_number === 1 || !st.thread_reply;
    const label = st.step_number === 1 ? 'The first email' : `Follow-up ${st.step_number - 1}`;
    if (c.kind === 'manual') {
      // Half-written is fine to save; nothing goes to this person until every email is written
      if (body && needsSubject && !subject) throw new HttpError(400, `${label} needs a subject`);
    } else if (body && needsSubject && !subject && !(c.steps[i].subject || '').trim()) {
      throw new HttpError(400, `${label} needs a subject`);
    }
    return body ? { subject: needsSubject ? subject : '', body } : null;
  });
  const row = await one(`UPDATE enrollments SET custom_steps=$2 WHERE id=$1 RETURNING *`, [e.id, JSON.stringify(custom)]);
  // Paused only because an email was missing? Now that it's written, carry on.
  const stillMissing = c.kind === 'manual' && (await one(`SELECT ${NEEDS_EMAILS_SQL()} AS m FROM enrollments e WHERE e.id=$1`, [e.id])).m;
  if (row.waiting_for_emails && !stillMissing) {
    await query(`UPDATE enrollments SET waiting_for_emails=FALSE, status=CASE WHEN status='paused' THEN 'active' ELSE status END, next_send_at=COALESCE(next_send_at, now()) WHERE id=$1`, [e.id]);
  }
  const written = custom.filter(Boolean).length;
  res.json({ ok: true, own_steps: written, total: c.steps.length, complete: written === c.steps.length });
});

router.post('/:id/enrollments/:eid/:action', async (req, res) => {
  const { id, eid, action } = req.params;
  if (action === 'pause') await query(`UPDATE enrollments SET status='paused' WHERE id=$1 AND campaign_id=$2 AND status='active'`, [eid, id]);
  else if (action === 'resume') await query(`UPDATE enrollments SET status='active', next_send_at=COALESCE(next_send_at, now()) WHERE id=$1 AND campaign_id=$2 AND status IN ('paused','failed','stopped')`, [eid, id]);
  else if (action === 'remove') await query('DELETE FROM enrollments WHERE id=$1 AND campaign_id=$2', [eid, id]);
  else if (action === 'mark-replied') {
    await query(`UPDATE enrollments SET status='replied', replied_at=COALESCE(replied_at, now()), next_send_at=NULL WHERE id=$1 AND campaign_id=$2`, [eid, id]);
    const e = await one('SELECT contact_id FROM enrollments WHERE id=$1', [eid]);
    if (e) await logEvent('reply', { enrollmentId: Number(eid), campaignId: Number(id), contactId: e.contact_id, meta: { manual: true } });
  } else throw new HttpError(400, 'Unknown action');
  res.json({ ok: true });
});

/* ---------- Every email this campaign has sent ---------- */
const MESSAGE_FILTERS = {
  all: 'TRUE',
  sent: `m.status='sent'`,
  opened: 'm.first_opened_at IS NOT NULL',
  not_opened: `m.status='sent' AND m.first_opened_at IS NULL`,
  clicked: 'm.first_clicked_at IS NOT NULL',
  replied: 'm.replied_at IS NOT NULL',
  bounced: `m.status='bounced'`,
  failed: `m.status='failed'`,
};

router.get('/:id/messages', async (req, res) => {
  const page = Math.max(1, Number(req.query.page) || 1);
  const limit = Math.min(200, Number(req.query.limit) || 50);
  const params = [req.params.id];
  const where = ['m.campaign_id=$1', `m.status <> 'queued'`];
  if (req.query.step) { params.push(Number(req.query.step)); where.push(`m.step_number=$${params.length}`); }
  if (req.query.search) {
    params.push(`%${req.query.search}%`);
    where.push(`(m.to_email ILIKE $${params.length} OR c.first_name ILIKE $${params.length} OR c.last_name ILIKE $${params.length} OR c.company ILIKE $${params.length} OR m.subject ILIKE $${params.length})`);
  }
  const base = where.join(' AND ');
  const counts = await one(
    `SELECT ${Object.entries(MESSAGE_FILTERS).map(([k, f]) => `count(*) FILTER (WHERE ${f})::int AS ${k}`).join(', ')}
     FROM messages m LEFT JOIN contacts c ON c.id=m.contact_id WHERE ${base}`, params);
  const w = `${base} AND ${MESSAGE_FILTERS[req.query.status] || 'TRUE'}`;
  const total = (await one(`SELECT count(*)::int AS n FROM messages m LEFT JOIN contacts c ON c.id=m.contact_id WHERE ${w}`, params)).n;
  params.push(limit, (page - 1) * limit);
  const rows = await many(
    `SELECT m.id, m.step_number, m.subject, m.to_email, m.status, m.error, m.sent_at, m.open_count, m.first_opened_at, m.last_opened_at,
            m.click_count, m.first_clicked_at, m.replied_at, m.bounced_at, m.bounce_type, m.bounce_reason,
            m.contact_id, c.first_name, c.last_name, c.company, mb.email AS mailbox_email
     FROM messages m LEFT JOIN contacts c ON c.id=m.contact_id LEFT JOIN mailboxes mb ON mb.id=m.mailbox_id
     WHERE ${w} ORDER BY m.sent_at DESC NULLS LAST, m.created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
  res.json({ rows, total, page, limit, counts });
});

/* ---------- One email: full content + everything that happened to it ---------- */
router.get('/:id/messages/:mid', async (req, res) => {
  const message = await one(
    `SELECT m.*, c.first_name, c.last_name, c.company, mb.email AS mailbox_email, mb.from_name
     FROM messages m LEFT JOIN contacts c ON c.id=m.contact_id LEFT JOIN mailboxes mb ON mb.id=m.mailbox_id
     WHERE m.id=$1 AND m.campaign_id=$2`, [req.params.mid, req.params.id]);
  if (!message) throw new HttpError(404, 'Email not found');
  const events = await many(
    `SELECT id, type, meta, ip, user_agent, created_at FROM events
     WHERE message_id=$1 AND NOT (type='open' AND meta ? 'suspected_bot') ORDER BY created_at`, [message.id]);
  const replies = await many('SELECT id, subject, body_text, is_auto_reply, received_at FROM replies WHERE message_id=$1 ORDER BY received_at', [message.id]);
  res.json({ message, events, replies });
});

async function previewData(campaignId, stepNumber, contactId) {
  let step = await one('SELECT * FROM sequence_steps WHERE campaign_id=$1 AND step_number=$2', [campaignId, stepNumber || 1]);
  if (!step) throw new HttpError(404, 'Step not found');
  const camp = await one('SELECT kind, brief_id FROM campaigns WHERE id=$1', [campaignId]);
  if (camp?.kind === 'personalized') {
    const d = contactId
      ? await one(`SELECT steps, contact_id FROM contact_drafts WHERE contact_id=$1 AND brief_id=$2 AND status='approved'`, [contactId, camp.brief_id])
      : (await one(`SELECT d.steps, d.contact_id FROM contact_drafts d JOIN enrollments e ON e.contact_id=d.contact_id AND e.campaign_id=$1
                    WHERE d.brief_id=$2 AND d.status='approved' ORDER BY e.id LIMIT 1`, [campaignId, camp.brief_id]))
        || (await one(`SELECT steps, contact_id FROM contact_drafts WHERE brief_id=$1 AND status='approved' ORDER BY id LIMIT 1`, [camp.brief_id]));
    if (!d) throw new HttpError(404, 'No approved personal emails in this campaign yet');
    const ds = d.steps[(stepNumber || 1) - 1];
    if (!ds) throw new HttpError(404, 'This contact has no email for this step');
    step = { ...step, subject: ds.subject, body: ds.body };
    contactId = d.contact_id;
  }
  // A contact's own hand-written version of this step wins over the template
  const i = (stepNumber || 1) - 1;
  const ownWritten = `coalesce(btrim(e.custom_steps->${i}->>'body'),'') <> ''`;
  const own = contactId
    ? await one(`SELECT e.custom_steps->${i} AS s, e.contact_id FROM enrollments e WHERE e.campaign_id=$1 AND e.contact_id=$2 AND ${ownWritten}`, [campaignId, contactId])
    : camp?.kind === 'manual'
      ? await one(`SELECT e.custom_steps->${i} AS s, e.contact_id FROM enrollments e WHERE e.campaign_id=$1 AND ${ownWritten} ORDER BY e.id LIMIT 1`, [campaignId])
      : null;
  if (own) { step = { ...step, subject: own.s.subject || step.subject, body: own.s.body }; contactId = own.contact_id; }
  else if (camp?.kind === 'manual') throw new HttpError(404, contactId ? "This email isn't written yet for this contact" : 'No one has this email written yet. Write it on the Contacts tab.');
  const contact = contactId
    ? await one('SELECT * FROM contacts WHERE id=$1 AND user_id=(SELECT user_id FROM campaigns WHERE id=$2)', [contactId, campaignId])
    : await one('SELECT c.* FROM contacts c JOIN enrollments e ON e.contact_id=c.id WHERE e.campaign_id=$1 ORDER BY e.id LIMIT 1', [campaignId]);
  const mailbox = await one('SELECT m.* FROM mailboxes m JOIN campaign_mailboxes cm ON cm.mailbox_id=m.id WHERE cm.campaign_id=$1 LIMIT 1', [campaignId]);
  const sample = contact || { first_name: 'Alex', last_name: 'Doe', company: 'Acme Inc', email: 'alex@acme.com', title: 'Founder', custom: {} };
  const s = renderVars(step.subject, sample, mailbox || {});
  const b = renderVars(step.body, sample, mailbox || {});
  const signature = mailbox ? renderVars(mailbox.signature || '', sample, mailbox).text : '';
  const { html, text } = buildEmail({ body: spin(b.text), signature, tracking: false });
  return { step, contact: sample, mailbox, subject: spin(s.text), html, text, missing: [...new Set([...s.missing, ...b.missing])] };
}

router.get('/:id/preview', async (req, res) => {
  const p = await previewData(req.params.id, Number(req.query.step) || 1, req.query.contact_id);
  res.json({ subject: p.subject, html: p.html, text: p.text, missing: p.missing, contact: p.contact, from: p.mailbox?.email || null });
});

router.post('/:id/test', async (req, res) => {
  if (!req.body.to) throw new HttpError(400, 'Enter an email address to send the test to');
  const p = await previewData(req.params.id, Number(req.body.step) || 1, req.body.contact_id);
  if (!p.mailbox) throw new HttpError(400, 'Pick a mailbox for this campaign first');
  try {
    await sendMail(p.mailbox, { to: req.body.to, subject: `[TEST] ${p.subject}`, html: p.html, text: p.text, messageIdHeader: `<test-${Date.now()}@${p.mailbox.email.split('@')[1]}>` });
  } catch (err) {
    throw new HttpError(502, `Send failed: ${err.message}`);
  }
  res.json({ ok: true });
});

export default router;
