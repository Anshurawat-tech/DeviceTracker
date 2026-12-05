/** Safety routes: SOS alerts, trusted contacts. */
import express from 'express';
import { config } from '../config.js';
import * as db from '../lib/db.js';
import { decryptField, encryptField, randomId } from '../lib/crypto.js';
import { badRequest, forbidden } from '../lib/errors.js';
import { asyncHandler } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { RateLimiter } from '../lib/ratelimit.js';
import { validateCoordinates, validateId, normalizePhone } from '../lib/validate.js';
import * as familyService from '../services/familyService.js';
import { requireAuth } from '../services/authService.js';

const router = express.Router();
router.use(requireAuth);

const sosLimiter = new RateLimiter({
  name: 'sos',
  limit: config.rateLimits.sosPerHour,
  windowMs: 60 * 60 * 1000,
});

/* --------------------------------------------------------------------- SOS */
router.post(
  '/sos',
  sosLimiter.middleware((req) => req.user.id, 'SOS limit reached for this hour. If this is a real emergency, call your local emergency number.'),
  asyncHandler(async (req, res) => {
    const requested = typeof req.body?.familyId === 'string' ? req.body.familyId : null;
    const { familyId } = await familyService.resolveFamilyId(req.user.id, requested);
    if (!familyId) throw badRequest('NO_FAMILY', 'Join a family server before raising an SOS.');
    const context = await familyService.getFamilyContext(familyId, { force: true });
    const member = context?.byUserId.get(req.user.id);
    if (!member) throw forbidden('You are not a member of this family server.', 'NOT_A_MEMBER');
    if (member.status !== 'approved') throw forbidden('Only approved members can raise an SOS in this family.', 'PENDING_APPROVAL');

    let location = null;
    if (req.body?.latitude !== undefined && req.body?.longitude !== undefined) {
      const coords = validateCoordinates(req.body.latitude, req.body.longitude, req.body.accuracy);
      if (!coords.ok) throw badRequest('INVALID_COORDINATES', coords.error);
      location = { latitude: coords.latitude, longitude: coords.longitude, accuracy: coords.accuracy };
    }
    const message = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 240) : null;

    const alert = await familyService.createAlert({
      familyId,
      userId: req.user.id,
      memberId: member.id,
      type: 'sos',
      message,
      location,
    });

    // Notification provider is optional — the demo shows an in-app confirmation instead.
    const notification = {
      delivered: false,
      provider: config.notifications.provider,
      message:
        config.notifications.provider === 'none'
          ? 'Demo mode: your family was alerted inside the app. No SMS was sent because no notification provider is configured.'
          : 'Alert queued for delivery to your family.',
    };

    logger.warn('sos.raised', { familyId, memberId: member.id });
    req.app.get('realtime')?.notifyAlert(familyId, {
      id: alert.id,
      memberId: member.id,
      memberName: member.display_name || member.name,
      message,
      latitude: location?.latitude ?? null,
      longitude: location?.longitude ?? null,
      accuracy: location?.accuracy ?? null,
      createdAt: alert.createdAt,
    }).catch(() => {});

    res.status(201).json({ alert: { ...alert, type: 'sos', location }, notification });
  }),
);

router.get(
  '/alerts',
  asyncHandler(async (req, res) => {
    const requested = typeof req.query.familyId === 'string' ? req.query.familyId : null;
    const { familyId } = await familyService.resolveFamilyId(req.user.id, requested);
    if (!familyId) return res.json({ alerts: [] });
    const state = await familyService.getFamilyState(req.user.id, { familyId });
    res.json({ alerts: state.alerts || [] });
  }),
);

router.post(
  '/alerts/:alertId/resolve',
  asyncHandler(async (req, res) => {
    const requested = req.body?.familyId || req.query.familyId;
    let familyId;
    if (requested) {
      const check = validateId(requested, 'family id');
      if (!check.ok) throw badRequest('INVALID_FAMILY_ID', check.error);
      familyId = check.value;
    } else {
      ({ familyId } = await familyService.resolveFamilyId(req.user.id, null));
      if (!familyId) throw badRequest('NO_FAMILY', 'Join a family server first.');
    }
    const alertId = validateId(req.params.alertId, 'alert id');
    if (!alertId.ok) throw badRequest('INVALID_ALERT_ID', alertId.error);
    const result = await familyService.resolveAlert({ familyId, userId: req.user.id, alertId: alertId.value });
    req.app.get('realtime')?.notifyFamilyChanged(familyId, 'alert:resolved').catch(() => {});
    res.json({ ...result, message: 'Alert marked as resolved.' });
  }),
);

/* ---------------------------------------------------------- trusted contacts */
router.get(
  '/contacts',
  asyncHandler(async (req, res) => {
    const rows = await db.all('SELECT * FROM trusted_contacts WHERE user_id = ? ORDER BY created_at ASC', [req.user.id]);
    res.json({
      contacts: rows.map((r) => ({
        id: r.id,
        name: r.name,
        phone: decryptField(r.phone),
        relation: r.relation,
        createdAt: r.created_at,
      })),
      notificationsConfigured: config.notifications.provider !== 'none',
    });
  }),
);

router.post(
  '/contacts',
  asyncHandler(async (req, res) => {
    const name = String(req.body?.name || '').trim().slice(0, 60);
    if (name.length < 2) throw badRequest('INVALID_NAME', 'Contact name must be at least 2 characters.', { name: 'Too short.' });
    const phone = normalizePhone(req.body?.phone);
    if (!phone.ok) throw badRequest('INVALID_PHONE', phone.error, { phone: phone.error });
    const relation = String(req.body?.relation || '').trim().slice(0, 40) || null;
    const count = await db.get('SELECT COUNT(*) AS c FROM trusted_contacts WHERE user_id = ?', [req.user.id]);
    if (Number(count?.c || 0) >= 10) throw badRequest('CONTACT_LIMIT', 'You can save up to 10 trusted contacts.');
    const id = randomId('tc_');
    await db.run('INSERT INTO trusted_contacts (id, user_id, name, phone, relation, created_at) VALUES (?, ?, ?, ?, ?, ?)', [
      id, req.user.id, name, encryptField(phone.value), relation, db.now(),
    ]);
    res.status(201).json({ contact: { id, name, phone: phone.value, relation, createdAt: db.now() }, message: 'Trusted contact saved.' });
  }),
);

router.delete(
  '/contacts/:id',
  asyncHandler(async (req, res) => {
    const check = validateId(req.params.id, 'contact id');
    if (!check.ok) throw badRequest('INVALID_CONTACT_ID', check.error);
    const result = await db.run('DELETE FROM trusted_contacts WHERE id = ? AND user_id = ?', [check.value, req.user.id]);
    const changes = result?.changes ?? result?.rowCount ?? 0;
    if (!changes) throw badRequest('CONTACT_NOT_FOUND', 'That contact no longer exists.');
    res.json({ ok: true, message: 'Contact removed.' });
  }),
);

export default router;
