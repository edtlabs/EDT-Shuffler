/**
 * Configuration is read from .env / .env.local (never committed) with process.env
 * taking precedence, which is what you want for systemd/docker/Paas deployments.
 *
 * Nothing here is allowed to hard-fail on a missing optional integration: the app
 * must boot with zero secrets so the shuffle engine and UI stay testable.
 */
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

/** Parse a dotenv file without pulling in a dependency. */
export function parseEnv(text) {
  const out = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq < 1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

export function loadEnv(dir = ROOT) {
  const merged = {};
  for (const name of ['.env', '.env.local']) {
    const path = join(dir, name);
    if (existsSync(path)) Object.assign(merged, parseEnv(readFileSync(path, 'utf8')));
  }
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value === 'string') merged[key] = value;
  }
  return merged;
}

/**
 * The app secret signs nothing secret by itself, but losing it invalidates every
 * stored OAuth token and session. Persist one locally with 0600 perms so local
 * runs survive a restart; production should set APP_SECRET explicitly.
 */
function resolveSecret(dir, env) {
  if (env.APP_SECRET && env.APP_SECRET.length >= 16) return env.APP_SECRET;
  const path = join(dir, '.app-secret');
  if (existsSync(path)) {
    const existing = readFileSync(path, 'utf8').trim();
    if (existing.length >= 16) return existing;
  }
  const generated = randomBytes(32).toString('hex');
  writeFileSync(path, `${generated}\n`, { mode: 0o600 });
  return generated;
}

export function createConfig(env = loadEnv(), dir = ROOT) {
  // Some sandboxes export PORT=0 to mean "assign an ephemeral port", and Node
  // happily binds one — while every health check and OAuth callback still points
  // at 8787. Honour an explicit 0 (useful in tests) but never let a garbage value
  // become NaN, which Node silently treats as 0 as well.
  const rawPort = String(env.PORT ?? '').trim();
  const parsedPort = rawPort === '' ? 8787 : Number(rawPort);
  const port = Number.isInteger(parsedPort) && parsedPort >= 0 && parsedPort <= 65535 ? parsedPort : 8787;
  if (port !== parsedPort) console.warn(`[config] ignoring invalid PORT=${JSON.stringify(rawPort)}, using 8787`);
  const host = env.HOST || '127.0.0.1';
  const publicUrl = (env.PUBLIC_URL || `http://localhost:${port}`).replace(/\/+$/, '');

  const googleId = env.GOOGLE_CLIENT_ID || '';
  const googleSecret = env.GOOGLE_CLIENT_SECRET || '';
  const spotifyId = env.SPOTIFY_CLIENT_ID || '';
  const spotifySecret = env.SPOTIFY_CLIENT_SECRET || '';

  // Demo mode is "no OAuth is configured, or it was asked for". It seeds a local
  // library and simulates playback so the real engine and UI can be exercised.
  const demoEnv = String(env.DEMO_MODE ?? '').toLowerCase();
  // Spotify is the account, so its credentials are the only ones required.
  const demoMode = demoEnv === '1' || demoEnv === 'true' || !spotifyId;

  return {
    dir,
    port,
    host,
    publicUrl,
    // Path the app is mounted under behind a proxy (e.g. /shuffler); empty at the root.
    basePath: new URL(publicUrl).pathname.replace(/\/+$/, ''),
    // Behind a local reverse proxy (Caddy) every socket is 127.0.0.1. When set,
    // the client IP comes from CF-Connecting-IP / X-Forwarded-For, but only for
    // requests that arrive from loopback, so a remote client cannot spoof it.
    trustProxy: String(env.TRUST_PROXY || '').toLowerCase() === '1' || String(env.TRUST_PROXY || '').toLowerCase() === 'true',
    secret: resolveSecret(dir, env),
    dbPath: env.DATABASE_PATH || join(dir, 'data', 'edt-shuffler.db'),
    demoMode,
    demoExplicit: demoEnv === '1' || demoEnv === 'true',
    google: {
      clientId: googleId,
      clientSecret: googleSecret,
      redirectUri: env.GOOGLE_REDIRECT_URI || `${publicUrl}/auth/google/callback`,
    },
    spotify: {
      clientId: spotifyId,
      clientSecret: spotifySecret,
      redirectUri: env.SPOTIFY_REDIRECT_URI || `${publicUrl}/auth/spotify/callback`,
      scopes: [
        'user-read-private',
        'user-read-email',
        'playlist-read-private',
        'playlist-read-collaborative',
        'playlist-modify-private',
        'playlist-modify-public',
        'user-read-playback-state',
        'user-modify-playback-state',
        'user-read-currently-playing',
        'user-read-recently-played',
        'user-top-read',
      ],
    },
    stripe: {
      secretKey: env.STRIPE_SECRET_KEY || '',
      priceId: env.STRIPE_PRICE_ID || '',
      webhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
      // $1.00/mo. Documented in docs/CAPACITY.md: the card fee dominates at this price.
      amountCents: Number(env.PRICE_CENTS || 100),
      currency: (env.PRICE_CURRENCY || 'usd').toLowerCase(),
    },
    allowDevBilling: String(env.ALLOW_DEV_BILLING || '').toLowerCase() === '1' || demoMode,
    mail: {
      transport: env.MAIL_TRANSPORT || 'console',
      from: env.MAIL_FROM || 'EDT-Shuffler <no-reply@localhost>',
      apiKey: env.MAIL_API_KEY || '',
      endpoint: env.MAIL_ENDPOINT || '',
    },
    // BPM is the one thing Spotify no longer gives new apps. Default is the
    // offline path: manual/CSV BPM tags. See docs/PLATFORM-CONSTRAINTS.md.
    bpmProvider: env.BPM_PROVIDER || 'manual',
    reccoEnabled: (env.BPM_PROVIDER || 'manual') === 'reccobeats',
    jobsEnabled: String(env.RUN_JOBS ?? '1') !== '0',
    logLevel: env.LOG_LEVEL || 'info',
    partyGraceDays: Number(env.PARTY_GRACE_DAYS || 3),
    partyUnlockHours: Number(env.PARTY_UNLOCK_HOURS || 4),
    ads: {
      partyUnit: env.PARTY_AD_UNIT || '',
      adsenseClient: env.ADSENSE_CLIENT || '',
    },
    reminderLeadDays: Number(env.REMINDER_LEAD_DAYS || 3),
  };
}

export const config = createConfig();
