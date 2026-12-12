/**
 * The hero hologram: depth planes, parallax, selection, and the page's water.
 *
 * This is the one interactive thing on the marketing page, and every failure
 * mode is silent — a plane that never moves, a parallax value written to the
 * wrong element, a pointer handler that keeps working off-screen, or a ripple
 * loop that never stops all look identical to a user: "it just doesn't do
 * anything".
 *
 * Four of these encode bugs that were already fixed once and must not come
 * back:
 *
 *   · the page ripple is stroked annuli at 1x, never gradient discs at 2x —
 *     that was the scroll lag
 *   · it ignores touch, so a tap does not leave a ring behind
 *   · the loop always stops, so no rAF runs forever on a marketing page
 *   · touch pointers are ignored by the parallax too, or a scroll over the
 *     hero makes the scenery shift under the finger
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
const tiltSrc = fs.readFileSync(path.join(ROOT, 'public/js/tilt.js'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/styles/home.css'), 'utf8');
const RECT = { width: 800, height: 450, left: 0, top: 0, right: 800, bottom: 450, x: 0, y: 0 };
// A plain parse of the page, used by tests that only inspect structure.
const page = new JSDOM(html).window.document;

/** Boot hero.js inside a jsdom realm with a recording canvas + manual rAF. */
function harness({ reducedMotion = false } = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  const fills = [];
  const strokes = [];
  const paints = [];

  window.HTMLCanvasElement.prototype.getContext = () => ({
    setTransform() {}, clearRect() {}, beginPath() {}, arc() {}, fill() {},
    stroke() { paints.push('stroke'); },
    createRadialGradient: () => ({ addColorStop() {} }),
    set fillStyle(v) { fills.push(v); },
    get fillStyle() { return ''; },
    set strokeStyle(v) { strokes.push(v); },
    get strokeStyle() { return ''; },
    lineWidth: 1,
    globalCompositeOperation: 'source-over',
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
  window.IntersectionObserver = class { observe() {} disconnect() {} };

  const factory = new window.Function(
    'window', 'document', 'performance', 'ResizeObserver',
    `${source.replace(/^export /gm, '')}; return { initPageRipple, initHeroSelection };`,
  );
  const mod = factory(
    window, window.document, window.performance,
    class { observe() {} disconnect() {} },
  );
  const ripple = window.__fcPageRippleApi || mod.initPageRipple(window.document);
  const doc = window.document;
  const pump = (n = 40) => {
    let t = 0;
    for (let i = 0; i < n && frames.length; i += 1) { t += 16; frames.shift()(t); }
  };
  const move = (x, y, target = 'home-screen') => doc.getElementById(target)
    .dispatchEvent(new window.MouseEvent('pointermove', { clientX: x, clientY: y, bubbles: true }));
  return { dom, window, doc, ripple, fills, strokes, paints, frames, pump, move, mod };
}

/** Boot tilt.js in a jsdom realm. */
function tiltHarness({ reducedMotion = false } = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  window.matchMedia = () => ({
    matches: reducedMotion,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  });
  window.IntersectionObserver = class { observe() {} disconnect() {} };
  window.Element.prototype.getBoundingClientRect = () => RECT;
  // A controllable clock. jsdom's performance.now() advances by microseconds
  // between synchronous calls, so a 16ms throttle would silently never trip in
  // a test and the regression it caused would be untestable. This clock lets a
  // test drive time forward deliberately.
  const clock = { t: 1000 };
  const performanceStub = { now: () => clock.t };
  const factory = new window.Function(
    'window', 'document', 'performance',
    `${tiltSrc.replace(/^export /gm, '')}; return { initHeroTilt };`,
  );
  const mod = factory(window, window.document, performanceStub);
  const api = mod.initHeroTilt(window.document);
  const doc = window.document;
  const scene = doc.getElementById('hero-3d');
  const card = doc.getElementById('hero-3d-card');
  const pointer = (type, x, y, pointerType = 'mouse') => {
    const ev = new window.MouseEvent(type, { clientX: x, clientY: y, bubbles: true });
    Object.defineProperty(ev, 'pointerType', { value: pointerType });
    scene.dispatchEvent(ev);
  };
  return { dom, window, doc, api, card, scene, pointer, clock };
}

/* ------------------------------------------------------------------ markup */

test('the hologram is laid out in three depth planes', () => {
  const d = new JSDOM(html).window.document;
  assert.ok(d.getElementById('hero-3d'), 'the scene is missing');
  assert.ok(d.getElementById('hero-3d-card'), 'the card is missing');

  // The illusion is the separation of these three; if any one is dropped the
  // effect collapses into a flat panel with a glow on it.
  for (const n of [1, 2, 3]) {
    assert.ok(d.querySelector(`.hgo-plane-${n}`), `depth plane ${n} is missing`);
  }
  // Each plane must carry its own depth, or they all move together.
  const depths = [1, 2, 3].map((n) => {
    const rule = css.match(new RegExp(`\\.hgo-plane-${n} \\{([^}]*)\\}`));
    assert.ok(rule, `plane ${n} has no rule`);
    return Number(rule[1].match(/--hgo-depth:\s*(\d+)/)[1]);
  });
  assert.deepEqual(depths, [...depths].sort((a, b) => a - b), 'the planes are not in increasing depth order');
  assert.equal(new Set(depths).size, 3, 'two planes share a depth, so they cannot separate');

  // The projection sits above a desk, and the desk is decoration.
  assert.ok(d.querySelector('.hgo-desk'), 'the desk is missing');
  assert.equal(d.querySelector('.hgo-desk').getAttribute('aria-hidden'), 'true');
  assert.ok(d.querySelector('.hgo-field'), 'there is no volumetric light field');
});

test('the member cards are curved around the map, not laid out in a row', () => {
  const d = new JSDOM(html).window.document;
  const cards = [...d.querySelectorAll('.hgo-card')];
  assert.equal(cards.length, 3, `expected 3 member cards, found ${cards.length}`);
  for (const card of cards) {
    assert.equal(card.tagName, 'BUTTON', 'a card is not a button');
    assert.ok(card.getAttribute('aria-pressed') !== null, 'a card is missing aria-pressed');
  }
  // left turns one way, right the other, centre faces straight on
  const left = css.match(/\.card-left \{([^}]*)\}/)[1];
  const right = css.match(/\.card-right \{([^}]*)\}/)[1];
  const centre = css.match(/\.card-center \{([^}]*)\}/)[1];
  assert.match(left, /rotateY\(-12deg\)/, 'the left card does not turn toward the viewer');
  assert.match(right, /rotateY\(12deg\)/, 'the right card does not turn toward the viewer');
  assert.match(centre, /rotateX\(2deg\)/, 'the centre card should face the viewer');
  assert.doesNotMatch(centre, /rotateY/, 'the centre card is rotated away from the viewer');
});

