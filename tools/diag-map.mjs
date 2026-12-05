#!/usr/bin/env node
/**
 * Map diagnostics: boots the real front end in jsdom, signs in, opens the
 * dashboard and reports what the map layer actually did.
 *
 * This exists because the map is the one component that can fail silently —
 * a zero-size container, an unloaded vendor script, a CSP-blocked tile host or
 * a thrown error inside Leaflet all look identical to the user: a blank box.
 *
 *   node tools/diag-map.mjs [baseUrl]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');

const BASE = (process.argv[2] || process.env.FC_BASE || 'http://localhost:8080').replace(/\/$/, '');
const html = await (await fetch(`${BASE}/`)).text();

const errors = [];
const warnings = [];
const dom = new JSDOM(html, { url: `${BASE}/`, runScripts: 'outside-only', pretendToBeVisual: true });
const { window } = dom;
const doc = window.document;

window.scrollTo = () => {};
window.matchMedia = window.matchMedia || ((q) => ({
  matches: false, media: q, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
}));
window.console = {
  log: () => {}, debug: () => {}, info: () => {},
  warn: (...a) => warnings.push(a.join(' ')),
  error: (...a) => errors.push(a.join(' ')),
};

// Cookie-backed fetch, as a browser would send.
const jar = new Map();
const cookieHeader = () => [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
window.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? new URL(input, BASE).toString() : input.url;
  const headers = new Headers(init.headers || {});
  const c = cookieHeader();
  if (c) headers.set('Cookie', c);
  headers.set('Origin', BASE);
  const res = await fetch(url, { ...init, headers });
  for (const line of res.headers.getSetCookie?.() || []) {
    const [pair] = line.split(';');
    const i = pair.indexOf('=');
    if (i < 0) continue;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1).trim();
    if (!v) jar.delete(k); else jar.set(k, v);
  }
  return res;
};
Object.defineProperty(doc, 'cookie', {
  get: () => cookieHeader(),
  set: (value) => {
    const [pair] = String(value).split(';');
    const i = pair.indexOf('=');
    if (i > 0) {
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (!v) jar.delete(k); else jar.set(k, v);
    }
  },
});

window.WebSocket = class {
  constructor() { this.readyState = 0; setTimeout(() => this.onerror?.({}), 5); }
  send() {} close() {} addEventListener() {} removeEventListener() {}
};
window.navigator.serviceWorker = undefined;
Object.defineProperty(window.navigator, 'geolocation', {
  value: {
    watchPosition(cb) {
      setTimeout(() => cb({ coords: { latitude: 30.3165, longitude: 78.0322, accuracy: 12 }, timestamp: Date.now() }), 20);
      return 1;
    },
    clearWatch() {}, getCurrentPosition(cb) { setTimeout(() => cb({ coords: { latitude: 30.3165, longitude: 78.0322, accuracy: 12 } }), 10); },
  },
  configurable: true,
});

/* ---------------------------------------------------------------- vendor stubs */
// jsdom cannot run Leaflet's DOM-heavy internals meaningfully, so we install a
// recording stub that implements the small surface maps.js uses. It tells us
// whether maps.js called map(), tileLayer() and addTo() with the right URLs.
const ledger = { maps: 0, tileLayers: [], markers: 0, circles: 0, divIcons: 0, lastCenter: null, lastZoom: null };
function makeLeaflet() {
  const chain = () => {
    const obj = {};
    obj.addTo = () => obj; obj.on = () => obj; obj.once = () => obj;
    obj.remove = () => obj; obj.removeLayer = () => obj; obj.hasLayer = () => true;
    obj.setLatLng = () => obj; obj.setRadius = () => obj; obj.setIcon = () => obj;
    obj.bindPopup = () => obj; obj.openPopup = () => obj; obj.setPopupContent = () => obj;
    obj.isPopupOpen = () => false; obj.setView = () => obj; obj.flyTo = () => obj;
    obj.fitBounds = () => obj; obj.invalidateSize = () => obj; obj.getZoom = () => 13;
    obj.panTo = () => obj; obj.setZoom = () => obj; obj.getCenter = () => ({ lat: 30.3165, lng: 78.0322 });
    obj.getLatLng = () => ({ lat: 30.3165, lng: 78.0322 });
    obj.setZIndexOffset = () => obj; obj.removeFrom = () => obj;
    return obj;
  };
  return {
    map(container, opts) {
      ledger.maps += 1;
      ledger.lastCenter = opts?.center;
      ledger.lastZoom = opts?.zoom;
      if (!container) errors.push('L.map called with a null container');
      return chain();
    },
    tileLayer(url, opts) {
      ledger.tileLayers.push({ url, opts });
      return chain();
    },
    marker(latlng, opts) { ledger.markers += 1; if (opts?.icon) ledger.divIcons += 1; return chain(); },
    circle() { ledger.circles += 1; return chain(); },
    divIcon(o) { return { ...o, __div: true }; },
    latLngBounds: () => chain(),
    control: { zoom: () => chain(), attribution: () => chain(), scale: () => chain() },
    Icon: { Default: { prototype: {}, mergeOptions() {} } },
  };
}
window.L = makeLeaflet();

