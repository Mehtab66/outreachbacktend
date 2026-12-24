// Reads a company's website before the AI researches it, so the research is based on what
// their pages actually say. Finds pages through sitemap.xml and the links on each page,
// stays on their own site, respects robots.txt, and stops at a page limit.
import dns from 'node:dns/promises';
import net from 'node:net';
import { config } from '../config.js';

const UA = 'Mozilla/5.0 (compatible; OutreachResearchBot/1.0; +https://example.com/bot)';
const MAX_BYTES = 2 * 1024 * 1024;
const SKIP_EXT = /\.(pdf|jpe?g|png|gif|webp|svg|ico|bmp|tiff?|mp4|mov|avi|webm|mp3|wav|zip|rar|7z|gz|tar|exe|dmg|css|js|mjs|json|xml|rss|atom|txt|csv|xlsx?|docx?|pptx?|woff2?|ttf|eot|map)$/i;
// Pages that tell us most about how a business works get read first
const PRIORITY = [
  [/about|who-we-are|our-story|company/, 9], [/service|solution|product|what-we-do|offer|platform|feature/, 9],
  [/pricing|plans|price/, 8], [/team|people|leadership|staff|doctor|provider|our-/, 8],
  [/career|job|hiring|join|vacanc/, 8], [/customer|client|case-stud|testimonial|review|success|portfolio|work/, 7],
  [/industr|who-we-serve|for-/, 6], [/location|contact|office/, 5], [/faq|how-it-works|process/, 6],
  [/blog|news|press|insight|article|update/, 3], [/privacy|terms|cookie|legal|login|signin|signup|cart|checkout|account|wp-admin|tag\/|author\//, -20],
];
const TECH = [
  ['WordPress', /wp-content|wp-includes/i], ['Shopify', /cdn\.shopify|shopify\.com/i], ['Wix', /wix\.com|wixstatic/i],
  ['Squarespace', /squarespace/i], ['Webflow', /webflow/i], ['HubSpot', /js\.hs-scripts|hs-analytics|hubspot/i],
  ['Calendly', /calendly\.com/i], ['Google Analytics', /gtag\(|google-analytics\.com|googletagmanager\.com\/gtag/i],
  ['Google Tag Manager', /googletagmanager\.com\/gtm/i], ['Meta Pixel', /fbq\(|connect\.facebook\.net/i],
  ['Intercom', /intercom/i], ['Drift', /drift\.com|js\.driftt/i], ['Zendesk', /zendesk|zdassets/i], ['Freshdesk', /freshdesk|freshchat/i],
  ['Tawk.to', /tawk\.to/i], ['Crisp', /crisp\.chat/i], ['LiveChat', /livechatinc/i], ['Salesforce', /salesforce|pardot|force\.com/i],
  ['Mailchimp', /mailchimp|list-manage\.com/i], ['Klaviyo', /klaviyo/i], ['Stripe', /js\.stripe\.com/i], ['Hotjar', /hotjar/i],
  ['Typeform', /typeform/i], ['Jotform', /jotform/i], ['Zoho', /zoho\./i], ['Next.js', /__NEXT_DATA__/], ['React', /data-reactroot|react-dom/i],
  ['Acuity Scheduling', /acuityscheduling/i], ['Zocdoc', /zocdoc/i], ['Cloudflare', /cdn-cgi\//i],
];
const SOCIAL = /(linkedin\.com\/(company|in|school)\/|facebook\.com\/|instagram\.com\/|twitter\.com\/|x\.com\/|youtube\.com\/|tiktok\.com\/@)/i;

/* ---------------- safety: never crawl internal addresses (server-side request forgery) ---------------- */
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v = ip.toLowerCase();
  if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7));
  return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
}
const hostChecks = new Map();
async function hostAllowed(hostname) {
  if (config.crawlAllowPrivate) return true;
  if (/^(localhost|.*\.local|.*\.internal|.*\.ts\.net)$/i.test(hostname)) return false;
  if (net.isIP(hostname)) return !isPrivateIp(hostname);
  if (!hostChecks.has(hostname)) {
    hostChecks.set(hostname, dns.lookup(hostname, { all: true }).then((r) => r.length > 0 && r.every((x) => !isPrivateIp(x.address))).catch(() => false));
    setTimeout(() => hostChecks.delete(hostname), 10 * 60 * 1000).unref?.();
  }
  return hostChecks.get(hostname);
}

/** fetch with our own redirect handling, so every hop is checked against the safety rules */
async function safeFetch(url, { timeoutMs = 10000, accept = 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' } = {}) {
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    const u = new URL(current);
    if (!/^https?:$/.test(u.protocol)) throw new Error('not http');
    if (!(await hostAllowed(u.hostname))) throw new Error(`blocked address ${u.hostname}`);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const res = await fetch(current, { redirect: 'manual', signal: ctrl.signal, headers: { 'User-Agent': UA, Accept: accept, 'Accept-Language': 'en' } });
      if ([301, 302, 303, 307, 308].includes(res.status) && res.headers.get('location')) {
        current = new URL(res.headers.get('location'), current).href;
        res.body?.cancel?.().catch(() => {});
        continue;
      }
      // Read at most MAX_BYTES
      const reader = res.body?.getReader();
      const chunks = []; let size = 0;
      if (reader) {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.length;
          if (size > MAX_BYTES) { reader.cancel().catch(() => {}); break; }
          chunks.push(value);
        }
      }
      return { url: current, status: res.status, type: res.headers.get('content-type') || '', body: Buffer.concat(chunks).toString('utf8') };
    } finally { clearTimeout(timer); }
  }
  throw new Error('too many redirects');
}