test('nothing in the scene sits on top of anything else', () => {
  // I could not look at this in a browser, so the composition is checked as
  // arithmetic. The first version put the phone at right:2.6% width:19% and the
  // right card at right:4.5% width:32%, which buried 17% of the card under the
  // phone — invisible in a diff, obvious on a screen.
  //
  // Bands are read from the stylesheet so the test tracks the real numbers
  // rather than a copy of them.
  const num = (sel, prop) => {
    const body = css.match(new RegExp(`\\${sel} \\{([^}]*)\\}`))?.[1]
      ?? css.slice(css.indexOf(`${sel} {`), css.indexOf('}', css.indexOf(`${sel} {`)));
    const m = body.match(new RegExp(`${prop}:\\s*([\\d.]+)%`));
    assert.ok(m, `${sel} has no ${prop} percentage`);
    return Number(m[1]);
  };
  const cardW = num('.hgo-card', 'width');
  const leftIn = num('.card-left', 'left');
  const rightIn = num('.card-right', 'right');
  const phoneIn = num('.hgo-phone', 'right');
  const phoneW = num('.hgo-phone', 'width');

  const left = [leftIn, leftIn + cardW];
  const right = [100 - rightIn - cardW, 100 - rightIn];
  const phone = [100 - phoneIn - phoneW, 100 - phoneIn];
  const overlaps = (a, b) => a[0] < b[1] && b[0] < a[1];

  assert.ok(!overlaps(right, phone),
    `the right card (${right.map((n) => n.toFixed(1))}%) runs under the phone (${phone.map((n) => n.toFixed(1))}%)`);
  assert.ok(!overlaps(left, phone), 'the left card runs under the phone');
  // The outer cards are allowed to meet the centre card horizontally, but only
  // if they are separated vertically. They are: the arc sits above it.
  const outerTop = num('.card-center', 'top');
  assert.ok(outerTop > 55, 'the centre card is not below the arc, so the three cards collide');
});

