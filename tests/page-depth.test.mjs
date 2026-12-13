/**
 * The whole-page depth stage: the room, the camera, and the planes.
 *
 * This is the broadest visual change the marketing page has had, and almost
 * every way it can fail is silent. A plane that never tilts, a camera that never
 * moves, a stage that caches zeroed geometry because it measured a `hidden`
 * element — all of them look exactly like "the effect just doesn't work".
 *
 * Three tests here encode bugs that were already hit once:
 *
 *   · the visibility observer was built with the bare `MutationObserver`
 *     identifier instead of `window.MutationObserver`. In the browser that
 *     resolves; in a module realm under test it throws, the throw is swallowed,
 *     and the re-arm path is dead. The symptom was a page that rendered flat
 *     forever with no error anywhere. The module now qualifies the global *and*
 *     falls back to a lazy arm on scroll, so neither half can take the other
 *     down.
 *   · `arm()` measured while `#home-screen` was still `hidden`, caching a page
 *     of zeroes. Every plane then sat at the vanishing point. It now refuses to
 *     arm until the screen is laid out.
 *   · the pointer's x axis was normalised against the viewport *height*, so the
 *     room leaned left or right depending on how tall the window was.
 *
 * The arithmetic of the tilt is also pinned: a plane below the middle tips its
 * top away, one above tips its top toward you, and the two must have opposite
 * signs. Get that backwards and the page still animates — it just feels wrong,
 * which is the hardest kind of bug to find without eyes on it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const depthSrc = fs.readFileSync(path.join(ROOT, 'public/js/depth.js'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/styles/home.css'), 'utf8');
const appCss = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');
const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');

/** Strip module syntax so the source can be evaluated in a jsdom realm. */
const body = depthSrc
  .replace(/^export /gm, '')
  .replace('export function initPageDepth', 'function initPageDepth')
  .replace(/^function initPageDepth/m, 'function initPageDepth');

/**
 * A jsdom page with the browser surface depth.js expects, a fake layout, and a
 * synchronous rAF. Every plane is given a 720px box stacked down the document so
 * the scroll maths has something real to work against.
 */
