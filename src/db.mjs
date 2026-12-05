/**
 * Storage. SQLite via node:sqlite keeps the project dependency-free and easy to
 * run; ops/schema.postgres.sql is the production translation for when one box is
 * no longer enough (see docs/CAPACITY.md).
 */
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id                    TEXT PRIMARY KEY,
  google_sub            TEXT UNIQUE,
  spotify_sub           TEXT,
  email                 TEXT NOT NULL,
  name                  TEXT,
  avatar_url            TEXT,
  plan                  TEXT NOT NULL DEFAULT 'free',
  plan_status           TEXT NOT NULL DEFAULT 'inactive',
  plan_period_end       TEXT,
  cancel_at_period_end  INTEGER NOT NULL DEFAULT 0,
  party_unlock_until    TEXT,
  party_unlock_granted_at TEXT,
  stripe_customer_id    TEXT,
  stripe_subscription_id TEXT,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS users_email_uidx ON users(email);

CREATE TABLE IF NOT EXISTS sessions (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  ip_hash     TEXT,
  user_agent  TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  state       TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  user_id     TEXT,
  verifier    TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider      TEXT NOT NULL,
  access_token  TEXT,
  refresh_token TEXT,
  scope         TEXT,
  token_type    TEXT,
  expires_at    TEXT,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (user_id, provider)
);

CREATE TABLE IF NOT EXISTS tracks (
  id             TEXT PRIMARY KEY,
  provider       TEXT NOT NULL,
  provider_id    TEXT NOT NULL,
  uri            TEXT,
  name           TEXT NOT NULL,
  artist         TEXT,
  artist_id      TEXT,
  album          TEXT,
  duration_ms    INTEGER NOT NULL DEFAULT 0,
  image_url      TEXT,
  genres         TEXT,
  bpm            REAL,
  bpm_source     TEXT,
  bpm_updated_at TEXT,
  meta_updated_at TEXT
);
CREATE INDEX IF NOT EXISTS tracks_provider_idx ON tracks(provider, provider_id);

