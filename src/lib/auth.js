import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { config } from '../config.js';
import { one, query } from '../db.js';

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

/* ---------------- Passwords (scrypt, built into Node) ---------------- */
export async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await new Promise((res, rej) => crypto.scrypt(String(password), salt, 64, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? rej(e) : res(k))));
  return `scrypt$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function checkPassword(password, stored) {
  const [kind, saltB64, hashB64] = String(stored || '').split('$');
  if (kind !== 'scrypt' || !saltB64 || !hashB64) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const got = await new Promise((res, rej) => crypto.scrypt(String(password), Buffer.from(saltB64, 'base64'), expected.length, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? rej(e) : res(k))));
  return crypto.timingSafeEqual(expected, got);
}

export function validatePassword(pw) {
  if (String(pw || '').length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
}

/** Readable temporary password, e.g. "kite-7Fq2-river" */
export function tempPassword() {
  const words = ['river', 'maple', 'cloud', 'stone', 'tiger', 'ocean', 'pixel', 'cedar', 'amber', 'delta', 'lotus', 'orbit', 'falcon', 'harbor', 'meadow'];
  const pick = () => words[crypto.randomInt(words.length)];
  return `${pick()}-${crypto.randomBytes(3).toString('base64url')}-${pick()}`;
}

/* ---------------- Sessions ---------------- */
export function issueToken(user) {
  return jwt.sign({ sub: user.id, role: user.role }, config.jwtSecret, { expiresIn: '7d' });
}

export const publicUser = (u) => u && ({ id: u.id, email: u.email, name: u.name, role: u.role, is_active: u.is_active, must_change_password: u.must_change_password });

/** Checks the token AND that the account still exists and is active (so deactivating works immediately). */
export async function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not logged in' });
  let payload;
  try { payload = jwt.verify(token, config.jwtSecret); } catch { return res.status(401).json({ error: 'Session expired, please log in again' }); }
  const user = Number.isInteger(payload.sub) ? await one('SELECT * FROM users WHERE id=$1', [payload.sub]) : null;
  if (!user) return res.status(401).json({ error: 'Session expired, please log in again' });
  if (!user.is_active) return res.status(401).json({ error: 'This account has been deactivated' });
  req.user = user;
  next();
}

export const isSuperAdmin = (req) => req.user?.role === 'super_admin';

export function requireSuperAdmin(req, res, next) {
  if (!isSuperAdmin(req)) return res.status(403).json({ error: 'Only the super admin can do this' });
  next();
}

/**
 * Decides whose data a request works on (req.uid).
 *  - A user always works on their own data.
 *  - The super admin picks a user to look at with the "X-View-User" header, and can only READ.
 */
export async function scopeToUser(req, res, next) {
  if (!isSuperAdmin(req)) {
    if (req.user.must_change_password) return res.status(403).json({ error: 'Please change your temporary password first', code: 'MUST_CHANGE_PASSWORD' });
    req.uid = req.user.id;
    return next();
  }
  if (req.method !== 'GET') return res.status(403).json({ error: 'View only: the super admin can see everything but cannot change, send or delete anything' });
  const viewId = Number(req.headers['x-view-user']);
  if (!viewId) return res.status(400).json({ error: 'Choose a user to view', code: 'CHOOSE_USER' });
  const target = await one('SELECT id FROM users WHERE id=$1', [viewId]);
  if (!target) return res.status(404).json({ error: 'User not found' });
  req.uid = target.id;
  req.viewOnly = true;
  next();
}

/* ---------------- First start: make the .env admin the super admin ---------------- */
export async function ensureSuperAdmin() {
  const existing = await one(`SELECT id FROM users WHERE role='super_admin' ORDER BY id LIMIT 1`);
  let id = existing?.id;
  if (!id) {
    const sameEmail = await one('SELECT id FROM users WHERE lower(email)=lower($1)', [config.adminEmail]);
    if (sameEmail) {
      await query(`UPDATE users SET role='super_admin' WHERE id=$1`, [sameEmail.id]);
      id = sameEmail.id;
    } else {
      const row = await one(
        `INSERT INTO users (email, name, password_hash, role) VALUES ($1, 'Super admin', $2, 'super_admin') RETURNING id`,
        [config.adminEmail, await hashPassword(config.adminPassword)]
      );
      id = row.id;
      console.log(`[auth] created super admin ${config.adminEmail} (password from ADMIN_PASSWORD)`);
    }
  }
  // Data created before accounts existed belongs to the super admin (visible, read-only)
  for (const t of OWNED_TABLES) {
    await query(`UPDATE ${t} SET user_id=$1 WHERE user_id IS NULL`, [id]);
  }
  return id;
}

/** Every table that carries an owner (user_id) */
export const OWNED_TABLES = ['mailboxes', 'contacts', 'campaigns', 'briefs', 'companies', 'imports', 'contact_drafts', 'enrollments', 'messages', 'events', 'replies'];

/* ---------------- Login rate limit (per email + IP) ---------------- */
const attempts = new Map();
export function loginLimiter(req, res, next) {
  const key = `${String(req.body?.email || '').toLowerCase()}|${req.ip}`;
  const now = Date.now();
  const a = (attempts.get(key) || []).filter((t) => now - t < 15 * 60 * 1000);
  if (a.length >= 8) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  req.recordFailedLogin = () => attempts.set(key, [...a, now]);
  req.clearLogins = () => attempts.delete(key);
  next();
}
