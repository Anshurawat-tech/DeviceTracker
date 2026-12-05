/**
 * Hero preview: pointer-driven 3D tilt + water ripple.
 *
 * Two effects, one rAF loop:
 *
 *   tilt  — rotating the card in 3D toward the cursor. Perspective makes the
 *           layered content (grid, pins, HUD chips) separate visually even though
 *           it is a flat DOM element.
 *   ripple— a soft ring that expands from wherever the pointer moves, drawn on a
 *           canvas. Radial gradients are used rather than arc strokes so the rings
 *           read as light passing through water instead of hard concentric circles.
 *
 * Rules that matter here:
 *   · Only runs on the marketing page. Inside the app this element is hidden, and
 *     a rAF loop running against a display:none node is pure waste on a phone.
 *   · Nothing is attached for prefers-reduced-motion. The card renders statically.
 *   · No pointer capture and no touch handlers, so scroll is never swallowed.
 *   · Canvas is sized in device pixels and capped at dpr 2 — a 3x retina phone
 *     would otherwise allocate ~9x the pixels for a decorative effect.
 */

const TILT_DEG = 9;
const MAX_RIPPLES = 14;
const RIPPLE_LIFE = 1500; // ms from spawn to fully faded
const MOVE_THROTTLE_MS = 42;

/** Ease a ring's expansion so it starts fast and settles, like water. */
const easeOut = (t) => 1 - (1 - t) ** 3;

