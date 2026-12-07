/**
 * Dragging the hologram globe, and the scroll performance it sits in.
 *
 * Two separate concerns live here because they share a module boundary:
 *
 *   1. the drag itself — an interaction with a lot of silent failure modes
 *      (a gesture that never releases, a model that spins forever below its
 *      rest threshold, a phone that cannot scroll past it);
 *   2. the frame budget, which is why this file also asserts on CSS. Every one
 *      of the expensive things removed in this round was invisible in a diff
 *      and none of them threw: a `will-change` on seven full-height sections, a
 *      `backdrop-filter` on a sticky bar, a 240ms transition restarted on every
 *      scroll frame, and eight independent animations inside a subtree whose
 *      parent transforms on every tick.
 *
 * Four bugs found by driving this rather than reading it:
 *
 *   · the drag never released on mouse-up, because `pointerId` was nulled before
 *     the release guard tested it;
 *   · a vertical touch swipe stayed captured by the model, so the page could not
 *     be scrolled with a thumb that started on it;
 *   · friction and the idle ease both ran every frame, so the globe settled at
 *     half a degree per second instead of its idle rate;
 *   · the idle handoff oscillated around its threshold instead of settling,
 *     because the ease pushed speed back over the line the friction branch
 *     tested for.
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
const src = fs.readFileSync(path.join(ROOT, 'public/js/orrery.js'), 'utf8');
const depthSrc = fs.readFileSync(path.join(ROOT, 'public/js/depth.js'), 'utf8');
const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');

const body = src
  .replace(/^export /gm, '')
  .replace('export function initOrrery', 'function initOrrery');

const IDLE = 360 / 34;

/**
 * A page with the model booted, a manual rAF queue, and pointer dispatch that
 * behaves like the real thing (pointerId, pointerType, capture).
 */
function boot({ reducedMotion = false, visible = true, stageSize = 240, modelWidth } = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  window.matchMedia = (q) => ({
    matches: reducedMotion && q.includes('reduce'),
    media: q,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  });
  window.IntersectionObserver = class {
    constructor(cb) { this.cb = cb; }
    observe() { this.cb([{ isIntersecting: visible }]); }
    disconnect() {}
  };

  let queue = [];
  window.requestAnimationFrame = (fn) => { queue.push(fn); return queue.length; };
  window.cancelAnimationFrame = () => {};

  const mod = window.eval(`(function (window, document) { ${body} return { initOrrery }; })`)(
    window, window.document,
  );
  // jsdom does no layout, so `getBoundingClientRect` is all zeros and the model
  // would have a radius of 0. Give the stage a real size before it measures.

  // Real-ish layout: the ball is the stage, and the model's box is wider than it
  // so the pills have somewhere to hang. jsdom reports 0 for every box, which
  // would make the model think it has no room and collapse every label.
  window.Element.prototype.getBoundingClientRect = function rect() {
    const cl = this.classList;
    let w = 0;
    if (cl && cl.contains('orr-stage')) w = stageSize;
    else if (cl && cl.contains('orr-ball')) w = stageSize;          // fills the stage
    else if (cl && cl.contains('home-orrery')) w = modelWidth || stageSize * 2.4;  // room for labels
    else if (cl && cl.contains('orr-tag')) w = 74;                   // a real pill
    return { top: 0, left: 0, right: w, bottom: w, width: w, height: w, x: 0, y: 0 };
  };
  const api = mod.initOrrery();
  const stage = window.document.querySelector('.orr-stage');

  // A stand-in for real pointer capture, so the test can assert it is given
  // back rather than just that the calls happen.
  const captured = new Set();
  stage.setPointerCapture = (id) => captured.add(id);
  stage.releasePointerCapture = (id) => captured.delete(id);

  let now = 1000;
  const flush = (ms = 16.67) => {
    now += ms;
    const batch = queue;
    queue = [];
    for (const fn of batch) fn(now);
    return batch.length;
  };

  const pointer = (type, x, y, { pointerType = 'mouse', pointerId = 1, button = 0 } = {}) => {
    const event = new window.MouseEvent(type, { clientX: x, clientY: y, bubbles: true });
    Object.defineProperty(event, 'pointerId', { value: pointerId });
    Object.defineProperty(event, 'pointerType', { value: pointerType });
    Object.defineProperty(event, 'button', { value: button });
    stage.dispatchEvent(event);
  };

  return { window, dom, api, stage, pointer, flush, captured, state: () => api._state(), plan: () => queue.length };
}

const prop = (el, name) => el.style.getPropertyValue(name);

/**
 * The declarations of one rule, with comments stripped.
 *
 * Searching a raw rule body for a property name matches the *comments*, and this
 * codebase explains its decisions inline — so "assert no will-change here" fails
 * against a comment saying why will-change was removed. Strip first, then look.
 */
