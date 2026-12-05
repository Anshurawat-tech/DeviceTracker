/**
 * Configuration loading tests.
 *
 * These exist because `.env` was documented but never actually read: every
 * setting in the example file was silently ignored. A regression here is
 * invisible at runtime, so it is pinned down explicitly.
 */
import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');

/** Run a snippet in a clean Node process rooted at the repo, with chosen env. */
function runNode(snippet, env = {}) {
  const baseEnv = { ...process.env };
  // Strip anything that would make the test depend on the developer's shell.
  for (const key of ['COOKIE_SECURE', 'PORT', 'NODE_ENV', 'SESSION_SECRET', 'FC_ENV_FILE',
    'ALLOWED_ORIGINS', 'APP_ORIGIN', 'DATABASE_URL', 'SQLITE_PATH', 'DATA_DIR']) {
    delete baseEnv[key];
  }
  return execFileSync(process.execPath, ['--input-type=module', '-e', snippet], {
    cwd: ROOT,
    env: { ...baseEnv, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

const tmpFiles = [];
function makeEnvFile(contents) {
  const file = path.join(os.tmpdir(), `fc-test-${Date.now()}-${Math.random().toString(36).slice(2)}.env`);
  fs.writeFileSync(file, contents);
  tmpFiles.push(file);
  return file;
}

after(() => {
  for (const f of tmpFiles) {
    try { fs.unlinkSync(f); } catch { /* ignore */ }
  }
});

describe('configuration', () => {
  test('.env in the project root is actually loaded', () => {
    const file = makeEnvFile('PORT=4321\nCSRF_ENABLED=true\n');
    const port = runNode(
      "import('./server/config.js').then(m => console.log(m.config.port));",
      { FC_ENV_FILE: file },
    );
    assert.equal(port, '4321', 'config.port should come from the .env file');
  });

  test('real environment variables win over .env', () => {
    const file = makeEnvFile('PORT=4321\n');
    const port = runNode(
      "import('./server/config.js').then(m => console.log(m.config.port));",
      { FC_ENV_FILE: file, PORT: '5555' },
    );
    assert.equal(port, '5555', 'an exported PORT must not be overridden by the file');
  });

  test('inline # comments in .env are not treated as values', () => {
    const file = makeEnvFile('COOKIE_SECURE=false   # must stay true in production\n');
    const value = runNode(
      "import('./server/config.js').then(m => console.log(m.config.cookieSecure));",
      { FC_ENV_FILE: file },
    );
    assert.equal(value, 'false');
  });

  test('a missing .env file is not fatal in development', () => {
    const value = runNode(
      "import('./server/config.js').then(m => console.log(m.config.env));",
      { FC_ENV_FILE: path.join(os.tmpdir(), 'definitely-not-here.env') },
    );
    assert.equal(value, 'development');
  });

  test('development defaults are safe to run over plain http', () => {
    // COOKIE_SECURE must default to false outside production, otherwise the
    // browser drops the session cookie and sign-in silently fails.
    const value = runNode(
      "import('./server/config.js').then(m => console.log(m.config.cookieSecure));",
      { FC_ENV_FILE: path.join(os.tmpdir(), 'definitely-not-here.env') },
    );
    assert.equal(value, 'false', 'plain-http development must not demand Secure cookies');
  });

  test('production refuses to start without a session secret', () => {
    assert.throws(() => {
      runNode(
        "import('./server/config.js').then(() => console.log('loaded'));",
        {
          NODE_ENV: 'production',
          COOKIE_SECURE: 'true',
          ALLOWED_ORIGINS: 'https://example.test',
          FC_ENV_FILE: path.join(os.tmpdir(), 'definitely-not-here.env'),
        },
      );
    }, /SESSION_SECRET|Invalid configuration/);
  });

  test('the shipped .env.example has COOKIE_SECURE commented out', () => {
    // This is the documented answer to "why does login bounce me back?" —
    // protect it so the example file cannot reintroduce the trap.
    const example = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    assert.ok(
      !/^COOKIE_SECURE=\s*true/m.test(example),
      '.env.example must not enable Secure cookies by default (breaks http://localhost)',
    );
  });
});