export function initHeroPreview(root = document) {
  const scene = root.getElementById('hero-3d');
  const card = root.getElementById('hero-3d-card');
  const canvas = root.getElementById('hero-ripple');
  if (!scene || !card || !canvas) return null;

  const cortex = canvas.getContext('2d');
  if (!cortex) return null; // very old browser: leave the static card alone

  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  if (reduced) {
    // Still show the card, just never move it.
    canvas.hidden = true;
    return { destroy() {}, tilt: false, ripple: false };
  }

  let raf = 0;
  let running = false;
  let destroyed = false;

  // Pointer state in normalised scene coords (-1..1).
  let targetX = 0;
  let targetY = 0;
  let curX = 0;
  let curY = 0;

  /** @type {{x:number,y:number,r0:number,r1:number,t0:number,alpha:number}[]} */
  const ripples = [];
  let lastMove = 0;

  /* ------------------------------------------------------------- canvas size */
  let cssW = 0;
  let cssH = 0;
  function sizeCanvas() {
    // Measure the scene, not the canvas: the canvas is a child of the tilted
    // card, so its own getBoundingClientRect() returns the projected (skewed)
    // box. The scene is untransformed, so it gives the true layout size.
    const rect = scene.getBoundingClientRect();
    if (!rect.width || !rect.height) return false;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    cssW = rect.width;
    cssH = rect.height;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    cortex.setTransform(dpr, 0, 0, dpr, 0, 0);
    return true;
  }

  /* ------------------------------------------------------------------ events */
  function onPointerMove(event) {
    const rect = scene.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const px = event.clientX - rect.left;
    const py = event.clientY - rect.top;

    targetX = (px / rect.width) * 2 - 1;
    targetY = (py / rect.height) * 2 - 1;

    const now = performance.now();
    if (now - lastMove >= MOVE_THROTTLE_MS) {
      lastMove = now;
      spawnRipple(px, py);
    }
    start();
  }

  function onPointerLeave() {
    // Let the card settle flat rather than snapping.
    targetX = 0;
    targetY = 0;
    start();
  }

  function spawnRipple(x, y) {
    if (ripples.length >= MAX_RIPPLES) ripples.shift();
    // Radius scales with the element so a wide hero gets proportionally wide rings.
    ripples.push({
      x,
      y,
      r0: 6,
      r1: Math.max(54, Math.min(cssW, cssH) * 0.34),
      t0: performance.now(),
      alpha: 0.5,
    });
  }

  /* -------------------------------------------------------------------- loop */
  function frame(now) {
    if (destroyed) return;

    // Lerp toward the pointer so rotation has weight instead of snapping.
    curX += (targetX - curX) * 0.09;
    curY += (targetY - curY) * 0.09;

    const rotY = curX * TILT_DEG;
    const rotX = -curY * TILT_DEG;
    card.style.transform = `rotateX(${rotX.toFixed(2)}deg) rotateY(${rotY.toFixed(2)}deg)`;
    // Move the sheen with the pointer. --mx/--my are read by CSS.
    card.style.setProperty('--mx', `${((curX + 1) / 2) * 100}%`);
    card.style.setProperty('--my', `${((curY + 1) / 2) * 100}%`);

    // Paint ripples.
    cortex.clearRect(0, 0, cssW, cssH);
    let alive = 0;
    for (const r of ripples) {
      const t = (now - r.t0) / RIPPLE_LIFE;
      if (t >= 1) continue;
      alive += 1;
      const radius = r.r0 + (r.r1 - r.r0) * easeOut(t);
      const fade = (1 - t) ** 1.6;

      // A ring rather than a disc: transparent core, soft band, transparent edge.
      const grad = cortex.createRadialGradient(r.x, r.y, Math.max(0, radius * 0.68), r.x, r.y, radius);
      grad.addColorStop(0, 'rgba(196, 87, 122, 0)');
      grad.addColorStop(0.62, `rgba(196, 87, 122, ${(r.alpha * fade * 0.75).toFixed(3)})`);
      grad.addColorStop(0.85, `rgba(212, 120, 155, ${(r.alpha * fade * 0.35).toFixed(3)})`);
      grad.addColorStop(1, 'rgba(196, 87, 122, 0)');
      cortex.fillStyle = grad;
      cortex.beginPath();
      cortex.arc(r.x, r.y, radius, 0, Math.PI * 2);
      cortex.fill();
    }

    // Drop dead ripples so the array cannot grow without bound.
    for (let i = ripples.length - 1; i >= 0; i -= 1) {
      if (now - ripples[i].t0 >= RIPPLE_LIFE) ripples.splice(i, 1);
    }

    // Keep the frame alive while anything is still animating.
    const settling = Math.abs(targetX - curX) > 0.001 || Math.abs(targetY - curY) > 0.001;
    if (alive === 0 && !settling) {
      // Finish flat and stop; a permanent rAF loop would burn battery.
      card.style.transform = 'rotateX(0deg) rotateY(0deg)';
      running = false;
      return;
    }
    raf = window.requestAnimationFrame(frame);
  }

  function start() {
    if (running || destroyed) return;
    if (!sizeCanvas()) return;
    running = true;
    raf = window.requestAnimationFrame(frame);
  }

  /* -------------------------------------------------------------- visibility */
  // Stop everything when the page is hidden or the home screen is replaced.
  function onVisibility() {
    if (document.visibilityState === 'hidden') {
      running = false;
      window.cancelAnimationFrame(raf);
    }
  }

  const resizeObserver = window.ResizeObserver ? new ResizeObserver(() => sizeCanvas()) : null;
  resizeObserver?.observe(scene);

  scene.addEventListener('pointermove', onPointerMove, { passive: true });
  scene.addEventListener('pointerleave', onPointerLeave, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  sizeCanvas();

  return {
    destroy() {
      destroyed = true;
      running = false;
      window.cancelAnimationFrame(raf);
      scene.removeEventListener('pointermove', onPointerMove);
      scene.removeEventListener('pointerleave', onPointerLeave);
      document.removeEventListener('visibilitychange', onVisibility);
      resizeObserver?.disconnect();
    },
    tilt: true,
    ripple: true,
  };
}

// Self-initialise when loaded as a module. Kept separate from app.js so the
// landing page does not carry the dashboard's module graph to get this effect.
if (typeof document !== 'undefined' && !window.__fcHeroInit) {
  window.__fcHeroInit = true;
  // Kept on window so a page can stop the effect (and so tests can assert on the
  // live instance instead of booting a second one against the same DOM).
  window.__fcHeroApi = initHeroPreview(document);
}