test('the glass has a specular edge and a frosted backing, not a flat tint', () => {
  const card = css.match(/\.hgo-card \{([^}]*)\}/)[1];
  assert.match(card, /backdrop-filter:\s*blur/, 'the panels are not frosted, so labels will be unreadable over the beams');
  assert.match(card, /border:\s*1px solid var\(--holo-card-edge\)/, 'the panels have no specular edge');
  assert.match(card, /inset/, 'there is no light-catching inner rim');
  // The edge brightens on hover/focus — the brief's "brighten as the cursor moves".
  assert.match(css, /\.hgo-card:hover,\s*\n?\.hgo-card:focus-visible \{[^}]*--holo-card-edge-hot/,
    'the edge does not brighten when the cursor approaches');
});

test('the beams hold a pin in mid-air, and the ripples lie in the map face', () => {
  const d = new JSDOM(html).window.document;
  const beams = [...d.querySelectorAll('.hgo-beam')];
  assert.equal(beams.length, 3, `expected a beam under each of the 3 pins, found ${beams.length}`);
  for (const beam of beams) {
    assert.match(beam.getAttribute('style'), /--x:/, 'a beam has no position');
  }
  const ripples = d.querySelectorAll('.hgo-ripple');
  assert.ok(ripples.length >= 2, 'no arrival ripple');
  // The ring is an ellipse because it lands on a plane seen at an angle. A
  // circle here breaks the projection instantly.
  assert.match(css, /\.hgo-ripple \{([^}]*)\} scale: 1 0\.62|scale:\s*1 0\.62/,
    'the arrival ripple is circular, so it floats above the map instead of lying in it');
});

