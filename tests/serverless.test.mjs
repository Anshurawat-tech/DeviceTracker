/**
 * Vercel / serverless deployment contract.
 *
 * The deployment is easy to get subtly wrong in ways that only show up in
 * production: a legacy `builds` block that never publishes node_modules (so the
 * map library 404s), or SQLite on a filesystem that is wiped between invocations
 * (so accounts disappear). These tests pin the shape of the deployment.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (p) => JSON.parse(fs.readFileSync(path.join(ROOT, p), 'utf8'));

/* ------------------------------------------------------------- vercel.json */

test('vercel.json does not use the legacy builds block', () => {
  // With `builds`, Vercel publishes only the declared build outputs — files from
  // node_modules are never served, so /vendor/leaflet/leaflet.js 404s and the map
  // silently fails to load. The modern schema serves the output dir + function.
  const cfg = readJson('vercel.json');
  assert.equal('builds' in cfg, false, 'vercel.json still has a builds block');
  assert.equal('routes' in cfg, false, 'vercel.json still has legacy routes');
});

test('vercel.json routes every request to the function', () => {
  const cfg = readJson('vercel.json');
  assert.ok(Array.isArray(cfg.rewrites) && cfg.rewrites.length > 0, 'no rewrites defined');
  const catchAll = cfg.rewrites[cfg.rewrites.length - 1];
  assert.equal(catchAll.source, '/:path*', 'last rewrite must be the catch-all');
  assert.equal(catchAll.destination, '/api/index');
});

test('vercel.json runs the vendor copy at build time', () => {
  const cfg = readJson('vercel.json');
  // The build step is what puts the map library into public/vendor, which is the
  // only reason a static host can serve it at all.
  assert.match(cfg.buildCommand, /build\.js|copy-vendor/, 'buildCommand does not materialise vendor assets');
  assert.equal(cfg.outputDirectory, 'public');
});

test('vercel.json bundles the server and vendor modules into the function', () => {
  const cfg = readJson('vercel.json');
  const fn = cfg.functions?.['api/index.js'];
  assert.ok(fn, 'no function declared for api/index.js');
  assert.match(fn.includeFiles, /server\/\*\*/, 'server sources are not bundled');
  // Vendor is NOT bundled into the function on purpose: the build copies it to
  // public/vendor, which the CDN serves. Bundling it here would balloon the
  // function past Vercel's size limit for no benefit.
  assert.doesNotMatch(fn.includeFiles, /node_modules/, 'bundling node_modules bloats the function');
});

/* ------------------------------------------------- public/vendor contract */

