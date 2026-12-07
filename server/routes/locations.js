/** Location routes: authorized live snapshot + encrypted coordinate ingestion. */
import express from 'express';
import { config } from '../config.js';
import * as db from '../lib/db.js';
import { decryptNumber, encryptNumber, randomId } from '../lib/crypto.js';
import { badRequest, forbidden } from '../lib/errors.js';
import { asyncHandler } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { RateLimiter } from '../lib/ratelimit.js';
import { validateCoordinates, validateOptionalNumber } from '../lib/validate.js';
import * as familyService from '../services/familyService.js';
import * as locationHistory from '../services/locationHistory.js';
import { locationVisibility } from '../services/permissions.js';
import { requireAuth } from '../services/authService.js';

const router = express.Router();
const locationLimiter = new RateLimiter({
  name: 'location',
  limit: config.rateLimits.locationPerMinute,
  windowMs: 60000,
});

/**
 * GET /api/locations
 * Returns only the coordinates the caller is authorized to see, with per-member
 * `hiddenReason` so the UI can explain *why* something is not visible.
 */
router.get(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const requested = typeof req.query.familyId === 'string' ? req.query.familyId : null;
    const { familyId } = await familyService.resolveFamilyId(req.user.id, requested);
    if (!familyId) return res.json({ familyId: null, locations: [], hidden: [] });

    const context = await familyService.getFamilyContext(familyId, { force: true });
    if (!context) return res.json({ familyId: null, locations: [], hidden: [] });
    const viewer = context.byUserId.get(req.user.id);
    if (!viewer) throw forbidden('You are not a member of this family server.', 'NOT_A_MEMBER');
    if (viewer.status !== 'approved') {
      return res.json({
        familyId,
        myStatus: viewer.status,
        locations: [],
        hidden: [],
        message: viewer.status === 'pending'
          ? 'Live locations unlock after the host approves you.'
          : 'Your access to this family server has been revoked.',
      });
    }

    const rows = await db.all('SELECT * FROM locations WHERE family_server_id = ?', [familyId]);
    const byMember = new Map(rows.map((r) => [r.member_id, r]));

    const locations = [];
    const hidden = [];
    for (const target of context.members) {
      if (target.status !== 'approved') continue;
      const { visible, reason } = locationVisibility({ viewer, target, settings: context.settings });
      if (!visible) {
        if (target.userId !== req.user.id && (viewer.role === 'host' || context.settings.memberVisibility)) {
          hidden.push({ memberId: target.id, name: target.displayName || target.name, reason });
        }
        continue;
      }
      const payload = familyService.locationPayload(byMember.get(target.id));
      locations.push({
        memberId: target.id,
        userId: target.userId,
        name: target.displayName || target.name,
        initials: familyService.initials(target.displayName || target.name),
        role: target.role,
        isSelf: target.userId === req.user.id,
        location: payload,
      });
    }
    return res.json({
      familyId,
      myStatus: 'approved',
      sharingAllowed: viewer.permissions.canShareLocation,
      locations,
      hidden,
      serverTime: db.now(),
    });
  }),
);

/**
 * POST /api/location
 * Body: { latitude, longitude, accuracy?, heading?, speed?, familyId? }
 * Coordinates are AES-256-GCM encrypted before they touch the database.
 */
