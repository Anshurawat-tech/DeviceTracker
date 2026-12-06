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

test('the rise animation moves on Z as well as Y', () => {
  // A bubble that only translates in the plane of the screen rises like a
  // sticker. Moving Z makes it grow as it approaches.
  const rise = bubbleCss.match(/@keyframes fcBubbleRise\s*\{([\s\S]*?)\n\}/);
  assert.ok(rise, 'the rise keyframes are gone');
  assert.match(rise[1], /translate3d\(/, 'the rise uses a 2D translate');
  assert.match(rise[1], /calc\(var\(--z\)\s*\+\s*\d+px\)/,
    'the rise does not change depth, so bubbles do not approach the camera');
});

test('motion is progressive: the static composition survives reduced motion', () => {
  const reduceBlock = bubbleCss.match(/@media \(prefers-reduced-motion: reduce\)\s*\{([\s\S]*?)\n\}/);
  assert.ok(reduceBlock, 'there is no reduced-motion block');
  assert.match(reduceBlock[1], /\.fc-bubble\s*\{\s*animation:\s*none/, 'bubbles still animate');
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
