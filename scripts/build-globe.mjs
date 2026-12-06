#!/usr/bin/env node
/**
 * Regenerate public/world-globe.svg — the globe inside the hero phone.
 *
 *   npm i --no-save world-atlas@2 mapshaper@0.6 d3-geo@3 topojson-client@3
 *   node scripts/build-globe.mjs
 *
 * The asset is committed, not built during deploy: it changes only when the
 * projection or the palette does, and the deploy build should stay offline.
 *
 * Why this exists rather than a hand-drawn shape: the hero claims to be a live
 * map, and a fake blob of continents undermines that on the screen where users
 * decide whether to trust the product. This is real Natural Earth 50m coastline,
 * simplified to ~1% of its original detail — at 210 CSS px wide the difference
 * is invisible, and the file drops from 1.1 MB to 21 KB.
 *
 * The projection is MERCATOR, cropped to the subcontinent and centred on 80E
 * 26N. An orthographic globe was tried first and abandoned: inside a 1:1.33
 * portrait frame the sphere's limb curves away and the bottom third of the
 * phone is necessarily empty ocean, which is exactly the "empty" look this
 * asset exists to fix. Mercator is also what every real map app draws, so the
 * globe reads as a map of a region rather than a decorative marble.
 *
 * Country borders come from a second Natural Earth layer, stroked in the sea
 * colour. Without them the landmass is one flat blob of magenta and stops
 * reading as a map at 200 CSS px — the borders are what carry the detail.
 *
 * Two traps, both of which produced a silently wrong globe:
 *
 *  1. topoJSON arcs are independent delta chains. Carrying the coordinate
 *     accumulator across arcs (instead of resetting per arc) smears most of the
 *     world into the wrong place.
 *  2. Ring winding. d3-geo wants clockwise exterior rings; Natural Earth ships
 *     RFC 7946 counter-clockwise, and mapshaper's simplify pass re-orients some
 *     rings on its own. Relying on whatever winding arrives rendered correctly
 *     at one simplification level and inside-out at another. Every ring is
 *     re-oriented here by its own signed area, so the input winding cannot
 *     matter.
 *
 * The output uses `var(--globe-sea, …)` for the ocean, `var(--globe-land, …)`
 * for land and the same sea token for the borders, so one asset serves
 * Midnight, Soft and Bloom.
 *
 * IMPORTANT: it must be INLINED into index.html, not referenced with <img>.
 * An <img> renders the SVG in its own document, where the page's custom
 * properties and `currentColor` do not exist — both would fall back to their
 * literal defaults (black land, pink sea) in every theme. That shipped once and
 * looked like a design choice rather than a bug.
 *
 * The view is portrait at 1000x2130 — the phone screen's own aspect (1:2.13),
 * not an approximation of it. The asset is drawn with
 * preserveAspectRatio="slice", so any mismatch crops the sides; matching the
 * screen means no crop, and the framing above is exactly what ships. The extra
 * height goes to the ocean south of India, which is where the hero's pins and
 * the readout card already sit.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { geoMercator, geoPath } from 'd3-geo';
import { feature } from 'topojson-client';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'public/world-globe.svg');
const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'globe-'));

/** Geographic centre of the view: the subcontinent, with the Arabian Sea below. */
const CENTRE = [80, 26];
const W = 1000;
const H = 2130;
/** Vertical placement of the centre: slightly above middle so the ocean below
 *  India gets the spare height rather than the Arctic. */
const CENTRE_Y = 0.34;
const SIMPLIFY = '3%';
/** Horizontal zoom, as a multiple of a full world width across the frame. */
const ZOOM = 13;

