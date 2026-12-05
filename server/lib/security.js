/** HTTP hardening: security headers, CORS, cookies, CSRF, origin checks. */
import crypto from 'node:crypto';
import { config, isOriginAllowed, mapCspHosts } from '../config.js';
import { AppError } from './errors.js';

/**
 * CSP source list for map tiles, vector styles, glyphs and geocoding.
 * Built from the URLs actually configured, so a self-hosted tile server or a
 * MapTiler key keeps working without anyone hand-editing a policy string.
 */
function buildMapSources() {
  const extra = [
    'https://*.maptiler.com',
    'https://*.basemaps.cartocdn.com',
    'https://*.arcgisonline.com',
    'https://*.tile.openstreetmap.org',
    'https://tile.openstreetmap.org',
  ];
  return [...new Set([...mapCspHosts(), ...extra])].join(' ');
}

const MAP_SOURCES = buildMapSources();

export function securityHeaders(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(self), camera=(), microphone=(), payment=()');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      `img-src 'self' data: blob: ${MAP_SOURCES}`,
      "font-src 'self' data:",
      `connect-src 'self' ws: wss: ${MAP_SOURCES}`,
      "worker-src 'self' blob:",
      "child-src 'self' blob:",
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "object-src 'none'",
    ].join('; '),
  );
  if (config.isProd) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

export function requestId(req, res, next) {
  req.id = crypto.randomBytes(8).toString('hex');
  res.setHeader('X-Request-Id', req.id);
  next();
}

/** Reject cross-origin state-changing requests (defence in depth alongside CSRF tokens). */
export function enforceTrustedOrigin(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  if (origin && !isOriginAllowed(origin)) {
    return next(new AppError(403, 'ORIGIN_NOT_ALLOWED', 'This origin is not allowed to make requests.'));
  }
  // Also validate the Host header against allowlist in prod (blocks DNS-rebinding style abuse).
  if (config.isProd) {
    const host = req.get('host');
    const allowedHosts = config.allowedOrigins.map((o) => {
      try { return new URL(o).host; } catch { return null; }
    }).filter(Boolean);
    if (allowedHosts.length && host && !allowedHosts.includes(host) && !process.env.EXTRA_ALLOWED_HOSTS?.split(',').map((h) => h.trim()).includes(host)) {
      return next(new AppError(403, 'HOST_NOT_ALLOWED', 'Requests must use the configured domain.'));
    }
  }
  return next();
}

export function cors(req, res, next) {
  const origin = req.get('origin');
  if (origin && isOriginAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token, Accept');
    res.setHeader('Access-Control-Max-Age', '600');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  return next();
}

/* ------------------------------------------------------------------- cookies */

export function parseCookies(req, _res, next) {
  const header = req.get('cookie') || '';
  const out = {};
  header.split(';').forEach((part) => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const key = part.slice(0, idx).trim();
    if (!key) return;
    const value = part.slice(idx + 1).trim();
    try { out[key] = decodeURIComponent(value); } catch { out[key] = value; }
  });
  req.cookies = out;
  next();
}

export function serializeCookie(name, value, { maxAgeSeconds, httpOnly = true, sameSite, secure, path = '/' } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`];
  if (httpOnly) parts.push('HttpOnly');
  if (secure ?? config.cookieSecure) parts.push('Secure');
  parts.push(`SameSite=${(sameSite || config.cookieSameSite).replace(/^./, (c) => c.toUpperCase())}`);
  if (maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`);
  parts.push('Priority=High');
  return parts.join('; ');
}

export function setSessionCookie(res, token, ttlSeconds) {
  res.append('Set-Cookie', serializeCookie(config.sessionCookieName, token, { maxAgeSeconds: ttlSeconds, httpOnly: true }));
}

export function clearSessionCookie(res) {
  res.append('Set-Cookie', serializeCookie(config.sessionCookieName, '', { maxAgeSeconds: 0, httpOnly: true }));
}

/** CSRF: double-submit token bound to the server-side session record. */
export function verifyCsrf(req, _res, next) {
  if (!config.csrfEnabled) return next();
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!req.auth) return next(); // unauthenticated endpoints (signup/login) rely on origin checks
  const header = req.get('x-csrf-token') || req.body?._csrf;
  const expected = req.auth.session.csrf_token;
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
