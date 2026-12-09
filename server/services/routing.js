/**
 * Shortest-route lookup for "take me to this person".
 *
 * Server-side, not in the browser: routing a pair of positions from every
 * client would put every phone's request straight onto the public OSRM demo
 * server, which exists for light testing. The proxy is also where caching and
 * rate limiting live, and where a self-hosted engine can be swapped in without
 * touching the frontend.
 *
 * Two things this deliberately does not do:
 *
 *  • Guess the travel mode. The public demo OSRM serves only the car profile;
 *    a request to /foot returns a 400 "Invalid profile". Silently falling back
 *    to driving would tell a user their 12-minute walk is a 3-minute drive.
 *    Instead `profiles()` probes what is actually served and the client only
 *    offers modes that exist.
 *  • Trust the numbers blindly. A route that starts 2 km from the requested
 *    point is not a route to that point, and telling someone to follow it is
 *    worse than saying "no route". See `route()`'s sanity checks.
 */
import crypto from 'node:crypto';
import { config } from '../config.js';
import { logger } from '../lib/logger.js';

export class RouteError extends Error {
  constructor(message, code = 'ROUTE_FAILED', status = 502) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** OSRM profiles this app understands, mapped to what the user is told. */
export const TRAVEL_MODES = {
  foot: { label: 'Walk', verb: 'walking', icon: 'footprints' },
  bike: { label: 'Cycle', verb: 'cycling', icon: 'bike' },
  driving: { label: 'Drive', verb: 'driving', icon: 'car' },
};

/** Profiles the running engine actually serves, probed once. */
let probedProfiles = null;
let probeAt = 0;
const PROBE_TTL_MS = 10 * 60 * 1000;

/** Pair cache. Routing the same two points twice in a session is common. */
const routeCache = new Map();
const MAX_CACHE = 200;

let lastCall = 0;

/** Round to ~11 m, as geocode.js does: same route, same cache entry. */
const roundCoord = (n) => Math.round(n * 10000) / 10000;

function cacheKey(from, to, profile) {
  return `${profile}|${roundCoord(from.lat)},${roundCoord(from.lng)}|${roundCoord(to.lat)},${roundCoord(to.lng)}`;
}

/** Reject coordinates that are not on Earth before they reach the engine. */
export function validatePoint(point, label) {
  const lat = Number(point?.lat);
  const lng = Number(point?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
    throw new RouteError(`${label} is not a valid position.`, 'ROUTE_BAD_POINT', 400);
  }
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    throw new RouteError(`${label} is outside the map.`, 'ROUTE_BAD_POINT', 400);
  }
  return { lat, lng };
}

/** Great-circle distance in metres — used to sanity-check what came back. */
export function haversine(a, b) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

