/**
 * The hologram model above the screen tour.
 *
 * A CSS-3d globe on the marketing page. Almost all of its failure modes are
 * invisible in a diff:
 *
 *   · a flat disc rotated about Y collapses its rendered width to cos(theta),
 *     so the "globe" becomes a one-pixel line twice per cycle — it does not
 *     throw, it does not log, it just disappears;
 *   · pins placed by rotating latitude about Y (the polar axis) end up on the
 *     silhouette with z=0, so they sit on the edge of the sphere instead of on
 *     its face;
 *   · pins anchored at the centre of the ball grow a stem that never reaches
 *     the surface, so they float inside the glass.
 *
 * All three were in the first version. The first two are testable as
 * arithmetic and as assertions about the transform strings; the third is
 * checked by comparing the anchor's reach against the ball's radius.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/styles/home.css'), 'utf8');
const appCss = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');
const doc = new JSDOM(html).window.document;

const orrery = () => doc.querySelector('.home-orrery');

/** The CSS rule body for a selector, or '' if there is none. */
function rule(selector) {
  const i = css.indexOf(`${selector} {`);
  if (i === -1) return '';
  return css.slice(i, css.indexOf('}', i));
}

test('the model sits inside the tour section, above its heading', () => {
  const model = orrery();
  assert.ok(model, 'there is no hologram model on the page');

  const section = doc.getElementById('home-tour');
  assert.ok(section.contains(model), 'the model is not inside the tour section');
  const wrap = section.querySelector('.home-wrap');
  assert.equal(wrap.firstElementChild, model,
    'the model must be the first thing in the tour, not buried after the cards');

  const heading = section.querySelector('.home-section-head');
  assert.ok(model.compareDocumentPosition(heading) & 4,
    'the model must come before the "Six screens" heading');
});

test('the model is decoration and cannot be focused or read out', () => {
  const model = orrery();
  assert.equal(model.getAttribute('aria-hidden'), 'true', 'the model is exposed to screen readers');
  // Nothing inside it may be a control or a link.
  assert.equal(model.querySelectorAll('a, button, input, [tabindex]').length, 0,
    'the model contains something focusable');
  const r = rule('.home-orrery');
  assert.match(r, /pointer-events: none/, 'the model would intercept clicks');
});

