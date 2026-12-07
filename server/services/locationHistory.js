/**
 * The 24-hour location trail.
 *
 * "Where did my family go today" is the feature; a retention window that
 * actually holds is the obligation underneath it. Two ways to get that wrong,
 * both of which turn a useful feature into surveillance:
 *
 *   1. **Keeping more than promised.** The window is enforced on every write
 *      and every read, so the table cannot drift past 24 hours even if nothing
 *      else runs. There is no background job to trust.
 *
 *   2. **Showing a trail to someone who cannot see the live pin.** History is
 *      more revealing than a single point — it is where you slept, worked and
 *      who you visited. So visibility is not re-implemented here: every read
 *      asks `locationVisibility`, the same function the live map uses. If the
 *      host hid their position, or a member stopped sharing, their trail is
 *      invisible too, with the same reason code.
 *
 * A point is only recorded when it differs from the previous one by at least
 * MIN_MOVE_M. Stationary noise from a GPS fix wandering a few metres would
 * otherwise fill 24 hours with hundreds of near-identical rows and make the
 * drawn line look like a scribble.
 */
import * as db from '../lib/db.js';
import { decryptNumber, encryptNumber, randomId } from '../lib/crypto.js';
import { logger } from '../lib/logger.js';

/** How long a point is kept. The product promise, not a tuning knob. */
export const RETENTION_MS = 24 * 60 * 60 * 1000;

/** Below this distance the phone has not meaningfully moved. */
const MIN_MOVE_M = 20;

/** A client sending this many points would be pathological; cap the response. */
const MAX_POINTS_PER_READ = 2000;

const R = 6371000;

/** Great-circle distance in metres. */
export function distanceMeters(a, b) {
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

/** The oldest instant still inside the window. */
export function windowStart(nowMs = Date.now()) {
  return new Date(nowMs - RETENTION_MS).toISOString();
}

/**
 * Delete everything older than the window.
 *
 * Cheap, indexed on `recorded_at`, and run opportunistically rather than on a
 * timer: a serverless function has no long-lived process to schedule against,
 * and a sweep that depends on one would silently stop.
 */
export async function sweepExpired() {
  const result = await db.run('DELETE FROM location_history WHERE recorded_at < ?', [windowStart()]);
  return result?.changes ?? result?.rowCount ?? 0;
}

/**
 * Record one accepted position, then trim.
 *
 * Called from POST /api/location, so a point is stored every time the app
 * uploads — roughly every 8 seconds while moving, much less often standing
 * still. The deduplication below is what keeps that from being 10,000 rows a
 * day per person.
 */
export async function recordPoint({ familyId, memberId, latitude, longitude, accuracy, heading, speed, at }) {
  const recordedAt = at || db.now();
  const previous = await latestPoint(memberId);
  if (previous) {
    const moved = distanceMeters(previous, { latitude, longitude });
    // Still record occasionally even when stationary, so the trail shows that a
    // person was *there* rather than merely that they passed nearby once.
    const staleMinutes = (Date.parse(recordedAt) - Date.parse(previous.recordedAt)) / 60000;
    if (moved < MIN_MOVE_M && staleMinutes < 5) return { recorded: false, reason: 'too_close' };
  }

  await db.run(
    `INSERT INTO location_history
       (id, family_server_id, member_id, latitude, longitude, accuracy, heading, speed, recorded_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      randomId('lh_'), familyId, memberId,
      encryptNumber(latitude), encryptNumber(longitude),
      accuracy ?? null, heading ?? null, speed ?? null, recordedAt,
    ],
  );
  await sweepExpired().catch((err) => logger.warn('location_history.sweep_failed', { err: err.message }));
  return { recorded: true };
}

/** Most recent stored point for a member, decrypted, or null. */
async function latestPoint(memberId) {
  const row = await db.get(
    'SELECT * FROM location_history WHERE member_id = ? ORDER BY recorded_at DESC LIMIT 1',
    [memberId],
  );
  return row ? decodeRow(row) : null;
}

function decodeRow(row) {
  const latitude = decryptNumber(row.latitude);
  const longitude = decryptNumber(row.longitude);
  if (latitude === null || longitude === null) return null;
  return {
    latitude,
    longitude,
    accuracy: row.accuracy === null || row.accuracy === undefined ? null : Number(row.accuracy),
    heading: row.heading === null || row.heading === undefined ? null : Number(row.heading),
    speed: row.speed === null || row.speed === undefined ? null : Number(row.speed),
    recordedAt: row.recorded_at,
  };
}

/**
 * A member's trail inside the window, oldest first.
 *
 * The caller must already have checked that this viewer may see this member —
 * this function is about storage, not permission. `getTrail` in the route layer
 * is the one that asks.
 */
export async function readTrail(memberId, { sinceMs = Date.now() } = {}) {
  const since = new Date(sinceMs - RETENTION_MS).toISOString();
  // Trim on read as well as on write: a quiet member whose phone stopped
  // uploading must still stop being visible once their points age out.
  await sweepExpired().catch(() => {});
  const rows = await db.all(
    `SELECT * FROM location_history
     WHERE member_id = ? AND recorded_at >= ?
     ORDER BY recorded_at ASC
     LIMIT ?`,
    [memberId, since, MAX_POINTS_PER_READ],
  );
  const points = rows.map(decodeRow).filter(Boolean);
  return {
    points,
    since,
    // Honest about truncation rather than silently drawing a partial line.
    truncated: rows.length >= MAX_POINTS_PER_READ,
    retentionHours: RETENTION_MS / 3600000,
  };
}

/** Delete a member's whole trail. Used on revoke, and on "stop sharing". */
export async function deleteMemberTrail(memberId) {
  const result = await db.run('DELETE FROM location_history WHERE member_id = ?', [memberId]);
  return result?.changes ?? result?.rowCount ?? 0;
}

/**
 * Summarise a trail the way a person reads it: how far, how long, how fast.
 *
 * Distance is the sum of the segments actually stored, which is a lower bound
 * on the real path — a straight line drawn between two GPS fixes that are 200 m
 * apart undercounts a corner walked between them. It is reported as measured,
 * not as "you walked 3.2 km" fact.
 */
export function summarise(points) {
  if (!points || points.length < 2) {
    return { distanceMeters: 0, durationMs: 0, points: points?.length || 0, maxSpeedKmh: null };
  }
  let metres = 0;
  let maxSpeed = null;
  for (let i = 1; i < points.length; i += 1) {
    metres += distanceMeters(points[i - 1], points[i]);
    const s = points[i].speed;
    if (typeof s === 'number' && Number.isFinite(s)) maxSpeed = Math.max(maxSpeed ?? 0, s);
  }
  const durationMs = Date.parse(points[points.length - 1].recordedAt) - Date.parse(points[0].recordedAt);
  return {
    distanceMeters: Math.round(metres),
    durationMs: Math.max(0, durationMs),
    points: points.length,
    maxSpeedKmh: maxSpeed === null ? null : Math.round(maxSpeed * 3.6),
  };
}
