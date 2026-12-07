/**
 * The hero diorama: camera, sun path, selection, and the page-wide water.
 *
 * This is the one interactive thing on the marketing page, and every failure
 * mode is silent — a missing id, a thrown error in the rAF loop, a sun that
 * never leaves its seed value, or a camera that keeps animating on a hidden
 * page all look identical to a user: "it just doesn't move". These tests drive
 * the real modules and pin the behaviours rather than the markup.
 *
 * Three of them are worth calling out because they encode bugs that were
 * already fixed once:
 *
 *   · the ripple is painted as stroked annuli at 1x, never gradient discs at
 *     2x — that was the scroll lag
 *   · the page ripple ignores touch, so a tap does not leave a ring behind
 *   · the loop always stops, so no rAF runs forever on a marketing page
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
const dioramaSrc = fs.readFileSync(path.join(ROOT, 'public/js/diorama.js'), 'utf8');
const sunSrc = fs.readFileSync(path.join(ROOT, 'public/js/sun.js'), 'utf8');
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

  // getContext() returns a new object per call, so the page surface gets its own
  // context. `fills`/`strokes` are captured in closure, which is what lets the
  // assertions see paint activity from either surface. The painter strokes
  // annuli rather than filling gradient discs, so the double has to record
  // strokeStyle/stroke() or it reports "nothing painted" for a working canvas.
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
  // The self-init at the bottom of the module already ran with the same DOM.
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

/**
 * Boot diorama.js in a jsdom realm with manual rAF.
 *
 * The camera is the interesting half of this feature, and every one of its
 * behaviours (damping, detents, clamping, stopping) is a number, not a pixel —
 * so this drives the real class rather than asserting on the stylesheet.
 */
function cameraHarness({ reducedMotion = false } = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  const frames = [];
  window.requestAnimationFrame = (cb) => { frames.push(cb); return frames.length; };
  window.cancelAnimationFrame = () => {};
  window.matchMedia = () => ({
    matches: reducedMotion,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  });
  window.Element.prototype.getBoundingClientRect = () => RECT;
  window.IntersectionObserver = class { observe() {} disconnect() {} };
  const factory = new window.Function(
    'window', 'document',
    `${dioramaSrc.replace(/^export /gm, '')}; return { initDiorama, Damped };`,
  );
  const mod = factory(window, window.document);
  const api = mod.initDiorama(window.document);
  const doc = window.document;
  const card = doc.getElementById('hero-3d-card');
  const scene = doc.getElementById('hero-3d');
  const pump = (n = 400) => {
    let t = 0;
    for (let i = 0; i < n && frames.length; i += 1) { t += 16; frames.shift()(t); }
  };
  const pointer = (type, x, y, target = scene) => {
    const ev = new window.MouseEvent(type, { clientX: x, clientY: y, bubbles: true, button: 0 });
    target.dispatchEvent(ev);
    return ev;
  };
  return { dom, window, doc, api, card, scene, frames, pump, pointer, Damped: mod.Damped };
}

/* ------------------------------------------------------------------ markup */

test('the diorama is built from the parts the style depends on', () => {
  const d = new JSDOM(html).window.document;
  for (const id of ['hero-3d', 'hero-3d-card']) {
    assert.ok(d.getElementById(id), `missing #${id}`);
  }
  // The physical model: a board with a paper edge, terrain, buildings, water.
  for (const sel of ['.dio-board', '.dio-plinth', '.dio-plate', '.dio-park', '.dio-river',
    '.dio-lake', '.dio-town', '.dio-landmark', '.dio-breadcrumb']) {
    assert.ok(d.querySelector(sel), `${sel} is missing`);
  }
  assert.ok(d.querySelectorAll('.dio-house').length >= 8, 'the town is too sparse to read as a town');
  assert.ok(d.querySelectorAll('.dio-tree').length >= 4, 'no trees anywhere on the board');

  // Two axes: the board turns with the camera, the buildings keep north.
  const board = d.querySelector('.dio-board');
  assert.equal(board.getAttribute('data-tilt'), '', 'the board has no data-tilt hook');
  for (const sel of ['.dio-terrain', '.dio-town', '.dio-breadcrumb', '.dio-pins']) {
    assert.ok(d.querySelector(`${sel}[data-orbit]`), `${sel} does not orbit with the compass`);
  }

  // The gimbal is two real controls, not a picture.
  const dial = d.querySelector('[data-gimbal-dial]');
  assert.ok(dial, 'the gimbal dial is missing');
  assert.equal(dial.getAttribute('role'), 'slider');
  assert.equal(dial.getAttribute('tabindex'), '0', 'the dial cannot be reached by keyboard');
  assert.ok(d.querySelector('[data-gimbal-tilt]'), 'the tilt control is missing');
});

