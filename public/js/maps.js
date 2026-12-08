/**
 * Map engine — one persistent map card shared by the Overview and Live map views.
 *
 *  • Street + satellite → Leaflet raster tiles (OpenStreetMap / Esri World Imagery)
 *  • 3D → MapLibre GL JS with OpenFreeMap vector tiles and real building extrusions
 *
 * Provider URLs/keys come from the server via /api/config, so no private API key
 * ever lives in the frontend source.
 */
import { state, visibleMembers } from './store.js';
import { esc, formatAccuracy, formatAge, formatCoord, relativeTime, initials, toastWarn } from './ui.js';
import { icon } from './icons.js';
import { addMapDetail, styleExtrusion } from './map-detail.js';
import {
  drawLeafletRoute, clearLeafletRoute, drawMapLibreRoute, clearMapLibreRoute,
} from './route-ui.js';

let leafletMap = null;
// Kept apart from the route so both can be on the map at once.
let drawnTrail = { leaflet: null, maplibre: false };
let tileLayers = {};
let maplibreMap = null;
let currentMode = 'street';
let mapCardEl = null;
let mapClickHandler = null;
let onMemberClick = null;
let memberMarkers = { leaflet: new Map(), maplibre: new Map() };
let pendingMode = null;
let resizeObserver = null;
/** The route currently drawn on the map, if any. */
let drawnRoute = { leaflet: null, maplibre: false };
/** The route to restore after a Street/3D switch. */
let routeRedraw = null;

const COLORS = { self: '#22c55e', member: '#3b82f6', host: '#8b5cf6' };

