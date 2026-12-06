/**
 * Crystal bubble parallax.
 *
 * The bubble field is a CSS 3D scene: bubbles sit at real `translateZ` depths
 * inside a `perspective` container, so the browser scales them for us. This
 * module adds the two things CSS alone cannot do:
 *
 *   1. **Pointer tilt.** The whole scene rotates a couple of degrees toward the
 *      pointer. Because the bubbles are at different Z depths, the rotation
 *      separates them — near ones swing further than far ones. That separation
 *      is the illusion; without real depth it is just a wobbling picture.
 *
 *   2. **Scroll parallax.** The scene translates against scroll, so the field
 *      drifts behind the page content instead of being welded to it.
 *
 * Both are written as CSS custom properties (`--tilt-x`, `--tilt-y`, `--scroll`)
 * rather than inline transforms, so the stylesheet keeps ownership of the
 * composition and this file only supplies numbers. The stylesheet declares all
 * three with inert defaults, which is what makes the field correct before this
 * runs, with JS disabled, or if the module fails to load.
 *
 * Deliberately not using requestAnimationFrame here: pointermove already fires
 * at pointer rate, and the CSS transform has a transition. Adding a rAF loop
 * would do the same work twice and cost a frame of latency.
 */

/** How far the scene may travel, in px, at full deflection. */
const TILT_RANGE = 14;
/** How far the scene travels across a full viewport of scroll, in px. */
const SCROLL_RANGE = 60;

/** True when the user has asked for reduced motion. */
function prefersReducedMotion(win) {
  return win?.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches === true;
}

/**
 * Wire one bubble field.
 *
 * @param {HTMLElement} field the `.fc-bubbles` element carrying `data-bubbles`
 * @param {Window|Document} root the element to listen on for scroll (usually window)
 * @returns {{destroy: () => void}|null} null when the field cannot be driven
 */
export function initBubbleField(field, root) {
  if (!field) return null;
  const scene = field.querySelector('.fc-bubbles-scene');
  if (!scene) return null;

  // Resolve the window from the field itself rather than the ambient global:
  // that keeps the module usable from a test runner, where `window` is undefined
  // and the old ambient reference threw before anything could be asserted.
  const win = root || field.ownerDocument?.defaultView || globalThis;

  // Reduced motion keeps the composition and drops the movement. Returning a
  // teardown-shaped object rather than null keeps callers uniform.
  if (prefersReducedMotion(win)) {
    return { destroy() {}, animated: false };
  }

  let raf = 0;
  let destroyed = false;
  let tiltX = 0;
  let tiltY = 0;

  function paint() {
    raf = 0;
    if (destroyed) return;
    scene.style.setProperty('--tilt-x', tiltX.toFixed(2));
    scene.style.setProperty('--tilt-y', tiltY.toFixed(2));
  }

  function schedule() {
    // One paint per frame at most, however fast the pointer moves.
    if (!raf) raf = requestAnimationFrame(paint);
  }

  function onPointerMove(event) {
    const box = field.getBoundingClientRect();
    if (!box.width || !box.height) return;
    // -1..1 from the centre of the field, so tilt is symmetric and proportional
    // to where the pointer is over the *scene*, not the viewport.
    const nx = ((event.clientX - box.left) / box.width) * 2 - 1;
    const ny = ((event.clientY - box.top) / box.height) * 2 - 1;
    tiltX = Math.max(-1, Math.min(1, nx)) * TILT_RANGE;
    tiltY = Math.max(-1, Math.min(1, ny)) * TILT_RANGE;
    schedule();
  }

  function onScroll() {
    if (destroyed) return;
    const y = win.scrollY ?? 0;
    // Negative so the field lags the page: it appears to sit behind content.
    scene.style.setProperty('--scroll', (-Math.min(y, 1200) / 1200 * SCROLL_RANGE).toFixed(2));
  }

  function onLeave() {
    // Ease back to rest rather than snapping.
    tiltX = 0;
    tiltY = 0;
    schedule();
  }

  // The field itself never receives pointer events (it is decorative), so the
  // listener goes on the window: the tilt should respond wherever the pointer
  // is, not only over the bubbles.
  win.addEventListener('pointermove', onPointerMove, { passive: true });
  win.addEventListener('pointerleave', onLeave, { passive: true });
  win.addEventListener('scroll', onScroll, { passive: true });
  onScroll();

  return {
    animated: true,
    /** Exposed so tests can drive the transform without a real pointer. */
    setTilt(x, y) {
      tiltX = x;
      tiltY = y;
      paint();
    },
    get tilt() { return [tiltX, tiltY]; },
    destroy() {
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      win.removeEventListener('pointermove', onPointerMove);
      win.removeEventListener('pointerleave', onLeave);
      win.removeEventListener('scroll', onScroll);
    },
  };
}

/**
 * Start every bubble field on the page.
 * @returns {{destroy: () => void, fields: number}}
 */
export function initBubbles(root = document) {
  const fields = [...root.querySelectorAll('[data-bubbles]')];
  const instances = fields.map((field) => initBubbleField(field)).filter(Boolean);
  return {
    fields: instances.length,
    destroy() {
      instances.forEach((instance) => instance.destroy());
    },
  };
}

// Self-initialise, guarded the same way hero.js guards itself so the module can
// be imported by tests without booting against a shared DOM twice.
if (typeof document !== 'undefined' && !window.__fcBubblesInit) {
  window.__fcBubblesInit = true;
  window.__fcBubblesApi = initBubbles(document);
}
