import { config } from '../config.js';
import { sign } from './crypto.js';

export const BUILTIN_VARS = ['first_name', 'last_name', 'full_name', 'company', 'title', 'website', 'email', 'sender_name'];

function contactVars(contact = {}, mailbox = {}) {
  const custom = Object.fromEntries(Object.entries(contact.custom || {}).map(([k, v]) => [k.toLowerCase(), v]));
  return {
    ...custom,
    first_name: contact.first_name,
    last_name: contact.last_name,
    full_name: [contact.first_name, contact.last_name].filter(Boolean).join(' '),
    company: contact.company,
    title: contact.title,
    website: contact.website,
    email: contact.email,
    sender_name: mailbox.from_name || mailbox.name,
  };
}

/** {{first_name}} or {{first_name|there}} (fallback after the pipe). Returns { text, missing } */
export function renderVars(text, contact, mailbox) {
  const vars = contactVars(contact, mailbox);
  const missing = new Set();
  const out = String(text || '').replace(/\{\{\s*([\w.-]+)\s*(?:\|([^}]*))?\}\}/g, (_, key, fallback) => {
    const v = vars[key.toLowerCase()];
    if (v != null && String(v).trim() !== '') return String(v).trim();
    if (fallback === undefined) missing.add(key);
    return (fallback || '').trim();
  });
  return { text: out, missing: [...missing] };
}

/** Spintax: {Hi|Hello|Hey} picks one at random, so every email is slightly different. */
export function spin(text) {
  let prev;
  let out = String(text || '');
  do {
    prev = out;
    out = out.replace(/\{([^{}]*\|[^{}]*)\}/g, (_, opts) => {
      const o = opts.split('|');
      return o[Math.floor(Math.random() * o.length)];
    });
  } while (out !== prev);
  return out;
}

const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const clickUrl = (messageId, url) =>
  `${config.publicUrl}/t/c/${messageId}?u=${encodeURIComponent(url)}&s=${sign(`${messageId}|${url}`)}`;
export const openPixelUrl = (messageId) => `${config.publicUrl}/t/o/${messageId}.gif`;
export const unsubscribeUrl = (messageId) => `${config.publicUrl}/u/${messageId}.${sign(messageId)}`;

// Matches [text](https://url) OR a bare https://url
const LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<]*[^\s<.,;:!?)\]'"])/g;

/**
 * Turn the plain-text body the user writes into a light, personal-looking HTML email + plain-text part.
 * Adds click tracking, open pixel and unsubscribe link depending on campaign settings.
 */
export function buildEmail({ body, signature = '', messageId, campaign = {}, tracking = true }) {
  const trackClicks = tracking && campaign.track_clicks !== false && messageId;
  const trackOpens = tracking && campaign.track_opens !== false && messageId;
  const withUnsub = tracking && campaign.include_unsubscribe !== false && messageId;

  const full = signature ? `${body}\n\n${signature}` : body;

  // ---- HTML ----
  let html = '';
  let last = 0;
  for (const m of full.matchAll(LINK_RE)) {
    html += escapeHtml(full.slice(last, m.index));
    const label = m[1] || m[3];
    const url = m[2] || m[3];
    const href = trackClicks ? clickUrl(messageId, url) : url;
    html += `<a href="${escapeHtml(href)}">${escapeHtml(label)}</a>`;
    last = m.index + m[0].length;
  }
  html += escapeHtml(full.slice(last));
  html = html.replace(/\r?\n/g, '<br>\n');

  if (withUnsub) {
    html += `<br>\n<br>\n<span style="font-size:12px;color:#888"><a href="${escapeHtml(unsubscribeUrl(messageId))}" style="color:#888">${escapeHtml(campaign.unsubscribe_text || 'Unsubscribe')}</a></span>`;
  }
  if (trackOpens) {
    html += `<img src="${openPixelUrl(messageId)}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0">`;
  }
  html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#222">${html}</div>`;

  // ---- Plain text ----
  let text = full.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1 ($2)');
  if (withUnsub) text += `\n\n${campaign.unsubscribe_text || 'Unsubscribe'}: ${unsubscribeUrl(messageId)}`;

  return { html, text };
}
