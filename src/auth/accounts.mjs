/**
 * Account resolution for Spotify sign-in.
 *
 * Spotify is the account and the data source. Google is optional; if a Google
 * account already exists with the same email, the first Spotify sign-in attaches
 * to it rather than creating a second account with the same address.
 */
import { one, run } from '../db.mjs';
import { randomId } from '../crypto.mjs';
import { HttpError, conflict, badRequest } from '../errors.mjs';

/**
 * @param {{id: string, email?: string, name?: string, avatarUrl?: string}} profile
 * @param {{now?: number, linkUserId?: string|null}} options
 */
export function upsertSpotifyUser(db, profile, { now = Date.now(), linkUserId = null } = {}) {
  const stamp = new Date(now).toISOString();
  const email = String(profile.email || '').trim().toLowerCase();
  const name = profile.name || null;
  const avatar = profile.avatarUrl || null;

  if (!email) {
    throw new HttpError(
      400,
      'spotify_no_email',
      'That Spotify account has no email address. Add one in Spotify, then try again.',
    );
  }

  if (linkUserId) {
    const other = one(db, 'SELECT id FROM users WHERE spotify_sub = ? AND id <> ?', profile.id, linkUserId);
    if (other) throw conflict('That Spotify account is already linked to another sign-in.', 'spotify_in_use');

    run(
      db,
      `UPDATE users
          SET spotify_sub = ?, name = COALESCE(name, ?), avatar_url = COALESCE(avatar_url, ?), updated_at = ?
        WHERE id = ?`,
      profile.id,
      name,
      avatar,
      stamp,
      linkUserId,
    );
    const linked = one(db, 'SELECT * FROM users WHERE id = ?', linkUserId);
    if (!linked) throw badRequest('That account no longer exists. Sign in again.', 'unknown_user');
    return linked;
  }

  const bySub = one(db, 'SELECT * FROM users WHERE spotify_sub = ?', profile.id);
  if (bySub) {
    run(
      db,
      'UPDATE users SET name = COALESCE(name, ?), avatar_url = COALESCE(avatar_url, ?), updated_at = ? WHERE id = ?',
      name,
      avatar,
      stamp,
      bySub.id,
    );
    return one(db, 'SELECT * FROM users WHERE id = ?', bySub.id);
  }

  // Spotify does not prove the email belongs to the person signing in, so an
  // existing account is never taken over by matching email. Its owner signs in
  // the way they did before and connects Spotify from that session instead.
  const byEmail = one(db, 'SELECT * FROM users WHERE lower(email) = lower(?)', email);
  if (byEmail) {
    throw conflict(
      'An account with that email already exists. Sign in the way you did before, then connect Spotify.',
      'email_in_use',
    );
  }

  const id = randomId(16);
  run(
    db,
    `INSERT INTO users (id, spotify_sub, email, name, avatar_url, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    id,
    profile.id,
    email,
    name,
    avatar,
    stamp,
    stamp,
  );
  return one(db, 'SELECT * FROM users WHERE id = ?', id);
}