test('copy-vendor produces exactly the files index.html references', async () => {
  // Run the real script, then assert every asset the page asks for exists.
  const { execFileSync } = await import('node:child_process');
  execFileSync(process.execPath, ['scripts/build.js'], { cwd: ROOT, stdio: 'pipe' });

  const required = [
    'vendor/leaflet/leaflet.js',
    'vendor/leaflet/leaflet.css',
    'vendor/maplibre/maplibre-gl.js',
    'vendor/maplibre/maplibre-gl.css',
  ];
  for (const rel of required) {
    const abs = path.join(ROOT, 'public', rel);
    assert.ok(fs.existsSync(abs), `missing ${rel} — the map library will 404 on a static host`);
    assert.ok(fs.statSync(abs).size > 1000, `${rel} looks truncated`);
  }

  // Fonts referenced by fonts.css must exist too, or the UI silently falls back.
  const fontsCss = fs.readFileSync(path.join(ROOT, 'public/styles/fonts.css'), 'utf8');
  const referenced = new Set([...fontsCss.matchAll(/url\('(\/vendor\/fonts\/[^']+)'\)/g)].map((m) => m[1]));
  assert.ok(referenced.size > 0, 'fonts.css declares no vendor fonts');
  for (const urlPath of referenced) {
    const abs = path.join(ROOT, 'public', urlPath.replace(/^\//, ''));
    assert.ok(fs.existsSync(abs), `fonts.css references ${urlPath} but it was not copied`);
  }
});

test('the build regenerates the PWA icons it needs', () => {
  // The icons are generated PNGs, not source files, so a deploy that cannot
  // upload binaries is only complete if the build recreates them.
  for (const rel of [
    'public/favicon.png',
    'public/icons/icon-192.png',
    'public/icons/icon-512.png',
    'public/icons/maskable-512.png',
    'public/icons/apple-touch-icon.png',
    'public/icons/favicon-32.png',
    'public/icons/favicon-64.png',
  ]) {
    const abs = path.join(ROOT, rel);
    assert.ok(fs.existsSync(abs), `missing ${rel} after build`);
    assert.ok(fs.statSync(abs).size > 200, `${rel} looks empty`);
  }
});

test('the manifest references icons that actually exist', () => {
  const manifest = readJson('public/manifest.webmanifest');
  const paths = (manifest.icons || []).map((i) => i.src);
  assert.ok(paths.length > 0, 'manifest declares no icons');
  for (const src of paths) {
    const rel = src.replace(/^\//, '');
    assert.ok(fs.existsSync(path.join(ROOT, 'public', rel)), `manifest references missing ${src}`);
  }
});

test('the vendor output stays small enough to deploy', () => {
  // Shipping whole dist folders is ~13 MB. Only referenced files should ship.
  const dir = path.join(ROOT, 'public', 'vendor');
  let bytes = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else bytes += fs.statSync(p).size;
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  assert.ok(bytes > 0, 'public/vendor is empty — run npm run build');
  assert.ok(bytes < 4 * 1024 * 1024, `public/vendor is ${(bytes / 1048576).toFixed(1)} MB; trim it`);
});

/* ---------------------------------------------------- serverless handler */

test('the handler refuses to boot without Postgres on Vercel', async () => {
  // Import the real entrypoint with VERCEL=1 and no DATABASE_URL in a child
  // process (module state is captured at import time, so it must be fresh).
  const { spawnSync } = await import('node:child_process');
  const script = `
    const mod = await import(${JSON.stringify(path.join(ROOT, 'api/index.js'))});
    const res = {
      statusCode: 0, headers: {},
      setHeader(k, v) { this.headers[k] = v; },
      end(b) { console.log(JSON.stringify({ status: this.statusCode, body: JSON.parse(b) })); },
    };
    await mod.default({ method: 'GET', url: '/api/health', headers: {} }, res);
  `;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: { ...process.env, VERCEL: '1', NODE_ENV: 'production', SESSION_SECRET: 'test-secret', DATABASE_URL: '' },
    encoding: 'utf8',
  });
  const line = out.stdout.trim().split('\n').filter(Boolean).pop();
  assert.ok(line, `handler produced no output. stderr: ${out.stderr.slice(0, 400)}`);
  const result = JSON.parse(line);
  assert.equal(result.status, 503, 'expected a 503 rather than running on ephemeral SQLite');
  assert.equal(result.body.error.code, 'DATABASE_NOT_CONFIGURED');
  assert.match(result.body.error.message, /Postgres/i);
});

test('a production deploy trusts its own Vercel origin', async () => {
  // Two failure modes this prevents: validateConfig() aborting because no
  // allowlist was set, and every sign-in 403ing because the allowlist named a
  // host the deployment does not actually serve.
  const { spawnSync } = await import('node:child_process');
  const script = `
    const { config, isOriginAllowed, validateConfig } = await import(${JSON.stringify(path.join(ROOT, 'server/config.js'))});
    validateConfig();
    console.log(JSON.stringify({
      origins: config.allowedOrigins,
      own: isOriginAllowed('https://familycircle-demo.vercel.app'),
      evil: isOriginAllowed('https://evil.example.com'),
    }));
  `;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: ROOT,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      SESSION_SECRET: 'test-secret',
      VERCEL_URL: 'familycircle-demo.vercel.app',
      ALLOWED_ORIGINS: '',
      APP_ORIGIN: '',
    },
    encoding: 'utf8',
  });
  const line = out.stdout.trim().split('\n').filter(Boolean).pop();
  assert.ok(line, `config produced no output. stderr: ${out.stderr.slice(0, 300)}`);
  const result = JSON.parse(line);
  assert.ok(result.origins.includes('https://familycircle-demo.vercel.app'));
  assert.equal(result.own, true, 'the deployment cannot talk to itself');
  assert.equal(result.evil, false, 'an unrelated origin was trusted');
});

