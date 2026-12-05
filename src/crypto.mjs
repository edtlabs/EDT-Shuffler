/**
 * Every credential this app holds is a bearer token for someone's music account,
 * so tokens are encrypted at rest and compared in constant time.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  hkdfSync,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

const VERSION = 'v1';

/** Split one root secret into independent keys (encryption vs cookie/HMAC). */
export function deriveKeys(secret) {
  const root = createHash('sha256').update(String(secret)).digest();
  const enc = Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), 'edt-shuffler/token-encryption/v1', 32));
  const mac = Buffer.from(hkdfSync('sha256', root, Buffer.alloc(0), 'edt-shuffler/cookie-mac/v1', 32));
  return { enc, mac };
}

export function randomId(bytes = 16) {
  return randomBytes(bytes).toString('base64url');
}

export function randomState() {
  return randomBytes(32).toString('base64url');
}

export function encrypt(keys, plaintext) {
  if (plaintext == null) return null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keys.enc, iv);
  const ciphertext = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString('base64url'), tag.toString('base64url'), ciphertext.toString('base64url')].join('.');
}

export function decrypt(keys, payload) {
  if (!payload) return null;
  const parts = String(payload).split('.');
  if (parts.length !== 4 || parts[0] !== VERSION) throw new Error('unsupported ciphertext format');
  const [, ivB64, tagB64, dataB64] = parts;
  const decipher = createDecipheriv('aes-256-gcm', keys.enc, Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64url')), decipher.final()]).toString('utf8');
}

export function hmac(keys, value) {
  return createHmac('sha256', keys.mac).update(String(value)).digest('base64url');
}

/** Constant-time string compare that never throws on length mismatch. */
export function safeEqual(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  if (left.length !== right.length) {
    // Still burn a comparison so the timing does not leak length alone.
    timingSafeEqual(left, left);
    return false;
  }
  return timingSafeEqual(left, right);
}

/** sha256 of an IP with the app secret, so rate-limit/abuse records are not raw PII. */
export function hashIp(keys, ip) {
  return createHmac('sha256', keys.mac).update(`ip:${ip}`).digest('base64url').slice(0, 22);
}

/** Hex HMAC-SHA256, used for Stripe's webhook signature scheme. */
export function hmacHex(secret, value) {
  return createHmac('sha256', secret).update(value).digest('hex');
}
