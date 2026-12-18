import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';
import { decrypt } from '../lib/crypto.js';

const transports = new Map();

function transportFor(mb) {
  const key = `${mb.id}:${new Date(mb.updated_at).getTime()}`;
  if (!transports.has(key)) {
    for (const k of transports.keys()) if (k.startsWith(`${mb.id}:`)) { transports.get(k).close(); transports.delete(k); }
    transports.set(key, nodemailer.createTransport({
      host: mb.smtp_host,
      port: mb.smtp_port,
      secure: mb.smtp_secure,          // true for 465, false for 587 (STARTTLS)
      auth: { user: mb.smtp_user, pass: decrypt(mb.smtp_pass_enc) },
      pool: true,
      maxConnections: 1,
      connectionTimeout: 20000,
    }));
  }
  return transports.get(key);
}

export function imapClient(mb) {
  return new ImapFlow({
    host: mb.imap_host,
    port: mb.imap_port,
    secure: mb.imap_secure,
    auth: { user: mb.imap_user, pass: decrypt(mb.imap_pass_enc) },
    logger: false,
    socketTimeout: 60000,
  });
}

export async function sendMail(mb, { to, subject, html, text, messageIdHeader, inReplyTo, references, headers = {} }) {
  const from = mb.from_name ? { name: mb.from_name, address: mb.email } : mb.email;
  return transportFor(mb).sendMail({
    from,
    to,
    subject,
    html,
    text,
    messageId: messageIdHeader,
    inReplyTo,
    references,
    headers,
  });
}

/** SMTP said this recipient does not exist / rejected permanently -> treat as hard bounce */
export function isRecipientRejection(err) {
  const code = Number(err?.responseCode);
  return (err?.code === 'EENVELOPE' || (err?.rejected && err.rejected.length > 0)) && code >= 550 && code <= 554;
}

/** Bad login / credentials -> problem with the mailbox, not the contact */
export function isAuthError(err) {
  return err?.code === 'EAUTH' || Number(err?.responseCode) === 535;
}

export async function testMailbox(mb) {
  const result = { smtp: { ok: false }, imap: { ok: false } };
  try {
    await transportFor(mb).verify();
    result.smtp.ok = true;
  } catch (err) {
    result.smtp.error = err.message;
  }
  const client = imapClient(mb);
  client.on('error', () => {});
  try {
    await client.connect();
    await client.logout();
    result.imap.ok = true;
  } catch (err) {
    result.imap.error = err.responseText || err.message;
  }
  return result;
}
