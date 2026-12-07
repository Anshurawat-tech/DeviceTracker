/** Server entrypoint: HTTP + WebSocket + migration bootstrap. */
import http from 'node:http';
import { config, validateConfig } from './config.js';
import { logger } from './lib/logger.js';
import * as db from './lib/db.js';
import { createApp } from './app.js';
import { createRealtimeHub } from './realtime.js';
import { purgeExpiredSessions } from './services/authService.js';
import { purgeGeocodeCache } from './services/geocode.js';
import { sweepExpired as sweepLocationHistory } from './services/locationHistory.js';

async function main() {
  validateConfig();

  const app = await createApp();
  const server = http.createServer(app);
  const realtime = createRealtimeHub(server);
  app.set('realtime', realtime);

  /*
   * Periodic maintenance (sessions, geocode cache, location trail).
   *
   * The location sweep is a backstop, not the mechanism: the trail is trimmed
   * on every write and every read, so the 24-hour promise holds even if this
   * timer never fires. It exists so a table nobody is reading still gets
   * cleaned. On Vercel there is no long-lived process at all, which is exactly
   * why the trimming does not depend on this.
   */
  const maintenance = setInterval(async () => {
    try {
      await purgeExpiredSessions();
      await purgeGeocodeCache();
      const removed = await sweepLocationHistory();
      if (removed > 0) logger.debug('location_history.swept', { removed });
    } catch (err) {
      logger.warn('maintenance.failed', { error: err.message });
    }
  }, 10 * 60 * 1000);
  maintenance.unref?.();
  purgeExpiredSessions().catch(() => {});

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') logger.error(`port ${config.port} is already in use`);
    else logger.error('server.error', { error: err.message });
    process.exitCode = 1;
  });

  server.listen(config.port, config.host, () => {
    const database = db.dialect === 'postgres' ? 'PostgreSQL' : 'SQLite (embedded)';
    logger.info(`FamilyCircle listening on http://${config.host}:${config.port}`, {
      env: config.env,
      database,
      realtime: config.ws.path,
      geocoder: config.geocode.provider,
      origins: config.allowedOrigins.length ? config.allowedOrigins : 'dev (localhost + preview hosts)',
    });
    if (config.isProd && !config.notifications.provider.match(/^(twilio|textbelt|none)$/)) {
      logger.warn('unknown notification provider configured', { provider: config.notifications.provider });
    }
    // The single most confusing local-setup failure: COOKIE_SECURE=true over
    // plain HTTP makes the browser drop the session cookie, so login silently
    // bounces back to the sign-in screen. Say so at boot instead.
    if (config.cookieSecure && config.env !== 'production') {
      logger.warn(
        'COOKIE_SECURE=true in development — sign-in will fail over http://. '
        + 'Use https, or comment out COOKIE_SECURE in .env for local hosting.',
      );
    }
  });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`shutting down (${signal})`);
    clearInterval(maintenance);
    const force = setTimeout(() => process.exit(1), 10000);
    force.unref();
    await realtime.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    await db.close();
    process.exit(0);
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('unhandledRejection', (reason) => logger.error('unhandledRejection', { error: String(reason) }));
  process.on('uncaughtException', (err) => {
    logger.error('uncaughtException', { error: err.message, stack: config.isProd ? undefined : err.stack });
  });
}

main().catch((err) => {
  console.error('Fatal startup error:', err.message);
  process.exit(1);
});
