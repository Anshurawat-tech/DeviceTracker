#!/usr/bin/env node
/**
 * Creates a demo family so the app is not empty on first run.
 *
 *   npm run seed
 *
 * It talks to a RUNNING server over HTTP (default http://localhost:8080) rather
 * than writing to the database directly, so the seeded data goes through the
 * exact same validation, hashing and permission code paths as a real signup.
 *
 * Prints the credentials to sign in with. Safe to run more than once.
 */
const BASE = (process.env.FC_BASE || 'http://localhost:8080').replace(/\/$/, '');
const PASSWORD = process.env.DEMO_PASSWORD || 'FamilyCircle2024';

const HOST = { name: 'Rajesh Sharma', phone: process.env.DEMO_HOST_PHONE || '+919876500001' };
const MEMBERS = [
  { name: 'Priya Sharma', phone: '+919876500002', coords: [30.3224, 78.0317] },
  { name: 'Arjun Sharma', phone: '+919876500003', coords: [30.3095, 78.0441] },
  { name: 'Ananya Sharma', phone: '+919876500004', coords: [30.3301, 78.0209] },
];
const PENDING = { name: 'Vikram Sharma', phone: '+919876500005' };

class Client {
  constructor() { this.cookies = new Map(); this.csrf = null; }

  header() { return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; '); }

  async call(method, path, body) {
    const headers = { Origin: BASE };
    if (this.cookies.size) headers.Cookie = this.header();
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.csrf && !['GET', 'HEAD'].includes(method)) headers['X-CSRF-Token'] = this.csrf;
    const res = await fetch(BASE + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const line of res.headers.getSetCookie?.() || []) {
      const [pair] = line.split(';');
      const i = pair.indexOf('=');
      if (i < 0) continue;
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (!v) this.cookies.delete(k); else this.cookies.set(k, v);
      if (k === 'fc_csrf') this.csrf = decodeURIComponent(v);
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, body: json };
  }

  get(p) { return this.call('GET', p); }
  post(p, b) { return this.call('POST', p, b ?? {}); }
  patch(p, b) { return this.call('PATCH', p, b ?? {}); }
}

async function ensureAccount(client, { name, phone }) {
  const login = await client.post('/api/auth/login', { phone, password: PASSWORD });
  if (login.status === 200) return { created: false };
  const signup = await client.post('/api/auth/signup', {
    name, phone, password: PASSWORD, confirmPassword: PASSWORD,
  });
  if (signup.status === 429) {
    const err = new Error(`Signup rate limit reached while creating ${name}. Wait an hour, or raise RATE_SIGNUP_PER_HOUR in .env and restart.`);
    err.fatal = true;
    throw err;
  }
  if (signup.status !== 201) {
    throw new Error(`could not create ${name} (${phone}): ${signup.status} ${JSON.stringify(signup.body)}`);
  }
  return { created: true };
}

async function main() {
  console.log(`\nFamilyCircle demo seed → ${BASE}\n`);

  const health = await fetch(`${BASE}/api/health`).catch(() => null);
  if (!health || !health.ok) {
    console.error('✖ The server is not running. Start it with `npm start` first.\n');
    process.exit(1);
  }

  const host = new Client();
  await ensureAccount(host, HOST);
  console.log(`✔ Host account ready — ${HOST.phone}`);

  let state = await host.get('/api/family/state');
  let familyId = state.body?.activeFamilyId;
  let inviteCode = state.body?.family?.inviteCode;

  if (!familyId) {
    const created = await host.post('/api/family/create', { name: 'The Sharma Family' });
    if (created.status !== 201) throw new Error(`create failed: ${JSON.stringify(created.body)}`);
    familyId = created.body.familyId;
    inviteCode = created.body.inviteCode;
    console.log(`✔ Family server created — invite ${inviteCode}`);
  } else {
    console.log(`✔ Family server already exists — invite ${inviteCode}`);
  }

  for (const person of MEMBERS) {
    try {
      const client = new Client();
      await ensureAccount(client, person);
      const join = await client.post('/api/family/join', { inviteCode });
      const memberId = join.body?.memberId;
      if (memberId && (join.status === 201 || join.status === 409)) {
        await host.post('/api/family/approve', { familyId, memberId });
        await client.post('/api/location', {
          latitude: person.coords[0], longitude: person.coords[1], accuracy: 10 + Math.random() * 15,
          heading: Math.random() * 360, speed: Math.random() * 3,
        });
        console.log(`✔ ${person.name} joined, approved and shared a location`);
      } else {
        console.log(`· ${person.name} already joined`);
      }
    } catch (err) {
      console.log(`· skipped ${person.name}: ${err.message}`);
      if (err.fatal) { console.log('  (continuing with the accounts already created)'); break; }
    }
  }

  try {
    const pendingClient = new Client();
    await ensureAccount(pendingClient, PENDING);
    const pendingJoin = await pendingClient.post('/api/family/join', { inviteCode });
    if (pendingJoin.status === 201) console.log(`✔ ${PENDING.name} is waiting for host approval`);
  } catch (err) {
    console.log(`· pending member skipped: ${err.message}`);
  }

  // A position for the host too, so the map has something when host visibility is on.
  await host.post('/api/location', { latitude: 30.3165, longitude: 78.0322, accuracy: 8 });

  const contact = await host.get('/api/safety/contacts');
  if ((contact.body?.contacts?.length ?? 0) === 0) {
    await host.post('/api/safety/contacts', { name: 'Anita Sharma', phone: '+919812345678', relation: 'Mother' });
    await host.post('/api/safety/contacts', { name: 'Family Doctor', phone: '+919812340000', relation: 'Doctor' });
    console.log('✔ Trusted contacts added');
  }

  console.log(`
────────────────────────────────────────────────────────
 Demo accounts (password: ${PASSWORD})
   Host    ${HOST.phone}
   Members ${MEMBERS.map((m) => m.phone).join('\n           ')}
   Pending ${PENDING.phone}
 Invite code: ${inviteCode}

 Open ${BASE} and sign in as the host to approve members,
 toggle host visibility, and watch the live map update.
────────────────────────────────────────────────────────
`);
}

main().catch((err) => {
  console.error(`\n✖ Seed stopped: ${err.message}\n`);
  process.exit(err.fatal ? 1 : 0);
});
