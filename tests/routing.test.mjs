/**
 * Routing ("take me to this person").
 *
 * The interesting cases here are all failure cases. A routing proxy that works
 * when everything is up is ten lines; the value is in what it refuses to draw.
 * Each test below corresponds to a way a route can be wrong while still looking
 * plausible on a map:
 *
 *   • a route to where someone *was*, presented as live
 *   • a route that starts on a road 400 m from the user's actual position
 *   • a car route offered as a walking route
 *   • a "shortest route" that is shorter than the straight line
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------ pure geo + validation */

test('haversine matches known distances', async () => {
  const { haversine } = await import(path.join(ROOT, 'server/services/routing.js'));
  // 1 degree of latitude is ~111.2 km anywhere.
  const d = haversine({ lat: 30.3, lng: 78.0 }, { lat: 31.3, lng: 78.0 });
  assert.ok(Math.abs(d - 111195) < 1500, `expected ~111.2 km, got ${Math.round(d)} m`);
  // A point against itself is zero, not NaN.
  assert.equal(haversine({ lat: 30.3, lng: 78.0 }, { lat: 30.3, lng: 78.0 }), 0);
});

test('coordinates off the planet are rejected before any upstream call', async () => {
  const { validatePoint, RouteError } = await import(path.join(ROOT, 'server/services/routing.js'));
  assert.throws(() => validatePoint({ lat: 91, lng: 0 }, 'Start'), RouteError);
  assert.throws(() => validatePoint({ lat: 0, lng: 181 }, 'Start'), RouteError);
  assert.throws(() => validatePoint({ lat: 'abc', lng: 0 }, 'Start'), RouteError);
  assert.throws(() => validatePoint({}, 'Start'), RouteError);
  assert.throws(() => validatePoint(null, 'Start'), RouteError);
  // A real coordinate passes through as numbers, not strings — the upstream
  // URL is built by interpolation and `"78.03"` in a URL is fine while a
  // stray object is not.
  assert.deepEqual(validatePoint({ lat: '30.3', lng: '78.0' }, 'Start'), { lat: 30.3, lng: 78 });
});

test('the two endpoints being the same place is an answer, not a failure', async () => {
  const { planRoute, RouteError } = await import(path.join(ROOT, 'server/services/routing.js'));
  // Same building. Should refuse *before* spending an upstream request, and
  // with a code the UI can present as "you are already there".
  await assert.rejects(
    () => planRoute({ from: { lat: 30.3165, lng: 78.0322 }, to: { lat: 30.31651, lng: 78.03221 }, profile: 'foot' }),
    (err) => err instanceof RouteError && err.code === 'ROUTE_TOO_CLOSE',
  );
});

/* --------------------------------------------------------------- OSRM parsing */

const OSRM_OK = {
  code: 'Ok',
  routes: [{
    distance: 2118.4,
    duration: 229.5,
    geometry: {
      type: 'LineString',
      coordinates: [
        [78.032201, 30.316512], [78.035606, 30.316031], [78.040178, 30.325471],
      ],
    },
    legs: [{
      steps: [
        { distance: 1449.4, duration: 164.1, name: 'Gandhi Road', maneuver: { type: 'depart', bearing_after: 93, location: [78.032201, 30.316512] } },
        { distance: 21.4, duration: 3.4, name: 'Chakrata Road', maneuver: { type: 'roundabout', exit: 1, location: [78.041853, 30.324112] } },
        { distance: 323.5, duration: 20.2, name: 'Chakrata Road', maneuver: { type: 'turn', modifier: 'left', location: [78.041692, 30.324235] } },
        { distance: 0, duration: 0, name: '', maneuver: { type: 'arrive', location: [78.040178, 30.325471] } },
      ],
    }],
  }],
};