router.post(
  '/',
  requireAuth,
  locationLimiter.middleware((req) => req.user.id, 'You are sending location updates too quickly.'),
  asyncHandler(async (req, res) => {
    const body = req.body || {};
    const coords = validateCoordinates(body.latitude, body.longitude, body.accuracy);
    if (!coords.ok) throw badRequest('INVALID_COORDINATES', coords.error, { location: coords.error });
    const heading = validateOptionalNumber(body.heading, { min: 0, max: 360, label: 'Heading' });
    if (!heading.ok) throw badRequest('INVALID_HEADING', heading.error);
    const speed = validateOptionalNumber(body.speed, { min: 0, max: 1000, label: 'Speed' });
    if (!speed.ok) throw badRequest('INVALID_SPEED', speed.error);

    const requested = typeof body.familyId === 'string' ? body.familyId : null;
    const { familyId } = await familyService.resolveFamilyId(req.user.id, requested);
    if (!familyId) throw badRequest('NO_FAMILY', 'Create or join a family server before sharing your location.');
    const context = await familyService.getFamilyContext(familyId, { force: true });
    const member = context?.byUserId.get(req.user.id);
    if (!member) throw forbidden('You are not a member of this family server.', 'NOT_A_MEMBER');
    if (member.status !== 'approved') {
      throw forbidden(
        member.status === 'pending' ? 'Sharing unlocks after host approval.' : 'Your access has been revoked.',
        member.status === 'pending' ? 'PENDING_APPROVAL' : 'MEMBERSHIP_REVOKED',
      );
    }
    if (!member.permissions.canShareLocation) {
      throw forbidden('Location sharing is switched off for your account. Enable it in Permissions.', 'SHARING_DISABLED');
    }

    const nowIso = db.now();
    const latEnc = encryptNumber(coords.latitude);
    const lngEnc = encryptNumber(coords.longitude);
    const existing = await db.get('SELECT id FROM locations WHERE member_id = ?', [member.id]);
    if (existing) {
      await db.run(
        `UPDATE locations SET latitude = ?, longitude = ?, accuracy = ?, heading = ?, speed = ?, updated_at = ? WHERE member_id = ?`,
        [latEnc, lngEnc, coords.accuracy, heading.value, speed.value, nowIso, member.id],
      );
    } else {
      await db.run(
        `INSERT INTO locations (id, family_server_id, member_id, latitude, longitude, accuracy, heading, speed, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [randomId('loc_'), familyId, member.id, latEnc, lngEnc, coords.accuracy, heading.value, speed.value, nowIso],
      );
    }
    await db.run('UPDATE family_members SET last_seen = ? WHERE id = ?', [nowIso, member.id]);

    /*
     * Keep the 24-hour trail alongside the live pin.
     *
     * A failure here must not fail the upload: the live position is the thing
     * that matters in the moment, and a full history table or an encryption
     * hiccup is not a reason to tell someone their location was not shared.
     */
    await locationHistory.recordPoint({
      familyId,
      memberId: member.id,
      latitude: coords.latitude,
      longitude: coords.longitude,
      accuracy: coords.accuracy,
      heading: heading.value,
      speed: speed.value,
      at: nowIso,
    }).catch((err) => logger.warn('location_history.record_failed', { memberId: member.id, err: err.message }));

    const location = {
      latitude: coords.latitude,
      longitude: coords.longitude,
      accuracy: coords.accuracy,
      heading: heading.value,
      speed: speed.value,
      updatedAt: nowIso,
      ageSeconds: 0,
    };
    // Fan the new position out to every family member authorized to see it.
    req.app.get('realtime')?.broadcastLocation({ familyId, memberId: member.id, location }).catch(() => {});

    logger.debug('location.updated', { familyId, memberId: member.id, accuracy: coords.accuracy });
    res.json({ ok: true, memberId: member.id, location, familyId });
  }),
);

/**
 * GET /api/locations/history?memberId=…&familyId=…
 *
 * The last 24 hours of where one person moved, for someone allowed to see them.
 *
 * The permission check is deliberately not new: `locationVisibility` decides,
 * exactly as it does for the live pin. History is strictly more revealing than
 * a single current position, so anything that hides the pin must hide the
 * trail too — same function, same reason code in the response, so the UI can
 * explain it identically.
 */
router.get(
  '/history',
  requireAuth,
  asyncHandler(async (req, res) => {
    const requested = typeof req.query.familyId === 'string' ? req.query.familyId : null;
    const { familyId } = await familyService.resolveFamilyId(req.user.id, requested);
    if (!familyId) return res.json({ familyId: null, points: [], message: 'Join a family server first.' });

    const context = await familyService.getFamilyContext(familyId, { force: true });
    if (!context) return res.json({ familyId: null, points: [] });
    const viewer = context.byUserId.get(req.user.id);
    if (!viewer) throw forbidden('You are not a member of this family server.', 'NOT_A_MEMBER');
    if (viewer.status !== 'approved') {
      return res.json({
        familyId,
        points: [],
        message: viewer.status === 'pending'
          ? 'History unlocks after the host approves you.'
          : 'Your access to this family server has been revoked.',
      });
    }

    // Default to the caller's own trail: that needs no permission at all.
    const wanted = typeof req.query.memberId === 'string' ? req.query.memberId : viewer.id;
    const target = context.byId.get(wanted) || context.members.find((m) => m.userId === wanted);
    if (!target) throw badRequest('UNKNOWN_MEMBER', 'That member is not part of this family server.');

    const { visible, reason } = locationVisibility({ viewer, target, settings: context.settings });
    if (!visible) {
      return res.json({
        familyId,
        memberId: target.id,
        visible: false,
        reason,
        points: [],
        message: 'You cannot see this member\'s location, so there is no trail to show.',
      });
    }

    const trail = await locationHistory.readTrail(target.id);
    res.setHeader('Cache-Control', 'no-store');
    return res.json({
      familyId,
      memberId: target.id,
      name: target.displayName || target.name,
      isSelf: target.userId === req.user.id,
      visible: true,
      reason: null,
      points: trail.points,
      summary: locationHistory.summarise(trail.points),
      since: trail.since,
      retentionHours: trail.retentionHours,
      truncated: trail.truncated,
      serverTime: db.now(),
    });
  }),
);

/** DELETE /api/location — stop sharing and delete my stored coordinates. */
router.delete(
  '/',
  requireAuth,
  asyncHandler(async (req, res) => {
    const requested = typeof req.query.familyId === 'string' ? req.query.familyId : null;
    const { familyId } = await familyService.resolveFamilyId(req.user.id, requested);
    if (!familyId) return res.json({ ok: true, removed: 0 });
    const context = await familyService.getFamilyContext(familyId, { force: true });
    const member = context?.byUserId.get(req.user.id);
    if (!member) return res.json({ ok: true, removed: 0 });
    await db.run('DELETE FROM locations WHERE member_id = ?', [member.id]);
    // Stopping sharing means the trail goes too. Leaving 24 hours of movement
    // behind after someone asked to stop being tracked would break the promise
    // the delete button makes.
    await locationHistory.deleteMemberTrail(member.id);
    // Tell the family so their map drops the pin instead of showing a stale one.
    try {
      await req.app.get('realtime')?.notifyFamilyChanged?.(familyId, 'location:cleared', { memberId: member.id });
    } catch { /* realtime is best-effort */ }
    logger.info('location.cleared', { familyId, memberId: member.id });
    res.json({ ok: true, removed: 1, memberId: member.id });
  }),
);

/** GET /api/locations/history?memberId=…&limit=  — lightweight trail from audit-free storage.
 *  Only the member themselves or the host may read it; requires sharing permission on the target. */
router.get(
  '/member/:memberId',
  requireAuth,
  asyncHandler(async (req, res) => {
    const requested = typeof req.query.familyId === 'string' ? req.query.familyId : null;
    const { familyId } = await familyService.resolveFamilyId(req.user.id, requested);
    if (!familyId) return res.json({ location: null });
    const context = await familyService.getFamilyContext(familyId, { force: true });
    const viewer = context?.byUserId.get(req.user.id);
    if (!viewer || viewer.status !== 'approved') throw forbidden('You do not have access to this family server.');
    const target = context.byId.get(String(req.params.memberId));
    if (!target) return res.json({ location: null });
    const { visible } = locationVisibility({ viewer, target, settings: context.settings });
    if (!visible) throw forbidden('You are not allowed to view that member’s location.', 'LOCATION_HIDDEN');
    const row = await db.get('SELECT * FROM locations WHERE member_id = ?', [target.id]);
    const payload = familyService.locationPayload(row);
    res.json({
      memberId: target.id,
      location: payload,
      latitude: payload?.latitude ?? null,
      longitude: payload?.longitude ?? null,
    });
  }),
);

export { decryptNumber };
export default router;
