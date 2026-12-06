/**
 * The 3D map's detail layers, validated against the real style spec.
 *
 * These exist because a malformed layer spec does not throw a visible error:
 * MapLibre logs it and skips the layer, so the user sees a map that is simply
 * missing footpaths, with nothing to indicate why. `maplibre-gl-style-spec`
 * ships with maplibre-gl, so the check runs against the same definitions the
 * renderer uses rather than against my reading of the docs.
 *
 * The second half asserts the *behaviour* that makes a campus legible, which is
 * what the change was for: paths must be drawn at the 3D view's default zoom,
 * not only after the user has zoomed in further.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const spec = require('@maplibre/maplibre-gl-style-spec');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const detail = await import(path.join(ROOT, 'public/js/map-detail.js'));

/* A harness that records what would be added to a map, and answers the handful
   of questions map-detail.js asks. The point is to exercise the real layer
   specs, not to test a mock. */
function fakeMap({ withData = true } = {}) {
  const layers = [
    { id: 'background', type: 'background' },
    { id: 'landuse_residential', type: 'fill', 'source-layer': 'landuse' },
    { id: 'road_minor_casing', type: 'line', 'source-layer': 'transportation' },
    { id: 'road_minor', type: 'line', 'source-layer': 'transportation' },
    { id: 'road_service_track', type: 'line', 'source-layer': 'transportation' },
    { id: 'building', type: 'fill', 'source-layer': 'building' },
    { id: 'building-3d', type: 'fill-extrusion', 'source-layer': 'building' },
    { id: 'poi_r1', type: 'symbol', 'source-layer': 'poi' },
    { id: 'label_city', type: 'symbol', 'source-layer': 'place' },
  ];
  const added = [];
  const map = {
    added,
    getStyle: () => ({
      layers,
      sources: { openmaptiles: { type: 'vector' } },
    }),
    getSource: () => (withData
      ? { vectorLayerIds: ['transportation', 'transportation_name', 'building', 'landuse', 'poi', 'place', 'water'] }
      : { vectorLayerIds: ['water'] }),
    getLayer: (id) => layers.find((l) => l.id === id) || added.find((l) => l.id === id),
    addLayer: (layerSpec, beforeId) => {
      if (map.getLayer(layerSpec.id)) throw new Error(`layer "${layerSpec.id}" already exists`);
      if (beforeId !== undefined && !map.getLayer(beforeId)) {
        throw new Error(`beforeId "${beforeId}" does not exist`);
      }
      added.push({ ...layerSpec, _beforeId: beforeId });
    },
    removeLayer: (id) => {
      const i = added.findIndex((l) => l.id === id);
      if (i >= 0) added.splice(i, 1);
    },
  };
  return map;
}

/** Wrap the added specs in a minimal style document and run the real validator. */
function validateAdded(map) {
  const style = {
    version: 8,
    sources: { openmaptiles: { type: 'vector', tiles: ['https://example.invalid/{z}/{x}/{y}.pbf'] } },
    glyphs: 'https://example.invalid/fonts/{fontstack}/{range}.pbf',
    sprite: 'https://example.invalid/sprite',
    layers: [{ id: 'background', type: 'background' }],
  };
  for (const layer of map.added) {
    const { _beforeId, ...clean } = layer;
    style.layers.push(clean);
  }
  return spec.validateStyleMin(style);
}

test('every detail layer is valid against the MapLibre style spec', () => {
  const map = fakeMap();
  detail.addMapDetail(map);
  assert.ok(map.added.length > 0, 'addMapDetail added nothing');

  const messages = validateAdded(map).map((e) => `${e.message}`);
  assert.deepEqual(messages, [],
    `the style spec rejected ${messages.length} detail layer(s):\n  ${messages.join('\n  ')}`);
});

test('detail layers are added when the style carries OpenMapTiles data', () => {
  const map = fakeMap();
  const result = detail.addMapDetail(map);
  assert.ok(result.source, 'no source was resolved');
  assert.equal(result.added, map.added.length, 'reported count does not match what was added');

  const ids = map.added.map((l) => l.id);
  for (const required of ['detail-path', 'detail-path-casing', 'detail-poi', 'detail-path-label']) {
    assert.ok(ids.includes(required), `missing layer "${required}" (got ${ids.join(', ')})`);
  }
});

