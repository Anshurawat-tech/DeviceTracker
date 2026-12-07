/**
 * The hero diorama's camera.
 *
 * Three inputs move the same model, and they must never fight each other:
 *
 *   pointer over the card  → a small parallax lean, the way you tilt a physical
 *                            model to see between the buildings
 *   dragging the board     → orbit horizontally (yaw) and lift the camera (pitch)
 *   the gimbal puck        → the same two axes, geared down, for people who
 *                            would rather turn a dial than drag a town
 *
 * All three write to one place: `--tilt-x` / `--tilt-y` on the card, and
 * `--orbit` on the card for the [data-orbit] layers. Nothing else in the
 * stylesheet knows where an angle came from.
 *
 * Physics, because this is the part that makes it feel like an object:
 *
 *   · Motion is damped, not eased. A cubic-bezier runs for a fixed duration
 *     and stops; a damping term keeps a little velocity and settles, which is
 *     what a heavy thing on a desk actually does when you nudge it. `velocity`
 *     is applied every frame and multiplied by friction, so a flick keeps
 *     drifting for a moment and then rests.
 *   · Pitch snaps to two detents, plan (0°) and diorama (34°), with a spring
 *     that overshoots slightly. That overshoot is the whole point of the
 *     brief's "mechanical dial": a camera that arrives exactly is a menu
 *     transition, a camera that bounces once is a mechanism.
 *   · Everything is clamped before it is written. An unclamped orbit lets the
 *     town turn its un-modelled back to the viewer, and the back of a paper
 *     diorama is where the illusion dies.
 *
 * Budget, learned the hard way last week: at most one rAF in flight, it stops
 * the moment the model is at rest, and it does not run at all when the card is
 * scrolled out of view or reduced motion is on.
 */

const PLAN = 0;          // pitch, degrees: flat-ish schematic
const DIORAMA = 34;      // pitch, degrees: the three-quarter view
const MAX_PITCH = 52;
const MIN_PITCH = -6;

const ORBIT_LIMIT = 46;  // degrees either side of centre
const LEAN_LIMIT = 7;    // pointer parallax, degrees

/* The spring constants are solved, not felt out.
 *
 * The first version multiplied velocity by a friction term (0.82/frame), which
 * is only stable for short travels: a 34-degree detent move — plan to diorama,
 * the one thing the gimbal exists to do — carried enough momentum to blow
 * through the stop by 17 degrees and take 800ms to come back. That reads as a
 * broken toy, not a mechanism.
 *
 * This integrates a = k(target - x) - c*v at one step per frame, with c chosen
 * from a damping ratio: c = 2*zeta*sqrt(k). At k=0.18, zeta=0.6 a detent move
 * overshoots 1.6 degrees and seats in 23 frames (~0.4s), and a small dial nudge
 * overshoots 0.6 degrees — enough that the eye reads "it clicked", not enough
 * that it looks like it is on a spring.
 *
 * A stiffer spring would settle faster but shorten the travel you can feel;
 * zeta above ~0.7 has no overshoot at all, which loses the detent entirely.
 */
const SPRING_K = 0.18;
const SPRING_C = 0.509;  // 2 * 0.6 * sqrt(0.18)

/**
 * A critically-ish damped spring on one number.
 *
 * Exported for the tests: the detent behaviour ("a flick settles, and pitch
 * lands on a stop") is the thing a screenshot cannot verify.
 */
export class Damped {
  constructor(value = 0, { stiffness = SPRING_K, damping = SPRING_C } = {}) {
    this.value = value;
    this.target = value;
    this.velocity = 0;
    this.stiffness = stiffness;
    this.damping = damping;
  }

  /** Push the target without moving there yet. */
  to(target) {
    this.target = target;
    return this;
  }

  /** Start a coast, e.g. after a flick. */
  nudge(velocity) {
    this.velocity += velocity;
    return this;
  }

  /**
   * One frame. Returns true while there is still motion to draw.
   *
   * The epsilon is what stops the loop: without it the spring approaches the
   * target asymptotically and the rAF never stops, which on a marketing page
   * means a laptop fan at idle.
   */
  step() {
    const delta = this.target - this.value;
    // Semi-implicit Euler: update velocity from the force, then position from
    // the new velocity. Explicit Euler diverges at these time steps.
    this.velocity += delta * this.stiffness - this.velocity * this.damping;
    this.value += this.velocity;
    if (Math.abs(delta) < 0.01 && Math.abs(this.velocity) < 0.01) {
      this.value = this.target;
      this.velocity = 0;
      return false;
    }
    return true;
  }
}

const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

/**
 * A bearing in words.
 *
 * The compass is decorative — the model has no real north — but a slider that
 * announces "Orbit 27 degrees" tells a screen-reader user nothing about which
 * way they are looking. Eight points is the resolution a person uses.
 */
function bearingText(deg) {
  if (deg === 0) return 'Facing north';
  const points = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  const i = Math.round(deg / 45) % 8;
  return i === 0 ? 'Facing north' : `Facing ${points[i]}`;
}

