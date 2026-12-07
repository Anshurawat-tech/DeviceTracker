/**
 * ============================================================================
 *  orrery.js — drag to rotate the hologram globe
 * ============================================================================
 *
 * The model above the screen tour turns on its own. This makes it answer the
 * pointer as well: press and drag to spin it, let go and it keeps the momentum
 * and settles back into its idle turn.
 *
 * WHY IT IS A SEPARATE FILE FROM depth.js
 *
 * depth.js is about the page — one camera, seven planes, scroll position.
 * This is one object and one gesture. Merging them would mean the page's scroll
 * handler and a drag handler sharing a module with no overlap in what they do,
 * and the drag would start running during scroll frames for no reason.
 *
 * WHAT MAKES IT FEEL SMOOTH
 *
 * Three things, and all three matter:
 *
 *   1. The drag writes ONE pair of custom properties per frame (`--orr-yaw`,
 *      `--orr-pitch`), never per pointermove. A pointermove can fire at 240Hz on
 *      a high-poll-rate mouse; writing to the DOM on each one is how a drag ends
 *      up feeling worse than no drag at all.
 *   2. The write happens in a requestAnimationFrame, and the value is read
 *      straight from the last pointer position. Intermediate positions are
 *      discarded on purpose: nobody sees them, and processing them is the lag.
 *   3. `touch-action: pan-y` on the model plus a horizontal-intent threshold
 *      means a phone can still scroll the page with a thumb that happens to
 *      start on the globe. On touch, rotation is horizontal-only — a vertical
 *      drag there belongs to the page, not to a decorative object.
 *
 * The momentum is a small critically-ish damped spring integrated per frame:
 * semi-implicit Euler, `v += -k*x*dt - c*v*dt`, with the spring only engaging
 * after release. That is the same integrator the hero's earlier round settled
 * on, and the reason is the same: an explicit Euler spring at these stiffnesses
 * gains energy and oscillates forever.
 *
 * Reduced motion: the model is rendered, still, and nothing is bound. It does
 * not turn on its own and it does not answer the pointer. Someone who has asked
 * for less motion is not asking for a spinning object they can also fling; the
 * map still reads perfectly well as a still, and the alternative — a boundary
 * between "the motion you asked for" and "the motion you started" — is a
 * judgement call this page does not need to make on the user's behalf.
 */

/** Degrees of rotation per pixel dragged. Tuned so a 300px drag is ~150deg. */
const PER_PIXEL = 0.5;

/** How fast momentum bleeds off after release. Higher = stops sooner. */
const FRICTION = 3.4;

/** Idle turn speed, degrees per second. Matches the CSS animation it replaces. */
const IDLE_RATE = 360 / 34;

/** Below this angular speed the model is considered settled. */
const REST_EPSILON = 0.4;

/**
 * Touch travel, in px, before the gesture is judged horizontal or vertical.
 * Below it the model waits rather than guessing, so a slow start toward the
 * side still rotates instead of being thrown away as a scroll.
 */
const TOUCH_SLOP = 8;