function main() {
  // 1. Natural Earth land from world-atlas.
  const tgz = path.join(TMP, 'world-atlas.tgz');
  execFileSync('npm', ['pack', '--silent', 'world-atlas@2.0.2'], { cwd: TMP, stdio: 'pipe' });
  const packed = fs.readdirSync(TMP).find((f) => f.endsWith('.tgz'));
  fs.renameSync(path.join(TMP, packed), tgz);
  execFileSync('tar', ['xzf', tgz, '-C', TMP]);
  // 2. Both layers: land for the fill, countries for the borders that make it
  // read as a map. keep-shapes stops small islands vanishing entirely.
  const layers = {};
  for (const name of ['land-50m', 'countries-50m']) {
    const simplified = path.join(TMP, `${name}.json`);
    execFileSync('npx', ['mapshaper', path.join(TMP, `package/${name}.json`),
      '-simplify', SIMPLIFY, 'keep-shapes', '-o', simplified], { cwd: TMP, stdio: 'pipe' });
    const topo = JSON.parse(fs.readFileSync(simplified, 'utf8'));
    const geo = feature(topo, topo.objects[Object.keys(topo.objects)[0]]);
    orientGeometry(geo);
    layers[name] = geo;
  }

  // Mercator, not orthographic: a sphere in a 1:1.33 frame necessarily ends in
  // empty ocean and that is the look this asset exists to fix. See the header.
  const proj = geoMercator()
    .center(CENTRE)
    .scale(W / (2 * Math.PI) * ZOOM)
    .translate([W / 2, H * CENTRE_Y]);
  const toPath = geoPath(proj);

  const landD = roundPath(toPath(layers['land-50m']));
  const borderD = roundPath(toPath(layers['countries-50m']));

  // No graticule. The hero phone puts its own street grid over this asset, and
  // two grids at different angles turn into moire at 200 CSS px. The borders
  // carry the "this is a real place" job instead.
  const r = 40;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMid slice" aria-hidden="true" focusable="false">
  <defs>
    <clipPath id="globe-clip"><rect width="${W}" height="${H}" rx="${r}"/></clipPath>
    <radialGradient id="globe-ocean" cx="50%" cy="44%" r="70%">
      <stop offset="55%" stop-color="var(--globe-sea)" stop-opacity="0"/>
      <stop offset="100%" stop-color="var(--globe-sea)" stop-opacity="0.9"/>
    </radialGradient>
  </defs>
  <g clip-path="url(#globe-clip)">
    <rect width="${W}" height="${H}" fill="var(--globe-sea, #fbe7f0)"/>
    <path class="globe-land" d="${landD}" fill="var(--globe-land, #d81b6c)"/>
    <path class="globe-border" d="${borderD}" fill="none" stroke="var(--globe-sea)" stroke-opacity="0.42" stroke-width="1.8" stroke-linejoin="round"/>
    <rect width="${W}" height="${H}" fill="url(#globe-ocean)"/>
  </g>
</svg>
`;

  fs.writeFileSync(OUT, svg);
  console.log(`✔ ${path.relative(ROOT, OUT)} — ${(svg.length / 1024).toFixed(1)} KB, ${(landD.match(/M/g) || []).length} land rings, ${(borderD.match(/M/g) || []).length} border paths`);
}

/** Signed planar area, used to normalise ring winding. */
function signedArea(ring) {
  let a = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    a += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  }
  return a / 2;
}

function orientRing(ring, wantClockwise) {
  const isClockwise = signedArea(ring) < 0;
  return isClockwise === wantClockwise ? ring : ring.slice().reverse();
}

/** d3-geo wants clockwise exterior rings and counter-clockwise holes. */
function orientGeometry(g) {
  if (!g) return g;
  if (g.type === 'FeatureCollection') {
    g.features.forEach(orientGeometry);
    return g;
  }
  if (g.type === 'Feature') {
    orientGeometry(g.geometry);
    return g;
  }
  const fixPoly = (rings) => rings.map((r, i) => orientRing(r, i === 0));
  if (g.type === 'Polygon') {
    g.coordinates = fixPoly(g.coordinates);
  } else if (g.type === 'MultiPolygon') {
    g.coordinates = g.coordinates.map(fixPoly);
  }
  return g;
}

/** Round to one decimal; the projection is 1000 units wide, so 0.1 is sub-pixel. */
function roundPath(d) {
  return d.replace(/-?\d+\.\d+/g, (n) => String(parseFloat(Number(n).toFixed(1))));
}

try {
  main();
} finally {
  fs.rmSync(TMP, { recursive: true, force: true });
}