/* ---------------------------------------------------------------- config */
function mapsConfig() {
  return state.config?.maps || {
    street: { url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png', attribution: '© OpenStreetMap contributors', maxZoom: 19 },
    satellite: { url: '', attribution: '' },
    maplibre: { styleUrl: 'https://tiles.openfreemap.org/styles/liberty' },
    defaultCenter: [30.3165, 78.0322],
    defaultZoom: 13,
  };
}

function myLocation() {
  const me = state.familyState?.members?.find((m) => m.isSelf);
  return me ? state.locations.get(me.id) || me.location : null;
}

function centerFromData() {
  const cfg = mapsConfig();
  const pos = state.geo.position;
  if (pos) return [pos.latitude, pos.longitude];
  const visible = visibleMembers();
  if (visible.length) {
    return [
      visible.reduce((s, m) => s + m.location.latitude, 0) / visible.length,
      visible.reduce((s, m) => s + m.location.longitude, 0) / visible.length,
    ];
  }
  const mine = myLocation();
  if (mine) return [mine.latitude, mine.longitude];
  return [cfg.defaultCenter[0], cfg.defaultCenter[1]];
}

function markerKind(member) {
  if (member.isSelf) return 'self';
  if (member.isHost) return 'host';
  return 'member';
}

function markerHtml(member, location) {
  const stale = location?.ageSeconds > 300;
  return `<div class="fc-marker ${markerKind(member)} ${stale ? 'stale' : ''}" data-member-id="${esc(member.id)}">
    <span class="pin"><span>${esc(initials(member.name))}</span></span>
  </div>`;
}

export function popupHtml(member, location) {
  const addr = state.addresses.get(member.id)?.data;
  const age = location?.ageSeconds ?? null;
  return `<div class="map-popup">
    <h4>${esc(member.name)} ${member.isSelf ? '<span class="badge badge-green">You</span>' : member.isHost ? '<span class="badge badge-host">Host</span>' : ''}</h4>
    <div class="popup-sub">${age !== null ? esc(formatAge(age)) : 'no recent update'}</div>
    <dl>
      <dt>Accuracy</dt><dd>${esc(formatAccuracy(location?.accuracy))}</dd>
      <dt>Latitude</dt><dd>${esc(formatCoord(location?.latitude, 'lat'))}</dd>
      <dt>Longitude</dt><dd>${esc(formatCoord(location?.longitude, 'lng'))}</dd>
      <dt>Updated</dt><dd>${esc(location?.updatedAt ? relativeTime(location.updatedAt) : '—')}</dd>
    </dl>
    ${addr ? `<div class="tiny" style="margin-top:8px;color:var(--text-2)">${esc(addr.shortLabel || addr.displayName || '')}</div>` : ''}
    <div class="popup-actions">
      <button class="btn btn-sm btn-outline" type="button" data-action="focus-member" data-member="${esc(member.id)}">${icon('crosshair')} Focus</button>
      ${!member.isSelf ? `<button class="btn btn-sm btn-ghost" type="button" data-action="member-details" data-member="${esc(member.id)}">${icon('info')} Details</button>` : ''}
    </div>
  </div>`;
}

/* ---------------------------------------------------------- card element */
function buildCard() {
  const el = document.createElement('div');
  el.className = 'map-card';
  el.id = 'map-card';
  el.innerHTML = `
    <div class="map-toolbar">
      <div class="segmented" role="tablist" aria-label="Map mode">
        <button type="button" role="tab" data-map-mode="street" aria-selected="true" class="active">${icon('map')} Street</button>
        <button type="button" role="tab" data-map-mode="satellite" aria-selected="false">${icon('satellite')} Satellite</button>
        <button type="button" role="tab" data-map-mode="3d" aria-selected="false">${icon('building')} 3D</button>
      </div>
      <button class="btn btn-sm btn-ghost" type="button" data-action="map-center" title="Center on my location">${icon('crosshair')} Center</button>
      <button class="btn btn-sm btn-ghost" type="button" data-action="map-fit" title="Fit all family members">${icon('maximize')} Fit family</button>
      <button class="btn btn-sm btn-ghost tooltip" type="button" data-action="map-fullscreen" data-tip="Fullscreen">${icon('maximize')}</button>
    </div>
    <div class="map-shell" id="map-shell">
      <div id="route-panel-host" class="route-panel-host" hidden></div>
      <div class="map-loading" id="map-loading"><div class="spinner"></div> Loading map…</div>
      <div id="map"></div>
      <div id="map-3d" hidden></div>
      <div class="map-overlay top-left">
        <div class="map-status-pill" id="map-status">${icon('compass')} <span>Preparing…</span></div>
      </div>
      <div class="map-overlay bottom-left">
        <div class="map-legend">
          <span><span class="legend-dot" style="background:#22c55e"></span>You</span>
          <span><span class="legend-dot" style="background:#3b82f6"></span>Member</span>
          <span><span class="legend-dot" style="background:#8b5cf6"></span>Host</span>
          <span class="legend-sep" aria-hidden="true"></span>
          <span><span class="legend-dot" style="background:var(--trail)"></span>24h path</span>
          <span><span class="legend-dot" style="background:#e4dfa8"></span>Campus</span>
          <span><span class="legend-dot" style="background:#f3dcc9"></span>Shops</span>
        </div>
      </div>
    </div>`;
  el.querySelectorAll('[data-map-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const mode = btn.getAttribute('data-map-mode');
      el.querySelectorAll('[data-map-mode]').forEach((b) => {
        b.classList.toggle('active', b === btn);
        b.setAttribute('aria-selected', String(b === btn));
      });
      setMapMode(mode);
    });
  });
  return el;
}

/**
 * Attach the map card to a slot in the active view.
 * The card element (and therefore both map instances) is reused, never recreated.
 */
export function attachMap(slot) {
  if (!mapCardEl) mapCardEl = buildCard();
  const target = typeof slot === 'string' ? document.querySelector(slot) : slot;
  if (!target) return;
  if (mapCardEl.parentElement !== target) target.appendChild(mapCardEl);
  const isMini = target.dataset.mini === 'true';
  const shell = mapCardEl.querySelector('#map-shell');
  shell.classList.toggle('map-mini', isMini);
  mapCardEl.querySelectorAll('[data-map-mode]').forEach((b) => {
    b.classList.toggle('active', b.getAttribute('data-map-mode') === currentMode);
    b.setAttribute('aria-selected', String(b.getAttribute('data-map-mode') === currentMode));
  });
  requestAnimationFrame(() => {
    leafletMap?.invalidateSize();
    maplibreMap?.resize();
  });
  watchMapSize(shell);
  ensureMode(currentMode);
}