test("the brief's anti-cliché rules are enforced, not just intended", () => {
  // No scanlines. The one moving band is a soft gradient, and "scanline" as a
  // repeating-linear-gradient or a hard 1px line is the fake-sci-fi tell.
  const holo = css.slice(css.indexOf('holographic panel'), css.indexOf('/* --------------------------------------------------------------- sections */'));
  assert.doesNotMatch(holo, /repeating-linear-gradient\(0deg|repeating-linear-gradient\(90deg,\s*transparent/i,
    'a scanline pattern crept into the hologram');
  // No green. The palette is warm white, amber, sky blue.
  assert.doesNotMatch(holo, /#0f0|#00ff00|rgba\(0,\s*255|rgb\(0,\s*255/i,
    'neon green is back');
  // Text over light gets a backing pill rather than floating bare.
  assert.match(css, /\.hgo-eta \{[^}]*background: var\(--holo-pill\)/,
    'ETA text floats over the light with no backing');
  assert.match(css, /\.hgo-readout-acc \{[^}]*background: var\(--holo-pill\)/,
    'accuracy text floats over the light with no backing');
});

/* ------------------------------------------------------- the page's water */

test('a page-wide canvas spans the site, not just the hero box', () => {
  const canvas = page.getElementById('page-ripple');
  assert.ok(canvas, 'the page-wide ripple canvas is missing');
  assert.equal(canvas.parentElement.id, 'home-screen',
    'the page ripple must cover the whole marketing page, so it belongs to #home-screen');
  assert.ok(!page.getElementById('hero-3d').contains(canvas),
    'the page ripple must not be nested inside the hero card');
  assert.equal(canvas.getAttribute('aria-hidden'), 'true', 'decoration must not reach a screen reader');

  const rule = css.match(/\.home-page-ripple\s*\{([^}]*)\}/);
  assert.ok(rule, '.home-page-ripple rule is missing');
  assert.match(rule[1], /position:\s*fixed/, 'the ripple must follow the cursor while the page scrolls');
  assert.match(rule[1], /pointer-events:\s*none/, 'a full-page overlay must never eat clicks');
  assert.match(rule[1], /z-index:\s*-1/, 'it must sit behind the copy it is drawn under');
});

test('page ripple spawns rings from raw viewport coordinates and settles', () => {
  const h = harness();
  h.move(650, 140);
  h.pump();
  assert.ok(h.strokes.length + h.fills.length > 0, 'no ripple was painted');
  // The loop must stop when the rings have faded: a permanent rAF on a
  // marketing page is a laptop fan at idle.
  h.pump(400);
  assert.equal(h.frames.length, 0, 'the animation loop kept scheduling frames after settling');
});

test('the page ripple is painted cheaply enough to scroll smoothly', () => {
  // The painter must not allocate a gradient per ripple.
  const painter = source.slice(source.indexOf('function paintRipples'), source.indexOf('const HERO_MEMBERS'));
  assert.ok(painter.length > 200, 'paintRipples is defined');
  assert.doesNotMatch(painter, /createRadialGradient/, 'the painter allocates a gradient per ring again');
  assert.match(painter, /\.stroke\(\)/, 'rings are stroked, not filled');

  // The full-viewport canvas must stay at 1x. There is exactly one sizer left,
  // because the in-card canvas went with the diorama.
  const sizers = [...source.matchAll(/const dpr = Math\.min\(window\.devicePixelRatio \|\| 1, (\d)\)/g)].map((m) => m[1]);
  assert.deepEqual(sizers, ['1'], 'the page canvas must be capped at 1x, and it is the only canvas');

  const maxRings = Number(source.match(/const MAX_RIPPLES = (\d+);/)[1]);
  const throttle = Number(source.match(/const MOVE_THROTTLE_MS = (\d+);/)[1]);
  assert.ok(maxRings <= 8, `${maxRings} live rings is too many for a full-screen canvas`);
  assert.ok(throttle >= 90, `${throttle}ms between spawns reintroduces the stutter`);
});

test('page ripple ignores touch pointers so a tap does not leave a ring behind', () => {
  const h = harness();
  const before = h.fills.length + h.strokes.length;
  const ev = new h.window.MouseEvent('pointermove', { clientX: 100, clientY: 100, bubbles: true });
  Object.defineProperty(ev, 'pointerType', { value: 'touch' });
  h.doc.getElementById('home-screen').dispatchEvent(ev);
  h.pump();
  assert.equal(h.fills.length + h.strokes.length, before, 'a touch pointer spawned a page ripple');
});

test('reduced motion drops the page water', () => {
  const h = harness({ reducedMotion: true });
  assert.equal(h.ripple.ripple, false);
  assert.equal(h.doc.getElementById('page-ripple').hidden, true);
  h.move(700, 120);
  assert.equal(h.frames.length, 0, 'a rAF frame was scheduled despite reduced-motion');
});

/* ------------------------------------------------- interactive selection */

test('hovering a pin previews that member everywhere', () => {
  const h = harness();
  const card = h.doc.getElementById('hero-3d-card');
  const pin = card.querySelector('[data-hero-member="aarav"]');
  assert.equal(card.dataset.heroFocus, 'priya', 'unexpected initial selection');

  pin.dispatchEvent(new h.window.MouseEvent('pointerenter', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'aarav', 'hover did not move the selection');
  assert.equal(card.querySelector('[data-hero-readout] b').textContent, 'Aarav');
  assert.match(card.querySelector('[data-hero-caption]').textContent, /Aarav is sharing from School/);
  assert.ok(card.querySelector('.hgo-phone-pin.p1').classList.contains('is-active'),
    'the Aarav pin is not marked active');
});

test('leaving a pin restores the committed choice', () => {
  const h = harness();
  const card = h.doc.getElementById('hero-3d-card');
  const pin = card.querySelector('[data-hero-member="dev"]');

  pin.dispatchEvent(new h.window.MouseEvent('pointerenter', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'dev');
  pin.dispatchEvent(new h.window.MouseEvent('pointerleave', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'priya', 'hover leaked into the committed state');
});

test('clicking a pin commits it, and the styles follow', () => {
  const h = harness();
  const card = h.doc.getElementById('hero-3d-card');
  const pin = card.querySelector('[data-hero-member="dev"]');

  pin.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'dev');
  assert.equal(pin.getAttribute('aria-pressed'), 'true');
  assert.equal(card.querySelector('[data-hero-member="priya"]').getAttribute('aria-pressed'), 'false');
  assert.ok(pin.classList.contains('is-active'));

  // Mousing away must not undo a click.
  pin.dispatchEvent(new h.window.MouseEvent('pointerleave', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'dev', 'the committed choice was lost on leave');
});

test('clicking a pin on the phone screen selects that member', () => {
  const h = harness();
  const card = h.doc.getElementById('hero-3d-card');
  card.querySelector('[data-hero-jump="aarav"]')
    .dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'aarav');
  assert.equal(card.querySelector('[data-hero-readout] b').textContent, 'Aarav');
  assert.equal(card.querySelector('[data-hero-acc]').textContent, '±18 m',
    'the accuracy chip did not follow the selection');
});

test('the readout and caption are seeded, not blank, before any interaction', () => {
  const d = new JSDOM(html).window.document;
  const readout = d.querySelector('[data-hero-readout]');
  assert.ok(readout.querySelector('b').textContent.trim(), 'the readout has no name');
  assert.ok(readout.querySelector('small').textContent.trim(), 'the readout has no place');
  assert.match(d.querySelector('[data-hero-caption]').textContent, /is sharing from/);
});

test('reduced motion keeps the picking, drops the motion', () => {
  const h = harness({ reducedMotion: true });
  const card = h.doc.getElementById('hero-3d-card');
  card.querySelector('[data-hero-member="dev"]')
    .dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'dev',
    'reduced-motion users lost the member picking');
});

test('the phone screen keeps its three pins and the inlined globe', () => {
  const d = new JSDOM(html).window.document;
  assert.equal(d.querySelectorAll('[data-hero-jump]').length, 3, 'the phone lost a pin');
  // The globe must stay inline: an <img> cannot see theme tokens.
  assert.ok(d.querySelector('.hgo-map path'), 'the hero globe is no longer inlined');
});

/* -------------------------------------------------------------- parallax */

test('the pointer separates the three planes by different amounts', () => {
  const t = tiltHarness();
  assert.equal(t.card.style.getPropertyValue('--hgo-px'), '', 'the card was written before any pointer move');
  t.pointer('pointermove', 700, 400);   // bottom-right quadrant
  const px = Number(t.card.style.getPropertyValue('--hgo-px'));
  const py = Number(t.card.style.getPropertyValue('--hgo-py'));
  assert.ok(px > 0.2 && px <= 1, `--hgo-px should be positive on the right, got ${px}`);
  assert.ok(py > 0.2 && py <= 1, `--hgo-py should be positive at the bottom, got ${py}`);

  // And the stylesheet multiplies each plane's own depth, which is the whole
  // mechanism. If one shared value were used the planes would move together.
  const plane = css.match(/\.hgo-plane \{([^}]*)\}/)[1];
  assert.match(plane, /calc\(var\(--hgo-px[^)]*\) \* var\(--hgo-depth\)/, 'the planes do not scale the pointer by depth');
});

test('every pointer position moves the scene, including the last one', () => {
  // Regression: the first version dropped any pointermove inside a 16ms window
  // to save layout work. That sounds harmless and is not — the *last* move of a
  // gesture is the one that decides where the scene rests, and it was the one
  // most likely to be dropped, so the projection settled a few degrees away
  // from the pointer. Worse, the first attempted fix cached nothing, so every
  // move was measured against whatever box the first handler call had seen.
  const t = tiltHarness();
  const seen = [];
  for (const [x, y] of [[80, 60], [720, 60], [80, 400], [720, 400], [400, 225]]) {
    // The clock does not advance between these events. If any time-based
    // throttle returns, the later positions are dropped and the assertions
    // below fail — which is exactly what happened in the browser.
    t.clock.t += 0;
    t.pointer('pointermove', x, y);
    seen.push([Number(t.card.style.getPropertyValue('--hgo-px')),
      Number(t.card.style.getPropertyValue('--hgo-py'))]);
  }
  const corners = seen.slice(0, 4);
  assert.equal(new Set(corners.map((c) => c.join(','))).size, 4,
    'two pointer positions produced the same parallax, so moves are being dropped');
  // ...and the four quadrants must have the four expected signs.
  assert.ok(corners[0][0] < 0 && corners[0][1] < 0, 'top-left should be negative on both axes');
  assert.ok(corners[1][0] > 0 && corners[1][1] < 0, 'top-right should be positive x, negative y');
  assert.ok(corners[2][0] < 0 && corners[2][1] > 0, 'bottom-left should be negative x, positive y');
  assert.ok(corners[3][0] > 0 && corners[3][1] > 0, 'bottom-right should be positive on both axes');
  // Centre parks it in the middle.
  assert.deepEqual(seen[4], [0, 0], 'the centre of the scene is not the neutral position');
});

test('the parallax recentres when the pointer leaves', () => {
  const t = tiltHarness();
  t.pointer('pointermove', 700, 400);
  t.pointer('pointerleave', 700, 400);
  assert.equal(t.card.style.getPropertyValue('--hgo-px'), '0');
  assert.equal(t.card.style.getPropertyValue('--hgo-py'), '0');
});

test('the parallax ignores touch and does not run a frame loop', () => {
  const t = tiltHarness();
  t.pointer('pointermove', 700, 400, 'touch');
  assert.equal(t.card.style.getPropertyValue('--hgo-px'), '',
    'a touch pointer moved the scenery under the scroll gesture');
  // No rAF: the stylesheet's transition is the easing. A loop here would run
  // for the life of the page.
  assert.doesNotMatch(tiltSrc, /requestAnimationFrame/, 'tilt.js gained a frame loop');
});

test('reduced motion leaves the hologram still but keeps the cards', () => {
  const t = tiltHarness({ reducedMotion: true });
  assert.equal(t.api.tilt, false);
  t.pointer('pointermove', 700, 400);
  assert.equal(t.card.style.getPropertyValue('--hgo-px'), '', 'the scene still moves under reduced motion');

  const h = harness({ reducedMotion: true });
  const card = h.doc.getElementById('hero-3d-card');
  card.querySelector('[data-hero-member="dev"]')
    .dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'dev', 'reduced-motion users lost the member picking');
});