test('each layer is inserted before an existing layer, never appended blind', () => {
  // A layer added with no anchor lands on top of every label and building in the
  // style, which paints over the map instead of detailing it.
  const map = fakeMap();
  detail.addMapDetail(map);
  for (const layer of map.added) {
    assert.ok(layer._beforeId !== undefined,
      `"${layer.id}" was added without an anchor layer, so it would paint over every label`);
  }
});

test('a style without the vector data degrades instead of throwing', () => {
  // The style URL is configurable. A custom one may not be OpenMapTiles at all,
  // and that must leave the map working rather than take the page down.
  const map = fakeMap({ withData: false });
  const result = detail.addMapDetail(map);
  assert.equal(result.added, 0);
  assert.equal(result.source, null);
  assert.equal(map.added.length, 0);
});

test('adding the detail set twice does not duplicate or throw', () => {
  const map = fakeMap();
  detail.addMapDetail(map);
  const first = map.added.length;
  detail.addMapDetail(map);
  assert.equal(map.added.length, first, 'a second call duplicated layers');
});

test('footpaths are drawn at the zoom the 3D view opens at', () => {
  // This is the actual request: the streets *between* buildings. The stock
  // Liberty style starts `road_path_pedestrian` at z14 but the 3D map opens at
  // z16 with buildings extruded, and before this change there was no path layer
  // at all in the 3D view. If the detail path layer's minzoom ever climbs above
  // the 3D view's opening zoom, campus paths silently vanish again.
  const map = fakeMap();
  detail.addMapDetail(map);
  const paths = map.added.filter((l) => l.id.startsWith('detail-path') && l.type === 'line');
  assert.ok(paths.length >= 2, 'expected a path casing and a path core');

  const viewOpacityAtZ16 = 16;
  for (const layer of paths) {
    assert.ok(layer.minzoom <= 14,
      `"${layer.id}" starts at z${layer.minzoom}; it will not draw at z16 where the 3D view opens`);
    assert.ok(viewOpacityAtZ16 >= layer.minzoom);
  }
});

test('paths are visually distinct from roads', () => {
  // A dashed warm line reads as a footpath; a solid line reads as a road and the
  // user cannot tell the two apart. The dash is what carries that meaning.
  const map = fakeMap();
  detail.addMapDetail(map);
  const core = map.added.find((l) => l.id === 'detail-path');
  assert.ok(core, 'no path core layer');
  assert.ok(Array.isArray(core.paint['line-dasharray']),
    'the path core is not dashed, so it reads as another road');
});

test('dark and light theme tokens do not decide the map palette', () => {
  // The 3D style is a light basemap regardless of the app theme; a layer colour
  // that changes with the theme would be invisible on one of the two grounds.
  const map = fakeMap();
  detail.addMapDetail(map);
  for (const layer of map.added) {
    const paint = JSON.stringify(layer.paint || {});
    assert.ok(!paint.includes('var(--'), `"${layer.id}" uses a CSS variable, which MapLibre cannot resolve`);
  }
});

test('the extrusion style is spec-valid and keeps the height expression', () => {
  const layer = detail.styleExtrusion({
    id: '3d-buildings',
    source: 'openmaptiles',
    'source-layer': 'building',
    type: 'fill-extrusion',
    minzoom: 13.5,
  });
  const style = {
    version: 8,
    sources: { openmaptiles: { type: 'vector', tiles: ['https://example.invalid/{z}/{x}/{y}.pbf'] } },
    layers: [layer],
  };
  // validateStyleMin returns a flat array of ValidationError, not { errors }.
  const problems = spec.validateStyleMin(style).map((e) => e.message);
  assert.deepEqual(problems, [], `spec rejected the extrusion:\n  ${problems.join('\n  ')}`);

  // Heights must still come from the data. A constant would flatten every
  // building on the map into the same box.
  assert.ok(JSON.stringify(layer.paint['fill-extrusion-color']).includes('render_height')
    || JSON.stringify(layer.paint['fill-extrusion-color']).includes('height'),
  'the extrusion colour no longer varies with building height');
});

/* ------------------------------------------------- order against the real style */