/* ---------------- HTML helpers ---------------- */
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', hellip: '…', copy: '©', reg: '®', trade: '™' };
export function decode(s) {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') { const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ''; }
    return ENT[e.toLowerCase()] ?? m;
  });
}
const stripTags = (s) => decode(s.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();

export function extractPage(html, pageUrl) {
  const title = stripTags((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
  const metaDesc = (html.match(/<meta[^>]+name=["']description["'][^>]*>/i) || [''])[0];
  const description = decode((metaDesc.match(/content=["']([^"']*)["']/i) || [])[1] || '').trim();
  const headings = [...html.matchAll(/<h([1-3])[^>]*>([\s\S]*?)<\/h\1>/gi)].map((m) => stripTags(m[2])).filter(Boolean).slice(0, 30);
  const body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|canvas|head)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|hr)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|blockquote|dd|dt|td|th|ul|ol|table|main|nav|aside)>/gi, '\n')
    .replace(/<li\b[^>]*>/gi, '\n- ');
  const lines = decode(body.replace(/<[^>]+>/g, ' ')).split('\n').map((l) => l.replace(/[ \t\u00a0]+/g, ' ').trim()).filter((l) => l.length > 1);
  const links = [];
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"'#][^"']*)["'][^>]*>/gi)) {
    try { links.push(new URL(decode(m[1]).trim(), pageUrl).href); } catch { /* bad link */ }
  }
  const tech = TECH.filter(([, re]) => re.test(html)).map(([name]) => name);
  return { title, description, headings, lines, links, tech };
}

/* ---------------- robots.txt + sitemaps ---------------- */
function parseRobots(text) {
  const rules = []; const sitemaps = [];
  let applies = false; let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
    if (!m) continue;
    const key = m[1].toLowerCase(); const val = m[2].trim();
    if (key === 'sitemap') { sitemaps.push(val); continue; }
    if (key === 'user-agent') {
      const mine = val === '*' || /outreachresearchbot/i.test(val);
      applies = lastWasAgent ? applies || mine : mine;
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!applies) continue;
    if (key === 'disallow' && val) rules.push({ allow: false, path: val });
    if (key === 'allow' && val) rules.push({ allow: true, path: val });
  }
  return { rules, sitemaps };
}
function robotsAllows(rules, path) {
  let best = null;
  for (const r of rules) {
    const pat = r.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\\\$$/, '$');
    if (new RegExp(`^${pat}`).test(path) && (!best || r.path.length > best.path.length)) best = r;
  }
  return !best || best.allow;
}
async function readSitemaps(urls, sameSite, limit = 500) {
  const found = new Set(); const seen = new Set(); const queue = [...urls];
  while (queue.length && seen.size < 6 && found.size < limit) {
    const sm = queue.shift();
    if (seen.has(sm)) continue;
    seen.add(sm);
    try {
      const r = await safeFetch(sm, { accept: 'application/xml,text/xml;q=0.9,*/*;q=0.5', timeoutMs: 8000 });
      if (r.status !== 200) continue;
      const locs = [...r.body.matchAll(/<loc>\s*([^<\s]+)\s*<\/loc>/gi)].map((m) => decode(m[1]));
      const isIndex = /<sitemapindex/i.test(r.body);
      for (const loc of locs) {
        if (isIndex || /sitemap[^/]*\.xml/i.test(loc)) { if (sameSite(loc)) queue.push(loc); }
        else if (sameSite(loc)) found.add(loc);
        if (found.size >= limit) break;
      }
    } catch { /* no sitemap */ }
  }
  return [...found];
}

