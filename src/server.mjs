/**
 * Zero-dependency HTTP server: static files, JSON API, OAuth redirects, cookies,
 * CSRF, rate limits and the two in-process background jobs.
 */
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';
import { ROOT, config } from './config.mjs';
import { openDb, one, purgeOldMetadata } from './db.mjs';
import { deriveKeys, hashIp } from './crypto.mjs';
import { createSpotifyService } from './spotify/client.mjs';
import { createMailer } from './mailer.mjs';
import { createRouter } from './routes.mjs';
import { SESSION_COOKIE, sessionUser, purgeExpiredSessions } from './auth/session.mjs';
import { purgeStates } from './auth/oauth.mjs';
import { ensureDemoData } from './demo/seed.mjs';
import { runReminderSweep, expireLapsedSubscriptions } from './jobs/reminders.mjs';
import { HttpError, badRequest } from './errors.mjs';

const PUBLIC_DIR = join(ROOT, 'public');
const MAX_BODY = 2 * 1024 * 1024;
const MAX_JSON_BODY = 512 * 1024;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

const db = openDb(config.dbPath);
const keys = deriveKeys(config.secret);
const spotify = createSpotifyService({ db, config, keys });
const mailer = createMailer(config, { logger: console });
const router = createRouter({ db, config, keys, spotify, mailer });

// Demo mode has no OAuth, so there is no cookie to resolve an identity from.
// Attach the seeded demo account directly; every demo response is labelled.
const demoUserId = config.demoMode ? ensureDemoData(db) : null;

/** Fixed-window limiter. In-memory is correct for one process; see docs/CAPACITY.md. */
const buckets = new Map();
function allow(key, max, windowMs) {
  const now = Date.now();
  const entry = buckets.get(key);
  if (!entry || entry.reset <= now) {
    buckets.set(key, { count: 1, reset: now + windowMs });
    return true;
  }
  if (entry.count >= max) return false;
  entry.count += 1;
  return true;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of buckets) if (entry.reset <= now) buckets.delete(key);
}, 60_000).unref();

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(index + 1).trim());
    } catch {
      /* malformed cookie value: ignore it rather than failing the request */
    }
  }
  return out;
}

function serializeCookie(name, value, options = {}) {
  const bits = [`${name}=${encodeURIComponent(value)}`];
  if (options.maxAge != null) bits.push(`Max-Age=${Math.floor(options.maxAge)}`);
  if (options.expires) bits.push(`Expires=${new Date(options.expires).toUTCString()}`);
  bits.push(`Path=${options.path || '/'}`);
  if (options.httpOnly) bits.push('HttpOnly');
  if (options.secure) bits.push('Secure');
  if (options.sameSite) bits.push(`SameSite=${options.sameSite}`);
  return bits.join('; ');
}

