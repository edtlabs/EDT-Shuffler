/**
 * HTTP API surface. Handlers are pure-ish: they receive a context and return
 * {status, body, headers} or {redirect}, and the server does the writing. That
 * keeps the routing testable without opening a socket.
 */
import { createHash } from 'node:crypto';
import {
  all,
  one,
  run,
  trackStats,
  playlistTracks,
  recordPlay,
  transaction,
} from './db.mjs';
import { buildQueue, MODE_INFO, MODES } from './shuffle/engine.mjs';
import { buildPartySet, BPM_MIN, BPM_MAX, PARTY_GENRES } from './shuffle/party.mjs';
import { resolveBpms, applyBpm, importBpmRows, bpmCoverage } from './bpm/resolver.mjs';
import {
  createCheckoutSession,
  createPortalSession,
  handleStripeEvent,
  verifyStripeSignature,
  feeBreakdown,
} from './billing/stripe.mjs';
import { createState, consumeState, createPkcePair, authorizeUrl, exchangeCode, googleProfile } from './auth/oauth.mjs';
import { createSession, destroySession } from './auth/session.mjs';
import { upsertSpotifyUser } from './auth/accounts.mjs';
import { randomId, hashIp, safeEqual } from './crypto.mjs';
import { HttpError, badRequest, unauthorized, notFound, conflict, forbidden } from './errors.mjs';
import { partyAccess, startUnlock, redeemUnlock } from './party/unlock.mjs';
import { parseCsv } from './csv.mjs';

export { parseCsv };

const MAX_URIS = 100;

function publicUser(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    avatarUrl: user.avatar_url,
    plan: user.plan,
    planStatus: user.plan_status,
    periodEnd: user.plan_period_end,
    cancelAtPeriodEnd: Boolean(user.cancel_at_period_end),
  };
}

