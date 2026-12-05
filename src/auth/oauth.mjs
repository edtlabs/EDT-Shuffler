/**
 * OAuth 2.0 authorization-code + PKCE for Google (identity) and Spotify (library).
 *
 * Google is the account: it proves who the user is and gives us the one email we
 * are allowed to hold. Spotify is a linked data source, not an identity provider.
 */
import { createHash, randomBytes } from 'node:crypto';
import { one, run } from '../db.mjs';
import { HttpError } from '../errors.mjs';

export const PROVIDERS = {
  google: {
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userinfoUrl: 'https://openidconnect.googleapis.com/v1/userinfo',
    scopes: ['openid', 'email', 'profile'],
    pkce: true,
    prompt: 'select_account',
  },
  spotify: {
    authorizeUrl: 'https://accounts.spotify.com/authorize',
    tokenUrl: 'https://accounts.spotify.com/api/token',
    scopes: null, // taken from config
    pkce: true,
    prompt: null,
  },
};

export function createPkcePair() {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function createState(db, { provider, userId = null, verifier, now = Date.now(), ttlMs = 10 * 60_000 }) {
  const state = randomBytes(32).toString('base64url');
  run(
    db,
    `INSERT INTO oauth_states (state, provider, user_id, verifier, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    state,
    provider,
    userId,
    verifier,
    new Date(now).toISOString(),
    new Date(now + ttlMs).toISOString(),
  );
  return state;
}

/** Single-use: the row is deleted whether or not the rest of the flow succeeds. */
export function consumeState(db, state, provider, now = Date.now()) {
  if (!state || typeof state !== 'string') return null;
  const row = one(db, 'SELECT * FROM oauth_states WHERE state = ?', state);
  if (!row) return null;
  run(db, 'DELETE FROM oauth_states WHERE state = ?', state);
  if (row.provider !== provider) return null;
  if (Date.parse(row.expires_at) < now) return null;
  return row;
}

export function purgeStates(db, now = Date.now()) {
  run(db, 'DELETE FROM oauth_states WHERE expires_at < ?', new Date(now).toISOString());
}

export function authorizeUrl(provider, { config, state, challenge }) {
  const meta = PROVIDERS[provider];
  if (!meta) throw new HttpError(500, 'unknown_provider', `No OAuth provider ${provider}`);
  const settings = config[provider];
  const scopes = meta.scopes || settings.scopes;
  const url = new URL(meta.authorizeUrl);
  url.searchParams.set('client_id', settings.clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', settings.redirectUri);
  url.searchParams.set('scope', scopes.join(' '));
  url.searchParams.set('state', state);
  if (meta.pkce) {
    url.searchParams.set('code_challenge_method', 'S256');
    url.searchParams.set('code_challenge', challenge);
  }
  if (meta.prompt) url.searchParams.set('prompt', meta.prompt);
  return url.toString();
}

async function postForm(url, body, headers = {}, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    body: new URLSearchParams(body).toString(),
    signal: AbortSignal.timeout(12_000),
  });
  const text = await response.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text };
  }
  if (!response.ok) {
    const message = payload?.error_description || payload?.error?.message || payload?.error || `HTTP ${response.status}`;
    throw new HttpError(400, 'oauth_exchange_failed', `Sign-in failed: ${message}`);
  }
  return payload;
}

export async function exchangeCode(provider, { config, code, verifier, fetchImpl = fetch }) {
  const meta = PROVIDERS[provider];
  const settings = config[provider];
  if (provider === 'google') {
    return postForm(
      meta.tokenUrl,
      {
        code,
        client_id: settings.clientId,
        client_secret: settings.clientSecret,
        redirect_uri: settings.redirectUri,
        grant_type: 'authorization_code',
        code_verifier: verifier,
      },
      {},
      fetchImpl,
    );
  }
  const basic = Buffer.from(`${settings.clientId}:${settings.clientSecret}`).toString('base64');
  return postForm(
    meta.tokenUrl,
    {
      code,
      redirect_uri: settings.redirectUri,
      grant_type: 'authorization_code',
      code_verifier: verifier,
    },
    { authorization: `Basic ${basic}` },
    fetchImpl,
  );
}

/** Google userinfo over TLS with our own access token, so no JWT verification is needed. */
export async function googleProfile(tokens, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(PROVIDERS.google.userinfoUrl, {
    headers: { authorization: `Bearer ${tokens.access_token}` },
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new HttpError(400, 'google_profile_failed', 'Could not read your Google profile.');
  const profile = await response.json();
  if (!profile?.sub || !profile?.email) {
    throw new HttpError(400, 'google_profile_incomplete', 'Google did not return an email address.');
  }
  if (profile.email_verified === false) {
    throw new HttpError(403, 'email_unverified', 'That Google email is not verified.');
  }
  return profile;
}
