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
    ssl: process.env.PG_SSL === 'false' ? false : /sslmode=(require|verify)/.test(config.databaseUrl) ? { rejectUnauthorized: false } : undefined,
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
