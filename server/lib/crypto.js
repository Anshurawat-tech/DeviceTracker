/**
 * Password hashing, session tokens, and at-rest field encryption.
 *
 * Passwords: scrypt (memory-hard KDF built into Node — the same class of defence as
 * Argon2id/bcrypt/PBKDF2), per-user 16-byte random salt, 64-byte digest, N=32768.
 * If the optional `argon2` package is installed, `$argon2*` hashes are also verified.
 * PBKDF2-SHA512 is available via PASSWORD_HASH_ALGO=pbkdf2 for environments that prefer it.
 *
 * Session tokens: 32 random bytes. Only HMAC-SHA256(pepper, token) is persisted, so a
 * database leak cannot be replayed as a session.
 */
import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { config } from '../config.js';

const scryptAsync = promisify(crypto.scrypt);

const B64URL = 'base64url';
const KEY_LEN = 64;

/* ------------------------------------------------------------------ passwords */

function scryptParams() {
  return { N: config.scryptCost, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
}

async function hashScrypt(password) {
  const salt = crypto.randomBytes(16);
  const { N, r, p, maxmem } = scryptParams();
  const hash = await scryptAsync(password.normalize('NFKC'), salt, KEY_LEN, { N, r, p, maxmem });
  return `$scrypt$N=${N},r=${r},p=${p}$${salt.toString(B64URL)}$${hash.toString(B64URL)}`;
}

async function verifyScrypt(password, stored) {
  const m = /^\$scrypt\$N=(\d+),r=(\d+),p=(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(stored);
  if (!m) return false;
  const [, N, r, p, saltB64, hashB64] = m;
  const salt = Buffer.from(saltB64, B64URL);
  const expected = Buffer.from(hashB64, B64URL);
  const actual = await scryptAsync(password.normalize('NFKC'), salt, expected.length, {
    N: Number(N), r: Number(r), p: Number(p), maxmem: 256 * 1024 * 1024,
  });
  return crypto.timingSafeEqual(expected, actual);
}

async function hashPbkdf2(password) {
  const salt = crypto.randomBytes(16);
  const iterations = 310000;
  const hash = await promisify(crypto.pbkdf2)(password.normalize('NFKC'), salt, iterations, KEY_LEN, 'sha512');
  return `$pbkdf2-sha512$i=${iterations}$${salt.toString(B64URL)}$${hash.toString(B64URL)}`;
}

async function verifyPbkdf2(password, stored) {
  const m = /^\$pbkdf2-sha512\$i=(\d+)\$([A-Za-z0-9_-]+)\$([A-Za-z0-9_-]+)$/.exec(stored);
  if (!m) return false;
  const [, iterations, saltB64, hashB64] = m;
  const salt = Buffer.from(saltB64, B64URL);
  const expected = Buffer.from(hashB64, B64URL);
  const actual = await promisify(crypto.pbkdf2)(password.normalize('NFKC'), salt, Number(iterations), expected.length, 'sha512');
  return crypto.timingSafeEqual(expected, actual);
}

export async function hashPassword(password) {
  if (typeof password !== 'string') throw new TypeError('password must be a string');
  return config.passwordAlgo === 'pbkdf2' ? hashPbkdf2(password) : hashScrypt(password);
}

let argon2Module;
async function tryArgon2(password, stored) {
  try {
    argon2Module ??= await import('argon2');
  } catch {
    return null;
  }
  try {
    return await argon2Module.verify(stored, password.normalize('NFKC'));
  } catch {
    return false;
  }
}

export async function verifyPassword(password, stored) {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  if (stored.startsWith('$scrypt$')) return verifyScrypt(password, stored);
  if (stored.startsWith('$pbkdf2-sha512$')) return verifyPbkdf2(password, stored);
  if (stored.startsWith('$argon2')) {
    const ok = await tryArgon2(password, stored);
    return ok === true;
  }
  return false;
}

/** True when a stored hash should be upgraded to the currently configured algorithm. */
export function needsRehash(stored) {
  if (config.passwordAlgo === 'pbkdf2') return !stored.startsWith('$pbkdf2-sha512$i=310000$');
  if (stored.startsWith('$argon2')) return false;
  const m = /^\$scrypt\$N=(\d+)/.exec(stored || '');
  return !m || Number(m[1]) < config.scryptCost;
}

/** Burn comparable CPU on unknown accounts to blunt timing-based user enumeration. */
export async function dummyVerify(password) {
  const salt = Buffer.alloc(16, 7);
  await scryptAsync(String(password || 'x').normalize('NFKC'), salt, KEY_LEN, { ...scryptParams() });
}

/* ------------------------------------------------------------------ sessions */

export function generateSessionToken() {
  return crypto.randomBytes(32).toString(B64URL);
}

export function hashSessionToken(token) {
  return crypto.createHmac('sha256', config.sessionPepper).update(String(token)).digest('hex');
}

export function generateCsrfToken() {
  return crypto.randomBytes(32).toString(B64URL);
}

export function safeEqual(a, b) {
  const ab = Buffer.from(String(a ?? ''));
  const bb = Buffer.from(String(b ?? ''));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/* ------------------------------------------------------------ field encryption */

const ENC_PREFIX = 'enc:v1:';

/** AES-256-GCM encrypt. Returns `enc:v1:<iv>.<tag>.<ciphertext>` (base64url parts). */
export function encryptField(plaintext) {
  if (plaintext === null || plaintext === undefined) return plaintext;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', config.encryptionKey, iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString(B64URL)}.${tag.toString(B64URL)}.${ct.toString(B64URL)}`;
}

export function decryptField(value) {
  if (typeof value !== 'string' || !value.startsWith(ENC_PREFIX)) return value;
  try {
    const [ivB64, tagB64, ctB64] = value.slice(ENC_PREFIX.length).split('.');
    const decipher = crypto.createDecipheriv('aes-256-gcm', config.encryptionKey, Buffer.from(ivB64, B64URL));
    decipher.setAuthTag(Buffer.from(tagB64, B64URL));
    return Buffer.concat([decipher.update(Buffer.from(ctB64, B64URL)), decipher.final()]).toString('utf8');
  } catch {
    return null; // wrong key or tampered value — never throw to the caller
  }
}

/** Encrypt a coordinate for storage. Numbers stay numbers when encryption is disabled. */
export function encryptNumber(n) {
  return encryptField(String(n));
}

export function decryptNumber(value) {
  if (typeof value === 'number') return value;
  const s = decryptField(value);
  if (s === null || s === undefined) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

export function randomId(prefix = '') {
  return `${prefix}${crypto.randomUUID()}`;
}

export function randomCode(length = 5) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no I/O/0/1 — unambiguous
  let out = '';
  for (let i = 0; i < length; i += 1) out += alphabet[crypto.randomInt(alphabet.length)];
  return out;
}
