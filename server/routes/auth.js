/** Authentication routes: signup, login, logout, me, password change. */
import express from 'express';
import { config } from '../config.js';
import * as db from '../lib/db.js';
import { dummyVerify, hashPassword, needsRehash, verifyPassword } from '../lib/crypto.js';
import { badRequest, conflict, unauthorized, tooMany } from '../lib/errors.js';
import { asyncHandler } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { RateLimiter } from '../lib/ratelimit.js';
import { clearSessionCookie, serializeCookie, setSessionCookie } from '../lib/security.js';
import { normalizePhone, validateName, validatePassword } from '../lib/validate.js';
import { createSession, destroyAllSessionsForUser, destroySession, requireAuth, sessionInfo } from '../services/authService.js';
import { clearCsrf, setCsrfCookie } from './helpers.js';
import { initials } from '../services/familyService.js';

const router = express.Router();

export const loginLimiter = new RateLimiter({
  name: 'login',
  limit: config.rateLimits.loginAttempts,
  windowMs: config.rateLimits.loginWindowMs,
});
const signupLimiter = new RateLimiter({
  name: 'signup',
  limit: config.rateLimits.signupPerHour,
  windowMs: 60 * 60 * 1000,
});

function publicUser(row) {
  return {
    id: row.id,
    name: row.name,
    phone: row.phone,
    initials: initials(row.name),
    createdAt: row.created_at,
    lastLoginAt: row.last_login_at || null,
  };
}

async function startSession(res, user, req) {
  const session = await createSession(user.id, req.get('user-agent'));
  setSessionCookie(res, session.token, config.sessionTtlDays * 86400);
  res.setHeader('Cache-Control', 'no-store');
  return session;
}

/* ------------------------------------------------------------------ signup */
router.post(
  '/signup',
  signupLimiter.middleware((req) => req.ip, 'Too many accounts were created from this network. Please try again later.'),
  asyncHandler(async (req, res) => {
    const { name, phone, password, confirmPassword } = req.body || {};
    const fields = {};

    const nameCheck = validateName(name);
    if (!nameCheck.ok) fields.name = nameCheck.error;
    const phoneCheck = normalizePhone(phone);
    if (!phoneCheck.ok) fields.phone = phoneCheck.error;
    const pwCheck = validatePassword(password, confirmPassword ?? password);
    if (!pwCheck.ok) fields.password = pwCheck.error;
    if (confirmPassword !== undefined && password !== confirmPassword) fields.confirmPassword = 'Passwords do not match.';

    if (Object.keys(fields).length) {
      const code = fields.password ? (pwCheck.code || 'VALIDATION_ERROR') : 'VALIDATION_ERROR';
      throw badRequest(code, Object.values(fields)[0], fields);
    }

    const existing = await db.get('SELECT id FROM users WHERE phone = ?', [phoneCheck.value]);
    if (existing) {
      throw conflict('An account with this phone number already exists. Try signing in instead.', 'PHONE_TAKEN');
    }

    const id = (await import('../lib/crypto.js')).randomId('usr_');
    const passwordHash = await hashPassword(pwCheck.value);
    const nowIso = db.now();
    try {
      await db.run(
        'INSERT INTO users (id, name, phone, password_hash, created_at, updated_at, last_login_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        [id, nameCheck.value, phoneCheck.value, passwordHash, nowIso, nowIso, nowIso],
      );
    } catch (err) {
      if (db.isUniqueViolation(err)) {
        throw conflict('An account with this phone number already exists. Try signing in instead.', 'PHONE_TAKEN');
      }
      throw err;
    }
    const user = await db.get('SELECT * FROM users WHERE id = ?', [id]);
    const session = await startSession(res, user, req);
    setCsrfCookie(res, session.csrfToken);
    logger.info('auth.signup', { userId: id });
    res.status(201).json({
      user: publicUser(user),
      csrfToken: session.csrfToken,
      session: { expiresAt: session.expiresAt },
    });
  }),
);

