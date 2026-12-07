/**
 * The 24-hour trail: storage rules, retention, and who may look at it.
 *
 * The permission tests here are the important ones. A trail is where a person
 * slept, worked and who they visited; every rule that hides the live pin has to
 * hide this too, and the only way to know that is to try it as each kind of
 * member.
 */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  setupEnv, startTestServer, stopTestServer, newClient, makeFamily, signup,
} from './helpers.mjs';

setupEnv();
before(startTestServer);
after(stopTestServer);

const HOME = { latitude: 30.3165, longitude: 78.0322, accuracy: 12 };
/** ~1.1 km north of HOME — comfortably past the 20 m dedupe threshold. */
const AWAY = { latitude: 30.3265, longitude: 78.0322, accuracy: 12 };

async function dbModule() {
  return import('../server/lib/db.js');
}

/** Every stored point for a member, oldest first. */
async function storedRows(memberId) {
  const db = await dbModule();
  return db.all(
    'SELECT * FROM location_history WHERE member_id = ? ORDER BY recorded_at ASC',
    [memberId],
  );
}

async function history(client, query = '') {
  return client.get(`/api/locations/history${query}`);
}

describe('location history — recording', () => {
  test('an accepted upload is stored as a trail point, oldest first', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const { client, memberId } = members[0];

    await client.post('/api/location', HOME);
    await client.post('/api/location', AWAY);

    const res = await history(host, `?memberId=${memberId}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.visible, true);
    assert.equal(res.body.memberId, memberId);
    assert.equal(res.body.points.length, 2, 'both positions kept, not just the latest');
    // Oldest first: a path drawn in storage order must not zig-zag.
    assert.equal(res.body.points[0].latitude, HOME.latitude);
    assert.equal(res.body.points[1].latitude, AWAY.latitude);
    assert.equal(res.body.retentionHours, 24);
    assert.equal(res.body.truncated, false);
    assert.ok(res.body.summary.distanceMeters > 1000, 'summary measures the journey');
    assert.equal(res.body.summary.points, 2);
  });

  test('a pin that barely moves is not a new trail point', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const { client, memberId } = members[0];

    await client.post('/api/location', HOME);
    // ~11 m away: real GPS noise, not travel.
    await client.post('/api/location', { latitude: HOME.latitude + 0.0001, longitude: HOME.longitude });

    const rows = await storedRows(memberId);
    assert.equal(rows.length, 1, 'noise is not movement');
    const res = await history(host, `?memberId=${memberId}`);
    assert.equal(res.body.points.length, 1);
  });

  test('stationary members still get an occasional point so the trail proves presence', async () => {
    const lh = await import('../server/services/locationHistory.js');
    const db = await dbModule();
    const fam = await makeFamily({ memberCount: 1 });
    const memberId = fam.members[0].memberId;
    const familyId = fam.familyId;

    // Anchored to now: a fixed past date would be swept as expired before the
    // heartbeat rule ever got a chance to run.
    const t0 = Date.now() - 30 * 60 * 1000;
    const at = (min) => new Date(t0 + min * 60 * 1000).toISOString();
    await lh.recordPoint({ familyId, memberId, ...HOME, at: at(0) });
    // Same spot, 6 minutes later — over the 5-minute heartbeat, so kept.
    await lh.recordPoint({ familyId, memberId, ...HOME, at: at(6) });
    // Same spot, 1 minute later — under both thresholds, dropped.
    await lh.recordPoint({ familyId, memberId, ...HOME, at: at(7) });

    const rows = await db.all('SELECT * FROM location_history WHERE member_id = ?', [memberId]);
    assert.equal(rows.length, 2, 'heartbeat keeps presence without logging every fix');
  });

  test('coordinates are encrypted at rest', async () => {
    const { members } = await makeFamily({ memberCount: 1 });
    const { client, memberId } = members[0];
    await client.post('/api/location', HOME);

    const [row] = await storedRows(memberId);
    assert.ok(row, 'point stored');
    assert.ok(!String(row.latitude).includes('30.3165'), 'latitude is ciphertext');
    assert.ok(!String(row.longitude).includes('78.0322'), 'longitude is ciphertext');
    assert.ok(row.family_server_id, 'scoped to its family server');
  });
});

describe('location history — the 24-hour window', () => {
  test('points older than 24 hours are never returned', async () => {
    const lh = await import('../server/services/locationHistory.js');
    const fam = await makeFamily({ memberCount: 1 });
    const { memberId } = fam.members[0];

    const now = Date.now();
    const old = new Date(now - 25 * 3600 * 1000).toISOString();
    const fresh = new Date(now - 3600 * 1000).toISOString();
    await lh.recordPoint({ familyId: fam.familyId, memberId, ...HOME, at: old });
    await lh.recordPoint({ familyId: fam.familyId, memberId, ...AWAY, at: fresh });

    const trail = await lh.readTrail(memberId);
    assert.equal(trail.points.length, 1, 'yesterday morning is gone');
    assert.equal(trail.points[0].latitude, AWAY.latitude);
  });

  test('expired points are deleted, not merely hidden', async () => {
    const lh = await import('../server/services/locationHistory.js');
    const db = await dbModule();
    const fam = await makeFamily({ memberCount: 1 });
    const { memberId } = fam.members[0];

    const stale = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    // Inserted straight into the table, the way a row written before the
    // retention policy existed would look. This is the case the read path has to
    // cover: no upload will ever come for it, so no write-time trim will reach
    // it, and a sweep that only ran on write would leave it there forever.
    await db.run(
      `INSERT INTO location_history (id, family_server_id, member_id, latitude, longitude, recorded_at)
       VALUES (?, ?, ?, 'x', 'y', ?)`,
      ['lh_stale_fixture', fam.familyId, memberId, stale],
    );
    const before = await db.all('SELECT * FROM location_history WHERE member_id = ?', [memberId]);
    assert.ok(before.some((r) => r.id === 'lh_stale_fixture'), 'fixture present');

    const trail = await lh.readTrail(memberId);
    assert.deepEqual(trail.points, [], 'a 48-hour-old point is not shown');
    const after = await db.all('SELECT * FROM location_history WHERE member_id = ?', [memberId]);
    assert.equal(after.length, 0, 'reading trims what it will not show');
  });

  test('a trail never spans more than a day of movement', async () => {
    const lh = await import('../server/services/locationHistory.js');
    const fam = await makeFamily({ memberCount: 1 });
    const { memberId } = fam.members[0];

    const now = Date.now();
    for (let h = 0; h <= 30; h += 2) {
      await lh.recordPoint({
        familyId: fam.familyId,
        memberId,
        latitude: HOME.latitude + h * 0.001,
        longitude: HOME.longitude,
        at: new Date(now - (30 - h) * 3600 * 1000).toISOString(),
      });
    }
    const trail = await lh.readTrail(memberId);
    assert.ok(trail.points.length > 0, 'recent hours survive');
    const oldest = Date.parse(trail.points[0].recordedAt);
    assert.ok(now - oldest <= 24 * 3600 * 1000 + 1000, 'nothing older than 24 h is returned');
  });
});

describe('location history — who may see it', () => {
  test('a member cannot read the trail of a host who hid their location', async () => {
    const { host, members, familyId } = await makeFamily({ memberCount: 1 });
    const member = members[0].client;
    const db = await dbModule();

    await host.post('/api/location', HOME);
    await host.post('/api/location', AWAY);

    const hostMember = await db.get(
      'SELECT id FROM family_members WHERE family_server_id = ? AND role = ?',
      [familyId, 'host'],
    );

    // Defaults give members no view of the host, so the host's journey is theirs
    // alone even though it exists in the table.
    const hidden = await history(member, `?memberId=${hostMember.id}&familyId=${familyId}`);
    assert.equal(hidden.status, 200);
    assert.equal(hidden.body.visible, false);
    assert.equal(hidden.body.reason, 'host_private');
    assert.deepEqual(hidden.body.points, [], 'a private host trail is not even partially returned');
    assert.ok((await storedRows(hostMember.id)).length >= 1, 'the data really is there — only not for them');

    // The same query from the host themselves works.
    const own = await history(host, `?memberId=${hostMember.id}&familyId=${familyId}`);
    assert.equal(own.body.visible, true);
    assert.ok(own.body.points.length >= 1);

    // Omitting memberId gives the caller their own trail, never somebody else's.
    const implicit = await history(member, `?familyId=${familyId}`);
    assert.equal(implicit.body.visible, true);
    assert.equal(implicit.body.isSelf, true);
    assert.equal(implicit.body.memberId, members[0].memberId);
  });

  test('the host sees an approved member’s trail', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const { client, memberId } = members[0];
    await client.post('/api/location', HOME);
    await client.post('/api/location', AWAY);

    const res = await history(host, `?memberId=${memberId}`);
    assert.equal(res.body.visible, true);
    assert.equal(res.body.points.length, 2);
    assert.equal(res.body.name, 'Member A');
  });

  test('a member who stopped sharing has no trail for others, but keeps their own', async () => {
    const { host, members, familyId } = await makeFamily({ memberCount: 1 });
    const { client, memberId } = members[0];
    await client.post('/api/location', HOME);
    await client.post('/api/location', AWAY);

    // Host turns off the member's sharing bit.
    const edit = await host.patch('/api/family/member', {
      familyId, memberId,
      permissions: { canViewMembers: true, canShareLocation: false, canViewHost: false },
    });
    assert.equal(edit.status, 200);

    const asHost = await history(host, `?memberId=${memberId}`);
    assert.equal(asHost.body.visible, false);
    assert.equal(asHost.body.reason, 'sharing_off');
    assert.deepEqual(asHost.body.points, [], 'not one coordinate leaks');

    const asSelf = await history(client, `?memberId=${memberId}`);
    assert.equal(asSelf.body.visible, true, 'your own journey is always yours to see');
    assert.ok(asSelf.body.points.length >= 1);
  });

  test('a pending member sees no trail at all', async () => {
    const { host, inviteCode } = await makeFamily({ memberCount: 0 });
    const waiting = newClient();
    await signup(waiting, { name: 'Waiting Person' });
    await waiting.post('/api/family/join', { inviteCode });
    await host.post('/api/location', HOME);

    const res = await history(waiting);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.points, []);
    assert.match(res.body.message, /approves/i);
  });

  test('a revoked member’s trail is erased, not just hidden', async () => {
    const { host, members, familyId } = await makeFamily({ memberCount: 1 });
    const { client, memberId } = members[0];
    await client.post('/api/location', HOME);
    await client.post('/api/location', AWAY);
    assert.ok((await storedRows(memberId)).length >= 1, 'trail exists before revoke');

    const revoked = await host.post('/api/family/revoke', { familyId, memberId });
    assert.equal(revoked.status, 200);

    const rows = await storedRows(memberId);
    assert.equal(rows.length, 0, 'revoking wipes the journey they were on');

    const asHost = await history(host, `?memberId=${memberId}`);
    assert.deepEqual(asHost.body.points, []);
  });

  test('a member cannot ask for someone else’s trail by guessing an id', async () => {
    const { host, members, familyId } = await makeFamily({ memberCount: 2 });
    // makeFamily only approves the first member.
    const approved = members[0];
    await approved.client.post('/api/location', HOME);
    await host.post('/api/location', AWAY);

    const res = await history(approved.client, `?memberId=${members[0].memberId}&familyId=${familyId}`);
    assert.equal(res.body.visible, true);
    assert.equal(res.body.isSelf, true);

    // Same member asking for the host by id is refused by the permission gate.
    const db = await dbModule();
    const hostMember = await db.get(
      'SELECT id FROM family_members WHERE family_server_id = ? AND role = ?',
      [familyId, 'host'],
    );
    const denied = await history(approved.client, `?memberId=${hostMember.id}&familyId=${familyId}`);
    assert.equal(denied.body.visible, false);
    assert.equal(denied.body.reason, 'host_private');
    assert.deepEqual(denied.body.points, []);
  });

  test('an unknown member id is a clear bad request, not a leak', async () => {
    const { host } = await makeFamily({ memberCount: 1 });
    const res = await history(host, '?memberId=mem_does_not_exist');
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'UNKNOWN_MEMBER');
  });

  test('a signed-out caller cannot read history', async () => {
    const anon = newClient();
    const res = await history(anon);
    assert.equal(res.status, 401);
  });

  test('history responses are never cached', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const memberId = members[0].memberId;
    await members[0].client.post('/api/location', HOME);
    const res = await host.get(`/api/locations/history?memberId=${memberId}`);
    assert.equal(res.headers.get('cache-control'), 'no-store');
  });
});

describe('location history — stopping', () => {
  test('deleting my location clears the trail too', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const { client, memberId } = members[0];
    await client.post('/api/location', HOME);
    await client.post('/api/location', AWAY);
    assert.ok((await storedRows(memberId)).length >= 2);

    const del = await client.del('/api/location');
    assert.equal(del.status, 200);

    const rows = await storedRows(memberId);
    assert.equal(rows.length, 0, 'stop sharing means the history goes as well');
    const res = await history(host, `?memberId=${memberId}`);
    assert.deepEqual(res.body.points, []);
  });

  test('a removed member leaves nothing behind', async () => {
    const { host, members, familyId } = await makeFamily({ memberCount: 1 });
    const { client, memberId } = members[0];
    await client.post('/api/location', HOME);

    const removed = await host.del(`/api/family/member?memberId=${memberId}&familyId=${familyId}`);
    assert.equal(removed.status, 200);
    const rows = await dbModule().then((db) => db.all(
      'SELECT * FROM location_history WHERE member_id = ?', [memberId],
    ));
    assert.equal(rows.length, 0);
  });
});

describe('location history — summarise()', () => {
  test('measures distance, span and speed from stored points', async () => {
    const { summarise, distanceMeters } = await import('../server/services/locationHistory.js');
    const points = [
      { latitude: 30.0, longitude: 78.0, speed: 0, recordedAt: '2026-01-01T10:00:00.000Z' },
      { latitude: 30.01, longitude: 78.0, speed: 3, recordedAt: '2026-01-01T10:10:00.000Z' },
      { latitude: 30.02, longitude: 78.0, speed: 8.5, recordedAt: '2026-01-01T10:30:00.000Z' },
    ];
    const s = summarise(points);
    const expected = Math.round(distanceMeters(points[0], points[1]) + distanceMeters(points[1], points[2]));
    assert.equal(s.distanceMeters, expected);
    assert.equal(s.points, 3);
    assert.equal(s.durationMs, 30 * 60 * 1000);
    assert.equal(s.maxSpeedKmh, Math.round(8.5 * 3.6));
  });

  test('one point is a place, not a journey', async () => {
    const { summarise } = await import('../server/services/locationHistory.js');
    const s = summarise([{ latitude: 30, longitude: 78, recordedAt: '2026-01-01T10:00:00.000Z' }]);
    assert.equal(s.distanceMeters, 0);
    assert.equal(s.points, 1);
    assert.equal(s.maxSpeedKmh, null);
  });

  test('distance is measured on the sphere, not in degrees', async () => {
    const { distanceMeters } = await import('../server/services/locationHistory.js');
    // One degree of latitude is ~111 km everywhere.
    const d = distanceMeters({ latitude: 0, longitude: 0 }, { latitude: 1, longitude: 0 });
    assert.ok(Math.abs(d - 111195) < 200, `expected ~111 km, got ${Math.round(d)}`);
    assert.equal(distanceMeters({ latitude: 5, longitude: 5 }, { latitude: 5, longitude: 5 }), 0);
  });
});
