// Helpers for turning messy uploaded rows into clean contacts + companies.

const FREE_EMAIL = /^(gmail|googlemail|yahoo|ymail|hotmail|outlook|live|msn|icloud|me|mac|aol|proton|protonmail|pm|gmx|mail|yandex|qq|163|126|rediffmail|zohomail|tutanota|fastmail|hey)\./i;

/** Rule-based column guess (used when AI is off, and as a safety net). */
export function ruleField(header) {
  const k = String(header).toLowerCase().replace(/[^a-z]/g, '');
  if (/mail/.test(k)) return 'email';
  if (/^(first|fname|given)/.test(k)) return 'first_name';
  if (/^(last|lname|surname|family)/.test(k)) return 'last_name';
  if (/^(name|fullname|contactname|contact|person)$/.test(k)) return 'full_name';
  if (/linkedin/.test(k)) return 'linkedin'; // before 'website': "LinkedIn URL" is not their website
  if (/(website|domain|url|site|homepage)/.test(k)) return 'website';
  if (/(company|organi|business|employer|account|practice|clinic|firm|agency)/.test(k)) return 'company';
  if (/(title|role|position|designation|job)/.test(k)) return 'title';
  if (/(phone|mobile|tel|cell)/.test(k)) return 'phone';
  if (!k) return 'ignore';
  return 'custom';
}

export function ruleMapHeaders(headers) {
  const used = new Set();
  return Object.fromEntries(headers.map((h) => {
    let f = ruleField(h);
    if (f !== 'custom' && f !== 'ignore') { if (used.has(f)) f = 'custom'; used.add(f); }
    return [h, f];
  }));
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
export const normKey = (h) => String(h).trim().toLowerCase().replace(/[\s\-/.]+/g, '_').replace(/[^a-z0-9_]/g, '');

export function domainFromWebsite(url) {
  const s = String(url || '').trim().toLowerCase();
  if (!s) return null;
  const host = s.replace(/^[a-z]+:\/\//, '').replace(/^www\./, '').split(/[/?#:]/)[0];
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

export function emailDomain(email) {
  const d = String(email || '').split('@')[1]?.toLowerCase();
  return d && !FREE_EMAIL.test(d) ? d : null;
}
export const isFreeEmail = (email) => FREE_EMAIL.test(String(email || '').split('@')[1] || '');

/** "heartwell-cardio.com" -> "Heartwell Cardio" (a guess the user can edit) */
export function nameFromDomain(domain) {
  const base = domain.split('.').slice(0, -1).join(' ') || domain;
  return base.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim();
}

/** Apply a {header: field} mapping to one raw row. */
export function applyMapping(row, mapping) {
  const out = { custom: {} };
  for (const [header, field] of Object.entries(mapping)) {
    const value = String(row[header] ?? '').trim();
    if (!value || field === 'ignore') continue;
    if (field === 'custom') out.custom[normKey(header)] = value;
    else if (!out[field]) out[field] = value;
  }
  if (out.full_name && !out.first_name) {
    const [first, ...rest] = out.full_name.split(/\s+/);
    out.first_name = first;
    if (!out.last_name) out.last_name = rest.join(' ');
  }
  out.email = (out.email || '').toLowerCase();
  // A LinkedIn link put in the website column belongs in linkedin
  if (out.website && isLinkedinUrl(out.website)) { if (!out.linkedin) out.linkedin = out.website; out.website = ''; }
  if (out.linkedin) out.linkedin = normLinkedin(out.linkedin);
  return out;
}

export const isLinkedinUrl = (v) => /(^|\.|\/)linkedin\.com\//i.test(String(v || ''));

/** "linkedin.com/in/ali-khan/?trk=x" -> "https://www.linkedin.com/in/ali-khan" ('' if it isn't a LinkedIn link) */
export function normLinkedin(v) {
  let s = String(v || '').trim();
  if (!s) return '';
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s.replace(/^\/+/, '')}`;
  try {
    const u = new URL(s);
    if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return '';
    const path = u.pathname.replace(/\/+$/, '');
    if (!path || path === '/') return '';
    return `https://www.linkedin.com${path}`;
  } catch { return ''; }
}
