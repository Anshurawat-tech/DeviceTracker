/**
 * ============================================================================
 *  orrery.js — a turning globe with places on it
 * ============================================================================
 *
 * Four markers on a sphere: Priya at home, Aarav at school, Dev on Market Road,
 * and the Joshis up in Nainital. The ball turns slowly on its own and answers a
 * drag. Let go mid-flick and it keeps the momentum and settles back into its
 * idle turn.
 *
 * WHY THE MATHS IS HERE AND NOT IN CSS
 *
 * The first version rotated a `preserve-3d` scene and let the browser do it.
 * That cannot work, and the reason is geometric rather than a matter of tuning:
 * `rotateY` on a group containing a filled disc FORESHORTENS the disc. The
 * silhouette of a sphere is a circle seen from every angle, so the moment the
 * silhouette lives inside the rotation, the model is a pancake in a tilt — and
 * that is exactly what it looked like.
 *
 * So the model is built the way the geometry actually works:
 *
 *   · the silhouette is a circle that never moves, and clips what is inside it;
 *   · the graticule is a texture on a surface 2x the ball's width, slid sideways
 *     by the yaw (a ball rolling under a fixed light). Its spacing is projected
 *     from real angles, so meridians bunch toward the limb;
 *   · each marker is a point on the sphere, projected to 2d on every frame. Its
 *     label, its leader line and its stem are placed from the same projection,
 *     so none of them can drift off the marker.
 *
 * That leaves no 3d transform in the model at all — the whole thing is one
 * transform on the surface plus a handful of left/top writes, which is both
 * more correct and far cheaper than the 3d scene it replaces.
 *
 * The frame is the only writer. A pointermove can fire at 240Hz; writing to the
 * DOM on each one is how a drag ends up feeling worse than no drag at all, so
 * moves only update numbers.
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

/** The sphere, in radians. Tilted toward the viewer so it does not read as a disc. */
const TILT = 14 * (Math.PI / 180);

/**
 * Angular half-width of one viewport of the turning surface.
 *
 * The surface is 2x the ball's width and holds two copies of the graticule, so
 * one copy spans the ball's diameter. It has to span W = pi of longitude for the
 * meridians to land at the right places at the seam, which is why the surface is
 * wider than the sphere: at the limb, one quadratic stretch is standing in for
 * an angle that is diverging.
 */
const SURFACE_SPAN = Math.PI;

/**
 * A point on the sphere, projected to a unit circle.
 *
 * `az` is longitude in degrees, `polar` is polar angle from the north pole in
 * degrees, and `tilt` leans the pole toward the viewer. Returns z with +1 at the
 * viewer, so the caller can decide what is on the front and fade what is not.
 */
function projectSphere(az, polar, yawDeg, tilt) {
  const a = (az - yawDeg) * (Math.PI / 180);
  const p = polar * (Math.PI / 180);

  // In the sphere's own frame.
  const sx = Math.sin(p) * Math.sin(a);
  const sy = -Math.cos(p);
  const sz = Math.sin(p) * Math.cos(a);

  // Lean the pole toward the viewer: rotate about X.
  const ct = Math.cos(tilt);
  const st = Math.sin(tilt);
  return {
    x: sx,
    y: sy * ct - sz * st,
    z: sy * st + sz * ct,
  };
}

/**
 * The graticule texture, painted from projected angles.
 *
 * Meridian spacing is the whole trick. On a real globe seen from outside, the
 * longitude lines crowd toward the limb — evenly spaced lines read as a flat
 * poster of a globe, which is the exact tell this model is trying not to have.
 * So the stops are placed by projecting each meridian and reading back where it
 * lands, rather than by dividing the width into equal parts.
 *
 * Painted as one background on one element, because a `background-image` is
 * rasterised once and then moved by the compositor. The previous version had a
 * masked conic gradient, which cannot be composited and re-rastered a
 * screen-sized layer every frame.
 */
