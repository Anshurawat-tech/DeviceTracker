/** Family server routes: create, join, state, members, approvals, permissions, settings. */
import express from 'express';
import { config } from '../config.js';
import { badRequest, forbidden, notFound } from '../lib/errors.js';
import { asyncHandler } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { validateFamilyName, validateId } from '../lib/validate.js';
import * as familyService from '../services/familyService.js';
import * as alertRecipients from '../services/alertRecipients.js';
import { appLink, joinMessage, sendSmsBatch, smsConfigured } from '../services/notifications.js';
import { requireAuth } from '../services/authService.js';

const router = express.Router();
router.use(requireAuth);

/**
 * Does the host want a text about a stranger asking to join?
 *
 * Only the host can approve, so only the host is told, and never about their
 * own request. Returns whether an SMS actually went out, for the response the
 * requester sees.
 */
async function notifyHostOfJoinRequest({ familyId, userId, userName, familyName }) {
  if (!config.notifications.notifyJoinRequests || !smsConfigured()) return false;

  const recipients = await alertRecipients.joinRequestRecipients({ familyId, userId });
  if (recipients.length === 0) return false;

  const text = joinMessage({ name: userName, familyName, appUrl: appLink('members') });
  const result = await sendSmsBatch({ recipients, body: text });
  return result.sent > 0;
}

/* ------------------------------------------------------------------ create */
router.post(
  '/create',
  asyncHandler(async (req, res) => {
    const nameCheck = validateFamilyName(req.body?.name);
    if (!nameCheck.ok) throw badRequest('INVALID_FAMILY_NAME', nameCheck.error, { name: nameCheck.error });
    const result = await familyService.createFamily({
      userId: req.user.id,
      userName: req.user.name,
      name: nameCheck.value,
    });
    logger.info('family.created', { familyId: result.familyId, userId: req.user.id });
    const state = await familyService.getFamilyState(req.user.id, { familyId: result.familyId });
    res.status(201).json({ ...result, state });
  }),
);

/* -------------------------------------------------------------------- join */
router.post(
  '/join',
  asyncHandler(async (req, res) => {
    const result = await familyService.joinFamily({
      userId: req.user.id,
      userName: req.user.name,
      inviteCodeInput: req.body?.inviteCode,
    });
    logger.info('family.join_requested', { familyId: result.familyId, userId: req.user.id });

    /*
     * Tell the host, but never let it cost them the request.
     *
     * The in-app pending badge is the source of truth and is already written at
     * this point. The SMS is a convenience on top; if the provider is down or
     * the host has no number, the request still stands. So this is deliberately
     * not awaited into the response path's failure cases.
     */
    const notified = await notifyHostOfJoinRequest({
      familyId: result.familyId,
      userId: req.user.id,
      userName: req.user.name,
      familyName: result.familyName,
    }).catch((err) => {
      logger.warn('notification.join_request_failed', { familyId: result.familyId, err: err.message });
      return false;
    });

    res.status(201).json({
      ...result,
      notified,
      message: 'Request sent. The host must approve you before you can see live locations.',
    });
  }),
);

/* ------------------------------------------------------------------- state */
router.get(
  '/state',
  asyncHandler(async (req, res) => {
    const familyId = typeof req.query.familyId === 'string' ? req.query.familyId : null;
    if (familyId) {
      const check = validateId(familyId, 'family id');
      if (!check.ok) throw badRequest('INVALID_FAMILY_ID', check.error);
    }
    const state = await familyService.getFamilyState(req.user.id, { familyId });
    res.setHeader('Cache-Control', 'no-store');
    res.json(state);
  }),
);

/* ----------------------------------------------------------------- members */
router.get(
  '/members',
  asyncHandler(async (req, res) => {
    const state = await familyService.getFamilyState(req.user.id, {
      familyId: typeof req.query.familyId === 'string' ? req.query.familyId : null,
    });
    if (!state.family) return res.json({ members: [], pending: [], revoked: [], canManage: false });
    return res.json({
      familyId: state.activeFamilyId,
      members: state.members,
      pending: state.pending,
      revoked: state.revoked,
      canManage: state.canManage,
      canViewRoster: state.canViewRoster,
    });
  }),
);

/**
 * Resolve the family a mutation applies to.
 *
 * Clients normally send `familyId` explicitly (so multi-family users act on the
 * server they have selected). When it is omitted we fall back to the caller's
 * primary membership, which keeps single-family clients simple without ever
 * letting a non-member act on a server they don't belong to.
 */
async function requireFamilyId(req) {
  const raw = req.body?.familyId || req.query.familyId;
  if (raw === undefined || raw === null || raw === '') {
    const { familyId } = await familyService.resolveFamilyId(req.user.id, null);
    if (!familyId) throw notFound('You do not belong to a family server yet. Create or join one first.', 'NO_FAMILY');
    return familyId;
  }
  const check = validateId(raw, 'family id');
  if (!check.ok) throw badRequest('INVALID_FAMILY_ID', check.error);
  return check.value;
}

function memberIdFrom(req) {
  const raw = req.body?.memberId || req.query.memberId;
  const check = validateId(raw, 'member id');
  if (!check.ok) throw badRequest('INVALID_MEMBER_ID', check.error);
  return check.value;
}

/* ---------------------------------------------------------------- approve */
router.post(
  '/approve',
  asyncHandler(async (req, res) => {
    const familyId = await requireFamilyId(req);
    const memberId = memberIdFrom(req);
    const result = await familyService.approveMember({ familyId, hostUserId: req.user.id, memberId });
    logger.info('family.member_approved', { familyId, memberId });
    res.json({ ...result, message: 'Member approved. They can now share and view locations.' });
  }),
);

