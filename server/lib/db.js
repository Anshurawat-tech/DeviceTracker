/**
 * Database access layer.
 *
 * One tiny query interface with two interchangeable drivers:
 *   • Postgres  — when DATABASE_URL starts with postgres:// or postgresql://
 *   • SQLite    — embedded (node:sqlite) when DATABASE_URL is empty or sqlite:…
 *
 * Always parameterized. `?` placeholders are converted to $1…$n for Postgres.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { config } from '../config.js';
import { logger } from './logger.js';

export const dialect = /^postgres(ql)?:\/\//i.test(config.databaseUrl) ? 'postgres' : 'sqlite';

let sqlite;
let pool;
let initialized = false;

function ensureSqlite() {
  if (sqlite) return sqlite;
  fs.mkdirSync(path.dirname(config.sqlitePath), { recursive: true });
  // node:sqlite is available in Node 20.11+/22 — no native build step required.
  const { DatabaseSync } = nodeRequire('node:sqlite');
  sqlite = new DatabaseSync(config.sqlitePath);
  sqlite.exec('PRAGMA journal_mode = WAL;');
  sqlite.exec('PRAGMA foreign_keys = ON;');
  sqlite.exec('PRAGMA busy_timeout = 5000;');
  return sqlite;
}

/**
 * Decide TLS from the connection string.
 *
 * A hosted database (Neon, Supabase, Vercel Postgres, RDS) almost always wants
 * TLS and often says so only in its own docs, not in the URL — the Vercel/Neon
 * integration in particular can hand over a string with no `sslmode` at all. A
 * plaintext client meets a TLS-only server and the deployment fails to connect
 * with an opaque error on every request.
 *
 * So: honour an explicit sslmode; otherwise default to TLS for anything that is
 * not a loopback address. Local development keeps working without TLS, and
 * PG_SSL=false remains the escape hatch for an unusual private-network setup.
 *
 * rejectUnauthorized is false because managed providers present certificates
 * signed by their own CAs, which are not in Node's trust store.
 */
function sslFor(connectionString) {
  if (process.env.PG_SSL === 'false') return false;
  if (process.env.PG_SSL === 'true') return { rejectUnauthorized: false };
  const mode = /[?&]sslmode=([a-z]+)/i.exec(connectionString)?.[1]?.toLowerCase();
  if (mode === 'disable' || mode === 'allow' || mode === 'prefer') return false;
  if (mode === 'require' || mode === 'verify-ca' || mode === 'verify-full') return { rejectUnauthorized: false };
  let host = '';
  try { host = new URL(connectionString).hostname; } catch { /* handled below */ }
  if (!host) return undefined;
  if (/^(localhost|127\.0\.0\.1|\[::1\]|::1)$/.test(host)) return false;
  return { rejectUnauthorized: false };
}

/** The shared Postgres pool (lazily created). Exported so migrations can hold an advisory lock. */
export async function ensurePostgres() {
  if (pool) return pool;
  const pg = await import('pg');
  const Pool = pg.default?.Pool || pg.Pool;
  pool = new Pool({
    connectionString: config.databaseUrl,
    max: Number(process.env.PG_POOL_MAX || 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
    ssl: sslFor(config.databaseUrl),
  });
  pool.on('error', (err) => logger.error('postgres pool error', { error: err.message }));
  return pool;
}

// node:sqlite in ESM: require isn't defined, create it lazily.
const nodeRequire = createRequire(import.meta.url);

function toPostgresParams(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

/** Run a statement that returns rows. */
export async function all(sql, params = []) {
  if (dialect === 'postgres') {
    const p = await ensurePostgres();
    const res = await p.query(toPostgresParams(sql), params);
    return res.rows;
  }
  const db = ensureSqlite();
  const stmt = db.prepare(sql);
  return stmt.all(...params);
}

/** Run a statement and return the first row (or undefined). */
export async function get(sql, params = []) {
  const rows = await all(sql, params);
  return rows[0];
}

/** Run a statement that does not return rows. */
export async function run(sql, params = []) {
  if (dialect === 'postgres') {
    const p = await ensurePostgres();
    return p.query(toPostgresParams(sql), params);
  }
  const db = ensureSqlite();
  const stmt = db.prepare(sql);
  return stmt.run(...params);
}

/** Execute a multi-statement SQL script (used by migrations). */
export async function execScript(sql) {
  if (dialect === 'postgres') {
    const p = await ensurePostgres();
    return p.query(sql);
  }
  const db = ensureSqlite();
  return db.exec(sql);
}

/** Run several statements inside a transaction. */
export async function transaction(fn) {
  if (dialect === 'postgres') {
    const p = await ensurePostgres();
    const client = await p.connect();
    try {
      await client.query('BEGIN');
      const tx = {
        all: async (sql, params = []) => (await client.query(toPostgresParams(sql), params)).rows,
        get: async (sql, params = []) => (await client.query(toPostgresParams(sql), params)).rows[0],
        run: (sql, params = []) => client.query(toPostgresParams(sql), params),
      };
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  const db = ensureSqlite();
  db.exec('BEGIN IMMEDIATE');
  try {
    const tx = {
      all: async (sql, params = []) => db.prepare(sql).all(...params),
      get: async (sql, params = []) => db.prepare(sql).get(...params),
      run: async (sql, params = []) => db.prepare(sql).run(...params),
    };
    const result = await fn(tx);
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** Simple key/value store for migrations + app settings. */
export async function ensureMigrationsTable() {
  if (dialect === 'postgres') {
    await run(`CREATE TABLE IF NOT EXISTS migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`);
  } else {
    await run(`CREATE TABLE IF NOT EXISTS migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    )`);
  }
}

export async function appliedMigrations() {
  const rows = await all('SELECT id FROM migrations ORDER BY id ASC');
  return new Set(rows.map((r) => r.id));
}

export async function recordMigration(id) {
  await run('INSERT INTO migrations (id, applied_at) VALUES (?, ?)', [id, now()]);
}

/** Server-side timestamp in ISO-8601 UTC. All timestamps are stored as ISO strings. */
export function now(offsetMs = 0) {
  return new Date(Date.now() + offsetMs).toISOString();
}

export function isUniqueViolation(err) {
  if (!err) return false;
  return err.code === '23505' || err.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(err.message || '');
}

export async function healthcheck() {
  try {
    await get('SELECT 1 AS ok');
    return { ok: true, dialect };
  } catch (err) {
    return { ok: false, dialect, error: err.message };
  }
}

export async function close() {
  if (pool) await pool.end().catch(() => {});
  if (sqlite) {
    try { sqlite.close(); } catch { /* already closed */ }
    sqlite = null;
  }
  pool = null;
  initialized = false;
}

export function isInitialized() {
  return initialized;
}

export function markInitialized() {
  initialized = true;
}