function graticuleBackground(coolRgb) {
  const stops = [];
  const MERIDIANS = 12;
  const R = 132; // chosen so the projection fills the surface without clipping
  const CX = R;
  const line = `rgba(${coolRgb}, 0.30)`;

  // One copy of the ball, spanning [0, 2R] in the gradient's coordinates.
  // Longitudes: project the equator crossing, which is what a viewer sees.
  for (let i = 0; i < MERIDIANS; i += 1) {
    const az = i * (360 / MERIDIANS);
    // The equator crossing of meridian `az` is the point (sin a, 0, cos a)
    // rotated by nothing — its screen x is simply sin(a) * R.
    const a = az * (Math.PI / 180);
    const x = CX + Math.sin(a) * R;
    stops.push(`${line} ${(x / (2 * R) * 100).toFixed(3)}% 0.42%`);
  }

  // Latitudes: circles of constant polar angle draw as ellipses on a sphere, so
  // they are painted as radial bands rather than lines. Three is enough to read
  // as a graticule at this size and few enough not to turn into graph paper.
  return {
    meridians: `linear-gradient(90deg, ${stops.join(', ')}),`,
    parallels:
      'radial-gradient(ellipse 50% 34% at 50% 50%, transparent 49.6%, ' + line + ' 49.6% 50.1%, transparent 50.1%),'
      + 'radial-gradient(ellipse 50% 68% at 50% 50%, transparent 49.6%, ' + line + ' 49.6% 50.1%, transparent 50.1%),'
      + 'radial-gradient(ellipse 50% 96% at 50% 50%, transparent 49.6%, ' + line + ' 49.6% 50.1%, transparent 50.1%),',
  };
}

