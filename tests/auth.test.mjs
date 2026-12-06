/** Authentication, session, CSRF and rate-limit tests. */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import { setupEnv, startTestServer, stopTestServer, newClient, signup, createAccount, uniquePhone, VALID_PASSWORD } from './helpers.mjs';

setupEnv();
before(startTestServer);
after(stopTestServer);

describe('health & config', () => {
  test('GET /api/health reports ok with database dialect', async () => {
    const client = newClient();
    const res = await client.get('/api/health');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'ok');
    assert.equal(res.body.database.ok, true);
    assert.ok(['sqlite', 'postgres'].includes(res.body.database.dialect));
    assert.equal(res.body.app, 'FamilyCircle');
  });

  test('GET /api/config never leaks secrets', async () => {
    const client = newClient();
    const res = await client.get('/api/config');
    assert.equal(res.status, 200);
    const text = res.text.toLowerCase();
    assert.ok(!text.includes('session_secret'));
    assert.ok(!text.includes('password'));
    assert.ok(!text.includes('api_key'));
    assert.ok(res.body.maps.street.url.includes('{z}'));
  });
});

describe('signup validation', () => {
  test('creates an account and sets secure HttpOnly cookies', async () => {
    const client = newClient();
    const { res } = await signup(client, { name: 'Aarav Sharma', phone: uniquePhone(1) });
    assert.equal(res.status, 201);
    assert.ok(res.body.user.id.startsWith('usr_'));
    assert.equal(res.body.user.name, 'Aarav Sharma');
    assert.ok(!('password' in res.body.user));
    assert.ok(!('password_hash' in res.body.user));

    const sessionCookie = res.headers.getSetCookie().find((c) => c.startsWith('fc_session='));
    assert.ok(sessionCookie, 'session cookie set');
    assert.match(sessionCookie, /HttpOnly/);
    assert.match(sessionCookie, /SameSite=Lax/);
    assert.match(sessionCookie, /Path=\//);
    // dev mode has COOKIE_SECURE=false; production validation enforces true
    assert.ok(res.body.csrfToken.length > 20);
  });

  test('rejects invalid phone numbers (too short, letters)', async () => {
    const client = newClient();
    const short = await client.post('/api/auth/signup', { name: 'A B', phone: '12345', password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    assert.equal(short.status, 400);
    assert.equal(short.body.error.code, 'VALIDATION_ERROR');
    assert.ok(short.body.error.details.fields.phone);

    const letters = await client.post('/api/auth/signup', { name: 'A B', phone: 'abcdefghij01', password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    assert.equal(letters.status, 400);
    assert.ok(letters.body.error.details.fields.phone);
  });

  test('rejects weak passwords for each rule', async () => {
    const client = newClient();
    const cases = [
      ['short1', 'at least 8 characters'],
      ['allpassword', 'one number'],
      ['1234567890', 'one letter'],
    ];
    for (const [pw, expected] of cases) {
      const res = await client.post('/api/auth/signup', {
        name: 'Weak Test', phone: uniquePhone(), password: pw, confirmPassword: pw,
      });
      assert.equal(res.status, 400, `password ${pw} should fail`);
      assert.equal(res.body.error.code, 'WEAK_PASSWORD');
      assert.ok(res.body.error.message.toLowerCase().includes(expected), `${pw}: ${res.body.error.message}`);
    }
  });

  test('rejects mismatched confirmation', async () => {
    const client = newClient();
    const res = await client.post('/api/auth/signup', {
      name: 'Mismatch Test', phone: uniquePhone(), password: VALID_PASSWORD, confirmPassword: 'Different123',
    });
    assert.equal(res.status, 400);
    assert.ok(res.body.error.details.fields.confirmPassword);
  });

  test('rejects duplicate phone numbers with a clear error', async () => {
    const phone = uniquePhone(7);
    const first = await signup(newClient(), { phone });
    assert.equal(first.res.status, 201);
    const dup = newClient();
    const res = await dup.post('/api/auth/signup', { name: 'Second Person', phone, password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, 'PHONE_TAKEN');
    assert.match(res.body.error.message, /already exists/i);
  });

  test('stores only a salted hash, never the password', async () => {
    const { res } = await signup(newClient(), { phone: uniquePhone(9) });
    const db = await import('../server/lib/db.js');
    const row = await db.get('SELECT password_hash FROM users WHERE id = ?', [res.body.user.id]);
    assert.ok(row.password_hash.startsWith('$scrypt$') || row.password_hash.startsWith('$pbkdf2-sha512$'));
    assert.ok(!row.password_hash.includes(VALID_PASSWORD));
  });

  test('normalizes equivalent phone formats to one account', async () => {
    // Was a hard-coded 9876123456. Fixed numbers are fine in a serial suite and
    // a landmine in a parallel one: any file that happens to draw the same digits
    // makes this 201 come back 409. The point of the test is the *format*, not
    // the number, so the digits are taken from the collision-proof generator and
    // the two spellings are built from them.
    const digits = uniquePhone(7).replace('+91', '');
    const plain = digits;
    const spaced = `+91 ${digits.slice(0, 5)} ${digits.slice(5)}`;
    const client = newClient();
    const res = await client.post('/api/auth/signup', { name: 'Format Test', phone: plain, password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    assert.equal(res.status, 201);
    assert.equal(res.body.user.phone, `+91${digits}`);
    const dup = newClient();
    const again = await dup.post('/api/auth/signup', { name: 'Format Two', phone: spaced, password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    assert.equal(again.status, 409);
  });
});

describe('login & sessions', () => {
  test('login with valid credentials returns csrf and session', async () => {
    const phone = uniquePhone(20);
    const created = await signup(newClient(), { phone });
    assert.equal(created.res.status, 201);

    const client = newClient();
    const res = await client.post('/api/auth/login', { phone, password: VALID_PASSWORD });
    assert.equal(res.status, 200);
    assert.equal(res.body.user.phone, phone);
    assert.ok(res.body.csrfToken);
    const me = await client.get('/api/auth/me');
    assert.equal(me.status, 200);
    assert.equal(me.body.user.phone, phone);
  });

  test('incorrect password is generic (no account enumeration)', async () => {
    const phone = uniquePhone(21);
    await signup(newClient(), { phone });
    const client = newClient();
    const res = await client.post('/api/auth/login', { phone, password: 'WrongPassword1' });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'INVALID_CREDENTIALS');
    assert.match(res.body.error.message, /incorrect phone number or password/i);
    assert.ok(!res.body.error.message.toLowerCase().includes('password is wrong'));
  });

  test('unknown account returns the same generic message', async () => {
    const client = newClient();
    const res = await client.post('/api/auth/login', { phone: uniquePhone(22), password: 'Whatever123' });
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, 'INVALID_CREDENTIALS');
  });

  test('login rejects malformed phone without leaking account existence', async () => {
    const client = newClient();
    const res = await client.post('/api/auth/login', { phone: '123', password: 'Whatever123' });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'INVALID_PHONE');
  });

  test('session persists across page-refresh style requests and last_used updates', async () => {
    const { phone } = await createAccount({ phone: uniquePhone(23) });
    const client = newClient();
    await client.post('/api/auth/login', { phone, password: VALID_PASSWORD });
    for (let i = 0; i < 3; i += 1) {
      const me = await client.get('/api/auth/me');
      assert.equal(me.status, 200);
    }
    const db = await import('../server/lib/db.js');
    const user = await db.get('SELECT id FROM users WHERE phone = ?', [phone]);
    const sessions = await db.all('SELECT * FROM sessions WHERE user_id = ?', [user.id]);
    assert.equal(sessions.length, 1);
    // token_hash must not equal the raw cookie value
    const rawToken = client.cookies.get('fc_session');
    assert.notEqual(sessions[0].token_hash, rawToken);
    assert.equal(sessions[0].token_hash.length, 64);
  });

  test('logout invalidates the session server-side', async () => {
    const phone = uniquePhone(24);
    await signup(newClient(), { phone });
    const client = newClient();
    await client.post('/api/auth/login', { phone, password: VALID_PASSWORD });
    const token = client.cookies.get('fc_session');
    assert.ok(token);
    const out = await client.post('/api/auth/logout', {});
    assert.equal(out.status, 200);
    const me = await client.get('/api/auth/me');
    assert.equal(me.status, 401);

    // replaying the old cookie must fail too
    const replay = newClient();
    replay.cookies.set('fc_session', token);
    const replayed = await replay.get('/api/auth/me');
    assert.equal(replayed.status, 401);
  });

  test('expired sessions are rejected and purged', async () => {
    const { phone } = await createAccount({ phone: uniquePhone(25) });
    const client = newClient();
    await client.post('/api/auth/login', { phone, password: VALID_PASSWORD });
    const db = await import('../server/lib/db.js');
    const user = await db.get('SELECT id FROM users WHERE phone = ?', [phone]);
    const before = await db.all('SELECT * FROM sessions WHERE user_id = ?', [user.id]);
    assert.equal(before.length, 1);
    await db.run('UPDATE sessions SET expires_at = ?, absolute_expires_at = ? WHERE user_id = ?', [
      new Date(Date.now() - 1000).toISOString(), new Date(Date.now() - 1000).toISOString(), user.id,
    ]);
    const me = await client.get('/api/auth/me');
    assert.equal(me.status, 401);
    const left = await db.all('SELECT * FROM sessions WHERE user_id = ?', [user.id]);
    assert.equal(left.length, 0, 'expired row deleted');
  });

  test('multiple devices get independent sessions', async () => {
    const { phone } = await createAccount({ phone: uniquePhone(26) });
    const deviceA = newClient();
    const deviceB = newClient();
    const a = await deviceA.post('/api/auth/login', { phone, password: VALID_PASSWORD });
    const b = await deviceB.post('/api/auth/login', { phone, password: VALID_PASSWORD });
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.notEqual(deviceA.cookies.get('fc_session'), deviceB.cookies.get('fc_session'));

    const sessions = await deviceA.get('/api/account/sessions');
    assert.equal(sessions.status, 200);
    assert.equal(sessions.body.sessions.length, 2);
    assert.equal(sessions.body.sessions.filter((s) => s.current).length, 1);

    await deviceA.post('/api/auth/logout', {});
    const stillB = await deviceB.get('/api/auth/me');
    assert.equal(stillB.status, 200, 'device B unaffected by device A logout');
  });

  test('password change requires current password and revokes other sessions', async () => {
    const { phone } = await createAccount({ phone: uniquePhone(27) });
    const a = newClient();
    const b = newClient();
    await a.post('/api/auth/login', { phone, password: VALID_PASSWORD });
    await b.post('/api/auth/login', { phone, password: VALID_PASSWORD });

    const wrong = await a.post('/api/auth/password', { currentPassword: 'Nope12345', newPassword: 'BrandNew99', confirmPassword: 'BrandNew99' });
    assert.equal(wrong.status, 401);
    assert.equal(wrong.body.error.code, 'INVALID_PASSWORD');

    const weak = await a.post('/api/auth/password', { currentPassword: VALID_PASSWORD, newPassword: 'short', confirmPassword: 'short' });
    assert.equal(weak.status, 400);

    const ok = await a.post('/api/auth/password', { currentPassword: VALID_PASSWORD, newPassword: 'BrandNew99', confirmPassword: 'BrandNew99' });
    assert.equal(ok.status, 200);
    assert.equal((await a.get('/api/auth/me')).status, 200, 'current device stays signed in');
    assert.equal((await b.get('/api/auth/me')).status, 401, 'other device signed out');
    const relogin = await newClient().post('/api/auth/login', { phone, password: 'BrandNew99' });
    assert.equal(relogin.status, 200);
  });
});

describe('CSRF & origin protection', () => {
  test('state-changing requests without CSRF token are rejected', async () => {
    const { phone } = await createAccount({ phone: uniquePhone(30) });
    const client = newClient();
    await client.post('/api/auth/login', { phone, password: VALID_PASSWORD });
    client.csrf = null; // simulate missing token
    const res = await client.post('/api/family/create', { name: 'Should Fail' });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'CSRF_MISSING');
  });

  test('a tampered CSRF token is rejected', async () => {
    const { phone } = await createAccount({ phone: uniquePhone(31) });
    const client = newClient();
    const login = await client.post('/api/auth/login', { phone, password: VALID_PASSWORD });
    client.csrf = `${login.body.csrfToken}x`;
    const res = await client.post('/api/family/create', { name: 'Nope' });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'CSRF_INVALID');
  });

  test('untrusted Origin is rejected on writes', async () => {
    const client = newClient();
    const res = await client.post('/api/auth/login', { phone: uniquePhone(), password: VALID_PASSWORD }, { origin: 'https://evil.example' });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'ORIGIN_NOT_ALLOWED');
  });

  test('CORS preflight only allows configured/dev origins', async () => {
    const client = newClient();
    const allowed = await client.request('OPTIONS', '/api/auth/login', { origin: 'http://localhost:9999' });
    assert.equal(allowed.status, 204);
    assert.equal(allowed.headers.get('access-control-allow-origin'), 'http://localhost:9999');
    assert.equal(allowed.headers.get('access-control-allow-credentials'), 'true');

    const denied = await client.request('OPTIONS', '/api/auth/login', { origin: 'https://evil.example' });
    assert.equal(denied.headers.get('access-control-allow-origin'), null);

    // a non-http(s) origin never gets CORS headers
    const weird = await client.request('OPTIONS', '/api/auth/login', { origin: 'null' });
    assert.equal(weird.headers.get('access-control-allow-origin'), null);
  });
});

describe('unauthorized access', () => {
  const protectedRoutes = [
    ['GET', '/api/auth/me'],
    ['GET', '/api/family/state'],
    ['GET', '/api/family/members'],
    ['GET', '/api/locations'],
    ['POST', '/api/location'],
    ['GET', '/api/safety/contacts'],
    ['GET', '/api/account/sessions'],
    ['GET', '/api/family/permissions'],
  ];

  for (const [method, path] of protectedRoutes) {
    test(`${method} ${path} requires authentication`, async () => {
      const client = newClient();
      const res = await client.request(method, path, { body: method === 'POST' ? { latitude: 1, longitude: 1 } : undefined });
      assert.equal(res.status, 401, `${method} ${path} -> ${res.status}`);
      assert.ok(res.body.error.code === 'UNAUTHORIZED' || res.body.error.code === 'SESSION_EXPIRED');
    });
  }

  test('forged session cookie is rejected', async () => {
    const client = newClient();
    client.cookies.set('fc_session', 'a'.repeat(43));
    const res = await client.get('/api/auth/me');
    assert.equal(res.status, 401);
  });

  test('unknown API routes return JSON 404, not HTML', async () => {
    const res = await newClient().get('/api/does-not-exist');
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, 'NOT_FOUND');
  });
});

describe('rate limiting', () => {
  test('too many failed logins are blocked with Retry-After', async () => {
    const { phone } = await createAccount({ phone: uniquePhone(40) });
    const client = newClient();
    let blocked = null;
    for (let i = 0; i < 12; i += 1) {
      const res = await client.post('/api/auth/login', { phone, password: 'WrongPass123' });
      if (res.status === 429) { blocked = res; break; }
    }
    assert.ok(blocked, 'login rate limit triggered');
    assert.equal(blocked.body.error.code, 'RATE_LIMITED');
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  });
});