test('an OSRM response is normalized into the app coordinate order', async () => {
  const { planRoute, clearRouteCache, TRAVEL_MODES } = await import(path.join(ROOT, 'server/services/routing.js'));
  clearRouteCache();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const body = String(url).includes('/foot/')
      ? (String(url).includes('overview=false') ? { code: 'Ok', routes: [{ distance: 1, duration: 1, geometry: { coordinates: [[78, 30], [78, 30]] } }] } : OSRM_OK)
      : { code: 'Invalid profile' };
    return { ok: true, status: 200, json: async () => body };
  };
  try {
    const r = await planRoute({
      from: { lat: 30.3165, lng: 78.0322 },
      to: { lat: 30.3255, lng: 78.0402 },
      profile: 'foot',
    });
    assert.equal(r.profile, 'foot');
    assert.equal(r.profileLabel, TRAVEL_MODES.foot.label);
    assert.equal(r.distance, 2118);
    assert.equal(r.duration, 230);
    // OSRM speaks [lng, lat]. Everything above this layer speaks {lat, lng}.
    assert.deepEqual(r.geometry[0], { lat: 30.316512, lng: 78.032201 },
      'geometry was not converted from lng/lat to lat/lng');
    // The arrive step has no distance and would render as a "0 m" row.
    const steps = r.steps;
    assert.ok(steps.every((s) => s.distance > 0 || s.type === 'arrive'));
    assert.ok(steps.every((s) => typeof s.instruction === 'string' && s.instruction.length));
  } finally {
    globalThis.fetch = originalFetch;
    clearRouteCache();
  }
});

test('turn instructions read as English, not OSRM enum values', async () => {
  const { instruction } = await import(path.join(ROOT, 'server/services/routing.js'));
  assert.equal(instruction({ type: 'depart', name: 'Gandhi Road' }), 'Head out on Gandhi Road');
  assert.equal(instruction({ type: 'turn', modifier: 'left', name: 'Chakrata Road' }), 'Turn left onto Chakrata Road');
  assert.equal(instruction({ type: 'roundabout', exit: 2, name: 'Ring Road' }), 'Take exit 2 of the roundabout onto Ring Road');
  assert.equal(instruction({ type: 'arrive' }), 'Arrive at your destination');
  // Unnamed service roads are common on a campus; must not render "onto ".
  assert.equal(instruction({ type: 'turn', modifier: 'right', name: '' }), 'Turn right');
  assert.doesNotMatch(instruction({ type: 'turn', modifier: 'right', name: '' }), /onto \$/);
});

/* ------------------------------------------------------------- refusal cases */

/** Fetch stub with a controllable route body. */
function stubFetch({ body, status = 200, profileOk = ['foot'] }) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes('overview=false')) {
      const asked = u.match(/route\/v1\/([a-z]+)\//)?.[1];
      const ok = profileOk.includes(asked);
      return { ok, status: ok ? 200 : 400, json: async () => ({ code: ok ? 'Ok' : 'Invalid profile' }) };
    }
    return { ok: status < 400, status, json: async () => body };
  };
  return () => { globalThis.fetch = original; };
}

test('a route that starts far from the requested position is refused', async () => {
  // OSRM snaps endpoints to the nearest routable waypoint. When a campus has
  // no footpaths in the graph it snaps to a road hundreds of metres away and
  // returns a confident-looking route that does not go where the user is.
  const { planRoute, clearRouteCache, RouteError } = await import(path.join(ROOT, 'server/services/routing.js'));
  clearRouteCache();
  const restore = stubFetch({
    body: {
      code: 'Ok',
      routes: [{
        distance: 5000, duration: 600,
        // Starts ~1.1 km north of the requested origin.
        geometry: { coordinates: [[78.0423, 30.3355], [78.0402, 30.3255]] },
        legs: [{ steps: [] }],
      }],
    },
  });
  try {
    await assert.rejects(
      () => planRoute({ from: { lat: 30.3165, lng: 78.0322 }, to: { lat: 30.3255, lng: 78.0402 }, profile: 'foot' }),
      (err) => err instanceof RouteError && err.code === 'ROUTE_NO_NEARBY_PATH',
      'a route snapped a kilometre away from the user was accepted',
    );
  } finally { restore(); clearRouteCache(); }
});

test('a route shorter than the straight line is refused', async () => {
  // Geometrically impossible: it means the engine answered for different
  // points. Drawing it would show a "shortcut" that does not exist.
  const { planRoute, clearRouteCache, RouteError } = await import(path.join(ROOT, 'server/services/routing.js'));
  clearRouteCache();
  const restore = stubFetch({
    body: {
      code: 'Ok',
      routes: [{
        distance: 300, duration: 60, // the two points are ~1.3 km apart
        geometry: { coordinates: [[78.0322, 30.3165], [78.0402, 30.3255]] },
        legs: [{ steps: [] }],
      }],
    },
  });
  try {
    await assert.rejects(
      () => planRoute({ from: { lat: 30.3165, lng: 78.0322 }, to: { lat: 30.3255, lng: 78.0402 }, profile: 'foot' }),
      (err) => err instanceof RouteError && err.code === 'ROUTE_INCONSISTENT',
    );
  } finally { restore(); clearRouteCache(); }
});

