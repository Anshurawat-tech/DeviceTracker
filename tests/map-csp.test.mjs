/**
 * CSP ↔ map configuration contract.
 *
 * These tests exist because of a real bug: the policy listed
 * `https://*.tile.openstreetmap.org` while the app requested tiles from the bare
 * apex `https://tile.openstreetmap.org`. CSP's `*.host` matches subdomains only,
 * so every street tile was blocked and the map stayed blank while the rest of the
 * app worked normally.
 *
 * The invariant: every host the browser is actually told to load map resources
 * from must be permitted by img-src (raster tiles) and connect-src (styles,
 * vector tiles, glyphs, geocoding).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cspHostFromUrl, mapCspHosts, config } from '../server/config.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ------------------------------------------------------------ unit: hosts */

test('cspHostFromUrl keeps the apex host of a plain tile template', () => {
  assert.equal(
    cspHostFromUrl('https://tile.openstreetmap.org/{z}/{x}/{y}.png'),
    'https://tile.openstreetmap.org',
  );
});

test('cspHostFromUrl turns a {s} subdomain placeholder into a wildcard', () => {
  assert.equal(
    cspHostFromUrl('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png'),
    'https://*.tile.openstreetmap.org',
  );
});

test('cspHostFromUrl ignores non-http schemes and junk', () => {
  assert.equal(cspHostFromUrl('data:image/png;base64,AAAA'), null);
  assert.equal(cspHostFromUrl('not a url'), null);
  assert.equal(cspHostFromUrl(''), null);
  assert.equal(cspHostFromUrl(undefined), null);
});

test('cspHostFromUrl handles query strings and ports', () => {
  assert.equal(
    cspHostFromUrl('https://api.maptiler.com/maps/streets-v2/style.json?key=secret'),
    'https://api.maptiler.com',
  );
  assert.equal(cspHostFromUrl('http://127.0.0.1:8081/tiles/{z}/{x}/{y}.png'), 'http://127.0.0.1:8081');
});

/* --------------------------------------------------- the actual regression */

/** Parse the hosts out of a CSP directive, expanding nothing — we compare literally. */
function directiveSources(policy, directive) {
  const part = policy.split(';').map((d) => d.trim()).find((d) => d.startsWith(`${directive} `));
  return part ? part.slice(directive.length).trim().split(/\s+/) : [];
}

/**
 * Does a CSP source expression permit this concrete URL?
 * Implements the two rules that matter here: exact origin match, and
 * `*.host` matching subdomains only (never the apex).
 */
function permits(source, url) {
  if (source === '*') return true;
  const u = new URL(url);
  const authority = `${u.protocol}//${u.host}`;
  if (source === authority) return true;
  const wildcard = source.match(/^(https?):\/\/\*\.(.+)$/);
  if (wildcard) {
    if (wildcard[1] !== u.protocol.replace(':', '')) return false;
    // Wildcard covers strictly-deeper subdomains, not the apex itself.
    return u.hostname.endsWith(`.${wildcard[2]}`) && u.hostname !== wildcard[2];
  }
  return false;
}

test('map tile and style hosts are all permitted by the CSP', () => {
  // Mirror what security.js builds, from the same helpers it uses.
  const sources = [...new Set([...mapCspHosts(),
    'https://*.maptiler.com',
    'https://*.basemaps.cartocdn.com',
    'https://*.arcgisonline.com',
    'https://*.tile.openstreetmap.org',
    'https://tile.openstreetmap.org',
  ])];

  const urls = {
    'default street tile': config.maps.streetTileUrl.replace('{z}', '13').replace('{x}', '4746').replace('{y}', '2893'),
    'default satellite tile': config.maps.satelliteTileUrl.replace('{z}', '13').replace('{x}', '4746').replace('{y}', '2893'),
    '3D style': config.maps.maplibreStyleUrl,
    geocoder: `${config.geocode.nominatimUrl.replace(/\/$/, '')}/reverse?format=jsonv2&lat=30&lon=78`,
  };

  for (const [label, url] of Object.entries(urls)) {
    const concrete = url.replace('{s}', 'a');
    const ok = sources.some((s) => permits(s, concrete));
    assert.ok(ok, `${label} (${concrete}) is not permitted by any CSP source: ${sources.join(' ')}`);
  }
});

test('the apex OSM host is permitted, not just its subdomains', () => {
  // The exact bug: a policy containing only `https://*.tile.openstreetmap.org`
  // does not permit `https://tile.openstreetmap.org`.
  const subdomainOnly = ['https://*.tile.openstreetmap.org'];
  const tile = 'https://tile.openstreetmap.org/13/4746/2893.png';
  assert.equal(permits(subdomainOnly[0], tile), false, 'wildcard must not be treated as covering the apex');

  const sources = mapCspHosts();
  assert.ok(sources.includes('https://tile.openstreetmap.org'), 'apex OSM host missing from derived sources');
  assert.ok(sources.some((s) => permits(s, tile)), 'apex OSM tile still blocked');
});

/* ------------------------------------------------- tile loading behaviour */

