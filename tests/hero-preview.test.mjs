/**
 * The 3D hero preview: tilt + water ripple.
 *
 * This is the one interactive thing on the marketing page, and every failure
 * mode is silent — a missing id, a thrown error in the rAF loop, or an effect
 * that keeps running on a hidden page all look identical to a user: "it just
 * doesn't move". These tests drive the real module and pin those behaviours.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const source = fs.readFileSync(path.join(ROOT, 'public/js/hero.js'), 'utf8');
const RECT = { width: 800, height: 450, left: 0, top: 0, right: 800, bottom: 450, x: 0, y: 0 };
// A plain parse of the page, used by tests that only inspect structure.
const page = new JSDOM(html).window.document;

/** Boot hero.js inside a jsdom realm with a recording canvas + manual rAF. */
function harness({ reducedMotion = false } = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  const fills = [];

  window.HTMLCanvasElement.prototype.getContext = () => ({
    setTransform() {}, clearRect() {}, beginPath() {}, arc() {}, fill() {},
    createRadialGradient: () => ({ addColorStop() {} }),
    set fillStyle(v) { fills.push(v); },
    get fillStyle() { return ''; },
  });
  window.Element.prototype.getBoundingClientRect = () => RECT;
  const frames = [];
  window.requestAnimationFrame = (cb) => { frames.push(cb); return frames.length; };
  window.cancelAnimationFrame = () => {};
  window.matchMedia = () => ({
    matches: reducedMotion,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  });
  window.devicePixelRatio = 2;

  // Evaluating the module body defines initHeroPreview (and may self-init); the
  // factory then hands back the function so the test controls when a second
  // instance starts. Building the API object requires calling it.
  const factory = new window.Function(
    'window', 'document', 'performance', 'ResizeObserver',
    `${source.replace(/^export /gm, '')}; return initHeroPreview;`,
  );
  const initHeroPreview = factory(
    window, window.document, window.performance,
    class { observe() {} disconnect() {} },
  );
  // The self-init at the bottom of the module already ran with the same DOM;
  // it is guarded by window.__fcHeroInit, so this is the instance under test.
  const api = window.__fcHeroApi || initHeroPreview(window.document);
  const doc = window.document;
  const pump = (n = 40) => {
    let t = 0;
    for (let i = 0; i < n && frames.length; i += 1) { t += 16; frames.shift()(t); }
  };
  const move = (x, y) => doc.getElementById('hero-3d')
    .dispatchEvent(new window.MouseEvent('pointermove', { clientX: x, clientY: y, bubbles: true }));
  return { dom, window, doc, api, fills, frames, pump, move };
}

test('the preview markup exists and is decorative', () => {
  for (const id of ['hero-3d', 'hero-3d-card', 'hero-ripple']) {
    assert.match(html, new RegExp(`id="${id}"`), `missing #${id}`);
  }
  // The whole preview is aria-hidden: screen readers get the three steps instead.
  const preview = html.split('class="home-preview"')[1];
  assert.ok(preview.includes('aria-hidden="true"'), 'the 3D preview is not marked decorative');
});

test('pointer movement tilts the card toward the cursor', () => {
  const h = harness();
  assert.ok(h.api, 'hero did not initialise');
  assert.equal(h.api.tilt, true);

  h.move(700, 120); // right of centre, above centre
  h.pump();
  const transform = h.doc.getElementById('hero-3d-card').style.transform;
  assert.match(transform, /rotateX\(-?[\d.]+deg\) rotateY\(-?[\d.]+deg\)/);
  // The card must lean TOWARD the pointer, not away from it. Both signs are easy
  // to get backwards, so pin the geometry rather than just "non-zero":
  //   · pointer right  -> +rotateY swings the right edge away, i.e. toward it
  //   · pointer above  -> curY is negative; -curY gives +rotateX, which tips the
  //     top edge away, again toward the pointer
  const rotY = Number(transform.match(/rotateY\((-?[\d.]+)deg\)/)[1]);
  assert.ok(rotY > 0, `expected a positive rotateY for a rightward pointer, got ${rotY}`);
  const rotX = Number(transform.match(/rotateX\((-?[\d.]+)deg\)/)[1]);
  assert.ok(rotX > 0, `expected a positive rotateX for an upward pointer, got ${rotX}`);
});

