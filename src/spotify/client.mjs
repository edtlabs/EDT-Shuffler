/**
 * Spotify Web API client.
 *
 * Deliberate constraints baked in here:
 *  - Tokens are encrypted at rest and refreshed ahead of expiry.
 *  - One shared sliding-window limiter, because Spotify throttles per app, not
 *    per user; a burst from one account can 429 everybody.
 *  - 429s honour Retry-After. 5xx gets bounded exponential backoff.
 *  - Playback is handed to the user's own Spotify client with shuffle OFF and an
 *    explicit `uris` order. This app never streams or mixes audio.
 */
import { one, run, all } from '../db.mjs';
import { decrypt, encrypt } from '../crypto.mjs';
import { HttpError } from '../errors.mjs';

const API = 'https://api.spotify.com/v1';
const TOKEN_URL = 'https://accounts.spotify.com/api/token';

// Spotify's documented quota is a rolling ~30s window; stay well under it.
const WINDOW_MS = 30_000;
const MAX_PER_WINDOW = 140;
const stamps = [];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function gate() {
  while (true) {
    const now = Date.now();
    while (stamps.length > 0 && now - stamps[0] > WINDOW_MS) stamps.shift();
    if (stamps.length < MAX_PER_WINDOW) {
      stamps.push(now);
      return;
    }
    await sleep(WINDOW_MS - (now - stamps[0]) + 25);
  }
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function createSpotifyService({ db, config, keys, fetchImpl = fetch }) {
  const { clientId, clientSecret } = config.spotify;
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  let playlistItemPath = 'items';

  function tokenRow(userId) {
    return one(db, 'SELECT * FROM oauth_tokens WHERE user_id = ? AND provider = ?', userId, 'spotify');
  }

  function hasToken(userId) {
    return Boolean(tokenRow(userId));
  }

  function saveTokens(userId, payload, scope) {
    const now = Date.now();
    const access = encrypt(keys, payload.access_token);
    const refresh = payload.refresh_token ? encrypt(keys, payload.refresh_token) : null;
    const expiresAt = new Date(now + (Number(payload.expires_in) || 3600) * 1000).toISOString();
    run(
      db,
      `INSERT INTO oauth_tokens (user_id, provider, access_token, refresh_token, scope, token_type, expires_at, updated_at)
       VALUES (?, 'spotify', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, provider) DO UPDATE SET
         access_token = excluded.access_token,
         refresh_token = COALESCE(excluded.refresh_token, oauth_tokens.refresh_token),
         scope = excluded.scope,
         token_type = excluded.token_type,
         expires_at = excluded.expires_at,
         updated_at = excluded.updated_at`,
      userId,
      access,
      refresh,
      scope || payload.scope || null,
      payload.token_type || 'Bearer',
      expiresAt,
      new Date(now).toISOString(),
    );
  }

  function dropTokens(userId) {
    run(db, 'DELETE FROM oauth_tokens WHERE user_id = ? AND provider = ?', userId, 'spotify');
  }

  async function accessToken(userId) {
    const row = tokenRow(userId);
    if (!row) throw new HttpError(409, 'spotify_not_linked', 'Connect a Spotify account first.');
    const expiresAt = row.expires_at ? Date.parse(row.expires_at) : 0;
    if (expiresAt > Date.now() + 60_000) return decrypt(keys, row.access_token);

    if (!row.refresh_token) {
      dropTokens(userId);
      throw new HttpError(409, 'spotify_reconnect', 'Spotify access expired. Reconnect your account.');
    }

    await gate();
    const response = await fetchImpl(TOKEN_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${basic}`,
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: decrypt(keys, row.refresh_token),
      }).toString(),
      signal: AbortSignal.timeout(10_000),
    });

    if (!response.ok) {
      if (response.status === 400 || response.status === 401) {
        dropTokens(userId);
        throw new HttpError(409, 'spotify_reconnect', 'Spotify rejected the stored token. Reconnect your account.');
      }
      throw new HttpError(503, 'spotify_unavailable', `Spotify token refresh failed (${response.status}).`);
    }

    const payload = await response.json();
    saveTokens(userId, payload, row.scope);
    return payload.access_token;
  }

  async function api(userId, path, { method = 'GET', body, retries = 2, tolerate = null } = {}) {
    for (let attempt = 0; ; attempt++) {
      await gate();
      const token = await accessToken(userId);
      let response;
      try {
        response = await fetchImpl(`${API}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(body ? { 'content-type': 'application/json' } : {}),
          },
          body: body ? JSON.stringify(body) : undefined,
          signal: AbortSignal.timeout(15_000),
        });
      } catch (error) {
        if (attempt < retries) {
          await sleep(400 * 2 ** attempt);
          continue;
        }
        throw new HttpError(503, 'spotify_unreachable', `Could not reach Spotify: ${error.message}`);
      }

      if (response.status === 204) return null;

      if (response.status === 429 && attempt < 3) {
        const retryAfter = Number(response.headers.get('retry-after') || 1);
        await sleep(Math.min(Math.max(retryAfter, 1), 10) * 1000);
        continue;
      }
      if (response.status >= 500 && attempt < retries) {
        await sleep(300 * 2 ** attempt);
        continue;
      }
      if (tolerate && tolerate.includes(response.status)) return null;

      const text = await response.text();
      const payload = text ? safeJson(text) : null;
      if (!response.ok) {
        const message = payload?.error?.message || payload?.error_description || `Spotify returned ${response.status}`;
        // Player calls 404 when Spotify isn't open anywhere (NO_ACTIVE_DEVICE).
        if (response.status === 404 && path.startsWith('/me/player')) {
          throw new HttpError(
            409,
            'no_active_device',
            'Spotify isn\u2019t open on any device. Open Spotify on your phone, computer or TV, play any song for a second, then press Play this order again.',
            { status: 404, endpoint: path.split('?')[0], reason: payload?.error?.reason || null },
          );
        }
        throw new HttpError(
          response.status === 403 ? 403 : 503,
          response.status === 403 ? 'spotify_forbidden' : 'spotify_error',
          message,
          { status: response.status, endpoint: path },
        );
      }
      return payload;
    }
  }

  async function me(userId) {
    return api(userId, '/me');
  }

  async function playlists(userId) {
    const out = [];
    let next = '/me/playlists?limit=50&fields=next,items(id,name,description,images,snapshot_id,items(total))';
    let guard = 0;
    while (next && guard++ < 40) {
      const page = await api(userId, next.replace(`${API}`, ''));
      for (const item of page?.items || []) {
        if (!item || !item.id) continue;
        out.push({
          providerId: item.id,
          name: item.name || 'Untitled playlist',
          description: item.description || '',
          imageUrl: item.images?.[0]?.url || null,
          snapshotId: item.snapshot_id || null,
          trackCount: Number(item.items?.total ?? item.tracks?.total ?? 0),
        });
      }
      next = page?.next || null;
    }
    return out;
  }

  function mapTrack(raw) {
    const track = raw?.track ?? raw?.item ?? raw;
    if (!track || !track.id) return null; // local files and podcast episodes
    return {
      id: `spotify:${track.id}`,
      provider: 'spotify',
      providerId: track.id,
      uri: track.uri || `spotify:track:${track.id}`,
      name: track.name || 'Unknown track',
      artist: (track.artists || []).map((artist) => artist.name).join(', ') || 'Unknown artist',
      artistId: track.artists?.[0]?.id || null,
      album: track.album?.name || null,
      durationMs: Number(track.duration_ms) || 0,
      imageUrl: track.album?.images?.[0]?.url || null,
    };
  }

  async function playlistTracks(userId, playlistId) {
    const out = [];
    let offset = 0;
    let guard = 0;
    // Spotify renamed each entry's `track` to `item` along with the path
    // (`/tracks` -> `/items`). Ask for the field that matches the path, or the
    // fields filter silently returns empty objects.
    const trackFields = '(id,uri,name,duration_ms,artists(id,name),album(name,images))';
    const fieldsFor = (segment) =>
      `next,items(${segment === 'items' ? 'item' : 'track'}${trackFields})`;
    while (guard++ < 60) {
      let page;
      const build = (segment) =>
        `/playlists/${encodeURIComponent(playlistId)}/${segment}?limit=100&offset=${offset}&fields=${encodeURIComponent(fieldsFor(segment))}`;
      try {
        page = await api(userId, build(playlistItemPath));
      } catch (error) {
        // Spotify renamed this collection to `items`; older/self-hosted proxies
        // and cached docs still use `tracks`. Try the other one once.
        if (error.status === 404 || error.status === 400) {
          playlistItemPath = playlistItemPath === 'items' ? 'tracks' : 'items';
          page = await api(userId, build(playlistItemPath));
        } else {
          throw error;
        }
      }
      const items = page?.items || [];
      for (const item of items) {
        const mapped = mapTrack(item);
        if (mapped) out.push(mapped);
      }
      if (!page?.next || items.length === 0) break;
      offset += items.length;
    }
    return out;
  }

  /**
   * Replace a playlist's order with `uris` (same songs, new order).
   * Only for playlists the user owns or collaborates on, and only when every
   * item in the playlist is one we can place, so nothing is silently dropped.
   */
  async function savePlaylistOrder(userId, playlistId, uris) {
    const scope = String(tokenRow(userId)?.scope || '');
    if (!scope.includes('playlist-modify')) {
      throw new HttpError(
        409,
        'needs_permission',
        'To save, Spotify needs your OK to edit your playlists. Sign in with Spotify again and allow it.',
      );
    }
    const id = encodeURIComponent(playlistId);
    const [me, playlist] = await Promise.all([
      api(userId, '/me'),
      api(userId, `/playlists/${id}?fields=${encodeURIComponent('owner(id),collaborative,name')}`),
    ]);
    if (playlist?.owner?.id !== me?.id && !playlist?.collaborative) {
      throw new HttpError(403, 'not_your_playlist', 'Spotify only lets you save the order of playlists you created.');
    }
    const head = await api(userId, `/playlists/${id}/${playlistItemPath}?limit=1&fields=total`);
    const total = Number(head?.total ?? NaN);
    if (Number.isFinite(total) && total !== uris.length) {
      const extra = total - uris.length;
      throw new HttpError(
        409,
        'playlist_mismatch',
        extra > 0
          ? `Not saved: this playlist has ${extra} item${extra === 1 ? '' : 's'} the shuffler can't place (duplicate songs, local files or podcasts). Saving would remove ${extra === 1 ? 'it' : 'them'}.`
          : 'Not saved: this playlist changed in Spotify. Press Sync from Spotify, then try again.',
        { total, ordered: uris.length },
      );
    }
    const path = `/playlists/${id}/${playlistItemPath}`;
    const first = await api(userId, path, { method: 'PUT', body: { uris: uris.slice(0, 100) } });
    let snapshotId = first?.snapshot_id || null;
    for (let i = 100; i < uris.length; i += 100) {
      const added = await api(userId, path, { method: 'POST', body: { uris: uris.slice(i, i + 100) } });
      snapshotId = added?.snapshot_id || snapshotId;
    }
    return { saved: uris.length, name: playlist?.name || null, snapshotId };
  }

  /** Artist genres are the only usable genre signal left; best effort. */
  async function artistGenres(userId, artistIds) {
    const unique = [...new Set(artistIds.filter(Boolean))];
    const genres = new Map();
    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const page = await api(userId, `/artists?ids=${chunk.join(',')}`, { tolerate: [403, 404] });
      for (const artist of page?.artists || []) {
        if (!artist) continue;
        genres.set(artist.id, (artist.genres || []).join('|'));
      }
    }
    return genres;
  }

  async function devices(userId) {
    const page = await api(userId, '/me/player/devices');
    return (page?.devices || []).map((device) => ({
      id: device.id,
      name: device.name,
      type: device.type,
      isActive: Boolean(device.is_active),
      volume: device.volume_percent,
    }));
  }

  /**
   * Hand an exact order to the user's player.
   * Shuffle must be off first or Spotify will re-shuffle the URIs.
   */
  async function playUris(userId, deviceId, uris) {
    const query = deviceId ? `?device_id=${encodeURIComponent(deviceId)}` : '';
    await api(userId, `/me/player/shuffle?state=false${deviceId ? `&device_id=${encodeURIComponent(deviceId)}` : ''}`, {
      method: 'PUT',
      tolerate: [404],
    });
    await api(userId, `/me/player/play${query}`, {
      method: 'PUT',
      body: { uris: uris.slice(0, 100) },
    });
    return { queued: Math.min(uris.length, 100), truncated: uris.length > 100 };
  }

  async function recentlyPlayed(userId, limit = 50) {
    const page = await api(userId, `/me/player/recently-played?limit=${Math.min(limit, 50)}`);
    return (page?.items || [])
      .map((item) => {
        const mapped = mapTrack(item);
        if (!mapped) return null;
        return { ...mapped, playedAt: item.played_at };
      })
      .filter(Boolean);
  }

  async function currentlyPlaying(userId) {
    return api(userId, '/me/player/currently-playing', { tolerate: [204, 404] });
  }

  /** Pull the whole library into local tables (metadata only, 30-day retention). */
  async function syncLibrary(userId) {
    const lists = await playlists(userId);
    const stamp = new Date().toISOString();
    let trackTotal = 0;

    for (const list of lists) {
      let tracks = [];
      try {
        tracks = await playlistTracks(userId, list.providerId);
      } catch (error) {
        if (error.status === 403) continue; // someone else's private playlist
        throw error;
      }

      const playlistRowId = `spotify:playlist:${list.providerId}`;
      run(
        db,
        `INSERT INTO playlists (id, user_id, provider, provider_id, name, description, track_count, image_url, snapshot_id, synced_at)
         VALUES (?, ?, 'spotify', ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           description = excluded.description,
           track_count = excluded.track_count,
           image_url = excluded.image_url,
           snapshot_id = excluded.snapshot_id,
           synced_at = excluded.synced_at`,
        playlistRowId,
        userId,
        list.providerId,
        list.name,
        list.description,
        list.trackCount || tracks.length,
        list.imageUrl,
        list.snapshotId,
        stamp,
      );

      let genres = new Map();
      try {
        genres = await artistGenres(userId, tracks.map((track) => track.artistId));
      } catch {
        /* genres are optional; the genre filter degrades gracefully */
      }

      run(db, 'DELETE FROM playlist_tracks WHERE playlist_id = ?', playlistRowId);

      tracks.forEach((track, index) => {
        run(
          db,
          `INSERT INTO tracks (id, provider, provider_id, uri, name, artist, artist_id, album, duration_ms, image_url, genres, meta_updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             uri = excluded.uri,
             name = excluded.name,
             artist = excluded.artist,
             artist_id = excluded.artist_id,
             album = excluded.album,
             duration_ms = excluded.duration_ms,
             image_url = excluded.image_url,
             genres = COALESCE(NULLIF(excluded.genres, ''), tracks.genres),
             meta_updated_at = excluded.meta_updated_at`,
          track.id,
          track.provider,
          track.providerId,
          track.uri,
          track.name,
          track.artist,
          track.artistId,
          track.album,
          track.durationMs,
          track.imageUrl,
          genres.get(track.artistId) || null,
          stamp,
        );
        run(
          db,
          `INSERT OR REPLACE INTO playlist_tracks (playlist_id, track_id, position, added_at)
           VALUES (?, ?, ?, ?)`,
          playlistRowId,
          track.id,
          index,
          stamp,
        );
      });
      trackTotal += tracks.length;
    }

    return { playlists: lists.length, tracks: trackTotal };
  }

  /** Read /me with a token that is about to be stored under a new account. */
  async function profileWithToken(accessToken) {
    const response = await fetchImpl(`${API}/me`, {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      throw new HttpError(503, 'spotify_error', `Spotify rejected the new token (${response.status}).`);
    }
    return response.json();
  }

  return {
    hasToken,
    profileWithToken,
    saveTokens,
    dropTokens,
    accessToken,
    api,
    me,
    playlists,
    playlistTracks,
    artistGenres,
    devices,
    playUris,
    recentlyPlayed,
    currentlyPlaying,
    syncLibrary,
    savePlaylistOrder,
    allTracksForUser: (userId) =>
      all(db, 'SELECT * FROM tracks WHERE id IN (SELECT track_id FROM playlist_tracks pt JOIN playlists p ON p.id = pt.playlist_id WHERE p.user_id = ?)', userId),
  };
}
