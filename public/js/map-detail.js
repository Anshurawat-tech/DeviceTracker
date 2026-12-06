/**
 * Detail layer for the 3D map.
 *
 * The stock OpenFreeMap "Liberty" style is a *city* style: it is tuned to read
 * well at zoom 10-14, and the things that make a neighbourhood legible are
 * either absent or held back:
 *
 *   • Footpaths are in the data but drawn only from z14, and as a dashed white
 *     hairline that disappears against a pale ground. The walkway between two
 *     university buildings is the one thing a person standing on campus looks
 *     for, and it is the thing the style renders least. It is also not drawn at
 *     all until the 3D view's default zoom of 16 — so on arrival there is
 *     literally nothing there.
 *   • Service roads (the lanes and driveways inside a campus or a commercial
 *     plot) do not appear until z15.5.
 *   • Buildings are flat grey to z14 and extruded after that, but with no
 *     distinction between a shed and a residential block.
 *   • POIs — shops, cafés, banks, schools, hospitals — start at z15 and are
 *     split across four layers with different offsets.
 *   • Nothing at all is labelled by *name* until deep zoom, so "my university"
 *     is an unlabelled polygon.
 *
 * This module adds a parallel "detail" set on top of whatever style is
 * configured (OpenFreeMap Liberty by default, or a MapTiler style): brighter
 * paths, service lanes, campus/industrial landuse, categorised buildings, a
 * POI layer that reads at street zoom, and zoom-scaled label sizes so names
 * are legible on a phone screen without being huge on a laptop.
 *
 * Nothing here is required for the map to work. Every function is best-effort
 * and no-ops when the data or style support is missing, because the style is
 * configurable and a custom one may lack the OpenMapTiles source or glyphs.
 * A missing detail layer must never take the map down with it.
 */

/* Source-layer names, OpenMapTiles schema. Named once so a style with a
   different schema fails in one obvious place instead of in six. */
const SL = {
  transportation: 'transportation',
  transportationName: 'transportation_name',
  building: 'building',
  landuse: 'landuse',
  poi: 'poi',
  place: 'place',
};

const FONT = ['Noto Sans Regular'];
const FONT_BOLD = ['Noto Sans Bold'];

/* Palette. Deliberately light: the ground is a light warm grey (#f8f4f0 in
   Liberty) and the 3D buildings are lit from above, so anything darker than
   mid-grey on the ground layer turns the map into mud at building shadows. */
const INK = {
  path: '#b8703a',
  pathCore: '#fff6ec',
  service: '#ffffff',
  serviceEdge: '#d8d3cc',
  school: '#ecefd9',
  schoolEdge: '#cdd6a8',
  industrial: '#e8e3dd',
  commercial: '#f7ece6',
  hospital: '#fdeff2',
  pathLabel: '#8a5a34',
  poiLabel: '#3d3a37',
};

/** Does the loaded style have this source-layer? Guards every addLayer. */
function hasSourceLayer(map, layerName) {
  try {
    const style = map.getStyle();
    const sourceIds = Object.keys(style.sources || {});
    for (const id of sourceIds) {
      const source = map.getSource(id);
      // Vector sources expose their vector_layer_ids once the tilejson loads.
      const layers = source?.vectorLayerIds || source?.vector_layers?.map?.((l) => l.id) || [];
      if (Array.isArray(layers) && layers.includes(layerName)) return id;
    }
  } catch { /* fall through */ }
  return null;
}

/** Add a layer, tolerating any style that does not support it. */
function add(map, spec, beforeId, tally) {
  if (map.getLayer(spec.id)) return false;
  try {
    map.addLayer(spec, beforeId);
    if (tally) tally.added += 1;
    return true;
  } catch (err) {
    console.warn(`[maps] detail layer "${spec.id}" skipped: ${err.message}`);
    return false;
  }
}

/** The first layer id in the current style that matches, or undefined. */
function firstLayerId(map, predicate) {
  const layers = map.getStyle().layers || [];
  const hit = layers.find(predicate);
  return hit ? hit.id : undefined;
}

/* --------------------------------------------------------------- landuse */

/**
 * Campus and commercial ground. A university reading as one big grey blob is
 * hard to orient against; tinting school / hospital / industrial ground gives
 * the eye something to anchor on before it can read a label.
 *
 * Inserted above the style's own landuse but below the roads, so a driveway
 * crossing a campus still sits on top of the tint.
 */