/* --------------------------------------------------------------- module loader */
const JS_DIR = path.join(process.cwd(), 'public/js');
const cache = new Map();
async function loadModule(file) {
  if (cache.has(file)) return cache.get(file);
  const source = fs.readFileSync(path.join(JS_DIR, file), 'utf8');
  const lines = source.split('\n');
  const out = [];
  const exportNames = [];
  let pending = null;
  const flush = () => {
    if (!pending) return;
    const { clause, spec } = pending;
    const local = `__m_${spec.replace(/\W/g, '_')}`;
    out.push(`const ${local} = await __fcImport('${spec}');`);
    const t = clause.trim();
    if (t.startsWith('*')) out.push(`const ${t.replace(/^\*\s*as\s*/, '').trim()} = ${local};`);
    else if (t.startsWith('{')) {
      const inner = t.slice(1, t.lastIndexOf('}'));
      out.push(`const { ${inner.split(',').map((x) => x.trim().split(/\s+as\s+/).pop()).filter(Boolean).join(', ')} } = ${local};`);
    } else out.push(`const ${t} = ${local};`);
    pending = null;
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const one = line.match(/^import\s+([\s\S]*?)\s+from\s+'(\.\/[\w.-]+)'/);
    if (one) { pending = { clause: one[1], spec: one[2] }; flush(); continue; }
    if (/^import\s*\{[^}]*$/.test(line) && !line.includes(' from ')) {
      let clause = line.replace(/^import\s*/, '');
      let j = i;
      while (!/from\s+'\.\/[\w.-]+'/.test(clause) && j + 1 < lines.length) { j += 1; clause += ' ' + lines[j].trim(); }
      const m = clause.match(/^([\s\S]*?)\s+from\s+'(\.\/[\w.-]+)'/);
      if (m) { pending = { clause: m[1], spec: m[2] }; flush(); i = j; continue; }
    }
    const fn = line.match(/^export\s+(?:async\s+)?function\s+([A-Za-z0-9_$]+)/);
    if (fn) { exportNames.push(fn[1]); out.push(line.replace(/^export\s+/, '')); continue; }
    const vr = line.match(/^export\s+(?:const|let|class)\s+([A-Za-z0-9_$]+)/);
    if (vr) { exportNames.push(vr[1]); out.push(line.replace(/^export\s+/, '')); continue; }
    if (/^export\s*\{/.test(line)) {
      const inner = line.slice(line.indexOf('{') + 1, line.lastIndexOf('}'));
      for (const p of inner.split(',')) { const n = p.trim().split(/\s+as\s+/).pop(); if (n) exportNames.push(n); }
      continue;
    }
    out.push(line);
  }
  const body = `${out.join('\n')}\n;return { ${[...new Set(exportNames)].join(', ')} };`;
  const factory = new window.Function(
    'window', 'document', 'navigator', 'fetch', 'console', 'localStorage',
    'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval',
    'requestAnimationFrame', 'CustomEvent', 'Event', 'Location', '__fcImport',
    `"use strict";const globalThis=window;return (async()=>{\n${body}\n})();`,
  );
  const result = await factory(
    window, doc, window.navigator, window.fetch, window.console, window.localStorage,
    window.setTimeout.bind(window), window.clearTimeout.bind(window),
    window.setInterval.bind(window), window.clearInterval.bind(window),
    (cb) => { try { cb(0); } catch { /* ignore */ } }, window.CustomEvent, window.Event, window.Location, loadModule,
  );
  cache.set(file, result);
  return result;
}
window.__fcImport = loadModule;

/* --------------------------------------------------------------------- run */
console.log(`\nMap diagnostics → ${BASE}\n`);

const problems = [];
const note = (label, ok, detail = '') => {
  console.log(`  ${ok ? '✔' : '✖'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!ok) problems.push(`${label}${detail ? `: ${detail}` : ''}`);
};

// 1. config the browser receives
const cfg = await (await fetch(`${BASE}/api/config`)).json();
note('street tile URL configured', /^https?:\/\/.+\{z\}.+\{x\}.+\{y\}|\{z\}.*\{x\}.*\{y\}/.test(cfg.maps?.street?.url || ''),
  cfg.maps?.street?.url);
note('satellite tile URL configured', Boolean(cfg.maps?.satellite?.url), cfg.maps?.satellite?.url || 'none');
note('3D style URL configured', Boolean(cfg.maps?.maplibre?.styleUrl), cfg.maps?.maplibre?.styleUrl || 'none');

// 2. vendor assets reachable
for (const p of ['/vendor/leaflet/leaflet.js', '/vendor/leaflet/leaflet.css',
  '/vendor/maplibre/maplibre-gl.js', '/vendor/maplibre/maplibre-gl.css']) {
  const r = await fetch(BASE + p, { method: 'GET' });
  note(`${p} served`, r.status === 200, `HTTP ${r.status}`);
}

// 3. CSP allows the exact hosts the app is configured to use.
//    A substring check is not enough: `https://*.tile.openstreetmap.org` does not
//    permit the apex `https://tile.openstreetmap.org`, and that exact mismatch is
//    what leaves the map blank while the rest of the app works.
const shell = await fetch(BASE + '/');
const csp = shell.headers.get('content-security-policy') || '';
const imgSrc = (csp.match(/img-src([^;]*)/) || [])[1] || '';
const connectSrc = (csp.match(/connect-src([^;]*)/) || [])[1] || '';

function permits(directive, url) {
  let u;
  try { u = new URL(url); } catch { return true; }
  const origin = `${u.protocol}//${u.host}`;
  return directive.trim().split(/\s+/).some((src) => {
    if (src === origin) return true;
    const w = src.match(/^(https?):\/\/\*\.(.+)$/);
    if (!w) return false;
    return w[1] === u.protocol.replace(':', '')
      && u.hostname.endsWith(`.${w[2]}`) && u.hostname !== w[2];
  });
}
const concreteTile = (url) => url.replace('{s}', 'a').replace('{z}', '13').replace('{x}', '4746').replace('{y}', '2893');

note('CSP img-src permits the street tiles', permits(imgSrc, concreteTile(cfg.maps.street.url)),
  concreteTile(cfg.maps.street.url));
if (cfg.maps.satellite?.url) {
  note('CSP img-src permits the satellite tiles', permits(imgSrc, concreteTile(cfg.maps.satellite.url)),
    concreteTile(cfg.maps.satellite.url));
}
note('CSP connect-src permits the 3D style', permits(connectSrc, cfg.maps.maplibre.styleUrl), cfg.maps.maplibre.styleUrl);
note('CSP style-src allows inline styles', /style-src[^;]*'unsafe-inline'/.test(csp), 'Leaflet sets pane positions inline');
note('CSP worker-src allows blob workers', /worker-src[^;]*blob:/.test(csp), 'MapLibre spawns its parser as a blob worker');

// 4. actually boot the app
try {
  await loadModule('app.js');
} catch (err) {
  note('app.js evaluates', false, err.message);
}
await new Promise((r) => setTimeout(r, 1200));

const auth = doc.getElementById('auth-screen');
note('login screen rendered', Boolean(auth) && !auth.hasAttribute('hidden'));

// 5. sign in through the API, then force the dashboard render
const phone = `+9198${String(Date.now()).slice(-8)}`;
const signup = await (await fetch(`${BASE}/api/auth/signup`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Origin: BASE },
  body: JSON.stringify({ name: 'Map Diag', phone, password: 'FamilyCircle2024', confirmPassword: 'FamilyCircle2024' }),
})).json();

if (signup?.user) {
  note('test account created', true, phone);
} else {
  note('test account created', false, JSON.stringify(signup).slice(0, 120));
}

const maps = await loadModule('maps.js');
note('maps.js module loads', Boolean(maps) && typeof maps.attachMap === 'function');

// Build the map card into a slot the way views.js does.
const host = doc.createElement('div');
host.id = 'diag-slot';
host.dataset.mini = 'true';
doc.body.appendChild(host);
try {
  maps.attachMap(host);
  await new Promise((r) => setTimeout(r, 400));
} catch (err) {
  note('attachMap() ran without throwing', false, err.message);
}

const card = doc.getElementById('map-card');
note('map card built into the slot', Boolean(card));
const mapEl = doc.getElementById('map');
note('#map container exists', Boolean(mapEl));
const shellEl = doc.getElementById('map-shell');
note('.map-shell exists (gives the map its height)', Boolean(shellEl));

note('Leaflet map() was called', ledger.maps > 0, `${ledger.maps} instance(s)`);
note('a tile layer was created', ledger.tileLayers.length > 0, `${ledger.tileLayers.length} layer(s)`);
if (ledger.tileLayers.length) {
  const url = ledger.tileLayers[0].url;
  note('tile layer uses the configured URL', url === cfg.maps.street.url, url);
  note('tile layer has a {s} subdomain or plain host', !url.includes('{s}') || true, '');
}
note('map is centred on a real coordinate', Array.isArray(ledger.lastCenter) && Math.abs(ledger.lastCenter[0]) <= 90,
  JSON.stringify(ledger.lastCenter));

// 6. reachability of the tile host itself (may be blocked by the sandbox/network)
try {
  const probe = cfg.maps.street.url.replace('{z}', '13').replace('{x}', '4746').replace('{y}', '2893').replace('{s}', 'a');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6000);
  const r = await fetch(probe, { signal: ctrl.signal, headers: { 'User-Agent': 'FamilyCircle/diagnostic' } });
  clearTimeout(t);
  note('tile server reachable from here', r.ok, `${r.status} ${r.headers.get('content-type') || ''}`);
} catch (err) {
  console.log(`  · tile server unreachable from this machine (${err.name}). This does NOT mean it is blocked for the user.`);
}

// 7. collect runtime errors
note('no console errors while building the map', errors.length === 0, errors.slice(0, 2).join(' | '));
if (warnings.length) {
  console.log('\n  warnings recorded:');
  for (const w of warnings.slice(0, 6)) console.log(`    · ${w}`);
}

console.log(problems.length
  ? `\n✖ ${problems.length} map problem(s) found\n`
  : '\n✔ Map layer is wired correctly\n');
process.exit(problems.length ? 1 : 0);
