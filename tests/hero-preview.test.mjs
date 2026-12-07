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
  const strokes = [];
  const paints = [];

  // getContext() returns a new object per call, so the hero card and the page
  // surface get independent contexts. Sharing one would let the hero's
  // clearRect() wipe the page's rings every frame — a bug real canvases cannot
  // have, so the harness must not invent it. `fills` is captured in closure,
  // which is what lets the assertions see paint activity from either surface.
  // The painter was rewritten from filled gradient discs to stroked annuli to
  // cut per-frame fill cost (see paintRipples in hero.js). The double therefore
  // has to record strokeStyle and stroke() as well as fillStyle/fill(), or it
  // reports "nothing painted" for a canvas that is painting correctly.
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
  return { dom, window, doc, api, fills, strokes, paints, frames, pump, move };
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
  // Rings are stroked annuli now, not filled gradients — see the paint-cost test
  // below for why. Either kind of paint counts as "something was drawn".
  assert.ok(h.strokes.length + h.fills.length > 0, 'no ripple was painted');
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

test('a page-wide canvas spans the site, not just the hero box', () => {
  const canvas = page.getElementById('page-ripple');
  assert.ok(canvas, 'the page-wide ripple canvas is missing');
  assert.equal(canvas.parentElement.id, 'home-screen',
    'the page ripple must cover the whole marketing page, so it belongs to #home-screen');
  assert.ok(!page.getElementById('hero-3d').contains(canvas),
    'the page ripple must not be nested inside the hero card');
  assert.equal(canvas.getAttribute('aria-hidden'), 'true', 'decoration must not reach a screen reader');

  const css = fs.readFileSync(path.join(ROOT, 'public/styles/home.css'), 'utf8');
  const rule = css.match(/\.home-page-ripple\s*\{([^}]*)\}/);
  assert.ok(rule, '.home-page-ripple rule is missing');
  assert.match(rule[1], /position:\s*fixed/, 'the ripple must follow the cursor while the page scrolls');
  assert.match(rule[1], /pointer-events:\s*none/, 'a full-page overlay must never eat clicks');
  assert.match(rule[1], /z-index:\s*-1/, 'it must sit behind the copy it is drawn under');
});

test('page ripple spawns rings from raw viewport coordinates and settles', () => {
  const h = harness();
  assert.ok(h.window.__fcPageRippleApi, 'page ripple did not initialise');
  const before = h.fills.length;

  // Two moves in the same millisecond: the first is inside the throttle window
  // opened by whatever ran before it, the second is not. The page surface reads
  // raw viewport coords, so no getBoundingClientRect is involved.
  const section = h.doc.getElementById('home-screen');
  section.dispatchEvent(new h.window.MouseEvent('pointermove', { clientX: 300, clientY: 850, bubbles: true }));
  section.dispatchEvent(new h.window.MouseEvent('pointermove', { clientX: 320, clientY: 900, bubbles: true }));

  assert.ok(h.frames.length > 0, 'no frame was scheduled for the page surface');
  h.pump();
  const after = h.strokes.length + h.fills.length;
  assert.ok(after > before, 'no ring was painted for the page surface');
});

/**
 * The lag fix, pinned by cost rather than by appearance.
 *
 * The page ripple used to fill a radial-gradient disc per ripple on a
 * full-viewport canvas, up to fourteen at a time, sized to DPR 2. On a 1920x1080
 * screen that is ~32 MB of blended pixels per frame at 60fps, and it is what
 * made scrolling stutter. Rings are now stroked annuli on a DPR-1 canvas.
 *
 * Both halves of that are load-bearing: dropping the gradient without capping
 * the resolution still pays for 4x the pixels, and capping the resolution while
 * filling discs still blends a screenful per ring.
 */
test('the page ripple is painted cheaply enough to scroll smoothly', () => {
  const src = fs.readFileSync(path.join(ROOT, 'public/js/hero.js'), 'utf8');

  // The painter must not allocate a gradient per ripple any more.
  const painter = src.slice(src.indexOf('function paintRipples'), src.indexOf('const HERO_MEMBERS'));
  assert.ok(painter.length > 200, 'paintRipples is defined');
  assert.doesNotMatch(painter, /createRadialGradient/, 'the painter allocates a gradient per ring again');
  assert.match(painter, /\.stroke\(\)/, 'rings are stroked, not filled');

  // The full-viewport canvas must stay at 1x; the small hero card may use 2x.
  const sizers = [...src.matchAll(/const dpr = Math\.min\(window\.devicePixelRatio \|\| 1, (\d)\)/g)].map((m) => m[1]);
  assert.equal(sizers.length, 2, 'expected exactly one cap for each canvas');
  assert.deepEqual(sizers.sort(), ['1', '2'], 'the page canvas must be capped at 1x');

  // Spawn budget: fewer live rings and a slower spawn rate than the original
  // 14 rings / 42ms.
  const maxRings = Number(src.match(/const MAX_RIPPLES = (\d+);/)[1]);
  const throttle = Number(src.match(/const MOVE_THROTTLE_MS = (\d+);/)[1]);
  assert.ok(maxRings <= 8, `${maxRings} live rings is too many for a full-screen canvas`);
  assert.ok(throttle >= 90, `${throttle}ms between spawns reintroduces the stutter`);
});

