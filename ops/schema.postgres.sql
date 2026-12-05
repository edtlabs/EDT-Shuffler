-- EDT-Shuffler — PostgreSQL translation of src/db.mjs.
-- Use this when one SQLite file stops being comfortable (see docs/CAPACITY.md).
-- IDs stay TEXT so application code does not change.

CREATE TABLE IF NOT EXISTS users (
  id                     TEXT PRIMARY KEY,
  google_sub             TEXT UNIQUE,
  spotify_sub TEXT UNIQUE,
  email                  TEXT NOT NULL UNIQUE,
  name                   TEXT,
  avatar_url             TEXT,
  plan                   TEXT NOT NULL DEFAULT 'free',
  plan_status            TEXT NOT NULL DEFAULT 'inactive',
  plan_period_end        TIMESTAMPTZ,
  cancel_at_period_end   BOOLEAN NOT NULL DEFAULT FALSE,
  party_unlock_until    TEXT,
  party_unlock_granted_at TEXT,
  stripe_customer_id     TEXT,
  stripe_subscription_id TEXT,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sessions (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  ip_hash    TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);

CREATE TABLE IF NOT EXISTS oauth_states (
  state      TEXT PRIMARY KEY,
  provider   TEXT NOT NULL,
  user_id    TEXT,
  verifier   TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE TABLE IF NOT EXISTS oauth_tokens (
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider      TEXT NOT NULL,
  access_token  TEXT,
  refresh_token TEXT,
  scope         TEXT,
  token_type    TEXT,
  expires_at    TIMESTAMPTZ,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, provider)
);

CREATE TABLE IF NOT EXISTS tracks (
  id              TEXT PRIMARY KEY,
  provider        TEXT NOT NULL,
  provider_id     TEXT NOT NULL,
  uri             TEXT,
  name            TEXT NOT NULL,
  artist          TEXT,
  artist_id       TEXT,
  album           TEXT,
  duration_ms     INTEGER NOT NULL DEFAULT 0,
  image_url       TEXT,
  genres          TEXT,
  bpm             DOUBLE PRECISION,
  bpm_source      TEXT,
  bpm_updated_at  TIMESTAMPTZ,
  meta_updated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS tracks_provider_idx ON tracks(provider, provider_id);
CREATE INDEX IF NOT EXISTS tracks_stale_idx ON tracks(meta_updated_at);

CREATE TABLE IF NOT EXISTS playlists (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider    TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  name        TEXT NOT NULL,
  description TEXT,
  track_count INTEGER NOT NULL DEFAULT 0,
  image_url   TEXT,
  snapshot_id TEXT,
  synced_at   TIMESTAMPTZ,
  UNIQUE (user_id, provider, provider_id)
);

CREATE TABLE IF NOT EXISTS playlist_tracks (
  playlist_id TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id    TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  position    INTEGER NOT NULL,
  added_at    TIMESTAMPTZ,
  PRIMARY KEY (playlist_id, track_id)
);
CREATE INDEX IF NOT EXISTS playlist_tracks_track_idx ON playlist_tracks(track_id);

-- Append-only and the fastest-growing table. Partition by month once past ~10M rows:
--   CREATE TABLE play_events (...) PARTITION BY RANGE (played_at);
CREATE TABLE IF NOT EXISTS play_events (
  id          BIGSERIAL PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  track_id    TEXT NOT NULL,
  playlist_id TEXT,
  played_at   TIMESTAMPTZ NOT NULL,
  ms_played   INTEGER NOT NULL DEFAULT 0,
  completed   BOOLEAN NOT NULL DEFAULT FALSE,
  skipped     BOOLEAN NOT NULL DEFAULT FALSE,
  source      TEXT NOT NULL DEFAULT 'player',
  dedupe_key  TEXT UNIQUE
);
CREATE INDEX IF NOT EXISTS play_events_user_time_idx ON play_events(user_id, played_at DESC);
CREATE INDEX IF NOT EXISTS play_events_user_track_idx ON play_events(user_id, track_id);

CREATE TABLE IF NOT EXISTS queue_runs (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  playlist_id TEXT,
  mode        TEXT NOT NULL,
  params      TEXT,
  track_ids   TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS queue_runs_user_idx ON queue_runs(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS billing_events (
  id              BIGSERIAL PRIMARY KEY,
  stripe_event_id TEXT UNIQUE,
  type            TEXT NOT NULL,
  user_id         TEXT,
  payload         TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS email_log (
  id          BIGSERIAL PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind        TEXT NOT NULL,
  period_key  TEXT NOT NULL,
  sent_at     TIMESTAMPTZ,
  provider_id TEXT,
  error       TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, kind, period_key)
);

CREATE TABLE IF NOT EXISTS bpm_overrides (
  provider_track_id TEXT PRIMARY KEY,
  bpm               DOUBLE PRECISION NOT NULL,
  source            TEXT NOT NULL DEFAULT 'manual',
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS party_unlock_challenges (
  nonce       TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL,
  expires_at  TIMESTAMPTZ NOT NULL,
  used_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS party_unlock_challenges_user_idx ON party_unlock_challenges(user_id, created_at);