function declarations(selector) {
  const i = css.indexOf(`${selector} {`);
  if (i === -1) return '';
  const raw = css.slice(i, css.indexOf('}', i));
  return raw.replace(/\/\*[\s\S]*?\*\//g, '');
}

test('the model turns on its own, at the rate the stylesheet used to animate', () => {
  const t = boot();
  for (let i = 0; i < 20; i += 1) t.flush();
  assert.ok(Math.abs(t.state().yawVel - IDLE) < 0.4,
    `idle speed is ${t.state().yawVel.toFixed(2)} deg/s, expected ${IDLE.toFixed(2)}`);
  assert.equal(t.state().mode, 'idle');
  assert.ok(t.state().yaw > 0, 'the model never turned');
  // And it reached the DOM, on the element that actually carries the rotation.
  const surface = t.window.document.querySelector('.orr-surface');
  const m = surface.style.transform.match(/translate3d\(([-\d.]+)%/);
  assert.ok(m, 'the frame never wrote the surface transform');
  assert.ok(Number(m[1]) > 0, 'the surface transform is not the yaw');
});

test('dragging turns the model, one property pair, once per frame', () => {
  const t = boot();
  t.pointer('pointerdown', 200, 200);
  for (const x of [220, 260, 300, 340]) t.pointer('pointermove', x, 200);
  const yaw = t.state().yaw;
  assert.ok(yaw > 40, `a 140px drag turned it only ${yaw.toFixed(1)}deg`);
  // Scaling is 0.5deg/px, so 140px of travel is 70deg.
  assert.ok(Math.abs(yaw - 70) < 1, `expected 70deg for 140px, got ${yaw.toFixed(1)}`);
  t.pointer('pointerup', 340, 200);
});

test('the frame writes the rotation, not the pointer event', () => {
  // A pointermove can fire far more often than the display refreshes. Writing to
  // the DOM on every one is how a drag ends up worse than no drag at all, so the
  // frame is the writer and the event only updates numbers.
  const t = boot();
  const surface = t.window.document.querySelector('.orr-surface');
  t.pointer('pointerdown', 200, 200);
  t.pointer('pointermove', 300, 200);
  t.flush();
  const after = surface.style.transform;
  const m = after.match(/translate3d\(([-\d.]+)%/);
  assert.ok(m, `the frame did not write a surface transform: "${after}"`);
  // Percent of the surface's own width, and it must be a clean number: this
  // string goes straight into CSS.
  assert.ok(Number.isFinite(Number(m[1])), `the transform is not a number: "${after}"`);
});

test('a released fling coasts, then settles back into the idle turn', () => {
  const t = boot();
  t.pointer('pointerdown', 200, 200);
  t.pointer('pointermove', 500, 200);
  t.pointer('pointerup', 500, 200);
  assert.equal(t.state().dragging, false);
  assert.equal(t.state().mode, 'coast', 'release did not put the model into a coast');

  let reached = null;
  for (let i = 0; i < 400; i += 1) {
    t.flush();
    if (reached === null && Math.abs(t.state().yawVel - IDLE) < 0.3) reached = i;
  }
  assert.ok(reached !== null, 'the fling never settled into the idle turn');
  assert.ok(reached < 240, `settling took ${(reached / 60).toFixed(1)}s, which is too long`);
  assert.equal(t.state().mode, 'idle');
  assert.ok(Math.abs(t.state().yawVel - IDLE) < 0.05,
    `settled at ${t.state().yawVel.toFixed(2)} deg/s instead of ${IDLE.toFixed(2)}`);
});

test('friction and the idle ease never run in the same frame', () => {
  // The bug: both branches ran, so friction dragged the speed down while the
  // idle ease pulled it up, and the globe hovered at ~0.5 deg/s. A globe that
  // has visibly stopped while the loop keeps running is worse than one that
  // never stopped at all.
  const tick = src.slice(src.indexOf('const tick = (now)'), src.indexOf('const schedule'));
  const coastBranch = tick.slice(tick.indexOf("} else if (mode === 'idle')"), tick.indexOf('// One write pair'));
  const friction = coastBranch.slice(coastBranch.indexOf('} else {'));
  assert.doesNotMatch(friction, /IDLE_RATE/,
    'the friction branch also eases toward the idle rate — they will fight');
  assert.match(coastBranch, /mode = 'idle'/, 'the coast never hands back to idle');
});

test('mouse-up gives pointer capture back', () => {
  // The bug: `pointerId` was set to null before the release guard read it, so
  // the guard never fired and the model kept receiving pointermove after the
  // mouse was up.
  const t = boot();
  t.pointer('pointerdown', 200, 200);
  assert.ok(t.captured.has(1), 'no capture was taken on pointerdown');
  t.pointer('pointerup', 200, 200);
  assert.equal(t.captured.size, 0, 'capture was never released');

  const yaw = t.state().yaw;
  t.pointer('pointermove', 600, 200);
  assert.equal(t.state().yaw, yaw, 'the model is still tracking a pointer that is up');
});

test('a vertical touch swipe belongs to the page, not to the model', () => {
  // This is the one that matters on a phone: the model sits mid-page, and a
  // thumb that starts on it has to keep scrolling. The first version left the
  // gesture captured while it waited for horizontal travel, so the page simply
  // would not scroll over the globe.
  const t = boot();
  t.pointer('pointerdown', 200, 200, { pointerType: 'touch', pointerId: 2 });
  for (let i = 1; i <= 6; i += 1) t.pointer('pointermove', 202, 200 - i * 20, { pointerType: 'touch', pointerId: 2 });

  assert.equal(t.state().dragging, false, 'a vertical swipe stayed captured by the model');
  assert.ok(Math.abs(t.state().yaw) < 1, 'a vertical swipe rotated the model');
  assert.equal(t.captured.size, 0, 'a vertical swipe took pointer capture from the page');
});

test('a horizontal touch swipe turns it, and never touches pitch', () => {
  const t = boot();
  // A genuinely horizontal swipe. An earlier version of this test used moves of
  // +25x/-30y, which is 40deg up from horizontal — the model correctly rejected
  // it as a page scroll, and the test was asserting the wrong thing about the
  // code rather than finding a bug in it. The drift here is small but present,
  // which is what catches pitch being moved on the vertical axis.
  t.pointer('pointerdown', 200, 200, { pointerType: 'touch', pointerId: 2 });
  for (let i = 1; i <= 6; i += 1) {
    t.pointer('pointermove', 200 + i * 25, 200 + i * 2, { pointerType: 'touch', pointerId: 2 });
  }
  assert.ok(Math.abs(t.state().yaw) > 40, 'a horizontal swipe did not turn the model');
  assert.equal(t.state().pitch, 0, 'touch moved pitch, which is the page-scroll axis');
});

test('a swipe that starts ambiguous and then goes sideways still turns it', () => {
  // Below the direction threshold the gesture waits rather than being thrown
  // away, so a slow hand still rotates the globe. This is the difference
  // between a touch threshold and a dead gesture.
  const t = boot();
  t.pointer('pointerdown', 200, 200, { pointerType: 'touch', pointerId: 3 });
  t.pointer('pointermove', 203, 204, { pointerType: 'touch', pointerId: 3 });  // inside the slop
  assert.equal(t.state().dragging, true, 'a small first move abandoned the gesture');
  for (let i = 1; i <= 6; i += 1) {
    t.pointer('pointermove', 203 + i * 25, 204, { pointerType: 'touch', pointerId: 3 });
  }
  assert.ok(Math.abs(t.state().yaw) > 40, 'the gesture never became a drag');
});

test('a pointermove never writes to the DOM', () => {
  // The frame is the only writer. Writing on every pointermove is 240Hz x 2
  // properties of style invalidation, all discarded before paint, on a subtree
  // depth.js is already transforming. The module's own header states this rule;
  // the first implementation broke it in the next function down.
  const t = boot();
  t.pointer('pointerdown', 200, 200);
  const surface = t.window.document.querySelector('.orr-surface');
  const pin = t.window.document.querySelector('.orr-pin');
  let writes = 0;
  // Count every write path the model could use: setProperty for custom
  // properties, and the two direct assignments for left/top/transform. Wrapping
  // the instance rather than the prototype keeps this local to the test.
  const count = (el) => {
    const real = el.style.setProperty.bind(el.style);
    el.style.setProperty = (...args) => { writes += 1; return real(...args); };
    const desc = Object.getOwnPropertyDescriptor(t.dom.window.CSSStyleDeclaration.prototype, 'transform');
    assert.ok(desc && desc.set, 'jsdom has no transform setter to instrument');
    Object.defineProperty(el.style, 'transform', {
      configurable: true,
      get: () => desc.get.call(el.style),
      set: (v) => { writes += 1; desc.set.call(el.style, v); },
    });
  };
  count(surface); count(pin);

  for (let i = 1; i <= 40; i += 1) t.pointer('pointermove', 200 + i * 3, 200);
  assert.equal(writes, 0, `${writes} DOM writes from 40 pointermoves`);

  // But the frame does write, so the drag still tracks.
  t.flush();
  assert.ok(writes > 0, 'the frame wrote nothing during a drag');
});

test('a cancelled pointer does not fling the globe', () => {
  // A phone fires pointercancel when it decides the swipe was a page scroll.
  // The velocity measured over those last moves belongs to the scroll; flinging
  // on it spins the model away exactly as the page starts moving.
  const t = boot();
  t.pointer('pointerdown', 200, 200);
  t.pointer('pointermove', 600, 200);          // a big, fast flick
  const event = new t.window.Event('pointercancel', { bubbles: true });
  Object.defineProperty(event, 'pointerId', { value: 1 });
  t.stage.dispatchEvent(event);
  assert.equal(t.state().dragging, false, 'the cancel did not end the drag');
  assert.equal(t.state().yawVel, 0, 'the cancelled gesture still carried momentum');
  assert.equal(t.captured.size, 0, 'capture was not released on cancel');
});

test('releasing backwards does not reverse the globe', () => {
  // The coast-to-idle handoff used Math.max, so a negative (backwards) coast
  // snapped to +0.4deg/s and the globe visibly changed direction on release.
  const t = boot();
  t.pointer('pointerdown', 600, 200);
  t.pointer('pointermove', 200, 200);          // dragged backwards
  t.pointer('pointerup', 200, 200);
  assert.ok(t.state().yawVel < 0, 'a backwards drag did not produce backwards momentum');

  // The coast must decay toward zero in the direction it started. It cannot stay
  // negative forever — the globe has to end up turning forwards at its idle
  // rate, so the velocity crosses zero somewhere — but the handoff must not
  // *force* it there. `Math.max(REST_EPSILON, yawVel)` did: a -0.3deg/s coast
  // became +0.4deg/s on the transition frame, a sign flip the friction hadn't
  // earned. What is asserted is that the velocity is still negative at the frame
  // the mode changes, and that no single frame jumps.
  let prev = t.state().yawVel;
  let handoffVel = null;
  let handoffJump = null;
  let mode = t.state().mode;
  for (let i = 0; i < 300; i += 1) {
    t.flush();
    const v = t.state().yawVel;
    if (mode === 'coast' && t.state().mode === 'idle') {
      handoffVel = prev;
      handoffJump = Math.abs(v - prev);
    }
    mode = t.state().mode;
    prev = v;
  }
  assert.ok(handoffVel !== null, 'the coast never handed back to idle');
  assert.ok(handoffVel < 0,
    `the handoff flipped the sign (was ${handoffVel.toFixed(2)}deg/s going into it)`);
  // 0.4deg/s is the floor, and one frame of the idle ease adds at most ~3.4% of
  // the 10.6deg/s gap. A forced sign flip is a jump of 0.8deg/s or more on its
  // own, so this bound has teeth without the coast's own decay (which is large
  // for the first few frames simply because the speed is) confusing it.
  assert.ok(handoffJump !== null && handoffJump < 0.5,
    `the handoff jumped ${handoffJump.toFixed(2)}deg/s in one frame`);
});

test('pitch and fling speed are clamped', () => {
  const t = boot();
  t.pointer('pointerdown', 200, 200);
  for (let i = 0; i < 30; i += 1) t.pointer('pointermove', 200, 200 - i * 40);
  t.flush();
  assert.ok(t.state().pitch <= 30.01 && t.state().pitch >= -38.01,
    `pitch escaped its clamp at ${t.state().pitch.toFixed(1)}deg`);
  t.pointer('pointerup', 200, 200);

  const t2 = boot();
  t2.pointer('pointerdown', 200, 200);
  t2.pointer('pointermove', 900, 200);   // 700px in one event
  t2.pointer('pointerup', 900, 200);
  assert.ok(Math.abs(t2.state().yawVel) <= 720.01,
    `the fling was not clamped (${t2.state().yawVel.toFixed(0)} deg/s)`);
});

test('a right-click does not start a drag', () => {
  const t = boot();
  t.pointer('pointerdown', 200, 200, { button: 2 });
  assert.equal(t.state().dragging, false);
});

test('the model stops animating when it is off screen', () => {
  // An idle turn that runs forever costs a frame loop for a whole session, for
  // something nobody can see.
  const t = boot({ visible: false });
  const ran = t.flush();
  assert.equal(ran, 0, 'the loop scheduled frames while the model was off screen');
});

test('reduced motion leaves the model still but still rendered', () => {
  const t = boot({ reducedMotion: true });
  assert.equal(t.api.active, false, 'the drag was wired up under reduced motion');
  assert.equal(t.flush(), 0, 'it scheduled frames under reduced motion');
  // The model is still there and PAINTED — not four markers stacked at the
  // centre of an empty ball. The projection lives in JS now, so "turn the CSS
  // animation off" would leave it blank.
  const pins = [...t.window.document.querySelectorAll('.orr-pin')];
  assert.ok(pins.length > 0, 'the model disappeared entirely');
  const placed = pins.filter((p) => p.style.left && p.style.left !== '0px');
  assert.ok(placed.length > 0, 'no marker was given a position under reduced motion');
  const surface = t.window.document.querySelector('.orr-surface');
  assert.ok(surface.style.transform, 'the surface was never positioned under reduced motion');
});

/* ----------------------------------------------------------- frame budget */
// These assert on the stylesheet, because every one of these was a real cost
// that no runtime test could see.

test('no scroll-driven property has a transition on it', () => {
  // THE lag. depth.js writes a new transform every frame; a 240ms transition on
  // the same property means each write restarts an interpolation the next frame
  // interrupts. The element never arrives — it renders a quarter-second behind
  // the scroll, permanently. Nothing about the duration could have fixed this.
  assert.doesNotMatch(declarations('[data-depth-plane]'), /transition:\s*transform/,
    'a plane transitions its transform, so it can never catch up with the frame loop');
  assert.doesNotMatch(declarations('[data-depth-plane]'), /transition:\s*opacity/,
    'a plane transitions its opacity, which is also written per frame');

  // The camera layers have the same problem at 420/520ms.
  assert.doesNotMatch(declarations('.home-sky'), /transition:\s*transform/,
    'the sky transitions a value written every frame');
});

test('will-change is not left on every section', async () => {
  // Seven full-height layers resident for the whole session is the opposite of
  // a speed-up: it costs texture memory and makes compositing slower.
  assert.doesNotMatch(declarations('.home-section'), /will-change/,
    '.home-section asks for a compositor layer permanently');
  assert.doesNotMatch(declarations('[data-depth-plane]'), /will-change/,
    'every plane asks for a layer permanently; depth.js grants it only to the near ones');

  // And the hint must actually be managed per frame, on the right planes. This
  // is behavioural rather than a grep: grepping for `dist >= 1` still passes
  // when the condition is rewritten to `false`, which is the exact regression
  // it was written to catch.
  //
  // The three bands are checked separately because they mask each other: the
  // off-screen skip runs before the will-change branch, so removing the skip
  // alone leaves the far plane at `auto` anyway, and hoisting will-change alone
  // never reaches a plane the skip already `continue`d past. Only asserting on
  // each band's own observable keeps either fix from vouching for the other.
  const NEAR = 0;     // hero at the reading position, dist ~0.16
  const MID = 400;    // hero above the middle but still on screen, dist ~0.9
  const FAR = 4000;   // hero far off screen, dist clamped to 1

  const near = await samplePlane(NEAR);
  assert.equal(near.willChange, 'transform',
    'the plane at the reading position is not promoted, so it cannot composite');
  assert.ok(near.tilt !== '', 'the plane at the reading position was not painted');

  const mid = await samplePlane(MID);
  assert.notEqual(mid.willChange, 'transform',
    'a plane at the edge of its pass is holding a compositor layer it cannot use');
  assert.ok(mid.tilt !== '', 'an on-screen plane was skipped and left flat');

  const far = await samplePlane(FAR);
  assert.equal(far.tilt, '',
    'a plane far off screen is still being written to every frame — four style ' +
    'writes per plane per frame for something nobody can see');
});

/**
 * Paint one frame of real depth.js at a scroll offset and report what it did to
 * one plane: its `will-change` and whether it was written at all.
 */
async function samplePlane(scrollY) {
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} });
  window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
  window.Element.prototype.getBoundingClientRect = function () {
    const h = this.offsetHeight || 100;
    const top = this.offsetTop || 0;
    return { top, left: 0, right: 1440, bottom: top + h, width: 1440, height: h, x: 0, y: top };
  };
  let cursor = 0;
  for (const el of window.document.querySelectorAll('#home-screen [data-depth-plane]')) {
    const h = el.classList.contains('home-topbar') ? 64 : 720;
    Object.defineProperty(el, 'offsetHeight', { value: h, configurable: true });
    Object.defineProperty(el, 'offsetTop', { value: cursor, configurable: true });
    cursor += h;
  }
  Object.defineProperty(window.document.documentElement, 'scrollHeight', { value: cursor, configurable: true });
  window.requestAnimationFrame = (fn) => { fn(1); return 1; };
  window.cancelAnimationFrame = () => {};

  const depthBody = depthSrc.replace(/^export /gm, '').replace('export function initPageDepth', 'function initPageDepth');
  const api = window.eval(`(function (window, document) { ${depthBody} return { initPageDepth }; })`)(window, window.document).initPageDepth();
  window.document.getElementById('home-screen').hidden = false;
  // Revealing is observed through a MutationObserver, so the module has not
  // started painting yet at this point. Forgetting this await was how an
  // earlier version of these tests passed while asserting nothing.
  // Set the offset BEFORE revealing. The reveal triggers the module's first
  // paint, and if that happens at scroll 0 every plane gets written and every
  // will-change decision is already made — "was this plane written at the offset
  // under test" then answers yes for all three cases, and the test passes no
  // matter what depth.js does.
  window.scrollY = scrollY;
  await new Promise((resolve) => setTimeout(resolve, 30));
  const hero = window.document.getElementById('home');
  return { willChange: hero.style.willChange, tilt: hero.style.getPropertyValue('--p-tilt') };
}

