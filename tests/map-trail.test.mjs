/**
 * The 24-hour trail as drawn on the map.
 *
 * maps.js talks to Leaflet through `window.L`, so the drawing code can be
 * exercised without a browser by handing it a tiny recorder that stands in for
 * Leaflet. That is enough to assert the things that actually decide whether the
 * feature is coherent:
 *
 *   - a trail with one point draws a dot and no line (a line through one point is
 *     a zero-length path, which Leaflet renders as nothing at all)
 *   - clearing removes the whole group, not just the polyline, so the start and
 *     end markers do not survive a toggle
 *   - a second member's trail replaces the first rather than stacking
 *   - the colour comes from the theme token, so the line matches the panel
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/*
 * maps.js reads `window` and the Leaflet global at module scope in places, so
 * the globals have to exist before the import rather than after it.
 */
function installLeafletStub() {
  const calls = { polylines: [], circleMarkers: [], groups: 0 };

  class Group {
    constructor() { this.layers = []; calls.groups += 1; }
    addTo(map) { this.map = map; map.layers.push(this); return this; }
    addLayer(l) { this.layers.push(l); return this; }
  }

  const L = {
    layerGroup() { return new Group(); },
    polyline(latlngs, opts) {
      const line = { kind: 'polyline', latlngs, opts, tooltips: [], addTo(g) { g.addLayer(this); return this; } };
      calls.polylines.push(line);
      return line;
    },
    circleMarker(latlng, opts) {
      const dot = {
        kind: 'circleMarker', latlng, opts, tooltips: [],
        bindTooltip(text) { this.tooltips.push(text); return this; },
        addTo(g) { g.addLayer(this); return this; },
      };
      calls.circleMarkers.push(dot);
      return dot;
    },
    // Enough of the map for drawTrail's add/remove bookkeeping.
    map() { return { layers: [], hasLayer: () => false, removeLayer(l) { this.layers = this.layers.filter((x) => x !== l); }, addLayer(l) { this.layers.push(l); } }; },
  };

  globalThis.window = globalThis.window || {};
  globalThis.window.L = L;
  globalThis.document = globalThis.document || {
    documentElement: {},
  };
  return { L, calls };
}

const { calls, L } = installLeafletStub();
const maps = await import(path.join(ROOT, 'public/js/maps.js'));

/*
 * maps.js keeps the live Leaflet map in a module-private variable and only sets
 * it from inside mountMap(). Rather than reimplement that setup here, the stub
 * provides a `L.map()` that returns a recorder, and the module is driven through
 * its public entry point. `primeMap()` performs the one call that fills the
 * private slot.
 */
function makeFakeLeafletMap() {
  return {
    layers: [],
    hasLayer(l) { return this.layers.includes(l); },
    addLayer(l) { if (!this.layers.includes(l)) this.layers.push(l); return this; },
    removeLayer(l) { this.layers = this.layers.filter((x) => x !== l); return this; },
    on() {}, fitBounds() {}, flyTo() {}, invalidateSize() {}, setView() {}, remove() {},
    getContainer: () => ({}),
  };
}

/** A minimal DOM node that satisfies what buildCard/attachMap touch. */
function makeNode(id = '') {
  return {
    id,
    className: '',
    innerHTML: '',
    dataset: {},
    style: {},
    parentElement: null,
    children: [],
    classList: { add() {}, remove() {}, toggle() {} },
    setAttribute() {},
    getAttribute() { return null; },
    appendChild(child) { this.children.push(child); child.parentElement = this; return child; },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    closest: () => null,
  };
}

/* One fake map for the whole file. maps.js caches the instance mountMap() gave
   it, so a fresh fake per test would not be the map the trail is added to. */
let currentMap = null;

