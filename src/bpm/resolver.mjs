/**
 * BPM resolution.
 *
 * Spotify's audio-features endpoint (the old source of `tempo`) was closed to new
 * apps on 2024-11-27 and has no replacement. So a track's BPM can come from
 * exactly three places here, in priority order:
 *
 *   1. a manual/CSV tag (bpm_overrides) — the default, offline, no third party;
 *   2. a BPM already cached on the track row (fresh for 120 days);
 *   3. optionally, ReccoBeats, which is a free third-party mirror of the old
 *      audio-features vocabulary, keyed by Spotify track id. It is OFF by default
 *      because it is a third party re-serving data Spotify no longer licenses for
 *      new apps; enable it with BPM_PROVIDER=reccobeats after reading
 *      docs/PLATFORM-CONSTRAINTS.md.
 *
 * Nothing here downloads or analyses audio. Analysing the audio yourself requires
 * licensed files, which this app deliberately never holds.
 */
import { all, run, one } from '../db.mjs';

const DAY = 864e5;
const FRESH_DAYS = 120;
const CONCURRENCY = 4;

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

const RECCO_BATCH = 40;

/**
 * ReccoBeats' per-track path wants its own ids, not Spotify's. The batch
 * endpoint takes Spotify ids and echoes each one back in `href`
 * (open.spotify.com/track/<id>), which is how results are matched up.
 * Returns Map<spotifyId, tempo>.
 */
async function fetchReccoBpms(spotifyIds, fetchImpl) {
  const url = `https://api.reccobeats.com/v1/audio-features?ids=${spotifyIds.map(encodeURIComponent).join(',')}`;
  const response = await fetchImpl(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`reccobeats ${response.status}`);
  const body = await response.json();
  const out = new Map();
  for (const entry of body?.content || []) {
    const match = /open\.spotify\.com\/track\/([A-Za-z0-9]+)/.exec(String(entry?.href || ''));
    const tempo = Number(entry?.tempo);
    if (match && Number.isFinite(tempo) && tempo > 0) out.set(match[1], tempo);
  }
  return out;
}

/**
 * @returns {Promise<{bpmById: Map<string, {bpm:number|null, source:string}>, coverage: object, warnings: string[]}>}
 */
export async function resolveBpms(db, tracks, { provider = 'manual', fetchImpl = fetch, now = Date.now() } = {}) {
  const warnings = [];
  const bpmById = new Map();
  if (tracks.length === 0) {
    return { bpmById, coverage: { total: 0, known: 0, percent: 0 }, warnings };
  }

  const ids = tracks.map((track) => track.id);
  const placeholders = ids.map(() => '?').join(',');
  const overrides = new Map(
    all(db, `SELECT provider_track_id, bpm FROM bpm_overrides WHERE provider_track_id IN (${placeholders})`, ...ids).map(
      (row) => [row.provider_track_id, Number(row.bpm)],
    ),
  );

  const missing = [];
  for (const track of tracks) {
    if (overrides.has(track.id)) {
      bpmById.set(track.id, { bpm: overrides.get(track.id), source: 'manual' });
      continue;
    }
    const cachedAt = track.bpmUpdatedAt ? Date.parse(track.bpmUpdatedAt) : null;
    const fresh = cachedAt != null && now - cachedAt < FRESH_DAYS * DAY;
    if (track.bpm != null && fresh) {
      bpmById.set(track.id, { bpm: Number(track.bpm), source: track.bpmSource || 'cache' });
      continue;
    }
    bpmById.set(track.id, { bpm: null, source: 'unknown' });
    missing.push(track);
  }

  if (provider === 'reccobeats' && missing.length > 0) {
    const bySpotifyId = new Map();
    for (const track of missing) {
      if (track.id.startsWith('spotify:')) bySpotifyId.set(track.id.slice('spotify:'.length), track);
    }
    const allIds = [...bySpotifyId.keys()];
    const batches = [];
    for (let i = 0; i < allIds.length; i += RECCO_BATCH) batches.push(allIds.slice(i, i + RECCO_BATCH));
    let consecutiveFailures = 0;
    const batchResults = await mapLimit(batches, CONCURRENCY, async (batch) => {
      if (consecutiveFailures >= 3) return new Map();
      try {
        const found = await fetchReccoBpms(batch, fetchImpl);
        consecutiveFailures = 0;
        return found;
      } catch {
        consecutiveFailures++;
        return new Map();
      }
    });
    const results = [];
    for (const found of batchResults) {
      for (const [spotifyId, bpm] of found) {
        const track = bySpotifyId.get(spotifyId);
        if (track) results.push({ track, bpm });
      }
    }

    let resolved = 0;
    const stamp = new Date(now).toISOString();
    for (const result of results) {
      if (result.bpm == null) continue;
      resolved++;
      bpmById.set(result.track.id, { bpm: result.bpm, source: 'reccobeats' });
      run(
        db,
        `UPDATE tracks SET bpm = ?, bpm_source = 'reccobeats', bpm_updated_at = ? WHERE id = ?`,
        result.bpm,
        stamp,
        result.track.id,
      );
    }
    if (resolved === 0) {
      warnings.push('The BPM provider returned nothing; falling back to manual tags only.');
    }
  }

  const known = [...bpmById.values()].filter((entry) => entry.bpm != null).length;
  return {
    bpmById,
    coverage: {
      total: tracks.length,
      known,
      percent: Math.round((known / tracks.length) * 100),
      manual: [...bpmById.values()].filter((e) => e.source === 'manual').length,
    },
    warnings,
  };
}

/** Attach resolved BPM onto track objects for the party builder. */
export function applyBpm(tracks, bpmById) {
  return tracks.map((track) => {
    const resolved = bpmById.get(track.id);
    return {
      ...track,
      bpm: resolved?.bpm ?? track.bpm ?? null,
      bpmSource: resolved?.source ?? track.bpmSource ?? 'unknown',
    };
  });
}

/** CSV import: `spotify_track_id,bpm` with an optional header. */
export function importBpmRows(db, rows, now = Date.now()) {
  const stamp = new Date(now).toISOString();
  let imported = 0;
  let skipped = 0;
  for (const row of rows) {
    const id = String(row[0] || '').trim();
    const bpm = Number(row[1]);
    if (!id || !Number.isFinite(bpm) || bpm < 30 || bpm > 300) {
      skipped++;
      continue;
    }
    const trackId = id.startsWith('spotify:') ? id : `spotify:${id}`;
    run(
      db,
      `INSERT INTO bpm_overrides (provider_track_id, bpm, source, updated_at)
       VALUES (?, ?, 'manual', ?)
       ON CONFLICT(provider_track_id) DO UPDATE SET bpm = excluded.bpm, source = 'manual', updated_at = excluded.updated_at`,
      trackId,
      bpm,
      stamp,
    );
    run(db, `UPDATE tracks SET bpm = ?, bpm_source = 'manual', bpm_updated_at = ? WHERE id = ?`, bpm, stamp, trackId);
    imported++;
  }
  return { imported, skipped };
}

export function bpmCoverage(db, playlistId) {
  const row = one(
    db,
    `SELECT COUNT(*) AS total,
            SUM(CASE WHEN t.bpm IS NOT NULL THEN 1 ELSE 0 END) AS known
       FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
      WHERE pt.playlist_id = ?`,
    playlistId,
  );
  const total = Number(row?.total || 0);
  const known = Number(row?.known || 0);
  return { total, known, percent: total === 0 ? 0 : Math.round((known / total) * 100) };
}
