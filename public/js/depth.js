/**
 * ============================================================================
 *  depth.js — the deep-space stage the whole marketing page floats on
 * ============================================================================
 *
 * WHAT THIS IS FOR
 *
 * The landing page used to be a flat document with one holographic panel set
 * into it. The request was to make the *entire* page a holographic space: not a
 * box that glows, but a room you move through, where scrolling changes the scene
 * rather than just moving text upward.
 *
 * So there is one camera. Every section sits on a plane in that space. Scrolling
 * moves the camera through it, and each plane transforms on the way past — the
 * incoming section is tilted back and far away, it settles flat and face-on as
 * it reaches the middle of the screen, then tips away and recedes as it leaves.
 * That is the "things change as I scroll" the brief asked for, and it is tied to
 * scroll position, not to a timeline that plays once.
 *
 * WHY NOT PURE CSS SCROLL-DRIVEN ANIMATIONS
 *
 * `animation-timeline: view()` would be less code, and it is used where it fits
 * (see .home-grid in home.css). But the tilt here needs a *per-element*
 * response: where a plane is relative to the middle of the viewport decides both
 * its angle and its depth, and the camera itself drifts as the page moves. One
 * animation per section cannot also move the star field, the grid and the
 * camera together, and `animation-range` cannot express "flat only through the
 * middle third". The arithmetic is a handful of elements, so it is done here in
 * a frame and written to custom properties the stylesheet consumes.
 *
 * PERFORMANCE, BECAUSE THIS PAGE ALREADY LOST THAT ONCE
 *
 * Nothing is measured between frames. Every plane's offset is cached and the
 * cache is only invalidated on resize, on font load and on late image load —
 * the three things that actually change page height. Scroll handlers schedule a
 * rAF; they never read layout. `getBoundingClientRect` on every scroll event is
 * what makes this class of effect feel like a dying laptop fan.
 *
 * WHAT IT DOES NOT TOUCH
 *
 *   - The app. This only arms while `#home-screen` is visible and disarms when
 *     it is not, so the dashboard, maps, tour pills, sky and nav are unaffected.
 *   - The pointer. The stage is `pointer-events: none`; the pointer is read from
 *     `window` passively, so buttons, links and the ripple canvas keep working.
 *   - Reduced motion. With `prefers-reduced-motion: reduce` it returns inactive
 *     and writes nothing, leaving every plane flat. That is not a nicety: a page
 *     that tilts under you while you scroll is the exact thing the setting is
 *     for. home.css flattens the scene in a media query as well, so the page is
 *     still correct if this file never runs.
 */

/** Fraction of the viewport a plane must travel to be fully tilted. */
const RANGE_FACTOR = 0.62;

/** The furthest a plane tips, in degrees. Small: text lives on these planes. */
const MAX_TILT = 8.5;

/** How far back a plane sits at the edge of the screen, in px. */
const MAX_RECEDE = 150;

/** How much the camera rises across the whole page, px. */
const CAMERA_LIFT = 92;

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/**
 * 0..1 distance -> 0..1 tilt weight, flat through the middle.
 *
 * Without the dead zone the section you are reading is never quite face-on —
 * eight pixels of scroll and it is already tipping. Holding it flat through the
 * middle means the reading position is rock steady and the movement happens at
 * the edges, where it cannot disturb anything.
 */
function tiltWeight(t) {
  const DEAD = 0.34;
  const x = Math.max(0, (t - DEAD) / (1 - DEAD));
  return x * x * (3 - 2 * x);
}

