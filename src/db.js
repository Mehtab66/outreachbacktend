import pg from 'pg';
import { config } from './config.js';

// Return BIGINT/COUNT as JS numbers
pg.types.setTypeParser(20, (v) => Number(v));
pg.types.setTypeParser(1700, (v) => Number(v));

export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 10 });

export const query = (text, params) => pool.query(text, params);
export const one = async (text, params) => (await pool.query(text, params)).rows[0] || null;
export const many = async (text, params) => (await pool.query(text, params)).rows;

export async function tx(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function logEvent(type, { messageId = null, enrollmentId = null, campaignId = null, contactId = null, meta = {}, ip = null, userAgent = null } = {}, client = pool) {
  await client.query(
    `INSERT INTO events (type, message_id, enrollment_id, campaign_id, contact_id, meta, ip, user_agent)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [type, messageId, enrollmentId, campaignId, contactId, meta, ip, userAgent]
  );
}
