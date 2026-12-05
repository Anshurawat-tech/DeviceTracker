#!/usr/bin/env node
/**
 * End-to-end check of the *serverless* code path against a real Postgres.
 *
 * The unit tests boot the Express app directly and mostly exercise SQLite. This
 * drives the actual Vercel entrypoint (api/index.js) the way the platform does —
 * VERCEL=1, a postgres:// URL, one request per invocation — and asserts that the
 * deployment really works end to end: schema created by migrations, an account
 * created, a session cookie issued, and /api/health reporting Postgres.
 *
 *   DATABASE_URL=postgres://… node tools/verify-postgres-handler.mjs
 *
 * Exits non-zero on the first failed expectation, so it can gate a deploy.
 */
import assert from 'node:assert/strict';
import { createServer, request } from 'node:http';

const url = process.env.DATABASE_URL || '';
if (!/^postgres(ql)?:\/\//i.test(url)) {
  console.error('✖ DATABASE_URL must be a postgres:// URL');
  process.exit(1);
}

// The entrypoint decides what to do at import time, so these must be set first.
process.env.VERCEL = '1';
process.env.NODE_ENV = 'production';
process.env.SESSION_SECRET ||= 'verify-secret-0123456789abcdefghijklmnopqrstuvwxyz';
process.env.ALLOWED_ORIGINS = 'https://verify.local';
process.env.LOG_LEVEL = 'error';

const { default: handler } = await import('../api/index.js');

/**
 * Drive the handler over real HTTP.
 *
 * Faking req/res was a dead end: express.json() needs a genuine readable body
 * with content-length, and IncomingMessage._destroy needs a real socket. A real
 * server hand-off is also closer to what Vercel actually does, so the code path
 * under test is the production one.
 */
let PORT = 0;

export function startHarness() {
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      Promise.resolve(handler(req, res)).catch(() => {
        if (!res.headersSent) res.statusCode = 500;
        res.end();
      });
    });
    server.listen(0, '127.0.0.1', () => {
      PORT = server.address().port;
      resolve(server);
    });
  });
}

/**
 * Call the handler once, with a cookie jar, like a browser would.
 *
 * Uses node:http rather than fetch because Host is a forbidden header for fetch:
 * the request would arrive with `Host: 127.0.0.1:port`, which the app correctly
 * rejects in production (HOST_NOT_ALLOWED). Sending the real production Host is
 * what makes this an honest test of the deployed configuration.
 */
let jar = '';
let csrf = '';
function invoke({ method = 'GET', path = '/', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const reqHeaders = { host: 'verify.local', origin: 'https://verify.local', ...headers };
    if (jar) reqHeaders.cookie = jar;
    // Mutating requests are CSRF-guarded; the value comes from the fc_csrf cookie.
    if (csrf && !['GET', 'HEAD', 'OPTIONS'].includes(method)) reqHeaders['x-csrf-token'] = csrf;
    if (payload !== undefined) {
      reqHeaders['content-type'] = 'application/json';
      reqHeaders['content-length'] = Buffer.byteLength(payload);
    }
    const req = request(
      { host: '127.0.0.1', port: PORT, path, method, headers: reqHeaders },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const setCookies = res.headers['set-cookie'] || [];
          const keep = setCookies.map((c) => c.split(';')[0]).filter((c) => c && !/.=$/.test(c));
          if (keep.length) jar = keep.join('; ');
          const csrfCookie = keep.find((c) => c.startsWith('fc_csrf='));
          if (csrfCookie) csrf = decodeURIComponent(csrfCookie.slice('fc_csrf='.length));
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = text ? JSON.parse(text) : null; } catch { /* html */ }
          resolve({ status: res.statusCode, text, body: json, setCookies: [].concat(setCookies) });
        });
      },
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const server = await startHarness();

const results = [];
const check = (name, fn) => results.push({ name, fn });

const phone = `+9199${String(Math.floor(Math.random() * 90000000) + 10000000)}`;

check('GET /api/health reports Postgres and completed migrations', async () => {
  const res = await invoke({ path: '/api/health' });
  assert.equal(res.status, 200, `expected 200, got ${res.status}: ${res.text.slice(0, 200)}`);
  assert.equal(res.body.database.ok, true);
  assert.equal(res.body.database.dialect, 'postgres', 'the deployment is not using Postgres');
  assert.equal(res.body.migrations, true, 'migrations did not run on first request');
});

check('signup creates a real account and issues a session cookie', async () => {
  const res = await invoke({
    method: 'POST',
    path: '/api/auth/signup',
    headers: { 'content-type': 'application/json' },
    body: { name: 'Postgres Verify', phone, password: 'FamilyCircle99', confirmPassword: 'FamilyCircle99' },
  });
  assert.equal(res.status, 201, `signup failed: ${res.status} ${res.text.slice(0, 300)}`);
  const session = res.setCookies.find((c) => c.startsWith('fc_session='));
  assert.ok(session, `no session cookie was issued: ${JSON.stringify(res.setCookies)}`);
});

check('the session survives into the next invocation', async () => {
  const res = await invoke({ path: '/api/auth/me' });
  assert.ok([200].includes(res.status), `expected 200, got ${res.status}: ${res.text.slice(0, 200)}`);
  assert.equal(res.body.user?.name, 'Postgres Verify');
});

check('a family server can be created', async () => {
  const res = await invoke({
    method: 'POST',
    path: '/api/family/create',
    headers: { 'content-type': 'application/json' },
    body: { name: 'Verify Family' },
  });
  assert.equal(res.status, 201, `create failed: ${res.status} ${res.text.slice(0, 300)}`);
  assert.ok(res.body.inviteCode, 'no invite code returned');
});

check('duplicate signup is rejected with PHONE_TAKEN', async () => {
  const res = await invoke({
    method: 'POST',
    path: '/api/auth/signup',
    headers: { 'content-type': 'application/json' },
    body: { name: 'Dupe', phone, password: 'FamilyCircle99', confirmPassword: 'FamilyCircle99' },
  });
  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'PHONE_TAKEN');
});

let failed = 0;
for (const { name, fn } of results) {
  try {
    await fn();
    console.log(`✔ ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`✖ ${name}\n   ${err.message}`);
  }
}
console.log(`\n${results.length - failed}/${results.length} checks passed`);
server.close();
process.exit(failed ? 1 : 0);
