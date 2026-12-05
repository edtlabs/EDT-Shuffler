import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.mjs';
import { partyAccess, startUnlock, redeemUnlock } from '../src/party/unlock.mjs';

function fixture() {
  const db = openDb(':memory:');
  const now = Date.parse('2026-11-05T20:00:00Z');
  const stamp = new Date(now).toISOString();
  for (const [id, email] of [['u1', 'one@example.com'], ['u2', 'two@example.com']]) {
    db.prepare('INSERT INTO users (id, email, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, email, stamp, stamp);
  }
  return { db, now, user: db.prepare('SELECT * FROM users WHERE id = ?').get('u1') };
}

test('a completed video grants a time-boxed unlock', () => {
  const { db, now, user } = fixture();
  const nonce = startUnlock(db, user.id, now);
  const { until, user: updated } = redeemUnlock(db, { user, nonce, now, hours: 4, minSeconds: 0 });
  assert.equal(until, new Date(now + 4 * 3600_000).toISOString());
  assert.equal(updated.party_unlock_until, until);
  assert.equal(partyAccess(updated, now + 1000).reason, 'rewarded_ad');
  assert.equal(partyAccess(updated, now + 5 * 3600_000).allowed, false);
});

test('a nonce cannot be redeemed twice', () => {
  const { db, now, user } = fixture();
  const nonce = startUnlock(db, user.id, now);
  redeemUnlock(db, { user, nonce, now, minSeconds: 0 });
  const updated = db.prepare('SELECT * FROM users WHERE id = ?').get('u1');
  assert.throws(
    () => redeemUnlock(db, { user: updated, nonce, now: now + 1000, minSeconds: 0 }),
    (error) => error.code === 'unlock_invalid',
  );
});

test('a video that has not finished is refused', () => {
  const { db, now, user } = fixture();
  const nonce = startUnlock(db, user.id, now);
  assert.throws(
    () => redeemUnlock(db, { user, nonce, now: now + 1000, minSeconds: 15 }),
    (error) => error.code === 'unlock_too_soon',
  );
});

test('only one unlock is granted per UTC day', () => {
  const { db, now, user } = fixture();
  const first = startUnlock(db, user.id, now);
  const { user: updated } = redeemUnlock(db, { user, nonce: first, now, minSeconds: 0 });
  const second = startUnlock(db, user.id, now + 2 * 3600_000);
  assert.throws(
    () => redeemUnlock(db, { user: updated, nonce: second, now: now + 2 * 3600_000, minSeconds: 0 }),
    (error) => error.code === 'unlock_used_today',
  );
});

test('a nonce belongs to the user who started it', () => {
  const { db, now, user } = fixture();
  const nonce = startUnlock(db, user.id, now);
  const other = db.prepare('SELECT * FROM users WHERE id = ?').get('u2');
  assert.throws(
    () => redeemUnlock(db, { user: other, nonce, now: now + 60_000, minSeconds: 0 }),
    (error) => error.code === 'unlock_invalid',
  );
});

test('a paid plan outranks the ad unlock', () => {
  const { db, now, user } = fixture();
  db.prepare("UPDATE users SET plan = 'party', plan_status = 'active', plan_period_end = ? WHERE id = ?").run(
    new Date(now + 20 * 864e5).toISOString(),
    user.id,
  );
  const paid = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
  const access = partyAccess(paid, now);
  assert.equal(access.allowed, true);
  assert.notEqual(access.reason, 'rewarded_ad');
});
