/**
 * Family servers: creation, invite/join, membership lifecycle, permissions,
 * and assembly of the authorized dashboard payload. No HTTP or WebSocket code here.
 */
import { randomCode, randomId, decryptNumber } from '../lib/crypto.js';
import * as db from '../lib/db.js';
import { AppError, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { normalizeInviteCode } from '../lib/validate.js';
import { logger } from '../lib/logger.js';
import { ROLE, STATUS, canManage, canViewRoster, defaultMemberPermissions, isApproved, isHost, locationVisibility, visibleMemberIds } from './permissions.js';

const CONTEXT_TTL_MS = 1500;
const contextCache = new Map(); // familyId -> { at, context }

export function toIso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function initials(name) {
  return String(name || '?')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() || '')
    .join('') || '?';
}

export function invalidateContext(familyId) {
  contextCache.delete(familyId);
}

async function audit(familyId, actorUserId, action, targetUserId = null, detail = null) {
  try {
    await db.run(
      'INSERT INTO audit_log (id, family_server_id, actor_user_id, action, target_user_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [randomId('log_'), familyId, actorUserId, action, targetUserId, detail, db.now()],
    );
  } catch (err) {
    logger.warn('audit write failed', { error: err.message });
  }
}

async function generateInviteCode() {
  for (let i = 0; i < 12; i += 1) {
    const code = `FC-${randomCode(5)}`;
    const existing = await db.get('SELECT id FROM family_servers WHERE invite_code = ?', [code]);
    if (!existing) return code;
  }
  throw new AppError(503, 'INVITE_CODE_UNAVAILABLE', 'Could not allocate an invite code. Please try again.');
}

