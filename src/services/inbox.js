// Reads each mailbox over IMAP to detect replies, auto-replies (out of office) and bounce notices.
import { simpleParser } from 'mailparser';
import { query, many, one, logEvent } from '../db.js';
import { imapClient } from './mailer.js';
import { recordBounce, recordReply } from './outcomes.js';

const FIRST_SYNC_DAYS = 7;
let running = false;

const BOUNCE_FROM = /mailer-daemon|postmaster|mail delivery (subsystem|system)/i;
const BOUNCE_SUBJECT = /undeliver|delivery status notification \(failure\)|mail delivery failed|returned mail|delivery fail|failure notice|address not found|could not be delivered|rejected/i;
const AUTO_SUBJECT = /out of (the )?office|automatic reply|auto[- ]?reply|autoreply|away from (the )?office|on vacation|abwesenheit|absence/i;

function isBounce(parsed, from) {
  const ct = parsed.headers.get('content-type');
  const isReport = ct && ct.value === 'multipart/report';
  return isReport || BOUNCE_FROM.test(from || '') || (BOUNCE_FROM.test(parsed.from?.text || '') && BOUNCE_SUBJECT.test(parsed.subject || ''));
}

function isAutoReply(parsed) {
  const h = parsed.headers;
  const autoSubmitted = String(h.get('auto-submitted') || '').toLowerCase();
  if (autoSubmitted && autoSubmitted !== 'no') return true;
  if (h.has('x-autoreply') || h.has('x-autorespond')) return true;
  const precedence = String(h.get('precedence') || '').toLowerCase();
  if (['auto_reply', 'bulk', 'junk'].includes(precedence)) return true;
  return AUTO_SUBJECT.test(parsed.subject || '');
}

function refsOf(parsed) {
  const refs = [];
  if (parsed.inReplyTo) refs.push(...String(parsed.inReplyTo).match(/<[^>]+>/g) || []);
  const r = parsed.references;
  if (r) (Array.isArray(r) ? r : String(r).split(/\s+/)).forEach((x) => x && refs.push(x.trim()));
  return [...new Set(refs)];
}