test('the handler exports a callable, not a listener', async () => {
  const source = fs.readFileSync(path.join(ROOT, 'api/index.js'), 'utf8');
  assert.match(source, /export default handler/);
  // It must not import the server entrypoint, which opens a port and a WS hub.
  assert.doesNotMatch(source, /from '\.\.\/server\/index\.js'/,
    'api/index.js must not start the long-running server');
});

/* ------------------------------------------------------- entry page shape */

test('the entry page stays simple: no marketing column, one clear action', async () => {
  // A standing requirement: someone who lands here should see a phone field and
  // a button, not a pitch. This guards against the two-column hero coming back.
  const { JSDOM } = await import('jsdom');
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const doc = new JSDOM(html).window.document;
  const auth = doc.getElementById('auth-screen');
  assert.ok(auth, 'auth screen missing');

  assert.equal(auth.querySelector('.auth-aside'), null, 'marketing aside is back');
  assert.ok(auth.querySelector('.auth-hero h1'), 'missing a single hero headline');
  assert.equal(auth.querySelectorAll('.auth-step').length, 3, 'expected exactly 3 "how it works" steps');
  assert.ok(auth.querySelector('.auth-consent'), 'the consent notice was removed');

  // Both forms must remain functional.
  for (const id of ['login-phone', 'login-password', 'login-submit',
    'signup-name', 'signup-phone', 'signup-password', 'signup-confirm', 'signup-submit']) {
    assert.ok(doc.getElementById(id), `missing #${id}`);
  }
});

test('the entry page states that membership is approved by the host', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  // The reference site's "locate any number" pitch must not creep in: this app
  // only shares location between members the host has approved, and the page
  // has to say so plainly.
  assert.match(html, /host approves/i, 'the entry page no longer explains that the host approves members');
  assert.doesNotMatch(html, /track (any|someone)|locate any/i, 'entry page implies tracking without consent');
});

/* ------------------------------------------------- database URL resolution */

test('a storage integration variable is used when DATABASE_URL is absent', async () => {
  // "Connect Store" in the Vercel dashboard injects POSTGRES_URL, not
  // DATABASE_URL. Reading only DATABASE_URL meant a linked database looked
  // ignored and the deployment kept answering DATABASE_NOT_CONFIGURED.
  const { spawnSync } = await import('node:child_process');
  const probe = `
    const { config } = await import(${JSON.stringify(path.join(ROOT, 'server/config.js'))});
    console.log(JSON.stringify({ url: config.databaseUrl, from: config.databaseUrlVariable }));
  `;
  for (const [variable, url] of [
    ['DATABASE_URL', 'postgres://u:p@a.example.com:5432/db'],
    ['POSTGRES_URL', 'postgres://u:p@b.example.com:5432/db'],
    ['POSTGRES_PRISMA_URL', 'postgresql://u:p@c.example.com:5432/db?pgbouncer=true'],
    ['POSTGRES_URL_NON_POOLING', 'postgres://u:p@d.example.com:5432/db'],
  ]) {
    const env = { ...process.env, NODE_ENV: 'test', DATABASE_URL: '', POSTGRES_URL: '', POSTGRES_PRISMA_URL: '', POSTGRES_URL_NON_POOLING: '' };
    env[variable] = url;
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: ROOT, env, encoding: 'utf8' });
    const line = out.stdout.trim().split('\n').filter(Boolean).pop();
    assert.ok(line, `${variable}: no output. stderr: ${out.stderr.slice(0, 300)}`);
    const result = JSON.parse(line);
    assert.equal(result.url, url, `${variable} was ignored`);
    assert.equal(result.from, variable);
  }
});

test('an explicit DATABASE_URL beats what a store injects', async () => {
  // Someone who overrides the connection string by hand must win over a store.
  const { spawnSync } = await import('node:child_process');
  const probe = `
    const { resolveDatabaseUrl } = await import(${JSON.stringify(path.join(ROOT, 'server/config.js'))});
    console.log(JSON.stringify(resolveDatabaseUrl({
      DATABASE_URL: 'postgres://explicit@x/db',
      POSTGRES_URL: 'postgres://store@y/db',
    })));
  `;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: ROOT, env: process.env, encoding: 'utf8' });
  const line = out.stdout.trim().split('\n').filter(Boolean).pop();
  assert.ok(line, `no output. stderr: ${out.stderr.slice(0, 300)}`);
  assert.equal(JSON.parse(line).url, 'postgres://explicit@x/db');
});

