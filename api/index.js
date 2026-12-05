/**
 * Vercel entrypoint — exports the Express app as a serverless handler.
 *
 * Deliberately does NOT import server/index.js: that file opens an HTTP listener,
 * a WebSocket hub and a 10-minute maintenance timer, none of which are meaningful
 * inside a request-scoped function.
 *
 * Consequences of running on Vercel, handled explicitly below:
 *   • No WebSocket hub. The client's 15s location poll takes over, so locations
 *     still move between family members — just at polling latency, not instantly.
 *   • No persistent disk. SQLite cannot survive between invocations, so this
 *     refuses to start without a Postgres DATABASE_URL rather than silently
 *     writing a database that vanishes on the next request.
 *   • No in-process rate limiting across invocations. Exact global limits need a
 *     shared store; per-invocation limits here are best-effort by design.
 */
import { config, validateConfig, DATABASE_URL_VARS } from '../server/config.js';
import { createApp } from '../server/app.js';
import { logger } from '../server/lib/logger.js';

const isServerless = Boolean(process.env.VERCEL);
// config.databaseUrl is already resolved from DATABASE_URL or any of the
// variables a storage integration injects (see config.js → resolveDatabaseUrl).
const hasPostgres = /^postgres(ql)?:\/\//i.test(config.databaseUrl || '');

const MISSING_DB_MESSAGE = [
  'No Postgres database is configured for this deployment.',
  'Vercel has no persistent disk, so the embedded SQLite database cannot be used:',
  'every invocation would start from an empty schema and users would disappear.',
  'Add one with Project → Storage → Create Database (Vercel Postgres, Neon, Supabase …),',
  'or set DATABASE_URL to a postgres:// connection string',
  '(POSTGRES_URL and POSTGRES_PRISMA_URL are accepted too), then redeploy.',
  'See README → Deployment → Vercel.',
].join(' ');

let appPromise = null;

/**
 * Build the app once per warm instance. createApp() runs migrations, so this
 * happens on the first request of an instance rather than at module load — a
 * failing migration then surfaces as a 500 instead of killing the build.
 */
function boot() {
  if (!appPromise) {
    appPromise = createApp()
      .then((app) => {
        // No WebSocket hub exists here. Routes already use `?.` on this, so a
        // null hub degrades to "no push" and the REST polls do the work.
        app.set('realtime', null);
        return app;
      })
      .catch((err) => {
        appPromise = null; // let the next invocation retry a transient failure
        throw err;
      });
  }
  return appPromise;
}

function plainHandler(req, res, statusCode, body) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
  return undefined;
}

let handler;

if (isServerless && !hasPostgres) {
  // Fail loudly and usefully instead of letting the first write hit a read-only
  // filesystem (or write to /tmp, which is per-invocation and never shared).
  //
  // The static site is still served, so the deployment is browsable and the
  // message appears in context rather than as a bare JSON error on the root.
  logger.error('serverless.preflight_failed', {
    error: MISSING_DB_MESSAGE,
    looked_for: DATABASE_URL_VARS,
  });
} else {
  if (!hasPostgres) {
    logger.warn('serverless.using_sqlite', {
      warning: 'SQLite under Vercel is per-invocation and will not persist. Use Postgres.',
    });
  }
  validateConfig();

  handler = async (req, res) => {
    try {
      const app = await boot();
      return app(req, res);
    } catch (err) {
      logger.error('serverless.boot_failed', { error: err.message });
      if (res.headersSent) return undefined;
      return plainHandler(req, res, 500, {
        error: { code: 'BOOT_FAILED', message: 'The server could not start. Check the deployment logs.' },
      });
    }
  };
}

// Vercel serves public/ from the filesystem before rewrites run, so index.html,
// the JS, CSS and vendor assets are all served by the CDN and never reach this
// function. Only /api/* lands here — and without a database the honest answer is
// a 503 that names the missing variable. The UI stays browsable and shows it.
if (!handler) {
  handler = (req, res) => plainHandler(req, res, 503, {
    error: { code: 'DATABASE_NOT_CONFIGURED', message: MISSING_DB_MESSAGE },
  });
}

export default handler;