export function createRouter({ db, config, keys, spotify, mailer }) {
  const routes = [];

  const add = (method, pattern, handler, opts = {}) => {
    routes.push({ method, pattern: pattern.split('/').filter(Boolean), handler, opts });
  };

  function match(method, pathname) {
    const parts = pathname.split('/').filter(Boolean);
    for (const route of routes) {
      if (route.method !== method) continue;
      if (route.pattern.length !== parts.length) continue;
      const params = {};
      let ok = true;
      for (let i = 0; i < route.pattern.length; i++) {
        const segment = route.pattern[i];
        if (segment.startsWith(':')) {
          try {
            params[segment.slice(1)] = decodeURIComponent(parts[i]);
          } catch {
            throw badRequest('Malformed path.', 'bad_path');
          }
        }
        else if (segment !== parts[i]) {
          ok = false;
          break;
        }
      }
      if (ok) return { route, params };
    }
    return null;
  }

  // Per-route limits (opts.limit). Keyed by user when signed in, else by IP.
  const routeBuckets = new Map();
  function allowRoute(key, max, windowMs, now) {
    const entry = routeBuckets.get(key);
    if (!entry || entry.reset <= now) {
      routeBuckets.set(key, { count: 1, reset: now + windowMs });
      if (routeBuckets.size > 50_000) {
        for (const [k, v] of routeBuckets) if (v.reset <= now) routeBuckets.delete(k);
      }
      return true;
    }
    if (entry.count >= max) return false;
    entry.count += 1;
    return true;
  }

  const sessionCookiePath = config.basePath || '/';
  const OAUTH_COOKIE = 'fq_oauth';
  const oauthCookie = (value, maxAge) => ({
    name: OAUTH_COOKIE,
    value,
    options: {
      httpOnly: true,
      sameSite: 'Lax',
      secure: config.publicUrl.startsWith('https://'),
      path: `${config.basePath}/auth/`,
      maxAge,
    },
  });
  /** The state must come back to the same browser that started the flow (login CSRF / forced linking). */
  function stateMatchesBrowser(ctx, state) {
    const header = String(ctx.req.headers.cookie || '');
    const pair = header.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${OAUTH_COOKIE}=`));
    const value = pair ? pair.slice(OAUTH_COOKIE.length + 1) : '';
    return Boolean(state) && value.length > 0 && safeEqual(value, state);
  }

  async function handle(ctx) {
    const found = match(ctx.req.method, ctx.url.pathname);
    if (!found) {
      if (ctx.url.pathname.startsWith('/api/') || ctx.url.pathname.startsWith('/auth/')) {
        throw notFound('No such endpoint.');
      }
      return { status: 404, body: { error: { code: 'not_found', message: 'Not found' } } };
    }
    ctx.params = found.params;
    if (found.route.opts.auth && !ctx.user) throw unauthorized();
    const limit = found.route.opts.limit;
    if (limit) {
      const who = ctx.user ? `u:${ctx.user.id}` : `ip:${ctx.ip}`;
      if (!allowRoute(`${limit.bucket}:${who}`, limit.max, limit.windowMs, ctx.now)) {
        throw new HttpError(429, 'rate_limited', 'Too many requests. Slow down.');
      }
    }
    return found.route.handler(ctx);
  }

  // ---------- session / identity ----------

  add('GET', '/api/health', () => ({
    status: 200,
    body: {
      ok: true,
      demo: config.demoMode,
      uptimeSeconds: Math.round(process.uptime()),
      bpmProvider: config.bpmProvider,
    },
  }));

  add('GET', '/api/session', (ctx) => ({
    status: 200,
    headers: { 'cache-control': 'no-store' },
    body: {
      demo: config.demoMode,
      googleEnabled: Boolean(config.google.clientId),
      user: publicUser(ctx.user),
      spotifyLinked: ctx.user ? spotify.hasToken(ctx.user.id) : false,
      party: partyAccess(ctx.user, ctx.now, config.partyGraceDays),
      modes: MODE_INFO,
      modeOrder: MODES,
      genres: PARTY_GENRES,
      ads: { enabled: Boolean(config.ads.partyUnit), unlockHours: config.partyUnlockHours },
      bpmRange: { min: BPM_MIN, max: BPM_MAX },
      billingConfigured: Boolean(config.stripe.secretKey && config.stripe.priceId),
      bpmProvider: config.bpmProvider,
    },
  }));

  add('GET', '/auth/google/start', (ctx) => {
    if (!config.google.clientId) throw conflict('Google sign-in is not configured on this server.', 'google_disabled');
    if (config.demoMode) throw conflict('Demo mode is on, so Google sign-in is off.', 'demo_mode');
    const { verifier, challenge } = createPkcePair();
    const state = createState(db, { provider: 'google', verifier, now: ctx.now });
    return { redirect: authorizeUrl('google', { config, state, challenge }), cookies: [oauthCookie(state, 600)] };
  });

  add('GET', '/auth/google/callback', async (ctx) => {
    if (config.demoMode) throw conflict('Demo mode is on, so Google sign-in is off.', 'demo_mode');
    const code = ctx.url.searchParams.get('code');
    const state = ctx.url.searchParams.get('state');
    if (!code) throw badRequest('Google returned no code.', 'oauth_no_code');
    if (!stateMatchesBrowser(ctx, state)) throw badRequest('That sign-in was started in another browser. Try again.', 'oauth_bad_state');
    const stored = consumeState(db, state, 'google', ctx.now);
    if (!stored) throw badRequest('That sign-in link expired. Try again.', 'oauth_bad_state');

    const tokens = await exchangeCode('google', {
      config,
      code,
      verifier: stored.verifier,
    });
    const profile = await googleProfile(tokens, {});

    let user = one(db, 'SELECT * FROM users WHERE google_sub = ?', profile.sub);
    if (!user) {
      const byEmail = one(db, 'SELECT * FROM users WHERE email = ?', profile.email);
      if (byEmail && !byEmail.google_sub) {
        run(
          db,
          'UPDATE users SET google_sub = ?, name = COALESCE(?, name), avatar_url = COALESCE(?, avatar_url), updated_at = ? WHERE id = ?',
          profile.sub,
          profile.name || null,
          profile.picture || null,
          new Date(ctx.now).toISOString(),
          byEmail.id,
        );
        user = one(db, 'SELECT * FROM users WHERE id = ?', byEmail.id);
      } else if (byEmail) {
        throw conflict('That email is already linked to another sign-in.', 'email_in_use');
      } else {
        const id = randomId(16);
        run(
          db,
          `INSERT INTO users (id, google_sub, email, name, avatar_url, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          id,
          profile.sub,
          profile.email,
          profile.name || null,
          profile.picture || null,
          new Date(ctx.now).toISOString(),
          new Date(ctx.now).toISOString(),
        );
        user = one(db, 'SELECT * FROM users WHERE id = ?', id);
      }
    }

    const session = createSession(db, {
      userId: user.id,
      ipHash: hashIp(keys, ctx.ip),
      userAgent: ctx.req.headers['user-agent'],
      now: ctx.now,
    });
    return {
      redirect: `${config.basePath}/`,
      cookies: [
        {
          name: 'fq_session',
          value: session.id,
          options: {
            httpOnly: true,
            sameSite: 'Lax',
            secure: config.publicUrl.startsWith('https://'),
            path: sessionCookiePath,
            expires: session.expiresAt,
          },
        },
        oauthCookie('', 0),
      ],
    };
  });

  // Spotify is the account: this route signs in when there is no session and
  // links Spotify when there is one. No Google step in between.

  add('GET', '/auth/spotify/start', (ctx) => {
    if (!config.spotify.clientId) throw conflict('Spotify is not configured on this server.', 'spotify_disabled');
    const { verifier, challenge } = createPkcePair();
    const state = createState(db, { provider: 'spotify', userId: ctx.user?.id ?? null, verifier, now: ctx.now });
    return { redirect: authorizeUrl('spotify', { config, state, challenge }), cookies: [oauthCookie(state, 600)] };
  });

  add('GET', '/auth/spotify/callback', async (ctx) => {
    const code = ctx.url.searchParams.get('code');
    const state = ctx.url.searchParams.get('state');
    const error = ctx.url.searchParams.get('error');
    if (error) return { redirect: `${config.basePath}/?spotify=denied` };
    if (!code) throw badRequest('Spotify returned no code.', 'oauth_no_code');
    if (!stateMatchesBrowser(ctx, state)) throw badRequest('That Spotify sign-in was started in another browser. Try again.', 'oauth_bad_state');
    const stored = consumeState(db, state, 'spotify', ctx.now);
    if (!stored) throw badRequest('That Spotify sign-in expired. Try again.', 'oauth_bad_state');

    const tokens = await exchangeCode('spotify', { config, code, verifier: stored.verifier });
    const profile = await spotify.profileWithToken(tokens.access_token);
    const user = upsertSpotifyUser(
      db,
      {
        id: profile.id,
        email: profile.email,
        name: profile.display_name || profile.id,
        avatarUrl: profile.images?.[0]?.url || null,
      },
      { linkUserId: stored.user_id, now: ctx.now },
    );

    spotify.saveTokens(user.id, tokens, tokens.scope || config.spotify.scopes.join(' '));
    try {
      await spotify.syncLibrary(user.id);
    } catch {
      // The account is in; a failed sync can be retried from the rail.
    }

    const session = createSession(db, {
      userId: user.id,
      ipHash: hashIp(keys, ctx.ip),
      userAgent: ctx.req.headers['user-agent'],
      now: ctx.now,
    });
    return {
      redirect: `${config.basePath}/`,
      cookies: [
        {
          name: 'fq_session',
          value: session.id,
          options: {
            httpOnly: true,
            sameSite: 'Lax',
            secure: config.publicUrl.startsWith('https://'),
            path: sessionCookiePath,
            expires: session.expiresAt,
          },
        },
        oauthCookie('', 0),
      ],
    };
  });

  add('POST', '/auth/logout', (ctx) => {
    destroySession(db, ctx.sessionId);
    return {
      status: 200,
      body: { ok: true },
      cookies: [
        { name: 'fq_session', value: '', options: { httpOnly: true, path: sessionCookiePath, maxAge: 0 } },
        // also clear a cookie set by an older build at the domain root
        { name: 'fq_session', value: '', options: { httpOnly: true, path: '/', maxAge: 0 } },
      ],
    };
  });

  // ---------- library ----------

  add('GET', '/api/playlists', (ctx) => {
    const rows = all(
      db,
      `SELECT p.id, p.name, p.description, p.track_count, p.image_url, p.provider, p.synced_at,
              COUNT(pt.track_id) AS track_rows,
              SUM(CASE WHEN t.bpm IS NOT NULL THEN 1 ELSE 0 END) AS with_bpm
         FROM playlists p
         LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
         LEFT JOIN tracks t ON t.id = pt.track_id
        WHERE p.user_id = ?
        GROUP BY p.id
        ORDER BY p.synced_at DESC, p.name ASC`,
      ctx.user.id,
    );
    return {
      status: 200,
      body: {
        playlists: rows.map((row) => ({
          id: row.id,
          name: row.name,
          description: row.description,
          provider: row.provider,
          trackCount: Number(row.track_rows ?? row.track_count) || 0,
          imageUrl: row.image_url,
          bpmKnown: Number(row.with_bpm) || 0,
          syncedAt: row.synced_at,
          playable: row.provider === 'spotify' || row.provider === 'demo',
        })),
      },
    };
  });

  add('POST', '/api/playlists/sync', async (ctx) => {
    if (config.demoMode) return { status: 200, body: { skipped: true, reason: 'demo' } };
    if (!spotify.hasToken(ctx.user.id)) throw conflict('Connect Spotify first.', 'spotify_not_linked');
    const result = await spotify.syncLibrary(ctx.user.id);
    return { status: 200, body: result };
  }, { auth: true, limit: { bucket: 'sync', max: 6, windowMs: 60_000 } });

  function ownPlaylist(userId, playlistId) {
    const playlist = one(db, 'SELECT * FROM playlists WHERE id = ? AND user_id = ?', playlistId, userId);
    if (!playlist) throw notFound('That playlist is not in your library.', 'playlist_not_found');
    return playlist;
  }

  function recentTrackIds(userId) {
    return all(
      db,
      `SELECT track_id FROM play_events WHERE user_id = ? ORDER BY played_at DESC LIMIT 6`,
      userId,
    ).map((row) => row.track_id);
  }

  add('GET', '/api/playlists/:id/tracks', (ctx) => {
    const playlist = ownPlaylist(ctx.user.id, ctx.params.id);
    const tracks = playlistTracks(db, playlist.id);
    const stats = trackStats(db, ctx.user.id, ctx.now);
    return {
      status: 200,
      body: {
        playlist: { id: playlist.id, name: playlist.name },
        tracks: tracks.map((track) => ({
          ...track,
          plays: stats.get(track.id)?.plays ?? 0,
          lastPlayedAt: stats.get(track.id)?.lastPlayedAt ?? null,
        })),
      },
    };
  }, { auth: true });

  // ---------- shuffle ----------

  add('POST', '/api/queue/preview', async (ctx) => {
    const body = ctx.body?.json || {};
    const playlist = ownPlaylist(ctx.user.id, body.playlistId);
    const mode = String(body.mode || 'fair');
    if (!MODES.includes(mode)) throw badRequest(`Unknown mode ${mode}`, 'bad_mode');

    const tracks = playlistTracks(db, playlist.id);
    const windowSize = Math.min(Math.max(2 * tracks.length, 12), 400);
    const stats = trackStats(db, ctx.user.id, ctx.now, windowSize);
    const queue = buildQueue({
      tracks,
      stats,
      mode,
      seed: body.seed ? String(body.seed) : undefined,
      now: ctx.now,
      artistGap: Number(body.artistGap ?? 3),
      recentTrackIds: recentTrackIds(ctx.user.id),
      windowSize,
    });

    return {
      status: 200,
      body: {
        mode,
        playlist: { id: playlist.id, name: playlist.name },
        items: queue.items,
        warnings: queue.warnings,
        seed: queue.seed,
        playable: playlist.provider === 'spotify' || playlist.provider === 'demo',
      },
    };
  }, { auth: true, limit: { bucket: 'preview', max: 40, windowMs: 60_000 } });

  add('POST', '/api/party/preview', async (ctx) => {
    const body = ctx.body?.json || {};
    const playlist = ownPlaylist(ctx.user.id, body.playlistId);
    const result = await buildPartyFor({ ctx, playlist, body });
    return {
      status: 200,
      body: {
        ...result,
        playlist: { id: playlist.id, name: playlist.name },
        party: partyAccess(ctx.user, ctx.now, config.partyGraceDays),
        playable: playlist.provider === 'spotify' || playlist.provider === 'demo',
      },
    };
  }, { auth: true, limit: { bucket: 'party', max: 30, windowMs: 60_000 } });

  async function buildPartyFor({ ctx, playlist, body }) {
    const tracks = playlistTracks(db, playlist.id);
    const resolved = await resolveBpms(db, tracks, { provider: config.bpmProvider, now: ctx.now });
    const withBpm = applyBpm(tracks, resolved.bpmById);
    const set = buildPartySet({
      tracks: withBpm,
      targetBpm: Number(body.bpm ?? 120),
      tolerance: Number(body.tolerance ?? 4),
      genres: Array.isArray(body.genres) ? body.genres.slice(0, 6) : [],
      minutes: Number(body.minutes ?? 60),
      curve: ['steady', 'ramp', 'peak'].includes(body.curve) ? body.curve : 'steady',
      artistGap: Number(body.artistGap ?? 3),
      seed: body.seed ? String(body.seed) : undefined,
      now: ctx.now,
    });
    return {
      ...set,
      warnings: [...resolved.warnings, ...set.warnings],
      bpmCoverage: resolved.coverage,
    };
  }

  async function handOff({ ctx, queue, playlist, mode, params }) {
    // Demo tracks have no URIs on purpose (nothing here talks to Spotify), so the
    // simulation branch must be reachable before the URI check.
    const simulated = config.demoMode || playlist.provider === 'demo';
    const uris = queue.items.map((item) => item.track.uri).filter(Boolean);

    if (!simulated && uris.length === 0) {
      throw conflict('None of these tracks can be played from here.', 'no_playable_tracks');
    }

    run(
      db,
      `INSERT INTO queue_runs (id, user_id, playlist_id, mode, params, track_ids, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      randomId(12),
      ctx.user.id,
      playlist.id,
      mode,
      JSON.stringify(params || {}).slice(0, 2000),
      JSON.stringify(queue.items.map((item) => item.track.id)).slice(0, 20000),
      new Date(ctx.now).toISOString(),
    );

    if (simulated) {
      return {
        simulated: true,
        queued: Math.min(queue.items.length, MAX_URIS),
        deviceId: ctx.body?.json?.deviceId || null,
      };
    }

    const result = await spotify.playUris(ctx.user.id, ctx.body?.json?.deviceId || null, uris);
    return { simulated: false, ...result };
  }

  add('POST', '/api/queue/apply', async (ctx) => {
    const body = ctx.body?.json || {};
    const playlist = ownPlaylist(ctx.user.id, body.playlistId);
    const mode = String(body.mode || 'fair');
    if (!MODES.includes(mode)) throw badRequest(`Unknown mode ${mode}`, 'bad_mode');

    // Recompute server-side: the client never dictates the order we hand to Spotify.
    const tracks = playlistTracks(db, playlist.id);
    const windowSize = Math.min(Math.max(2 * tracks.length, 12), 400);
    const queue = buildQueue({
      tracks,
      stats: trackStats(db, ctx.user.id, ctx.now, windowSize),
      mode,
      seed: body.seed ? String(body.seed) : undefined,
      now: ctx.now,
      artistGap: Number(body.artistGap ?? 3),
      recentTrackIds: recentTrackIds(ctx.user.id),
      windowSize,
    });

    const result = await handOff({ ctx, queue, playlist, mode, params: { artistGap: body.artistGap } });
    return { status: 200, body: { ...result, mode, count: queue.items.length } };
  }, { auth: true, limit: { bucket: 'apply', max: 30, windowMs: 60_000 } });

  // Save the order on screen back to the same Spotify playlist. The client sends
  // the track ids in order; it must be exactly this playlist's songs, reordered.
  add('POST', '/api/playlists/save-order', async (ctx) => {
    const body = ctx.body?.json || {};
    const playlist = ownPlaylist(ctx.user.id, body.playlistId);
    if (playlist.provider !== 'spotify') throw conflict('Only Spotify playlists can be saved.', 'not_spotify');
    const order = Array.isArray(body.trackIds) ? body.trackIds.map(String) : [];
    const tracks = playlistTracks(db, playlist.id);
    const byId = new Map(tracks.map((track) => [track.id, track]));
    const unique = new Set(order);
    if (order.length === 0 || unique.size !== order.length || order.length !== tracks.length || order.some((id) => !byId.has(id))) {
      throw conflict('That order no longer matches this playlist. Press Reshuffle and try again.', 'order_mismatch');
    }
    const uris = order.map((id) => byId.get(id).uri).filter(Boolean);
    if (uris.length !== order.length) throw conflict('Some songs in this playlist cannot be saved from here.', 'no_uri');
    const result = await spotify.savePlaylistOrder(ctx.user.id, playlist.provider_id, uris);
    return { status: 200, body: result };
  }, { auth: true, limit: { bucket: 'save-order', max: 10, windowMs: 60_000 } });

  add('POST', '/api/party/apply', async (ctx) => {
    const entitlement = partyAccess(ctx.user, ctx.now, config.partyGraceDays);
    if (!entitlement.allowed) {
      throw new HttpError(402, 'party_locked', 'Party mode is part of the Party plan.', {
        reason: entitlement.reason,
        periodEnd: entitlement.periodEnd || null,
      });
    }
    const body = ctx.body?.json || {};
    const playlist = ownPlaylist(ctx.user.id, body.playlistId);
    const set = await buildPartyFor({ ctx, playlist, body });
    if (set.items.length === 0) throw conflict('That set came out empty. Widen the tempo or pick another list.', 'empty_set');

    const result = await handOff({
      ctx,
      queue: set,
      playlist,
      mode: 'party',
      params: { bpm: body.bpm, genres: body.genres, minutes: body.minutes, curve: body.curve },
    });
    return { status: 200, body: { ...result, mode: 'party', count: set.items.length, params: set.params } };
  }, { auth: true, limit: { bucket: 'partyapply', max: 20, windowMs: 60_000 } });

  // ---------- rewarded video (Party) ----------

  add('POST', '/api/party/unlock/start', (ctx) => {
    if (partyAccess(ctx.user, ctx.now, config.partyGraceDays).allowed) {
      throw conflict('Party is already available on this account.', 'already_entitled');
    }
    const nonce = startUnlock(db, ctx.user.id, ctx.now);
    return {
      status: 200,
      body: {
        nonce,
        minSeconds: config.demoMode ? 0 : 15,
        unlockHours: config.partyUnlockHours,
        adUnit: config.ads.partyUnit || null,
      },
    };
  }, { auth: true, limit: { bucket: 'unlockstart', max: 12, windowMs: 3_600_000 } });

  add('POST', '/api/party/unlock/complete', (ctx) => {
    const body = ctx.body?.json || {};
    const { until, user } = redeemUnlock(db, {
      user: ctx.user,
      nonce: body.nonce,
      now: ctx.now,
      hours: config.partyUnlockHours,
      minSeconds: config.demoMode ? 0 : 15,
    });
    return {
      status: 200,
      body: { ok: true, until, party: partyAccess(user, ctx.now, config.partyGraceDays) },
    };
  }, { auth: true, limit: { bucket: 'unlockcomplete', max: 12, windowMs: 3_600_000 } });

  // ---------- playback telemetry ----------

  add('POST', '/api/telemetry/play', (ctx) => {
    const body = ctx.body?.json || {};
    const track = one(db, 'SELECT id FROM tracks WHERE id = ?', String(body.trackId || ''));
    if (!track) throw badRequest('Unknown track.', 'unknown_track');
    const claimed = body.playedAt ? Date.parse(body.playedAt) : ctx.now;
    // Bad or future timestamps would crash the insert or skew the fairness window.
    const playedAt = Number.isFinite(claimed) && claimed <= ctx.now && claimed > ctx.now - 365 * 864e5 ? claimed : ctx.now;
    const playlistId = body.playlistId
      ? one(db, 'SELECT id FROM playlists WHERE id = ? AND user_id = ?', String(body.playlistId), ctx.user.id)?.id || null
      : null;
    recordPlay(db, {
      userId: ctx.user.id,
      trackId: track.id,
      playlistId,
      playedAt,
      msPlayed: Number(body.msPlayed || 0),
      completed: Boolean(body.completed),
      skipped: Boolean(body.skipped),
      source: 'player',
    });
    return { status: 200, body: { ok: true } };
  }, { auth: true, limit: { bucket: 'telemetry', max: 240, windowMs: 60_000 } });

  add('POST', '/api/telemetry/import-recent', async (ctx) => {
    if (config.demoMode) return { status: 200, body: { imported: 0, scanned: 0, demo: true } };
    if (!spotify.hasToken(ctx.user.id)) throw conflict('Connect Spotify first.', 'spotify_not_linked');
    const recent = await spotify.recentlyPlayed(ctx.user.id, 50);
    let imported = 0;
    for (const item of recent) {
      run(
        db,
        `INSERT INTO tracks (id, provider, provider_id, uri, name, artist, artist_id, album, duration_ms, image_url, meta_updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, meta_updated_at = excluded.meta_updated_at`,
        item.id,
        item.provider,
        item.providerId,
        item.uri,
        item.name,
        item.artist,
        item.artistId,
        item.album,
        item.durationMs,
        item.imageUrl,
        new Date(ctx.now).toISOString(),
      );
      const result = recordPlay(db, {
        userId: ctx.user.id,
        trackId: item.id,
        playedAt: Date.parse(item.playedAt),
        completed: true,
        source: 'spotify-recent',
        dedupeKey: `${ctx.user.id}:${item.id}:${item.playedAt}`,
      });
      if (Number(result.changes || 0) > 0) imported++;
    }
    return { status: 200, body: { imported, scanned: recent.length } };
  }, { auth: true, limit: { bucket: 'import-recent', max: 6, windowMs: 300_000 } });

  add('GET', '/api/devices', async (ctx) => {
    if (config.demoMode) {
      return {
        status: 200,
        body: {
          devices: [
            { id: 'demo-laptop', name: 'Demo laptop', type: 'Computer', isActive: true, volume: 70 },
            { id: 'demo-speaker', name: 'Kitchen speaker', type: 'Speaker', isActive: false, volume: 40 },
          ],
          demo: true,
        },
      };
    }
    if (!spotify.hasToken(ctx.user.id)) return { status: 200, body: { devices: [], reason: 'spotify_not_linked' } };
    return { status: 200, body: { devices: await spotify.devices(ctx.user.id) } };
  }, { auth: true });

  // ---------- account / billing ----------

  add('GET', '/api/account', (ctx) => ({
    status: 200,
    headers: { 'cache-control': 'no-store' },
    body: {
      user: publicUser(ctx.user),
      party: partyAccess(ctx.user, ctx.now, config.partyGraceDays),
      billingConfigured: Boolean(config.stripe.secretKey && config.stripe.priceId),
      price: {
        cents: config.stripe.amountCents,
        currency: config.stripe.currency,
        fee: feeBreakdown(config.stripe.amountCents),
      },
      emailPolicy: {
        reminderLeadDays: config.reminderLeadDays,
        kinds: ['expiry'],
      },
    },
  }), { auth: true });

  add('POST', '/api/billing/checkout', async (ctx) => {
    if (config.demoMode) throw conflict('Demo mode has no real billing. Use the demo upgrade button.', 'demo_mode');
    const session = await createCheckoutSession({ config, user: ctx.user });
    return { status: 200, body: session };
  }, { auth: true, limit: { bucket: 'checkout', max: 8, windowMs: 300_000 } });

  add('POST', '/api/billing/portal', async (ctx) => {
    const session = await createPortalSession({ config, user: ctx.user });
    return { status: 200, body: session };
  }, { auth: true, limit: { bucket: 'portal', max: 8, windowMs: 300_000 } });

  /** Demo/self-host testing only; never reachable with Stripe configured. */
  add('POST', '/api/billing/dev-activate', (ctx) => {
    if (!config.allowDevBilling) throw forbidden('Dev billing is disabled.', 'dev_billing_off');
    const body = ctx.body?.json || {};
    const status = body.cancel ? 'canceled' : 'active';
    run(
      db,
      `UPDATE users SET plan = 'party', plan_status = ?, plan_period_end = ?, updated_at = ? WHERE id = ?`,
      status,
      new Date(ctx.now + 30 * 864e5).toISOString(),
      new Date(ctx.now).toISOString(),
      ctx.user.id,
    );
    const user = one(db, 'SELECT * FROM users WHERE id = ?', ctx.user.id);
    return { status: 200, body: { user: publicUser(user), party: partyAccess(user, ctx.now, config.partyGraceDays) } };
  }, { auth: true });

  add('POST', '/billing/webhook', async (ctx) => {
    const signature = ctx.req.headers['stripe-signature'];
    const verdict = verifyStripeSignature({
      payload: ctx.raw,
      header: signature,
      secret: config.stripe.webhookSecret,
      now: ctx.now,
    });
    if (!verdict.ok) {
      throw new HttpError(400, 'bad_signature', `Stripe signature rejected: ${verdict.reason}`);
    }
    let event;
    try {
      event = JSON.parse(ctx.raw);
    } catch {
      throw badRequest('Webhook body is not JSON.', 'bad_json');
    }
    const result = await handleStripeEvent({ db, config, event, now: ctx.now });
    return { status: 200, body: result };
  }, { csrf: false });

  add('POST', '/api/bpm/import', (ctx) => {
    if (config.demoMode) throw conflict('BPM import is off in the shared demo.', 'demo_mode');
    const body = ctx.body?.json || {};
    const owned = new Set(
      all(
        db,
        `SELECT DISTINCT pt.track_id AS id FROM playlist_tracks pt JOIN playlists p ON p.id = pt.playlist_id WHERE p.user_id = ?`,
        ctx.user.id,
      ).map((row) => row.id),
    );
    // BPM tags are shared across accounts, so a user may only tag tracks in their own playlists.
    const rows = parseCsv(String(body.csv || ''))
      .slice(0, 5000)
      .map((row) => row.slice(0, 2))
      .filter((row) => {
        const id = String(row[0] || '').trim();
        return owned.has(id.startsWith('spotify:') ? id : `spotify:${id}`);
      });
    const result = importBpmRows(db, rows, ctx.now);
    return { status: 200, body: result };
  }, { auth: true, limit: { bucket: 'bpmimport', max: 10, windowMs: 300_000 } });

  add('GET', '/api/bpm/coverage/:id', (ctx) => {
    ownPlaylist(ctx.user.id, ctx.params.id);
    return { status: 200, body: bpmCoverage(db, ctx.params.id) };
  }, { auth: true });

  return { handle, routes };
}
