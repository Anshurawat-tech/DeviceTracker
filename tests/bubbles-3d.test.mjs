/**
 * The bubble field is a CSS 3D scene, and "3D" here means four separate things
 * that can each be removed without anything throwing: a perspective camera, real
 * per-bubble Z depths, a depth-of-field treatment, and expanding scan rings.
 *
 * The bubbles themselves must not move. That is not a stylistic preference: an
 * earlier revision drifted, then bobbed, then tilted with the pointer, and all
 * three were rejected. The only motion allowed is inside the glass.
 *
 * A flat field of translucent circles looks fine in a screenshot, so none of
 * these failures would be caught by looking at it. They are asserted instead.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');

/** The bubble stylesheet block, from its banner to the cluster rules. */
const bubbleCss = css.slice(
  css.indexOf('/* ------------------------------ crystal bubbles */'),
  css.indexOf('/* A tight bubble cluster'),
);

/** A DOM with matchMedia, which jsdom does not implement. */
function dom(reducedMotion = false) {
  const d = new JSDOM(html, { pretendToBeVisual: true });
  d.window.matchMedia = () => ({
    matches: reducedMotion,
    addEventListener() {},
    removeEventListener() {},
  });
  return d;
}

test('the bubble field has a perspective camera, not a flat background', () => {
  // Without `perspective`, translateZ does nothing and the whole scene collapses
  // into a flat plane — the bubbles would still look like bubbles, which is why
  // this is easy to lose silently.
  assert.match(bubbleCss, /\.fc-bubbles\s*\{[^}]*perspective:\s*\d+px/,
    'the bubble field has no perspective camera');
  assert.match(bubbleCss, /\.fc-bubbles-scene\s*\{[^}]*transform-style:\s*preserve-3d/,
    'the scene does not preserve 3D for its children');
});

test('every bubble sits at a real Z depth', () => {
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const rule = bubbleCss.match(new RegExp(`\\.fc-bubble\\.b${n}\\s*\\{([^}]*)\\}`));
    assert.ok(rule, `.b${n} has no rule`);
    assert.match(rule[1], /--z:\s*-?\d+px/, `.b${n} has no --z depth`);
  }
  // Depth is only meaningful if it varies: all-positive or all-negative Z is a
  // flat plane that has been slid forward.
  const zs = [...bubbleCss.matchAll(/--z:\s*(-?\d+)px/g)].map((m) => Number(m[1]));
  assert.ok(zs.some((z) => z > 0) && zs.some((z) => z < 0),
    'every bubble is on the same side of the camera, so there is no depth range');
});

test('distance is expressed as haze, not just size', () => {
  // The far bubbles must be blurred and dimmed. Scaling alone still reads flat.
  const far = bubbleCss.match(/\.fc-bubble\.b5\s*\{([^}]*)\}/)[1];
  assert.match(far, /filter:\s*blur\(/, 'the farthest bubble is not blurred');
  assert.match(far, /opacity:\s*0?\.\d+/, 'the farthest bubble has no opacity falloff');

  const near = bubbleCss.match(/\.fc-bubble\.b6\s*\{([^}]*)\}/)[1];
  assert.ok(!/filter:\s*blur\(/.test(near), 'the nearest bubble is blurred, which inverts depth');
});

test('the bubbles are completely stable: nothing on them travels', () => {
  // This is the third revision of this layer and the rule is now absolute:
  // the spheres do not drift, bob, tilt or turn. Only rings inside them move.
  // Each of these shipped at some point, so each gets its own assertion.
  for (const dead of ['fcBubbleRise', 'fcClusterBob', 'fcBubbleOrbit', '--drift:']) {
    assert.ok(!new RegExp(dead).test(bubbleCss), `${dead} is back, so bubbles move again`);
  }

  // The sphere carries depth and nothing else — no animation at all.
  const base = bubbleCss.match(/\n\.fc-bubble \{([^}]*)\}/)[1];
  assert.match(base, /transform:\s*translate3d\(0, 0, var\(--z, 0\)\)/,
    'the sphere does not sit still at its own depth');
  assert.ok(!/animation:/.test(base), 'the sphere itself is animated');

  // The scene carrier must not transform either: a tilt moves every bubble at
  // once, which reads exactly like the bubbles moving.
  const scene = bubbleCss.match(/\.fc-bubbles-scene \{([^}]*)\}/)[1];
  assert.ok(!/transform:/.test(scene), 'the scene still tilts or parallaxes');

  // The catchlight is fixed paint on the glass, not a travelling highlight.
  const spec = bubbleCss.match(/\.fc-bubble::before \{([^}]*)\}/)[1];
  assert.ok(!/animation:/.test(spec), 'the catchlight still orbits');
});