/* ----------------------------------------------------------------- revoke */
router.post(
  '/revoke',
  asyncHandler(async (req, res) => {
    const familyId = await requireFamilyId(req);
    const memberId = memberIdFrom(req);
    const result = await familyService.revokeMember({ familyId, hostUserId: req.user.id, memberId });
    logger.info('family.member_revoked', { familyId, memberId });
    res.json({ ...result, message: 'Access revoked and stored location removed.' });
  }),
);

/* ----------------------------------------------------------------- remove */
router.delete(
  '/member',
  asyncHandler(async (req, res) => {
    const familyId = await requireFamilyId(req);
    const rawMemberId = req.body?.memberId || req.query.memberId;
    if (!rawMemberId) throw badRequest('MEMBER_ID_REQUIRED', 'Choose which member to remove.');
    const memberId = memberIdFrom(req);
    const result = await familyService.removeMember({ familyId, hostUserId: req.user.id, memberId });
    logger.info('family.member_removed', { familyId, memberId });
    res.json({ ...result, message: 'Member removed from the family server.' });
  }),
);

/* -------------------------------------------------------- member settings */
router.patch(
  '/member',
  asyncHandler(async (req, res) => {
    const familyId = await requireFamilyId(req);
    const memberId = memberIdFrom(req);
    const { displayName, permissions } = req.body || {};
    let name;
    if (displayName !== undefined) {
      const trimmed = String(displayName).trim();
      if (trimmed.length < 1 || trimmed.length > 40) throw badRequest('INVALID_DISPLAY_NAME', 'Display name must be 1–40 characters.');
      name = trimmed;
    }
    if (permissions !== undefined && (typeof permissions !== 'object' || permissions === null)) {
      throw badRequest('INVALID_PERMISSIONS', 'Permissions must be an object.');
    }
    const result = await familyService.updateMember({
      familyId,
      hostUserId: req.user.id,
      memberId,
      displayName: name,
      permissions: permissions
        ? {
          canViewMembers: typeof permissions.canViewMembers === 'boolean' ? permissions.canViewMembers : undefined,
          canShareLocation: typeof permissions.canShareLocation === 'boolean' ? permissions.canShareLocation : undefined,
          canViewHost: typeof permissions.canViewHost === 'boolean' ? permissions.canViewHost : undefined,
        }
        : undefined,
    });
    res.json({ ...result, message: 'Member settings updated.' });
  }),
);

/* ------------------------------------------------------------ my prefs --- */
router.patch(
  '/me',
  asyncHandler(async (req, res) => {
    const familyId = await requireFamilyId(req);
    const { shareLocation, viewMembers } = req.body || {};
    if (shareLocation === undefined && viewMembers === undefined) {
      throw badRequest('NO_CHANGES', 'Nothing to update.');
    }
    const result = await familyService.updateMyPreferences({
      familyId,
      userId: req.user.id,
      shareLocation: typeof shareLocation === 'boolean' ? shareLocation : undefined,
      viewMembers: typeof viewMembers === 'boolean' ? viewMembers : undefined,
    });
    res.json({ ...result, message: 'Preferences updated.' });
  }),
);

/* --------------------------------------------------------- family settings */
router.patch(
  '/settings',
  asyncHandler(async (req, res) => {
    const familyId = await requireFamilyId(req);
    const body = req.body || {};
    const settings = {
      hostVisible: typeof body.hostVisible === 'boolean' ? body.hostVisible : undefined,
      memberVisibility: typeof body.memberVisibility === 'boolean' ? body.memberVisibility : undefined,
    };
    if (settings.hostVisible === undefined && settings.memberVisibility === undefined) {
      throw badRequest('NO_CHANGES', 'Nothing to update.');
    }
    const next = await familyService.updateSettings({ familyId, hostUserId: req.user.id, settings });
    res.json({ settings: next, message: 'Privacy settings saved.' });
  }),
);

/* ------------------------------------------------------------- invite code */
router.post(
  '/invite/rotate',
  asyncHandler(async (req, res) => {
    const familyId = await requireFamilyId(req);
    const result = await familyService.rotateInviteCode({ familyId, hostUserId: req.user.id });
    res.json({ ...result, message: 'New invite code generated. The old code no longer works.' });
  }),
);

router.patch(
  '/rename',
  asyncHandler(async (req, res) => {
    const familyId = await requireFamilyId(req);
    const nameCheck = validateFamilyName(req.body?.name);
    if (!nameCheck.ok) throw badRequest('INVALID_FAMILY_NAME', nameCheck.error, { name: nameCheck.error });
    const result = await familyService.renameFamily({ familyId, hostUserId: req.user.id, name: nameCheck.value });
    res.json({ ...result, message: 'Family server renamed.' });
  }),
);

/* ------------------------------------------------------------ permission grid */
router.get(
  '/permissions',
  asyncHandler(async (req, res) => {
    const state = await familyService.getFamilyState(req.user.id, {
      familyId: typeof req.query.familyId === 'string' ? req.query.familyId : null,
    });
    if (!state.family) return res.json({ permissions: [], settings: null });
    if (state.family.myStatus !== 'approved') throw forbidden('Your membership is not approved yet.', 'PENDING_APPROVAL');
    return res.json({
      familyId: state.activeFamilyId,
      canManage: state.canManage,
      settings: state.family.settings,
      myPermissions: state.family.myPermissions,
      permissions: state.family.isHost
        ? state.members
          .filter((m) => !m.isSelf && m.role === 'member')
          .map((m) => ({ memberId: m.id, name: m.name, status: m.status, ...m.permissions }))
        : [],
    });
  }),
);

export default router;
