/**
 * Migration parity across dialects.
 *
 * Production runs Postgres; the tests here run SQLite. That asymmetry is how a
 * migration ships that works locally and fails on deploy — a `TIMESTAMPTZ`
 * column with no SQLite equivalent, a cascade that only one dialect supports,
 * an index added to one file and not the other.
 *
 * These checks read both files as text and compare what they actually declare,
 * which is the part that has to match. Dialect-specific spellings are allowed
 * and expected (`TIMESTAMPTZ` vs `TEXT`); the shape is not.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIR = path.join(ROOT, 'server/migrations');
const read = (dialect, file) => fs.readFileSync(path.join(DIR, dialect, file), 'utf8');

const dialects = ['postgres', 'sqlite'];

/** Files applied per dialect, in order. */
function migrationFiles(dialect) {
  return fs.readdirSync(path.join(DIR, dialect)).filter((f) => f.endsWith('.sql')).sort();
}

test('both dialects have exactly the same migration files', () => {
  const [pg, lite] = dialects.map(migrationFiles);
  assert.deepEqual(pg, lite, 'a migration that exists for one dialect only would fail on deploy');
  assert.ok(pg.includes('0001_init.sql'));
  assert.ok(pg.includes('0002_location_history.sql'));
});

test('every migration declares the same tables and columns in both dialects', () => {
  for (const file of migrationFiles('postgres')) {
    const pgTables = tablesOf(read('postgres', file));
    const liteTables = tablesOf(read('sqlite', file));
    assert.deepEqual(
      Object.keys(pgTables).sort(),
      Object.keys(liteTables).sort(),
      `${file}: table names differ between dialects`,
    );
    for (const table of Object.keys(pgTables)) {
      assert.deepEqual(
        pgTables[table],
        liteTables[table],
        `${file}: ${table} columns differ between dialects`,
      );
    }
  }
});

test('every index exists in both dialects', () => {
  for (const file of migrationFiles('postgres')) {
    const idx = (sql) => [...sql.matchAll(/CREATE\s+(?:UNIQUE\s+)?INDEX(?:\s+IF NOT EXISTS)?\s+(\w+)/gi)]
      .map((m) => m[1]).sort();
    assert.deepEqual(
      idx(read('postgres', file)),
      idx(read('sqlite', file)),
      `${file}: an index missing on one side means one dialect runs the sweep unindexed`,
    );
  }
});

test('location_history matches what locationHistory.js queries', () => {
  const sql = read('postgres', '0002_location_history.sql');
  const columns = tablesOf(sql).location_history;
  // Every column the service reads or writes. A rename in the SQL without the
  // service (or the reverse) fails at runtime, not at review.
  for (const col of ['id', 'family_server_id', 'member_id', 'latitude', 'longitude',
    'accuracy', 'heading', 'speed', 'recorded_at']) {
    assert.ok(columns.includes(col), `location_history is missing ${col}`);
  }

  const service = fs.readFileSync(path.join(ROOT, 'server/services/locationHistory.js'), 'utf8');
  for (const col of columns) {
    assert.ok(service.includes(col), `locationHistory.js never uses the ${col} column`);
  }
});

test('the trail table cascades from both parents', () => {
  for (const dialect of dialects) {
    const sql = read(dialect, '0002_location_history.sql');
    const block = sql.slice(sql.indexOf('CREATE TABLE IF NOT EXISTS location_history'));
    assert.match(block, /family_server_id\s+TEXT\s+NOT NULL\s+REFERENCES\s+family_servers\(id\)\s+ON DELETE CASCADE/i,
      `${dialect}: deleting a family must not orphan its trails`);
    assert.match(block, /member_id\s+TEXT\s+NOT NULL\s+REFERENCES\s+family_members\(id\)\s+ON DELETE CASCADE/i,
      `${dialect}: deleting a member must not orphan their trail`);
  }
});

/**
 * Table name -> ordered column names, for plain CREATE TABLE statements.
 *
 * Deliberately simple: these migrations are plain CREATE TABLE statements, and a
 * real SQL parser would hide the point — that the two files agree on the schema
 * a reader can see.
 */
function tablesOf(sql) {
  const out = {};
  const re = /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(\w+)\s*\(([\s\S]*?)\n\);/gi;
  let m;
  while ((m = re.exec(sql))) {
    const body = m[2];
    out[m[1]] = body
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('--'))
      .map((line) => line.split(/\s+/)[0].replace(/,$/, ''))
      .filter((name) => name && !/^(PRIMARY|UNIQUE|CONSTRAINT|FOREIGN|CHECK)$/i.test(name));
  }
  return out;
}
