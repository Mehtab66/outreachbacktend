import { Router } from 'express';
import { one, query } from '../db.js';
import { config } from '../config.js';
import { HttpError, issueToken, checkPassword, hashPassword, validatePassword, publicUser, requireAuth, loginLimiter } from '../lib/auth.js';

export const publicAuth = Router();
export const privateAuth = Router();

publicAuth.post('/login', loginLimiter, async (req, res) => {
  const email = String(req.body?.email || '').trim().toLowerCase();
  const password = String(req.body?.password || '');
  const user = email ? await one('SELECT * FROM users WHERE lower(email)=$1', [email]) : null;
  const ok = user ? await checkPassword(password, user.password_hash) : false;
  if (!ok) { req.recordFailedLogin(); throw new HttpError(401, 'Wrong email or password'); }
  if (!user.is_active) throw new HttpError(403, 'This account has been deactivated. Ask your admin.');
  req.clearLogins();
  await query('UPDATE users SET last_login_at=now() WHERE id=$1', [user.id]);
  res.json({ token: issueToken(user), user: publicUser(user) });
});

privateAuth.get('/me', requireAuth, (req, res) => {
  res.json({ ...publicUser(req.user), public_url: config.publicUrl, workers: !config.disableWorkers });
});

privateAuth.post('/password', requireAuth, async (req, res) => {
  const { current_password: current, new_password: next } = req.body || {};
  if (!(await checkPassword(current, req.user.password_hash))) throw new HttpError(400, 'Your current password is wrong');
  validatePassword(next);
  if (current === next) throw new HttpError(400, 'Choose a new password that is different from the current one');
  await query('UPDATE users SET password_hash=$2, must_change_password=FALSE, updated_at=now() WHERE id=$1', [req.user.id, await hashPassword(next)]);
  res.json({ ok: true });
});
