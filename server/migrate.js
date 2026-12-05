/** Applies versioned SQL migrations for the active dialect. */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { dialect, all, execScript, ensureMigrationsTable, appliedMigrations, recordMigration, markInitialized } from './lib/db.js';
import { logger } from './lib/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(__dirname, 'migrations', dialect);

export async function migrate({ silent = false } = {}) {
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
