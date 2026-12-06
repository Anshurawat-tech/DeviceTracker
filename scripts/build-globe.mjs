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
 * The projection is orthographic, centred on 78E 22N, so the marker cluster in
 * the hero sits over northern India with Europe, Africa, Asia and Australia all
 * visible. It reads as "a map of the world" rather than "a generic circle".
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
 * The output uses `var(--globe-sea, …)` for the ocean so a single asset serves
 * Midnight, Soft and Bloom; the land is `currentColor`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { geoOrthographic, geoPath, geoGraticule } from 'd3-geo';
import { feature } from 'topojson-client';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT = path.join(ROOT, 'public/world-globe.svg');
const TMP = fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'globe-'));

/** Geographic centre of the view: northern India. */
const CENTRE = [78, 22];
const R = 500;
const SIMPLIFY = '2.5%';

function main() {
  // 1. Natural Earth land from world-atlas.
  const tgz = path.join(TMP, 'world-atlas.tgz');
  execFileSync('npm', ['pack', '--silent', 'world-atlas@2.0.2'], { cwd: TMP, stdio: 'pipe' });
  const packed = fs.readdirSync(TMP).find((f) => f.endsWith('.tgz'));
  fs.renameSync(path.join(TMP, packed), tgz);
  execFileSync('tar', ['xzf', tgz, '-C', TMP]);
  const source = path.join(TMP, 'package/land-50m.json');

  // 2. Simplify. keep-shapes stops small islands vanishing entirely.
  const simplified = path.join(TMP, 'land.json');
  execFileSync('npx', ['mapshaper', source, '-simplify', SIMPLIFY, 'keep-shapes', '-o', simplified], {
    cwd: TMP,
    stdio: 'pipe',
  });

  const topo = JSON.parse(fs.readFileSync(simplified, 'utf8'));
  const land = feature(topo, topo.objects.land);
  orientGeometry(land);

  const proj = geoOrthographic()
    .translate([R, R])
    .scale(R)
    .rotate([-CENTRE[0], -CENTRE[1]])
    .precision(0.35);
  const toPath = geoPath(proj);

  const landD = roundPath(toPath(land));

  // 3. Graticule: 45 deg meridians, 30 deg parallels. At hero size a denser
  //    grid is invisible mush; this reads as a globe rather than a flat map.
  const gridD = roundPath(toPath(geoGraticule().step([45, 30])()));

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${2 * R} ${2 * R}" role="img" aria-hidden="true" focusable="false">
  <defs>
    <clipPath id="globe-clip"><circle cx="${R}" cy="${R}" r="${R}"/></clipPath>
  </defs>
  <g clip-path="url(#globe-clip)">
    <rect width="${2 * R}" height="${2 * R}" fill="var(--globe-sea, #fbe7f0)"/>
    <path class="globe-grid" d="${gridD}" fill="none" stroke="currentColor" stroke-opacity="0.16" stroke-width="3"/>
    <path class="globe-land" d="${landD}" fill="currentColor"/>
  </g>
</svg>
`;

  fs.writeFileSync(OUT, svg);
  console.log(`✔ ${path.relative(ROOT, OUT)} — ${(svg.length / 1024).toFixed(1)} KB, ${(landD.match(/M/g) || []).length} land rings`);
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