function stage({ reducedMotion = false, reveal = true } = {}) {
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  window.matchMedia = (query) => ({
    matches: reducedMotion && query.includes('reduce'),
    media: query,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  });
  window.IntersectionObserver = class {
    observe() {} unobserve() {} disconnect() {}
  };
  Object.defineProperty(window, 'innerHeight', { value: 900, configurable: true });
  Object.defineProperty(window, 'innerWidth', { value: 1440, configurable: true });

  window.Element.prototype.getBoundingClientRect = function rect() {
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
  Object.defineProperty(window.document.documentElement, 'scrollHeight', {
    value: cursor, configurable: true,
  });

  // Run frames immediately: the scroll maths is what is under test, not rAF.
  window.requestAnimationFrame = (fn) => { fn(1); return 1; };
  window.cancelAnimationFrame = () => {};

  const mod = window.eval(`(function (window, document) { ${body} return { initPageDepth }; })`)(
    window, window.document,
  );
  const api = mod.initPageDepth();
  const screen = window.document.getElementById('home-screen');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  return {
    window, api, screen, settle,
    stageEl: window.document.querySelector('.home-stage'),
    planes: [...window.document.querySelectorAll('#home-screen [data-depth-plane]')],
    // Revealing is observed asynchronously (MutationObserver), so this must be
    // awaited before any test asserts on the page. Forgetting to await was
    // exactly how the first version of these tests passed while asserting
    // nothing.
    reveal: async () => { screen.hidden = false; await settle(); },
    prop: (el, name) => el.style.getPropertyValue(name),
  };
}

/** Scroll to a page offset and paint one frame. */
function at(t, y) {
  t.window.scrollY = y;
  t.api._paint();
}

test('the page is a room: sky, one camera, and a plane per section', () => {
  const doc = new JSDOM(html).window.document;
  const screen = doc.getElementById('home-screen');

  assert.ok(screen.querySelector('.home-sky'), 'no sky behind the page');
  assert.ok(screen.querySelector('.home-sky-stars'), 'the sky has no stars');
  assert.ok(screen.querySelector('.home-sky-horizon'), 'the sky has no horizon');

  const stage = screen.querySelector('.home-stage');
  assert.ok(stage, 'no stage, so nothing shares a perspective');
  assert.ok(stage.querySelector('.home-stage-far'), 'no far layer for the floor');
  assert.ok(stage.querySelector('.home-stage-band'), 'no band to hold the planes');

  // The stage must declare NO perspective.
  //
  // This used to assert the opposite — that the stage carried exactly one
  // `perspective`, so every section converged on a shared horizon. That was
  // right while the planes tilted with a real rotateX. They no longer do: a
  // rotateX on a plane that has been scrolled breaks Chromium's hit-testing,
  // so planes now use a 2d skewY (see the note in home.css). With no 3d
  // transforms left, the shared perspective had no vanishing point to give
  // anyone — but it still established a 3D rendering context on an ancestor of
  // every interactive section, which is precisely the condition that made the
  // tour CTA unhittable at one scroll offset and the footer links unhittable
  // at another. Removing it fixed both; this assertion keeps it removed.
  const stageRule = css.slice(css.indexOf('.home-stage {'));
  const stageBody = stageRule.slice(0, stageRule.indexOf('}'));
  assert.doesNotMatch(stageBody, /perspective\s*:/,
    'the stage must not establish a 3D context — it desyncs hit-testing for every plane inside it');

  // Every marketing section rides a plane, except <main>, which is a wrapper.
  const planes = [...screen.querySelectorAll('[data-depth-plane]')];
  const expected = ['home', 'home-how', 'home-tour', 'home-why', 'home-included', 'home-faq'];
  for (const id of expected) {
    const el = doc.getElementById(id);
    assert.ok(el, `section #${id} is missing`);
    assert.ok(el.hasAttribute('data-depth-plane'), `#${id} is not on a plane`);
  }
  assert.ok(planes.length >= expected.length, 'fewer planes than sections');

  // The footer is the far wall. The header is deliberately NOT in the room:
  // `position: sticky` stops working inside an ancestor that has `perspective`
  // or `transform-style: preserve-3d`, and the stage has the first while the
  // band has the second. An earlier version put the header inside both and hung
  // a "transform: none" exemption on it — which was useless, because the
  // stickiness is broken by the *ancestors*, not by the header's own transform.
  const header = doc.querySelector('.home-topbar');
  assert.equal(header.hasAttribute('data-depth-plane'), false,
    'the header must not be a depth plane');
  const stageEl = doc.querySelector('.home-stage');
  assert.equal(stageEl.contains(header), false,
    'the header must sit outside the stage, or sticky silently stops working');
  assert.ok(header.compareDocumentPosition(stageEl) & 4,
    'the header must come before the stage so it paints over it');
});

test('the hero keeps its own 3d context and is not re-projected by the stage', () => {
  // The hero card already carries perspective and a transform per plane. Nested
  // inside the stage's perspective those would compound, and the card would
  // shear. The hero rides the camera by translation only.
  //
  // THE SELECTOR MATTERS, and this test used to get it wrong in the same way
  // the stylesheet did. It asserted `.home-stage-band > .home-hero` — a child
  // combinator — while the real markup is .home-stage-band > main > #home. So
  // the assertion passed against a rule that applied to nothing, and the hero
  // kept the generic [data-depth-plane] transform (3d rotateX included) while
  // this test said everything was fine. A test that matches the same mistake as
  // the code protects the mistake.
  //
  // The rule must therefore be a DESCENDANT selector, and it must be proven to
  // match the element that actually exists rather than a selector string.
  const doc = new JSDOM(html).window.document;
  const hero = doc.getElementById('home');
  const band = doc.querySelector('.home-stage-band');
  assert.ok(hero && band, 'the hero or the band is gone');
  assert.ok(band.contains(hero), 'the hero must live inside the band');
  assert.equal(hero.parentElement, doc.querySelector('main'),
    'the hero is a grandchild of the band — that is why `>` never matched');

  // Assert against the stylesheet with comments stripped: the explanation above
  // this rule quotes the old child-combinator form, and a naive regex over the
  // raw file would find that quote and fail on prose rather than on CSS.
  const cssRules = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(cssRules, /\.home-stage-band \.home-hero \{[^}]*transform-style: flat/,
    'the hero must not inherit the stage 3d context');
  // Belt and braces: the child-combinator form must NOT come back, because it
  // silently matches nothing here.
  assert.doesNotMatch(cssRules, /\.home-stage-band > \.home-hero/,
    'the child combinator matches nothing (hero is a grandchild); use a descendant selector');

  // And the hero must not be re-projected: its transform may translate and
  // scale, but a rotateX here re-projects .home-3d's own preserve-3d subtree
  // and kills hit-testing on the three member cards. Measured in Chromium: 3 of
  // 9 on-screen controls hittable with the tilt, 9 of 9 without it.
  const heroRule = cssRules.slice(cssRules.indexOf('.home-stage-band .home-hero'));
  const block = heroRule.slice(0, heroRule.indexOf('}'));
  assert.doesNotMatch(block, /rotateX/,
    'the hero must not be tilted — a rotateX here breaks clicks inside the hologram');
  assert.doesNotMatch(block, /translate3d|translateZ/,
    'the hero must not be pushed on the z axis — negative z breaks hit-testing');

  assert.ok(doc.getElementById('hero-3d-card'), 'the hero hologram card is gone');
});

test('the sky is fixed and behind the water, and is not a scroll victim', () => {
  const rule = css.slice(css.indexOf('.home-sky {'), css.indexOf('}', css.indexOf('.home-sky {')));
  assert.match(rule, /position: fixed/, 'the sky must be fixed; scrolling it makes it a texture');
  assert.match(rule, /z-index: -2/, 'the sky must sit behind the ripple canvas at -1');
  assert.match(rule, /pointer-events: none/, 'the sky must never eat a click');
});

test('a plane below the middle tips its top away, one above tips it toward you', async () => {
  // Sign convention. rotateX(positive) is "top goes back". A plane below the
  // viewport middle should tip its top back as it rises toward you, and one that
  // has moved above should tip its top forward. Get this backwards and the page
  // still animates smoothly — it just feels wrong.
  const t = stage();
  await t.reveal();

  const hero = t.window.document.getElementById('home');
  const faq = t.window.document.getElementById('home-faq');
  const tiltOf = (id) => Number(
    t.planes.find((p) => p.id === id).style.getPropertyValue('--p-tilt'),
  );

  // At the very top of the page the hero's centre is 90px from the middle of a
  // 900px viewport — inside the flat band, so it is correctly face-on. The sign
  // check therefore has to happen once a plane is clear of that band: scroll the
  // hero up and away, and bring the FAQ down toward the middle.
  at(t, 0);
  assert.equal(tiltOf('home'), 0, 'the centred hero must be exactly face-on');

  const faqCentre = faq.offsetTop + 360;
  at(t, faqCentre - 450 - 420);          // FAQ well below the middle
  assert.ok(tiltOf('home-faq') > 0, `a plane below the middle must tip positive (got ${tiltOf('home-faq')})`);

  at(t, faqCentre - 450 + 420);          // FAQ well above the middle
  assert.ok(tiltOf('home-faq') < 0, `a plane above the middle must tip negative (got ${tiltOf('home-faq')})`);

  // Both signs at one scroll position: the hero is the topmost plane and can
  // never be below the middle, so the positive case comes from the next section
  // down. At scroll 300 the middle of the viewport is at 750; the hero's centre
  // is 360 (above) and How-it-works' is 1080 (below). Both are inside the
  // 558px range, so both are written.
  at(t, 300);
  const heroHigh = tiltOf('home');
  const howLow = tiltOf('home-how');
  assert.ok(heroHigh < 0, `a plane above the middle must tip negative (got ${heroHigh})`);
  assert.ok(howLow > 0, `a plane below the middle must tip positive (got ${howLow})`);
  assert.ok(Math.abs(heroHigh) <= 8.51 && Math.abs(howLow) <= 8.51, 'tilt escaped its clamp');

  // Past one full range the plane is off screen, and depth.js stops writing to
  // it rather than doing four setProperty calls per frame on something nobody
  // can see. Nothing is cleared, so the last value is whatever it had while
  // visible — `--depth-on` on the stage is what zeroes it out at rest.
  at(t, 450 + 700);
  assert.equal(t.stageEl.style.getPropertyValue('--depth-on'), '1',
    'the stage stopped applying the written transforms');
  const skipped = t.planes.filter((p) => tiltOf(p.id) !== 0 && Math.abs(tiltOf(p.id)) > 8.51);
  assert.equal(skipped.length, 0, 'a plane was tilted past its clamp');

  // Bring the FAQ to the middle: it must flatten.
  at(t, faq.offsetTop + 360 - 450);
  const faqMid = Number(t.planes.find((p) => p.id === 'home-faq').style.getPropertyValue('--p-tilt'));
  assert.ok(Math.abs(faqMid) < 2, `the centred plane must be near face-on (got ${faqMid.toFixed(2)})`);
  assert.ok(hero.offsetTop >= 0, 'sanity: the hero has a position');
});

test('the reading position is held flat through the middle of the pass', async () => {
  // Without a dead zone, a section is already tipping after a few pixels of
  // scroll and the paragraph you are reading is never quite straight.
  const t = stage();
  await t.reveal();
  const faq = t.window.document.getElementById('home-faq');
  const centre = faq.offsetTop + 360;

  // The distinguishing property is not "small" but "exactly flat". The dead zone
  // spans |offset| <= 0.34 * range, and range is 0.62 of the viewport height —
  // at a 900px viewport that is +-190px of scroll where the plane does not move
  // at all. A tolerance-based assertion passed with the dead zone deleted, which
  // is how this test came to be written this way.
  const flatBand = Math.round(0.34 * 0.62 * 900);
  for (const offset of [-flatBand + 15, -flatBand / 2, 0, flatBand / 2, flatBand - 15]) {
    at(t, centre - 450 + offset);
    const tilt = Number(t.planes.find((p) => p.id === 'home-faq').style.getPropertyValue('--p-tilt'));
    assert.equal(tilt, 0,
      `a plane ${offset}px from centre tilted ${tilt.toFixed(2)}deg — it is never truly flat`);
  }
  // ...and it must come off zero once the plane is clear of that band. Sampled
  // well outside, because the ease ramps from zero slowly by design: 40px past
  // the edge is legitimately a quarter of a degree, which is the point of easing.
  at(t, centre - 450 + flatBand + 220);
  const edge = Number(t.planes.find((p) => p.id === 'home-faq').style.getPropertyValue('--p-tilt'));
  assert.ok(Math.abs(edge) > 1.2,
    `the plane never tilts clear of the flat band (got ${edge} at ${flatBand + 220}px off centre)`);
});

test('planes recede, shrink and veiling at the edge of their pass', async () => {
  const t = stage();
  await t.reveal();
  // Sample a plane inside its pass, not past the end of it. Beyond one tilt
  // range the plane is off screen and depth.js stops writing to it — see the
  // skip in paint(). The stack here is seven 720px boxes, so the FAQ centre
  // sits at 3960 and the middle of the viewport is scroll + 450. An earlier
  // version of this test assumed a 630px centre (the real page's layout) and so
  // sampled a plane that was already off screen and correctly left flat.
  const faq = t.planes.find((p) => p.id === 'home-faq');
  const faqCentre = faq.offsetTop + faq.offsetHeight / 2;
  const zAt = (y) => {
    at(t, y);
    return Number(t.planes.find((p) => p.id === 'home-faq').style.getPropertyValue('--p-z'));
  };

  const farY = faqCentre - 450 - 420;    // 420px below the middle, dist ~0.75
  const z = zAt(farY);
  const scale = Number(faq.style.getPropertyValue('--p-scale'));
  const veil = Number(faq.style.getPropertyValue('--p-veil'));

  assert.ok(z < -40, `a plane away from the middle must recede (got ${z}px)`);
  assert.ok(scale < 0.99, `a plane away from the middle must shrink (got ${scale})`);
  assert.ok(veil < 0.95, `a plane away from the middle must veil (got ${veil})`);
  assert.ok(veil > 0.5, `the veil must not black the plane out (got ${veil})`);

  // Closer to the middle the recede relaxes. (Numerically smaller magnitude.)
  const nearZ = zAt(faqCentre - 450 - 200);
  assert.ok(nearZ > z, 'a plane nearer the middle must recede less than one further out');
});

test('the camera rises as the page is scrolled, and never past its budget', async () => {
  const t = stage();
  await t.reveal();
  at(t, 0);
  const start = Number(t.prop(t.stageEl, '--cam-y'));
  at(t, 4000);
  const end = Number(t.prop(t.stageEl, '--cam-y'));
  assert.ok(end > start + 20, `the camera did not rise (${start} → ${end})`);

  at(t, 1e7); // scrolled past the end of the document
  const p = Number(t.prop(t.stageEl, '--cam-progress'));
  assert.ok(p >= 0 && p <= 1, `scroll progress escaped 0..1 (got ${p})`);
});

test('the room leans toward the pointer, on both axes, and ignores touch', async () => {
  const t = stage();
  await t.reveal();

  t.window.dispatchEvent(new t.window.MouseEvent('pointermove', {
    clientX: 1400, clientY: 100, bubbles: true,
  }));
  const px = Number(t.prop(t.stageEl, '--cam-px'));
  const py = Number(t.prop(t.stageEl, '--cam-py'));
  assert.ok(px > 0.5, `a pointer on the right must lean right (got ${px})`);
  assert.ok(py < -0.5, `a pointer near the top must lean up (got ${py})`);

  // The x axis is normalised against the width, not the height. Normalising
  // against the height made the lean depend on how tall the window was.
  assert.ok(px <= 1 && px >= -1, `x escaped the unit range (got ${px})`);

  // A touch pointer must not lean the room: scrolling with a finger would drag
  // the scenery sideways under it.
  const before = t.prop(t.stageEl, '--cam-px');
  const touch = new t.window.MouseEvent('pointermove', { clientX: 10, clientY: 800, bubbles: true });
  Object.defineProperty(touch, 'pointerType', { value: 'touch' });
  t.window.dispatchEvent(touch);
  assert.equal(t.prop(t.stageEl, '--cam-px'), before, 'a touch pointer moved the room');
});

test('the module survives being loaded while the page is hidden', async () => {
  // This is the real boot order: depth.js is imported before boot() decides
  // which screen to show, so #home-screen is `hidden` at import time. Arming
  // then would measure a page of zeroes and cache them.
  const t = stage({ reveal: false });
  assert.equal(t.api.active, true, 'the module should still arm its observer');
  assert.equal(t.api._plan().length, 0, 'it measured a hidden page and cached zeroes');

  await t.reveal();
  await t.settle();
  const planeCount = t.window.document.querySelectorAll('#home-screen [data-depth-plane]').length;
  assert.ok(planeCount >= 6, `expected several planes, found ${planeCount}`);
  assert.equal(t.api._plan().length, planeCount,
    `revealing the page must measure every plane (got ${t.api._plan().length} of ${planeCount})`);
  assert.equal(t.prop(t.stageEl, '--depth-on'), '1', 'the stage never switched on');
});

test('the visibility observer is built from window, not a bare global', () => {
  // The bare identifier threw in the module realm, the throw was swallowed, and
  // the re-arm path was dead — the page rendered flat forever, silently.
  assert.match(depthSrc, /new window\.MutationObserver\(/,
    'the observer must be constructed from window.MutationObserver');
  assert.doesNotMatch(depthSrc, /[^.]new MutationObserver\(/,
    'a bare MutationObserver can throw and silently kill the re-arm path');
  // And the lazy fallback must exist, so the effect cannot depend on it alone.
  assert.match(depthSrc, /ensureArmed/, 'no lazy arm fallback');
});

test('the stage disarms when the app takes over, and does not throw', async () => {
  const t = stage();
  await t.reveal();
  const before = t.api._plan().length;
  assert.ok(before > 0, 'the stage never armed, so this test proves nothing');

  t.screen.hidden = true;
  await t.settle();
  // Painting after the app took over must be a no-op, not a TypeError.
  at(t, 2000);
  assert.ok(true, 'painting a disarmed stage threw');
});

test('reduced motion leaves the page completely flat', async () => {
  const t = stage({ reducedMotion: true });
  await t.reveal();
  await t.settle();

  assert.equal(t.api.active, false, 'the module armed under reduced motion');
  assert.equal(t.prop(t.stageEl, '--depth-on'), '0', 'the stage was left enabled');
  for (const plane of t.planes) {
    assert.equal(plane.style.getPropertyValue('--p-tilt'), '',
      'reduced motion still wrote a tilt');
  }

  // The stylesheet must flatten the room too, so the page is correct even if
  // the script never runs at all.
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(reduced, /\[data-depth-plane\][^{]*\{[^}]*transform: none !important/,
    'the reduced-motion block must flatten the planes in CSS as well');
});

test('tilt is capped small enough that body text stays readable', () => {
  // These planes carry paragraphs. A tilt big enough to look dramatic also
  // makes text visibly smeared along the baseline.
  const max = Number(depthSrc.match(/const MAX_TILT = ([\d.]+)/)?.[1]);
  assert.ok(Number.isFinite(max), 'MAX_TILT is missing');
  assert.ok(max <= 10, `MAX_TILT of ${max}deg is too steep for text`);
  assert.ok(max >= 4, `MAX_TILT of ${max}deg is too shallow to read as depth`);
});

test('scroll work is scheduled in a frame, never measured in the handler', () => {
  // The whole point of the cached geometry: a scroll handler that reads layout
  // is what made an earlier round of this page feel heavy.
  assert.match(depthSrc, /requestAnimationFrame/,
    'no frame scheduling — scroll would paint synchronously');
  const scrollBinds = depthSrc.match(/addEventListener\('scroll'[^)]*\)/g) || [];
  assert.ok(scrollBinds.length >= 1, 'no scroll listener at all');
  for (const bind of scrollBinds) {
    assert.match(bind, /passive: true/, `a scroll listener is not passive: ${bind}`);
  }
  // No layout read inside the frame.
  const paint = depthSrc.slice(depthSrc.indexOf('const paint = ()'), depthSrc.indexOf('const schedule ='));
  assert.doesNotMatch(paint, /getBoundingClientRect|offsetHeight|offsetTop/,
    'the frame reads layout — that is the jank this design exists to avoid');
});

test('the floor grid is drawn, recedes, and is not a busy wireframe', () => {
  assert.match(css, /\.home-grid \{/, 'no floor grid');
  const grid = css.slice(css.indexOf('.home-grid {'), css.indexOf('}', css.indexOf('.home-grid {')));
  assert.match(grid, /rotateX\(/, 'the grid is not rotated into the horizon, so it is wallpaper');
  assert.match(grid, /mask-image/, 'the grid needs a mask or it has a hard visible edge');
});

test('the depth tokens exist in every theme', () => {
  // The count comes from the stylesheet, not from memory: this used to assert
  // "three", which silently stopped meaning anything the moment the palette
  // changed shape.
  const themeCount = (appCss.match(/^:root \{|^\[data-theme='[a-z-]+'\] \{/gm) || []).length;
  assert.ok(themeCount >= 2, 'expected both theme blocks');
  for (const token of ['--holo-warm-rgb', '--holo-cool-rgb', '--holo-room', '--holo-room-edge']) {
    const definitions = appCss.match(new RegExp(`${token}:`, 'g')) || [];
    assert.ok(definitions.length >= themeCount,
      `${token} is defined ${definitions.length} times, but there are ${themeCount} themes`);
  }
  // A room drawn with a hard-coded colour would ignore the theme entirely.
  assert.doesNotMatch(css, /\.home-sky[\s\S]{0,400}?#[0-9a-f]{6}/i,
    'the sky uses a literal colour instead of a theme token');
});

test('the module starts itself, the way the other two page modules do', () => {
  // This is the bug that would have shipped a completely flat page. hero.js and
  // tilt.js self-start behind a window guard; depth.js only exported a function,
  // so in a <script type="module"> tag nothing ever called it. Unit tests could
  // not see it, because they import and call the function themselves — it took
  // the DOM smoke test asserting on the running page to find it.
  assert.match(depthSrc, /window\.__fcDepthInit/,
    'depth.js has no self-start guard, so the page never arms its stage');
  assert.match(depthSrc, /window\.__fcDepthApi\s*=\s*initPageDepth\(\)/,
    'depth.js never calls initPageDepth at import time');

  // And it must actually do something when evaluated in a realm, which is the
  // assertion the unit suite was missing.
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });
  const { window } = dom;
  window.matchMedia = (q) => ({
    matches: false, media: q,
    addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {},
  });
  window.eval(`(function (window, document) { ${body} })`)(window, window.document);
  assert.equal(window.__fcDepthInit, true, 'evaluating the module did not arm it');
  assert.ok(window.__fcDepthApi, 'evaluating the module produced no api');
});

test('the page still boots and reveals the marketing screen with the stage in place', async () => {
  // A guard against the page restructure: the stage must not swallow, clip or
  // hide the screen that app.js toggles. `hidden` has to keep working on it.
  const dom = new JSDOM(html, { url: 'http://localhost/' });
  const { window } = dom;
  const screen = window.document.getElementById('home-screen');
  assert.equal(screen.hidden, true, 'the marketing page must start hidden');
  assert.ok(screen.querySelector('.home-stage'), 'the stage is not inside #home-screen');
  // The stage must not be the element app.js toggles — it has to stay a child.
  assert.equal(screen.getAttribute('id'), 'home-screen');
});

test('one module, one tag, and it is in the offline shell', () => {
  const doc = new JSDOM(html).window.document;
  const tags = [...doc.querySelectorAll('script[src]')].map((s) => s.getAttribute('src'));
  assert.ok(tags.includes('/js/depth.js'), 'depth.js is not loaded by the page');
  assert.equal(tags.filter((t) => t === '/js/depth.js').length, 1, 'depth.js is loaded twice');
  // It must load after the hero and tilt modules, both of which it sits behind.
  assert.ok(tags.indexOf('/js/depth.js') > tags.indexOf('/js/hero.js'),
    'depth.js must load after the hero module');
  assert.match(swSrc, /'\/js\/depth\.js'/, 'depth.js is missing from the service worker shell');
});