test('the parallax stops doing work when the hero is off-screen', () => {
  assert.match(tiltSrc, /new window\.IntersectionObserver/, 'nothing stops the parallax off-screen');
  assert.match(tiltSrc, /if \(!visible\) return;/, 'pointer moves are still handled off-screen');
});

/* --------------------------------------------------- modules and caching */

test('the hover tilt module is cached, and the retired ones are gone', () => {
  const sw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  assert.match(sw, /'\/js\/hero\.js'/, 'hero.js is missing from the SW shell');
  assert.match(sw, /'\/js\/tilt\.js'/, 'tilt.js is missing from the SW shell');
  // diorama.js and sun.js were replaced by tilt.js. A stale precache entry
  // means the SW 404s an asset every install.
  assert.doesNotMatch(sw, /diorama\.js/, 'sw.js still precaches the removed diorama.js');
  assert.doesNotMatch(sw, /sun\.js/, 'sw.js still precaches the removed sun.js');
});

test('the modules are loaded as modules, not inline (CSP forbids inline script)', () => {
  assert.match(html, /<script type="module" src="\/js\/hero\.js">/);
  assert.match(html, /<script type="module" src="\/js\/tilt\.js">/);
  assert.ok(!/<script>(?![^]*?<\/script>\s*<\/body>)/.test(html), 'index.html gained an inline script');
});