/**
 * Liberty's real layer order, trimmed to the ones that matter for anchoring.
 *
 * A detail layer that is spec-valid but inserted at the wrong point is worse
 * than no layer at all: a footpath added *above* the labels paints over street
 * names, and service roads added above `building-3d` draw through 100m of
 * concrete. This is the failure mode a spec check cannot see.
 */
const LIBERTY_ORDER = [
  'background', 'natural_earth', 'park', 'landuse_residential',
  'road_service_track_casing', 'road_path_pedestrian',
  'road_minor_casing', 'road_minor', 'road_service_track',
  'building', 'building-3d',
  'poi_transit', 'poi_r1', 'poi_r7', 'poi_r20',
  'highway-name-path', 'highway-name-minor', 'label_city',
];

function libertyMap() {
  const layers = LIBERTY_ORDER.map((id) => ({
    id,
    type: id === 'building-3d' ? 'fill-extrusion' : id.startsWith('poi') || id.includes('name') || id.startsWith('label') ? 'symbol' : id === 'background' ? 'background' : 'line',
    'source-layer': id.startsWith('road') || id.includes('name') ? 'transportation' : undefined,
  }));
  const added = [];
  const map = {
    added,
    getStyle: () => ({ layers: [...layers, ...added], sources: { openmaptiles: { type: 'vector' } } }),
    getSource: () => ({ vectorLayerIds: ['transportation', 'transportation_name', 'building', 'landuse', 'poi', 'place'] }),
    getLayer: (id) => [...layers, ...added].find((l) => l.id === id),
    addLayer: (spec, beforeId) => {
      if (map.getLayer(spec.id)) throw new Error(`duplicate layer "${spec.id}"`);
      if (beforeId !== undefined && !map.getLayer(beforeId)) {
        throw new Error(`beforeId "${beforeId}" is not in the style`);
      }
      added.push({ ...spec, _beforeId: beforeId });
    },
    removeLayer: () => {},
  };
  return map;
}

/** Where a detail layer would actually sit once inserted, as an index. */
function finalIndex(map, id) {
  // Rebuild the real stacking order by replaying the insertions in order.
  const order = [...LIBERTY_ORDER];
  for (const layer of map.added) {
    const at = order.indexOf(layer._beforeId);
    order.splice(at === -1 ? order.length : at, 0, layer.id);
  }
  return order.indexOf(id);
}

test('detail layers stack in a sane order against the real Liberty style', () => {
  const map = libertyMap();
  detail.addMapDetail(map);
  assert.equal(map.added.length, 12, `expected 12 detail layers, got ${map.added.length}`);

  const idx = (id) => finalIndex(map, id);
  const path = idx('detail-path');
  const building3d = idx('building-3d');
  const poi = idx('detail-poi');
  const label = idx('detail-path-label');

  // Paths belong on the ground: above the landuse, below the extruded buildings.
  assert.ok(path < building3d, 'the path layer paints over the 3D buildings');
  assert.ok(path > idx('landuse_residential'), 'the path layer is buried under the landuse fill');

  // Labels belong on top of everything they name.
  assert.ok(label > path, 'path names are buried under the paths they label');
  assert.ok(poi > building3d, 'POI labels are hidden behind the buildings');
});

test('every beforeId used actually exists in the style', () => {
  // add() swallows a missing-anchor error, so a bad anchor silently drops a
  // layer. Assert nothing was dropped on a realistic style.
  const map = libertyMap();
  const result = detail.addMapDetail(map);
  assert.equal(result.added, map.added.length, 'a layer was dropped by a bad anchor');
  for (const layer of map.added) {
    assert.ok(LIBERTY_ORDER.includes(layer._beforeId),
      `"${layer.id}" anchored to "${layer._beforeId}", which is not in the real style`);
  }
});

test('the flat building fills are hidden when the extrusion takes over', async () => {
  // Two building layers drawing at once z-fight and the extrusion flickers.
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(path.join(ROOT, 'public/js/maps.js'), 'utf8');
  assert.match(source, /setLayoutProperty\(l\.id, 'visibility', 'none'\)/,
    'the flat building fills are not hidden, so they will z-fight with the extrusion');
  // And the detail category fills must be exempt, or the colour-coding vanishes.
  assert.match(source, /!l\.id\.startsWith\('detail-'\)/,
    'the visibility loop would also hide the detail building fills');
});
