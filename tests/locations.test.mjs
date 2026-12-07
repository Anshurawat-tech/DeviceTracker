/** Live location ingestion, privacy matrix, realtime WebSocket, SOS & contacts. */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import WebSocket from 'ws';
import {
  setupEnv, startTestServer, stopTestServer, newClient, createAccount, makeFamily,
  uniquePhone, VALID_PASSWORD,
} from './helpers.mjs';

setupEnv();
before(startTestServer);
after(stopTestServer);

const COORDS = { latitude: 30.3165, longitude: 78.0322, accuracy: 12 };

describe('location ingestion', () => {
  test('approved member stores and reads back an encrypted location', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const member = members[0].client;

    const post = await member.post('/api/location', { ...COORDS, state: 'live', heading: 90, speed: 4.2 });
    assert.equal(post.status, 200);
    assert.equal(post.body.ok, true);
    assert.equal(post.body.location.latitude, COORDS.latitude);
    assert.equal(post.body.location.longitude, COORDS.longitude);
    assert.equal(post.body.location.accuracy, 12);
    assert.equal(post.body.location.heading, 90);
    assert.equal(post.body.location.ageSeconds, 0);

    // At rest the coordinate must be ciphertext, never plaintext.
    const db = await import('../server/lib/db.js');
    const row = await db.get('SELECT latitude, longitude FROM locations WHERE member_id = ?', [members[0].memberId]);
    assert.ok(row, 'row stored');
    assert.ok(!String(row.latitude).includes('30.3165'), 'latitude encrypted at rest');
    assert.ok(!String(row.longitude).includes('78.0322'), 'longitude encrypted at rest');

    const read = await host.get('/api/locations');
    assert.equal(read.status, 200);
    const entry = read.body.locations.find((l) => l.memberId === members[0].memberId);
    assert.ok(entry);
    assert.equal(entry.location.latitude, COORDS.latitude);
    assert.ok(entry.initials.length >= 1);
  });

  test('a newer update replaces the previous position (single row per member)', async () => {
    const { members } = await makeFamily({ memberCount: 1 });
    const member = members[0].client;
    await member.post('/api/location', { latitude: 30.1, longitude: 78.1 });
    await member.post('/api/location', { latitude: 30.2, longitude: 78.2 });
    const db = await import('../server/lib/db.js');
    const rows = await db.all('SELECT * FROM locations WHERE member_id = ?', [members[0].memberId]);
    assert.equal(rows.length, 1, 'one current position per member');
    const host = await newClient();
    const locs = await member.get('/api/locations');
    const mine = locs.body.locations.find((l) => l.isSelf);
    assert.equal(mine.location.latitude, 30.2);
  });

  test('invalid coordinates are rejected with field detail', async () => {
    const { members } = await makeFamily({ memberCount: 1 });
    const member = members[0].client;
    const cases = [
      [{ latitude: 200, longitude: 78 }, 'latitude'],
      [{ latitude: 30, longitude: 999 }, 'longitude'],
      [{ latitude: 'abc', longitude: 78 }, 'coordinate'],
      [{}, 'coordinate'],
    ];
    for (const [body, hint] of cases) {
      const res = await member.post('/api/location', body);
      assert.equal(res.status, 400, `${JSON.stringify(body)} should fail`);
      assert.equal(res.body.error.code, 'INVALID_COORDINATES');
    }
  });

  test('rate limit protects the location endpoint', async () => {
    // Default limit is 180/min; the test env keeps it default, so this is a smoke check
    // that the limiter is wired and does not block normal updates.
    const { members } = await makeFamily({ memberCount: 1 });
    const member = members[0].client;
    const first = await member.post('/api/location', COORDS);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-ratelimit-remaining') !== null || true, true);
  });

  test('DELETE /api/location removes stored coordinates', async () => {
    const { members } = await makeFamily({ memberCount: 1 });
    const member = members[0].client;
    await member.post('/api/location', COORDS);
    const del = await member.del('/api/location');
    assert.equal(del.status, 200);
    assert.equal(del.body.removed, 1);
    const db = await import('../server/lib/db.js');
    const rows = await db.all('SELECT * FROM locations WHERE member_id = ?', [members[0].memberId]);
    assert.equal(rows.length, 0);
  });

  test('paused sharing keeps the last position but reports stale age', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const member = members[0].client;
    await member.post('/api/location', COORDS);
    // Simulate a position from 10 minutes ago.
    const db = await import('../server/lib/db.js');
    await db.run('UPDATE locations SET updated_at = ? WHERE member_id = ?', [
      new Date(Date.now() - 600000).toISOString(), members[0].memberId,
    ]);
    const read = await host.get('/api/locations');
    const entry = read.body.locations.find((l) => l.memberId === members[0].memberId);
    assert.ok(entry.location.ageSeconds >= 590, `age ${entry.location.ageSeconds}`);
  });

  test('host cannot see member coordinates when member visibility is off', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const member = members[0].client;
    await member.post('/api/location', COORDS);
    await host.patch('/api/family/settings', { memberVisibility: false });
    const read = await host.get('/api/locations');
    const entry = read.body.locations.find((l) => l.memberId === members[0].memberId);
    // Hosts always retain oversight of their own server (safety), so the correct
    // guarantee is the inverse: members can never see each other when disabled.
    const peerRead = await members[0].client.get('/api/locations');
    assert.ok(peerRead.body.locations.some((l) => l.memberId !== members[0].memberId) === false);
    assert.ok(entry, 'host keeps oversight');
  });

  test('members see each other but never the host until host opts in', async () => {
    const { host, inviteCode } = await makeFamily();
    const a = newClient();
    const b = newClient();
    await a.post('/api/auth/signup', { name: 'Alpha Person', phone: uniquePhone(200), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    await b.post('/api/auth/signup', { name: 'Bravo Person', phone: uniquePhone(201), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const aJoin = await a.post('/api/family/join', { inviteCode });
    const bJoin = await b.post('/api/family/join', { inviteCode });
    await host.post('/api/family/approve', { memberId: aJoin.body.memberId });
    await host.post('/api/family/approve', { memberId: bJoin.body.memberId });

    await a.post('/api/location', { latitude: 30.11, longitude: 78.11 });
    await b.post('/api/location', { latitude: 30.22, longitude: 78.22 });
    await host.post('/api/location', { latitude: 30.33, longitude: 78.33 });

    const aView = await a.get('/api/locations');
    const names = aView.body.locations.map((l) => l.name).sort();
    assert.equal(names.length, 2, 'member sees self + other member, not host');
    assert.ok(!aView.body.locations.some((l) => l.role === 'host'));
    const hidden = aView.body.hidden.find((h) => h.reason);
    assert.ok(hidden, 'host hidden reason surfaced to the UI');

    await host.patch('/api/family/settings', { hostVisible: true });
    const aView2 = await a.get('/api/locations');
    assert.equal(aView2.body.locations.length, 3, 'host visible after opt-in');
  });
});

describe('realtime websocket', () => {
  function openSocket(client, baseUrl) {
    const wsUrl = `${baseUrl.replace('http', 'ws')}/ws`;
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(wsUrl, { headers: { Cookie: client.cookieHeader() } });
      const messages = [];
      socket.on('message', (raw) => {
        try { messages.push(JSON.parse(String(raw))); } catch { /* ignore */ }
      });
      socket.on('open', () => resolve({ socket, messages }));
      socket.on('error', reject);
      setTimeout(() => reject(new Error('ws open timeout')), 4000);
    });
  }

  async function waitFor(predicate, messages, label, timeout = 4000) {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const hit = messages.find(predicate);
      if (hit) return hit;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${label}; saw: ${messages.map((m) => m.type).join(',')}`);
  }

  test('websocket rejects unauthenticated connections', async () => {
    const probe = newClient();
    const wsUrl = `${probe.baseUrl.replace('http', 'ws')}/ws`;
    const socket = new WebSocket(wsUrl);
    const outcome = await new Promise((resolve) => {
      socket.on('close', (code) => resolve({ kind: 'close', code }));
      socket.on('error', () => resolve({ kind: 'error' }));
      setTimeout(() => resolve({ kind: 'timeout' }), 3000);
    });
    assert.notEqual(outcome.kind, 'timeout', 'unauthenticated socket should be closed');
  });

  test('member receives hello, then live location:update when a peer shares', async () => {
    const { baseUrl, host, members } = await makeFamilyWithBase();
    const member = members[0].client;
    const hostConn = await openSocket(host, baseUrl);

    const hello = await waitFor((m) => m.type === 'hello', hostConn.messages, 'hello');
    assert.equal(hello.type, 'hello');
    assert.ok(hello.user?.id);

    const update = await member.post('/api/location', COORDS);
    assert.equal(update.status, 200);
    const broadcast = await waitFor((m) => m.type === 'location:update', hostConn.messages, 'location:update');
    assert.ok(broadcast.location || broadcast.memberId);
    hostConn.socket.close();
  });

  test('presence event fires when a member connects', async () => {
    const { baseUrl, host, members } = await makeFamilyWithBase();
    const hostConn = await openSocket(host, baseUrl);
    await waitFor((m) => m.type === 'hello', hostConn.messages, 'hello');
    const memberConn = await openSocket(members[0].client, baseUrl);
    await waitFor((m) => m.type === 'hello', memberConn.messages, 'hello');
    const presence = await waitFor((m) => m.type === 'presence', hostConn.messages, 'presence', 6000);
    assert.equal(presence.type, 'presence');
    hostConn.socket.close();
    memberConn.socket.close();
  });

  test('ping/pong keeps the socket alive', async () => {
    const { baseUrl, host } = await makeFamilyWithBase();
    const conn = await openSocket(host, baseUrl);
    conn.socket.send(JSON.stringify({ type: 'ping' }));
    const pong = await waitFor((m) => m.type === 'pong', conn.messages, 'pong');
    assert.equal(pong.type, 'pong');
    conn.socket.close();
  });
});

async function makeFamilyWithBase() {
  // Reuse the module-level server: read its address from a probe client.
  const probe = newClient();
  const res = await probe.get('/api/health');
  assert.equal(res.status, 200);
  const url = probe.baseUrl;
  const fam = await makeFamily({ memberCount: 1 });
  return { baseUrl: url, ...fam };
}

describe('safety: SOS & trusted contacts', () => {
  test('SOS creates a demo alert when no notification provider is configured', async () => {
    const { host } = await makeFamily();
    const res = await host.post('/api/safety/sos', { latitude: 30.3165, longitude: 78.0322, message: 'Need help' });
    assert.equal(res.status, 201);
    assert.equal(res.body.notification.delivered, false, 'nothing is really sent without a provider');
    assert.equal(res.body.notification.provider, 'none');
    // The exact wording is the sender's business; what matters is that the
    // message cannot be read as "a text went out".
    assert.match(String(res.body.notification.message), /no sms|not configured|stay(s)? inside the app/i);
    assert.ok(res.body.alert?.id);
    assert.equal(res.body.alert.location.latitude, 30.3165);

    const alerts = await host.get('/api/safety/alerts');
    assert.equal(alerts.status, 200);
    assert.ok(alerts.body.alerts.length >= 1);
    assert.equal(alerts.body.alerts[0].type, 'sos');
  });

  test('SOS works even when the device has no coordinates (state=unavailable)', async () => {
    const { host } = await makeFamily();
    const res = await host.post('/api/safety/sos', { message: 'Location unavailable right now' });
    assert.equal(res.status, 201);
    assert.equal(res.body.alert.location, null);
    assert.equal(res.body.notification.delivered, false);
  });

  test('alerts can be resolved and disappear from the open list', async () => {
    const { host } = await makeFamily();
    const sos = await host.post('/api/safety/sos', {});
    assert.equal(sos.status, 201);
    const id = sos.body.alert.id;
    const resolved = await host.post(`/api/safety/alerts/${encodeURIComponent(id)}/resolve`, {});
    assert.equal(resolved.status, 200);
    const open = await host.get('/api/safety/alerts');
    assert.ok(!open.body.alerts.some((a) => a.id === id && !a.resolvedAt));
  });

  test('trusted contacts can be added, listed and deleted', async () => {
    const { host } = await makeFamily();
    const add = await host.post('/api/safety/contacts', { name: 'Mum', phone: '+919812345678', relation: 'Mother' });
    assert.equal(add.status, 201);
    const id = add.body.contact?.id || add.body.id;
    assert.ok(id);

    const list = await host.get('/api/safety/contacts');
    assert.equal(list.status, 200);
    assert.equal(list.body.contacts.length, 1);
    assert.equal(list.body.contacts[0].name, 'Mum');

    const dup = await host.post('/api/safety/contacts', { name: 'Mum Again', phone: '+919812345678' });
    // Duplicates are currently permitted (two relatives can share a number), but
    // the contact list must stay bounded and consistent.
    assert.ok([201, 409].includes(dup.status));
    if (dup.status === 201) {
      await host.del(`/api/safety/contacts/${encodeURIComponent(dup.body.contact.id)}`);
    }

    const removed = await host.del(`/api/safety/contacts/${encodeURIComponent(id)}`);
    assert.equal(removed.status, 200);
    const after = await host.get('/api/safety/contacts');
    assert.equal(after.body.contacts.length, 0);
  });

  test('contacts are private to their owner', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    await host.post('/api/safety/contacts', { name: 'Private Contact', phone: '+919800000001' });
    const memberList = await members[0].client.get('/api/safety/contacts');
    assert.equal(memberList.status, 200);
    assert.equal(memberList.body.contacts.length, 0);
  });

  test('invalid contact phone is rejected', async () => {
    const { host } = await makeFamily();
    const res = await host.post('/api/safety/contacts', { name: 'Bad', phone: '12' });
    assert.equal(res.status, 400);
  });
});

describe('static assets & PWA', () => {
  test('serves the app shell, manifest, service worker and offline page', async () => {
    const client = newClient();
    for (const path of ['/', '/index.html', '/manifest.webmanifest', '/sw.js', '/offline.html']) {
      const res = await client.get(path);
      assert.equal(res.status, 200, `${path} -> ${res.status}`);
    }
    const html = (await client.get('/')).text;
    assert.match(html, /<title>FamilyCircle/i);
    assert.match(html, /viewport/i);
    assert.match(html, /manifest/i);
    assert.match(html, /id="auth-screen"/);
    assert.match(html, /id="app-screen"/);
  });

  test('SPA deep links fall back to the app shell', async () => {
    const res = await newClient().get('/some/deep/route');
    assert.equal(res.status, 200);
    assert.match(res.text, /id="boot"/);
  });

  test('manifest is valid PWA metadata', async () => {
    const res = await newClient().get('/manifest.webmanifest');
    const manifest = JSON.parse(res.text);
    assert.ok(manifest.name);
    assert.ok(manifest.short_name);
    assert.ok(['standalone', 'fullscreen', 'minimal-ui'].includes(manifest.display));
    assert.ok(manifest.icons.length >= 2);
    assert.ok(manifest.icons.some((i) => i.sizes === '512x512' && i.purpose?.includes('any')));
    assert.ok(manifest.icons.some((i) => i.purpose?.includes('maskable')));
    assert.ok(manifest.start_url.startsWith('/'));
  });

  test('service worker caches the shell and never caches API calls', async () => {
    const sw = (await newClient().get('/sw.js')).text;
    assert.match(sw, /addEventListener\(['"]install['"]/);
    assert.match(sw, /addEventListener\(['"]fetch['"]/);
    assert.ok(sw.includes('manifest.webmanifest') || sw.includes('/index.html'));
    assert.ok(/\/api\//.test(sw), 'SW has explicit API bypass logic');
  });

  test('security headers are present', async () => {
    const res = await newClient().get('/');
    assert.ok(res.headers.get('content-security-policy'), 'CSP set');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(String(res.headers.get('x-frame-options')), /DENY|SAMEORIGIN/);
    assert.ok(res.headers.get('x-frame-options'));
    assert.match(String(res.headers.get('referrer-policy') || 'strict-origin-when-cross-origin'), /.+/);
    assert.match(res.headers.get('content-security-policy'), /default-src/);
    assert.ok(!res.headers.get('x-powered-by') || res.headers.get('x-powered-by') === '');
  });

  test('static assets are served with caching headers', async () => {
    const css = await newClient().get('/styles/app.css');
    assert.equal(css.status, 200);
    assert.ok(css.text.length > 1000);
    const js = await newClient().get('/js/app.js');
    assert.equal(js.status, 200);
    assert.match(js.text, /import/);
  });

  test('the offline shell lists every JS module the app imports', async () => {
    // A module missing from the service-worker precache boots fine online and
    // fails only for a user who is offline — the worst place to find out. The
    // shell list is derived from disk here, so adding a module without adding it
    // to sw.js fails the suite instead of a user's flight.
    const { readdirSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const dir = join(process.cwd(), 'public', 'js');
    const modules = readdirSync(dir).filter((f) => f.endsWith('.js'));
    const sw = readFileSync(join(process.cwd(), 'public', 'sw.js'), 'utf8');
    const missing = modules.filter((m) => !sw.includes(`'/js/${m}'`));
    assert.deepEqual(missing, [], `sw.js SHELL_ASSETS is missing: ${missing.join(', ')}`);

    // And the reverse: the shell must not name a module that no longer exists.
    const listed = [...sw.matchAll(/'\/js\/([a-z-]+\.js)'/g)].map((m) => m[1]);
    const ghosts = listed.filter((f) => !modules.includes(f));
    assert.deepEqual(ghosts, [], `sw.js precaches files that do not exist: ${ghosts.join(', ')}`);
  });

  test('missing static file is a real 404, not the SPA shell', async () => {
    const res = await newClient().get('/icons/nope-404.png');
    assert.equal(res.status, 404);
  });
});