/**
 * Keep the map canvases matching their container.
 *
 * The card is moved between the overview and the live map, and the live map sizes
 * itself from the viewport with a `calc()` height. Leaflet measures its container
 * once at construction, so if that measurement happens before the CSS height has
 * settled — which it does on the map view, where the `:has()` rule applies after
 * the card is already in the DOM — the map renders tiles for the wrong size and
 * leaves a blank band until something forces a redraw (a window resize, or
 * switching modes).
 *
 * A ResizeObserver makes that impossible: whenever the shell's box changes, both
 * engines are re-measured. It is created once and reused, since the card element
 * itself is never recreated.
 */
let mapResizeObserver = null;
function watchMapSize(shell) {
  if (!shell || typeof ResizeObserver === 'undefined') return;
  if (!mapResizeObserver) {
    let frame = 0;
    mapResizeObserver = new ResizeObserver(() => {
      // Coalesce to one redraw per frame: the observer fires for every layout
      // pass, and Leaflet's invalidateSize is not free.
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        leafletMap?.invalidateSize({ animate: false });
        maplibreMap?.resize();
      });
    });
  }
  mapResizeObserver.disconnect();
  mapResizeObserver.observe(shell);
}

/* ------------------------------------------------------------- leaflet */
function ensureLeaflet() {
  if (leafletMap) return Promise.resolve(leafletMap);
  const container = document.getElementById('map');
  if (!container) return Promise.reject(new Error('Map container not ready.'));
  if (!window.L) return Promise.reject(new Error('Leaflet could not be loaded.'));

  const cfg = mapsConfig();
  const [lat, lng] = centerFromData();
  leafletMap = window.L.map(container, {
    center: [lat, lng],
    zoom: cfg.defaultZoom || 13,
    zoomControl: false,
    attributionControl: true,
    preferCanvas: true,
  });
  window.L.control.zoom({ position: 'bottomright' }).addTo(leafletMap);

  // Tiles are plain <img> loads. `crossOrigin` is deliberately NOT set: it turns
  // every tile into a CORS request, and a tile host that omits
  // `Access-Control-Allow-Origin` (OpenStreetMap does on some responses) then fails
  // every single tile — a blank map with only a console error to show for it.
  // It is only needed to read pixels back out of a canvas, which this app never
  // does. Set TILE_CROSSORIGIN=anonymous in the config if you ever add that.
  tileLayers.street = window.L.tileLayer(cfg.street.url, {
    attribution: cfg.street.attribution,
    maxZoom: cfg.street.maxZoom || 19,
  });
  if (cfg.satellite?.url) {
    tileLayers.satellite = window.L.tileLayer(cfg.satellite.url, {
      attribution: cfg.satellite.attribution || '',
      maxZoom: cfg.satellite.maxZoom || 19,
    });
  }
  tileLayers.street.addTo(leafletMap);
  leafletMap.on('click', () => { if (typeof mapClickHandler === 'function') mapClickHandler(); });
  return Promise.resolve(leafletMap);
}

function showLeafletLayer(mode) {
  if (!leafletMap) return;
  const wanted = mode === 'satellite' ? 'satellite' : 'street';
  for (const [name, layer] of Object.entries(tileLayers)) {
    if (name === wanted) { if (!leafletMap.hasLayer(layer)) layer.addTo(leafletMap); }
    else if (leafletMap.hasLayer(layer)) leafletMap.removeLayer(layer);
  }
}

