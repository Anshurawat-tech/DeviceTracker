/**
 * "Take me to this person" — route a user to another member's position.
 *
 * The route itself is fetched from /api/route, never from the routing engine
 * directly: the public OSRM demo is for light testing, and every phone calling
 * it would be exactly the abuse its usage policy warns about. The server also
 * caches and rate-limits, and it is where a self-hosted engine can be swapped
 * in without touching this file.
 *
 * What this module owns:
 *   • the Directions action beside Locate, on every member surface
 *   • the details panel (distance, time, turn list)
 *   • drawing the line on whichever engine is showing — Leaflet or MapLibre —
 *     and clearing it again
 *
 * Drawing is deliberately duplicated per engine rather than abstracted: Leaflet
 * takes a polyline in lat/lng, MapLibre takes a GeoJSON source in lng/lat, and
 * the two APIs are different enough that a shared wrapper would be more code
 * than the two branches it replaced.
 */
import { api } from './api.js';
import { state } from './store.js';
import { esc, formatDistance, formatDuration, toastError, toastWarn } from './ui.js';
import { icon } from './icons.js';

/** The active route, or null. One at a time — two routes on one map is noise. */
let active = null;
/** Available travel modes, fetched once per session. */
let modes = null;

const LAYER_SOURCE = 'fc-route';
const LAYER_LINE = 'fc-route-line';

export function activeRoute() {
  return active;
}

/**
 * Ask the server which modes it can serve.
 *
 * The public OSRM demo has only the car profile, so this often answers
 * ["driving"]. The UI must not offer Walking and then fail when it is pressed.
 */
export async function loadModes() {
  if (modes) return modes;
  try {
    modes = await api.get('/api/route/profiles');
  } catch {
    // The route button still works: the server picks its default profile.
    modes = { profiles: [], default: null };
  }
  return modes;
}

/** "Drive" / "Walk" / "Cycle" for a profile id, from what the server reported. */
export function profileLabel(id) {
  const found = modes?.profiles?.find((p) => p.id === id);
  return found?.label || { foot: 'Walk', bike: 'Cycle', driving: 'Drive' }[id] || id;
}

/** The origin to route from: my live position, or my last known one. */
export function myOrigin() {
  const pos = state.geo?.position;
  if (pos) return { lat: pos.latitude, lng: pos.longitude, accuracy: pos.accuracy };
  const me = state.familyState?.members?.find((m) => m.isSelf);
  const loc = me ? state.locations.get(me.id) || me.location : null;
  if (loc) return { lat: loc.latitude, lng: loc.longitude, accuracy: loc.accuracy };
  return null;
}

/** The destination for a member id, or null if they are not sharing. */
export function targetFor(memberId) {
  const loc = state.locations.get(memberId);
  if (!loc) return null;
  return { lat: loc.latitude, lng: loc.longitude, accuracy: loc.accuracy, updatedAt: loc.updatedAt };
}

/**
 * Build the Directions button for a member row.
 *
 * Returns '' when there is nothing sensible to route to: your own row (you are
 * already there) or a member who is not sharing a position. A disabled button
 * that never works is worse than no button.
 */
export function directionsButton(member, loc) {
  if (!member || member.isSelf) return '';
  if (!loc) return '';
  return `<button class="btn btn-sm btn-primary" type="button"
    data-action="show-route" data-member="${esc(member.id)}"
    title="Shortest route from you to ${esc(member.name)}">${icon('navigation')} Directions</button>`;
}

/**
 * Freshness of the destination, in the UI's own terms.
 *
 * A route to a six-hour-old pin is a route to where someone *was*. That is
 * still useful, but the panel has to say so or it reads as live guidance.
 */
export function freshnessNote(location) {
  const age = location?.ageSeconds;
  if (age === null || age === undefined) return '';
  if (age <= 120) return '<span class="route-fresh">Live position</span>';
  if (age <= 900) return `<span class="route-stale">Position ${formatAgeShort(age)} old</span>`;
  return `<span class="route-stale">Last seen ${formatAgeShort(age)} ago — they may have moved</span>`;
}

