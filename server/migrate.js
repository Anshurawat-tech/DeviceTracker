/** Applies versioned SQL migrations for the active dialect. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { dialect, all, execScript, ensureMigrationsTable, appliedMigrations, recordMigration, markInitialized, ensurePostgres } from './lib/db.js';
import { logger } from './lib/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, 'migrations', dialect);

/**
 * Postgres advisory lock key for migrations.
 *
 * Serverless platforms boot many instances in parallel, and a cold start runs
 * migrations on the first request. Two instances applying 0001_init.sql at the
 * same instant both see it as pending and both execute it; `CREATE TABLE IF NOT
 * EXISTS` is not atomic against a concurrent identical statement, so one loses
 * with `duplicate key value violates unique constraint "pg_type_typname_nsp_index"`.
 * With N cold instances the odds of at least one losing are high, and the loser
 * answers 500 to whatever request happened to arrive first.
 *
 * An advisory lock serialises the migration run: whoever holds it migrates, and
 * everyone else waits and then finds the schema already applied.
 */
const MIGRATION_LOCK_KEY = 4815162342;

export async function migrate({ silent = false } = {}) {
  if (dialect === 'postgres') {
    const pool = await ensurePostgres();
    const client = await pool.connect();
    try {
      // Session-level lock: held for exactly this connection, released in finally.
      await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_KEY]);
      return await runMigrations({ silent });
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_KEY]).catch(() => {});
      client.release();
    }
  }
  return runMigrations({ silent });
}

async function runMigrations({ silent = false } = {}) {
  await ensureMigrationsTable();
  const applied = await appliedMigrations();
  if (!fs.existsSync(MIGRATIONS_DIR)) throw new Error(`Missing migrations directory: ${MIGRATIONS_DIR}`);
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
  const pending = files.filter((f) => !applied.has(f));
  for (const file of pending) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    try {
      await execScript(sql);
      await recordMigration(file);
      if (!silent) logger.info(`migration applied: ${file}`, { dialect });
    } catch (err) {
      // A migration that raced another process while we waited for the lock is
      // not an error: re-check whether the schema is already in place.
      const already = await appliedMigrations().catch(() => new Set());
      if (already.has(file)) continue;
      logger.error(`migration failed: ${file}`, { dialect, error: err.message });
      throw err;
    }
  }
  markInitialized();
  if (!silent && pending.length === 0) logger.debug('database schema up to date', { dialect });
  return { dialect, applied: pending };
}

export async function countUsers() {
  const row = await all('SELECT COUNT(*) AS c FROM users');
  return Number(row?.[0]?.c || 0);
}

// Allow `npm run migrate` directly.
if (process.argv[1] && process.argv[1].endsWith('migrate.js')) {
  migrate()
    .then(({ dialect: d, applied }) => {
      console.log(`✔ migrations complete (${d})${applied.length ? ` — applied ${applied.length}` : ' — already up to date'}`);
    })
    .catch((err) => {
      console.error('✖ migration error:', err.message);
      process.exit(1);
    });
}

export { config };
