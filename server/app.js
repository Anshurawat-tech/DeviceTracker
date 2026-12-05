/** Express application factory — used by both the server entrypoint and the test suite. */
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { config, PUBLIC_DIR } from './config.js';
import { AppError } from './lib/errors.js';
import { logger } from './lib/logger.js';
import { RateLimiter } from './lib/ratelimit.js';
import * as db from './lib/db.js';
import {
  cors,
  enforceTrustedOrigin,
  parseCookies,
  requestId,
  securityHeaders,
  verifyCsrf,
} from './lib/security.js';
import { requireAuth } from './services/authService.js';
import authRoutes from './routes/auth.js';
import familyRoutes from './routes/family.js';
import locationRoutes from './routes/locations.js';
import safetyRoutes from './routes/safety.js';
import accountRoutes, { publicConfig } from './routes/account.js';
import { migrate } from './migrate.js';

const NODE_MODULES = path.resolve(process.cwd(), 'node_modules');

const geoRate = new RateLimiter({ name: 'geo', limit: config.rateLimits.geocodePerMinute, windowMs: 60000 });

export async function createApp({ runMigrations = true } = {}) {
  if (runMigrations) await migrate({ silent: true });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use(requestId);
  app.use(securityHeaders);
  app.use(cors);
  app.use(enforceTrustedOrigin);
  app.use(express.json({ limit: '32kb' }));
  app.use(express.urlencoded({ extended: false, limit: '16kb' }));
  app.use(parseCookies);

  // Global flood guard (cheap, per-IP).
  const globalLimiter = new RateLimiter({
    name: 'global',
    limit: config.rateLimits.globalPerMinute,
    windowMs: 60000,
  });
  app.use('/api', globalLimiter.middleware((req) => req.ip, 'Too many requests from this device.'));

  /* ------------------------------------------------------------------ API */
  app.get('/api/health', async (_req, res) => {
    const database = await db.healthcheck();
    const realtime = app.get('realtime')?.stats?.() ?? { connected: 0 };
    const healthy = database.ok;
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      app: config.appName,
      version: config.version,
      environment: config.env,
      time: db.now(),
      uptimeSeconds: Math.round(process.uptime()),
      database: { ok: database.ok, dialect: database.dialect },
      realtime: { ok: true, ...realtime },
      geocoder: { provider: config.geocode.provider },
      migrations: db.isInitialized(),
    });
  });

  app.get('/api/config', (_req, res) => {
    res.setHeader('Cache-Control', 'public, max-age=300');
    res.json(publicConfig());
  });

  app.use('/api/auth', authRoutes);
  app.use('/api/family', familyRoutes);
  app.use('/api/locations', locationRoutes);
  app.use('/api/location', locationRoutes);
  app.use('/api/safety', safetyRoutes);
  // Account routes are available both at the canonical `/api/*` paths and under
  // `/api/account/*` (what the web client uses for device management).
  app.use('/api', accountRoutes);
  app.use('/api/account', accountRoutes);

  app.use('/api', (req, _res, next) => next(new AppError(404, 'NOT_FOUND', `No API route for ${req.method} ${req.path}`)));

  /* ------------------------------------------------------------- static */
  // Prefer the materialised copies in public/vendor (what a static host serves),
  // and fall back to node_modules so a fresh clone works without `npm run build`.
  // Both paths resolve to the same URLs, so behavior is identical either way.
  const VENDOR = path.join(PUBLIC_DIR, 'vendor');
  const vendorStatic = (urlPath, candidates, opts) => {
    for (const dir of candidates) {
      if (fs.existsSync(dir)) app.use(urlPath, express.static(dir, opts));
    }
  };
  vendorStatic('/vendor/leaflet', [
    path.join(VENDOR, 'leaflet'),
    path.join(NODE_MODULES, 'leaflet/dist'),
  ], { maxAge: config.isProd ? '30d' : 0, immutable: config.isProd });
  vendorStatic('/vendor/maplibre', [
    path.join(VENDOR, 'maplibre'),
    path.join(NODE_MODULES, 'maplibre-gl/dist'),
  ], { maxAge: config.isProd ? '30d' : 0, immutable: config.isProd, setHeaders: (res) => res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin') });
  vendorStatic('/vendor/fonts', [
    path.join(VENDOR, 'fonts'),
    path.join(NODE_MODULES, '@fontsource/inter/files'),
  ], { maxAge: config.isProd ? '1y' : 0, immutable: config.isProd });

  app.use(
    express.static(PUBLIC_DIR, {
      maxAge: config.isProd ? '1h' : 0,
      setHeaders(res, filePath) {
        if (filePath.endsWith('sw.js') || filePath.endsWith('manifest.webmanifest')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    }),
  );

  // SPA fallback for client-side routes only. A request that clearly asks for a
  // file (has an extension) must 404 instead of receiving the HTML shell, or the
  // service worker would cache markup in place of images/scripts.
  app.get(/^\/(?!api\/|ws$|vendor\/).*/, (req, res, next) => {
    if (req.method !== 'GET') return next();
    if (path.extname(req.path)) return next();
    res.setHeader('Cache-Control', 'no-cache');
    return res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  // Anything that fell through (e.g. a missing image) gets a real 404.
  app.use((req, _res, next) => next(new AppError(404, 'NOT_FOUND', `Not found: ${req.method} ${req.path}`)));

  /* -------------------------------------------------------- error handler */
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (res.headersSent) return;
    let status = 500;
    let code = 'INTERNAL_ERROR';
    let message = 'Something went wrong on our side. Please try again.';
    let details;

    if (err instanceof AppError) {
      status = err.status;
      code = err.code;
      message = err.message;
      details = err.details;
    } else if (err.type === 'entity.parse.failed') {
      status = 400; code = 'INVALID_JSON'; message = 'The request body was not valid JSON.';
    } else if (err.type === 'entity.too.large') {
      status = 413; code = 'PAYLOAD_TOO_LARGE'; message = 'That request is too large.';
    } else if (db.isUniqueViolation(err)) {
      status = 409; code = 'DUPLICATE'; message = 'That record already exists.';
    }

    if (status >= 500) {
      logger.error('request.failed', {
        requestId: req.id,
        method: req.method,
        path: req.path,
        userId: req.user?.id,
        error: err.message,
        stack: config.isProd ? undefined : err.stack,
      });
    } else if (status !== 401 && status !== 403) {
      logger.debug('request.rejected', { requestId: req.id, path: req.path, code, status });
    }

    if (err.retryAfterSeconds) res.setHeader('Retry-After', String(err.retryAfterSeconds));
    res.status(status).json({
      error: { code, message, ...(details ? { details } : {}) },
      requestId: req.id,
    });
  });

  return app;
}

export { requireAuth, geoRate };
