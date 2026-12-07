#!/usr/bin/env node
/**
 * End-to-end smoke test against a RUNNING server (default http://localhost:8080).
 *
 * Simulates two real people — a host and a family member — through the whole
 * product flow using the same HTTP contract the browser uses, and asserts the
 * privacy rules that make FamilyCircle safe. Unlike the unit tests this hits the
 * live process, real cookies, the real WebSocket and real static assets.
 *
 *   node tools/e2e-smoke.mjs [baseUrl]
 */
import { WebSocket } from 'ws';

const BASE = (process.argv[2] || process.env.FC_BASE || 'http://localhost:8080').replace(/\/$/, '');
const stamp = Date.now().toString().slice(-8);
const HOST_PHONE = `+9199${stamp}1`;
const MEMBER_PHONE = `+9199${stamp}2`;
const REMOTE_PHONE = `+9199${stamp}3`;
const PASSWORD = 'FamilyCircle2024';

let pass = 0;
let fail = 0;
const failures = [];

function check(label, condition, detail = '') {
  if (condition) {
    pass += 1;
    console.log(`  ✔ ${label}`);
  } else {
    fail += 1;
    failures.push(label + (detail ? ` — ${detail}` : ''));
    console.log(`  ✖ ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

class Client {
  constructor(name) { this.name = name; this.cookies = new Map(); this.csrf = null; }

  header() { return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }

  async request(method, path, body) {
    const headers = { Origin: BASE };
    if (this.cookies.size) headers.Cookie = this.header();
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.csrf && !['GET', 'HEAD'].includes(method)) headers['X-CSRF-Token'] = this.csrf;
    const res = await fetch(BASE + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const setCookies = res.headers.getSetCookie?.() || [];
    for (const line of setCookies) {
      const [pair] = line.split(';');
      const idx = pair.indexOf('=');
      if (idx < 0) continue;
      const k = pair.slice(0, idx).trim();
      const v = pair.slice(idx + 1).trim();
      if (!v) this.cookies.delete(k); else this.cookies.set(k, v);
      if (k === 'fc_csrf') this.csrf = decodeURIComponent(v);
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* html */ }
    return { status: res.status, body: json, text, headers: res.headers };
  }

  get(p) { return this.request('GET', p); }
  post(p, b) { return this.request('POST', p, b ?? {}); }
  patch(p, b) { return this.request('PATCH', p, b ?? {}); }
  del(p, b) { return this.request('DELETE', p, b); }
}

function socket(client) {
  const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws`, { headers: { Cookie: client.header() } });
  ws.messages = [];
  ws.on('message', (raw) => { try { ws.messages.push(JSON.parse(String(raw))); } catch { /* noop */ } });
  return new Promise((resolve, reject) => {
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
    setTimeout(() => reject(new Error('socket timeout')), 5000);
  });
}

async function waitFor(ws, type, timeout = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const hit = ws.messages.find((m) => m.type === type);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 60));
  }
  throw new Error(`no ${type}; saw ${ws.messages.map((m) => m.type).join(',') || 'nothing'}`);
}