test('NoRoute from the engine becomes a 404 the UI can explain', async () => {
  const { planRoute, clearRouteCache, RouteError } = await import(path.join(ROOT, 'server/services/routing.js'));
  clearRouteCache();
  const restore = stubFetch({ body: { code: 'NoRoute', routes: [] } });
  try {
    await assert.rejects(
      () => planRoute({ from: { lat: 30.3165, lng: 78.0322 }, to: { lat: 30.3255, lng: 78.0402 }, profile: 'foot' }),
      (err) => err instanceof RouteError && err.code === 'ROUTE_NONE' && err.status === 404,
    );
  } finally { restore(); clearRouteCache(); }
});

test('a walking route is refused when the engine only drives', async () => {
  // The public OSRM demo serves only the car profile. Quietly returning a
  // driving route as a "walk" would understate the trip by a factor of four.
  const { planRoute, clearRouteCache, RouteError, profiles } = await import(path.join(ROOT, 'server/services/routing.js'));
  clearRouteCache();
  const restore = stubFetch({ body: OSRM_OK, profileOk: ['driving'] });
  try {
    const available = await profiles({ force: true });
    assert.deepEqual(available, ['driving'], 'profile probe did not detect the car-only engine');
    await assert.rejects(
      () => planRoute({ from: { lat: 30.3165, lng: 78.0322 }, to: { lat: 30.3255, lng: 78.0402 }, profile: 'foot' }),
      (err) => err instanceof RouteError && err.code === 'ROUTE_PROFILE_UNSUPPORTED',
    );
  } finally { restore(); clearRouteCache(); }
});

test('the profile probe tells "profile missing" from "no route that way"', async () => {
  const { profiles, clearRouteCache } = await import(path.join(ROOT, 'server/services/routing.js'));
  clearRouteCache();
  // `NoRoute` at probe time still means the profile exists — it just could not
  // route that particular pair. Treating it as "unsupported" would hide a mode
  // that works.
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const asked = String(url).match(/route\/v1\/([a-z]+)\//)?.[1];
    const code = asked === 'driving' ? 'NoRoute' : 'Invalid profile';
    return { ok: asked === 'driving', status: asked === 'driving' ? 200 : 400, json: async () => ({ code }) };
  };
  try {
    assert.deepEqual(await profiles({ force: true }), ['driving']);
  } finally { globalThis.fetch = original; clearRouteCache(); }
});

/* ------------------------------------------------------------ formatting */

test('distance and duration read the way a person says them', async () => {
  const { formatDistance, formatDuration } = await import(path.join(ROOT, 'public/js/ui.js'));
  assert.equal(formatDistance(450), '450 m');
  assert.equal(formatDistance(999), '999 m');
  assert.equal(formatDistance(1000), '1.0 km');
  assert.equal(formatDistance(1743), '1.7 km');
  assert.equal(formatDistance(12345), '12 km');
  assert.equal(formatDistance(null), '—');

  assert.equal(formatDuration(20), 'under a minute');
  assert.equal(formatDuration(600), '10 min');
  assert.equal(formatDuration(3600), '1 h');
  assert.equal(formatDuration(6000), '1 h 40 min');
  assert.equal(formatDuration(-1), '—');
});

/* -------------------------------------------------------------- panel UI */

test('the route panel says how old the destination is', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const { freshnessNote } = await import(path.join(ROOT, 'public/js/route-ui.js'));

  assert.match(freshnessNote({ ageSeconds: 30 }), /Live position/);
  assert.match(freshnessNote({ ageSeconds: 600 }), /10 min old/);
  // The important case: a route to where someone *was* must not read as live
  // guidance. This is the difference between "they are here" and "they were
  // here six hours ago", and it is the one that matters in an emergency.
  assert.match(freshnessNote({ ageSeconds: 6 * 3600 }), /may have moved/);
  assert.equal(freshnessNote(null), '');
});