export function initOrrery() {
  const model = document.querySelector('.home-orrery');
  if (!model) return { active: false, destroy() {} };

  const stage = model.querySelector('.orr-stage');
  if (!stage) return { active: false, destroy() {} };

  const surface = stage.querySelector('.orr-surface');
  const pins = [...stage.querySelectorAll('.orr-pin')];
  const labels = [...stage.querySelectorAll('.orr-label')];
  if (!surface || !pins.length) return { active: false, destroy() {} };

  const reduced = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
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
  let resizeObserver = null;
  const onResize = () => { measure(); render(); };
  // Whether the model is on screen. Maintained by the observer at the bottom of
  // this file; the frame loop runs only while it is true.
  let visible = true;

  // -- paint ---------------------------------------------------------------
  // Everything below runs once per frame, in this order, and the DOM is the only
  // place any of it lands. Keeping the reads (the ball's size) out of here is
  // deliberate: they are measured on resize, not sixty times a second.

  /**
   * Geometry in px, measured on resize and never inside the frame loop — a
   * layout read in the middle of a frame is the one thing guaranteed to cost a
   * synchronous re-layout.
   *
   * `radius` comes from the ball rather than the stage, and `room` from the
   * model's own box: the pills hang outside the ball, and how far out they can
   * go before they push the page wider is a property of the container, not of
   * the model.
   */
  let radius = 0;
  let room = 0;
  let tagWidth = 74;
  const measure = () => {
    const ball = stage.querySelector('.orr-ball');
    const box = (ball || stage).getBoundingClientRect();
    radius = box.width / 2 || radius;
    const outer = model.getBoundingClientRect().width;
    room = outer > 0 ? outer / 2 : radius * 1.6;
    // The pills are different widths because the names are. Read one of them so
    // the clamp below uses the real thing rather than a constant that is right
    // for exactly one of the four.
    const tag = stage.querySelector('.orr-tag');
    const measured = tag && tag.getBoundingClientRect ? tag.getBoundingClientRect().width : 0;
    if (measured > 0) tagWidth = measured;
  };

  /** True once the graticule has been painted. It never changes after that. */
  let painted = false;
  const style = window.getComputedStyle(stage);
  const paintSurface = () => {
    if (painted) return;
    painted = true;
    const cool = style.getPropertyValue('--holo-cool-rgb').trim() || '150, 202, 244';
    const { meridians, parallels } = graticuleBackground(cool);
    surface.style.setProperty('--orr-graticule', meridians + '\n    ' + parallels);
  };

  const setPx = (el, name, value) => el.style.setProperty(name, `${value.toFixed(1)}px`);

  /**
   * Put marker `i`'s label beside its marker, `depth` being that marker's z
   * (<= 0 means hidden).
   *
   * The pill is anchored at the far end of the leader, so it clears the ball
   * itself: a label floating over the surface is unreadable, and at this size it
   * is also the difference between "four places on a globe" and "four pills on
   * top of each other". The horizontal offset therefore runs past the BALL's
   * edge, not just past the marker.
   */
  const placeLabel = (i, cx, cy, depth) => {
    const label = labels[i];
    if (!label) return;
    // Which side a label hangs on is a property of the PLACE, baked into the
    // markup — not recomputed from the projection. Deriving it from the
    // projected x flipped it as the marker crossed the middle; deriving it from
    // the azimuth flipped it at the limb. Either way a pill jumping across the
    // globe reads as a glitch, and fixed sides make a same-height collision
    // impossible: only one place sits at a given height on a given side.
    const side = Number(pins[i].style.getPropertyValue('--orr-side')) || 1;

    // Push the pill out to the BALL's edge and a little past it, measured from
    // the centre of the ball rather than from the marker.
    //
    // Offsetting from the marker is what put labels on top of the surface: a
    // marker near the middle of the ball is ~0.4R from centre, so a fixed
    // `0.42R + 6` offset from it barely clears the centre, let alone the limb.
    // Anchoring to the silhouette instead means the pill is always in clear
    // space, however far into the face its marker has travelled; the leader line
    // is just as long as it needs to be to reach back to the marker.
    const sideX = Math.max(0, side * (cx - radius));   // marker's reach on its own side
    // Desired: well clear of the silhouette, so the pill reads as sitting beside
    // the globe rather than stuck to it. 1.2R leaves a gap of about a fifth of
    // the radius between the ball's edge and the near edge of the pill.
    const want = Math.max(radius * 1.2, sideX + 16);
    // Available: the pill has to fit inside the model's own box or it widens the
    // page. On a phone this is the binding constraint, and the leader simply gets
    // shorter — which is why the marker's stem, not the label, is what tells you
    // where a place is at small sizes.
    const most = Math.max(radius * 1.04, room - 6 - tagWidth);
    const target = Math.min(want, most);
    const lx = radius + side * target;
    // Lift the pill above its own marker by a fixed amount plus its depth, so
    // labels at the same side and similar height separate as they come forward.
    const ly = cy - 13 - depth * 8;
    setPx(label, '--orr-label-x', lx - radius);
    setPx(label, '--orr-label-y', ly - radius);
    label.setAttribute('data-side', side === 1 ? '1' : '-1');
    // The leader always spans from the pill back to the marker, so it is the gap
    // between the two, not a constant.
    setPx(label, '--orr-leader-len', Math.max(8, Math.abs(lx - cx)));
    // A hidden marker's label is parked here with zero opacity: positioned, so
    // it cannot be caught at the centre of the ball, but invisible.
    label.style.setProperty('--orr-label-opacity',
      depth <= 0.02 ? '0' : Math.min(1, (depth - 0.02) * 6).toFixed(2));
  };

  const render = () => {
    if (!radius) measure();
    paintSurface();

    // The surface is 2x the ball and slides by exactly one ball per 360deg of
    // yaw, so the texture wraps without a seam. 50% of the surface is one ball,
    // so the offset is (yaw/360) * 50% of the surface's own width.
    surface.style.transform = `translate3d(${((yaw / 360) * 50).toFixed(3)}%, 0, 0)`;

    const tilt = TILT + (pitch * Math.PI) / 180;
    const r = radius;

    // The marker nearest the viewer carries the halo. Computed before the loop so
    // the halo moves between markers instead of being pinned to a fixed index.
    let lead = -1;
    let leadZ = 0;

    for (let i = 0; i < pins.length; i += 1) {
      const pin = pins[i];
      const az = parseFloat(pin.style.getPropertyValue('--az')) || 0;
      const polar = parseFloat(pin.style.getPropertyValue('--polar')) || 0;
      const p = projectSphere(az, polar, yaw, tilt);
      if (p.z > leadZ) { leadZ = p.z; lead = i; }

      // Anything behind the ball is drawn but hidden — and it keeps being moved,
      // so the 3d occlusion illusion doesn't break at the limb.
      const front = p.z > 0;
      const cx = r + p.x * r;
      const cy = r + p.y * r;

      pin.style.left = `${cx.toFixed(1)}px`;
      pin.style.top = `${cy.toFixed(1)}px`;
      pin.style.opacity = front ? '1' : '0';

      if (!front) {
        // Park the label on its marker even though it is hidden. Leaving it
        // unpositioned leaves it at left:50% top:50% — the centre of the ball —
        // and it then appears to slide out of the middle as the marker comes
        // round. It also means "four labels in the same place" is a state the
        // model can actually be caught in.
        placeLabel(i, cx, cy, 0);
        continue;
      }

      // Stems stand along the surface normal as seen on screen, so a marker near
      // the limb leans outward instead of standing straight up.
      const lean = (p.x / r) * 30; // degrees
      pin.style.setProperty('--orr-stem-rot', `${lean.toFixed(1)}deg`);
      const stem = 11 + p.z * 7;
      setPx(pin, '--orr-stem-len', stem);
      pin.style.setProperty('--orr-tip-x', '0px');
      setPx(pin, '--orr-tip-y', -stem);

      // The foot ellipse, squashed by the viewing angle.
      setPx(pin, '--orr-anchor-w', 9 * Math.abs(p.z) + 3);
      setPx(pin, '--orr-anchor-h', 4);

      // Exactly one marker gets the halo. An attribute, not an inline custom
      // property: CSS cannot reliably substring-match the style attribute,
      // because the browser normalises it to `--name: value`.
      if (i === lead) pin.setAttribute('data-lead', '');
      else pin.removeAttribute('data-lead');

      placeLabel(i, cx, cy, p.z);
    }
  };

  // Reduced motion is handled HERE, after the projection exists, rather than at
  // the top of the function. The first version of this block sat above
  // `paintSurface` and `render` and called them, which is a temporal dead zone
  // error: the module threw on every page load for anyone with the setting on,
  // and the model was simply missing. Cheap to write, invisible without a test.
  if (reduced) {
    // The model is still built and still readable — it just does not turn. One
    // render at yaw 0 puts the graticule and the markers where they belong, and
    // then nothing else runs: no loop, no listeners, nothing to leak.
    //
    // (The first version wrote two custom properties here and returned. That was
    // when the CSS did the geometry; now that the projection lives in JS, a
    // single property write would leave four markers stacked at the centre.
    // Reduced motion is a still globe, not a broken one.)
    paintSurface();
    measure();
    render();
    return { active: false, destroy() {} };
  }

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

    render();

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
    if (isMouse) pitch -= dy * PER_PIXEL * 0.3;
    pitch = Math.min(PITCH_MAX, Math.max(PITCH_MIN, pitch));

    // Velocity for the release, in deg/sec. The event gives no reliable dt, so
    // this estimates from the frame interval above; the clamp keeps a stalled
    // tab from producing an absurd fling.
    yawVel = dx * PER_PIXEL * 60;
    pitchVel = isMouse ? -dy * PER_PIXEL * 0.3 * 60 : 0;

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

  // Size is measured once here and again on resize — never per frame, and never
  // from inside the loop, where a layout read in the middle of a frame is the
  // one thing guaranteed to cost a synchronous re-layout.
  measure();
  if (typeof window.ResizeObserver === 'function') {
    const ro = new window.ResizeObserver(() => { measure(); render(); });
    ro.observe(stage);
    resizeObserver = ro;
  } else {
    window.addEventListener('resize', onResize);
  }

  // Paint the opening frame immediately so the model is never briefly empty.
  render();

  return {
    active: true,
    destroy() {
      running = false;
      if (frame) window.cancelAnimationFrame(frame);
      if (observer) observer.disconnect();
      if (resizeObserver) resizeObserver.disconnect();
      else window.removeEventListener('resize', onResize);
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