test('a sqlite: override still works when no postgres variable is set', async () => {
  // Non-postgres values must not be mistaken for a connection string.
  const { spawnSync } = await import('node:child_process');
  const probe = `
    const { resolveDatabaseUrl } = await import(${JSON.stringify(path.join(ROOT, 'server/config.js'))});
    console.log(JSON.stringify(resolveDatabaseUrl({ DATABASE_URL: 'sqlite:/tmp/x.sqlite', POSTGRES_URL: '' })));
  `;
  const out = spawnSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: ROOT, env: process.env, encoding: 'utf8' });
  const line = out.stdout.trim().split('\n').filter(Boolean).pop();
  assert.ok(line, `no output. stderr: ${out.stderr.slice(0, 300)}`);
  assert.equal(JSON.parse(line).url, 'sqlite:/tmp/x.sqlite');
});

test('migrations take an advisory lock so parallel cold starts cannot collide', async () => {
  // Without the lock, two instances applying 0001_init.sql at once made one fail
  // with "duplicate key value violates unique constraint pg_type_typname_nsp_index".
  const source = fs.readFileSync(path.join(ROOT, 'server/migrate.js'), 'utf8');
  assert.match(source, /pg_advisory_lock/, 'migrations no longer take an advisory lock');
  assert.match(source, /pg_advisory_unlock/, 'the advisory lock is never released');
});

test('the websocket listener is attached before the first database query', async () => {
  // A ping sent the moment the socket opened was dropped when the handler was
  // registered after awaiting the family list — reliably so on Postgres.
  const source = fs.readFileSync(path.join(ROOT, 'server/realtime.js'), 'utf8');
  const listenerAt = source.indexOf("ws.on('message'");
  const firstAwaitAt = source.indexOf('await familyService.listFamilies');
  assert.ok(listenerAt !== -1, 'no message listener found');
  assert.ok(firstAwaitAt !== -1, 'listFamilies call not found');
  assert.ok(listenerAt < firstAwaitAt, 'the message listener is registered after an await, so early messages are lost');
});

test('a hosted database gets TLS even without sslmode in the URL', async () => {
  // A Vercel/Neon integration string often carries no sslmode. Failing to use
  // TLS against a TLS-only server makes every request error out, so the default
  // for a non-loopback host must be TLS — while local development stays plain.
  const { spawnSync } = await import('node:child_process');
  const probe = `
    const { ensurePostgres, close } = await import(${JSON.stringify(path.join(ROOT, 'server/lib/db.js'))});
    const pool = await ensurePostgres();
    console.log(JSON.stringify(pool.options.ssl));
    await close();
  `;
  const cases = [
    ['postgresql://u:p@ep-cool-1.us-east-2.aws.neon.tech/db', { rejectUnauthorized: false }, 'remote host'],
    ['postgresql://u:p@db.example.com/db?sslmode=disable', false, 'sslmode=disable'],
    ['postgresql://postgres@127.0.0.1:5432/db', false, 'loopback'],
  ];
  for (const [url, expected, label] of cases) {
    const out = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: url, SESSION_SECRET: 'x'.repeat(40), PG_SSL: '' },
      encoding: 'utf8',
    });
    const line = out.stdout.trim().split('\n').filter(Boolean).pop();
    assert.ok(line, `${label}: no output. stderr: ${out.stderr.slice(0, 300)}`);
    assert.deepEqual(JSON.parse(line), expected, `${label} resolved to the wrong ssl mode`);
  }
});

test('an HTML response from the API names the real cause', async () => {
  // A deployment behind a login wall serves the static files fine but answers
  // every /api call with a sign-in page. The old code parsed null and showed
  // "Request failed (200)", which sends people looking at the wrong thing.
  const source = fs.readFileSync(path.join(ROOT, 'public/js/api.js'), 'utf8');
  assert.match(source, /NOT_JSON/, 'the client no longer detects a non-JSON response');
  assert.match(source, /login wall|Deployment Protection/i,
    'the error no longer explains that the site may be behind a login wall');
});