test('the phone keeps its three pins and the inlined globe', () => {
  const d = new JSDOM(html).window.document;
  assert.equal(d.querySelectorAll('[data-hero-jump]').length, 3, 'the phone lost a pin');
  assert.ok(d.querySelector('.hgo-map path'), 'the hero globe is no longer inlined');
});

test('the route line actually joins the pins it is drawn between', () => {
  // This is the bug the user reported twice: "the point of the line is still
  // not visible". The line and the dots were in two different coordinate
  // spaces. The paths were written in the inset route box's 0-100 units; the
  // pins were placed as percentages of the whole scene. So the line started
  // ~63px short of its start pin and ended ~22px short of its end pin, and the
  // transit dot sat 10 units off its own trail. It read as a stray stroke.
  //
  // Guard both halves of that: the box must not be inset (or the units stop
  // being scene percentages), and every path endpoint must equal a pin.
  const box = css.match(/\.hgo-routes \{([^}]*)\}/);
  assert.ok(box, 'no .hgo-routes rule');
  assert.match(box[1], /inset:\s*0\b/,
    'the route box is inset again, so its 0-100 units are not scene percentages and the line cannot meet the pins');

  const d = new JSDOM(html).window.document;
  // Pins, as declared on the beams. This is the single source of truth for
  // where a point of interest is.
  const pinAt = {};
  for (const beam of d.querySelectorAll('.hgo-beam')) {
    const cls = [...beam.classList].find((c) => c.startsWith('beam-'));
    const x = beam.getAttribute('style').match(/--x:\s*([\d.]+)%/);
    const y = beam.getAttribute('style').match(/--y:\s*([\d.]+)%/);
    assert.ok(x && y, `${cls} has no position`);
    pinAt[cls.replace('beam-', '')] = [Number(x[1]), Number(y[1])];
  }

  const paths = [...d.querySelectorAll('.hgo-routes path')];
  assert.ok(paths.length >= 2, 'expected a live route and a ghost trail');
  const firstPoint = (dstr) => {
    const m = dstr.match(/^M\s*([\d.-]+)[ ,]+([\d.-]+)/);
    assert.ok(m, `path does not start with M: ${dstr.slice(0, 20)}`);
    return [Number(m[1]), Number(m[2])];
  };
  const lastPoint = (dstr) => {
    const nums = [...dstr.matchAll(/(-?[\d.]+)[ ,]+(-?[\d.]+)/g)];
    const last = nums.at(-1);
    return [Number(last[1]), Number(last[2])];
  };

  for (const path of paths) {
    const dstr = path.getAttribute('d');
    const start = firstPoint(dstr);
    // Both paths are drawn from home. A path that does not begin at a real pin
    // is a line with nothing at one end.
    assert.deepEqual(start, pinAt.home,
      `a route path starts at ${start.join(',')} but the home pin is at ${pinAt.home.join(',')} — the line does not touch the thing it comes from`);
  }

  // The live route must END at the transit marker, because the marker is what
  // "where this person is right now" means. That is the whole point of the line.
  const marker = d.querySelector('.hgo-marker');
  const mx = marker.getAttribute('style').match(/--x:\s*([\d.]+)%/)[1];
  const my = marker.getAttribute('style').match(/--y:\s*([\d.]+)%/)[1];
  const live = d.querySelector('.hgo-route');
  assert.deepEqual(lastPoint(live.getAttribute('d')), [Number(mx), Number(my)],
    'the live route does not end at the transit marker, so it points at nothing');

  // And the ghost trail — where they have been — must end at the same place,
  // so the two paths read as one continuous movement rather than two strokes.
  assert.deepEqual(lastPoint(d.querySelector('.hgo-ghost').getAttribute('d'))[0],
    Number(mx), 'the ghost trail does not meet the transit marker');
});

test('a pin has a solid head, not only a cone of light', () => {
  // The line has to land on something with an edge. A 55%-alpha gradient has
  // no edge, which is why the line looked like it stopped in mid-air even
  // once its geometry was right.
  assert.match(css, /\.hgo-beam::after \{[^}]*border-radius:\s*50%[^}]*background:\s*var\(--holo-route\)/,
    'the pins have no solid head for the route to terminate on');
  // The stroke has to survive the 13:7 stretch of preserveAspectRatio="none",
  // or horizontal runs are ~3x thinner than vertical ones.
  assert.match(css, /\.hgo-route \{[^}]*vector-effect:\s*non-scaling-stroke/,
    'the route stroke scales with the stretched viewBox, so it thins out on horizontal runs');
  const w = Number(css.match(/\.hgo-route \{[^}]*stroke-width:\s*([\d.]+)/)[1]);
  assert.ok(w >= 2, `the route stroke is ${w}px — a hairline does not read as a route`);
});