function renderLeafletMarkers() {
  if (!leafletMap) return;
  const L = window.L;
  const visible = visibleMembers();
  const seen = new Set();
  for (const member of visible) {
    const loc = member.location;
    if (!loc) continue;
    seen.add(member.id);
    const latlng = [loc.latitude, loc.longitude];
    let entry = memberMarkers.leaflet.get(member.id);
    if (!entry) {
      const marker = L.marker(latlng, {
        icon: L.divIcon({ className: 'fc-marker-wrap', html: markerHtml(member, loc), iconSize: [34, 34], iconAnchor: [17, 34], popupAnchor: [0, -30] }),
        keyboard: true,
        title: member.name,
        riseOnHover: true,
      });
      marker.bindPopup(popupHtml(member, loc), { maxWidth: 280, className: 'fc-popup' });
      marker.on('click', () => {
        if (onMemberClick) onMemberClick(member.id);
        marker.setPopupContent(popupHtml(member, loc));
        marker.openPopup();
      });
      marker.addTo(leafletMap);
      const circle = L.circle(latlng, {
        radius: Math.max(loc.accuracy || 25, 8),
        color: COLORS[markerKind(member)], weight: 1, opacity: 0.45,
        fillColor: COLORS[markerKind(member)], fillOpacity: 0.08, interactive: false,
      }).addTo(leafletMap);
      entry = { marker, circle, last: latlng };
      memberMarkers.leaflet.set(member.id, entry);
    } else {
      if (entry.last[0] !== latlng[0] || entry.last[1] !== latlng[1]) {
        animateLeafletMarker(entry.marker, latlng);
        entry.last = latlng;
      }
      entry.marker.setIcon(L.divIcon({ className: 'fc-marker-wrap', html: markerHtml(member, loc), iconSize: [34, 34], iconAnchor: [17, 34], popupAnchor: [0, -30] }));
      entry.circle.setLatLng(latlng).setRadius(Math.max(loc.accuracy || 25, 8));
      if (entry.marker.isPopupOpen?.()) entry.marker.setPopupContent(popupHtml(member, loc));
    }
  }
  for (const [id, entry] of memberMarkers.leaflet) {
    if (!seen.has(id)) {
      try { entry.marker.remove(); entry.circle.remove(); } catch { /* ignore */ }
      memberMarkers.leaflet.delete(id);
    }
  }
}

function animateLeafletMarker(marker, target) {
  const start = marker.getLatLng();
  const frames = 80;
  let frame = 0;
  const step = () => {
    frame += 1;
    const t = Math.min(frame / frames, 1);
    const ease = t < 0.5 ? 2 * t * t : 1 - ((-2 * t + 2) ** 2) / 2;
    marker.setLatLng([start.lat + (target[0] - start.lat) * ease, start.lng + (target[1] - start.lng) * ease]);
    if (frame < frames) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function fitLeaflet() {
  if (!leafletMap || !window.L) return;
  const pts = visibleMembers().map((m) => [m.location.latitude, m.location.longitude]);
  if (state.geo.position) pts.push([state.geo.position.latitude, state.geo.position.longitude]);
  if (!pts.length) return;
  if (pts.length === 1) return leafletMap.flyTo(pts[0], 16, { duration: 0.8 });
  return leafletMap.fitBounds(window.L.latLngBounds(pts).pad(0.25), { animate: true, maxZoom: 16 });
}

/* -------------------------------------------------------------- maplibre */
async function ensureMapLibre() {
  if (maplibreMap) return maplibreMap;
  const container = document.getElementById('map-3d');
  if (!container) throw new Error('3D map container not ready.');
  if (!window.maplibregl) throw new Error('MapLibre GL could not be loaded.');

  const cfg = mapsConfig();
  const [lat, lng] = centerFromData();
  maplibreMap = new window.maplibregl.Map({
    container,
    style: cfg.maplibre.styleUrl,
    center: [lng, lat],
    zoom: 16,
    pitch: 55,
    bearing: -18,
    maxPitch: 85,
    antialias: true,
    attributionControl: false,
  });
  maplibreMap.addControl(new window.maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
  maplibreMap.addControl(new window.maplibregl.ScaleControl({ maxWidth: 90, unit: 'metric' }), 'bottom-left');
  maplibreMap.addControl(new window.maplibregl.AttributionControl({ compact: true }));

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('3D tiles took too long to load.')), 20000);
    maplibreMap.once('load', () => { clearTimeout(timer); resolve(); });
    maplibreMap.once('error', (e) => {
      if (e?.error?.message?.includes('style')) { clearTimeout(timer); reject(new Error('The 3D style could not be downloaded.')); }
    });
  });

  add3dBuildings();
  return maplibreMap;
}

