/** Session lifecycle + authentication middleware. */
import crypto from 'node:crypto';
import { AppError } from '../lib/errors.js';
import { config } from '../config.js';
import * as db from '../lib/db.js';
import { hashSessionToken, randomId } from '../lib/crypto.js';
import { unauthorized } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const TOUCH_INTERVAL_MS = 5 * 60 * 1000; // don't write last_used_at on every request

export function publicSessionId(tokenHash) {
  return crypto.createHash('sha256').update(tokenHash).digest('hex').slice(0, 24);
}

function deviceLabelFromUserAgent(ua) {
  const s = String(ua || '');
  const os = /Windows/i.test(s) ? 'Windows'
    : /Android/i.test(s) ? 'Android'
      : /iPhone|iPad|iOS/i.test(s) ? 'iOS'
        : /Mac OS X|Macintosh/i.test(s) ? 'macOS'
          : /Linux/i.test(s) ? 'Linux' : 'Unknown OS';
  const browser = /Edg\//i.test(s) ? 'Edge'
    : /OPR\//i.test(s) ? 'Opera'
      : /Chrome\//i.test(s) ? 'Chrome'
        : /Firefox\//i.test(s) ? 'Firefox'
          : /Safari\//i.test(s) ? 'Safari' : 'Browser';
  return `${browser} on ${os}`;
}

export async function createSession(userId, userAgent) {
  const token = (await import('../lib/crypto.js')).generateSessionToken();
  const tokenHash = hashSessionToken(token);
  const csrfToken = crypto.randomBytes(24).toString('base64url');
  const nowIso = db.now();
  const expiresAt = db.now(config.sessionTtlDays * 86400000);
  const absoluteExpiresAt = db.now(config.sessionAbsoluteTtlDays * 86400000);

  await db.run(
    `INSERT INTO sessions (token_hash, user_id, csrf_token, user_agent, created_at, expires_at, absolute_expires_at, last_used_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [tokenHash, userId, csrfToken, deviceLabelFromUserAgent(userAgent), nowIso, expiresAt, absoluteExpiresAt, nowIso],
  );
  return { token, tokenHash, csrfToken, expiresAt };
}

export async function destroySession(token) {
  if (!token) return false;
  const result = await db.run('DELETE FROM sessions WHERE token_hash = ?', [hashSessionToken(token)]);
  return (result?.changes ?? result?.rowCount ?? 0) > 0;
}

export async function destroyAllSessionsForUser(userId, exceptTokenHash = null) {
  if (exceptTokenHash) {
    await db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [userId, exceptTokenHash]);
  } else {
    await db.run('DELETE FROM sessions WHERE user_id = ?', [userId]);
  }
}

export async function purgeExpiredSessions() {
  await db.run('DELETE FROM sessions WHERE expires_at < ? OR absolute_expires_at < ?', [db.now(), db.now()]);
}

/** Loads session + user from the cookie (or an explicit token for WebSocket). */
export async function resolveSession(req, tokenOverride) {
  const token = tokenOverride || req?.cookies?.[config.sessionCookieName];
  if (!token || typeof token !== 'string' || token.length < 20) return null;
  const tokenHash = hashSessionToken(token);
  const session = await db.get('SELECT * FROM sessions WHERE token_hash = ?', [tokenHash]);
  if (!session) return null;
  const nowMs = Date.now();
  if (new Date(session.expires_at).getTime() <= nowMs || new Date(session.absolute_expires_at).getTime() <= nowMs) {
    await db.run('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]);
    return null;
  }
  const user = await db.get('SELECT id, name, phone, created_at, last_login_at FROM users WHERE id = ?', [session.user_id]);
  if (!user) {
    await db.run('DELETE FROM sessions WHERE token_hash = ?', [tokenHash]);
    return null;
  }
  // Sliding expiry: extend the short window on activity, capped by the absolute limit.
  const lastUsed = new Date(session.last_used_at).getTime();
  if (nowMs - lastUsed > TOUCH_INTERVAL_MS) {
    const newExpiry = Math.min(
      new Date(db.now(config.sessionTtlDays * 86400000)).getTime(),
      new Date(session.absolute_expires_at).getTime(),
    );
    await db.run('UPDATE sessions SET last_used_at = ?, expires_at = ? WHERE token_hash = ?', [
      db.now(), new Date(newExpiry).toISOString(), tokenHash,
    ]);
  }
  return { session, user, tokenHash };
}

/**
 * Express middleware: requires a valid session.
 *
 * Authentication and CSRF verification are deliberately coupled: every session
 * that can reach a protected handler has already proven possession of the
 * per-session CSRF token (double-submit via the `x-csrf-token` header for any
 * state-changing method). Read-only requests are exempt.
 */
export async function requireAuth(req, _res, next) {
  try {
    const auth = await resolveSession(req);
    if (!auth) return next(unauthorized('Your session has expired. Please sign in again.', 'SESSION_EXPIRED'));
    req.auth = auth;
    req.user = auth.user;
    return verifySessionCsrf(req, next);
  } catch (err) {
    return next(err);
  }
}

/** Constant-time comparison of the header token with the stored session token. */
export function verifySessionCsrf(req, next) {
  if (!config.csrfEnabled) return next();
  if (SAFE_METHODS.has(req.method)) return next();
  const header = req.get('x-csrf-token') || req.body?._csrf;
  const expected = req.auth?.session?.csrf_token;
  if (!header || !expected) {
    return next(new AppError(403, 'CSRF_MISSING', 'Your session is missing a security token. Please refresh the page and try again.'));
  }
  const a = Buffer.from(String(header));
  const b = Buffer.from(String(expected));
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return next(new AppError(403, 'CSRF_INVALID', 'Security token mismatch. Please refresh and try again.'));
  }
  return next();
}

export function sessionInfo(session) {
  return {
    id: publicSessionId(session.token_hash),
    device: session.user_agent || 'Unknown device',
    createdAt: session.created_at,
    lastUsedAt: session.last_used_at,
    expiresAt: session.expires_at,
  };
}

export function logSessionEvent(action, meta) {
  logger.info(`session.${action}`, meta);
}
