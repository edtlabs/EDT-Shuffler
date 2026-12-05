/**
 * Rewarded-video Party access.
 *
 * Ad Manager does not offer server-side verification for rewarded web inventory,
 * so this is a speed bump, not a proof: the server issues a single-use nonce,
 * requires a minimum elapsed time, and grants one short unlock per UTC day.
 */
import { one, run } from '../db.mjs';
import { randomId } from '../crypto.mjs';
import { conflict } from '../errors.mjs';
import { partyEntitlement } from '../billing/stripe.mjs';

const CHALLENGE_TTL_MS = 10 * 60_000;

/** Paid access wins; otherwise an unexpired ad unlock counts. */
export function partyAccess(user, now = Date.now(), graceDays = 3) {
  if (!user) return { allowed: false, reason: 'signed_out', periodEnd: null, unlockUntil: null };
  const base = partyEntitlement(user, now, graceDays);
  if (base.allowed) return { ...base, unlockUntil: null };

  const until = user.party_unlock_until ? Date.parse(user.party_unlock_until) : 0;
  if (until > now) {
    return {
      allowed: true,
      reason: 'rewarded_ad',
      periodEnd: base.periodEnd || null,
      unlockUntil: new Date(until).toISOString(),
    };
  }
  return { ...base, unlockUntil: null };
}

export function startUnlock(db, userId, now = Date.now()) {
  run(db, 'DELETE FROM party_unlock_challenges WHERE expires_at < ?', new Date(now).toISOString());
  const nonce = randomId(24);
  run(
    db,
    `INSERT INTO party_unlock_challenges (nonce, user_id, created_at, expires_at)
     VALUES (?, ?, ?, ?)`,
    nonce,
    userId,
    new Date(now).toISOString(),
    new Date(now + CHALLENGE_TTL_MS).toISOString(),
  );
  return nonce;
}

export function redeemUnlock(db, { user, nonce, now = Date.now(), hours = 4, minSeconds = 15 }) {
  const row = one(db, 'SELECT * FROM party_unlock_challenges WHERE nonce = ?', String(nonce || ''));
  if (!row || row.user_id !== user.id) {
    throw conflict('That unlock link is not valid. Start the video again.', 'unlock_invalid');
  }
  if (row.used_at) throw conflict('That unlock link was already used.', 'unlock_invalid');
  if (Date.parse(row.expires_at) < now) {
    throw conflict('That unlock link expired. Start the video again.', 'unlock_expired');
  }
  if (now - Date.parse(row.created_at) < minSeconds * 1000) {
    throw conflict('The video has not finished yet.', 'unlock_too_soon');
  }

  const grantedAt = user.party_unlock_granted_at ? Date.parse(user.party_unlock_granted_at) : 0;
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  if (grantedAt && day(grantedAt) === day(now)) {
    throw conflict('Party is already unlocked for today. Come back tomorrow.', 'unlock_used_today');
  }

  const stamp = new Date(now).toISOString();
  run(db, 'UPDATE party_unlock_challenges SET used_at = ? WHERE nonce = ?', stamp, row.nonce);
  const until = new Date(now + Math.max(1, Number(hours) || 4) * 3600_000).toISOString();
  run(
    db,
    'UPDATE users SET party_unlock_until = ?, party_unlock_granted_at = ?, updated_at = ? WHERE id = ?',
    until,
    stamp,
    stamp,
    user.id,
  );
  return { until, user: one(db, 'SELECT * FROM users WHERE id = ?', user.id) };
}
