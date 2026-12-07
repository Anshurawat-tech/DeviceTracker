#!/usr/bin/env node
/**
 * Regenerate the hologram model's pin geometry inside public/index.html.
 *
 *   node tools/build-hologram.mjs            rewrite the pins
 *   node tools/build-hologram.mjs --check    fail if they are out of date
 *
 * WHY THIS EXISTS
 *
 * The model on the tour section is a sphere with four labelled places on it.
 * Each place is arithmetic — an azimuth around the globe and a polar angle — and
 * doing that arithmetic by hand in a `<style>` block means the four drift out of
 * relationship with each other the moment one moves. Generated markup keeps a
 * single source of truth for where they are: the azimuths and polars here, and
 * the labels beside them.

 * The angle is NOT turned into a CSS transform any more. orrery.js projects it
 * itself (see `projectSphere`), because `rotateY` on a group containing a filled
 * disc foreshortens the disc — the silhouette of a sphere is a circle at every
 * angle, so it cannot live inside the rotation. The numbers here are still the
 * single source of truth; only their consumer changed.
 *
 * The problem with generated markup is that the next person edits index.html and
 * the generator silently overwrites them. So this has a --check mode, and
 * tests/hologram.test.mjs runs it: if the committed pins do not match what this
 * script would produce, the suite fails and says so.
 *
 * Deterministic by construction — fixed angles, no Math.random — so running it
 * twice changes nothing and a diff is reviewable.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = path.join(ROOT, 'public/index.html');

/**
 * Three members on the globe, placed by spherical coordinates.
 *
 * `polar` is the angle from the north pole (90 = equator) and `az` the azimuth
 * around it. The pin is positioned in CSS as:
 *
 *     rotateY(az) rotateX(polar) translateY(-R)
 *
 * which is applied right-to-left, so: lift to the surface, tip by polar, spin by
 * azimuth. That composes to a point on the sphere at exactly those coordinates.
 *
 * WHY POLAR, NOT LATITUDE. The first version rotated latitude about Y, which is
 * the polar axis — so the "latitude" rotation did nothing but spin the pin and
 * all three collapsed onto the silhouette with z=0. Latitude has to tip about X.
 * Expressing it as a polar angle and rotating about X is the same thing with one
 * fewer chance to get the axis wrong.
 *
 * At least two are on the VISIBLE face (z > 0 toward the viewer) at every yaw,
 * so the globe always has something on it; the others are occluded and come
 * round as it turns. Three of the four start on the near face and one starts at
 * the limb, which is the arrangement that shows what a surface is: markers cross
 * the edge, shrink to nothing and come back on the other side.
 */
// Four azimuths 90deg apart, alternating high and low. That spacing is not
// arbitrary: it is the only arrangement where at least two markers are on the
// near face at EVERY yaw. An earlier set — clustered within 60deg of each other —
// had three of the four on the back at rest, so the model looked frozen for a
// third of every turn and then three markers arrived at once.
//
// Polar angles alternate 52 / 90 / 128 / 128 so the four are at visibly
// different heights. A marker at the same height as another and 90deg round the
// globe would collide with it at the limb as they swap sides.
//
// `side` is which way the label hangs off the ball. It is fixed per place rather
// than derived from the projection: a side that recomputes from the marker's
// screen position flips the moment it crosses the middle, and a label jumping
// across the globe mid-drag reads as a bug, not as a rotation. Fixed sides also
// guarantee two labels never land on each other, because the only label that can
// appear at a given height is on its own side.
const PINS = [
  { polar: 52, az: 0, side: -1, label: 'Priya · Home' },
  { polar: 90, az: 90, side: 1, label: 'Aarav · School' },
  { polar: 128, az: 180, side: -1, label: 'Dev · Market Road' },
  { polar: 128, az: 270, side: 1, label: 'Joshi family · Nainital' },
];

const START = '<div class="orr-pins">';
const END = '</div><!-- /orr-pins -->';

function render() {
  const rows = PINS.map(
    ({ polar, az, side }, i) => `              <div class="orr-pin" style="--az:${az}deg;--polar:${polar}deg;--orr-side:${side};--orr-depth:${i}">\n`
      + '                <i class="orr-anchor"></i>\n'
      + '                <i class="orr-stem"></i>\n'
      + '                <i class="orr-tip"></i>\n'
      + '              </div>',
  );
  return `${START}\n${rows.join('\n')}\n            ${END}`;
}

/** The labels, in the same order as PINS so the pairing cannot drift. */
function renderLabels() {
  const rows = PINS.map(
    ({ label }, i) => `              <div class="orr-label" data-for="${i}"><span class="orr-leader"><i></i></span><span class="orr-tag">${label}</span></div>`,
  );
  return `<div class="orr-labels">\n${rows.join('\n')}\n            </div>`;
}

const html = fs.readFileSync(HTML, 'utf8');
const start = html.indexOf(START);
if (start === -1) {
  console.error(`✖ could not find ${START} in public/index.html`);
  process.exit(1);
}
const end = html.indexOf(END, start);
if (end === -1) {
  console.error(`✖ could not find the closing marker ${END}`);
  process.exit(1);
}

const LABEL_START = '<div class="orr-labels">';
const labelStart = html.indexOf(LABEL_START);
const labelEnd = html.indexOf('</div>', labelStart) !== -1
  ? html.indexOf('            </div>', labelStart) + '            </div>'.length
  : -1;

const current = html.slice(start, end + END.length);
const wanted = render();

const currentLabels = labelStart === -1 ? '' : html.slice(labelStart, labelEnd);
const wantedLabels = renderLabels();

if (process.argv.includes('--check')) {
  if (currentLabels !== wantedLabels) {
    console.error('✖ the hologram labels in public/index.html are out of date');
    console.error('  run: node tools/build-hologram.mjs');
    process.exit(1);
  }
  if (current !== wanted) {
    console.error('✖ the hologram pins in public/index.html are out of date');
    console.error('  run: node tools/build-hologram.mjs');
    process.exit(1);
  }
  console.log(`✔ hologram pins match (${PINS.length} pins)`);
  process.exit(0);
}

if (current === wanted) {
  console.log(`✔ hologram pins already up to date (${PINS.length} pins)`);
  process.exit(0);
}

let out = html.slice(0, start) + wanted + html.slice(end + END.length);
if (currentLabels !== wantedLabels) {
  // Recompute after the pins were replaced, since the label block sits after it.
  const ls = out.indexOf(LABEL_START);
  const le = out.indexOf('            </div>', ls) + '            </div>'.length;
  out = out.slice(0, ls) + wantedLabels + out.slice(le);
}
fs.writeFileSync(HTML, out);
console.log(`✔ rewrote ${PINS.length} hologram pins and labels`);
