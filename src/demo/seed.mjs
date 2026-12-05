/**
 * Demo library.
 *
 * A fresh clone has no OAuth credentials and therefore no real library, which
 * would make the engine impossible to evaluate. This seeds a deterministic, plausible
 * account: 75 tracks across 15 artists, three playlists, and a play history that is
 * deliberately lopsided so "Even share" and "Least played" show visibly different
 * results. Nothing here touches a network.
 */
import { one, run, transaction } from '../db.mjs';
import { mulberry32 } from '../shuffle/rng.mjs';

const DAY = 864e5;

const ARTISTS = [
  { name: 'Nova Kane', genres: ['hip hop', 'rap'], bpm: [88, 92, 96, 84, 90] },
  { name: 'Marlowe G', genres: ['hip hop', 'trap'], bpm: [76, 140, 72, 144, 138] },
  { name: 'Sable Court', genres: ['house', 'deep house'], bpm: [122, 124, 126, 120, 123] },
  { name: 'Lumen', genres: ['house', 'garage'], bpm: [128, 130, 132, 129, 131] },
  { name: 'Ostrava', genres: ['techno', 'minimal techno'], bpm: [134, 136, 138, 132, 140] },
  { name: 'Hexline', genres: ['techno', 'industrial'], bpm: [142, 145, 148, 144, 146] },
  { name: 'The Glitter Firm', genres: ['disco', 'boogie'], bpm: [116, 118, 120, 114, 122] },
  { name: 'Deux Amis', genres: ['disco', 'nu disco'], bpm: [110, 112, 115, 108, 117] },
  { name: 'Brick Alley', genres: ['funk', 'p-funk'], bpm: [104, 106, 108, 102, 110] },
  { name: 'Odette Rae', genres: ['soul', 'neo soul'], bpm: [78, 82, 76, 84, 80] },
  { name: 'Velour', genres: ['r&b', 'slow jam'], bpm: [68, 72, 66, 74, 70] },
  { name: 'Cassette Youth', genres: ['pop', 'dance pop'], bpm: [118, 120, 122, 116, 124] },
  { name: 'Kola Bright', genres: ['afrobeat', 'afropop'], bpm: [106, 108, 110, 104, 112] },
  { name: 'Nightbus', genres: ['drum & bass', 'jungle'], bpm: [174, 172, 176, 170, 175] },
  { name: 'Marisol', genres: ['latin', 'reggaeton'], bpm: [92, 94, 96, 90, 98] },
];

const FIRST = [
  'Midnight',
  'Paper',
  'Velvet',
  'Static',
  'Golden',
  'Neon',
  'Slow',
  'Cold',
  'Honey',
  'After',
  'City',
  'Glass',
  'Salt',
  'Low',
  'Open',
];
const SECOND = [
  'Signal',
  'Avenue',
  'Bloom',
  'Machine',
  'Sunday',
  'Weather',
  'Fever',
  'Letter',
  'Motion',
  'Corner',
  'Rooftop',
  'Tide',
  'Window',
  'Habit',
  'Current',
];

const PLAYLIST_PLAN = [
  { id: 'demo-friday', name: 'Friday Night', description: 'House, disco and a bit of techno.', match: ['house', 'disco', 'techno', 'funk', 'pop'] },
  { id: 'demo-deep', name: 'Deep Work', description: 'Low vocals, long fuses.', match: ['soul', 'r&b', 'latin', 'hip hop'] },
  { id: 'demo-road', name: 'Road Trip', description: 'Windows down.', match: ['pop', 'funk', 'afrobeat', 'latin', 'hip hop', 'drum & bass'] },
];