/* ---------------- the crawl ---------------- */
function normUrl(href) {
  const u = new URL(href);
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (/^(utm_|gclid|fbclid|ref$|source$|mc_)/i.test(k)) u.searchParams.delete(k);
  let s = u.href;
  if (u.pathname !== '/' && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}
function score(url, depth) {
  const path = new URL(url).pathname.toLowerCase();
  let s = 10 - depth * 2 - Math.min(5, path.split('/').length - 2);
  for (const [re, w] of PRIORITY) if (re.test(path)) s += w;
  if (/\/(page\/\d+|\d{4}\/\d{2})/.test(path)) s -= 6; // paginated archives
  return s;
}

/**
 * Crawl a website. Returns the pages' text (for the AI) and a small summary (to store).
 * @param {string} website  e.g. "acme.com" or "https://www.acme.com/about"
 */
export async function crawlSite(website, { maxPages = config.crawlMaxPages, concurrency = 3, timeoutMs = 10000 } = {}) {
  const started = Date.now();
  const out = { start_url: '', pages: [], page_count: 0, discovered: 0, blocked_by_robots: 0, failed: 0, tech: [], social: [], external_domains: [], emails: [], error: null };
  let start = String(website || '').trim();
  if (!start) { out.error = 'No website'; return out; }
  if (!/^https?:\/\//i.test(start)) start = `https://${start}`;
  let home;
  try { home = new URL(start); } catch { out.error = 'Not a valid website address'; return out; }
  // Reach the homepage first (https, then http), following redirects to the real host
  let first = null;
  for (const candidate of [home.href, home.href.replace(/^https:/, 'http:')]) {
    try { const r = await safeFetch(candidate, { timeoutMs }); if (r.status < 400) { first = r; break; } out.error = `The website answered with error ${r.status}`; } catch (err) { out.error = /blocked address/.test(err.message) ? 'That address is not a public website' : `Could not open the website (${err.cause?.code || err.cause?.message || err.message})`; }
  }
  if (!first) return out;
  out.error = null;
  const base = new URL(first.url);
  const root = base.hostname.replace(/^www\./, '');
  const sameSite = (href) => { try { const h = new URL(href).hostname.replace(/^www\./, ''); return h === root; } catch { return false; } };
  out.start_url = base.origin;

  let robots = { rules: [], sitemaps: [] };
  try { const r = await safeFetch(`${base.origin}/robots.txt`, { accept: 'text/plain,*/*', timeoutMs: 6000 }); if (r.status === 200 && !/<html/i.test(r.body)) robots = parseRobots(r.body); } catch { /* none */ }

  const queued = new Map(); // url -> {depth, score}
  const visited = new Set();
  const add = (href, depth) => {
    let u;
    try { u = normUrl(href); } catch { return; }
    if (!sameSite(u) || visited.has(u) || queued.has(u)) return;
    const p = new URL(u);
    if (!/^https?:$/.test(p.protocol) || SKIP_EXT.test(p.pathname) || p.search.length > 80) return;
    if (!robotsAllows(robots.rules, p.pathname)) { out.blocked_by_robots++; return; }
    queued.set(u, { depth, score: score(u, depth) });
  };
  const externals = new Map(); const social = new Set(); const tech = new Set(); const emails = new Set();
  const lineCount = new Map();

  const handle = (res, depth) => {
    if (res.status >= 400 || !/html/i.test(res.type)) { out.failed++; return; }
    const page = extractPage(res.body, res.url);
    page.tech.forEach((t) => tech.add(t));
    for (const l of page.links) {
      if (/^mailto:/i.test(l)) { const e = l.slice(7).split('?')[0].toLowerCase(); if (e.includes('@')) emails.add(decodeURIComponent(e)); continue; }
      if (!/^https?:/i.test(l)) continue;
      if (sameSite(l)) add(l, depth + 1);
      else {
        if (SOCIAL.test(l)) social.add(l.split('?')[0].replace(/\/+$/, ''));
        try { const d = new URL(l).hostname.replace(/^www\./, ''); externals.set(d, (externals.get(d) || 0) + 1); } catch { /* skip */ }
      }
    }
    new Set(page.lines).forEach((l) => lineCount.set(l, (lineCount.get(l) || 0) + 1));
    out.pages.push({ url: res.url, title: page.title, description: page.description, headings: page.headings, lines: page.lines, depth });
  };

  visited.add(normUrl(first.url));
  handle(first, 0);
  add(base.origin + '/', 0);
  const smUrls = robots.sitemaps.length ? robots.sitemaps : [`${base.origin}/sitemap.xml`, `${base.origin}/sitemap_index.xml`];
  for (const u of await readSitemaps(smUrls, sameSite)) add(u, 1);

  // Best pages first, a few at a time, until the limit
  while (out.pages.length < maxPages && queued.size && Date.now() - started < 120000) {
    const batch = [...queued.entries()].sort((a, b) => b[1].score - a[1].score).slice(0, Math.min(concurrency, maxPages - out.pages.length));
    for (const [u] of batch) { queued.delete(u); visited.add(u); }
    const results = await Promise.allSettled(batch.map(([u, meta]) => safeFetch(u, { timeoutMs }).then((r) => ({ r, meta }))));
    for (const x of results) {
      if (x.status !== 'fulfilled') { out.failed++; continue; }
      const finalUrl = (() => { try { return normUrl(x.value.r.url); } catch { return x.value.r.url; } })();
      if (out.pages.some((p) => normUrl(p.url) === finalUrl)) continue; // redirected to a page we already read
      visited.add(finalUrl);
      handle(x.value.r, x.value.meta.depth);
    }
  }
  out.discovered = visited.size + queued.size;

  // Remove menu/footer text repeated on most pages, so the AI reads each page's own content
  const n = out.pages.length;
  const boiler = (l) => n >= 3 && (lineCount.get(l) || 0) >= Math.max(3, Math.ceil(n * 0.6));
  for (const p of out.pages) { p.text = p.lines.filter((l) => !boiler(l)).join('\n'); delete p.lines; }
  const shared = [...lineCount.entries()].filter(([l]) => boiler(l)).map(([l]) => l).slice(0, 40).join(' | ');
  out.site_wide_text = shared.slice(0, 1500);

  out.page_count = n;
  out.tech = [...tech];
  out.social = [...social].slice(0, 12);
  out.emails = [...emails].slice(0, 10);
  out.external_domains = [...externals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([domain, count]) => ({ domain, count }));
  out.ms = Date.now() - started;
  if (!n) out.error = 'No readable pages found';
  return out;
}

/** The crawl as text for the AI, within a size budget (the most useful pages first). */
export function siteDigest(crawl, budget = 60000) {
  if (!crawl?.pages?.length) return '';
  const parts = [`Website: ${crawl.start_url} (${crawl.page_count} pages read)`];
  if (crawl.tech.length) parts.push(`Technology seen in the site's code: ${crawl.tech.join(', ')}`);
  if (crawl.social.length) parts.push(`Social profiles linked: ${crawl.social.join(', ')}`);
  if (crawl.external_domains.length) parts.push(`Other sites they link to (partners, tools, platforms): ${crawl.external_domains.map((d) => d.domain).join(', ')}`);
  if (crawl.site_wide_text) parts.push(`Repeated on every page (menu/footer): ${crawl.site_wide_text}`);
  let used = parts.join('\n').length;
  const perPage = Math.max(1500, Math.floor((budget - used) / Math.max(1, crawl.pages.length)));
  const pages = [...crawl.pages].sort((a, b) => a.depth - b.depth || score(b.url, 0) - score(a.url, 0));
  for (const p of pages) {
    const head = `\n=== PAGE: ${p.url}\nTitle: ${p.title}${p.description ? `\nDescription: ${p.description}` : ''}`;
    const room = Math.min(perPage, budget - used - head.length);
    if (room < 300) break;
    const text = p.text.length > room ? `${p.text.slice(0, room)}…` : p.text;
    parts.push(`${head}\n${text}`);
    used += head.length + text.length + 1;
  }
  return parts.join('\n');
}

/** What we keep in the database (no page text): shown on the company card. */
export function crawlSummary(crawl) {
  return {
    start_url: crawl.start_url, page_count: crawl.page_count, discovered: crawl.discovered, failed: crawl.failed,
    blocked_by_robots: crawl.blocked_by_robots, tech: crawl.tech, social: crawl.social, emails: crawl.emails,
    external_domains: crawl.external_domains, error: crawl.error, ms: crawl.ms,
    pages: crawl.pages.map((p) => ({ url: p.url, title: p.title, chars: p.text.length })),
    crawled_at: new Date().toISOString(),
  };
}
