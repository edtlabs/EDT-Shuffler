import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, run } from '../src/db.mjs';
import { deriveKeys, encrypt } from '../src/crypto.mjs';
import { createSpotifyService } from '../src/spotify/client.mjs';

const config = { spotify: { clientId: 'id', clientSecret: 'secret' } };
const keys = deriveKeys('x'.repeat(48));

function setup({ scope, owner = 'me', total, collaborative = false }) {
  const db = openDb(':memory:');
  const now = new Date().toISOString();
  run(db, `INSERT INTO users (id, email, name, created_at, updated_at) VALUES ('u1', 'a@b.c', 'A', ?, ?)`, now, now);
  run(
    db,
    `INSERT INTO oauth_tokens (user_id, provider, access_token, refresh_token, scope, token_type, expires_at, updated_at)
     VALUES ('u1', 'spotify', ?, NULL, ?, 'Bearer', ?, ?)`,
    encrypt(keys, 'tok'),
    scope,
    new Date(Date.now() + 3600e3).toISOString(),
    now,
  );
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const u = new URL(url);
    calls.push({ method: opts.method || 'GET', path: u.pathname, body: opts.body ? JSON.parse(opts.body) : null });
    let body = {};
    if (u.pathname === '/v1/me') body = { id: 'me' };
    else if (u.pathname === '/v1/playlists/p1') body = { owner: { id: owner }, collaborative, name: 'Mix' };
    else if (u.pathname === '/v1/playlists/p1/items' && (opts.method || 'GET') === 'GET') body = { total };
    else body = { snapshot_id: 'snap' };
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { sp: createSpotifyService({ db, config, keys, fetchImpl }), calls };
}

const uris = Array.from({ length: 230 }, (_, i) => `spotify:track:t${i}`);

test('save order replaces the first 100 and appends the rest, in order', async () => {
  const { sp, calls } = setup({ scope: 'playlist-read-private playlist-modify-private', total: 230 });
  const result = await sp.savePlaylistOrder('u1', 'p1', uris);
  assert.equal(result.saved, 230);
  const writes = calls.filter((c) => c.method !== 'GET');
  assert.deepEqual(writes.map((c) => c.method), ['PUT', 'POST', 'POST']);
  assert.deepEqual(writes.flatMap((c) => c.body.uris), uris);
});

test('save order asks for permission when the token cannot edit playlists', async () => {
  const { sp, calls } = setup({ scope: 'playlist-read-private', total: 230 });
  await assert.rejects(sp.savePlaylistOrder('u1', 'p1', uris), { code: 'needs_permission' });
  assert.equal(calls.length, 0);
});

test('save order refuses playlists the user does not own', async () => {
  const { sp, calls } = setup({ scope: 'playlist-modify-public', owner: 'someone', total: 230 });
  await assert.rejects(sp.savePlaylistOrder('u1', 'p1', uris), { code: 'not_your_playlist' });
  assert.equal(calls.filter((c) => c.method !== 'GET').length, 0);
});

test('save order refuses when it would drop items Spotify has', async () => {
  const { sp, calls } = setup({ scope: 'playlist-modify-private', total: 232 });
  await assert.rejects(sp.savePlaylistOrder('u1', 'p1', uris), { code: 'playlist_mismatch' });
  assert.equal(calls.filter((c) => c.method !== 'GET').length, 0);
});