async function handleBounce(mb, parsed) {
  // Collect the bounce report text + attached original headers
  let blob = `${parsed.text || ''}\n${parsed.html || ''}`;
  for (const a of parsed.attachments || []) {
    if (/message\/|text\//.test(a.contentType)) blob += `\n${a.content.toString('utf8')}`;
  }

  let message = null;
  const mids = [...blob.matchAll(/Message-ID:\s*(<[^>\s]+>)/gi)].map((m) => m[1]);
  if (mids.length) message = await one('SELECT * FROM messages WHERE message_id_header = ANY($1) ORDER BY sent_at DESC LIMIT 1', [mids]);

  if (!message) {
    const recipients = new Set();
    const xf = parsed.headers.get('x-failed-recipients');
    if (xf) String(xf).split(',').forEach((e) => recipients.add(e.trim().toLowerCase()));
    for (const m of blob.matchAll(/(?:Final|Original)-Recipient:\s*rfc822;\s*<?([^\s>;]+@[^\s>;]+)/gi)) recipients.add(m[1].toLowerCase());
    if (!recipients.size) {
      // Last resort: any address in the bounce text we actually emailed from this mailbox
      for (const m of blob.matchAll(/[\w.+'-]+@[\w-]+\.[\w.-]+/g)) recipients.add(m[0].toLowerCase());
    }
    if (recipients.size) {
      message = await one(
        `SELECT * FROM messages WHERE mailbox_id=$1 AND lower(to_email) = ANY($2) AND status IN ('sent','bounced') ORDER BY sent_at DESC LIMIT 1`,
        [mb.id, [...recipients]]
      );
    }
  }
  if (!message) return 'bounce_unmatched';

  const status = blob.match(/Status:\s*([245])\.\d{1,3}\.\d{1,3}/i) || blob.match(/\b[45]\d\d[\s-]+([45])\.\d{1,3}\.\d{1,3}/);
  const type = status && status[1] === '4' ? 'soft' : 'hard';
  const diag = (blob.match(/Diagnostic-Code:\s*([^\n]+(?:\n[ \t][^\n]+)*)/i)?.[1] || parsed.subject || 'Bounced').replace(/\s+/g, ' ').trim();

  await recordBounce({ message, type, reason: diag });
  return `bounce_${type}`;
}

async function handleReply(mb, parsed, from) {
  const refs = refsOf(parsed);
  let message = refs.length
    ? await one('SELECT * FROM messages WHERE message_id_header = ANY($1) ORDER BY sent_at DESC LIMIT 1', [refs])
    : null;
  if (!message) {
    message = await one(
      `SELECT * FROM messages WHERE mailbox_id=$1 AND lower(to_email)=$2 AND status='sent' ORDER BY sent_at DESC LIMIT 1`,
      [mb.id, from]
    );
  }
  if (!message) return 'ignored';

  const auto = isAutoReply(parsed);
  const receivedAt = parsed.date || new Date();
  const reply = await one(
    `INSERT INTO replies (mailbox_id, contact_id, enrollment_id, message_id, campaign_id, from_email, subject, body_text, is_auto_reply, received_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
    [mb.id, message.contact_id, message.enrollment_id, message.id, message.campaign_id, from, parsed.subject || '', (parsed.text || '').slice(0, 20000), auto, receivedAt]
  );

  if (auto) {
    await logEvent('auto_reply', { messageId: message.id, enrollmentId: message.enrollment_id, campaignId: message.campaign_id, contactId: message.contact_id, meta: { reply_id: reply.id, subject: parsed.subject } });
    return 'auto_reply';
  }
  await recordReply({ message, replyAt: receivedAt, replyId: reply.id });
  return 'reply';
}

async function processRaw(mb, source) {
  const parsed = await simpleParser(source);
  const from = parsed.from?.value?.[0]?.address?.toLowerCase();
  const key = parsed.messageId || `${from}|${parsed.date?.toISOString()}|${parsed.subject}`;

  const seen = await one('SELECT 1 FROM inbound_log WHERE mailbox_id=$1 AND message_id_header=$2', [mb.id, key]);
  if (seen) return;
  if (from === mb.email.toLowerCase()) return;

  let kind;
  if (isBounce(parsed, from)) kind = await handleBounce(mb, parsed);
  else kind = await handleReply(mb, parsed, from);

  await query('INSERT INTO inbound_log (mailbox_id, message_id_header, kind) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [mb.id, key, kind]);
}

export async function syncMailbox(mb) {
  const client = imapClient(mb);
  client.on('error', (err) => console.error(`[inbox] ${mb.email}: ${err.message}`));
  await client.connect();
  let processed = 0;
  try {
    const lock = await client.getMailboxLock('INBOX');
    try {
      const uidValidity = String(client.mailbox.uidValidity);
      let lastUid = Number(mb.imap_last_uid || 0);
      if (mb.imap_uidvalidity && mb.imap_uidvalidity !== uidValidity) lastUid = 0;

      let range;
      if (!lastUid) {
        const uids = await client.search({ since: new Date(Date.now() - FIRST_SYNC_DAYS * 86400000) }, { uid: true });
        range = uids && uids.length ? uids : null;
      } else {
        range = `${lastUid + 1}:*`;
      }

      let maxUid = lastUid;
      if (range) {
        const batch = [];
        for await (const msg of client.fetch(range, { uid: true, source: true }, { uid: true })) {
          if (msg.uid <= lastUid) continue;
          batch.push(msg);
        }
        for (const msg of batch) {
          try { await processRaw(mb, msg.source); processed++; } catch (err) { console.error(`[inbox] ${mb.email} uid ${msg.uid}: ${err.message}`); }
          maxUid = Math.max(maxUid, msg.uid);
        }
      }
      if (!maxUid) maxUid = Math.max(0, Number(client.mailbox.uidNext || 1) - 1);
      await query('UPDATE mailboxes SET imap_last_uid=$2, imap_uidvalidity=$3, last_sync_at=now() WHERE id=$1', [mb.id, maxUid, uidValidity]);
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return processed;
}

export async function syncAll() {
  if (running) return;
  running = true;
  try {
    const mailboxes = await many('SELECT * FROM mailboxes WHERE is_active ORDER BY id');
    for (const mb of mailboxes) {
      try {
        await syncMailbox(mb);
      } catch (err) {
        await query('UPDATE mailboxes SET last_error=$2 WHERE id=$1', [mb.id, `Inbox sync failed: ${err.responseText || err.message}`]);
        console.error(`[inbox] ${mb.email}: ${err.message}`);
      }
    }
  } finally {
    running = false;
  }
}

export { processRaw as _processRaw };