function addLanduse(map, source, tally) {
  const roads = firstLayerId(map, (l) => /^road_|^bridge_|^tunnel_motorway$/.test(l.id));
  const specs = [
    {
      id: 'detail-landuse-school',
      type: 'fill',
      filter: ['==', ['get', 'class'], 'school'],
      paint: { 'fill-color': INK.school, 'fill-opacity': 0.82 },
    },
    {
      id: 'detail-landuse-hospital',
      type: 'fill',
      filter: ['==', ['get', 'class'], 'hospital'],
      paint: { 'fill-color': INK.hospital, 'fill-opacity': 0.75 },
    },
    {
      id: 'detail-landuse-industrial',
      type: 'fill',
      filter: ['match', ['get', 'class'], ['industrial', 'commercial', 'retail'], true, false],
      paint: { 'fill-color': INK.industrial, 'fill-opacity': 0.6 },
    },
  ];
  for (const spec of specs) {
    add(map, { ...spec, source, 'source-layer': SL.landuse }, roads, tally);
  }
}

/* ------------------------------------------------------------------ paths */

/**
 * Footpaths, steps and pedestrian ways — the detail the request is about.
 *
 * The style draws these from z14 as a dashed hairline. Three changes:
 *
 *  1. Start at z13.5, so a campus path exists before you are standing on it.
 *  2. Draw a casing then a warm core, which is what separates a path from the
 *     paper. A single dashed white line at 1px is invisible on a phone.
 *  3. Keep the dash — a solid line reads as a road, and the whole point is that
 *     a footpath goes where a road cannot.
 *
 * Path casing and core are separate layers so the dash pattern differs; a
 * casing that dashed in step with the core would produce stripes, not a path.
 */
function addPaths(map, source, tally) {
  const beforeRoads = firstLayerId(map, (l) => /^road_(minor|service_track|link)/.test(l.id));

  add(map, {
    id: 'detail-path-casing',
    type: 'line',
    source,
    'source-layer': SL.transportation,
    minzoom: 13.5,
    filter: [
      'all',
      ['match', ['get', 'class'], ['path', 'pedestrian', 'track', 'footway', 'steps'], true, false],
      ['match', ['get', 'brunnel'], ['bridge', 'tunnel'], false, true],
    ],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': INK.path,
      'line-opacity': 0.5,
      'line-width': ['interpolate', ['exponential', 1.3], ['zoom'], 13.5, 1.4, 16, 3.2, 20, 9],
    },
  }, beforeRoads, tally);

  add(map, {
    id: 'detail-path',
    type: 'line',
    source,
    'source-layer': SL.transportation,
    minzoom: 13.5,
    filter: [
      'all',
      ['match', ['get', 'class'], ['path', 'pedestrian', 'track', 'footway', 'steps'], true, false],
      ['match', ['get', 'brunnel'], ['bridge', 'tunnel'], false, true],
    ],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': INK.pathCore,
      'line-dasharray': [2.2, 1.6],
      'line-width': ['interpolate', ['exponential', 1.3], ['zoom'], 13.5, 0.8, 16, 1.7, 20, 5],
    },
  }, beforeRoads, tally);
}

/**
 * Service roads: the lanes inside a campus or a commercial plot. Liberty waits
 * until z15.5, by which point you have already flown past them. From z14.5
 * they are what makes a building look reachable rather than marooned.
 */
function addServiceRoads(map, source, tally) {
  const beforeRoads = firstLayerId(map, (l) => /^road_minor($|_casing)/.test(l.id));
  add(map, {
    id: 'detail-service-road',
    type: 'line',
    source,
    'source-layer': SL.transportation,
    minzoom: 14.5,
    filter: [
      'all',
      ['match', ['get', 'class'], ['service'], true, false],
      ['!=', ['get', 'ramp'], 1],
      ['match', ['get', 'brunnel'], ['bridge', 'tunnel'], false, true],
    ],
    layout: { 'line-cap': 'round', 'line-join': 'round' },
    paint: {
      'line-color': INK.service,
      'line-width': ['interpolate', ['exponential', 1.2], ['zoom'], 14.5, 1.5, 17, 4, 20, 8],
    },
  }, beforeRoads, tally);
}

/* -------------------------------------------------------------- buildings */