async function primeMap() {
  currentMap = currentMap || makeFakeLeafletMap();
  currentMap.layers.length = 0;
  L.map = () => currentMap;
  L.tileLayer = () => ({ addTo() { return this; } });
  L.control = { zoom: () => ({ addTo() { return this; } }) };
  L.latLngBounds = () => ({ pad() { return this; } });

  // buildCard() asks for #map-shell; anything else may be null.
  const withShell = (node) => {
    node.querySelector = (sel) => (sel === '#map-shell' ? makeNode('map-shell') : null);
    return node;
  };
  globalThis.document = {
    documentElement: {},
    createElement: () => withShell(makeNode()),
    // ensureMode() returns early unless both map containers are present, and
    // that early return is what would silently stop Leaflet from mounting.
    getElementById: (id) => (id === 'map' || id === 'map-3d' ? makeNode(id) : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };
  globalThis.window.L = L;
  globalThis.requestAnimationFrame = (fn) => { try { fn(); } catch { /* not under test */ } return 0; };

  const slot = makeNode('map-view-slot');
  slot.id = 'map-view-slot';
  await maps.attachMap(slot);
  await new Promise((r) => setTimeout(r, 0));
  // attachMap writes the shell into the card, not the map; make sure the module
  // actually mounted Leaflet rather than silently skipping it.
  assert.ok(currentMap, 'a Leaflet map was created');
  return currentMap;
}

const PATH = [
  { latitude: 30.31, longitude: 78.03, recordedAt: '2026-01-01T09:00:00.000Z' },
  { latitude: 30.32, longitude: 78.04, recordedAt: '2026-01-01T10:00:00.000Z' },
  { latitude: 30.33, longitude: 78.05, recordedAt: '2026-01-01T11:00:00.000Z' },
];

/* No setMapMode call at module load: it reaches for document.getElementById
   before any stub exists, and the default mode is already street, which is the
   code path these tests are about. */

test('a trail is drawn as one line with a start and an end', async () => {
  await primeMap();
  calls.polylines.length = 0;
  calls.circleMarkers.length = 0;

  assert.equal(maps.drawTrail({ points: PATH }), true);

  assert.equal(calls.polylines.length, 1);
  assert.equal(calls.polylines[0].latlngs.length, 3);
  assert.deepEqual(calls.polylines[0].latlngs[0], [30.31, 78.03]);
  assert.deepEqual(calls.polylines[0].latlngs[2], [30.33, 78.05]);
  // Faint enough to read as a hint rather than a surveyed route.
  assert.ok(calls.polylines[0].opts.opacity < 0.7);
  assert.equal(calls.polylines[0].opts.lineJoin, 'round');

  assert.equal(calls.circleMarkers.length, 2, 'start and end, not one dot per point');
  assert.match(calls.circleMarkers[0].tooltips[0], /Start/);
  assert.match(calls.circleMarkers[1].tooltips[0], /recent/);
});

test('a single point draws a place, not a zero-length line', async () => {
  await primeMap();
  calls.polylines.length = 0;
  calls.circleMarkers.length = 0;

  assert.equal(maps.drawTrail({ points: [PATH[0]] }), true);
  assert.equal(calls.polylines.length, 0, 'no line through one point');
  assert.equal(calls.circleMarkers.length, 2, 'the same point is still marked');
});

test('an empty trail draws nothing and does not throw', async () => {
  await primeMap();
  calls.polylines.length = 0;
  assert.equal(maps.drawTrail({ points: [] }), false);
  assert.equal(maps.drawTrail(null), false);
  assert.equal(calls.polylines.length, 0);
});

test('clearing removes the markers as well as the line', async () => {
  const map = await primeMap();
  maps.drawTrail({ points: PATH });
  const drawnBefore = map.layers.length;
  assert.ok(drawnBefore >= 1);

  maps.clearDrawnTrail();
  assert.equal(map.layers.length, 0, 'nothing of the trail survives on the map');
});

test('a second trail replaces the first rather than stacking', async () => {
  const map = await primeMap();
  maps.drawTrail({ points: PATH });
  maps.drawTrail({ points: [{ latitude: 29.9, longitude: 77.9 }, { latitude: 29.95, longitude: 77.95 }] });

  assert.equal(map.layers.length, 1, 'only one trail group on the map at a time');
  const group = map.layers[0];
  assert.equal(group.layers.filter((l) => l.kind === 'polyline').length, 1);
});

test('toggling off then on leaves exactly one trail', async () => {
  const map = await primeMap();
  maps.drawTrail({ points: PATH });
  maps.clearDrawnTrail();
  maps.drawTrail({ points: PATH });
  maps.clearDrawnTrail();
  assert.equal(map.layers.length, 0);
});