function formatAgeShort(seconds) {
  if (seconds < 60) return `${Math.round(seconds)}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  return `${Math.round(seconds / 3600)} h`;
}

/**
 * Fetch a route and render the panel. Returns the route or null.
 *
 * `onDraw` is called with the route so the active map engine can draw it; this
 * module does not reach into maps.js, which would make the two circular.
 */
export async function showRoute(memberId, { profile, onDraw, onClear } = {}) {
  const origin = myOrigin();
  if (!origin) {
    toastWarn('Turn on location sharing so a route can start from where you are.');
    return null;
  }
  const target = targetFor(memberId);
  if (!target) {
    toastWarn('That member is not sharing a position right now.');
    return null;
  }

  const available = await loadModes();
  const useProfile = profile
    || (available.profiles.find((p) => p.id === available.default)?.id)
    || available.default
    || available.profiles[0]?.id
    || 'driving';

  try {
    const route = await api.get('/api/route', {
      fromLat: origin.lat,
      fromLng: origin.lng,
      toLat: target.lat,
      toLng: target.lng,
      profile: useProfile,
    });

    if (route?.alreadyThere) {
      clearRoute({ onClear });
      toastWarn(route.message || 'You are already there.');
      return null;
    }

    active = {
      ...route,
      memberId,
      memberName: state.familyState?.members?.find((m) => m.id === memberId)?.name || 'them',
      targetAgeSeconds: state.locations.get(memberId)?.ageSeconds ?? null,
    };
    if (typeof onDraw === 'function') onDraw(active);
    return active;
  } catch (err) {
    // A profile the engine does not serve is a normal answer, not a crash:
    // fall back to whatever it does serve and say so.
    if (err.code === 'ROUTE_PROFILE_UNSUPPORTED' && available.profiles.length) {
      const fallback = available.profiles[0].id;
      if (fallback !== useProfile) {
        const retried = await showRoute(memberId, { profile: fallback, onDraw, onClear });
        if (retried) toastWarn(`Routing by ${profileLabel(fallback).toLowerCase()} instead.`);
        return retried;
      }
    }
    toastError(err.message || 'Could not work out a route.');
    return null;
  }
}

/** Forget the active route and let the map erase it. */
export function clearRoute({ onClear } = {}) {
  active = null;
  if (typeof onClear === 'function') onClear();
}

/* ------------------------------------------------------------- map drawing */

/**
 * Draw on a Leaflet map. Returns the polyline so it can be removed later.
 *
 * `dashArray` is the visual language of a planned route, and it also survives
 * being drawn over a light basemap in a way a solid 2px line does not.
 */
export function drawLeafletRoute(L, map, route, { color = '#3b82f6' } = {}) {
  const latlngs = route.geometry.map((p) => [p.lat, p.lng]);
  const halo = L.polyline(latlngs, {
    color: '#ffffff', weight: 9, opacity: 0.9, lineCap: 'round', lineJoin: 'round', interactive: false,
  }).addTo(map);
  const line = L.polyline(latlngs, {
    color, weight: 5, opacity: 0.95, dashArray: '1 8', lineCap: 'round', lineJoin: 'round',
  }).addTo(map);
  // The whole route must be visible: the user asked "how do I get there", not
  // "where am I". Padding leaves room for the ends.
  try {
    map.fitBounds(line.getBounds(), { padding: [36, 36], maxZoom: 17, animate: true });
  } catch { /* a one-point route cannot be fitted */ }
  return { halo, line };
}

export function clearLeafletRoute(map, drawn) {
  if (!map || !drawn) return;
  try { map.removeLayer(drawn.halo); } catch { /* already gone */ }
  try { map.removeLayer(drawn.line); } catch { /* already gone */ }
}

/**
 * Draw on the MapLibre 3D map.
 *
 * The line lies flat on the ground under the buildings, so it is visible on the
 * street but does not cut through a tower. A `line-emissive-strength` is set
 * because the 3D style has lighting; without it the line reads as dark grey.
 */
export function drawMapLibreRoute(map, route, { color = '#3b82f6' } = {}) {
  if (!map) return false;
  const geojson = {
    type: 'Feature',
    properties: {},
    geometry: {
      type: 'LineString',
      coordinates: route.geometry.map((p) => [p.lng, p.lat]),
    },
  };
  try {
    if (map.getSource(LAYER_SOURCE)) {
      map.getSource(LAYER_SOURCE).setData(geojson);
    } else {
      map.addSource(LAYER_SOURCE, { type: 'geojson', data: geojson });
      // Halo first, then the line, so the line paints on top.
      map.addLayer({
        id: `${LAYER_LINE}-halo`,
        type: 'line',
        source: LAYER_SOURCE,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': '#ffffff', 'line-width': 8, 'line-opacity': 0.85 },
      });
      map.addLayer({
        id: LAYER_LINE,
        type: 'line',
        source: LAYER_SOURCE,
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': color,
          'line-width': 4,
          'line-dasharray': [0.2, 2],
          'line-opacity': 0.95,
        },
      });
    }
    const coords = geojson.geometry.coordinates;
    const bounds = coords.reduce((b, c) => b.extend(c), new window.maplibregl.LngLatBounds(coords[0], coords[0]));
    map.fitBounds(bounds, { padding: 60, maxZoom: 17, duration: 800 });
    return true;
  } catch (err) {
    console.warn('[route] could not draw the route on the 3D map:', err.message);
    return false;
  }
}

export function clearMapLibreRoute(map) {
  if (!map) return;
  for (const id of [`${LAYER_LINE}-halo`, LAYER_LINE]) {
    try { if (map.getLayer(id)) map.removeLayer(id); } catch { /* ignore */ }
  }
  try { if (map.getSource(LAYER_SOURCE)) map.removeSource(LAYER_SOURCE); } catch { /* ignore */ }
}

/* ------------------------------------------------------------ the details */

/**
 * The route summary card. Rendered inside the map card so it is beside the
 * thing it describes, rather than in a modal that hides the line.
 */
export function routePanelHtml(route) {
  if (!route) return '';
  const steps = (route.steps || []).filter((s) => s.type !== 'depart' || s.distance > 20);
  return `<div class="route-panel" role="region" aria-label="Route to ${esc(route.memberName)}">
    <div class="route-panel-head">
      <span class="route-badge">${icon('navigation')}</span>
      <div class="grow">
        <strong>${esc(formatDistance(route.distance))} · ${esc(formatDuration(route.duration))}</strong>
        <span>${esc(profileLabel(route.profile))} to ${esc(route.memberName)}</span>
      </div>
      <button class="btn btn-icon btn-ghost" type="button" data-action="clear-route" aria-label="Clear the route">${icon('x')}</button>
    </div>
    <div class="route-notes">
      ${freshnessNote({ ageSeconds: route.targetAgeSeconds })}
      ${route.snappedFrom > 40 || route.snappedTo > 40
        ? `<span class="route-warn">${icon('info')} Route starts on the nearest mapped path</span>`
        : ''}
    </div>
    <details class="route-steps-wrap">
      <summary>${icon('road')} ${steps.length} step${steps.length === 1 ? '' : 's'}</summary>
      <ol class="route-steps">
        ${steps.map((s) => `<li>
          <span class="step-dot">${esc(stepGlyph(s))}</span>
          <span class="step-text">${esc(s.instruction)}</span>
          <span class="step-dist">${esc(formatDistance(s.distance))}</span>
        </li>`).join('')}
      </ol>
    </details>
  </div>`;
}

/** A one-character glyph for a maneuver, so the list reads at a glance. */
export function stepGlyph(step) {
  const g = {
    left: '←', right: '→', 'slight left': '↖', 'slight right': '↗',
    'sharp left': '↰', 'sharp right': '↱', straight: '↑', uturn: '↺',
  };
  if (step.type === 'arrive') return '●';
  if (step.type === 'depart') return '▶';
  if (step.type === 'roundabout' || step.type === 'rotary' || step.type === 'exit roundabout') return '↻';
  return g[step.modifier] || '↑';
}
