#!/usr/bin/env node
/**
 * Regenerate the hologram model's pin geometry inside public/index.html.
 *
 *   node tools/build-hologram.mjs            rewrite the pins
 *   node tools/build-hologram.mjs --check    fail if they are out of date
 *
 * WHY THIS EXISTS
 *
 * The model on the tour section is a CSS 3d sphere with three pins standing on
 * it. Each pin's position is arithmetic — an azimuth around the globe and a
 * latitude — and doing that arithmetic by hand in a `<style>` block means the
 * three pins drift out of relationship with each other the moment one moves.
 * Generated markup keeps a single source of truth for where they are.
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
 * All three must land on the VISIBLE face (world z > 0 is toward the viewer).
 * A pin on the far side is not wrong, it is just hidden — and three hidden pins
 * with a caption saying "3 members sharing" is a contradiction the viewer will
 * notice even if they cannot say why. These are chosen for a wide triangle on
 * the near face with visibly different depths (0.63, 0.63, 0.82), so the pins do
 * not all sit on one flat plane.
 */
const PINS = [
  { polar: 46, az: 170 },
  { polar: 88, az: 230 },
  { polar: 112, az: 170 },
];

const START = '<div class="orr-pins">';
const END = '</div><!-- /orr-pins -->';

function render() {
  const rows = PINS.map(
    ({ polar, az }, i) => `              <span class="orr-pin pin-${i + 1}" style="--az:${az}deg;--polar:${polar}deg">` +
      '<i class="orr-pin-stem"></i><i class="orr-pin-dot"></i><i class="orr-pin-ring"></i></span>',
  );
  return `${START}\n${rows.join('\n')}\n            ${END}`;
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

const current = html.slice(start, end + END.length);
const wanted = render();

if (process.argv.includes('--check')) {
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

fs.writeFileSync(HTML, html.slice(0, start) + wanted + html.slice(end + END.length));
console.log(`✔ rewrote ${PINS.length} hologram pins`);