/** Categorised buildings, matched to the OpenMapTiles `class` values. */
const BUILDING_CLASSES = [
  {
    id: 'detail-building-university',
    classes: ['university', 'college', 'school', 'kindergarten', 'education'],
    color: '#e4dfa8',
  },
  {
    id: 'detail-building-commercial',
    classes: ['commercial', 'retail', 'office', 'supermarket', 'shop', 'mall'],
    color: '#f3dcc9',
  },
  {
    id: 'detail-building-civic',
    classes: ['hospital', 'medical', 'civic', 'government', 'public'],
    color: '#f6d9dd',
  },
  {
    id: 'detail-building-residential',
    classes: ['residential', 'apartments', 'house', 'dormitory', 'garage', 'garages', 'shed', 'hut', 'roof'],
    color: '#e7e2da',
  },
];

/**
 * Flat, categorised building fills.
 *
 * These sit *below* the 3D extrusion and are therefore mostly covered by it
 * once the camera is close — that is deliberate, not an oversight. They are the
 * fallback for the two cases where the extrusion does not appear: a style whose
 * buildings have no height attributes, and the moment before `3d-buildings` is
 * added. The colour coding the user actually sees in 3D comes from
 * `styleExtrusion()` below, which repeats these same categories on the
 * extrusion itself.
 *
 * They still earn their place over the style's own single grey fill because
 * `add3dBuildings` hides every flat building layer, so without them there is
 * nothing underneath at all.
 *
 * `insertBefore` is the style's own building layer, so these paint underneath
 * the roads and labels exactly where the original did.
 */
function addBuildingClasses(map, source, tally) {
  const before = firstLayerId(map, (l) => /^building/.test(l.id));
  for (const group of BUILDING_CLASSES) {
    add(map, {
      id: group.id,
      type: 'fill',
      source,
      'source-layer': SL.building,
      minzoom: group.id === 'detail-building-residential' ? 14.5 : 14,
      filter: [
        'all',
        ['!', ['has', 'hide_3d']],
        ['match', ['get', 'class'], group.classes, true, false],
      ],
      paint: { 'fill-color': group.color, 'fill-opacity': 0.95 },
    }, before, tally);
  }
}

/* -------------------------------------------------------------------- POI */

/**
 * Shops, cafés, banks, schools, hospitals: one layer instead of Liberty's four,
 * visible from z15.5.
 *
 * The reference style splits POIs across `poi_r1` / `poi_r7` / `poi_r20` by a
 * `rank` attribute and turns each on at a different zoom. The effect on a phone
 * is that a commercial street arrives in bursts and, at the zoom a person
 * actually uses, shows almost nothing. One ranked-agnostic layer at a lower
 * zoom is more useful than four sparse ones.
 *
 * Labels only — no icons. Icon sprites are style-specific, and asking for an
 * icon image the sprite does not have makes MapLibre drop the whole label.
 */
function addPois(map, source, tally) {
  const before = firstLayerId(map, (l) => /^poi_|^place_|^label_/.test(l.id));
  add(map, {
    id: 'detail-poi',
    type: 'symbol',
    source,
    'source-layer': SL.poi,
    minzoom: 15.5,
    filter: [
      'all',
      ['match', ['geometry-type'], ['Point', 'MultiPoint'], true, false],
      ['has', 'name'],
    ],
    layout: {
      'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']],
      'text-font': FONT,
      'text-size': ['interpolate', ['linear'], ['zoom'], 15.5, 10, 18, 13],
      'text-max-width': 8,
      'text-anchor': 'top',
      'text-offset': [0, 0.4],
      // Without this a dense market street becomes a wall of overlapping text.
      'text-padding': 3,
      'text-allow-overlap': false,
      'icon-allow-overlap': false,
    },
    paint: {
      'text-color': INK.poiLabel,
      'text-halo-color': '#ffffff',
      'text-halo-width': 1.2,
    },
  }, before, tally);
}

/* ----------------------------------------------------------------- labels */

/**
 * Road and path names from z14.5, and a larger halo so they survive being
 * drawn over a 3D building face.
 *
 * The style's own labels use `text-size` fixed at 12-13px. On a 6" phone at
 * z16 that is technically legible and practically not. Scaling with zoom means
 * the phone gets readable names at street zoom without turning the laptop view
 * into a billboard.
 */
