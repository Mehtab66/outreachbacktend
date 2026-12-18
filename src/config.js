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
};

if (config.jwtSecret === 'dev-jwt-secret' || config.encryptionKey === 'dev-encryption-key') {
  console.warn('[config] Using default secrets. Set JWT_SECRET and ENCRYPTION_KEY in server/.env before going live.');
}
if (/localhost|127\.0\.0\.1/.test(config.publicUrl)) {
  console.warn('[config] PUBLIC_URL is localhost: opens/clicks/unsubscribes from real recipients will not be tracked. Use ngrok or a real domain.');
}