async function upstream(path) {
  const url = `${config.routing.baseUrl}${path}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.routing.timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': config.routing.userAgent, Accept: 'application/json' },
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Which travel modes can this engine actually route?
 *
 * Probed by asking for a trivial route on each profile and seeing whether the
 * engine returns `Ok` or a profile error. Cached for ten minutes; a demo server
 * that only has the car profile should not be asked 200 times an hour.
 */
export async function profiles({ force = false } = {}) {
  if (!force && probedProfiles && Date.now() - probeAt < PROBE_TTL_MS) return probedProfiles;
  const available = [];
  // A short hop in central Dehradun; any real engine can route it.
  const probe = '/route/v1/{profile}/78.0322,30.3165;78.0326,30.3169?overview=false';
  for (const mode of Object.keys(TRAVEL_MODES)) {
    try {
      const res = await upstream(probe.replace('{profile}', mode));
      const body = await res.json().catch(() => null);
      // OSRM answers 400 with code "Invalid profile" / "InvalidQuery" for a
      // profile it does not serve. `Ok` (or `NoRoute`, meaning the profile
      // works but that pair is unroutable) means the profile is real.
      if (res.ok && body && (body.code === 'Ok' || body.code === 'NoRoute')) available.push(mode);
    } catch (err) {
      logger.warn('routing profile probe failed', { mode, err: err.message });
    }
  }
  probedProfiles = available;
  probeAt = Date.now();
  if (!available.length) {
    logger.warn('no routing profiles available', { baseUrl: config.routing.baseUrl });
  }
  return available;
}

/**
 * Read a traffic level off a route, if the engine provided one.
 *
 * Kept deliberately permissive and deliberately silent: any of `traffic`,
 * `congestion`, or an annotations array of per-segment congestion levels is
 * understood, and everything else returns undefined so the UI can say it does
 * not know. There is no default, because a default would be an invention.
 */
export function normaliseTraffic(route) {
  if (!route) return undefined;
  const direct = route.traffic || route.congestion;
  if (typeof direct === 'string') {
    const v = direct.toLowerCase();
    if (['light', 'low', 'clear', 'free'].includes(v)) return 'light';
    if (['medium', 'moderate'].includes(v)) return 'medium';
    if (['heavy', 'high', 'severe', 'jam'].includes(v)) return 'heavy';
    return undefined;
  }
  // A congestion annotation per segment, as an engine with live data would give.
  const anno = route.annotation?.congestion;
  if (Array.isArray(anno) && anno.length) {
    const rank = { low: 0, moderate: 1, heavy: 2, severe: 3 };
    const worst = anno.reduce((acc, v) => Math.max(acc, rank[v] ?? 0), 0);
    return ['light', 'medium', 'heavy', 'heavy'][worst];
  }
  return undefined;
}

/** Normalise one OSRM step into the shape the UI renders. */
function normalizeStep(step) {
  const m = step.maneuver || {};
  return {
    // e.g. "turn", "roundabout", "depart", "arrive"
    type: m.type || 'continue',
    modifier: m.modifier || null,
    // Road name is often empty on the final steps of a footpath.
    name: (step.name || '').trim() || null,
    distance: Math.round(step.distance || 0),
    duration: Math.round(step.duration || 0),
    // [lng, lat] from OSRM; flipped here so the whole app speaks lat/lng.
    at: Array.isArray(m.location) ? { lat: m.location[1], lng: m.location[0] } : null,
    exit: Number.isInteger(m.exit) ? m.exit : null,
  };
}

/** Human-readable instruction, built server-side so both surfaces agree. */
export function instruction(step) {
  const road = step.name ? ` onto ${step.name}` : '';
  const turn = {
    left: 'Turn left', right: 'Turn right', 'slight left': 'Bear left',
    'slight right': 'Bear right', 'sharp left': 'Sharp left', 'sharp right': 'Sharp right',
    straight: 'Continue straight', uturn: 'Make a U-turn',
  };
  switch (step.type) {
    case 'depart':
      return step.name ? `Head out on ${step.name}` : 'Head out';
    case 'arrive':
      return 'Arrive at your destination';
    case 'roundabout':
    case 'rotary':
      return `Take exit ${step.exit || 1} of the roundabout${road}`;
    case 'exit roundabout':
    case 'exit rotary':
      return `Exit the roundabout${road}`;
    case 'merge':
      return `Merge${road}`;
    case 'fork':
      return `${step.modifier ? turn[step.modifier] || 'Keep' : 'Keep'} at the fork${road}`;
    case 'end of road':
      return `${turn[step.modifier] || 'Turn'} at the end of the road${road}`;
    case 'new name':
    case 'continue':
      return step.name ? `Continue on ${step.name}` : 'Continue';
    case 'turn':
    case 'ramp':
    case 'on ramp':
    case 'off ramp':
      return `${turn[step.modifier] || 'Turn'}${road}`;
    default:
      return step.name ? `Continue on ${step.name}` : 'Continue';
  }
}

/**
 * Shortest route between two points.
 *
 * Returns distance/duration, the decoded polyline as {lat,lng} pairs, and the
 * turn list. Every step is filtered for the "this is not a real route" cases
 * before being returned, because presenting a fabricated route is worse than
 * showing none.
 */
export async function planRoute({ from, to, profile }) {
  const start = validatePoint(from, 'Your location');
  const end = validatePoint(to, 'Their location');
  const straightLine = haversine(start, end);

  // Same building, or one of the two positions is a stale pin a few metres off.
  // There is no useful route to draw, and asking the engine for one produces a
  // 0 m/0 s route that the UI would render as a blank line.
  if (straightLine < 15) {
    throw new RouteError('You are already there.', 'ROUTE_TOO_CLOSE', 200);
  }

  const available = await profiles();
  const mode = TRAVEL_MODES[profile] ? profile : config.routing.defaultProfile;
  if (!available.includes(mode)) {
    throw new RouteError(
      `This map cannot plan a ${TRAVEL_MODES[mode]?.label?.toLowerCase() || mode} route. ${available.length ? `Try ${available.map((p) => TRAVEL_MODES[p].label.toLowerCase()).join(' or ')}.` : 'Routing is unavailable right now.'}`,
      'ROUTE_PROFILE_UNSUPPORTED',
      409,
    );
  }

  const key = cacheKey(start, end, mode);
  const hit = routeCache.get(key);
  if (hit && Date.now() - hit.at < config.routing.cacheTtlSeconds * 1000) {
    return { ...hit.value, cached: true };
  }

  // Politeness: the demo server's policy is roughly one request per second.
  const wait = config.routing.minIntervalMs - (Date.now() - lastCall);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();

  const coords = `${start.lng},${start.lat};${end.lng},${end.lat}`;
  const path = `/route/v1/${mode}/${coords}?overview=full&geometries=geojson&steps=true&alternatives=false`;

  let body;
  try {
    const res = await upstream(path);
    body = await res.json().catch(() => null);
    if (!res.ok) {
      if (res.status === 429) throw new RouteError('Too many route requests. Try again in a moment.', 'ROUTE_BUSY', 429);
      throw new RouteError(`Routing provider returned ${res.status}.`, 'ROUTE_UPSTREAM', 502);
    }
  } catch (err) {
    if (err instanceof RouteError) throw err;
    if (err.name === 'AbortError') throw new RouteError('Finding the route took too long.', 'ROUTE_TIMEOUT', 504);
    throw new RouteError('Routing is unavailable right now.', 'ROUTE_UNAVAILABLE', 503);
  }

  if (body?.code === 'NoRoute') {
    throw new RouteError('There is no route between you on this map.', 'ROUTE_NONE', 404);
  }
  if (body?.code !== 'Ok' || !Array.isArray(body.routes) || !body.routes.length) {
    throw new RouteError('Routing returned no usable route.', 'ROUTE_EMPTY', 502);
  }

  const best = body.routes[0];
  const coordsOut = best.geometry?.coordinates;
  if (!Array.isArray(coordsOut) || coordsOut.length < 2) {
    throw new RouteError('Routing returned no usable path.', 'ROUTE_EMPTY', 502);
  }

  // --- sanity checks ------------------------------------------------------
  // OSRM snaps each endpoint to the nearest routable waypoint. On a campus
  // whose footpaths are not in the graph, it can snap to a road a few hundred
  // metres away and return a confident-looking route that does not start where
  // the user is standing. Detect that rather than draw it.
  const first = coordsOut[0];
  const last = coordsOut[coordsOut.length - 1];
  const snapStart = haversine(start, { lat: first[1], lng: first[0] });
  const snapEnd = haversine(end, { lat: last[1], lng: last[0] });
  const MAX_SNAP = 300;
  if (snapStart > MAX_SNAP || snapEnd > MAX_SNAP) {
    throw new RouteError(
      'The map has no road or path close enough to one of these positions to plan a route.',
      'ROUTE_NO_NEARBY_PATH',
      422,
    );
  }

  // A road route shorter than the straight line between the points is
  // geometrically impossible — it means the engine returned something for a
  // different pair of points (a stale cache at the provider, a proxy mangling
  // the query). Refuse rather than mislead.
  if (best.distance < straightLine * 0.95) {
    logger.warn('routing returned a route shorter than the straight line', {
      distance: best.distance, straightLine, mode,
    });
    throw new RouteError('The route returned by the map does not look right.', 'ROUTE_INCONSISTENT', 502);
  }

  const steps = (best.legs?.[0]?.steps || [])
    .map(normalizeStep)
    .filter((s) => s.distance > 0 || s.type === 'arrive')
    .map((s) => ({ ...s, instruction: instruction(s) }));

  // Traffic, but only when the engine actually reports it.
  //
  // OSRM computes on the road network's speed limits, not on the state of the
  // road right now, so it has nothing to say here and this stays undefined. An
  // engine that does report it (a hosted matrix, or a self-hosted OSRM with live
  // speeds) can set `routes[0].traffic` or per-annotation congestion and it will
  // flow through to the panel unchanged. `undefined` is deliberate: the UI says
  // "not live" rather than inventing a congestion band a user would plan around.
  const traffic = normaliseTraffic(best);

  const value = {
    profile: mode,
    profileLabel: TRAVEL_MODES[mode].label,
    distance: Math.round(best.distance),
    duration: Math.round(best.duration),
    traffic,
    // Straight-line distance is worth returning: when the route is 4x longer
    // than the straight line, the user is looking at a bridge or a river.
    straightLine: Math.round(straightLine),
    geometry: coordsOut.map(([lng, lat]) => ({ lat, lng })),
    steps,
    from: start,
    to: end,
    snappedFrom: Math.round(snapStart),
    snappedTo: Math.round(snapEnd),
  };

  if (routeCache.size >= MAX_CACHE) {
    // Oldest first; insertion order is Map's iteration order.
    routeCache.delete(routeCache.keys().next().value);
  }
  routeCache.set(key, { at: Date.now(), value });
  return { ...value, cached: false };
}

export const route = planRoute; // short alias for callers

/** Drop cached routes — used by tests and by a profile change. */
export function clearRouteCache() {
  routeCache.clear();
  probedProfiles = null;
  probeAt = 0;
}

/** A stable, non-identifying token for a pair, so logs need no coordinates. */
export function pairToken(from, to) {
  return crypto.createHash('sha256')
    .update(`${roundCoord(from.lat)},${roundCoord(from.lng)}|${roundCoord(to.lat)},${roundCoord(to.lng)}`)
    .digest('hex')
    .slice(0, 12);
}