export function initPageDepth() {
  const screen = document.getElementById('home-screen');
  if (!screen) return { active: false, destroy() {} };

  const stage = screen.querySelector('.home-stage');
  const far = screen.querySelector('.home-stage-far');
  const planes = [...screen.querySelectorAll('[data-depth-plane]')];

  // Reduced motion, or nothing to animate: write the flag and stop.
  const reduced = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (!stage || !planes.length || reduced) {
    if (stage) stage.style.setProperty('--depth-on', '0');
    return { active: false, destroy() {} };
  }

  stage.style.setProperty('--depth-on', '1');

  // -- cached geometry ------------------------------------------------------
  let plan = [];
  let pageH = 1;
  let viewH = 1;

  const measure = () => {
    viewH = window.innerHeight || 800;
    pageH = Math.max(1, document.documentElement.scrollHeight);
    plan = planes.map((el) => {
      // offsetTop/offsetHeight, never getBoundingClientRect: the header is
      // `position: sticky`, so its rect reports wherever it is currently stuck.
      // The offset box is its place in the document, which is what the tilt
      // needs. Heights are read here, once, not per frame.
      const top = el.offsetTop;
      const height = el.offsetHeight;
      return { el, centre: top + height * 0.5 };
    });
  };

  const range = () => Math.max(320, viewH * RANGE_FACTOR);

  // -- the frame ------------------------------------------------------------
  let frame = 0;
  let running = false;

  const paint = () => {
    frame = 0;
    if (!running) return;

    const y = window.scrollY || 0;
    const middle = y + viewH * 0.5;
    const span = range();

    for (let i = 0; i < plan.length; i += 1) {
      const plane = plan[i];
      // -1 = a full tilt-range above the middle, +1 = below, 0 = dead centre.
      const d = clamp((plane.centre - middle) / span, -1, 1);
      const dist = Math.abs(d);

      // Planes that are entirely off screen are skipped outright. They cannot
      // be seen, and writing four properties to each of them every frame was
      // style work for nothing. `--depth-on` stays 0 on them, so they sit flat
      // and get their transform when they scroll back in.
      if (dist >= 1) {
        if (plane.wasNear) {
          plane.el.style.willChange = 'auto';
          plane.wasNear = false;
        }
        continue;
      }

      // Ask the compositor to promote the planes near the reading position, and
      // let go of the ones that are not. `will-change` held permanently on every
      // section was the bug in the first pass: seven full-height GPU textures
      // resident for the whole session, which makes scrolling slower rather
      // than faster.
      const near = dist < 0.55;
      if (near !== plane.wasNear) {
        plane.el.style.willChange = near ? 'transform' : 'auto';
        plane.wasNear = near;
      }

      // Tilt around X: a plane below the middle tips its top away, one above
      // tips it toward you. Small angles, because these planes carry body text.
      //
      // The SIGN comes from d, the MAGNITUDE from the eased weight. An earlier
      // version used `d * MAX_TILT` directly, which ignored the dead zone
      // entirely — the weight was computed, written to a custom property, and
      // then not used by any transform. The page still moved, so nothing looked
      // broken; the only symptom was that the paragraph you were reading was
      // never quite face-on. Caught by the flat-band test.
      const tilt = Math.sign(d) * tiltWeight(dist) * MAX_TILT;
      // Recede toward the vanishing point and shrink slightly as it goes.
      const z = -dist * MAX_RECEDE;
      const scale = 1 - dist * 0.045;
      const veil = 1 - dist * 0.26;

      plane.el.style.setProperty('--p-tilt', tilt.toFixed(2));
      plane.el.style.setProperty('--p-z', z.toFixed(1));
      plane.el.style.setProperty('--p-scale', scale.toFixed(4));
      plane.el.style.setProperty('--p-veil', veil.toFixed(3));
    }

    const progress = clamp(y / Math.max(1, pageH - viewH), 0, 1);
    stage.style.setProperty('--cam-progress', progress.toFixed(4));
    // Rising as you descend sells "moving down through a space" rather than
    // "a page unrolling".
    stage.style.setProperty('--cam-y', (progress * CAMERA_LIFT).toFixed(1));
    if (far) far.style.setProperty('--cam-drift', (progress * 100).toFixed(1));
  };

  const schedule = () => {
    if (!running || frame) return;
    frame = window.requestAnimationFrame(paint);
  };

  // -- invalidation ---------------------------------------------------------
  let resizeTimer = 0;
  const remeasure = () => {
    window.clearTimeout(resizeTimer);
    resizeTimer = window.setTimeout(() => {
      measure();
      schedule();
    }, 120);
  };

  // -- pointer: the room leans very slightly toward the cursor --------------
  // The planes do not track the pointer; that is the hero's job. The room does,
  // by a couple of pixels, so the page feels continuous with the hero card.
  let pointerFrame = 0;
  const onPointer = (event) => {
    if (event.pointerType === 'touch') return;
    const nx = (event.clientX / Math.max(1, window.innerWidth) - 0.5) * 2;
    const ny = (event.clientY / Math.max(1, window.innerHeight) - 0.5) * 2;
    if (pointerFrame) return;
    pointerFrame = window.requestAnimationFrame(() => {
      pointerFrame = 0;
      if (!running) return;
      stage.style.setProperty('--cam-px', clamp(nx, -1, 1).toFixed(3));
      stage.style.setProperty('--cam-py', clamp(ny, -1, 1).toFixed(3));
    });
  };

  // -- arm / disarm ---------------------------------------------------------
  // The stage is only worth animating while the marketing page is on screen.
  // showScreen() toggles `hidden` on #home-screen, so observing that attribute
  // is the honest way to notice — no timer, no polling, no hook into app.js.
  const arm = () => {
    if (running) return;
    // Measuring a `hidden` element yields a page of zeroes, and caching those
    // zeroes is worse than not measuring: every plane would then sit at the
    // vanishing point. So arming is conditional on the screen being laid out.
    if (screen.hidden) return;
    running = true;
    measure();
    schedule();
    window.addEventListener('scroll', schedule, { passive: true });
    window.addEventListener('resize', remeasure, { passive: true });
    window.addEventListener('pointermove', onPointer, { passive: true });
  };

  const disarm = () => {
    if (!running) return;
    running = false;
    window.removeEventListener('scroll', schedule);
    window.removeEventListener('resize', remeasure);
    window.removeEventListener('pointermove', onPointer);
    if (frame) window.cancelAnimationFrame(frame);
    if (pointerFrame) window.cancelAnimationFrame(pointerFrame);
    frame = 0;
    pointerFrame = 0;
  };

  // The observer is the tidy path, but it is not the only one: the first paint
  // after a session is re-established can arrive before any mutation callback,
  // so the frame also arms itself lazily. `ensureArmed` is cheap — it is one
  // property read on the frames we were going to run anyway.
  const isVisible = () => !screen.hidden;
  if (isVisible()) arm();

  /**
   * Called on scroll. If the stage is not running but the marketing page is on
   * screen, start it. This exists because the module is loaded before `boot()`
   * decides which screen to show, so "hidden at import" is the normal case, not
   * the exceptional one.
   */
  const ensureArmed = () => {
    if (!running && isVisible()) arm();
    else if (running && !isVisible()) disarm();
  };
  window.addEventListener('scroll', ensureArmed, { passive: true });

  let observer = null;
  // `window.MutationObserver`, not the bare global: in a module the bare name
  // resolves to the page's global scope, which is not guaranteed to expose the
  // constructor even where the browser has one. An earlier version used the
  // bare name and threw a ReferenceError on the first line of this block, which
  // silently disabled the whole re-arm path — the page rendered flat forever and
  // the only symptom was "the depth effect does not work".
  if (typeof window.MutationObserver === 'function') {
    observer = new window.MutationObserver(() => {
      if (isVisible()) {
        arm();
        remeasure();
      } else {
        disarm();
      }
    });
    observer.observe(screen, { attributes: true, attributeFilter: ['hidden'] });
  }

  // Fonts and late-loading images change the page height after first paint.
  if (document.fonts && document.fonts.ready) {
    document.fonts.ready.then(remeasure).catch(() => {});
  }
  window.addEventListener('load', remeasure, { once: true });

  return {
    active: true,
    destroy() {
      disarm();
      window.removeEventListener('scroll', ensureArmed);
      if (observer) observer.disconnect();
      window.removeEventListener('load', remeasure);
      window.clearTimeout(resizeTimer);
      stage.style.setProperty('--depth-on', '0');
    },
    // Exposed for the DOM smoke test, which cannot scroll a real browser.
    _measure: measure,
    _paint: paint,
    _plan: () => plan,
  };
}

/**
 * Self-start, the same way hero.js and tilt.js do.
 *
 * The other two modules were written this way and this one originally was not:
 * it only exported `initPageDepth`, so nothing ever called it. That is invisible
 * in a unit test — the tests import the function and call it themselves — and it
 * was only caught by the DOM smoke test asserting on the running page. A module
 * in a `<script type="module">` tag has to do something to have an effect.
 *
 * The guard keeps a second import (a future bundle, or a test harness that also
 * starts it) from installing the camera twice.
 */
if (typeof document !== 'undefined' && !window.__fcDepthInit) {
  window.__fcDepthInit = true;
  window.__fcDepthApi = initPageDepth();
}
