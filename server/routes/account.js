/** Account routes: profile, sessions/devices, geocode proxy, app config. */
import express from 'express';
import crypto from 'node:crypto';
import { config } from '../config.js';
import * as db from '../lib/db.js';
import { badRequest, notFound } from '../lib/errors.js';
import { asyncHandler } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { RateLimiter } from '../lib/ratelimit.js';
import { validateCoordinates, validateId, validateName } from '../lib/validate.js';
import { requireAuth, resolveSession, sessionInfo } from '../services/authService.js';
import { reverseGeocode, GeocodeError, geocodeHealth } from '../services/geocode.js';
import { planRoute, profiles as routeProfiles, RouteError, TRAVEL_MODES, clearRouteCache } from '../services/routing.js';
import { clearSessionCookie } from '../lib/security.js';
import { clearCsrf } from './helpers.js';

const router = express.Router();
const geocodeLimiter = new RateLimiter({
  name: 'geocode',
  limit: config.rateLimits.geocodePerMinute,
  windowMs: 60 * 1000,
});
/* Routing is cheaper per call than geocoding (one upstream hop, no cache
   misses in normal use) but the public OSRM demo is shared with everyone
   else on the internet, so it gets the tighter limit of the two. */
const routeLimiter = new RateLimiter({
  name: 'route',
  limit: Math.max(Math.round(config.rateLimits.geocodePerMinute / 2), 6),
  windowMs: 60 * 1000,
});

/* ------------------------------------------------------------ public config */
/** Safe, key-free configuration for the frontend. No provider secrets are exposed. */
export function publicConfig() {
  const satellite = config.maps.satelliteTileUrl;
  return {
    appName: config.appName,
    version: config.version,
    environment: config.env,
    maps: {
      street: { url: config.maps.streetTileUrl, attribution: config.maps.streetAttribution, maxZoom: 19 },
      satellite: {
        url: satellite,
        attribution: config.maps.satelliteAttribution,
        maxZoom: 19,
        // MapTiler/Mapbox URLs may legitimately contain a key that the *browser* needs for tiles.
        // Those are publishable keys by design, but we only expose what was configured via env.
        configured: Boolean(satellite),
      },
      maplibre: {
        styleUrl: config.maps.maplibreStyleUrl,
        styleName: config.maps.maplibreStyleName,
        hasKey: Boolean(config.maps.mapTilerKey),
      },
      defaultCenter: config.maps.defaultCenter,
      defaultZoom: config.maps.defaultZoom,
    },
    geocode: { provider: config.geocode.provider },
    realtime: { path: config.ws.path },
    features: {
      csrf: config.csrfEnabled,
      pwa: true,
      sos: true,
    },
    session: { ttlDays: config.sessionTtlDays },
    serverTime: db.now(),
  };
}

/* --------------------------------------------------------------- profile */
router.get(
  '/profile',
  requireAuth,
  asyncHandler(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      id: req.user.id,
      name: req.user.name,
      phone: req.user.phone,
      createdAt: req.user.created_at,
      currentSession: sessionInfo(req.auth.session),
    });
  }),
);

router.patch(
  '/profile',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { name } = req.body || {};
    const check = validateName(name);
    if (!check.ok) throw badRequest('INVALID_NAME', check.error, { name: check.error });
    await db.run('UPDATE users SET name = ?, updated_at = ? WHERE id = ?', [check.value, db.now(), req.user.id]);
    // Keep displayed member names in sync.
    await db.run('UPDATE family_members SET display_name = ? WHERE user_id = ? AND role = ?', [check.value, req.user.id, 'host']);
    res.json({ name: check.value, message: 'Profile updated.' });
  }),
);

/* -------------------------------------------------------------- sessions */
router.get(
  '/sessions',
  requireAuth,
  asyncHandler(async (req, res) => {
    const rows = await db.all('SELECT * FROM sessions WHERE user_id = ? ORDER BY last_used_at DESC', [req.user.id]);
    const currentHashPrefix = req.auth.session.token_hash;
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      sessions: rows.map((s) => ({
        ...sessionInfo(s),
        current: s.token_hash === currentHashPrefix,
      })),
    });
  }),
);

router.delete(
  '/sessions/:id',
  requireAuth,
  asyncHandler(async (req, res) => {
    const check = validateId(req.params.id, 'session id');
    if (!check.ok) throw badRequest('INVALID_SESSION_ID', check.error);
    const rows = await db.all('SELECT * FROM sessions WHERE user_id = ?', [req.user.id]);
    const match = rows.find((s) => sessionInfo(s).id === check.value);
    if (!match) throw notFound('That device session was not found.', 'SESSION_NOT_FOUND');
    await db.run('DELETE FROM sessions WHERE token_hash = ?', [match.token_hash]);
    if (match.token_hash === req.auth.session.token_hash) {
      clearSessionCookie(res);
      clearCsrf(res);
      return res.json({ ok: true, signedOutHere: true, message: 'Signed out from this device.' });
    }
    logger.info('session.revoked', { userId: req.user.id });
    return res.json({ ok: true, signedOutHere: false, message: 'Device signed out.' });
  }),
);