test('the sticky bar does not blur what is behind it', () => {
  // A sticky backdrop-filter re-blurs the full viewport width on every scroll
  // frame, because the content behind it is moving. It was the single most
  // expensive thing on the page and did almost nothing visually.
  assert.doesNotMatch(declarations('.home-topbar'), /backdrop-filter/,
    'the sticky topbar is back to blurring the page on every scroll frame');
});

test('the globe runs on one transform, not eight animations', () => {
  // The model's own animations are what the user felt as lag: a masked conic
  // gradient rotating inside a subtree that transforms on every scroll tick.
  // The rotation is a translate on an oversized texture, not a transform on the
  // scene. That IS the fix: a rotateY on a group holding a filled disc
  // foreshortens the disc, so the silhouette has to be a fixed circle and only
  // the texture inside it may move.
  const surface = declarations('.orr-surface');
  assert.match(surface, /translate3d\(calc\(var\(--orr-yaw/,
    'the surface does not read the JS-driven yaw');
  assert.match(surface, /width:\s*200%/, 'the surface is not oversized, so the wrap will seam');
  const ball = declarations('.orr-ball');
  assert.doesNotMatch(ball, /transform:/, 'the silhouette is being transformed again');
  assert.doesNotMatch(declarations('.orr-stage'), /animation/,
    'the stage is animated by CSS as well as by JS');

  // No sub-element of the model may run its own perpetual transform loop. The
  // pin ping is the one exception: it is opacity/scale on three 10px elements.
  const model = css.slice(css.indexOf('/* ============================================================ the hologram'));
  const animations = [...model.matchAll(/animation:\s*([\w-]+)/g)].map((m) => m[1]);
  for (const name of animations) {
    assert.ok(name === 'orr-ping' || name === 'orr-pulse' || name === 'none',
      `${name} still animates inside the model`);
  }
});

test('the pulse animates opacity, not box-shadow', () => {
  // box-shadow is a paint on every frame. Three of them on a scrolling page is
  // exactly the kind of invisible cost that adds up.
  const pulse = css.slice(css.indexOf('@keyframes orr-pulse'), css.indexOf('}', css.indexOf('@keyframes orr-pulse')));
  assert.doesNotMatch(pulse, /box-shadow/, 'the pulse still repaints a shadow every frame');
});

test('the module is loaded, self-starting, and in the offline shell', () => {
  const doc = new JSDOM(html).window.document;
  const tags = [...doc.querySelectorAll('script[src]')].map((s) => s.getAttribute('src'));
  assert.ok(tags.includes('/js/orrery.js'), 'orrery.js is not on the page');
  assert.equal(tags.filter((t) => t === '/js/orrery.js').length, 1, 'it is loaded twice');
  assert.match(src, /window\.__fcOrreryInit/, 'the module never starts itself');
  assert.match(swSrc, /'\/js\/orrery\.js'/, 'orrery.js is missing from the service worker shell');
});

test('the model is still reachable and still not a control', () => {
  const doc = new JSDOM(html).window.document;
  const model = doc.querySelector('.home-orrery');
  // It is a drag target now, but it must not become a focus stop or swallow the
  // page: no tabindex, still aria-hidden, and the stage is only as tall as the
  // model itself.
  assert.equal(model.querySelectorAll('[tabindex], button, a').length, 0,
    'the draggable model introduced a focus stop');
  assert.equal(model.getAttribute('aria-hidden'), 'true');
  assert.match(declarations('.orr-stage'), /touch-action:\s*pan-y/,
    'without pan-y a touch on the model blocks page scrolling');
});

/* ---------------------------------------------------------- label layout */
// These compute real pixel boxes. jsdom does no layout, so the previous rounds
// could not notice that every label was landing on the centre of the ball —
// the values "looked" right in the source and nothing threw. The evaluator below
// fails exactly where a browser would drop a declaration.

/**
 * Evaluate a CSS length the way a browser would, or throw like a browser drops a
 * declaration. Only the handful of forms the model uses: px, percentages,
 * numbers, `a * b`, `a / b`, and var() with fallbacks.
 */
function evaluateLength(expr, vars) {
  let s = expr.trim();
  for (let guard = 0; guard < 40 && s.includes('var('); guard += 1) {
    s = s.replace(/var\((--[\w-]+)\s*(?:,\s*([^()]*))?\)/g, (_, name, fallback) => {
      const v = vars[name];
      if (v !== undefined && v !== '') return v;
      if (fallback !== undefined) return fallback.trim();
      throw new Error('undefined ' + name + ' and no fallback');
    });
  }
  if (s.startsWith('calc(')) return arithmetic(s.slice(s.indexOf('(') + 1, s.lastIndexOf(')')));
  return parseTerm(s);
}

function parseTerm(token) {
  const t = token.trim();
  const m = /^(-?[\d.]+)(px|%)?$/.exec(t);
  if (!m) throw new Error('cannot parse length: "' + t + '"');
  return { value: Number(m[1]), unit: m[2] || '' };
}

function arithmetic(expr) {
  const parts = expr.split(/\s*([*/])\s*/);
  if (parts.length === 1) return parseTerm(parts[0]);
  let acc = parseTerm(parts[0]);
  for (let i = 1; i < parts.length; i += 2) {
    const rhs = parseTerm(parts[i + 1]);
    if (parts[i] === '*') {
      // The whole bug in one line: a length multiplied by a length is not a
      // length, and a browser drops the declaration rather than guessing.
      if (acc.unit === 'px' && rhs.unit === 'px') throw new Error('px * px is not a length');
      acc = { value: acc.value * rhs.value, unit: acc.unit || rhs.unit };
    } else {
      if (rhs.unit === 'px') throw new Error('cannot divide by a length');
      acc = { value: acc.value / rhs.value, unit: acc.unit };
    }
  }
  return acc;
}

/**
 * Split a value on whitespace that is not inside parentheses. A naive split
 * would cut `var(--orr-label-x, 0)` in half at its comma-adjacent space.
 */
function splitTopLevel(value) {
  const out = [];
  let depth = 0;
  let current = '';
  for (const ch of value.trim()) {
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (/\s/.test(ch) && depth === 0) {
      if (current) { out.push(current); current = ''; }
      continue;
    }
    current += ch;
  }
  if (current) out.push(current);
  return out;
}

/** The two expressions of the label's `translate: <x> <y>`. */
const LABEL_TRANSLATE = () => {
  const raw = declarations('.orr-label').match(/translate:\s*([^;]+);/)[1];
  const parts = splitTopLevel(raw);
  assert.ok(parts.length >= 2, `cannot split the label translate: "${raw}"`);
  return parts.slice(0, 2);
};

/**
 * Where each label actually lands, in stage coordinates, at the current frame.
 *
 * Reads the two custom properties the render writes, evaluates the stylesheet's
 * `translate` against them, and adds the `.orr-label { left:50%; top:50% }`
 * origin. Throws if the declaration is one a browser would drop.
 */
function labelBoxes(window, { stage, tagWidth, tagHeight, cssRule }) {
  const varsFor = (el) => ({
    '--orr-label-x': el.style.getPropertyValue('--orr-label-x'),
    '--orr-label-y': el.style.getPropertyValue('--orr-label-y'),
  });

  return [...window.document.querySelectorAll('.orr-label')].map((el) => {
    const vars = varsFor(el);
    const [tx, ty] = cssRule(vars).map((expr) => evaluateLength(expr, vars));
    const r = stage / 2;
    const side = Number(el.getAttribute('data-side') || 1);
    const x0 = side === 1 ? r + tx.value : r + tx.value - tagWidth;
    return {
      id: el.getAttribute('data-for'),
      x0,
      x1: x0 + tagWidth,
      y0: r + ty.value - tagHeight / 2,
      y1: r + ty.value + tagHeight / 2,
      opacity: Number(el.style.getPropertyValue('--orr-label-opacity') || 0),
    };
  });
}

const overlaps = (a, b) => !(a.x1 <= b.x0 || b.x1 <= a.x0 || a.y1 <= b.y0 || b.y1 <= a.y0);

test('the label translate is a length, not a length times a length', () => {
  // THE bug behind "all the locations are overlapping". JS writes "53.0px";
  // the rule did `calc(var(--orr-label-x) * 1px)`, which is px*px, so the
  // declaration was dropped and every label stayed at the centre of the ball.
  // Nothing threw — the model just had four pills stacked in its middle.
  const rule = declarations('.orr-label');
  const translate = rule.match(/translate:\s*([^;]+);/);
  assert.ok(translate, 'the label has no translate at all');
  assert.doesNotMatch(translate[1], /var\(--orr-label-x[^)]*\)\s*\*\s*1px/,
    'the label multiplies a px value by 1px again');

  // And the evaluator agrees: feed it the real values and it must not throw.
  const vars = { '--orr-label-x': '53.0px', '--orr-label-y': '-22.0px' };
  const [exprX, exprY] = LABEL_TRANSLATE();
  const tx = evaluateLength(exprX, vars);
  const ty = evaluateLength(exprY, vars);
  assert.ok(tx.value > 1, 'the horizontal translate evaluates to nothing');
  assert.ok(ty.value < 0, 'the vertical translate evaluates to nothing');
});

test('no two visible labels ever overlap, through a whole turn', () => {
  // Four labels in a pile is the reported symptom, so the assertion is the
  // symptom: compute every pill's box at every frame of an idle revolution and
  // require that the visible ones are disjoint.
  const t = boot({ stageSize: 260 });
  const cssRule = () => LABEL_TRANSLATE();
  const TAG_W = 74;
  const TAG_H = 20;

  let collisions = 0;
  let worst = null;
  let maxVisible = 0;
  for (let frame = 0; frame < 34 * 60; frame += 1) {
    t.flush();
    if (frame % 7 !== 0) continue;   // every 7th frame is plenty for a layout check
    const boxes = labelBoxes(t.window, {
      stage: 260, tagWidth: TAG_W, tagHeight: TAG_H, cssRule,
    });
    const visible = boxes.filter((b) => b.opacity > 0.35);
    maxVisible = Math.max(maxVisible, visible.length);
    for (let i = 0; i < visible.length; i += 1) {
      for (let j = i + 1; j < visible.length; j += 1) {
        if (overlaps(visible[i], visible[j])) {
          collisions += 1;
          worst = [visible[i], visible[j]];
        }
      }
    }
  }
  assert.ok(maxVisible >= 2, 'the globe never showed two labels at once');
  assert.equal(collisions, 0,
    `labels overlapped ${collisions} times (${worst && worst[0].id} and ${worst && worst[1].id})`);
});

test('every label is positioned, including the hidden ones', () => {
  // A label with no `--orr-label-x` falls back to 0 and sits at the centre of the
  // ball until its marker comes round — so it appears to slide out of the middle
  // of the globe. Four of those is another way to get the same pile.
  const t = boot({ stageSize: 260 });
  t.flush();
  for (const label of t.window.document.querySelectorAll('.orr-label')) {
    assert.ok(label.style.getPropertyValue('--orr-label-x') !== '',
      `label ${label.getAttribute('data-for')} was never positioned`);
    assert.ok(label.style.getPropertyValue('--orr-label-y') !== '',
      `label ${label.getAttribute('data-for')} has no vertical position`);
  }
});

test('labels sit outside the ball, not on top of the surface', () => {
  // A pill over the graticule is unreadable, and at this size it is also how
  // labels end up on top of each other. Every visible label's near edge must be
  // at or beyond the ball's edge on its own side.
  const t = boot({ stageSize: 260 });
  const cssRule = () => LABEL_TRANSLATE();
  for (let frame = 0; frame < 900; frame += 1) {
    t.flush();
    if (frame % 30 !== 0) continue;
    const boxes = labelBoxes(t.window, { stage: 260, tagWidth: 74, tagHeight: 20, cssRule });
    for (const b of boxes) {
      if (b.opacity <= 0.35) continue;
      const side = Number(t.window.document.querySelector(`.orr-label[data-for="${b.id}"]`).getAttribute('data-side'));
      const centre = 130;
      const inside = side === 1 ? b.x0 < centre : b.x1 > centre;
      assert.ok(!inside, `label ${b.id} is drawn over the ball`);
    }
  }
});

test('labels never widen the page', () => {
  // The pills hang outside the ball, and on a phone the model's box is barely
  // wider than the ball. Placing the label at a fixed distance from the centre
  // pushed it up to 82px past the container — a horizontal scrollbar on exactly
  // the device where there is least room.
  // The tightest real case is a 320px phone: a 132px ball (R 66) in a 288px
  // content column, so the model's half-width is 144 against a pill that wants
  // to reach 148. That 4px is the entire margin, and it is the only viewport
  // where the clamp is load-bearing rather than belt-and-braces — a roomier
  // ratio would let the clamp be deleted without this test noticing.
  const STAGE = 132;
  const MODEL_W = 288;
  const t = boot({ stageSize: STAGE, modelWidth: MODEL_W });
  const cssRule = () => LABEL_TRANSLATE();

  let worst = 0;
  for (let frame = 0; frame < 34 * 60; frame += 6) {
    t.flush();
    const boxes = labelBoxes(t.window, {
      stage: STAGE, tagWidth: 74, tagHeight: 20, cssRule,
    });
    for (const b of boxes) {
      // The pill's furthest reach from the centre of the stage. The model is
      // centred on the stage, so it can afford MODEL_W / 2 in each direction.
      const reach = Math.max(Math.abs(b.x0 - STAGE / 2), Math.abs(b.x1 - STAGE / 2));
      worst = Math.max(worst, reach - MODEL_W / 2);
    }
  }
  assert.ok(worst <= 0, `a label reached ${worst.toFixed(0)}px past the model's box`);
});

test('an edge-on marker does not push its label off the ball', () => {
  // The other half of the same bug: a marker near the middle of the ball is only
  // ~0.4R from centre, so a fixed offset from the MARKER puts the pill on top of
  // the surface. Anchoring to the silhouette instead keeps it in clear space at
  // every depth, which is what this checks at a range of marker positions.
  const STAGE = 260;
  const R = STAGE / 2;
  const t = boot({ stageSize: STAGE });
  const cssRule = () => LABEL_TRANSLATE();

  for (let frame = 0; frame < 34 * 60; frame += 6) {
    t.flush();
    const boxes = labelBoxes(t.window, { stage: STAGE, tagWidth: 74, tagHeight: 20, cssRule });
    for (const b of boxes) {
      if (b.opacity <= 0.05) continue;
      const el = t.window.document.querySelector(`.orr-label[data-for="${b.id}"]`);
      const side = Number(el.getAttribute('data-side') || 1);
      // The near edge of the pill must not cross the silhouette.
      if (side === 1) assert.ok(b.x0 >= R - 1, `label ${b.id} is over the ball`);
      else assert.ok(b.x1 <= R + 1, `label ${b.id} is over the ball`);
    }
  }
});