async function insertPermissions(tx, familyId, memberId, perms) {
  await tx.run(
    `INSERT INTO permissions (id, family_server_id, member_id, can_view_members, can_share_location, can_view_host, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [randomId('perm_'), familyId, memberId, perms.canViewMembers ? 1 : 0, perms.canShareLocation ? 1 : 0, perms.canViewHost ? 1 : 0, db.now()],
  );
}

async function findHostMembership(familyId, userId) {
  return db.get('SELECT * FROM family_members WHERE family_server_id = ? AND user_id = ?', [familyId, userId]);
}

/* ------------------------------------------------------------------ creation */

export async function createFamily({ userId, userName, name }) {
  const existing = await db.get(
    `SELECT fm.id, fs.name FROM family_members fm
     JOIN family_servers fs ON fs.id = fm.family_server_id
     WHERE fm.user_id = ? AND fm.role = 'host' AND fm.status = 'approved'`,
    [userId],
  );
  if (existing) {
    throw conflict(`You already host "${existing.name}". Manage it from your dashboard.`, 'ALREADY_HOST');
  }

  const inviteCode = await generateInviteCode();
  const familyId = randomId('fam_');
  const memberId = randomId('mem_');
  const nowIso = db.now();

  await db.transaction(async (tx) => {
    await tx.run(
      'INSERT INTO family_servers (id, invite_code, name, host_user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      [familyId, inviteCode, name, userId, nowIso, nowIso],
    );
    await tx.run(
      `INSERT INTO family_members (id, family_server_id, user_id, role, status, display_name, created_at, approved_at, last_seen)
       VALUES (?, ?, ?, 'host', 'approved', ?, ?, ?, ?)`,
      [memberId, familyId, userId, userName, nowIso, nowIso, nowIso],
    );
    await tx.run(
      'INSERT INTO family_settings (family_server_id, host_visible, member_visibility, updated_at) VALUES (?, 0, 1, ?)',
      [familyId, nowIso],
    );
    await insertPermissions(tx, familyId, memberId, defaultMemberPermissions(true));
  });

  await audit(familyId, userId, 'family.created', userId, name);
  invalidateContext(familyId);
  return { familyId, inviteCode, memberId };
}

/* ---------------------------------------------------------------------- join */

export async function joinFamily({ userId, userName, inviteCodeInput }) {
  const parsed = normalizeInviteCode(inviteCodeInput);
  if (!parsed.ok) throw badRequest('INVALID_INVITE_CODE', parsed.error);

  const family = await db.get('SELECT * FROM family_servers WHERE invite_code = ?', [parsed.code]);
  if (!family) throw notFound('No family server matches that invite code. Ask your host for a new code.', 'INVALID_INVITE_CODE');

  const existing = await findHostMembership(family.id, userId);
  if (existing) {
    if (existing.status === STATUS.APPROVED) throw conflict('You are already a member of this family server.', 'ALREADY_MEMBER');
    if (existing.status === STATUS.PENDING) throw conflict('Your request is already waiting for the host to approve it.', 'ALREADY_PENDING');
    // revoked → allow a fresh request; reset the row
    const nowIso = db.now();
    await db.run(
      `UPDATE family_members SET status = 'pending', display_name = ?, created_at = ?, approved_at = NULL, last_seen = NULL WHERE id = ?`,
      [userName, nowIso, existing.id],
    );
    await db.run('UPDATE permissions SET can_share_location = 1, can_view_members = 1, can_view_host = 0, updated_at = ? WHERE member_id = ?', [nowIso, existing.id]);
    invalidateContext(family.id);
    await audit(family.id, userId, 'member.requested_again', userId, userName);
    return { familyId: family.id, familyName: family.name, status: STATUS.PENDING, memberId: existing.id };
  }

  const memberId = randomId('mem_');
  const nowIso = db.now();
  await db.transaction(async (tx) => {
    await tx.run(
      `INSERT INTO family_members (id, family_server_id, user_id, role, status, display_name, created_at)
       VALUES (?, ?, ?, 'member', 'pending', ?, ?)`,
      [memberId, family.id, userId, userName, nowIso],
    );
    // Pending members get no sharing/viewing rights until approval.
    await insertPermissions(tx, family.id, memberId, { canViewMembers: false, canShareLocation: false, canViewHost: false });
  });

  invalidateContext(family.id);
  await audit(family.id, userId, 'member.requested', userId, userName);
  return { familyId: family.id, familyName: family.name, status: STATUS.PENDING, memberId };
}

/* ------------------------------------------------------------------- lookup */

export async function listFamilies(userId) {
  const rows = await db.all(
    `SELECT fs.id, fs.name, fs.invite_code, fs.host_user_id, fs.created_at, fm.id AS membership_id, fm.role, fm.status
     FROM family_members fm
     JOIN family_servers fs ON fs.id = fm.family_server_id
     WHERE fm.user_id = ?
     ORDER BY CASE fm.status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, fs.created_at ASC`,
    [userId],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    role: r.role,
    status: r.status,
    membershipId: r.membership_id,
    isHost: r.role === ROLE.HOST,
    createdAt: toIso(r.created_at),
  }));
}

async function loadPermissions(familyId) {
  const rows = await db.all('SELECT * FROM permissions WHERE family_server_id = ?', [familyId]);
  const map = new Map();
  for (const r of rows) {
    map.set(r.member_id, {
      canViewMembers: !!r.can_view_members,
      canShareLocation: !!r.can_share_location,
      canViewHost: !!r.can_view_host,
    });
  }
  return map;
}

async function loadSettings(familyId) {
  let row = await db.get('SELECT * FROM family_settings WHERE family_server_id = ?', [familyId]);
  if (!row) {
    await db.run('INSERT INTO family_settings (family_server_id, host_visible, member_visibility, updated_at) VALUES (?, 0, 1, ?)', [familyId, db.now()]);
    row = { host_visible: 0, member_visibility: 1 };
  }
  return { hostVisible: !!row.host_visible, memberVisibility: !!row.member_visibility };
}

/** Full membership context (cached very briefly to keep WS updates cheap). */
export async function getFamilyContext(familyId, { force = false } = {}) {
  const cached = contextCache.get(familyId);
  if (!force && cached && Date.now() - cached.at < CONTEXT_TTL_MS) return cached.context;
  const family = await db.get('SELECT * FROM family_servers WHERE id = ?', [familyId]);
  if (!family) return null;
  const [memberRows, permMap, settings] = await Promise.all([
    db.all(
      `SELECT fm.*, u.name AS user_name, u.phone AS user_phone
       FROM family_members fm JOIN users u ON u.id = fm.user_id
       WHERE fm.family_server_id = ?
       ORDER BY CASE fm.role WHEN 'host' THEN 0 ELSE 1 END,
                CASE fm.status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END,
                fm.created_at ASC`,
      [familyId],
    ),
    loadPermissions(familyId),
    loadSettings(familyId),
  ]);
  const members = memberRows.map((m) => ({
    id: m.id,
    userId: m.user_id,
    familyId: m.family_server_id,
    name: m.user_name,
    phone: m.user_phone,
    displayName: m.display_name,
    role: m.role,
    status: m.status,
    createdAt: toIso(m.created_at),
    approvedAt: toIso(m.approved_at),
    lastSeen: toIso(m.last_seen),
    permissions: permMap.get(m.id) || { canViewMembers: false, canShareLocation: false, canViewHost: false },
  }));
  const context = {
    family: {
      id: family.id,
      name: family.name,
      inviteCode: family.invite_code,
      hostUserId: family.host_user_id,
      createdAt: toIso(family.created_at),
    },
    settings,
    members,
    byId: new Map(members.map((m) => [m.id, m])),
    byUserId: new Map(members.map((m) => [m.userId, m])),
  };
  contextCache.set(familyId, { at: Date.now(), context });
  return context;
}

/** Resolve the member row for a user in a family, or throw a precise authz error. */
export async function requireMembership(userId, familyId, { allowPending = false } = {}) {
  const member = await db.get(
    `SELECT fm.*, fs.name AS family_name FROM family_members fm
     JOIN family_servers fs ON fs.id = fm.family_server_id
     WHERE fm.family_server_id = ? AND fm.user_id = ?`,
    [familyId, userId],
  );
  if (!member) throw forbidden('You are not a member of this family server.', 'NOT_A_MEMBER');
  if (!allowPending && member.status !== STATUS.APPROVED) {
    throw forbidden(
      member.status === STATUS.PENDING
        ? 'Your request is still waiting for the host to approve it.'
        : 'Your access to this family server has been revoked.',
      member.status === STATUS.PENDING ? 'PENDING_APPROVAL' : 'MEMBERSHIP_REVOKED',
    );
  }
  return member;
}

/** Pick which family to show when the caller doesn't specify one. */
export async function resolveFamilyId(userId, requestedFamilyId) {
  if (requestedFamilyId) {
    const member = await db.get('SELECT * FROM family_members WHERE family_server_id = ? AND user_id = ?', [requestedFamilyId, userId]);
    if (!member) throw forbidden('You are not a member of that family server.', 'NOT_A_MEMBER');
    return { familyId: requestedFamilyId, member };
  }
  const member = await db.get(
    `SELECT fm.* FROM family_members fm
     WHERE fm.user_id = ?
     ORDER BY CASE fm.status WHEN 'approved' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, fm.created_at ASC
     LIMIT 1`,
    [userId],
  );
  if (!member) return { familyId: null, member: null };
  return { familyId: member.family_server_id, member };
}

/* ------------------------------------------------------------ location payload */

export function locationPayload(row) {
  if (!row) return null;
  const lat = decryptNumber(row.latitude);
  const lng = decryptNumber(row.longitude);
  if (lat === null || lng === null) return null;
  const updatedAt = toIso(row.updated_at);
  return {
    latitude: lat,
    longitude: lng,
    accuracy: row.accuracy === null || row.accuracy === undefined ? null : Number(row.accuracy),
    heading: row.heading === null || row.heading === undefined ? null : Number(row.heading),
    speed: row.speed === null || row.speed === undefined ? null : Number(row.speed),
    updatedAt,
    ageSeconds: updatedAt ? Math.max(0, Math.round((Date.now() - new Date(updatedAt).getTime()) / 1000)) : null,
  };
}

export async function getMemberLocation(memberId) {
  const row = await db.get('SELECT * FROM locations WHERE member_id = ?', [memberId]);
  return locationPayload(row);
}

/* -------------------------------------------------------------- dashboard state */

function publicMember(member, { isSelf, canSeeLocation, hiddenReason, location, online }) {
  return {
    id: member.id,
    userId: member.userId,
    name: isSelf ? member.name : member.displayName || member.name,
    displayName: member.displayName,
    initials: initials(member.displayName || member.name),
    role: member.role,
    status: member.status,
    isSelf,
    isHost: member.role === ROLE.HOST,
    approvedAt: member.approvedAt,
    lastSeen: member.lastSeen,
    online: !!online,
    permissions: isSelf || isHost || member.role === ROLE.MEMBER
      ? {
        canViewMembers: member.permissions.canViewMembers,
        canShareLocation: member.permissions.canShareLocation,
        canViewHost: member.permissions.canViewHost,
      }
      : member.permissions,
    canSeeLocation,
    hiddenReason: canSeeLocation ? null : hiddenReason,
    location: canSeeLocation ? location : null,
  };
}

/**
 * Assembles everything the dashboard needs for one user + family.
 * Only data the caller is authorized to see is ever included.
 */
export async function getFamilyState(userId, { familyId: requestedId = null } = {}) {
  const families = await listFamilies(userId);
  let { familyId, member } = await resolveFamilyId(userId, requestedId);
  if (!familyId) {
    return { user: null, families: [], family: null, activeFamilyId: null };
  }
  const context = await getFamilyContext(familyId, { force: true });
  if (!context) throw notFound('Family server no longer exists.', 'FAMILY_NOT_FOUND');
  const viewer = context.byUserId.get(userId);
  if (!viewer) throw forbidden('You are not a member of this family server.', 'NOT_A_MEMBER');

  const approved = isApproved(viewer);
  const viewerIsHost = isHost(viewer);

  // location rows for the whole family in one query
  let locationRows = [];
  if (approved) {
    locationRows = await db.all('SELECT * FROM locations WHERE family_server_id = ?', [familyId]);
  }
  const locById = new Map(locationRows.map((r) => [r.member_id, r]));

  const members = [];
  const pending = [];
  const revoked = [];

  for (const m of context.members) {
    const isSelf = m.userId === userId;
    const { visible, reason } = locationVisibility({ viewer, target: m, settings: context.settings });
    const canShow = approved && visible;
    if (m.status === STATUS.PENDING) {
      pending.push({
        id: m.id,
        name: m.displayName || m.name,
        initials: initials(m.displayName || m.name),
        requestedAt: m.createdAt,
        isSelf,
      });
      continue;
    }
    if (m.status === STATUS.REVOKED) {
      if (viewerIsHost) revoked.push({ id: m.id, name: m.displayName || m.name, initials: initials(m.displayName || m.name), revokedAt: m.lastSeen || m.createdAt });
      continue;
    }
    // Roster visibility: normal members with can_view_members off only see themselves + host.
    const rosterVisible = isSelf || viewerIsHost || viewer.permissions.canViewMembers;
    if (!rosterVisible) continue;

    members.push(
      publicMember(m, {
        isSelf,
        canSeeLocation: canShow,
        hiddenReason: reason,
        location: canShow ? locationPayload(locById.get(m.id)) : null,
        online: false,
      }),
    );
  }

  await db.run('UPDATE family_members SET last_seen = ? WHERE id = ? AND (last_seen IS NULL OR last_seen < ?)', [
    db.now(), viewer.id, db.now(-60000),
  ]);

  const alerts = approved
    ? (await db.all(
      `SELECT sa.*, fm.display_name AS member_name FROM safety_alerts sa
       JOIN family_members fm ON fm.id = sa.member_id
       WHERE sa.family_server_id = ? AND sa.resolved_at IS NULL
       ORDER BY sa.created_at DESC LIMIT 10`,
      [familyId],
    )).map((a) => ({
      id: a.id,
      type: a.type,
      memberId: a.member_id,
      memberName: a.member_name,
      message: a.message,
      latitude: decryptNumber(a.latitude),
      longitude: decryptNumber(a.longitude),
      accuracy: a.accuracy === null ? null : Number(a.accuracy),
      createdAt: toIso(a.created_at),
      mine: a.user_id === userId,
    }))
    : [];

  return {
    user: {
      id: viewer.userId,
      name: viewer.name,
      phone: viewer.phone,
      initials: initials(viewer.name),
    },
    families: families.filter((f) => f.status !== STATUS.REVOKED),
    activeFamilyId: familyId,
    family: {
      id: context.family.id,
      name: context.family.name,
      inviteCode: approved ? context.family.inviteCode : null,
      hostUserId: context.family.hostUserId,
      createdAt: context.family.createdAt,
      isHost: viewerIsHost,
      myRole: viewer.role,
      myStatus: viewer.status,
      myMembershipId: viewer.id,
      myPermissions: viewer.permissions,
      settings: context.settings,
      memberCount: members.filter((m) => m.status === STATUS.APPROVED).length,
      pendingCount: pending.length,
    },
    members,
    pending: viewerIsHost ? pending : [],
    revoked: viewerIsHost ? revoked : [],
    alerts,
    canManage: canManage(viewer),
    canViewRoster: canViewRoster(viewer),
    serverTime: db.now(),
  };
}

/** Visible member ids for a viewer — used by the realtime hub on every broadcast. */
export async function visibleIdsForUser(familyId, userId) {
  const context = await getFamilyContext(familyId);
  if (!context) return [];
  const viewer = context.byUserId.get(userId);
  if (!viewer || !isApproved(viewer)) return [];
  return visibleMemberIds(viewer, context);
}

/* --------------------------------------------------------------- host actions */

async function requireHostOf(familyId, userId) {
  const member = await requireMembership(userId, familyId);
  if (!canManage(member)) throw forbidden('Only the family host can do that.', 'HOST_ONLY');
  return member;
}

export async function findByMemberId(familyId, memberId) {
  const member = await db.get('SELECT * FROM family_members WHERE id = ? AND family_server_id = ?', [memberId, familyId]);
  if (!member) throw notFound('That family member was not found.', 'MEMBER_NOT_FOUND');
  return member;
}

export async function approveMember({ familyId, hostUserId, memberId }) {
  await requireHostOf(familyId, hostUserId);
  const target = await findByMemberId(familyId, memberId);
  if (target.role === ROLE.HOST) throw badRequest('The host is always approved.', 'INVALID_TARGET');
  if (target.status === STATUS.APPROVED) throw conflict('That member is already approved.', 'ALREADY_APPROVED');
  const nowIso = db.now();
  await db.transaction(async (tx) => {
    await tx.run(`UPDATE family_members SET status = 'approved', approved_at = ?, created_at = created_at WHERE id = ?`, [nowIso, memberId]);
    // A re-approved member starts clean: do not resurrect the trail from before
    // they were revoked.
    await tx.run('DELETE FROM locations WHERE member_id = ?', [memberId]);
    await tx.run('DELETE FROM location_history WHERE member_id = ?', [memberId]);
    await tx.run(
      `UPDATE permissions SET can_view_members = 1, can_share_location = 1, can_view_host = 0, updated_at = ? WHERE member_id = ?`,
      [nowIso, memberId],
    );
    const perm = await tx.get('SELECT id FROM permissions WHERE member_id = ?', [memberId]);
    if (!perm) {
      await insertPermissions(tx, familyId, memberId, defaultMemberPermissions(false));
    }
  });
  invalidateContext(familyId);
  await audit(familyId, hostUserId, 'member.approved', target.user_id, target.display_name);
  return { memberId, status: STATUS.APPROVED };
}

export async function revokeMember({ familyId, hostUserId, memberId }) {
  await requireHostOf(familyId, hostUserId);
  const target = await findByMemberId(familyId, memberId);
  if (target.role === ROLE.HOST) throw badRequest('You cannot revoke the host. Transferring ownership is not supported.', 'INVALID_TARGET');
  if (target.status === STATUS.REVOKED) {
    return { memberId, status: STATUS.REVOKED, already: true };
  }
  const nowIso = db.now();
  await db.transaction(async (tx) => {
    await tx.run(`UPDATE family_members SET status = 'revoked', last_seen = ? WHERE id = ?`, [nowIso, memberId]);
    await tx.run('UPDATE permissions SET can_view_members = 0, can_share_location = 0, can_view_host = 0, updated_at = ? WHERE member_id = ?', [nowIso, memberId]);
    // Revoke wipes the pin *and* the trail. Leaving 24 hours of movement behind
    // for a member whose access was just revoked would keep showing where they
    // went — exactly what revoking is meant to stop.
    await tx.run('DELETE FROM locations WHERE member_id = ?', [memberId]);
    await tx.run('DELETE FROM location_history WHERE member_id = ?', [memberId]);
  });
  invalidateContext(familyId);
  await audit(familyId, hostUserId, 'member.revoked', target.user_id, target.display_name);
  return { memberId, status: STATUS.REVOKED };
}

export async function removeMember({ familyId, hostUserId, memberId }) {
  await requireHostOf(familyId, hostUserId);
  const target = await findByMemberId(familyId, memberId);
  if (target.role === ROLE.HOST) throw badRequest('You cannot remove the host account.', 'INVALID_TARGET');
  await db.transaction(async (tx) => {
    await tx.run('DELETE FROM locations WHERE member_id = ?', [memberId]);
    await tx.run('DELETE FROM location_history WHERE member_id = ?', [memberId]);
    await tx.run('DELETE FROM permissions WHERE member_id = ?', [memberId]);
    await tx.run('DELETE FROM family_members WHERE id = ?', [memberId]);
  });
  invalidateContext(familyId);
  await audit(familyId, hostUserId, 'member.removed', target.user_id, target.display_name);
  return { memberId, removed: true };
}

export async function updateMember({ familyId, hostUserId, memberId, displayName, permissions: perms }) {
  await requireHostOf(familyId, hostUserId);
  const target = await findByMemberId(familyId, memberId);
  const nowIso = db.now();
  if (displayName !== undefined && target.role !== ROLE.HOST) {
    await db.run('UPDATE family_members SET display_name = ? WHERE id = ?', [displayName, memberId]);
  }
  if (perms && target.role !== ROLE.HOST) {
    await db.run(
      `UPDATE permissions SET
         can_view_members = COALESCE(?, can_view_members),
         can_share_location = COALESCE(?, can_share_location),
         can_view_host = COALESCE(?, can_view_host),
         updated_at = ?
       WHERE member_id = ?`,
      [
        perms.canViewMembers === undefined ? null : (perms.canViewMembers ? 1 : 0),
        perms.canShareLocation === undefined ? null : (perms.canShareLocation ? 1 : 0),
        perms.canViewHost === undefined ? null : (perms.canViewHost ? 1 : 0),
        nowIso,
        memberId,
      ],
    );
    if (perms.canShareLocation === false) {
      await db.run('DELETE FROM locations WHERE member_id = ?', [memberId]);
    }
  }
  invalidateContext(familyId);
  await audit(familyId, hostUserId, 'member.updated', target.user_id, JSON.stringify(perms || {}));
  return { memberId };
}

export async function updateSettings({ familyId, hostUserId, settings }) {
  await requireHostOf(familyId, hostUserId);
  const current = await loadSettings(familyId);
  const next = {
    hostVisible: settings.hostVisible === undefined ? current.hostVisible : !!settings.hostVisible,
    memberVisibility: settings.memberVisibility === undefined ? current.memberVisibility : !!settings.memberVisibility,
  };
  await db.run(
    'UPDATE family_settings SET host_visible = ?, member_visibility = ?, updated_at = ? WHERE family_server_id = ?',
    [next.hostVisible ? 1 : 0, next.memberVisibility ? 1 : 0, db.now(), familyId],
  );
  // When the host turns on host sharing, grant existing members the per-member view flag.
  if (next.hostVisible && !current.hostVisible) {
    await db.run(
      `UPDATE permissions SET can_view_host = 1, updated_at = ?
       WHERE family_server_id = ? AND member_id IN (SELECT id FROM family_members WHERE family_server_id = ? AND role = 'member' AND status = 'approved')`,
      [db.now(), familyId, familyId],
    );
  }
  invalidateContext(familyId);
  await audit(familyId, hostUserId, 'settings.updated', null, JSON.stringify(next));
  return next;
}

/** Member-side switches: my own sharing + whether I can see other members. */
export async function updateMyPreferences({ familyId, userId, shareLocation, viewMembers }) {
  const member = await requireMembership(familyId, userId);
  const nowIso = db.now();
  if (shareLocation !== undefined) {
    await db.run('UPDATE permissions SET can_share_location = ?, updated_at = ? WHERE member_id = ?', [shareLocation ? 1 : 0, nowIso, member.id]);
    if (!shareLocation) await db.run('DELETE FROM locations WHERE member_id = ?', [member.id]);
  }
  if (viewMembers !== undefined) {
    await db.run('UPDATE permissions SET can_view_members = ?, updated_at = ? WHERE member_id = ?', [viewMembers ? 1 : 0, nowIso, member.id]);
  }
  invalidateContext(familyId);
  return { memberId: member.id };
}

export async function rotateInviteCode({ familyId, hostUserId }) {
  await requireHostOf(familyId, hostUserId);
  const code = await generateInviteCode();
  await db.run('UPDATE family_servers SET invite_code = ?, updated_at = ? WHERE id = ?', [code, db.now(), familyId]);
  invalidateContext(familyId);
  await audit(familyId, hostUserId, 'invite.rotated');
  return { inviteCode: code };
}

export async function renameFamily({ familyId, hostUserId, name }) {
  await requireHostOf(familyId, hostUserId);
  await db.run('UPDATE family_servers SET name = ?, updated_at = ? WHERE id = ?', [name, db.now(), familyId]);
  invalidateContext(familyId);
  return { name };
}

/* ------------------------------------------------------------------- alerts */

export async function createAlert({ familyId, userId, memberId, type = 'sos', message = null, location = null }) {
  const id = randomId('sos_');
  await db.run(
    `INSERT INTO safety_alerts (id, family_server_id, member_id, user_id, type, message, latitude, longitude, accuracy, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id, familyId, memberId, userId, type, message,
      location?.latitude !== undefined ? (await import('../lib/crypto.js')).encryptNumber(location.latitude) : null,
      location?.longitude !== undefined ? (await import('../lib/crypto.js')).encryptNumber(location.longitude) : null,
      location?.accuracy ?? null, db.now(),
    ],
  );
  await audit(familyId, userId, 'sos.raised', userId, type);
  return { id, createdAt: db.now() };
}

export async function resolveAlert({ familyId, userId, alertId }) {
  await requireHostOf(familyId, userId);
  await db.run('UPDATE safety_alerts SET resolved_at = ?, resolved_by = ? WHERE id = ? AND family_server_id = ?', [db.now(), userId, alertId, familyId]);
  return { id: alertId, resolved: true };
}

export { ROLE, STATUS, isHost, isApproved, locationVisibility };