/**
 * Creates real 3D building extrusions from the vector style's building data,
 * then installs the detail layers (paths, service lanes, campus ground,
 * categorised buildings, POIs, path names).
 *
 * The detail set is what makes a campus legible: at the 3D view's default zoom
 * of 16 the stock style draws no footpaths at all, so the walkway between two
 * buildings — the thing this view exists to show — is simply absent. See
 * map-detail.js.
 */
function add3dBuildings() {
  if (!maplibreMap) return;
  const style = maplibreMap.getStyle();
  const layers = style.layers || [];
  const building = layers.find((l) => l.id.includes('building') && l.type === 'fill');
  if (building && !maplibreMap.getLayer('3d-buildings')) {
    try {
      maplibreMap.addLayer(styleExtrusion({
        id: '3d-buildings',
        source: building.source,
        'source-layer': building['source-layer'] || 'building',
        type: 'fill-extrusion',
        minzoom: 13.5,
      }), building.id);
    } catch (err) {
      console.warn('[maps] 3D buildings unavailable:', err.message);
    }
    // Hide every flat building fill, not just the one picked above: the detail
    // layers add their own textured fills underneath and a leftover flat layer
    // would paint over them.
    for (const l of layers) {
      if (l.type === 'fill' && l['source-layer'] === 'building' && !l.id.startsWith('detail-')) {
        try { maplibreMap.setLayoutProperty(l.id, 'visibility', 'none'); } catch { /* ignore */ }
      }
    }
  } else if (!building) {
    toastWarn('This 3D style has no building data. Try the default OpenFreeMap style.');
  }

  // Detail layers. Wrapped because a custom style can be missing the data and
  // must not take the whole map down with it.
  try {
    addMapDetail(maplibreMap);
  } catch (err) {
    console.warn('[maps] detail layers unavailable:', err.message);
  }

  try {
    maplibreMap.setSky({
      'sky-color': '#0a1428', 'sky-horizon-blend': 0.6,
      'horizon-color': '#16233d', 'horizon-fog-blend': 0.5,
      'fog-color': '#0a1220', 'fog-ground-blend': 0.3,
    });
  } catch { /* style spec v7 has no sky */ }
}

function renderMapLibreMarkers() {
  if (!maplibreMap) return;
  const visible = visibleMembers();
  const seen = new Set();
  for (const member of visible) {
    const loc = member.location;
    if (!loc) continue;
    seen.add(member.id);
    let entry = memberMarkers.maplibre.get(member.id);
    if (!entry) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'fc-3d-marker';
      el.style.cssText = 'background:none;border:0;padding:0;cursor:pointer';
      el.innerHTML = markerHtml(member, loc);
      el.title = member.name;
      el.addEventListener('click', () => {
        new window.maplibregl.Popup({ offset: 28, maxWidth: 290, closeButton: true })
          .setLngLat([loc.longitude, loc.latitude])
          .setHTML(popupHtml(member, loc))
          .addTo(maplibreMap);
        if (onMemberClick) onMemberClick(member.id);
      });
      const marker = new window.maplibregl.Marker({ element: el, anchor: 'bottom' })
        .setLngLat([loc.longitude, loc.latitude])
        .addTo(maplibreMap);
      memberMarkers.maplibre.set(member.id, { marker, element: el });
    } else {
      entry.marker.setLngLat([loc.longitude, loc.latitude]);
      entry.element.innerHTML = markerHtml(member, loc);
    }
  }
  for (const [id, entry] of memberMarkers.maplibre) {
    if (!seen.has(id)) { try { entry.marker.remove(); } catch { /* ignore */ } memberMarkers.maplibre.delete(id); }
  }
}