function securityHeaders(res) {
  res.setHeader('x-content-type-options', 'nosniff');
  res.setHeader('referrer-policy', 'strict-origin-when-cross-origin');
  res.setHeader('x-frame-options', 'DENY');
  res.setHeader(
    'content-security-policy',
    "default-src 'self'; img-src 'self' data: https://i.scdn.co https://*.scdn.co; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  );
  if (config.publicUrl.startsWith('https://')) {
    res.setHeader('strict-transport-security', 'max-age=31536000; includeSubDomains');
  }
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw badRequest('Request body too large.', 'body_too_large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

/** The real client address. Proxy headers are trusted only from a loopback proxy. */
function clientIp(req) {
  const socketIp = req.socket.remoteAddress || 'unknown';
  if (!config.trustProxy || !LOOPBACK.has(socketIp)) return socketIp;
  const cf = String(req.headers['cf-connecting-ip'] || '').trim();
  if (cf) return cf.slice(0, 64);
  const forwarded = String(req.headers['x-forwarded-for'] || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  return forwarded.length ? forwarded[forwarded.length - 1].slice(0, 64) : socketIp;
}

function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // non-browser clients still need a session cookie
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

async function serveStatic(res, pathname, req) {
  const relative = pathname === '/' ? '/index.html' : pathname;
  const safe = normalize(relative).replace(/^(\.\.[/\\])+/, '');
  const filePath = join(PUBLIC_DIR, safe);
  if (!filePath.startsWith(PUBLIC_DIR) || !existsSync(filePath) || !statSync(filePath).isFile()) return false;

  const stats = statSync(filePath);
  let etag = `W/"${stats.size}-${Math.floor(stats.mtimeMs)}"`;
  if (safe.replace(/\\/g, '/') === '/index.html') {
    const stamp = ['app.js', 'styles.css']
      .map((name) => (existsSync(join(PUBLIC_DIR, name)) ? Math.floor(statSync(join(PUBLIC_DIR, name)).mtimeMs) : 0))
      .join('-');
    etag = `W/"${stats.size}-${Math.floor(stats.mtimeMs)}-${stamp}"`;
  }
  if (req.headers['if-none-match'] === etag) {
    res.writeHead(304, { etag });
    res.end();
    return true;
  }

  let body = await readFile(filePath);
  const type = MIME[extname(filePath)] || 'application/octet-stream';
  if (safe.replace(/\\/g, '/') === '/index.html') {
    // Cloudflare overrides our no-cache with its own browser TTL (4h), so a
    // changed app.js/styles.css would not reach browsers. Version the URLs by
    // file mtime so every change is a new URL.
    const version = (name) => {
      try {
        return Math.floor(statSync(join(PUBLIC_DIR, name)).mtimeMs).toString(36);
      } catch {
        return '0';
      }
    };
    body = Buffer.from(
      body
        .toString('utf8')
        .replace('src="app.js"', `src="app.js?v=${version('app.js')}"`)
        .replace('href="styles.css"', `href="styles.css?v=${version('styles.css')}"`),
    );
  }
  res.writeHead(200, {
    'content-type': type,
    'content-length': body.length,
    etag,
    // There is no build step, so a cached asset is a stale app. Text assets always
    // revalidate; only binary assets earn a long cache.
    'cache-control': /^(text\/|application\/json|image\/svg)/.test(type) ? 'no-cache' : 'public, max-age=86400',
  });
  res.end(body);
  return true;
}

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  securityHeaders(res);

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    res.writeHead(400).end('Bad request');
    return;
  }

  try {
    const isApi = url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/') || url.pathname.startsWith('/billing/');

    if (!isApi && (req.method === 'GET' || req.method === 'HEAD')) {
      if (await serveStatic(res, url.pathname, req)) return;
    }

    if (req.method === 'POST' && !sameOrigin(req)) {
      throw new HttpError(403, 'cross_origin', 'Cross-origin request refused.');
    }

    const cookies = parseCookies(req.headers.cookie);
    const sessionId = cookies[SESSION_COOKIE] || null;
    const user =
      (sessionId ? sessionUser(db, sessionId) : null) ||
      (demoUserId ? one(db, 'SELECT * FROM users WHERE id = ?', demoUserId) : null);
    const ip = clientIp(req);

    let raw = '';
    let json = null;
    if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH') {
      raw = await readBody(req, url.pathname === '/billing/webhook' ? MAX_BODY : MAX_JSON_BODY);
      const type = String(req.headers['content-type'] || '');
      if (raw && (type.includes('application/json') || raw.trimStart().startsWith('{'))) {
        try {
          json = JSON.parse(raw);
        } catch {
          throw badRequest('Body is not valid JSON.', 'bad_json');
        }
      }
    }

    const bucketKey = `${ip}:${url.pathname.split('/').slice(0, 3).join('/')}`;
    if (!allow(bucketKey, 240, 60_000)) {
      throw new HttpError(429, 'rate_limited', 'Too many requests. Slow down.');
    }

    const result = await router.handle({
      req,
      res,
      url,
      body: { raw, json },
      raw,
      user,
      sessionId,
      ip,
      now: Date.now(),
    });

    if (!result) {
      if (!res.writableEnded) res.writeHead(204).end();
      return;
    }

    if (result.redirect) {
      if (result.cookies) {
        res.setHeader('set-cookie', result.cookies.map((cookie) => serializeCookie(cookie.name, cookie.value, cookie.options)));
      }
      res.writeHead(302, { location: result.redirect, 'cache-control': 'no-store' });
      res.end();
      return;
    }

    if (result.cookies) {
      res.setHeader('set-cookie', result.cookies.map((cookie) => serializeCookie(cookie.name, cookie.value, cookie.options)));
    }
    const headers = {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...(result.headers || {}),
    };
    const payload = JSON.stringify(result.body ?? {});
    res.writeHead(result.status || 200, { ...headers, 'content-length': Buffer.byteLength(payload) });
    res.end(payload);

    if (config.logLevel === 'debug') {
      console.log(`[http] ${req.method} ${url.pathname} ${result.status || 200} ${Date.now() - started}ms`);
    }
  } catch (error) {
    if (error instanceof HttpError) {
      const payload = JSON.stringify({
        error: { code: error.code, message: error.message, details: error.details ?? null },
      });
      res.writeHead(error.status, {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'content-length': Buffer.byteLength(payload),
      });
      res.end(payload);
      return;
    }
    console.error('[http] unhandled error', error);
    const payload = JSON.stringify({ error: { code: 'internal_error', message: 'Something broke on our side.' } });
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
    res.end(payload);
  }
});

if (config.jobsEnabled) {
  const hour = 3600_000;
  setInterval(() => {
    expireLapsedSubscriptions(db, { graceDays: config.partyGraceDays }).catch((error) =>
      console.error('[jobs] expire failed', error.message),
    );
    runReminderSweep({ db, config, mailer }).catch((error) => console.error('[jobs] reminders failed', error.message));
  }, hour).unref();

  setInterval(() => {
    purgeExpiredSessions(db);
    purgeStates(db);
    purgeOldMetadata(db);
  }, 24 * hour).unref();
}

const shutdown = () => {
  server.close(() => {
    try {
      db.close();
    } catch {
      /* already closed */
    }
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

server.listen(config.port, config.host, () => {
  const address = server.address();
  const boundPort = address && typeof address === 'object' ? address.port : config.port;
  console.log(`EDT-Shuffler listening on http://${config.host}:${boundPort}`);
  if (boundPort !== config.port) {
    console.log(`(requested PORT=${config.port}; the OS assigned ${boundPort} — set PORT explicitly in production)`);
  }
  if (config.demoMode) {
    console.log('Demo mode: seeded local library, fake playback, no OAuth required.');
  } else {
    console.log(`Spotify redirect URI must be exactly: ${config.spotify.redirectUri}`);
    console.log(`Google  redirect URI must be exactly: ${config.google.redirectUri}`);
  }
  console.log(`BPM provider: ${config.bpmProvider} (Party mode needs BPM data — see docs/PLATFORM-CONSTRAINTS.md)`);
});