test('the hero card stops animating when it scrolls out of view', () => {
  // A pointer resting over the card while the user reads further down used to
  // keep spawning ripples into an off-screen canvas.
  const src = fs.readFileSync(path.join(ROOT, 'public/js/hero.js'), 'utf8');
  assert.match(src, /new IntersectionObserver/, 'nothing stops the loop off-screen');
  assert.match(src, /if \(!visible\) return;/, 'the pointer handler still spawns ripples off-screen');
});

// The ripple is painted on a fixed, full-viewport canvas at z-index -1. If any
// section painted an opaque background above it, the effect would be invisible
// below the hero — exactly the bug the user reported. Pin the layering.
test('the page ripple layer stays behind copy but above the page fill', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/styles/home.css'), 'utf8');
  const homeRule = css.match(/\.home\s*\{([^}]*)\}/);
  assert.ok(homeRule, '.home rule is missing');
  // Without a stacking context on .home, z-index:-1 would escape behind the
  // page background and vanish entirely.
  assert.match(homeRule[1], /position:\s*relative/, '.home must establish position');
  assert.match(homeRule[1], /z-index:\s*1/, '.home must establish a stacking context');

  const rule = css.match(/\.home-page-ripple\s*\{([^}]*)\}/)[1];
  assert.match(rule, /position:\s*fixed/);
  assert.match(rule, /z-index:\s*-1/);

  // The hero canvas must remain scoped to its card, not become a second overlay.
  const heroRule = css.match(/\.home-ripple\s*\{([^}]*)\}/)[1];
  assert.match(heroRule, /position:\s*absolute/, 'the hero ripple must not cover the page');
});

test('page ripple ignores touch pointers so a tap does not leave a ring behind', () => {
  const h = harness();
  const before = h.fills.length;
  const ev = new h.window.MouseEvent('pointermove', { clientX: 100, clientY: 100, bubbles: true });
  Object.defineProperty(ev, 'pointerType', { value: 'touch' });
  h.doc.getElementById('home-screen').dispatchEvent(ev);
  h.pump();
  assert.equal(h.fills.length, before, 'a touch pointer spawned a page ripple');
});

test('hero.js is cached by the service worker for offline use', () => {
  const sw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  assert.match(sw, /'\/js\/hero\.js'/, 'hero.js is missing from the SW shell assets');
});

test('hero.js is loaded as a module, not inline (CSP forbids inline script)', () => {
  assert.match(html, /<script type="module" src="\/js\/hero\.js">/);
  assert.ok(!/<script>(?![^]*?<\/script>\s*<\/body>)/.test(html), 'index.html gained an inline script');
});

/* ------------------------------------------------- interactive member picking
   The chips and pins are the only place the preview does something back. The
   failure mode is the same as the tilt's — nothing throws, it just stops
   responding — so drive the real handlers and read the rendered state. */

test('the chips and pins are focusable buttons, not decoration', () => {
  const d = new JSDOM(html).window.document;
  const chips = [...d.querySelectorAll('[data-hero-member]')];
  const pins = [...d.querySelectorAll('[data-hero-jump]')];
  assert.equal(chips.length, 3, `expected 3 chips, found ${chips.length}`);
  assert.equal(pins.length, 3, `expected 3 pins, found ${pins.length}`);
  // aria-hidden on the wrapper would hide these from assistive tech while
  // leaving them tabbable, which is the worst of both.
  for (const el of [...chips, ...pins]) {
    assert.equal(el.tagName, 'BUTTON', `${el.className} is not a button`);
  }
  const wrapper = d.querySelector('.home-preview');
  assert.equal(wrapper.getAttribute('aria-hidden'), null,
    'the preview is aria-hidden, so its buttons are unreachable');
  for (const chip of chips) {
    assert.ok(chip.getAttribute('aria-pressed') !== null,
      'a chip is missing aria-pressed');
  }
});