/* ------------------------------------------------------------------- login */
router.post(
  '/login',
  asyncHandler(async (req, res, next) => {
    const { phone, password } = req.body || {};
    const phoneCheck = normalizePhone(phone);
    if (!phoneCheck.ok) {
      throw badRequest('INVALID_PHONE', 'Enter a valid phone number with the country code.', { phone: phoneCheck.error });
    }
    if (typeof password !== 'string' || password.length === 0) {
      throw badRequest('PASSWORD_REQUIRED', 'Password is required.', { password: 'Password is required.' });
    }
    // Rate limit per IP + phone so one account cannot be spray-attacked from a shared IP either.
    const key = `${req.ip}:${phoneCheck.value}`;
    const gate = loginLimiter.hit(key);
    if (!gate.allowed) {
      return next(tooMany(`Too many sign-in attempts. Please wait ${gate.retryAfterSeconds} seconds and try again.`, gate.retryAfterSeconds));
    }

    const user = await db.get('SELECT * FROM users WHERE phone = ?', [phoneCheck.value]);
    if (!user) {
      await dummyVerify(password); // equalize timing so unknown accounts can't be enumerated
      loginLimiter.hit(key); // extra weight for failures
      return next(unauthorized('Incorrect phone number or password. Please try again.', 'INVALID_CREDENTIALS'));
    }
    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) {
      loginLimiter.hit(key);
      logger.warn('auth.login_failed', { userId: user.id });
      return next(unauthorized('Incorrect phone number or password. Please try again.', 'INVALID_CREDENTIALS'));
    }
    if (needsRehash(user.password_hash)) {
      const upgraded = await hashPassword(password);
      await db.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [upgraded, db.now(), user.id]);
    }
    await db.run('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?', [db.now(), db.now(), user.id]);
    loginLimiter.reset(key);
    const fresh = await db.get('SELECT * FROM users WHERE id = ?', [user.id]);
    const session = await startSession(res, fresh, req);
    setCsrfCookie(res, session.csrfToken);
    logger.info('auth.login', { userId: user.id });
    return res.json({
      user: publicUser(fresh),
      csrfToken: session.csrfToken,
      session: { expiresAt: session.expiresAt },
    });
  }),
);

/* ------------------------------------------------------------------ logout */
router.post(
  '/logout',
  asyncHandler(async (req, res) => {
    const token = req.cookies?.[config.sessionCookieName];
    await destroySession(token);
    clearSessionCookie(res);
    clearCsrf(res);
    logger.info('auth.logout');
    res.json({ ok: true });
  }),
);

/* ---------------------------------------------------------------------- me */
router.get(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const sessions = await db.get('SELECT COUNT(*) AS c FROM sessions WHERE user_id = ?', [req.user.id]);
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      user: publicUser(req.user),
      csrfToken: req.auth.session.csrf_token,
      session: sessionInfo(req.auth.session),
      activeSessionCount: Number(sessions?.c || 1),
      features: {
        csrfEnabled: config.csrfEnabled,
        geocodeProvider: config.geocode.provider,
      },
    });
  }),
);

/* ------------------------------------------------------- password management */
router.post(
  '/password',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword, confirmPassword } = req.body || {};
    if (typeof currentPassword !== 'string' || !currentPassword) {
      throw badRequest('PASSWORD_REQUIRED', 'Enter your current password.', { currentPassword: 'Current password is required.' });
    }
    const row = await db.get('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
    if (!row || !(await verifyPassword(currentPassword, row.password_hash))) {
      throw unauthorized('Your current password is incorrect.', 'INVALID_PASSWORD');
    }
    const check = validatePassword(newPassword, confirmPassword);
    if (!check.ok) throw badRequest(check.code, check.error, { newPassword: check.error });
    if (newPassword === currentPassword) {
      throw badRequest('PASSWORD_REUSED', 'Choose a password you have not used before.', { newPassword: 'New password must be different.' });
    }
    const hash = await hashPassword(newPassword);
    await db.run('UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?', [hash, db.now(), req.user.id]);
    // Invalidate every other device; keep this session signed in.
    await destroyAllSessionsForUser(req.user.id, req.auth.tokenHash);
    logger.info('auth.password_changed', { userId: req.user.id });
    res.json({ ok: true, message: 'Password updated. Other devices have been signed out.' });
  }),
);

export { publicUser, startSession };
export default router;
