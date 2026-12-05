import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { rmSync } from 'node:fs';
import { openDb } from '../src/db.mjs';
import { upsertSpotifyUser } from '../src/auth/accounts.mjs';

const profile = (over = {}) => ({
  id: 'sp-1',
  email: 'listener@example.com',
  name: 'Listener',
  avatarUrl: null,
  ...over,
});

test('a first Spotify sign-in creates the account', () => {
  const db = openDb(':memory:');
  const user = upsertSpotifyUser(db, profile(), { now: Date.parse('2026-11-05T00:00:00Z') });
  assert.equal(user.spotify_sub, 'sp-1');
  assert.equal(user.email, 'listener@example.com');
  assert.equal(user.google_sub, null);
  assert.equal(user.plan, 'free');
});

test('signing in again reuses the same account', () => {
  const db = openDb(':memory:');
  const first = upsertSpotifyUser(db, profile());
  const second = upsertSpotifyUser(db, profile({ name: 'New Name' }));
  assert.equal(second.id, first.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 1);
});

test('an existing account with the same email is not taken over by a Spotify sign-in', () => {
  const db = openDb(':memory:');
  const now = new Date().toISOString();
  db.prepare('INSERT INTO users (id, google_sub, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
    'u-g',
    'g-1',
    'Listener@Example.com',
    now,
    now,
  );
  assert.throws(() => upsertSpotifyUser(db, profile()), (error) => error.code === 'email_in_use');
  const row = db.prepare('SELECT spotify_sub FROM users WHERE id = ?').get('u-g');
  assert.equal(row.spotify_sub, null);
});

test('connecting Spotify from a session attaches it to that account', () => {
  const db = openDb(':memory:');
  const now = new Date().toISOString();
  db.prepare('INSERT INTO users (id, google_sub, email, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(
    'u-g',
    'g-1',
    'other@example.com',
    now,
    now,
  );
  const user = upsertSpotifyUser(db, profile(), { linkUserId: 'u-g' });
  assert.equal(user.id, 'u-g');
  assert.equal(user.spotify_sub, 'sp-1');
});

test('the same Spotify account cannot be linked to a second user', () => {
  const db = openDb(':memory:');
  upsertSpotifyUser(db, profile());
  assert.throws(
    () => upsertSpotifyUser(db, profile(), { linkUserId: 'someone-else' }),
    (error) => error.code === 'spotify_in_use',
  );
});

test('a profile without an email is refused with a clear error', () => {
  const db = openDb(':memory:');
  assert.throws(
    () => upsertSpotifyUser(db, profile({ email: '' })),
    (error) => error.status === 400 && error.code === 'spotify_no_email',
  );
});

test('an older database gains the spotify_sub column on open', () => {
  const file = `/tmp/edt-spotify-migrate-${process.pid}.db`;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      rmSync(file + suffix);
    } catch {
      /* nothing to remove */
    }
  }

  const old = new DatabaseSync(file);
  old.exec(`
    CREATE TABLE users (
      id TEXT PRIMARY KEY,
      google_sub TEXT UNIQUE,
      email TEXT NOT NULL,
      name TEXT,
      avatar_url TEXT,
      plan TEXT NOT NULL DEFAULT 'free',
      plan_status TEXT NOT NULL DEFAULT 'inactive',
      plan_period_end TEXT,
      cancel_at_period_end INTEGER NOT NULL DEFAULT 0,
      stripe_customer_id TEXT,
      stripe_subscription_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  old.close();

  const db = openDb(file);
  const columns = db.prepare('PRAGMA table_info(users)').all().map((column) => column.name);
  const indexes = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'users'").all();
  db.close();

  assert.ok(columns.includes('spotify_sub'), `columns were ${columns.join(',')}`);
  assert.ok(indexes.some((row) => row.name === 'users_spotify_uidx'), 'unique index missing');
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      rmSync(file + suffix);
    } catch {
      /* nothing to remove */
    }
  }
});