test('nothing in the model rotates a flat disc about Y', () => {
  // This is the bug that would have shipped a globe which vanishes twice per
  // cycle. A div is a flat plane; rotate it about its own Y axis and the
  // browser renders its width as cos(theta) — zero at 90deg.
  const sphereRule = rule('.orr-sphere');
  assert.doesNotMatch(sphereRule, /animation:/,
    'the sphere disc is animated — rotating a flat disc collapses it to a line');
  assert.doesNotMatch(sphereRule, /transform:\s*rotateY/,
    'the sphere disc is rotated about Y, which collapses its width');

  // No keyframe may spin a flat element a full turn about Y.
  const keyframes = [...css.matchAll(/@keyframes\s+([\w-]+)\s*\{([\s\S]*?)\n\}/g)];
  const names = keyframes.map((m) => m[1]);
  assert.ok(!names.includes('orr-spin'),
    'an orr-spin keyframe still exists — that was the full Y rotation of a disc');
  for (const [, name, body] of keyframes) {
    if (!name.startsWith('orr-') || name.startsWith('orr-ring')) continue;
    assert.doesNotMatch(body, /rotateY\(\s*(-?360|-?180)deg/,
      `keyframe ${name} turns a flat layer through 180deg or more about Y`);
  }
});

test('the graticule is drawn as meridians and parallels, not a flat grid', () => {
  // A rotating globe needs meridians that converge at the pole. A plain
  // repeating grid reads as graph paper on a circle.
  const meridians = rule('.orr-grid-a');
  assert.match(meridians, /conic-gradient/, 'meridians are not converging lines');
  assert.match(meridians, /at 50% -30%/, 'the meridian fan is not centred on the pole');

  const parallels = rule('.orr-grid-b');
  assert.match(parallels, /repeating-linear-gradient\(\s*180deg/, 'no parallels');

  // The graticule must be masked into the ball, or it spills off the limb.
  const grid = rule('.orr-grid');
  assert.match(grid, /mask-image/, 'the graticule has no spherical mask');
});

test('the pins stand on the surface, not inside it and not on the silhouette', () => {
  // Recompute the placement the same way CSS does, then assert on the result.
  const pins = [...orrery().querySelectorAll('.orr-pin')];
  assert.equal(pins.length, 3, `expected three members on the globe, found ${pins.length}`);

  const RADIUS = 0.42; // the ball is inset 8%, so its radius is 42% of the stage

  // The arithmetic below is only the truth if the stylesheet rotates about the
  // axes it assumes. Assert that link explicitly: rotating the polar angle about
  // Y instead of X composes to a different point entirely (it puts every pin on
  // the silhouette), and a test that recomputes from the numbers alone would
  // happily pass a stylesheet that does the wrong thing with them.
  const pinRule = rule('.orr-pin');
  assert.match(pinRule, /rotateX\(var\(--polar\)\)/,
    'the polar angle must tip about X; about Y it just spins the pin onto the silhouette');
  assert.doesNotMatch(pinRule, /rotateY\(var\(--polar\)\)/,
    'the polar angle is being rotated about Y, which does not lift a pin off the equator');

  const seen = [];
  for (const pin of pins) {
    const az = Number.parseFloat(pin.style.getPropertyValue('--az'));
    const polar = Number.parseFloat(pin.style.getPropertyValue('--polar'));
    assert.ok(Number.isFinite(az) && Number.isFinite(polar),
      `a pin is missing its coordinates: ${pin.className}`);

    const p = (polar * Math.PI) / 180;
    const a = (az * Math.PI) / 180;
    // transform: rotateY(az) rotateX(polar) translateY(-R), applied right to left.
    const x = -RADIUS * Math.sin(p) * Math.sin(a);
    const y = -RADIUS * Math.cos(p);
    const z = -RADIUS * Math.sin(p) * Math.cos(a);
    seen.push({ x, y, z });

    const r = Math.hypot(x, y, z);
    assert.ok(Math.abs(r - RADIUS) < 0.002,
      `${pin.className} sits at radius ${r.toFixed(3)}, not on a ${RADIUS} sphere`);
    assert.ok(z > 0.2,
      `${pin.className} is on the far face or the silhouette (z=${z.toFixed(2)})`);
  }

  // And they must not clump: three pins in one spot is one pin.
  for (let i = 0; i < seen.length; i += 1) {
    for (let j = i + 1; j < seen.length; j += 1) {
      const d = Math.hypot(seen[i].x - seen[j].x, seen[i].y - seen[j].y, seen[i].z - seen[j].z);
      // The pin coordinates are in units where the ball radius is 0.42, so the
      // widest possible separation is 0.84. Three pins spread across a visible
      // cap of that sphere top out around 0.47; anything under 0.3 would be two
      // pins reading as one, which is the thing worth failing on.
      assert.ok(d > 0.3, `pins ${i + 1} and ${j + 1} are only ${d.toFixed(2)} apart`);
    }
  }
});

test('pins are anchored to the surface, not to the centre of the ball', () => {
  // The anchor translates out by the radius before anything else happens. Miss
  // that and the stem grows from the middle of the globe, reaching 15% of the
  // stage toward a surface that is 42% away — the pin floats inside the glass.
  const pin = rule('.orr-pin');
  assert.match(pin, /translateY\(calc\(var\(--orr-r\) \* -1\)\)/,
    'the pin anchor does not translate out to the surface');
  assert.match(pin, /rotateX\(var\(--polar\)\)/,
    'pins must tip by polar angle about X');

  // The radius token must agree with the sphere's inset.
  const orreryRule = rule('.home-orrery');
  assert.match(orreryRule, /--orr-r:\s*calc\(var\(--orr-size\) \* 0\.42\)/,
    '--orr-r does not match the ball radius implied by the sphere inset');
  const sphere = rule('.orr-sphere');
  assert.match(sphere, /inset:\s*8%/, 'the sphere inset changed; --orr-r must follow it');
});

test('the sphere reads as a sphere: stacked shells and a single highlight', () => {
  const sphere = rule('.orr-sphere');
  assert.match(sphere, /border-radius:\s*50%/, 'the sphere is not round');
  assert.match(sphere, /radial-gradient|cross-fade|background/, 'the sphere has no shading');
  // A single small specular ellipse reads as glass; a full gloss gradient reads
  // as a plastic ball, which is the look this page is avoiding.
  const spec = rule('.orr-specular');
  assert.match(spec, /radial-gradient/, 'no specular highlight');
  const inset = spec.match(/inset:\s*([\d.]+)%\s+([\d.]+)%/);
  if (inset) {
    const width = 100 - Number(inset[1]) - Number(inset[2]);
    assert.ok(width < 40, `the specular highlight is ${width}% wide — that is a plastic ball`);
  }
});

test('the model re-themes: every colour is a token, not a literal', () => {
  const start = css.indexOf('.home-orrery {');
  const block = css.slice(start, css.indexOf('/* --- the base and the caption ---'));
  // Strip the property names whose values legitimately are tokens/calc.
  const literals = [...block.matchAll(/(?:^|[;{\s])(?:color|background|background-color|border-color|box-shadow)\s*:\s*([^;]+);/g)]
    .map((m) => m[1])
    .filter((v) => /#[0-9a-f]{3,8}\b/i.test(v) || /\brgba?\(\s*\d/.test(v));
  assert.deepEqual(literals, [],
    `the model hard-codes colours instead of using the theme: ${literals.join(' | ')}`);

  for (const token of ['--holo-grid', '--holo-land', '--holo-water', '--holo-glass-edge', '--holo-warm-rgb']) {
    const defs = appCss.match(new RegExp(`${token}:`, 'g')) || [];
    assert.ok(defs.length >= 3, `${token} is not defined in every theme`);
  }
});

test('reduced motion stops the globe dead', () => {
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)', css.indexOf('.home-orrery {')));
  for (const sel of ['.orr-sphere', '.orr-grid', '.orr-land', '.orr-pins', '.orr-ring', '.orr-dot']) {
    assert.ok(reduced.includes(sel), `${sel} is not stopped under reduced motion`);
  }
  // Rings without their animation collapse onto their unrotated axes, so the
  // static tilt has to be restored explicitly.
  assert.match(reduced, /\.orr-ring-1 \{[^}]*rotateX\(76deg\)/,
    'the orbit ring loses its tilt when the animation is off');
});

test('the pin tips do not collide with the caption', () => {
  // A pin tip reaches r + stem from the centre of the stage, which is further
  // than half the stage — the tips paint outside the box. That is intended (a
  // pin standing off a globe should not be clipped), but the caption sits
  // directly below it, and a collision there is the sort of thing that only
  // shows up at one screen width and looks like a layout bug everywhere.
  const orreryRule = rule('.home-orrery');
  // --orr-size: clamp(168px, 34vw, 260px) — read the upper bound, which is the
  // size the overhang is worst at.
  const sizeMatch = orreryRule.match(/--orr-size:\s*clamp\(([^)]+)\)/);
  assert.ok(sizeMatch, 'cannot read --orr-size to check the overhang');
  const parts = sizeMatch[1].split(',').map((v) => v.trim());
  const maxSize = Number.parseFloat(parts[2]);
  assert.ok(Number.isFinite(maxSize), `cannot parse the max size from "${sizeMatch[1]}"`);
  const overhang = maxSize * (0.42 + 0.15) - maxSize / 2;
  const gap = Number((orreryRule.match(/\bgap:\s*([\d.]+)px/) || [])[1]);
  assert.ok(Number.isFinite(gap), 'the model has no gap between stage and caption');
  assert.ok(gap > overhang,
    `the gap (${gap}px) is smaller than the pin overhang (${overhang.toFixed(1)}px) at the largest size`);
});

test('the generated pin markup matches the generator', () => {
  // If this fails, run: node tools/build-hologram.mjs
  const start = html.indexOf('<div class="orr-pins">');
  const end = html.indexOf('</div><!-- /orr-pins -->', start);
  assert.ok(start !== -1 && end !== -1, 'the pin block markers are missing');
  const block = html.slice(start, end);

  const az = [...block.matchAll(/--az:(\d+)deg/g)].map((m) => Number(m[1]));
  const polar = [...block.matchAll(/--polar:(\d+)deg/g)].map((m) => Number(m[1]));
  assert.equal(az.length, 3, 'the generator should emit three pins');
  assert.deepEqual(az, [170, 230, 170], 'pin azimuths in index.html are stale');
  assert.deepEqual(polar, [46, 88, 112], 'pin polar angles in index.html are stale');
  // Determinism: the generator must not use randomness, or every run is a diff.
  const gen = fs.readFileSync(path.join(ROOT, 'tools/build-hologram.mjs'), 'utf8');
  // Strip comments before looking for randomness: the first version of this
  // assertion matched its own explanatory comment ("no Math.random") and failed
  // a generator that was perfectly deterministic.
  const code = gen.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(code, /Math\.random/, 'the generator is non-deterministic');
});
