// Public endpoints hit by recipients' email apps: open pixel, click redirect, unsubscribe.
import { Router } from 'express';
import { verify } from '../lib/crypto.js';
import { recordOpen, recordClick, recordUnsubscribe } from '../services/outcomes.js';

const router = Router();
const PIXEL = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
const UUID = /^[0-9a-f-]{36}$/i;
const clientInfo = (req) => ({ ip: req.headers['x-forwarded-for']?.split(',')[0].trim() || req.ip, userAgent: req.headers['user-agent'] || '' });

router.get('/t/o/:file', (req, res) => {
  const id = req.params.file.replace(/\.gif$/, '');
  res.set({ 'Content-Type': 'image/gif', 'Cache-Control': 'no-store, no-cache, must-revalidate, private', Pragma: 'no-cache' });
  res.end(PIXEL);
  if (UUID.test(id)) recordOpen(id, clientInfo(req)).catch((e) => console.error('[track] open', e.message));
});

router.get('/t/c/:id', async (req, res) => {
  const { id } = req.params;
  const url = String(req.query.u || '');
  if (!UUID.test(id) || !/^https?:\/\//i.test(url) || !verify(`${id}|${url}`, req.query.s)) {
    return res.status(400).send('Invalid link');
  }
  res.redirect(302, url);
  recordClick(id, url, clientInfo(req)).catch((e) => console.error('[track] click', e.message));
});

const page = (title, body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f6f7fb;display:grid;place-items:center;min-height:100vh;margin:0;color:#1f2937}
.card{background:#fff;padding:40px;border-radius:14px;box-shadow:0 4px 24px rgba(0,0,0,.06);max-width:420px;text-align:center}
button{background:#111827;color:#fff;border:0;padding:12px 22px;border-radius:8px;font-size:15px;cursor:pointer}p{color:#6b7280;line-height:1.5}</style></head>
<body><div class="card">${body}</div></body></html>`;

function parseToken(token) {
  const [id, sig] = String(token).split('.');
  return UUID.test(id || '') && verify(id, sig) ? id : null;
}

// GET shows a confirmation button (so email security scanners that follow links don't unsubscribe people by accident)
router.get('/u/:token', (req, res) => {
  if (!parseToken(req.params.token)) return res.status(400).send(page('Invalid link', '<h2>Invalid link</h2>'));
  res.send(page('Unsubscribe', `<h2>Unsubscribe</h2><p>Click below and you won't receive any more emails from us.</p>
    <form method="post"><button type="submit">Unsubscribe me</button></form>`));
});

// POST is used by the button above and by Gmail/Yahoo one-click unsubscribe (List-Unsubscribe-Post)
router.post('/u/:token', async (req, res) => {
  const id = parseToken(req.params.token);
  if (!id) return res.status(400).send(page('Invalid link', '<h2>Invalid link</h2>'));
  await recordUnsubscribe(id, { one_click: req.body?.['List-Unsubscribe'] === 'One-Click' });
  res.send(page('Unsubscribed', `<h2>You're unsubscribed</h2><p>You won't hear from us again. Sorry for the interruption.</p>`));
});

export default router;