test('raster tile layers do not force CORS', async () => {
  // `crossOrigin: true` makes every tile a CORS request. OSM omits
  // Access-Control-Allow-Origin on some responses, so this alone is enough to
  // leave the map permanently blank with only a console error. Nothing in this
  // app reads tile pixels back out of a canvas, so it must stay off.
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(path.join(ROOT, 'public/js/maps.js'), 'utf8');
  const tileLayerCalls = source.match(/L\.tileLayer\([\s\S]*?\}\);/g) || [];
  assert.ok(tileLayerCalls.length >= 2, 'expected street and satellite tile layers');
  for (const call of tileLayerCalls) {
    assert.doesNotMatch(call, /crossOrigin\s*:\s*true/, `a tile layer forces CORS:\n${call}`);
  }
});

test('the map uses the URLs from /api/config, not hardcoded hosts', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(path.join(ROOT, 'public/js/maps.js'), 'utf8');
  // The fallback inside mapsConfig() may name a default host; everything that
  // actually builds a layer must read from that resolved config object.
  assert.match(source, /cfg\.street\.url/, 'street layer does not use the configured URL');
  assert.match(source, /cfg\.satellite\?\.url/, 'satellite layer does not use the configured URL');
  assert.match(source, /cfg\.maplibre\.styleUrl/, '3D map does not use the configured style URL');
});

/* ------------------------------------------- end-to-end: the served header */

/** Boot the app on a random port in a child process and capture the CSP header. */
async function servedCsp(env = {}) {
  const port = 9000 + Math.floor(Math.random() * 900);
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), NODE_ENV: 'development', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d; });
  child.stderr.on('data', (d) => { output += d; });
  try {
    for (let i = 0; i < 60; i += 1) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (res.ok) break;
      } catch { /* not up yet */ }
    }
    const page = await fetch(`http://127.0.0.1:${port}/`);
    return { policy: page.headers.get('content-security-policy') || '', status: page.status };
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 100));
    if (!child.killed) child.kill('SIGKILL');
  }
}

test('the served page permits the configured street tiles', async () => {
  const { policy, status } = await servedCsp();
  assert.equal(status, 200);
  assert.ok(policy, 'no Content-Security-Policy header was served');

  const img = directiveSources(policy, 'img-src');
  assert.ok(img.length, 'img-src directive missing');
  assert.ok(
    img.some((s) => permits(s, 'https://tile.openstreetmap.org/13/4746/2893.png')),
    `street tiles blocked by served CSP img-src: ${img.join(' ')}`,
  );
  assert.ok(
    img.some((s) => permits(s, 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/13/2893/4746')),
    `satellite tiles blocked by served CSP img-src: ${img.join(' ')}`,
  );

  const connect = directiveSources(policy, 'connect-src');
  assert.ok(
    connect.some((s) => permits(s, 'https://tiles.openfreemap.org/styles/liberty')),
    `3D style blocked by served CSP connect-src: ${connect.join(' ')}`,
  );

  // Leaflet writes inline styles, and MapLibre spawns workers from blob URLs.
  assert.match(policy, /style-src[^;]*'unsafe-inline'/);
  assert.match(policy, /worker-src[^;]*blob:/);
});

test('every CSP source expression is syntactically valid', async () => {
  // A malformed token (e.g. `https//*.host`, missing the colon) is silently
  // ignored by the browser rather than erroring, so a typo in a generated policy
  // disables exactly the host it was meant to allow. Validate every token.
  const { policy } = await servedCsp();
  const keywords = new Set(["'self'", "'unsafe-inline'", "'unsafe-eval'", "'none'", 'data:', 'blob:', '*']);

  for (const directive of policy.split(';').map((d) => d.trim()).filter(Boolean)) {
    const [name, ...sources] = directive.split(/\s+/);
    for (const src of sources) {
      if (keywords.has(src)) continue;
      // Bare schemes are legal (`https:`).
      if (/^(https?|wss?|ws):$/.test(src)) continue;
      assert.match(
        src,
        /^(https?|wss?|ws):\/\/(\*\.)?[a-z0-9.-]+(:\d+)?$/i,
        `${name} has a malformed source "${src}" — browsers silently drop these`,
      );
    }
  }
});

test('no CSP source is a duplicated or malformed authority', async () => {
  const { policy } = await servedCsp();
  const img = directiveSources(policy, 'img-src');
  const keywords = new Set(["'self'", "'unsafe-inline'", "'none'", 'data:', 'blob:']);
  for (const src of img) {
    if (keywords.has(src)) continue;
    // Exactly one scheme prefix, and it must be followed by `://`.
    const schemes = src.match(/(https?|wss?|ws):/gi) || [];
    assert.equal(schemes.length, 1, `expected exactly one scheme in "${src}"`);
    assert.ok(src.startsWith(`${schemes[0]}//`), `scheme in "${src}" is not followed by //`);
    assert.doesNotMatch(src, /\.\*/, `wildcard in the wrong position in "${src}"`);
  }
});

test('a custom MAP_TILE_URL is reflected in the served policy', async () => {
  const { policy } = await servedCsp({ MAP_TILE_URL: 'https://tiles.internal.example/{z}/{x}/{y}.png' });
  const img = directiveSources(policy, 'img-src');
  assert.ok(
    img.some((s) => permits(s, 'https://tiles.internal.example/1/2/3.png')),
    `custom tile host blocked: ${img.join(' ')}`,
  );
});