export function ensureDemoData(db, { now = Date.now() } = {}) {
  const existing = one(db, 'SELECT id FROM users ORDER BY created_at ASC LIMIT 1');
  if (existing) return existing.id;

  const rand = mulberry32(20261103);
  const stamp = new Date(now).toISOString();
  const userId = 'demo-user';

  return transaction(db, () => {
    run(
      db,
      `INSERT INTO users (id, google_sub, email, name, plan, plan_status, plan_period_end, created_at, updated_at)
       VALUES (?, 'demo-google-sub', 'demo@edt-shuffler.local', 'Demo Listener', 'party', 'active', ?, ?, ?)`,
      userId,
      new Date(now + 2 * DAY).toISOString(),
      stamp,
      stamp,
    );

    const tracks = [];
    ARTISTS.forEach((artist, artistIndex) => {
      for (let n = 0; n < 5; n++) {
        const name = `${FIRST[(artistIndex * 5 + n) % FIRST.length]} ${SECOND[(artistIndex * 7 + n * 3) % SECOND.length]}`;
        const id = `demo:${artistIndex + 1}-${n + 1}`;
        const track = {
          id,
          uri: null,
          name,
          artist: artist.name,
          artistId: `artist-${artistIndex + 1}`,
          album: `${artist.name} LP`,
          durationMs: (150 + Math.floor(rand() * 140)) * 1000,
          genres: artist.genres,
          bpm: artist.bpm[n],
        };
        tracks.push(track);
        run(
          db,
          `INSERT INTO tracks (id, provider, provider_id, uri, name, artist, artist_id, album, duration_ms, genres, bpm, bpm_source, bpm_updated_at, meta_updated_at)
           VALUES (?, 'demo', ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'seed', ?, ?)`,
          track.id,
          track.id,
          track.name,
          track.artist,
          track.artistId,
          track.album,
          track.durationMs,
          track.genres.join('|'),
          track.bpm,
          stamp,
          stamp,
        );
      }
    });

    // A track can sit in several playlists, so which playlist "owns" its play
    // history is decided once, by first membership. Deciding per playlist
    // position would give a track 0 plays in one list and 40 in another, and the
    // account-wide "never played" demo would silently disappear.
    const firstPlaylist = new Map();

    for (const plan of PLAYLIST_PLAN) {
      const listTracks = tracks.filter((track) => track.genres.some((genre) => plan.match.includes(genre)));
      const playlistRowId = `demo:playlist:${plan.id}`;
      run(
        db,
        `INSERT INTO playlists (id, user_id, provider, provider_id, name, description, track_count, image_url, snapshot_id, synced_at)
         VALUES (?, ?, 'demo', ?, ?, ?, ?, NULL, 'demo-snapshot', ?)`,
        playlistRowId,
        userId,
        plan.id,
        plan.name,
        plan.description,
        listTracks.length,
        stamp,
      );

      listTracks.forEach((track, position) => {
        run(
          db,
          `INSERT OR REPLACE INTO playlist_tracks (playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?)`,
          playlistRowId,
          track.id,
          position,
          stamp,
        );
        if (!firstPlaylist.has(track.id)) firstPlaylist.set(track.id, playlistRowId);
      });
    }

    // Play history, decided once per track. Deliberately uneven: one ninth of the
    // library never plays at all, so "never played" is visible in both modes.
    tracks.forEach((track, index) => {
      const bucket = index % 9;
      let plays;
      if (bucket === 0) plays = 0;
      else if (bucket === 1) plays = 18 + Math.floor(rand() * 22);
      else if (bucket === 2) plays = 6 + Math.floor(rand() * 8);
      else if (bucket === 3) plays = 2 + Math.floor(rand() * 3);
      else plays = 1 + Math.floor(rand() * 2);

      const playlistId = firstPlaylist.get(track.id);
      if (!playlistId || plays === 0) return;

      // A few tracks are recent-heavy so "Trending now" differs from "Most played".
      const trending = index % 11 === 4;
      for (let p = 0; p < plays; p++) {
        const ageDays = trending ? rand() * 13 : rand() * 118;
        const playedAt = now - ageDays * DAY;
        const skipped = rand() < 0.12;
        run(
          db,
          `INSERT INTO play_events (user_id, track_id, playlist_id, played_at, ms_played, completed, skipped, source, dedupe_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'demo', ?)`,
          userId,
          track.id,
          playlistId,
          new Date(playedAt).toISOString(),
          skipped ? Math.floor(rand() * 20000) : track.durationMs,
          skipped ? 0 : 1,
          skipped ? 1 : 0,
          `demo:${track.id}:${p}`,
        );
      }
    });

    return userId;
  });
}