CREATE TABLE IF NOT EXISTS playlists (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider     TEXT NOT NULL,
  provider_id  TEXT NOT NULL,
  name         TEXT NOT NULL,
  description  TEXT,
  track_count  INTEGER NOT NULL DEFAULT 0,
  image_url    TEXT,
  snapshot_id  TEXT,
  synced_at    TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS playlists_user_uidx ON playlists(user_id, provider, provider_id);

CREATE TABLE IF NOT EXISTS playlist_tracks (
  playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id    TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  added_at    TEXT,
  PRIMARY KEY (playlist_id, track_id)
);
CREATE INDEX IF NOT EXISTS playlist_tracks_track_idx ON playlist_tracks(track_id);

CREATE TABLE IF NOT EXISTS play_events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  track_id    TEXT NOT NULL,
  playlist_id TEXT,
  played_at   TEXT NOT NULL,
  ms_played   INTEGER NOT NULL DEFAULT 0,
  completed   INTEGER NOT NULL DEFAULT 0,
  skipped     INTEGER NOT NULL DEFAULT 0,
  source      TEXT NOT NULL DEFAULT 'player',
  dedupe_key  TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS play_events_user_time_idx ON play_events(user_id, played_at);
CREATE INDEX IF NOT EXISTS play_events_user_track_idx ON play_events(user_id, track_id);

CREATE TABLE IF NOT EXISTS queue_runs (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  playlist_id TEXT,
  mode        TEXT NOT NULL,
  params      TEXT,
  track_ids   TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS billing_events (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  stripe_event_id TEXT UNIQUE,
  type            TEXT NOT NULL,
  user_id         TEXT,
  payload         TEXT,
  created_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS email_log (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  period_key  TEXT NOT NULL,
  sent_at     TEXT,
  provider_id TEXT,
  error       TEXT,
  created_at  TEXT NOT NULL,
  UNIQUE (user_id, kind, period_key)
);

CREATE TABLE IF NOT EXISTS bpm_overrides (
  provider_track_id TEXT PRIMARY KEY,
  bpm               REAL NOT NULL,
  source            TEXT NOT NULL DEFAULT 'manual',
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS party_unlock_challenges (
  nonce       TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TEXT NOT NULL,
  expires_at  TEXT NOT NULL,
  used_at     TEXT
);
CREATE INDEX IF NOT EXISTS party_unlock_challenges_user_idx ON party_unlock_challenges(user_id, created_at);
`;

export function openDb(filename = ':memory:') {
  if (filename !== ':memory:') mkdirSync(dirname(filename), { recursive: true });
  const db = new DatabaseSync(filename);
  if (filename !== ':memory:') db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

/**
 * `CREATE TABLE IF NOT EXISTS` cannot remove anything, so a database created
 * before the CSV import was dropped keeps its `is_imported` column forever
 * unless it is migrated. The rows it marked belonged to a feature that no longer
 * exists: they have no URIs, cannot be synced, and would otherwise be treated as
 * ordinary (empty) playlists. This runs once and is a no-op on a fresh database.
 */
function migrate(db) {
  const playlistColumns = all(db, 'PRAGMA table_info(playlists)').map((column) => column.name);
  if (playlistColumns.includes('is_imported')) {
    const removed = run(db, "DELETE FROM playlists WHERE provider = 'import'");
    run(db, "DELETE FROM tracks WHERE provider = 'import' AND id NOT IN (SELECT track_id FROM playlist_tracks)");
    run(db, "DELETE FROM bpm_overrides WHERE provider_track_id LIKE 'import:%'");
    db.exec('ALTER TABLE playlists DROP COLUMN is_imported');
    if (Number(removed.changes)) {
      console.log(`migrated: dropped the import flag and ${removed.changes} import playlist(s)`);
    }
  }

  // Spotify sign-in predates this column; CREATE TABLE cannot add it to an
  // existing database, so add it here and index it once.
  const userColumns = all(db, 'PRAGMA table_info(users)').map((column) => column.name);
  if (!userColumns.includes('spotify_sub')) {
    db.exec('ALTER TABLE users ADD COLUMN spotify_sub TEXT');
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_spotify_uidx ON users(spotify_sub)');

  const unlockColumns = all(db, 'PRAGMA table_info(users)').map((column) => column.name);
  if (!unlockColumns.includes('party_unlock_until')) {
    db.exec('ALTER TABLE users ADD COLUMN party_unlock_until TEXT');
  }
  if (!unlockColumns.includes('party_unlock_granted_at')) {
    db.exec('ALTER TABLE users ADD COLUMN party_unlock_granted_at TEXT');
  }
}

export const one = (db, sql, ...params) => db.prepare(sql).get(...params);
export const all = (db, sql, ...params) => db.prepare(sql).all(...params);
export const run = (db, sql, ...params) => db.prepare(sql).run(...params);

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* the transaction is already gone */
    }
    throw error;
  }
}

/**
 * Per-track play statistics for one account, aggregated in SQL so this stays
 * cheap when a user has years of history.
 *
 * Windows: 7d / 14d for momentum, 14-28d for the "before" half of the trend.
 * `recentPlays` is the count inside the last `windowSize` play events, which is
 * what the fairness scheduler balances; lifetime `plays` is only for explanations.
 */
export function trackStats(db, userId, now = Date.now(), windowSize = 200) {
  const iso = (ms) => new Date(ms).toISOString();
  const rows = all(
    db,
    `SELECT track_id,
            COUNT(*) AS plays,
            MAX(played_at) AS last_played_at,
            SUM(CASE WHEN played_at >= ? THEN 1 ELSE 0 END) AS plays7,
            SUM(CASE WHEN played_at >= ? THEN 1 ELSE 0 END) AS plays14,
            SUM(CASE WHEN played_at >= ? AND played_at < ? THEN 1 ELSE 0 END) AS plays_prev14,
            SUM(CASE WHEN skipped = 1 THEN 1 ELSE 0 END) AS skips,
            SUM(CASE WHEN completed = 1 THEN 1 ELSE 0 END) AS completions
       FROM play_events
      WHERE user_id = ?
      GROUP BY track_id`,
    iso(now - 7 * 864e5),
    iso(now - 14 * 864e5),
    iso(now - 28 * 864e5),
    iso(now - 14 * 864e5),
    userId,
  );
  const windowRows = all(
    db,
    `SELECT track_id FROM play_events WHERE user_id = ? ORDER BY played_at DESC, id DESC LIMIT ?`,
    userId,
    Math.max(1, Math.min(Number(windowSize) || 200, 2000)),
  );
  const recent = new Map();
  for (const row of windowRows) recent.set(row.track_id, (recent.get(row.track_id) || 0) + 1);

  const map = new Map();
  for (const row of rows) {
    map.set(row.track_id, {
      recentPlays: recent.get(row.track_id) || 0,
      plays: Number(row.plays),
      plays7: Number(row.plays7),
      plays14: Number(row.plays14),
      playsPrev14: Number(row.plays_prev14),
      lastPlayedAt: row.last_played_at ? Date.parse(row.last_played_at) : null,
      skips: Number(row.skips),
      completions: Number(row.completions),
    });
  }
  return map;
}

/** Tracks in playlist order, with resolved BPM. */
export function playlistTracks(db, playlistId) {
  return all(
    db,
    `SELECT t.id, t.uri, t.name, t.artist, t.artist_id, t.album, t.duration_ms,
            t.image_url, t.genres, t.bpm, t.bpm_source, t.bpm_updated_at, pt.position
       FROM playlist_tracks pt
       JOIN tracks t ON t.id = pt.track_id
      WHERE pt.playlist_id = ?
      ORDER BY pt.position ASC`,
    playlistId,
  ).map((row) => ({
    id: row.id,
    uri: row.uri,
    name: row.name,
    artist: row.artist,
    artistId: row.artist_id || row.artist || '?',
    album: row.album,
    durationMs: Number(row.duration_ms) || 0,
    imageUrl: row.image_url,
    genres: row.genres ? String(row.genres).split('|').filter(Boolean) : [],
    bpm: row.bpm == null ? null : Number(row.bpm),
    bpmSource: row.bpm_source,
    bpmUpdatedAt: row.bpm_updated_at,
    position: Number(row.position),
  }));
}

/** Records a play exactly once (dedupe_key is unique). */
export function recordPlay(db, { userId, trackId, playlistId = null, playedAt, msPlayed = 0, completed = false, skipped = false, source = 'player', dedupeKey = null }) {
  return run(
    db,
    `INSERT OR IGNORE INTO play_events
       (user_id, track_id, playlist_id, played_at, ms_played, completed, skipped, source, dedupe_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    userId,
    trackId,
    playlistId,
    new Date(playedAt).toISOString(),
    Math.max(0, Math.round(msPlayed)),
    completed ? 1 : 0,
    skipped ? 1 : 0,
    source,
    dedupeKey,
  );
}

/** Spotify's terms require stale metadata to expire rather than accumulate forever. */
export function purgeOldMetadata(db, now = Date.now()) {
  const cutoff = new Date(now - 30 * 864e5).toISOString();
  const stale = run(
    db,
    `DELETE FROM tracks
      WHERE meta_updated_at IS NOT NULL AND meta_updated_at < ?
        AND id NOT IN (SELECT track_id FROM playlist_tracks)`,
    cutoff,
  );
  return Number(stale.changes || 0);
}