function fitMapLibre() {
  if (!maplibreMap) return;
  const pts = visibleMembers().map((m) => [m.location.longitude, m.location.latitude]);
  if (state.geo.position) pts.push([state.geo.position.longitude, state.geo.position.latitude]);
  if (!pts.length) return;
  if (pts.length === 1) {
    maplibreMap.flyTo({ center: pts[0], zoom: 17, pitch: 60, duration: 900, essential: true });
    return;
  }
  const bounds = pts.reduce((b, p) => b.extend(p), new window.maplibregl.LngLatBounds(pts[0], pts[0]));
  maplibreMap.fitBounds(bounds, { padding: 70, maxZoom: 17.5, pitch: 55, duration: 900 });
}

/* ---------------------------------------------------------------- routing */
function ensureMode(mode) {
  const loadingEl = document.getElementById('map-loading');
  const leafletEl = document.getElementById('map');
  const mlEl = document.getElementById('map-3d');
  if (!leafletEl || !mlEl) return;

  if (mode === '3d') {
    leafletEl.hidden = true;
    mlEl.hidden = false;
    ensureMapLibre()
      .then(() => {
        maplibreMap.resize();
        renderMapLibreMarkers();
        if (routeRedraw) redrawRoute(routeRedraw);
        if (loadingEl) loadingEl.hidden = true;
      })
      .catch((err) => {
        console.warn('[maps]', err);
        mlEl.hidden = true;
        leafletEl.hidden = false;
        ensureLeaflet().then(() => { showLeafletLayer('street'); renderLeafletMarkers(); }).catch(() => {});
        if (loadingEl) {
          loadingEl.hidden = false;
          loadingEl.innerHTML = `<div class="empty"><span class="empty-icon">${icon('alert-triangle', 'icon-lg')}</span><h3>3D map unavailable</h3><p>${esc(err.message)} Street and satellite modes still work.</p></div>`;
          setTimeout(() => { loadingEl.hidden = true; }, 4500);
        }
        toastWarn('3D map could not load. Showing the street map instead.');
        if (mapCardEl) {
          mapCardEl.querySelectorAll('[data-map-mode]').forEach((b) => {
            const active = b.getAttribute('data-map-mode') === 'street';
            b.classList.toggle('active', active);
            b.setAttribute('aria-selected', String(active));
          });
        }
        currentMode = 'street';
      });
  } else {
    mlEl.hidden = true;
    leafletEl.hidden = false;
    ensureLeaflet()
      .then(() => {
        showLeafletLayer(mode);
        leafletMap.invalidateSize();
        renderLeafletMarkers();
        if (routeRedraw) redrawRoute(routeRedraw);
        if (loadingEl) loadingEl.hidden = true;
      })
      .catch((err) => {
        console.warn('[maps]', err);
        if (loadingEl) {
          loadingEl.hidden = false;
          loadingEl.innerHTML = `<div class="empty"><span class="empty-icon">${icon('alert-triangle', 'icon-lg')}</span><h3>Map unavailable</h3><p>${esc(err.message)}</p></div>`;
        }
      });
  }
}

export function setMapMode(mode) {
  if (!['street', 'satellite', '3d'].includes(mode)) return;
  currentMode = mode;
  state.mapMode = mode;
  ensureMode(mode);
  updateMapStatus();
}

export function mountMap({ mini = false } = {}) {
  const slot = document.getElementById(mini ? 'overview-map-slot' : 'map-view-slot');
  if (!slot) return;
  slot.dataset.mini = String(mini);
  attachMap(slot);
  updateMapStatus();
}

export function updateMapData({ fit = false } = {}) {
  if (currentMode === '3d') { renderMapLibreMarkers(); if (fit) fitMapLibre(); }
  else if (leafletMap) { renderLeafletMarkers(); if (fit) fitLeaflet(); }
  updateMapStatus();
}