test('the panel renders steps, distance and time', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const { routePanelHtml } = await import(path.join(ROOT, 'public/js/route-ui.js'));

  const html = routePanelHtml({
    memberName: 'Anshul Rawat',
    distance: 2118,
    duration: 230,
    profile: 'driving',
    targetAgeSeconds: 40,
    snappedFrom: 5,
    snappedTo: 5,
    steps: [
      { type: 'depart', modifier: null, instruction: 'Head out on Gandhi Road', distance: 1449 },
      { type: 'arrive', modifier: null, instruction: 'Arrive at your destination', distance: 0 },
    ],
  });
  assert.match(html, /2.1 km/);
  assert.match(html, /4 min/);
  assert.match(html, /Anshul Rawat/);
  assert.match(html, /Live position/);
  // A snap distance of zero must not produce a scary warning.
  assert.doesNotMatch(html, /nearest mapped path/);
});

test('the panel warns when the route was snapped to a nearby path', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const { routePanelHtml } = await import(path.join(ROOT, 'public/js/route-ui.js'));
  const html = routePanelHtml({
    memberName: 'X', distance: 800, duration: 90, profile: 'foot',
    targetAgeSeconds: 10, snappedFrom: 120, snappedTo: 5, steps: [],
  });
  assert.match(html, /nearest mapped path/);
});

test('maneuver glyphs cover the turns OSRM actually emits', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const { stepGlyph } = await import(path.join(ROOT, 'public/js/route-ui.js'));
  assert.equal(stepGlyph({ type: 'turn', modifier: 'left' }), '←');
  assert.equal(stepGlyph({ type: 'turn', modifier: 'right' }), '→');
  assert.equal(stepGlyph({ type: 'arrive' }), '●');
  assert.equal(stepGlyph({ type: 'roundabout', modifier: 'left' }), '↻');
  // An unknown modifier must not render "undefined".
  assert.equal(stepGlyph({ type: 'turn', modifier: 'widdershins' }), '↑');
});

/* --------------------------------------------------------------- wiring */

test('the Directions button is not offered for yourself or a non-sharing member', async () => {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  const { directionsButton } = await import(path.join(ROOT, 'public/js/route-ui.js'));

  assert.equal(directionsButton({ id: 'me', isSelf: true }, { latitude: 1, longitude: 2 }), '');
  assert.equal(directionsButton({ id: 'them', isSelf: false }, null), '');
  // A route to someone with no position is not renderable.
  assert.equal(directionsButton(null, { latitude: 1, longitude: 2 }), '');
  const html = directionsButton({ id: 'them', isSelf: false, name: 'Anshul' }, { latitude: 1, longitude: 2 });
  assert.match(html, /data-action="show-route"/);
  assert.match(html, /data-member="them"/);
  assert.match(html, /Directions/);
});

test('routes are cached, so asking twice does not hit the engine twice', async () => {
  const { planRoute, clearRouteCache } = await import(path.join(ROOT, 'server/services/routing.js'));
  clearRouteCache();
  let upstreamCalls = 0;
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (String(url).includes('overview=false')) return { ok: true, status: 200, json: async () => ({ code: 'Ok' }) };
    upstreamCalls += 1;
    return { ok: true, status: 200, json: async () => OSRM_OK };
  };
  try {
    const args = { from: { lat: 30.3165, lng: 78.0322 }, to: { lat: 30.3255, lng: 78.0402 }, profile: 'foot' };
    const first = await planRoute(args);
    const second = await planRoute(args);
    assert.equal(upstreamCalls, 1, `the engine was called ${upstreamCalls} times for the same pair`);
    assert.equal(first.cached, false);
    assert.equal(second.cached, true);
  } finally { globalThis.fetch = original; clearRouteCache(); }
});

test('nothing about the request is written to the database', async () => {
  // Asking for a route to someone reveals that you were looking at them.
  // The proxy is deliberately stateless; this test exists so a future cache
  // that persists does not get added without the privacy question being asked.
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(path.join(ROOT, 'server/services/routing.js'), 'utf8');
  assert.doesNotMatch(source, /from '\.\.\/lib\/db\.js'/,
    'routing now imports the database — routing someone is being recorded somewhere');
});
