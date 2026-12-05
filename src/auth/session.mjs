/** Server-side sessions: a random opaque id in an HttpOnly cookie, revoked on logout. */
import { one, run } from '../db.mjs';
import { randomId } from '../crypto.mjs';

export const SESSION_COOKIE = 'fq_session';
const TTL_DAYS = 30;

export function createSession(db, { userId, ipHash = null, userAgent = null, now = Date.now() }) {
  const id = randomId(32);
  run(
    db,
    `INSERT INTO sessions (id, user_id, created_at, expires_at, ip_hash, user_agent)
     VALUES (?, ?, ?, ?, ?, ?)`,
    id,
    userId,
    new Date(now).toISOString(),
    new Date(now + TTL_DAYS * 864e5).toISOString(),
    ipHash,
    userAgent ? String(userAgent).slice(0, 200) : null,
  );
  return { id, expiresAt: new Date(now + TTL_DAYS * 864e5) };
}

export function sessionUser(db, sessionId, now = Date.now()) {
  if (!sessionId || typeof sessionId !== 'string') return null;
  const row = one(
    db,
    `SELECT u.*, s.expires_at AS session_expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id = ?`,
    sessionId,
  );
  if (!row) return null;
  if (Date.parse(row.session_expires_at) < now) {
    run(db, 'DELETE FROM sessions WHERE id = ?', sessionId);
    return null;
  }
  return row;
}

export function destroySession(db, sessionId) {
  if (sessionId) run(db, 'DELETE FROM sessions WHERE id = ?', sessionId);
}

export function purgeExpiredSessions(db, now = Date.now()) {
  const result = run(db, 'DELETE FROM sessions WHERE expires_at < ?', new Date(now).toISOString());
  return Number(result.changes || 0);
}