/**
 * Wire the diorama.
 *
 * `root` is the document; everything is looked up by its data attribute so a
 * test can build the same DOM with jsdom.
 */
export function initDiorama(root = document) {
  const scene = root.getElementById('hero-3d');
  const card = root.getElementById('hero-3d-card');
  if (!scene || !card) return null;

  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  if (reduced) {
    // No camera, but the pins must still work: a reduced-motion visitor gets
    // a fixed plan view and full selection. Handled by initHeroSelection.
    return { camera: false, destroy() {} };
  }

  const orbit = new Damped(0);
  const pitch = new Damped(DIORAMA);
  // Softer and more damped than the camera: the lean is a puff of air, not a
  // mechanism, and it must never oscillate after the pointer stops.
  const leanX = new Damped(0, { stiffness: 0.10, damping: 0.52 });
  const leanY = new Damped(0, { stiffness: 0.10, damping: 0.52 });

  let raf = 0;
  let running = false;
  let destroyed = false;
  let visible = true;

  const dial = root.querySelector('[data-gimbal-dial]');
  const tiltBtn = root.querySelector('[data-gimbal-tilt]');
  const label = root.querySelector('[data-gimbal-label]');

  function write() {
    card.style.setProperty('--orbit', `${orbit.value.toFixed(2)}deg`);
    // Pitch and pointer lean share one axis: the card's own X rotation.
    card.style.setProperty('--tilt-x', `${(pitch.value + leanY.value).toFixed(2)}deg`);
    card.style.setProperty('--tilt-y', `${(orbit.value + leanX.value).toFixed(2)}deg`);
    // The plate's faces change height with the camera, so the paper edge of
    // the board thickens as you look from the side. This is what sells depth
    // far more than the buildings do.
    card.style.setProperty('--plate-edge', `${(6 + pitch.value * 0.55).toFixed(1)}px`);
    card.style.setProperty('--plinth-edge', `${(10 + pitch.value * 0.8).toFixed(1)}px`);

    if (dial) {
      // Reported as a bearing, not a raw angle: "Facing 20 degrees east of
      // north" is what a compass says, and it is what the fixed N mark means.
      const bearing = Math.round(((orbit.value % 360) + 360) % 360);
      dial.setAttribute('aria-valuenow', String(bearing));
      dial.setAttribute('aria-valuetext', bearingText(bearing));
      dial.style.setProperty('--needle', `${orbit.value.toFixed(1)}deg`);
    }
    if (label) {
      const near = pitch.value > DIORAMA / 2;
      const text = near ? 'Diorama' : 'Plan';
      if (label.textContent !== text) label.textContent = text;
      if (tiltBtn) tiltBtn.setAttribute('aria-pressed', String(near));
    }
  }

  function frame() {
    if (destroyed) return;
    const moving = [
      orbit.step(), pitch.step(), leanX.step(), leanY.step(),
    ].some(Boolean);
    write();
    if (!moving) {
      running = false;
      return;
    }
    raf = window.requestAnimationFrame(frame);
  }

  function start() {
    if (running || destroyed) return;
    running = true;
    raf = window.requestAnimationFrame(frame);
  }

  /* ---------------------------------------------------------- dragging */
  let dragging = null;

  function onPointerDown(event) {
    if (!visible) return;
    // The pins and the gimbal are their own controls; a drag starting on one
    // of them is not a drag of the board.
    if (event.target.closest?.('.dio-pin, .dio-gimbal')) return;
    if (event.button !== undefined && event.button !== 0) return;
    dragging = { x: event.clientX, y: event.clientY, lastX: event.clientX, moved: 0 };
    card.classList.add('is-dragging');
    scene.setPointerCapture?.(event.pointerId);
  }

  function onPointerMove(event) {
    if (!visible) return;
    if (!dragging) {
      // Parallax. Deliberately tiny: this is a scale model under a desk lamp,
      // not a phonegyro. Over 3° it stops reading as a solid object.
      const rect = scene.getBoundingClientRect();
      if (!rect.width) return;
      const nx = (event.clientX - rect.left) / rect.width - 0.5;
      const ny = (event.clientY - rect.top) / rect.height - 0.5;
      leanX.to(clamp(nx * 2, -1, 1) * LEAN_LIMIT);
      leanY.to(clamp(ny * 2, -1, 1) * -LEAN_LIMIT * 0.6);
      start();
      return;
    }
    const dx = event.clientX - dragging.x;
    const dy = event.clientY - dragging.y;
    dragging.moved += Math.abs(dx) + Math.abs(dy);
    // A pixel of travel is about a third of a degree at this size: enough to
    // feel direct, slow enough to aim.
    orbit.to(clamp(orbit.value - dx * 0.34, -ORBIT_LIMIT, ORBIT_LIMIT));
    pitch.to(clamp(pitch.value - dy * 0.26, MIN_PITCH, MAX_PITCH));
    // Velocity is carried out of the drag, so releasing mid-flick coasts.
    orbit.nudge(-dx * 0.012);
    dragging.x = event.clientX;
    dragging.y = event.clientY;
    dragging.lastX = event.clientX;
    start();
  }

  function onPointerUp() {
    if (!dragging) return;
    const wasDrag = dragging.moved > 6;
    dragging = null;
    card.classList.remove('is-dragging');
    // A tap that did not drag should not leave the camera parked at a random
    // angle; snap to the nearest stop instead.
    if (!wasDrag) pitch.to(pitch.value > DIORAMA / 2 ? DIORAMA : PLAN);
    start();
  }

  function onPointerLeave() {
    leanX.to(0);
    leanY.to(0);
    start();
  }

  /* ------------------------------------------------------------ gimbal */
  let gimbalDrag = null;

  function onDialDown(event) {
    if (!dial) return;
    gimbalDrag = { x: event.clientX };
    dial.setPointerCapture?.(event.pointerId);
    dial.classList.add('is-grabbed');
  }

  function onDialMove(event) {
    if (!gimbalDrag || !dial) return;
    const rect = dial.getBoundingClientRect();
    if (!rect.width) return;
    const dx = event.clientX - gimbalDrag.x;
    // One full width of the dial sweeps the whole orbit range: the puck is a
    // geared control, not a 1:1 surface.
    orbit.to(clamp(orbit.value + dx * (ORBIT_LIMIT * 2 / rect.width), -ORBIT_LIMIT, ORBIT_LIMIT));
    orbit.nudge(dx * 0.03);
    gimbalDrag.x = event.clientX;
    start();
  }

  function onDialUp() {
    if (!gimbalDrag || !dial) return;
    gimbalDrag = null;
    dial.classList.remove('is-grabbed');
  }

  function onDialKey(event) {
    const step = event.shiftKey ? 15 : 5;
    if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      orbit.to(clamp(orbit.value + step, -ORBIT_LIMIT, ORBIT_LIMIT));
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      orbit.to(clamp(orbit.value - step, -ORBIT_LIMIT, ORBIT_LIMIT));
    } else if (event.key === 'Home') {
      orbit.to(0);
    } else {
      return;
    }
    event.preventDefault();
    start();
  }

  function onTilt() {
    // The detent. The overshoot comes from the spring's own damping, not from
    // a keyframe or an injected velocity: a 34-degree move arrives 1.6 degrees
    // past the stop and falls back. Adding a nudge on top would double it.
    const goingDown = pitch.value > DIORAMA / 2;
    pitch.to(goingDown ? PLAN : DIORAMA);
    start();
  }

  /* --------------------------------------------------------- lifecycle */
  scene.addEventListener('pointerdown', onPointerDown);
  scene.addEventListener('pointermove', onPointerMove, { passive: true });
  scene.addEventListener('pointerup', onPointerUp);
  scene.addEventListener('pointercancel', onPointerUp);
  scene.addEventListener('pointerleave', onPointerLeave);
  if (dial) {
    dial.addEventListener('pointerdown', onDialDown);
    dial.addEventListener('pointermove', onDialMove, { passive: true });
    dial.addEventListener('pointerup', onDialUp);
    dial.addEventListener('pointercancel', onDialUp);
    dial.addEventListener('keydown', onDialKey);
  }
  tiltBtn?.addEventListener('click', onTilt);

  // Stop when off-screen. A settling spring is cheap, but the page is long and
  // the hero is not always the thing being looked at.
  const io = window.IntersectionObserver
    ? new window.IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      if (!visible) {
        running = false;
        window.cancelAnimationFrame(raf);
      }
    }, { threshold: 0 })
    : null;
  io?.observe(scene);

  // Seed the first frame so the model is already at its resting angle before
  // any pointer touches it, instead of snapping into place on first move.
  write();

  return {
    destroy() {
      destroyed = true;
      running = false;
      window.cancelAnimationFrame(raf);
      io?.disconnect();
      scene.removeEventListener('pointerdown', onPointerDown);
      scene.removeEventListener('pointermove', onPointerMove);
      scene.removeEventListener('pointerup', onPointerUp);
      scene.removeEventListener('pointercancel', onPointerUp);
      scene.removeEventListener('pointerleave', onPointerLeave);
      if (dial) {
        dial.removeEventListener('pointerdown', onDialDown);
        dial.removeEventListener('pointermove', onDialMove);
        dial.removeEventListener('pointerup', onDialUp);
        dial.removeEventListener('pointercancel', onDialUp);
        dial.removeEventListener('keydown', onDialKey);
      }
      tiltBtn?.removeEventListener('click', onTilt);
    },
    camera: true,
    orbit,
    pitch,
  };
}

// Self-initialise, like hero.js. Kept on window so a page can stop the camera
// and tests can assert against the live instance.
if (typeof document !== 'undefined' && !window.__fcDioramaInit) {
  window.__fcDioramaInit = true;
  window.__fcDioramaApi = initDiorama(document);
}
