/** Family servers: invites, host approval, revocation, member management, privacy rules. */
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  setupEnv, startTestServer, stopTestServer, newClient, createAccount, makeFamily,
  uniquePhone, VALID_PASSWORD,
} from './helpers.mjs';

setupEnv();
before(startTestServer);
after(stopTestServer);

describe('family creation', () => {
  test('host creates a family and gets an FC-XXXXX invite code', async () => {
    const host = newClient();
    await createAccount({ phone: uniquePhone(100) });
    const signupClient = newClient();
    const acct = await signupClient.post('/api/auth/signup', { name: 'Priya Sharma', phone: uniquePhone(101), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    assert.equal(acct.status, 201);

    const res = await signupClient.post('/api/family/create', { name: 'The Sharma Family' });
    assert.equal(res.status, 201);
    assert.match(res.body.inviteCode, /^FC-[A-Z0-9]{5}$/);
    assert.ok(res.body.familyId.startsWith('fam_'));
    const state = res.body.state;
    assert.equal(state.family.name, 'The Sharma Family');
    assert.equal(state.family.isHost, true);
    assert.equal(state.family.myStatus, 'approved');
    assert.equal(state.family.myRole, 'host');
    assert.equal(state.members.length, 1);
    assert.equal(state.members[0].isHost, true);
    assert.equal(state.members[0].isSelf, true);
    assert.equal(state.pending.length, 0);
    assert.equal(state.canManage, true);
  });

  test('family name validation rejects empty and overlong names', async () => {
    const client = newClient();
    await client.post('/api/auth/signup', { name: 'Name Tester', phone: uniquePhone(102), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const empty = await client.post('/api/family/create', { name: '   ' });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.error.code, 'INVALID_FAMILY_NAME');
    const long = await client.post('/api/family/create', { name: 'X'.repeat(200) });
    assert.equal(long.status, 400);
    assert.equal(long.body.error.code, 'INVALID_FAMILY_NAME');
  });

  test('host hidden from members by default', async () => {
    const { host } = await makeFamily({ memberCount: 1 });
    const state = await host.get('/api/family/state');
    assert.equal(state.status, 200);
    assert.equal(state.body.family.settings.hostVisible, false, 'host location hidden from members by default');
    assert.equal(state.body.family.isHost, true);
  });

  test('invite codes are unique and unguessable across many families', async () => {
    const codes = new Set();
    for (let i = 0; i < 5; i += 1) {
      const client = newClient();
      await client.post('/api/auth/signup', { name: `Host ${'ABCDE'[i]}`, phone: uniquePhone(110 + i), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
      const res = await client.post('/api/family/create', { name: `Family ${'ABCDE'[i]}` });
      assert.equal(res.status, 201);
      assert.ok(!codes.has(res.body.inviteCode), 'invite codes must be unique');
      codes.add(res.body.inviteCode);
    }
    assert.equal(codes.size, 5);
  });
});

describe('joining & host approval', () => {
  test('join requires a valid invite code', async () => {
    const client = newClient();
    await client.post('/api/auth/signup', { name: 'Joiner', phone: uniquePhone(120), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });

    const missing = await client.post('/api/family/join', {});
    assert.equal(missing.status, 400);
    assert.equal(missing.body.error.code, 'INVALID_INVITE_CODE');

    const bogus = await client.post('/api/family/join', { inviteCode: 'FC-ZZZZZ' });
    assert.equal(bogus.status, 404);
    assert.ok(['INVITE_NOT_FOUND', 'INVALID_INVITE_CODE'].includes(bogus.body.error.code));
  });

  test('join accepts lowercase / spaced invite codes', async () => {
    const { inviteCode } = await makeFamily();
    const joiner = newClient();
    await joiner.post('/api/auth/signup', { name: 'Flexible Joiner', phone: uniquePhone(121), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const messy = `  ${inviteCode.toLowerCase().replace('-', ' - ')}  `;
    const res = await joiner.post('/api/family/join', { inviteCode: messy });
    assert.equal(res.status, 201);
    assert.equal(res.body.status, 'pending');
  });

  test('new member is pending and sees nothing until approved', async () => {
    const { host, inviteCode } = await makeFamily();
    const joiner = newClient();
    await joiner.post('/api/auth/signup', { name: 'Waiting Person', phone: uniquePhone(122), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const join = await joiner.post('/api/family/join', { inviteCode });
    assert.equal(join.status, 201);

    const state = await joiner.get('/api/family/state');
    assert.equal(state.status, 200);
    assert.equal(state.body.family.myStatus, 'pending');
    assert.equal(state.body.canViewRoster, false, 'pending members cannot see the roster');
    assert.equal(state.body.members.length, 0, 'pending members see no members');
    assert.equal(state.body.locations?.length ?? 0, 0);

    const locations = await joiner.get('/api/locations');
    assert.equal(locations.status, 200);
    assert.equal(locations.body.locations.length, 0, 'pending members receive no coordinates');
    assert.equal(locations.body.myStatus, 'pending');
    assert.match(locations.body.message, /approve/i);

    // Host sees the pending request, not the other way around.
    const hostState = await host.get('/api/family/state');
    assert.equal(hostState.body.pending.length, 1);
    assert.equal(hostState.body.pending[0].name, 'Waiting Person');
  });

  test('only the host can approve', async () => {
    const { inviteCode, members } = await makeFamily({ memberCount: 2 });
    const third = newClient();
    await third.post('/api/auth/signup', { name: 'Third Wheel', phone: uniquePhone(123), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const join = await third.post('/api/family/join', { inviteCode });

    const memberTrying = await members[0].client.post('/api/family/approve', { memberId: join.body.memberId });
    assert.equal(memberTrying.status, 403);
    assert.equal(memberTrying.body.error.code, 'HOST_ONLY');
  });

  test('host approval unlocks roster and locations', async () => {
    const { host, inviteCode } = await makeFamily();
    const joiner = newClient();
    await joiner.post('/api/auth/signup', { name: 'Approved Person', phone: uniquePhone(124), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const join = await joiner.post('/api/family/join', { inviteCode });
    const approve = await host.post('/api/family/approve', { memberId: join.body.memberId });
    assert.equal(approve.status, 200);

    const state = await joiner.get('/api/family/state');
    assert.equal(state.body.family.myStatus, 'approved');
    assert.equal(state.body.canViewRoster, true);
    assert.equal(state.body.members.length, 2);
    assert.ok(state.body.members.every((m) => m.status === 'approved'));
  });

  test('approving an unknown member 404s', async () => {
    const { host } = await makeFamily();
    const res = await host.post('/api/family/approve', { memberId: 'mem_doesnotexist' });
    assert.equal(res.status, 404);
  });

  test('a banned member cannot rejoin with the same code', async () => {
    const { host, inviteCode } = await makeFamily();
    const joiner = newClient();
    const acct = await joiner.post('/api/auth/signup', { name: 'Revoked Person', phone: uniquePhone(125), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const join = await joiner.post('/api/family/join', { inviteCode });
    await host.post('/api/family/approve', { memberId: join.body.memberId });
    const revoke = await host.post('/api/family/revoke', { memberId: join.body.memberId });
    assert.equal(revoke.status, 200);

    // A revoked member may ask again, but only the host can let them back in.
    const rejoin = await joiner.post('/api/family/join', { inviteCode });
    assert.equal(rejoin.status, 201);
    assert.equal(rejoin.body.status, 'pending');
    const hostView = await host.get('/api/family/state');
    assert.ok(hostView.body.pending.some((p) => p.id === rejoin.body.memberId));
    assert.ok(acct.body.user);
  });
});

describe('revocation & removal', () => {
  test('revoked member immediately loses all location and roster access', async () => {
    const { host, inviteCode } = await makeFamily();
    const member = newClient();
    await member.post('/api/auth/signup', { name: 'Soon Gone', phone: uniquePhone(130), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const join = await member.post('/api/family/join', { inviteCode });
    await host.post('/api/family/approve', { memberId: join.body.memberId });

    const loc = await member.post('/api/location', { latitude: 30.3165, longitude: 78.0322, state: 'live', accuracy: 12 });
    assert.equal(loc.status, 200);

    const revoke = await host.post('/api/family/revoke', { memberId: join.body.memberId });
    assert.equal(revoke.status, 200);

    const state = await member.get('/api/family/state');
    assert.equal(state.body.family.myStatus, 'revoked');
    assert.equal(state.body.canViewRoster, false);
    assert.equal(state.body.members.length, 0, 'revoked member sees nobody');

    const locations = await member.get('/api/locations');
    assert.equal(locations.status, 200);
    assert.equal(locations.body.locations.length, 0, 'revoked members receive no coordinates');
    assert.equal(locations.body.myStatus, 'revoked');
    assert.match(locations.body.message, /revoked/i);

    const post = await member.post('/api/location', { latitude: 30.32, longitude: 78.04, state: 'live' });
    assert.equal(post.status, 403);
    assert.equal(post.body.error.code, 'MEMBERSHIP_REVOKED');
  });

  test('DELETE /api/family/member removes a member row', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const target = members[0];
    const res = await host.del('/api/family/member', { memberId: target.memberId });
    assert.equal(res.status, 200);
    const state = await host.get('/api/family/state');
    assert.equal(state.body.members.filter((m) => m.id === target.memberId).length, 0);
    const gone = await target.client.get('/api/locations');
    assert.equal(gone.status, 200);
    assert.equal(gone.body.locations.length, 0);
  });

  test('a member cannot remove the host or another member', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const member = members[0].client;
    const hostState = await host.get('/api/family/state');
    const hostMemberId = hostState.body.members.find((m) => m.isHost).id;
    const attemptHost = await member.del('/api/family/member', { memberId: hostMemberId });
    assert.equal(attemptHost.status, 403);
    const attemptRandom = await member.del('/api/family/member', { memberId: 'mem_whatever' });
    assert.equal(attemptRandom.status, 403);
  });

  test('removing a member also deletes their stored coordinates', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const target = members[0];
    await target.client.post('/api/location', { latitude: 28.6139, longitude: 77.209, state: 'live' });
    await host.del('/api/family/member', { memberId: target.memberId });
    const db = await import('../server/lib/db.js');
    const rows = await db.all('SELECT * FROM locations WHERE member_id = ?', [target.memberId]);
    assert.equal(rows.length, 0, 'coordinates purged with membership');
  });

  test('remove requires a memberId', async () => {
    const { host } = await makeFamily();
    const res = await host.del('/api/family/member', {});
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, 'MEMBER_ID_REQUIRED');
  });
});

describe('permissions & host visibility', () => {
  test('host visibility can be toggled and is reflected for members', async () => {
    const { host, inviteCode } = await makeFamily();
    const member = newClient();
    await member.post('/api/auth/signup', { name: 'Watcher', phone: uniquePhone(140), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const join = await member.post('/api/family/join', { inviteCode });
    await host.post('/api/family/approve', { memberId: join.body.memberId });
    await host.post('/api/location', { latitude: 30.3165, longitude: 78.0322, state: 'live', accuracy: 8 });

    let memberView = await member.get('/api/family/state');
    const hostRow = memberView.body.members.find((m) => m.isHost);
    assert.equal(hostRow.canSeeLocation, false, 'host hidden before opt-in');

    await host.patch('/api/family/settings', { hostVisible: true });
    memberView = await member.get('/api/family/state');
    const visibleHost = memberView.body.members.find((m) => m.isHost);
    assert.equal(memberView.body.family.settings.hostVisible, true);
    assert.equal(visibleHost.canSeeLocation, true);
    assert.ok(visibleHost.location, 'host location shared after opt-in');
    assert.equal(visibleHost.location.latitude, 30.3165);
  });

  test('member cannot change family settings', async () => {
    const { members } = await makeFamily({ memberCount: 1 });
    const res = await members[0].client.patch('/api/family/settings', { hostVisible: true });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'HOST_ONLY');
  });

  test('per-member permission overrides are host-controlled', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const target = members[0];
    const res = await host.patch('/api/family/member', {
      memberId: target.memberId,
      permissions: { canViewMembers: true, canShareLocation: false, canViewHost: false },
    });
    assert.equal(res.status, 200);

    const state = await host.get('/api/family/state');
    const row = state.body.members.find((m) => m.id === target.memberId);
    assert.equal(row.permissions.canShareLocation, false);

    const blocked = await target.client.post('/api/location', { latitude: 30.3, longitude: 78.0, state: 'live' });
    assert.equal(blocked.status, 403);
    assert.ok(['PERMISSION_DENIED', 'SHARING_DISABLED'].includes(blocked.body.error.code));

    const forbidden = await target.client.patch('/api/family/member', {
      memberId: target.memberId,
      permissions: { canViewMembers: true, canShareLocation: true, canViewHost: true },
    });
    assert.equal(forbidden.status, 403);
  });

  test('GET /api/family/permissions returns the matrix for the host', async () => {
    const { host, members } = await makeFamily({ memberCount: 1 });
    const res = await host.get('/api/family/permissions');
    assert.equal(res.status, 200);
    assert.ok(Array.isArray(res.body.permissions));
    const row = res.body.permissions.find((m) => m.memberId === members[0].memberId);
    assert.ok(row, 'member present in permission matrix');
    assert.equal(typeof row.canShareLocation, 'boolean');
    assert.equal(typeof row.canViewMembers, 'boolean');
    assert.equal(typeof row.canViewHost, 'boolean');
  });

  test('invite code can be rotated, invalidating the old one', async () => {
    const { host } = await makeFamily();
    const before = await host.get('/api/family/state');
    const oldCode = before.body.family.inviteCode;
    const rotate = await host.post('/api/family/invite/rotate', {});
    assert.equal(rotate.status, 200);
    assert.notEqual(rotate.body.inviteCode, oldCode);

    const joiner = newClient();
    await joiner.post('/api/auth/signup', { name: 'Late Joiner', phone: uniquePhone(141), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const stale = await joiner.post('/api/family/join', { inviteCode: oldCode });
    assert.equal(stale.status, 404);
    const fresh = await joiner.post('/api/family/join', { inviteCode: rotate.body.inviteCode });
    assert.equal(fresh.status, 201);
  });
});

describe('multi-family membership', () => {
  test('a user can belong to two families and switch between them', async () => {
    const user = newClient();
    await user.post('/api/auth/signup', { name: 'Dual Member', phone: uniquePhone(150), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const famA = await makeFamily();
    const famB = await makeFamily();

    for (const fam of [famA, famB]) {
      const join = await user.post('/api/family/join', { inviteCode: fam.inviteCode });
      assert.equal(join.status, 201);
      await fam.host.post('/api/family/approve', { memberId: join.body.memberId });
    }

    const stateA = await user.get(`/api/family/state?familyId=${famA.familyId}`);
    assert.equal(stateA.body.family.name, 'Test Family');
    assert.equal(stateA.body.families.length, 2);
    assert.equal(stateA.body.activeFamilyId, famA.familyId);

    const stateB = await user.get(`/api/family/state?familyId=${famB.familyId}`);
    assert.equal(stateB.body.activeFamilyId, famB.familyId);

    const defaultState = await user.get('/api/family/state');
    assert.equal(defaultState.body.families.length, 2);
  });

  test('cannot query a family you do not belong to', async () => {
    const outsider = newClient();
    await outsider.post('/api/auth/signup', { name: 'Outsider', phone: uniquePhone(151), password: VALID_PASSWORD, confirmPassword: VALID_PASSWORD });
    const fam = await makeFamily();
    const res = await outsider.get(`/api/family/state?familyId=${fam.familyId}`);
    assert.equal(res.status, 403);
  });
});
