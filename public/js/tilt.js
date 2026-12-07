/**
 * Pointer parallax for the hero hologram.
 *
 * This is the whole illusion, so it is worth being precise about what it does
 * and — more importantly — what it deliberately does not do.
 *
 * Three planes sit at different depths in the card's shared perspective. The
 * pointer's offset from centre is normalised to -1..1 and written to the card
 * as --hgo-px / --hgo-py. Each plane multiplies that by its own depth in the
 * stylesheet, so one pointer move separates the map base from the glass in
 * front of it. That separation is what reads as "floating in air"; the glow is
 * decoration on top of it.
 *
 * What it does not do, and why:
 *
 *   · No rAF loop. The pointer is an event, not an animation. A damping spring
 *     here would smooth the motion nicely but would also keep a frame loop
 *     alive whenever the pointer was moving, on a marketing page, for a value
 *     the CSS `transition` on .hgo-plane already smooths. The stylesheet does
 *     the easing; this only writes the target.
 *   · No listener on touch. A finger has no hovering cursor, and a full-height
 *     hero that shifts under a scroll gesture is worse than one that does not.
 *   · No work when off-screen. The card is tall and the page is long; the
 *     scroll position decides whether a pointer move is worth handling.
 *
 * prefers-reduced-motion turns the parallax off entirely and leaves the planes
 * in their resting position. The cards and the pins still work.
 */

const PARALLAX_RANGE = 1;   // normalised offset, -1..1
const MAX_LIFT = 0.18;      // of the card's height

export function initHeroTilt(root = document) {
  const scene = root.getElementById('hero-3d');
  const card = root.getElementById('hero-3d-card');
  if (!scene || !card) return null;

  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  if (reduced) return { tilt: false, destroy() {} };

  let visible = true;
  /**
   * The scene's box, measured once and then re-measured when it can actually
   * change.
   *
   * getBoundingClientRect forces layout, and a pointermove fires up to once per
   * frame while the pointer is travelling — measuring inside the handler means
   * a forced reflow on every one of them. The box cannot change without a
   * resize or a scroll, so those are the only times it is read.
   */
  let rect = null;
  const measure = () => { rect = scene.getBoundingClientRect(); };
  measure();

  /**
   * Write one pointer position.
   *
   * `rect` is passed in rather than measured per event: getBoundingClientRect
   * forces layout, and a pointermove can fire far more often than a frame.
   */
  function apply(clientX, clientY, rect) {
    if (!rect.width || !rect.height) return;
    const nx = ((clientX - rect.left) / rect.width - 0.5) * 2;
    const ny = ((clientY - rect.top) / rect.height - 0.5) * 2;
    const x = Math.max(-1, Math.min(1, nx)) * PARALLAX_RANGE;
    const y = Math.max(-1, Math.min(1, ny)) * PARALLAX_RANGE;
    card.style.setProperty('--hgo-px', x.toFixed(3));
    card.style.setProperty('--hgo-py', y.toFixed(3));
    // Lift: the projection floats highest when the pointer is centred on the
    // desk, and settles as the pointer moves to the edges — the way a real
    // focal point behaves when you look away from it.
    const lift = (1 - Math.min(1, Math.hypot(x, y))) * MAX_LIFT + 0.42;
    card.style.setProperty('--hgo-lift', lift.toFixed(3));
  }

  // No time-based throttle here, and that is deliberate. An earlier version
  // dropped every pointermove inside a 16ms window, which sounds harmless and
  // is not: the *last* move of a gesture is the one that decides where the
  // scene rests, and it was the one most likely to be dropped, so the
  // projection settled a few degrees away from the pointer. Browsers already
  // coalesce pointermove to one per frame, and the box is cached, so the only
  // work per event is four subtractions and three style writes.
  const onMove = (event) => {
    if (!visible) return;
    if (event.pointerType === 'touch') return;
    if (!rect) measure();
    apply(event.clientX, event.clientY, rect);
  };

  const onLeave = () => {
    // Recentre, so the projection does not stay leaning toward wherever the
    // pointer happened to exit.
    card.style.setProperty('--hgo-px', '0');
    card.style.setProperty('--hgo-py', '0');
    card.style.setProperty('--hgo-lift', '0.5');
  };

  scene.addEventListener('pointermove', onMove, { passive: true });
  scene.addEventListener('pointerleave', onLeave, { passive: true });
  // The box the pointer is measured against moves with the page.
  const onScroll = () => { rect = null; };
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onScroll, { passive: true });

  const io = window.IntersectionObserver
    ? new window.IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
    }, { threshold: 0 })
    : null;
  io?.observe(scene);

  return {
    tilt: true,
    destroy() {
      io?.disconnect();
      scene.removeEventListener('pointermove', onMove);
      scene.removeEventListener('pointerleave', onLeave);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    },
  };
}

// Self-initialise, like hero.js. Kept on window so a page can stop the effect
// and tests can assert against the live instance.
if (typeof document !== 'undefined' && !window.__fcTiltInit) {
  window.__fcTiltInit = true;
  window.__fcTiltApi = initHeroTilt(document);
}
