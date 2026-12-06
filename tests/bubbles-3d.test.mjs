/**
 * The bubble field is a CSS 3D scene, and "3D" here means four separate things
 * that can each be removed without anything throwing: a perspective camera, real
 * per-bubble Z depths, a depth-of-field treatment, and a parallax driver.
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
import { initBubbleField } from '../public/js/bubbles.js';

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

test('the field itself is still: no bubble travels the page', () => {
  // The bubbles used to fall on long loops. That was rejected: drifting spheres
  // read as decoration. The motion now lives *inside* the glass, so the sphere
  // must carry nothing but its depth translate.
  assert.ok(!/fcBubbleRise/.test(bubbleCss), 'the rise animation is back');
  assert.ok(!/--drift:/.test(bubbleCss), 'a per-bubble drift is back');

  const base = bubbleCss.match(/\n\.fc-bubble \{([^}]*)\}/)[1];
  assert.match(base, /transform:\s*translate3d\(0, 0, var\(--z, 0\)\)/,
    'the sphere does not sit still at its own depth');
  assert.ok(!/animation:/.test(base), 'the sphere itself is animated');
});

test('every bubble carries a scanner, and it turns', () => {
  // The scanner is the component: a ring turning inside the glass is what makes
  // the field read as an instrument rather than a decoration.
  const scan = bubbleCss.match(/@keyframes fcBubbleScan\s*\{([\s\S]*?)\n\}/);
  assert.ok(scan, 'the scanner keyframes are gone');
  assert.match(scan[1], /rotate\(360deg\)/, 'the scanner does not complete a revolution');

  const node = bubbleCss.match(/\.fc-bubble > i \{([^}]*)\}/);
  assert.ok(node, 'the scanner node has no rule');
  assert.match(node[1], /animation:\s*fcBubbleScan/, 'the scanner node is not turning');

  // Every one of the eight bubbles needs its own tempo. Synced scanners read as
  // one mechanical animation instead of eight separate instruments.
  const periods = new Set();
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const rule = bubbleCss.match(new RegExp(`\\.fc-bubble\\.b${n}\\s*\\{([^}]*)\\}`))[1];
    const scanVar = rule.match(/--scan:\s*([\d.]+s)/);
    assert.ok(scanVar, `.b${n} has no --scan period`);
    periods.add(scanVar[1]);
  }
  assert.ok(periods.size >= 6, `only ${periods.size} distinct scan periods, so they sync up`);
});

test('the sweep is an arc, not a spinner or a pie chart', () => {
  const after = bubbleCss.match(/\.fc-bubble > i::after \{([^}]*)\}/);
  assert.ok(after, 'the sweep arc rule is gone');

  // A conic gradient is the only way to draw a sweep without SVG.
  assert.match(after[1], /conic-gradient\(/, 'the sweep is not drawn as a conic wedge');
  // ...but a full conic gradient reads as a loading spinner, so it must be
  // narrowed to a lit slice with transparent stops on both sides.
  assert.match(after[1], /transparent 0deg/, 'the sweep has no transparent lead-in');
  assert.match(after[1], /transparent 360deg/, 'the sweep has no transparent tail');

  // Masked to the outer band: an unmasked wedge is a pie chart, because it runs
  // to the centre of the sphere. This is the assertion that keeps it an arc.
  assert.match(after[1], /mask-image:\s*radial-gradient\(circle, transparent \d+%/, 
    'the sweep is not masked away from the centre, so it renders as a filled wedge');

  // It must run at a different rate from the node that carries the hotspot, or
  // the two travel together and read as one rigid object.
  assert.match(after[1], /animation:\s*fcBubbleSweep calc\(var\(--scan, \d+s\) \* 0?\.\d+\)/,
    'the sweep shares the parent scan period instead of running at its own rate');
  assert.match(after[1], /reverse/, 'the sweep turns with its parent instead of against it');
});

test('the scanner pulses, so it reads as taking a reading', () => {
  // A geometry-only scanner looks printed on. The pulse is the part that says
  // it is measuring something.
  const pulse = bubbleCss.match(/@keyframes fcBubblePulse\s*\{([\s\S]*?)\n\}/);
  assert.ok(pulse, 'the pulse keyframes are gone');
  assert.match(pulse[1], /box-shadow:\s*0 0 0 0/, 'the pulse does not start at the ring');
  assert.match(pulse[1], /box-shadow:\s*0 0 0 \d+px transparent/, 'the pulse does not expand and fade');

  const before = bubbleCss.match(/\.fc-bubble > i::before \{([^}]*)\}/);
  assert.ok(before, 'the inner ring rule is gone');
  assert.match(before[1], /animation:\s*fcBubblePulse/, 'the inner ring does not pulse');
});

test('the catchlight orbits, so the spheres are not painted on', () => {
  // A highlight fixed to one corner of the circle is the clearest visual tell
  // that the bubble is a flat billboard: real glass turns and its reflection
  // moves with it.
  const orbit = bubbleCss.match(/@keyframes fcBubbleOrbit\s*\{([\s\S]*?)\n\}/);
  assert.ok(orbit, 'the catchlight does not orbit');
  assert.match(orbit[1], /rotate\(360deg\)/, 'the orbit does not complete a revolution');

  const before = bubbleCss.match(/\.fc-bubble::before \{([^}]*)\}/);
  assert.ok(before, 'the primary catchlight rule is gone');
  assert.match(before[1], /animation:\s*fcBubbleOrbit/, 'the catchlight is not animated');

  // Each bubble needs its own period, or all the catchlights march in step and
  // the field reads as one mechanical animation instead of many objects.
  const periods = new Set();
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
    const rule = bubbleCss.match(new RegExp(`\\.fc-bubble\\.b${n}\\s*\\{([^}]*)\\}`))[1];
    const orbitVar = rule.match(/--orbit:\s*([\d.]+s)/);
    assert.ok(orbitVar, `.b${n} has no --orbit period`);
    periods.add(orbitVar[1]);
  }
  assert.ok(periods.size >= 6, `only ${periods.size} distinct orbit periods, so they sync up`);
});

test('motion is progressive: the static composition survives reduced motion', () => {
  const reduceBlock = bubbleCss.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(reduceBlock, 'there is no reduced-motion block');
  assert.match(reduceBlock[1], /\.fc-bubble > i,/, 'the scanner still turns under reduced motion');
  // `animation: none` on the sphere does not reach its pseudo-elements, so the
  // orbiting catchlight needs cancelling by name.
  assert.match(reduceBlock[1], /\.fc-bubble > i::after \{ animation: none; \}/,
    'the sweep still turns under reduced motion');
  assert.match(reduceBlock[1], /\.fc-bubble::before\s*\{[^}]*animation:\s*none/,
    'the catchlight still orbits under reduced motion');
  assert.match(reduceBlock[1], /\.fc-bubbles-scene[^}]*transform:\s*none/,
    'the scene still tilts under reduced motion');
});

test('the parallax driver writes the three custom properties the CSS reads', () => {
  // If the names drift apart, the CSS falls back to its inert defaults and the
  // field simply never moves — no error, no visible break.
  for (const v of ['--tilt-x', '--tilt-y', '--scroll']) {
    assert.ok(bubbleCss.includes(`var(${v},`), `the CSS does not read ${v}`);
  }

  const d = dom();
  const field = d.window.document.querySelector('[data-bubbles]');
  const api = initBubbleField(field, d.window);
  assert.equal(api.animated, true);

  api.setTilt(10, -6);
  const scene = field.querySelector('.fc-bubbles-scene');
  assert.equal(scene.style.getPropertyValue('--tilt-x'), '10.00');
  assert.equal(scene.style.getPropertyValue('--tilt-y'), '-6.00');
  api.destroy();
});

test('reduced motion turns the parallax driver off entirely', () => {
  const d = dom(true);
  const field = d.window.document.querySelector('[data-bubbles]');
  const api = initBubbleField(field, d.window);
  assert.equal(api.animated, false, 'the driver still runs under reduced motion');
  assert.equal(field.querySelector('.fc-bubbles-scene').style.getPropertyValue('--tilt-x'), '',
    'a custom property was written despite reduced motion');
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

test('bubbles.js loads as a module, not inline (CSP forbids inline script)', () => {
  assert.match(html, /<script type="module" src="\/js\/bubbles\.js">/);
  // And it must be in the service worker's shell, or an offline load loses the
  // parallax while every other asset survives.
  const sw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  assert.match(sw, /'\/js\/bubbles\.js'/, 'bubbles.js is missing from the SW shell');
});
