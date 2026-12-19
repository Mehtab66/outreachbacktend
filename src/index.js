import express from 'express';
import cors from 'cors';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { migrate } from './migrate.js';
import { issueToken, requireAuth } from './lib/auth.js';
import trackingRoutes from './routes/tracking.js';
import mailboxRoutes from './routes/mailboxes.js';
import contactRoutes from './routes/contacts.js';
import campaignRoutes from './routes/campaigns.js';
import statsRoutes from './routes/stats.js';
import aiRoutes from './routes/ai.js';
import { aiTick, recoverStuckJobs } from './services/aiQueue.js';
import { tick } from './services/scheduler.js';
import { syncAll } from './services/inbox.js';
import { pool } from './db.js';

const app = express();
app.set('trust proxy', true);
app.use(cors());
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: false }));

// --- Public: tracking + unsubscribe ---
app.use(trackingRoutes);
app.get('/health', async (req, res) => {
  await pool.query('SELECT 1');
  res.json({ ok: true });
});

// --- Auth ---
const safeEqual = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  if (String(email || '').toLowerCase() === config.adminEmail && safeEqual(password || '', config.adminPassword)) {
    return res.json({ token: issueToken(config.adminEmail), email: config.adminEmail });
  }
  res.status(401).json({ error: 'Wrong email or password' });
});

// --- Private API ---
app.use('/api', requireAuth);
app.get('/api/auth/me', (req, res) => res.json({ email: req.user.sub, public_url: config.publicUrl, workers: !config.disableWorkers }));
app.use('/api/mailboxes', mailboxRoutes);
app.use('/api/contacts', contactRoutes);
app.use('/api/campaigns', campaignRoutes);
app.use('/api/ai', aiRoutes);
app.use('/api', statsRoutes);
app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

// --- Serve the built React app in production ---
const clientDist = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'client', 'dist');
if (fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get(/^\/(?!api|t\/|u\/).*/, (req, res) => res.sendFile(path.join(clientDist, 'index.html')));
}

// --- Errors ---
app.use((err, req, res, next) => {
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status >= 500 && !err.status ? 'Something went wrong on the server' : err.message });
});

async function start() {
  await migrate();
  app.listen(config.port, () => {
    console.log(`[server] running on http://localhost:${config.port}`);
    console.log(`[server] tracking links use ${config.publicUrl}`);
  });
  if (!config.disableWorkers) {
    setInterval(() => tick().catch((e) => console.error('[scheduler]', e)), config.schedulerIntervalMs);
    setInterval(() => syncAll().catch((e) => console.error('[inbox]', e)), config.inboxSyncIntervalMs);
    setTimeout(() => tick().catch(() => {}), 3000);
    setTimeout(() => syncAll().catch(() => {}), 8000);
    console.log(`[workers] sending every ${config.schedulerIntervalMs / 1000}s, checking inboxes every ${config.inboxSyncIntervalMs / 1000}s`);
  } else {
    console.log('[workers] sending and inbox sync disabled (DISABLE_WORKERS=true)');
  }
  // AI research/writing jobs never send email, so they run unless DISABLE_AI_WORKER=true.
  // Several app containers can run them safely: each job is claimed with FOR UPDATE SKIP LOCKED.
  console.log(`[ai] ${config.xaiApiKey ? (config.xaiApiKey === 'mock' ? 'MOCK mode (fake answers)' : `Grok ready (research: ${config.xaiResearchModel}, writing: ${config.xaiWritingModel})`) : 'not set up (add XAI_API_KEY to .env)'}${config.disableAiWorker ? ', AI worker disabled' : ''}`);
  if (!config.disableAiWorker) {
    await recoverStuckJobs();
    setInterval(() => aiTick().catch((e) => console.error('[ai]', e)), 3000);
  }
}

start().catch((err) => {
  console.error('[server] failed to start:', err.message);
  process.exit(1);
});

export default app;
