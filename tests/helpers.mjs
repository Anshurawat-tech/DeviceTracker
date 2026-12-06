/**
 * Test helpers: boot an isolated app instance on a random port with a fresh
 * SQLite database, plus a cookie-aware HTTP client.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const TEST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'familycircle-test-'));

export const TEST_SESSION_SECRET = 'test-secret-please-change-0123456789abcdefghijklmnop';

export function setupEnv() {
  process.env.NODE_ENV = 'test';
  process.env.SQLITE_PATH = path.join(TEST_DIR, 'test.sqlite');
  process.env.DATA_DIR = TEST_DIR;
  process.env.SESSION_SECRET = TEST_SESSION_SECRET;
  process.env.CSRF_ENABLED = 'true';
  process.env.COOKIE_SECURE = 'false';
  process.env.LOG_LEVEL = 'error';
  process.env.GEOCODE_PROVIDER = 'none';
  process.env.ALLOWED_ORIGINS = '';
  process.env.RATE_LOGIN_ATTEMPTS = '5';
  process.env.RATE_LOGIN_WINDOW_MS = '60000';
  process.env.RATE_SIGNUP_PER_HOUR = '1000';
  process.env.RATE_GLOBAL_PER_MINUTE = '100000';
  process.env.DANGEROUSLY_RESET_CONFIG = '1';
}

/** A tiny cookie-jar HTTP client so tests behave like a browser. */
export class Client {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookies = new Map();
    this.csrf = null;
  }

  cookieHeader() {
    return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  absorb(response) {
    const raw = response.headers.getSetCookie?.() || [];
    for (const line of raw) {
      const [pair, ...attrs] = line.split(';');
      const idx = pair.indexOf('=');
      if (idx === -1) continue;
      const name = pair.slice(0, idx).trim();
      const value = pair.slice(idx + 1).trim();
      const expired = attrs.some((a) => /max-age=0/i.test(a.trim()));
      if (expired || value === '') this.cookies.delete(name);
      else this.cookies.set(name, value);
      if (name === 'fc_csrf' && value) this.csrf = decodeURIComponent(value);
    }
  }

  async request(method, pathname, { body, headers = {}, origin } = {}) {
    const init = { method, headers: { ...headers } };
    const cookie = this.cookieHeader();
    if (cookie) init.headers.Cookie = cookie;
    if (origin !== null) init.headers.Origin = origin || this.baseUrl;
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && this.csrf) {
      init.headers['X-CSRF-Token'] = this.csrf;
    }
    const res = await fetch(this.baseUrl + pathname, init);
    this.absorb(res);
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = null; }
    return { status: res.status, headers: res.headers, body: json, text };
  }

  get(path, opts) { return this.request('GET', path, opts); }
  post(path, body, opts) { return this.request('POST', path, { ...opts, body }); }
  patch(path, body, opts) { return this.request('PATCH', path, { ...opts, body }); }
  del(path, body, opts) { return this.request('DELETE', path, { ...opts, body }); }
}

let server = null;
let baseUrl = null;

export async function startTestServer() {
  const { createApp } = await import('../server/app.js');
  const { createRealtimeHub } = await import('../server/realtime.js');
  const app = await createApp();
  server = http.createServer(app);
  const hub = createRealtimeHub(server);
  app.set('realtime', hub);
  // Fresh login buckets per server instance so the suites stay independent.
  const { loginLimiter } = await import('../server/routes/auth.js');
  loginLimiter.hits.clear();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
  // Allow the ephemeral test origins (dev-mode allowlist is used otherwise).
  return { baseUrl, server, app, hub };
}

export async function stopTestServer() {
  if (!server) return;
  await new Promise((resolve) => server.close(resolve));
  server = null;
}

export function newClient() {
  return new Client(baseUrl);
}

// Test files run in PARALLEL processes against one database, so a random phone
// can collide with another file's — which surfaces as an occasional 400 from a
// test that expected 201 ("signup validation", roughly one run in three).
//
// A per-process block derived from the pid is not enough on its own: pids that
// differ by the modulo (e.g. 101 and 1101 with % 1000) land in the same block
// and collide again. So the block is seeded from pid AND a random offset, and a
// global registry is consulted so a number is never handed out twice even if
// two blocks do overlap. The counter keeps calls within a file unique.
const usedPhones = new Set();
const blockBase = 7000000000
  + (process.pid % 10000) * 100000
  + Math.floor(Math.random() * 100000);
let phoneCounter = 0;

export function uniquePhone(seed = 0) {
  for (let attempt = 0; attempt < 10000; attempt += 1) {
    phoneCounter += 1;
    const base = blockBase + (phoneCounter % 100000) * 7 + seed;
    const phone = `+91${base}`;
    if (!usedPhones.has(phone)) {
      usedPhones.add(phone);
      return phone;
    }
  }
  throw new Error('uniquePhone exhausted its range');
}

export const VALID_PASSWORD = 'FamilyCircle99';

/** Create an account and immediately discard the signup session. */
export async function createAccount({ name = 'Test User', phone = uniquePhone(), password = VALID_PASSWORD } = {}) {
  const client = newClient();
  const res = await signup(client, { name, phone, password });
  if (res.res.status !== 201) throw new Error(`account creation failed: ${res.res.status} ${res.res.text}`);
  // Drop the signup session so tests start from a clean "no devices" state.
  await client.post('/api/auth/logout', {});
  return { phone, password, userId: res.res.body.user.id };
}

export async function signup(client, { name = 'Test User', phone = uniquePhone(), password = VALID_PASSWORD, confirmPassword } = {}) {
  const res = await client.post('/api/auth/signup', { name, phone, password, confirmPassword: confirmPassword ?? password });
  return { res, phone, password };
}

/** A ready-to-use family: host client + approved member client. */
export async function makeFamily({ memberCount = 0 } = {}) {
  const host = newClient();
  const hostSignup = await signup(host, { name: 'Host Person' });
  if (hostSignup.res.status !== 201) throw new Error(`host signup failed: ${hostSignup.res.status} ${hostSignup.res.text}`);
  const created = await host.post('/api/family/create', { name: 'Test Family' });
  if (created.status !== 201) throw new Error(`create failed: ${created.status} ${created.text}`);
  const inviteCode = created.body.inviteCode;
  const familyId = created.body.familyId;

  const members = [];
  for (let i = 0; i < memberCount; i += 1) {
    const client = newClient();
    const s = await signup(client, { name: `Member ${'ABCDEFGH'[i % 8]}` });
    const join = await client.post('/api/family/join', { inviteCode });
    if (join.status !== 201) throw new Error(`join failed: ${join.status} ${join.text}`);
    const memberId = join.body.memberId;
    if (i === 0) {
      const approved = await host.post('/api/family/approve', { familyId, memberId });
      if (approved.status !== 200) throw new Error(`approve failed: ${approved.status} ${approved.text}`);
    }
    members.push({ client, phone: s.phone, memberId, userId: s.res.body?.user?.id });
  }
  return { host, hostPhone: hostSignup.phone, familyId, inviteCode, members };
}