test('each bubble scans with expanding rings, not a rotation', () => {
  // The pattern is the site's own: hero.js draws rings that expand and fade.
  // A rotating sweep was tried and rejected — it read as a radar, not as this
  // product.
  const scan = bubbleCss.match(/@keyframes fcBubbleScan\s*\{([\s\S]*?)\n\}/);
  assert.ok(scan, 'the scan keyframes are gone');
  assert.match(scan[1], /transform:\s*scale\(0?\.\d+\)/, 'the ring does not start small');
  assert.match(scan[1], /transform:\s*scale\([\d.]+\)/, 'the ring does not expand');
  assert.ok(!/rotate\(/.test(scan[1]),
    'the scan rotates — this was rejected, the pattern must expand outward');
  assert.match(scan[1], /opacity:\s*0;/, 'the ring never fades out, so it reads as a hard circle');

  // Three rings on one node, on staggered starts.
  const node = bubbleCss.match(/\.fc-bubble > i,\n\.fc-bubble > i::before,\n\.fc-bubble > i::after \{([^}]*)\}/);
  assert.ok(node, 'the ring rules are not shared across the node and its pseudos');
  assert.match(node[1], /animation:\s*fcBubbleScan/, 'the rings are not animated');

  const before = bubbleCss.match(/\.fc-bubble > i::before \{ animation-delay:[^}]*\}/);
  const after = bubbleCss.match(/\.fc-bubble > i::after\s*\{ animation-delay:[^}]*\}/);
  assert.ok(before && after, 'the stagger delays are gone, so all three rings fire together');
});

test('the ring expansion is proportional, not a percent spread', () => {
  // box-shadow spread does not accept percentages. A `0 0 0 14%` spread is an
  // invalid declaration the browser drops silently, so the rings never moved
  // and nothing threw. `scale` is the fix and this is the guard.
  const scan = bubbleCss.match(/@keyframes fcBubbleScan\s*\{([\s\S]*?)\n\}/)[1];
  assert.ok(!/box-shadow/.test(scan), 'the scan is back to animating box-shadow spread');
  for (const m of scan.matchAll(/box-shadow:[^;]+;/g)) {
    assert.ok(!/%/.test(m[0]), `a box-shadow uses a percentage: ${m[0]}`);
  }

  // Every bubble needs its own period, or the field pulses as one object.
  const periods = new Set();
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const rule = bubbleCss.match(new RegExp(`\\.fc-bubble\\.b${n}\\s*\\{([^}]*)\\}`))[1];
    const scanVar = rule.match(/--scan:\s*([\d.]+s)/);
    assert.ok(scanVar, `.b${n} has no --scan period`);
    periods.add(scanVar[1]);
  }
  assert.ok(periods.size >= 6, `only ${periods.size} distinct scan periods, so they sync up`);
});

test('motion is progressive: the static composition survives reduced motion', () => {
  const reduceBlock = bubbleCss.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(reduceBlock, 'there is no reduced-motion block');
  assert.match(reduceBlock[1], /\.fc-bubble > i,/, 'the rings still expand under reduced motion');
  // `animation: none` on the sphere does not reach its pseudo-elements, so the
  // orbiting catchlight needs cancelling by name.
  // All three rings share one selector list, so cancelling them is one rule.
  assert.match(reduceBlock[1], /\.fc-bubble > i::after \{[^}]*animation: none/,
    'a ring still expands under reduced motion');
});

test('no script drives the bubble layer any more', () => {
  // Adding a JS driver to a layer that is supposed to sit still is the easiest
  // way to reintroduce movement without touching a single CSS rule.
  assert.ok(!/bubbles\.js/.test(html), 'index.html still loads a bubble script');
  const sw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  assert.ok(!/'\/js\/bubbles\.js'/.test(sw), 'bubbles.js is still in the SW shell');
  assert.ok(!fs.existsSync(path.join(ROOT, 'public/js/bubbles.js')),
    'bubbles.js still exists');
});

test('both bubble fields on the page are wired to a scene', () => {
  const d = new JSDOM(html).window.document;
  const fields = [...d.querySelectorAll('[data-bubbles]')];
  assert.ok(fields.length >= 2, `expected the page field and the card cluster, found ${fields.length}`);
  for (const field of fields) {
    assert.ok(field.querySelector('.fc-bubbles-scene'),
      'a bubble field has no scene wrapper, so its depth and tilt do nothing');
    assert.equal(field.getAttribute('aria-hidden'), 'true', 'a bubble field lost aria-hidden');
  }
});