export function updateMapStatus() {
  const el = document.getElementById('map-status');
  if (!el) return;
  const pos = state.geo.position;
  const visible = visibleMembers();
  const others = visible.filter((m) => !m.isSelf).length;
  let text;
  if (pos && state.sharing) text = `${formatAccuracy(pos.accuracy)} · sharing live`;
  else if (pos) text = `${formatAccuracy(pos.accuracy)} · sharing paused`;
  else if (others) text = `${others} family marker${others === 1 ? '' : 's'} visible`;
  else text = state.familyState?.family ? 'No shared locations yet' : 'Join a family to see locations';
  el.innerHTML = `${icon('compass')} <span>${esc(text)}</span>`;
}

export function centerOnMe() {
  const pos = state.geo.position || myLocation();
  if (!pos) return false;
  if (currentMode === '3d' && maplibreMap) {
    maplibreMap.flyTo({ center: [pos.longitude, pos.latitude], zoom: 17, pitch: 60, duration: 900, essential: true });
    return true;
  }
  if (leafletMap) {
    leafletMap.flyTo([pos.latitude, pos.longitude], 16, { duration: 0.9 });
    return true;
  }
  return false;
}

export function focusMember(memberId) {
  const loc = state.locations.get(memberId);
  if (!loc) return false;
  if (currentMode === '3d' && maplibreMap) {
    maplibreMap.flyTo({ center: [loc.longitude, loc.latitude], zoom: 17.5, pitch: 62, bearing: 20, duration: 1000, essential: true });
    const entry = memberMarkers.maplibre.get(memberId);
    if (entry?.element) entry.element.click();
    return true;
  }
  if (leafletMap) {
    leafletMap.flyTo([loc.latitude, loc.longitude], 17, { duration: 0.9 });
    const entry = memberMarkers.leaflet.get(memberId);
    if (entry?.marker) entry.marker.openPopup();
    return true;
  }
  return false;
}

export function fitToFamily() {
  if (currentMode === '3d') fitMapLibre();
  else fitLeaflet();
}

/* ------------------------------------------------------------------ routes */
/**
 * Draw a route on whichever engine is currently visible.
 *
 * Kept in maps.js rather than in route-ui.js because only this module knows
 * which map instance is live — the route panel has no business reaching for
 * Leaflet or MapLibre internals.
 */
export function drawRoute(route) {
  clearDrawnRoute();
  routeRedraw = route || null;
  if (!route) return false;
  if (currentMode === '3d') {
    if (!maplibreMap) return false;
    drawnRoute.maplibre = drawMapLibreRoute(maplibreMap, route);
    return drawnRoute.maplibre;
  }
  if (!leafletMap || !window.L) return false;
  drawnRoute.leaflet = drawLeafletRoute(window.L, leafletMap, route);
  return Boolean(drawnRoute.leaflet);
}

/* --------------------------------------------------------------- trail */

/**
 * Draw a member's last 24 hours.
 *
 * Deliberately a separate layer from the route, with its own colour and weight,
 * because the two answer different questions and can be on screen together:
 * the route is where you are going, the trail is where someone has been.
 *
 * The line is drawn faint before the markers. A trail that is too confident
 * reads as a surveyed path; this one is a set of GPS fixes 8 seconds apart,
 * sometimes hundreds of metres apart, and it should look like a hint.
 */
/**
 * The trail colour, read from the active theme.
 *
 * The line is drawn by Leaflet/MapLibre as SVG, not CSS, so it cannot inherit a
 * custom property. Reading it from the document keeps the drawn path and the
 * panel's dot the same colour in every theme — a hard-coded hex here would be
 * the one element that ignored the theme.
 */
function trailColor() {
  try {
    const v = getComputedStyle(document.documentElement).getPropertyValue('--trail').trim();
    if (v) return v;
  } catch { /* server-side render or very old browser */ }
  return '#c99ae0';
}

