import 'dotenv/config';

const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) throw new Error('DATABASE_URL must be set.');

export const config = {
  port: Number(process.env.PORT) || 4000,
  publicUrl: (process.env.PUBLIC_URL || 'http://localhost:4000').replace(/\/$/, ''),
  databaseUrl,
  adminEmail: (process.env.ADMIN_EMAIL || 'admin@example.com').toLowerCase(),
  adminPassword: process.env.ADMIN_PASSWORD || 'change-me-now',
  jwtSecret: process.env.JWT_SECRET || 'dev-jwt-secret',
  encryptionKey: process.env.ENCRYPTION_KEY || 'dev-encryption-key',
  schedulerIntervalMs: (Number(process.env.SCHEDULER_INTERVAL_SECONDS) || 30) * 1000,
  inboxSyncIntervalMs: (Number(process.env.INBOX_SYNC_INTERVAL_SECONDS) || 120) * 1000,
  disableWorkers: process.env.DISABLE_WORKERS === 'true',
  // --- AI (xAI Grok) ---
  // XAI_API_KEY=mock gives fake AI answers so you can try the flow without paying.
  xaiApiKey: process.env.XAI_API_KEY || '',
  xaiBaseUrl: (process.env.XAI_BASE_URL || 'https://api.grok.com/v1').replace(/\/$/, ''),
  xaiResearchModel: process.env.XAI_RESEARCH_MODEL || 'grok-4.7',
  xaiWritingModel: process.env.XAI_WRITING_MODEL || 'grok-4.20-0309-non-reasoning',
  aiConcurrency: Math.max(1, Number(process.env.AI_CONCURRENCY) || 2),
  // AI jobs never send email, so they have their own switch, separate from DISABLE_WORKERS
  disableAiWorker: process.env.DISABLE_AI_WORKER === 'true',
  // Website crawl before company research: how many pages to read per site (more = better research, slower, more AI tokens)
  crawlMaxPages: Math.min(200, Math.max(1, Number(process.env.CRAWL_MAX_PAGES) || 25)),
  // Only for local testing: allow crawling private/internal addresses (never turn on in production)
  crawlAllowPrivate: process.env.CRAWL_ALLOW_PRIVATE === 'true',
};

if (config.jwtSecret === 'dev-jwt-secret' || config.encryptionKey === 'dev-encryption-key') {
  console.warn('[config] Using default secrets. Set JWT_SECRET and ENCRYPTION_KEY in server/.env before going live.');
}
if (/localhost|127\.0\.0\.1/.test(config.publicUrl)) {
  console.warn('[config] PUBLIC_URL is localhost: opens/clicks/unsubscribes from real recipients will not be tracked. Use ngrok or a real domain.');
}