test('the sheen follows the pointer', () => {
  const h = harness();
  h.move(700, 120);
  h.pump();
  const card = h.doc.getElementById('hero-3d-card');
  assert.notEqual(card.style.getPropertyValue('--mx'), '');
  assert.notEqual(card.style.getPropertyValue('--my'), '');
});

test('moving the pointer paints ripples', () => {
  const h = harness();
  h.move(650, 140);
  h.pump();
  assert.ok(h.fills.length > 0, 'no ripple gradient was painted');
});

test('the canvas is sized in device pixels, capped at 2x', () => {
  const h = harness();
  h.move(400, 200);
  const canvas = h.doc.getElementById('hero-ripple');
  assert.equal(canvas.width, 1600);
  assert.equal(canvas.height, 900);
});

test('the card settles flat and the loop stops, so no rAF runs forever', () => {
  const h = harness();
  h.move(700, 120);
  h.pump();
  h.move(400, 225); // back to centre
  h.pump(200);
  const card = h.doc.getElementById('hero-3d-card');
  assert.equal(card.style.transform, 'rotateX(0deg) rotateY(0deg)');
  assert.equal(h.frames.length, 0, 'the animation loop kept scheduling frames after settling');
});

test('reduced motion disables the effect entirely', () => {
  const h = harness({ reducedMotion: true });
  assert.equal(h.api.ripple, false);
  assert.equal(h.api.tilt, false);
  assert.equal(h.doc.getElementById('hero-ripple').hidden, true);
  h.move(700, 120);
  assert.equal(h.frames.length, 0, 'a rAF frame was scheduled despite reduced-motion');
  assert.equal(h.doc.getElementById('hero-3d-card').style.transform, '');
});

// Regression: the canvas used to be a sibling stacked BEHIND an opaque card that
// covered the same box, so every ring was painted out of sight. jsdom cannot see
// paint order, so assert the structure that makes the water visible instead.
test('the ripple canvas is inside the card, not painted out behind it', () => {
  const canvas = page.getElementById('hero-ripple');
  const card = page.getElementById('hero-3d-card');
  assert.equal(canvas.parentElement, card, 'the ripple canvas must be a child of the card so it shares its plane');
  // The canvas is z-index 0 inside the card; the chips must come after it in
  // document order (and carry a higher z-index) so rings never cover the HUD.
  const chips = card.querySelectorAll('.home-chip');
  assert.ok(chips.length >= 3, 'expected the three HUD chips');
  for (const chip of chips) {
    assert.ok(
      canvas.compareDocumentPosition(chip) & 4,
      'each chip must follow the canvas in document order so it paints on top',
    );
  }
  const css = fs.readFileSync(path.join(ROOT, 'public/styles/home.css'), 'utf8');
  const rule = css.match(/\.home-ripple\s*\{([^}]*)\}/);
  assert.ok(rule, '.home-ripple rule is missing');
  assert.match(rule[1], /pointer-events:\s*none/, 'the canvas must not eat pointer events meant for the scene');
});

test('hero.js is cached by the service worker for offline use', () => {
  const sw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  assert.match(sw, /'\/js\/hero\.js'/, 'hero.js is missing from the SW shell assets');
});

test('hero.js is loaded as a module, not inline (CSP forbids inline script)', () => {
  assert.match(html, /<script type="module" src="\/js\/hero\.js">/);
  assert.ok(!/<script>(?![^]*?<\/script>\s*<\/body>)/.test(html), 'index.html gained an inline script');
});