test('nothing decorative is exposed to a screen reader, and the pins are buttons', () => {
  const d = new JSDOM(html).window.document;
  const board = d.querySelector('.dio-board');
  assert.equal(board.getAttribute('aria-hidden'), 'true',
    'the model is decoration; the facts live in the pins and the phone');

  const pins = [...d.querySelectorAll('[data-hero-member]')];
  assert.equal(pins.length, 3, `expected 3 pins, found ${pins.length}`);
  for (const pin of pins) {
    assert.equal(pin.tagName, 'BUTTON', `${pin.className} is not a button`);
    assert.ok(pin.getAttribute('aria-pressed') !== null, 'a pin is missing aria-pressed');
  }
  const wrapper = d.querySelector('.home-preview');
  assert.equal(wrapper.getAttribute('aria-hidden'), null,
    'the preview is aria-hidden, so its buttons are unreachable');
});

test('the gimbal is above the board in the stacking order', () => {
  // It sits at z-index 6 inside the card; the board is at 1. If this inverts,
  // the control is unclickable and looks like it is "not working".
  const gimbal = css.match(/\.dio-gimbal \{([^}]*)\}/);
  assert.ok(gimbal, '.dio-gimbal rule is missing');
  const z = Number(gimbal[1].match(/z-index:\s*(\d+)/)[1]);
  const stage = css.match(/\.dio-stage \{([^}]*)\}/);
  const stageZ = Number(stage[1].match(/z-index:\s*(\d+)/)[1]);
  assert.ok(z > stageZ, `the gimbal (${z}) is buried under the board (${stageZ})`);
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

/* ------------------------------------------------------------- the camera */

test('dragging the board orbits it, and releasing lets it coast', () => {
  const c = cameraHarness();
  c.pointer('pointerdown', 400, 300);
  c.pointer('pointermove', 300, 300); // 100px left
  c.pump(60);
  const orbit = c.api.orbit;
  assert.ok(orbit.value > 5, `the board did not orbit (orbit=${orbit.value})`);
  // Releasing mid-drag leaves velocity behind, so a flick keeps drifting.
  c.pointer('pointerup', 300, 300);
  const atRelease = orbit.value;
  c.pump(120);
  assert.ok(Math.abs(orbit.value) >= Math.abs(atRelease),
    'the camera snapped back instead of coasting to a stop');
});

test('the camera is clamped so the back of the board is never shown', () => {
  const c = cameraHarness();
  c.pointer('pointerdown', 400, 300);
  for (let i = 0; i < 12; i += 1) c.pointer('pointermove', 400 - i * 80, 300);
  c.pump(400);
  assert.ok(c.api.orbit.value >= -46.01 && c.api.orbit.value <= 46.01,
    `orbit escaped its clamp: ${c.api.orbit.value}`);
  assert.ok(c.api.pitch.value >= -6.01 && c.api.pitch.value <= 52.01,
    `pitch escaped its clamp: ${c.api.pitch.value}`);
});

test('the tilt control snaps between plan and diorama with an overshoot', () => {
  const c = cameraHarness();
  const btn = c.doc.querySelector('[data-gimbal-tilt]');
  // Starts at the diorama detent.
  assert.ok(c.api.pitch.value > 30, `expected the diorama pitch, got ${c.api.pitch.value}`);
  btn.dispatchEvent(new c.window.MouseEvent('click', { bubbles: true }));
  // Sample every frame while it travels: a detent that only eases in has no
  // "click". The spring must pass *through* the stop and come back.
  const seen = [];
  let frames = 0;
  for (let i = 0; i < 300 && c.frames.length; i += 1) {
    seen.push(c.api.pitch.value);
    c.frames.shift()(i * 16);
    frames += 1;
  }
  const min = Math.min(...seen);

  // It must overshoot — that is the "click" — but by a *weighted mechanism*
  // amount. The first spring here was underdamped enough to throw the camera
  // 17 degrees past the stop, which reads as a broken toy; the band below is
  // the difference between a detent and a bounce, and it is not a matter of
  // taste that a test can skip.
  const overshoot = -min;
  assert.ok(overshoot > 0.5, `the spring never overshot the plan stop (${overshoot.toFixed(2)}°)`);
  assert.ok(overshoot < 5, `the detent overshoots by ${overshoot.toFixed(1)}° — that is a bounce, not a stop`);
  // And it seats quickly. 368ms in a browser (16.7ms frames); the epsilon
  // costs a few extra frames at the tail, which is why the budget is generous
  // past the felt duration rather than tight around it. A second would wobble.
  assert.ok(frames * 16 < 1000, `the camera took ${frames * 16}ms to seat`);
  c.pump(400);
  assert.equal(Math.round(c.api.pitch.value), 0, 'the camera did not settle on the plan detent');
  assert.equal(c.doc.querySelector('[data-gimbal-label]').textContent, 'Plan');
});