async function main() {
  console.log(`\nFamilyCircle end-to-end smoke test → ${BASE}\n`);

  /* -------------------------------------------------------------- 1. health */
  console.log('1. Service health');
  const probe = new Client('probe');
  const health = await probe.get('/api/health');
  check('GET /api/health is ok', health.status === 200 && health.body?.status === 'ok', `status ${health.status}`);
  check('database is connected', health.body?.database?.ok === true);
  check('realtime hub is up', health.body?.realtime?.ok === true);

  const config = await probe.get('/api/config');
  check('GET /api/config exposes map styles', Boolean(config.body?.maps?.street?.url));
  check('config leaks no secrets', !/secret|password|token/i.test(config.text));

  /* ------------------------------------------------------------ 2. app shell */
  console.log('\n2. App shell & PWA');
  const shell = await probe.get('/');
  check('index.html served', shell.status === 200 && /FamilyCircle/i.test(shell.text));
  check('login screen present in markup', shell.text.includes('id="auth-screen"'));
  check('dashboard present in markup', shell.text.includes('id="app-screen"'));
  check('CSP header set', Boolean(shell.headers.get('content-security-policy')));
  for (const asset of ['/manifest.webmanifest', '/sw.js', '/offline.html', '/icons/icon-192.png']) {
    const res = await probe.get(asset);
    check(`${asset} served`, res.status === 200, `status ${res.status}`);
  }
  const manifest = JSON.parse((await probe.get('/manifest.webmanifest')).text);
  check('manifest is installable (name+icons+display)', Boolean(manifest.name && manifest.icons?.length && manifest.display));

  /* -------------------------------------------------------------- 3. signup */
  console.log('\n3. Sign up & password rules');
  const host = new Client('host');
  const weak = await host.post('/api/auth/signup', { name: 'Host Person', phone: HOST_PHONE, password: 'passwordonly', confirmPassword: 'passwordonly' });
  check('weak password rejected', weak.status === 400 && weak.body?.error?.code === 'WEAK_PASSWORD');

  const hostSignup = await host.post('/api/auth/signup', { name: 'Host Person', phone: HOST_PHONE, password: PASSWORD, confirmPassword: PASSWORD });
  check('host account created', hostSignup.status === 201, `status ${hostSignup.status}`);
  check('session cookie is HttpOnly', (hostSignup.headers.getSetCookie() || []).some((c) => c.startsWith('fc_session=') && /HttpOnly/i.test(c)));
  check('CSRF token issued', Boolean(hostSignup.body?.csrfToken));

  const persisted = await host.get('/api/auth/me');
  check('session survives a page refresh', persisted.status === 200 && persisted.body?.user?.phone === HOST_PHONE);

  /* --------------------------------------------------------- 4. family setup */
  console.log('\n4. Private family server');
  const created = await host.post('/api/family/create', { name: 'The Sharma Family' });
  check('family created', created.status === 201, `status ${created.status}`);
  const familyId = created.body?.familyId;
  const inviteCode = created.body?.inviteCode;
  check('invite code matches FC-XXXXX', /^FC-[A-Z0-9]{5}$/.test(String(inviteCode)), String(inviteCode));
  check('host is auto-approved as host', created.body?.state?.family?.myRole === 'host');
  check('host location hidden from members by default', created.body?.state?.family?.settings?.hostVisible === false);

  /* ------------------------------------------------------------ 5. join flow */
  console.log('\n5. Join request & host approval');
  const member = new Client('member');
  await member.post('/api/auth/signup', { name: 'Priya Sharma', phone: MEMBER_PHONE, password: PASSWORD, confirmPassword: PASSWORD });
  const join = await member.post('/api/family/join', { inviteCode });
  check('member requests to join', join.status === 201 && join.body?.status === 'pending', `status ${join.status}`);
  const memberId = join.body?.memberId;

  const beforeApproval = await member.get('/api/family/state');
  check('pending member sees no roster', beforeApproval.body?.canViewRoster === false);
  check('pending member sees zero members', (beforeApproval.body?.members?.length ?? 0) === 0);
  const pendingLocations = await member.get('/api/locations');
  check('pending member receives no coordinates', (pendingLocations.body?.locations?.length ?? 0) === 0);

  const hostView = await host.get('/api/family/state');
  check('host sees the pending request', hostView.body?.pending?.some((p) => p.name === 'Priya Sharma'));
  await host.post('/api/family/approve', { familyId, memberId });
  const afterApproval = await member.get('/api/family/state');
  check('approved member now sees the roster', afterApproval.body?.canViewRoster === true);
  check('roster lists both people', (afterApproval.body?.members?.length ?? 0) === 2);

  /* --------------------------------------------------------- 6. live location */
  console.log('\n6. Live location sharing');
  const hostSocket = await socket(host);
  await waitFor(hostSocket, 'hello');
  check('websocket authenticates with the session cookie', true);

  const share = await member.post('/api/location', { latitude: 30.3165, longitude: 78.0322, accuracy: 12 });
  check('member shares a position', share.status === 200, `status ${share.status}`);
  check('server echoes accuracy', share.body?.location?.accuracy === 12);

  const liveUpdate = await waitFor(hostSocket, 'location:update');
  check('host receives the live update over websocket', liveUpdate.type === 'location:update');
  check('broadcast carries coordinates', Math.abs((liveUpdate.location?.latitude ?? 0) - 30.3165) < 1e-6);

  const hostLocations = await host.get('/api/locations');
  const memberEntry = hostLocations.body?.locations?.find((l) => l.memberId === memberId);
  check('host can read the member pin', Boolean(memberEntry?.location));
  check('pin exposes accuracy radius', memberEntry?.location?.accuracy === 12);
  check('pin exposes last-updated timestamp', Boolean(memberEntry?.location?.updatedAt));

  /* ------------------------------------------------------- 7. privacy matrix */
  console.log('\n7. Privacy rules');
  await host.post('/api/location', { latitude: 30.3200, longitude: 78.0400, accuracy: 20 });
  const memberView = await member.get('/api/locations');
  const seesHost = memberView.body?.locations?.some((l) => l.role === 'host');
  check('member cannot see the host by default', seesHost === false);
  check('member is told why (hidden reason)', (memberView.body?.hidden?.length ?? 0) > 0);

  await host.patch('/api/family/settings', { hostVisible: true });
  const memberView2 = await member.get('/api/locations');
  check('member sees host after host opts in', memberView2.body?.locations?.some((l) => l.role === 'host'));

  /* -------------------------------------------------------------- 8. revoke */
  console.log('\n8. Revocation');
  const revoke = await host.post('/api/family/revoke', { familyId, memberId });
  check('host revokes the member', revoke.status === 200, `status ${revoke.status}`);
  const revokedState = await member.get('/api/family/state');
  check('revoked member loses the roster', revokedState.body?.canViewRoster === false);
  const revokedLocations = await member.get('/api/locations');
  check('revoked member receives no coordinates', (revokedLocations.body?.locations?.length ?? 0) === 0);
  const revokedPush = await member.post('/api/location', { latitude: 30.3, longitude: 78.0 });
  check('revoked member cannot share', revokedPush.status === 403);

  /* ---------------------------------------------------------------- 9. SOS */
  console.log('\n9. Safety');
  const sos = await host.post('/api/safety/sos', { latitude: 30.3165, longitude: 78.0322, message: 'Need help' });
  check('SOS creates an alert', sos.status === 201, `status ${sos.status}`);
  check('no real SMS is sent without a provider', sos.body?.notification?.delivered === false);
  // The wording may change; the promise that counts is that the message cannot
  // be read as "your family was texted" when no provider is set.
  check('SOS says where the alert went', /no sms|not configured|inside the app/i.test(String(sos.body?.notification?.message)));
  const alerts = await host.get('/api/safety/alerts');
  check('alert appears in the alert list', (alerts.body?.alerts?.length ?? 0) >= 1);

  const contact = await host.post('/api/safety/contacts', { name: 'Anita Sharma', phone: '+919812345678', relation: 'Mother' });
  check('trusted contact saved', contact.status === 201);
  const contacts = await host.get('/api/safety/contacts');
  check('trusted contact listed', contacts.body?.contacts?.some((c) => c.name === 'Anita Sharma'));

  /* --------------------------------------------------- 10. devices & session */
  console.log('\n10. Devices & sessions');
  const sessions = await host.get('/api/account/sessions');
  check('session list available', sessions.status === 200 && (sessions.body?.sessions?.length ?? 0) >= 1, `status ${sessions.status}`);
  check('current device flagged', sessions.body?.sessions?.some((s) => s.current === true));

  /* ------------------------------------------------------------ 11. security */
  console.log('\n11. Security');
  const remote = new Client('remote');
  await remote.post('/api/auth/signup', { name: 'Remote Person', phone: REMOTE_PHONE, password: PASSWORD, confirmPassword: PASSWORD });
  const hijack = await remote.post('/api/family/approve', { familyId, memberId: 'mem_forged12345' });
  check('non-host cannot approve members', hijack.status === 403, `status ${hijack.status}`);
  const noCsrf = new Client('nocsrf');
  await noCsrf.post('/api/auth/login', { phone: HOST_PHONE, password: PASSWORD });
  noCsrf.csrf = null;
  const csrfAttempt = await noCsrf.post('/api/family/create', { name: 'Evil Family' });
  check('missing CSRF token is rejected', csrfAttempt.status === 403, `status ${csrfAttempt.status}`);
  const evilOrigin = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: JSON.stringify({ phone: HOST_PHONE, password: PASSWORD }),
  });
  check('untrusted origin is refused', evilOrigin.status === 403);

  hostSocket.close();

  /* ----------------------------------------------------------------- report */
  console.log(`\n${fail === 0 ? '✔ PASS' : '✖ FAIL'} — ${pass} checks passed, ${fail} failed\n`);
  if (fail) {
    for (const f of failures) console.log(`   ✖ ${f}`);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('\n✖ Smoke test crashed:', err.message);
  process.exit(1);
});