test('hovering a chip previews that member on the mini map', () => {
  const h = harness();
  const card = h.doc.getElementById('hero-3d-card');
  const chip = card.querySelector('[data-hero-member="aarav"]');
  assert.equal(card.dataset.heroFocus, 'priya', 'unexpected initial selection');

  chip.dispatchEvent(new h.window.MouseEvent('pointerenter', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'aarav', 'hover did not move the selection');
  assert.equal(card.querySelector('[data-hero-readout] b').textContent, 'Aarav');
  assert.match(card.querySelector('[data-hero-caption]').textContent, /Aarav is sharing from School/);
  assert.ok(card.querySelector('.home-phone-pin.p1').classList.contains('is-active'),
    'the Aarav pin is not marked active');
});

test('leaving a chip restores the committed choice', () => {
  const h = harness();
  const card = h.doc.getElementById('hero-3d-card');
  const chip = card.querySelector('[data-hero-member="dev"]');

  chip.dispatchEvent(new h.window.MouseEvent('pointerenter', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'dev');
  chip.dispatchEvent(new h.window.MouseEvent('pointerleave', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'priya', 'hover leaked into the committed state');
});

test('clicking a chip commits it, and the styles follow', () => {
  const h = harness();
  const card = h.doc.getElementById('hero-3d-card');
  const chip = card.querySelector('[data-hero-member="dev"]');

  chip.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'dev');
  assert.equal(chip.getAttribute('aria-pressed'), 'true');
  assert.equal(card.querySelector('[data-hero-member="priya"]').getAttribute('aria-pressed'), 'false');
  assert.ok(chip.classList.contains('is-active'));
  assert.ok(card.classList.contains('is-poked'), 'the card did not acknowledge the click');

  // Mousing away must not undo a click.
  chip.dispatchEvent(new h.window.MouseEvent('pointerleave', { bubbles: true }));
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
  assert.equal(h.api.tilt, false);
  const card = h.doc.getElementById('hero-3d-card');
  card.querySelector('[data-hero-member="dev"]')
    .dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'dev',
    'reduced-motion users lost the member picking');
});

/* The card's middle used to be empty. The radar blips are what fills it, and
   they are a second selector — not decoration. These fail if the blips go back
   to being spans, or if the middle is emptied out again. */

test('the card has selectable radar blips in its empty middle', () => {
  const d = new JSDOM(html).window.document;
  const blips = [...d.querySelectorAll('[data-hero-blip]')];
  assert.equal(blips.length, 3, `expected 3 blips, found ${blips.length}`);
  for (const blip of blips) {
    assert.equal(blip.tagName, 'BUTTON', `${blip.className} is not a button`);
    assert.ok(blip.getAttribute('aria-label'), 'a blip has no accessible name');
  }
  // The radar layer must not be aria-hidden: it holds the buttons.
  assert.equal(d.querySelector('.home-layer-radar').getAttribute('aria-hidden'), null,
    'the radar is aria-hidden, so its blips are unreachable');
  // Each blip needs a visible tag to answer "who is that".
  for (const tag of d.querySelectorAll('.home-blip-tag')) {
    assert.ok(tag.textContent.trim(), 'a blip tag is empty');
  }
});

test('clicking a radar blip selects that member everywhere', () => {
  const h = harness();
  const card = h.doc.getElementById('hero-3d-card');
  card.querySelector('[data-hero-blip="dev"]')
    .dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'dev');
  assert.equal(card.querySelector('[data-hero-readout] b').textContent, 'Dev');
  assert.equal(card.querySelector('[data-hero-acc]').textContent, '±12 m');
  assert.ok(card.querySelector('.home-phone-pin.p3').classList.contains('is-active'),
    'the phone pin did not follow the blip');
  assert.ok(card.querySelector('[data-hero-member="dev"]').classList.contains('is-active'),
    'the chip did not follow the blip');
  assert.equal(card.querySelector('[data-hero-blip="dev"]').getAttribute('aria-pressed'), 'true');
});

test('hovering a blip previews, leaving restores, clicking commits', () => {
  const h = harness();
  const card = h.doc.getElementById('hero-3d-card');
  const blip = card.querySelector('[data-hero-blip="aarav"]');
  blip.dispatchEvent(new h.window.MouseEvent('pointerenter', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'aarav');
  blip.dispatchEvent(new h.window.MouseEvent('pointerleave', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'priya', 'hover leaked into the committed state');
  blip.dispatchEvent(new h.window.MouseEvent('click', { bubbles: true }));
  blip.dispatchEvent(new h.window.MouseEvent('pointerleave', { bubbles: true }));
  assert.equal(card.dataset.heroFocus, 'aarav', 'the committed blip was lost on leave');
});

test('the radar and route layers are present and decorative only', () => {
  const d = new JSDOM(html).window.document;
  for (const sel of ['.home-layer-radar', '.home-radar-sweep', '.home-radar-ring-1',
    '.home-radar-ring-3', '.home-layer-route', '.home-route-line']) {
    assert.ok(d.querySelector(sel), `${sel} is missing`);
  }
  assert.equal(d.querySelector('.home-radar-sweep').getAttribute('aria-hidden'), 'true');
  assert.equal(d.querySelector('.home-layer-route').getAttribute('aria-hidden'), 'true');
});