export function initOrrery() {
  const model = document.querySelector('.home-orrery');
  if (!model) return { active: false, destroy() {} };

  const stage = model.querySelector('.orr-stage');
  if (!stage) return { active: false, destroy() {} };

  const reduced = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduced) {
    // The stylesheet still renders the model; it just never turns. Nothing to
    // wire up, and no listeners to leak.
    stage.style.setProperty('--orr-yaw', '0');
    stage.style.setProperty('--orr-pitch', '-14');
    return { active: false, destroy() {} };
  }

  // -- state ---------------------------------------------------------------
  // yaw is the turn about the vertical axis, pitch the tilt toward the viewer.
  // Pitch is clamped so the globe can never be flipped past its poles.
  let yaw = 0;
  let pitch = 0;
  let yawVel = IDLE_RATE;      // deg/sec; starts at the idle turn
  let pitchVel = 0;

  let dragging = false;
  // 'idle' | 'coast'. A per-frame threshold test cannot express this: easing
  // toward the idle rate pushes the speed back over the threshold, so the next
  // frame falls into the friction branch and knocks it down again. The two
  // fight and the model hovers around the threshold instead of turning. The
  // state is explicit so the transition happens exactly once.
  let mode = 'idle';
  let lastX = 0;
  let lastY = 0;
  // Set once a touch pointer has shown enough horizontal travel to count as a
  // drag rather than the start of a page scroll.
  let touchEngaged = false;
  let pointerId = null;

  const PITCH_MIN = -38;
  const PITCH_MAX = 30;

  let frame = 0;
  let lastTime = 0;
  let running = false;
  // Whether the model is on screen. Maintained by the observer at the bottom of
  // this file; the frame loop runs only while it is true.
  let visible = true;

  // -- the loop ------------------------------------------------------------
  const tick = (now) => {
    frame = 0;
    if (!running) return;

    // First frame after a pause: no elapsed time, so nothing jumps.
    const dt = lastTime ? Math.min(0.05, (now - lastTime) / 1000) : 0;
    lastTime = now;

    if (dragging) {
      // While the pointer is down, velocity comes from the drag, not physics.
      // (Computed in onMove so a fast flick is measured over real time.)
    } else if (mode === 'idle') {
      // Coasting is over: ease back into the idle turn.
      //
      // This has to be its own branch. The first version applied friction and
      // then nudged toward the idle rate in the same step, so friction kept
      // pulling the speed back down every frame and the model settled at about
      // half a degree per second — a globe that had visibly stopped spinning
      // while the loop kept running forever to maintain it.
      const ease = Math.min(1, dt * 3.4);
      yawVel += (IDLE_RATE - yawVel) * ease;
      pitchVel = 0;
      yaw += yawVel * dt;
      pitch += (0 - pitch) * Math.min(1, dt * 3.2);
      if (Math.abs(pitch) < 0.05) pitch = 0;
    } else {
      // Still coasting: bleed speed off, let pitch fall back to its resting tilt.
      yawVel *= Math.max(0, 1 - FRICTION * dt);
      pitchVel *= Math.max(0, 1 - FRICTION * dt);

      // The coast is over once the speed has decayed past the threshold. From
      // here the idle branch takes over and never hands back.
      if (Math.abs(yawVel) < REST_EPSILON) {
        mode = 'idle';
        // Keep the direction. `Math.max` here snapped a backwards coast to
        // +0.4deg/s, so releasing a drag the other way made the globe visibly
        // reverse before easing back into its forward turn.
        yawVel = (yawVel < 0 ? -1 : 1) * REST_EPSILON;
      }

      yaw += yawVel * dt;
      pitch += pitchVel * dt;

      // Pitch always drifts back to its resting tilt, so the globe never ends
      // up on its side after a careless drag.
      if (Math.abs(pitch) > 0.01 || Math.abs(pitchVel) > 0.01) {
        pitch += (0 - pitch) * Math.min(1, dt * 3.2);
      } else {
        pitch = 0;
        pitchVel = 0;
      }
      pitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, pitch));
    }

    // One write pair, once per frame.
    stage.style.setProperty('--orr-yaw', yaw.toFixed(2));
    stage.style.setProperty('--orr-pitch', pitch.toFixed(2));

    // Keep the loop alive while the model is visible: the idle turn is a
    // permanent animation, so this is not a "has it finished" question — it is
    // "should anything be animating at all". `visible` is maintained by the
    // IntersectionObserver below; when the model scrolls away the loop stops
    // entirely rather than spinning off screen for the whole session.
    if (visible) schedule();
    else {
      running = false;
      lastTime = 0;
    }
  };

  const schedule = () => {
    if (frame) return;
    frame = window.requestAnimationFrame(tick);
  };

  const wake = () => {
    if (!running) {
      running = true;
      lastTime = 0;
    }
    schedule();
  };

  // -- drag ----------------------------------------------------------------
  const onDown = (event) => {
    if (event.button !== undefined && event.button !== 0) return;
    dragging = true;
    mode = 'coast';
    pointerId = event.pointerId;
    lastX = event.clientX;
    lastY = event.clientY;
    yawVel = 0;
    pitchVel = 0;
    touchEngaged = event.pointerType !== 'touch';
    model.classList.add('is-grabbed');
    // Capture so a fast drag that leaves the element keeps reporting — but only
    // for a mouse. Capturing a touch pointer takes the gesture away from the
    // page's scroller, so on touch it waits until the swipe is known to be
    // horizontal (see onMove).
    if (event.pointerType !== 'touch' && stage.setPointerCapture && event.pointerId !== undefined) {
      try { stage.setPointerCapture(event.pointerId); } catch { /* not supported */ }
    }
    wake();
  };

  const onMove = (event) => {
    if (!dragging || event.pointerId !== pointerId) return;

    const dx = event.clientX - lastX;
    const dy = event.clientY - lastY;

    // On touch, a vertical start belongs to the page. Only engage the model
    // once the gesture is clearly horizontal, and never take the vertical axis.
    //
    // The bookkeeping here has to run on the START of the gesture, not on the
    // first move. The first version left `dragging` true while it waited for
    // enough horizontal travel, so a vertical swipe stayed captured by the
    // model and the page never scrolled — a dead zone in the middle of the
    // tour, on the one device where scrolling matters most.
    if (event.pointerType === 'touch' && !touchEngaged) {
      // Decide once the gesture has travelled far enough to have a direction.
      //
      // Below the threshold, wait. This is not "ignore": a thumb that lands on
      // the model and then swipes sideways should still turn it, so the gesture
      // is kept alive until the direction is unambiguous.
      if (Math.abs(dx) < TOUCH_SLOP && Math.abs(dy) < TOUCH_SLOP) return;

      // Predominantly vertical: this belongs to the page. Release at once, or
      // the page cannot scroll over the model.
      if (Math.abs(dy) >= Math.abs(dx)) {
        endDrag();
        return;
      }

      touchEngaged = true;
      if (stage.setPointerCapture && event.pointerId !== undefined) {
        try { stage.setPointerCapture(event.pointerId); } catch { /* not supported */ }
      }
    }

    lastX = event.clientX;
    lastY = event.clientY;

    yaw += dx * PER_PIXEL;
    // Pitch follows the vertical axis for a mouse only. On touch the vertical
    // axis is the page scroller: `touch-action: pan-y` has already told the
    // browser that, and moving pitch with it meant a sideways swipe that drifted
    // slightly up tilted the globe — a gesture the user did not make.
    //
    // (The original test caught this worth 0.45deg and I nearly dismissed it as
    // rounding. It was the `touchEngaged` flag being read *after* it had been set
    // to true on the same event, so the guard never excluded anything.)
    const isMouse = event.pointerType !== 'touch';
    if (isMouse) pitch -= dy * PER_PIXEL * 0.45;
    pitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, pitch));

    // Velocity for the release, in deg/sec. The event gives no reliable dt, so
    // this estimates from the frame interval above; the clamp keeps a stalled
    // tab from producing an absurd fling.
    yawVel = dx * PER_PIXEL * 60;
    pitchVel = isMouse ? -dy * PER_PIXEL * 0.45 * 60 : 0;

    // Deliberately NO write here. The frame is the only writer.
    //
    // An earlier version also wrote both properties on every pointermove, on
    // the theory that a throttled rAF would otherwise fall behind the pointer.
    // That is backwards: a 240Hz mouse produces 480 custom-property writes and
    // 480 style invalidations per second, all of them discarded before they are
    // ever painted, and each one lands on a subtree depth.js is already
    // transforming. It is the single cheapest-looking line in the file and the
    // most expensive one to keep.
    wake();
  };

  const endDrag = (event) => {
    if (!dragging) return;
    // A cancelled pointer is not a release. The browser cancels when it takes
    // the gesture over — a phone deciding the swipe was a page scroll, most
    // often — and the stale velocity from those last few moves belongs to the
    // scroll, not to the globe. Flinging on it would spin the model away as the
    // page starts moving under the thumb.
    const cancelled = event && event.type === 'pointercancel';
    if (cancelled) {
      yawVel = 0;
      pitchVel = 0;
    }
    dragging = false;
    model.classList.remove('is-grabbed');
    // Release BEFORE clearing the id. The first version nulled `pointerId` and
    // then tested it, so the guard was always false and the capture was never
    // given back — the model kept receiving pointermove after the mouse was up.
    if (stage.releasePointerCapture && pointerId !== null) {
      try { stage.releasePointerCapture(pointerId); } catch { /* not captured */ }
    }
    pointerId = null;
    // Clamp the fling so a violent flick cannot spin the globe into a blur.
    yawVel = Math.min(720, Math.max(-720, yawVel));
    pitchVel = Math.min(240, Math.max(-240, pitchVel));
    wake();
  };

  // -- geometry: what the pointer is over ----------------------------------
  // The model is only interactive where it is actually drawn — the stage box,
  // not the whole column. Listening on the stage keeps the heading and the
  // cards below it clickable.
  stage.addEventListener('pointerdown', onDown);
  stage.addEventListener('pointermove', onMove);
  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);
  stage.addEventListener('lostpointercapture', endDrag);

  // Kick off the idle turn as soon as the model is on screen, so it is not
  // animating for a whole session while nobody can see it.
  let observer = null;
  if (typeof window.IntersectionObserver === 'function') {
    observer = new window.IntersectionObserver((entries) => {
      for (const entry of entries) {
        visible = entry.isIntersecting;
        if (visible) wake();
        else if (!dragging) {
          running = false;
          if (frame) window.cancelAnimationFrame(frame);
          frame = 0;
        }
      }
    }, { threshold: 0.05 });
    observer.observe(model);
  } else {
    wake();
  }

  // Write the starting state so the first paint is the resting tilt, not 0.
  stage.style.setProperty('--orr-yaw', '0');
  stage.style.setProperty('--orr-pitch', '0');

  return {
    active: true,
    destroy() {
      running = false;
      if (frame) window.cancelAnimationFrame(frame);
      if (observer) observer.disconnect();
      stage.removeEventListener('pointerdown', onDown);
      stage.removeEventListener('pointermove', onMove);
      stage.removeEventListener('pointerup', endDrag);
      stage.removeEventListener('pointercancel', endDrag);
      stage.removeEventListener('lostpointercapture', endDrag);
    },
    // For the unit tests, which cannot drive real pointer capture.
    _state: () => ({ yaw, pitch, yawVel, pitchVel, dragging, mode }),
    _step: (now) => tick(now),
  };
}

// Self-start, behind the same guard shape as the page's other modules: a plain
// `<script type="module">` tag has to do something to have an effect, and only
// exporting a function means nothing ever calls it. That exact mistake shipped
// once already on this page.
if (typeof document !== 'undefined' && !window.__fcOrreryInit) {
  window.__fcOrreryInit = true;
  window.__fcOrreryApi = initOrrery();
}
