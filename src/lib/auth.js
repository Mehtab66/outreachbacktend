import jwt from 'jsonwebtoken';
import { config } from '../config.js';

export function issueToken(email) {
  return jwt.sign({ sub: email }, config.jwtSecret, { expiresIn: '7d' });
}

export function requireAuth(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ error: 'Not logged in' });
  try {
    req.user = jwt.verify(token, config.jwtSecret);
    next();
  } catch {
    res.status(401).json({ error: 'Session expired, please log in again' });
  }
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
