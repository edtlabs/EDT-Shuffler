import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, run, all, one, recordPlay, trackStats, purgeOldMetadata, playlistTracks } from '../src/db.mjs';
import { deriveKeys, encrypt, decrypt, hashIp } from '../src/crypto.mjs';
import { ensureDemoData } from '../src/demo/seed.mjs';

const DAY = 864e5;

function seedUser(db, id = 'u1') {
  run(
    db,
    `INSERT INTO users (id, email, created_at, updated_at) VALUES (?, ?, ?, ?)`,
    id,
    `${id}@example.test`,
    new Date().toISOString(),
    new Date().toISOString(),
  );
  return id;
}

function seedTrack(db, id = 'spotify:t1') {
  run(
    db,
    `INSERT INTO tracks (id, provider, provider_id, uri, name, artist, artist_id, duration_ms, meta_updated_at)
     VALUES (?, 'spotify', ?, ?, 'Track', 'Artist', 'artist-1', 200000, ?)`,
    id,
    id.replace('spotify:', ''),
    `spotify:track:${id.replace('spotify:', '')}`,
    new Date().toISOString(),
  );
  return id;
}

test('tokens round-trip through AES-256-GCM and fail under the wrong key', () => {
  const keys = deriveKeys('a'.repeat(32));
  const other = deriveKeys('b'.repeat(32));
  const ciphertext = encrypt(keys, 'refresh-token-value');
  assert.ok(!ciphertext.includes('refresh-token-value'));
  assert.equal(decrypt(keys, ciphertext), 'refresh-token-value');
  assert.throws(() => decrypt(other, ciphertext));
  assert.equal(encrypt(keys, null), null);
  assert.equal(decrypt(keys, null), null);
});

test('ip hashes are stable, salted and not the raw address', () => {
  const keys = deriveKeys('c'.repeat(32));
  const a = hashIp(keys, '203.0.113.9');
  assert.equal(a, hashIp(keys, '203.0.113.9'));
  assert.notEqual(a, hashIp(keys, '203.0.113.10'));
  assert.ok(!a.includes('203'));
});

test('recordPlay is idempotent on dedupe_key and stats aggregate correctly', () => {
  const db = openDb(':memory:');
  const user = seedUser(db);
  const track = seedTrack(db);
  const now = Date.now();

  const first = recordPlay(db, {
    userId: user,
    trackId: track,
    playedAt: now - 2 * DAY,
    completed: true,
    dedupeKey: 'k1',
  });
  assert.equal(Number(first.changes), 1);
  const second = recordPlay(db, {
    userId: user,
    trackId: track,
    playedAt: now - 2 * DAY,
    completed: true,
    dedupeKey: 'k1',
  });
  assert.equal(Number(second.changes), 0, 'the same play must not count twice');

  recordPlay(db, { userId: user, trackId: track, playedAt: now - 1 * DAY, skipped: true, msPlayed: 9000 });
  recordPlay(db, { userId: user, trackId: track, playedAt: now - 3600_000, completed: true });

  const stats = trackStats(db, user, now, 2);
  const entry = stats.get(track);
  assert.equal(entry.plays, 3);
  assert.equal(entry.skips, 1);
  assert.equal(entry.plays7, 3);
  assert.equal(entry.recentPlays, 2, 'window counts only the two most recent events');
});

test('play statistics are per account, not global', () => {
  const db = openDb(':memory:');
  const a = seedUser(db, 'ua');
  const b = seedUser(db, 'ub');
  const track = seedTrack(db);
  recordPlay(db, { userId: a, trackId: track, playedAt: Date.now(), completed: true });
  recordPlay(db, { userId: a, trackId: track, playedAt: Date.now(), completed: true });
  recordPlay(db, { userId: b, trackId: track, playedAt: Date.now(), completed: true });
  assert.equal(trackStats(db, a).get(track).plays, 2);
  assert.equal(trackStats(db, b).get(track).plays, 1);
});

test('stale metadata outside any playlist is purged, referenced rows are kept', () => {
  const db = openDb(':memory:');
  const user = seedUser(db);
  const used = seedTrack(db, 'spotify:used');
  const stale = seedTrack(db, 'spotify:stale');
  const old = new Date(Date.now() - 90 * DAY).toISOString();
  run(db, `UPDATE tracks SET meta_updated_at = ? WHERE id = ?`, old, used);
  run(db, `UPDATE tracks SET meta_updated_at = ? WHERE id = ?`, old, stale);

  run(
    db,
    `INSERT INTO playlists (id, user_id, provider, provider_id, name) VALUES ('p1', ?, 'spotify', 'pp1', 'List')`,
    user,
  );
  run(db, `INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES ('p1', ?, 0)`, used);

  purgeOldMetadata(db, Date.now());
  assert.ok(one(db, 'SELECT id FROM tracks WHERE id = ?', used), 'referenced track must survive');
  assert.equal(one(db, 'SELECT id FROM tracks WHERE id = ?', stale), undefined);
});

test('demo seed creates a usable library with uneven play history', () => {
  const db = openDb(':memory:');
  const userId = ensureDemoData(db, { now: Date.now() });
  const playlists = all(db, 'SELECT * FROM playlists WHERE user_id = ?', userId);
  assert.equal(playlists.length, 3);
  const tracks = playlistTracks(db, playlists[0].id);
  assert.ok(tracks.length >= 10);
  assert.ok(tracks.every((track) => Number.isFinite(track.bpm)));

  const stats = trackStats(db, userId, Date.now(), 100);
  const values = [...stats.values()].map((entry) => entry.plays);
  assert.ok(Math.max(...values) >= 10, 'the demo should include heavily played tracks');

  // Never-played tracks have no play_events row at all, so they are missing
  // from the aggregate rather than present with plays = 0.
  const libraryIds = all(db, 'SELECT id FROM tracks').map((row) => row.id);
  const unplayed = libraryIds.filter((id) => !stats.has(id));
  assert.ok(unplayed.length > 0, 'the demo should include never-played tracks');
  assert.ok(unplayed.length < libraryIds.length, 'not every track should be unplayed');
  // Idempotent
  assert.equal(ensureDemoData(db, { now: Date.now() }), userId);
  assert.equal(all(db, 'SELECT id FROM playlists').length, 3);
});