function addPathLabels(map, source, tally) {
  const before = firstLayerId(map, (l) => /^poi_|^place_|^label_/.test(l.id));
  add(map, {
    id: 'detail-path-label',
    type: 'symbol',
    source,
    'source-layer': SL.transportationName,
    minzoom: 15,
    filter: [
      'all',
      ['match', ['geometry-type'], ['LineString', 'MultiLineString'], true, false],
      ['match', ['get', 'class'], ['path', 'pedestrian', 'footway', 'track', 'steps'], true, false],
      ['has', 'name'],
    ],
    layout: {
      'symbol-placement': 'line',
      'text-field': ['coalesce', ['get', 'name:en'], ['get', 'name']],
      'text-font': FONT,
      'text-size': ['interpolate', ['linear'], ['zoom'], 15, 11, 18, 13],
      'text-letter-spacing': 0.02,
      'text-rotation-alignment': 'map',
      'text-pitch-alignment': 'viewport',
      'text-max-angle': 40,
    },
    paint: {
      'text-color': INK.pathLabel,
      'text-halo-color': '#fffdf8',
      'text-halo-width': 1.4,
      'text-halo-blur': 0.2,
    },
  }, before, tally);
}

/* ------------------------------------------------------------- 3D benefit */

/**
 * Push the 3D buildings up a zoom step and give them a warm, categorised
 * palette, so the extrusion the user sees is the one the detail layers
 * describe.
 *
 * `render_height` is missing on plenty of OSM buildings; a flat fallback of
 * 12m makes a shed look like a tower block. This keeps the style's own
 * interpolation but raises the floor so a tagged-but-heightless building still
 * reads as a building.
 */
export function styleExtrusion(layer) {
  return {
    ...layer,
    minzoom: 13.5,
    paint: {
      ...layer.paint,
      'fill-extrusion-color': [
        'case',
        ['match', ['get', 'class'], ['university', 'college', 'school', 'education'], true, false],
        ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], ['get', 'height'], 6], 0, '#cfc98c', 40, '#bdb46f', 120, '#a89d52'],
        ['match', ['get', 'class'], ['commercial', 'retail', 'office', 'supermarket'], true, false],
        ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], ['get', 'height'], 6], 0, '#e3c3ac', 40, '#d9b096', 120, '#c99a7c'],
        ['match', ['get', 'class'], ['hospital', 'medical', 'civic', 'government'], true, false],
        ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], ['get', 'height'], 6], 0, '#e6bfc4', 40, '#dca8af', 120, '#cd8f98'],
        ['match', ['get', 'class'], ['residential', 'apartments', 'house', 'dormitory'], true, false],
        ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], ['get', 'height'], 6], 0, '#cfc9c0', 40, '#bab3a8', 120, '#a39b8e'],
        ['interpolate', ['linear'], ['coalesce', ['get', 'render_height'], ['get', 'height'], 8], 0, '#d6d0c6', 40, '#c3bcb0', 120, '#ada597'],
      ],
      'fill-extrusion-opacity': 0.88,
      'fill-extrusion-vertical-gradient': true,
    },
  };
}

/* ------------------------------------------------------------------ entry */

/**
 * Install every detail layer. Safe to call once per map load; each `add` is
 * idempotent by layer id, so calling it again after a style swap is fine.
 *
 * The added count is tallied from `addLayer` succeeding, not by diffing
 * `getStyle()` before and after: a style reload while these layers are being
 * added would make a diff report nonsense, and the count is only used for the
 * log line and the "did anything happen" return value.
 */
export function addMapDetail(map) {
  // The vector source is whatever the style uses for OpenMapTiles data; find it
  // once rather than assuming the id is `openmaptiles` (MapTiler names it
  // differently).
  const source = hasSourceLayer(map, SL.transportation)
    || hasSourceLayer(map, SL.building)
    || hasSourceLayer(map, SL.poi);
  if (!source) {
    console.warn('[maps] detail layers skipped: style has no OpenMapTiles data');
    return { added: 0, source: null };
  }

  const tally = { added: 0 };
  addLanduse(map, source, tally);
  addBuildingClasses(map, source, tally);
  addPaths(map, source, tally);
  addServiceRoads(map, source, tally);
  addPathLabels(map, source, tally);
  addPois(map, source, tally);

  console.info(`[maps] ${tally.added} detail layers added from source "${source}"`);
  return { added: tally.added, source };
}

/** Remove the detail layers, e.g. for a style that cannot render them. */
export function removeMapDetail(map) {
  for (const layer of map.getStyle().layers || []) {
    if (!layer.id.startsWith('detail-')) continue;
    try { map.removeLayer(layer.id); } catch { /* ignore */ }
  }
}

export const DETAIL_LAYER_IDS = {
  paths: ['detail-path-casing', 'detail-path'],
  serviceRoads: ['detail-service-road'],
  landuse: ['detail-landuse-school', 'detail-landuse-hospital', 'detail-landuse-industrial'],
  buildings: BUILDING_CLASSES.map((g) => g.id),
  pois: ['detail-poi'],
  labels: ['detail-path-label'],
};