router.post(
  '/sessions/revoke-all',
  requireAuth,
  asyncHandler(async (req, res) => {
    const result = await db.run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', [req.user.id, req.auth.session.token_hash]);
    res.json({ ok: true, removed: result?.changes ?? result?.rowCount ?? 0, message: 'All other devices have been signed out.' });
  }),
);

/* --------------------------------------------------------------- geocoding */
router.get(
  '/geocode/reverse',
  requireAuth,
  geocodeLimiter.middleware((req) => req.user.id, 'Too many address lookups. Please wait a minute.'),
  asyncHandler(async (req, res) => {
    const coords = validateCoordinates(req.query.lat, req.query.lng);
    if (!coords.ok) throw badRequest('INVALID_COORDINATES', coords.error);
    try {
      const result = await reverseGeocode(coords.latitude, coords.longitude, { clientIp: req.user.id });
      res.setHeader('Cache-Control', 'private, max-age=120');
      res.json(result);
    } catch (err) {
      if (err instanceof GeocodeError) {
        res.setHeader('Cache-Control', 'no-store');
        return res.status(err.status).json({
          error: { code: err.code, message: err.message },
          // A coordinate-only fallback lets the UI still show *something* useful offline.
          fallback: {
            latitude: coords.latitude,
            longitude: coords.longitude,
            shortLabel: `${coords.latitude.toFixed(4)}, ${coords.longitude.toFixed(4)}`,
            displayName: null,
            road: null, neighbourhood: null, city: null, postalCode: null, country: null,
          },
          provider: config.geocode.provider,
        });
      }
      throw err;
    }
  }),
);

router.get('/geocode/health', asyncHandler(async (_req, res) => res.json(geocodeHealth())));

/* ------------------------------------------------------------------ routing */
/**
 * Which travel modes this deployment can actually route.
 *
 * The frontend asks before offering a mode, rather than showing "Walk" and
 * failing when it is pressed. The public OSRM demo serves only the car
 * profile, so on the default configuration this answers ["driving"] and the
 * UI shows one button instead of three.
 */
router.get(
  '/route/profiles',
  requireAuth,
  asyncHandler(async (_req, res) => {
    const available = await routeProfiles();
    res.setHeader('Cache-Control', 'private, max-age=600');
    res.json({
      profiles: available.map((id) => ({ id, ...TRAVEL_MODES[id] })),
      // The engine's opinion, not the config's: the UI must not offer a mode
      // the running server cannot serve.
      default: available.includes(config.routing.defaultProfile)
        ? config.routing.defaultProfile
        : (available[0] || null),
    });
  }),
);

/**
 * Shortest route between two points.
 *
 * Coordinates are passed as query parameters rather than body because this is
 * a read: it is cacheable, and it keeps the request idempotent if the client
 * retries. Nothing here is stored — the pair is not written to the database,
 * so asking for a route to someone does not record that you did.
 */
router.get(
  '/route',
  requireAuth,
  routeLimiter.middleware((req) => req.user.id, 'Too many route requests. Please wait a minute.'),
  asyncHandler(async (req, res) => {
    const from = { lat: req.query.fromLat, lng: req.query.fromLng };
    const to = { lat: req.query.toLat, lng: req.query.toLng };
    const profile = typeof req.query.profile === 'string' ? req.query.profile : undefined;
    try {
      const result = await planRoute({ from, to, profile });
      // A route between two points is stable for a couple of minutes; the
      // service already caches it, this stops the browser re-asking too.
      res.setHeader('Cache-Control', 'private, max-age=60');
      res.json(result);
    } catch (err) {
      if (!(err instanceof RouteError)) throw err;
      // "You are already there" is not an error for the user — it is an
      // answer. 200 with a flag keeps the client from rendering a toast.
      if (err.code === 'ROUTE_TOO_CLOSE') {
        return res.json({ ok: true, alreadyThere: true, message: err.message });
      }
      res.setHeader('Cache-Control', 'no-store');
      return res.status(err.status).json({ error: { code: err.code, message: err.message } });
    }
  }),
);

/** Test/maintenance hook: forget cached routes and profile probes. */
router.post('/route/cache/clear', asyncHandler(async (_req, res) => {
  clearRouteCache();
  res.json({ ok: true });
}));

/* ------------------------------------------------------------ misc helpers */
router.post(
  '/clear-local-session',
  asyncHandler(async (req, res) => {
    // Deletes this browser's cookie *and* the server-side session if still valid.
    const auth = await resolveSession(req).catch(() => null);
    if (auth) await db.run('DELETE FROM sessions WHERE token_hash = ?', [auth.tokenHash]);
    clearSessionCookie(res);
    clearCsrf(res);
    res.json({ ok: true, message: 'Local session cleared.' });
  }),
);

export { publicConfig as getPublicConfig };
export default router;