export function drawTrail(trail) {
  clearDrawnTrail();
  if (!trail || !Array.isArray(trail.points) || trail.points.length === 0) return false;
  const latlngs = trail.points.map((p) => [p.latitude, p.longitude]);

  if (currentMode === '3d') {
    if (!maplibreMap) return false;
    drawnTrail.maplibre = drawMapLibreTrail(maplibreMap, latlngs);
    return drawnTrail.maplibre;
  }
  if (!leafletMap || !window.L) return false;
  const L = window.L;
  const group = L.layerGroup();
  const color = trailColor();

  if (latlngs.length > 1) {
    L.polyline(latlngs, {
      color, weight: 3, opacity: 0.55, lineJoin: 'round', lineCap: 'round',
    }).addTo(group);
  }
  // Start and end are the two facts worth reading at a glance.
  const [first, last] = [latlngs[0], latlngs[latlngs.length - 1]];
  L.circleMarker(first, {
    radius: 5, color, weight: 2, fillColor: '#0b0b0f', fillOpacity: 1,
  }).bindTooltip('Start of the last 24 hours').addTo(group);
  L.circleMarker(last, {
    radius: 6, color, weight: 2, fillColor: color, fillOpacity: 0.9,
  }).bindTooltip('Most recent point').addTo(group);

  group.addTo(leafletMap);
  drawnTrail.leaflet = group;
  return true;
}

export function clearDrawnTrail() {
  if (leafletMap && drawnTrail.leaflet) {
    try { leafletMap.removeLayer(drawnTrail.leaflet); } catch { /* already gone */ }
  }
  if (maplibreMap && drawnTrail.maplibre) {
    try {
      if (maplibreMap.getLayer('fc-trail-line')) maplibreMap.removeLayer('fc-trail-line');
      if (maplibreMap.getSource('fc-trail')) maplibreMap.removeSource('fc-trail');
    } catch { /* style reloaded */ }
  }
  drawnTrail = { leaflet: null, maplibre: false };
}

function drawMapLibreTrail(map, latlngs) {
  const coords = latlngs.map(([lat, lng]) => [lng, lat]);
  const geojson = coords.length > 1
    ? { type: 'Feature', geometry: { type: 'LineString', coordinates: coords } }
    : { type: 'Feature', geometry: { type: 'Point', coordinates: coords[0] } };
  if (map.getSource('fc-trail')) {
    map.getSource('fc-trail').setData(geojson);
    return true;
  }
  map.addSource('fc-trail', { type: 'geojson', data: geojson });
  map.addLayer({
    id: 'fc-trail-line',
    type: 'line',
    source: 'fc-trail',
    paint: { 'line-color': trailColor(), 'line-width': 3, 'line-opacity': 0.55 },
  });
  return true;
}

export function clearDrawnRoute() {
  routeRedraw = null;
  if (leafletMap) clearLeafletRoute(leafletMap, drawnRoute.leaflet);
  if (maplibreMap) clearMapLibreRoute(maplibreMap);
  drawnRoute = { leaflet: null, maplibre: false };
}

/**
 * Re-draw the active route after a mode switch.
 *
 * Without this, switching Street → 3D leaves the route behind on a map that is
 * now hidden, and the user is looking at a summary panel for a line they cannot
 * see.
 */
export function redrawRoute(route) {
  if (!route) return;
  drawRoute(route);
}

export function setOnMemberClick(fn) { onMemberClick = fn; }
export function setOnMapClick(fn) { mapClickHandler = fn; }
export function isMounted() { return Boolean(leafletMap || maplibreMap); }
export function currentMapMode() { return currentMode; }
export function destroyMap() {
  try { leafletMap?.remove(); } catch { /* ignore */ }
  try { maplibreMap?.remove(); } catch { /* ignore */ }
  leafletMap = null; maplibreMap = null;
  tileLayers = {};
  memberMarkers = { leaflet: new Map(), maplibre: new Map() };
  mapCardEl?.remove();
  mapCardEl = null;
  resizeObserver?.disconnect();
}