test('the camera writes one transform and stops', () => {
  const c = cameraHarness();
  // At rest, nothing is scheduled.
  assert.equal(c.frames.length, 0, 'the camera scheduled a frame before anyone asked it to move');
  c.pointer('pointermove', 500, 300);
  c.pump(600);
  assert.equal(c.frames.length, 0, 'the loop kept scheduling frames after the camera settled');
  const transform = css.match(/\.dio-board \{([^}]*)\}/)[1];
  assert.match(transform, /rotateX\(calc\(var\(--tilt-x/, 'the board does not read the camera transform');
});

test('the camera dial is a keyboard control', () => {
  const c = cameraHarness();
  const dial = c.doc.querySelector('[data-gimbal-dial]');
  dial.dispatchEvent(new c.window.KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
  c.pump(200);
  assert.ok(c.api.orbit.value > 0, 'the dial ignored the arrow keys');
  assert.equal(dial.getAttribute('aria-valuenow'), String(Math.round(c.api.orbit.value)),
    'the slider does not report its value');
});

test('reduced motion leaves the model still and the pins live', () => {
  const c = cameraHarness({ reducedMotion: true });
  assert.equal(c.api.camera, false);
  c.pointer('pointerdown', 400, 300);
  c.pointer('pointermove', 200, 300);
  c.pump(60);
  assert.equal(c.frames.length, 0, 'the camera moved under reduced motion');
  // The pointer-events rules must keep the pins clickable on a still board.
  const small = css.match(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n\}/);
  assert.match(small[1], /\.dio-board \{[^}]*pointer-events: none/,
    'a still board still swallows the page scroll');
  assert.match(small[1], /\.dio-pin \{ pointer-events: auto/,
    'reduced motion made the pins unclickable');
});

test('the Damped spring settles instead of approaching forever', () => {
  const c = cameraHarness();
  const D = c.Damped;
  const d = new D(0).to(100);
  let steps = 0;
  while (d.step() && steps < 1000) steps += 1;
  assert.ok(steps < 200, `the spring took ${steps} frames to settle`);
  assert.equal(d.value, 100, 'the spring stopped short of its target');
});

/* ---------------------------------------------------------------- the sun */

test('the sun follows the visitor\'s local clock, not a fixed mood', () => {
  const dom = new JSDOM('<div id="x"></div>', { url: 'http://localhost/' });
  const factory = new dom.window.Function(
    'window', 'document', `${sunSrc.replace(/^export /gm, '')}; return { sunAt, applySun, sunLabel };`,
  );
  const sun = factory(dom.window, dom.window.document);

  const noon = sun.sunAt(12);
  const evening = sun.sunAt(17.5);
  const night = sun.sunAt(23);

  // Midday: high, neutral, short shadows.
  assert.ok(noon.lift > 0.8, `the sun is not overhead at noon (lift ${noon.lift})`);
  assert.ok(noon.shade < 0.3, `shadows are long at noon (${noon.shade})`);

  // Golden hour: low, warm, long shadows. This is the brief's centrepiece.
  assert.ok(evening.shade > noon.shade * 2, 'the evening shadow is not longer than midday');
  assert.ok(evening.warmth > 0.8, `the evening light is not warm (${evening.warmth})`);

  // Night: the scene dims rather than going black.
  assert.ok(night.key < noon.key * 0.6, 'midnight is as bright as noon');
  assert.ok(night.dim > 0.5, 'the scene is not pulled down at night');

  // It has to be continuous: a jump at a keyframe boundary would flicker.
  let worst = 0;
  let prev = sun.sunAt(0).lift;
  for (let h = 0.05; h <= 24; h += 0.05) {
    const now = sun.sunAt(h).lift;
    worst = Math.max(worst, Math.abs(now - prev));
    prev = now;
  }
  assert.ok(worst < 0.05, `the light jumps between hours (max step ${worst.toFixed(3)})`);

  // And the words match the light.
  assert.equal(sun.sunLabel(12), 'midday');
  assert.equal(sun.sunLabel(17.5), 'golden hour');
  assert.equal(sun.sunLabel(23), 'lamp light');

  // applySun is what actually reaches the DOM.
  const el = dom.window.document.getElementById('x');
  sun.applySun(el, 17.5);
  assert.equal(el.style.getPropertyValue('--dia-light-a'), `${evening.angle}deg`);
  assert.equal(el.style.getPropertyValue('--dia-shade'), String(evening.shade));
  assert.ok(el.getAttribute('data-sun'), 'no data-sun flag, so night styling cannot apply');
});

test('the sun rig is a real token in every theme', () => {
  // check-theme enforces parity; this pins the six the renderer actually reads.
  const app = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');
  for (const name of ['--dia-light-a', '--dia-lift', '--dia-warmth', '--dia-key', '--dia-dim', '--dia-shade']) {
    const hits = app.match(new RegExp(`\\${name}:`, 'g')) || [];
    assert.equal(hits.length, 3, `${name} must be seeded in all three themes, found ${hits.length}`);
  }
  // The sun height is folded into brightness() on the roof pitch; the shade
  // token is multiplied into every drop-shadow offset.
  assert.match(css, /var\(--dia-lift/, 'nothing in the diorama reads the sun height');
  assert.match(css, /var\(--dia-shade/, 'nothing lengthens a shadow with the sun');
});

test('sun.js never polls faster than once a minute of real time', () => {
  // An interval of 16ms would be a per-frame loop for a value that changes
  // once a minute. 30000 is the chosen cadence.
  // The callback body contains commas, so anchor on the closing `}, NNNNN)`.
  const match = sunSrc.match(/setInterval\([\s\S]*?\},\s*(\d+)\)/);
  assert.ok(match, 'sun.js has no interval');
  assert.ok(Number(match[1]) >= 30000, `the sun polls every ${match[1]}ms`);
  assert.doesNotMatch(sunSrc, /requestAnimationFrame/, 'the sun is animating; it should only tick');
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
  assert.ok(card.querySelector('.home-phone-pin.p1').classList.contains('is-active'),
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
  assert.ok(d.querySelector('.home-phone-globe path'), 'the hero globe is no longer inlined');
});

/* ------------------------------------------------------ physical materials */

test('the model is lit by tokens rather than a filter chain', () => {
  // A filter over the whole card re-rasterises the scene on the GPU; a token
  // swap is a style recalc on a handful of elements.
  const card = css.match(/\.home-3d \{([^}]*)\}/)[1];
  assert.doesNotMatch(card, /filter:\s*(brightness|saturate|hue-rotate)/,
    'the card is being lit with a filter chain again');
  assert.match(css, /var\(--dia-key/, 'nothing reads the key light strength');
});

test('the clay, felt and water materials come from the theme, not literals', () => {
  // check-theme enforces this too; pinning it here means a regression names the
  // material that broke rather than a line number.
  for (const token of ['--dia-paper', '--dia-clay', '--dia-sage', '--dia-water', '--dia-wood']) {
    assert.ok(css.includes(`var(${token}`), `${token} is defined but never used`);
  }
  const plate = css.match(/\.dio-plate \{([^}]*)\}/)[1];
  assert.match(plate, /var\(--dia-paper\)/, 'the board is not paper-coloured');
});

test('the board has a visible paper edge from the camera angles it allows', () => {
  // The edge is what makes it read as a solid object. All four faces of the
  // plinth and three of the plate must exist, because the camera can orbit far
  // enough to expose every side.
  const d = new JSDOM(html).window.document;
  const faces = [...d.querySelectorAll('.dio-plinth-face')].map((el) => el.className);
  for (const dir of ['n', 'e', 's', 'w']) {
    assert.ok(faces.some((c) => c.includes(dir)), `the plinth has no ${dir} face`);
  }
  // And its thickness is driven by the camera, so it thickens as you look from
  // the side.
  assert.match(css, /--plate-edge/, 'the plate edge does not react to the camera');
  assert.match(dioramaSrc, /--plate-edge/, 'nothing ever writes the plate edge');
});

test('hero.js is cached by the service worker, and so are the new modules', () => {
  const sw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  for (const asset of ['/js/hero.js', '/js/diorama.js', '/js/sun.js']) {
    assert.match(sw, new RegExp(`'${asset.replace(/\//g, '\\/')}'`), `${asset} is missing from the SW shell`);
  }
});

test('the modules are loaded as modules, not inline (CSP forbids inline script)', () => {
  assert.match(html, /<script type="module" src="\/js\/hero\.js">/);
  assert.match(html, /<script type="module" src="\/js\/diorama\.js">/);
  assert.match(html, /<script type="module" src="\/js\/sun\.js">/);
  assert.ok(!/<script>(?![^]*?<\/script>\s*<\/body>)/.test(html), 'index.html gained an inline script');
});
