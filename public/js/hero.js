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
// Rings are wider on the page surface than inside the hero card, because the
// card is a small panel and the page is the whole viewport.
const PAGE_RIPPLE_SCALE = 0.55;

/** Ease a ring's expansion so it starts fast and settles, like water. */
const easeOut = (t) => 1 - (1 - t) ** 3;

/**
 * Paint the live rings for one surface.
 * Shared by the hero card and the page so both read as the same water rather
 * than two different effects.
 */
/**
 * Ripple colours are tokens, not literals. A canvas cannot inherit a CSS colour,
 * so they are read from the document once per paint: the cost is two
 * getComputedStyle lookups on an element that is already animating, and the
 * benefit is that the ripple follows the theme like everything else. Midnight
 * keeps the wine ring; Soft gets a violet one at lower alpha, where a bright
 * ring would read as a stain on white.
 */
const RIPPLE_FALLBACK = { core: '196, 87, 122', edge: '212, 120, 155', alpha: 0.5, pageAlpha: 0.24 };
let ripplePalette = { ...RIPPLE_FALLBACK };

/** Alpha for the page-wide ripple, which sits behind body copy. */
function pageRippleAlpha() {
  return Number.isFinite(ripplePalette.pageAlpha) ? ripplePalette.pageAlpha : RIPPLE_FALLBACK.pageAlpha;
}

function readRipplePalette(win) {
  try {
    const cs = win.getComputedStyle(win.document.documentElement);
    const core = cs.getPropertyValue('--ripple-rgb').trim();
    const edge = cs.getPropertyValue('--ripple-rgb-2').trim();
    const alpha = parseFloat(cs.getPropertyValue('--ripple-alpha'));
    const pageAlpha = parseFloat(cs.getPropertyValue('--ripple-alpha-page'));
    ripplePalette = {
      core: core || RIPPLE_FALLBACK.core,
      edge: edge || RIPPLE_FALLBACK.edge,
      alpha: Number.isFinite(alpha) ? alpha : RIPPLE_FALLBACK.alpha,
      pageAlpha: Number.isFinite(pageAlpha) ? pageAlpha : RIPPLE_FALLBACK.pageAlpha,
    };
  } catch {
    ripplePalette = { ...RIPPLE_FALLBACK };
  }
  return ripplePalette;
}

function paintRipples(ctx, ripples, now, maxRadius) {
  let alive = 0;
  const { core, edge } = ripplePalette;
  for (const r of ripples) {
    const t = (now - r.t0) / RIPPLE_LIFE;
    if (t >= 1) continue;
    alive += 1;
    const radius = r.r0 + (Math.min(maxRadius, r.r1) - r.r0) * easeOut(t);
    const fade = (1 - t) ** 1.6;

    // A ring rather than a disc: transparent core, soft band, transparent edge.
    const grad = ctx.createRadialGradient(r.x, r.y, Math.max(0, radius * 0.68), r.x, r.y, radius);
    grad.addColorStop(0, `rgba(${core}, 0)`);
    grad.addColorStop(0.62, `rgba(${core}, ${(r.alpha * fade * 0.75).toFixed(3)})`);
    grad.addColorStop(0.85, `rgba(${edge}, ${(r.alpha * fade * 0.35).toFixed(3)})`);
    grad.addColorStop(1, `rgba(${core}, 0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(r.x, r.y, radius, 0, Math.PI * 2);
    ctx.fill();
  }
  return alive;
}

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

  readRipplePalette(window);
  const onTheme = () => readRipplePalette(window);
  window.addEventListener('fc:themechange', onTheme);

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
  let lastMove = -Infinity;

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
      alpha: ripplePalette.alpha,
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
    const alive = paintRipples(cortex, ripples, now, Math.min(cssW, cssH) * 0.34);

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

/**
 * Water that follows the cursor across the whole marketing page, not just the
 * hero card. Separate from initHeroPreview because it has a different job:
 * no tilt, no card, and it must keep working while the page scrolls.
 *
 * The canvas is position:fixed, so pointer coordinates from the viewport map
 * straight onto it — no getBoundingClientRect needed, and scrolling cannot
 * desynchronise the two.
 */
export function initPageRipple(root = document) {
  const canvas = root.getElementById('page-ripple');
  if (!canvas) return null;

  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
  if (reduced) {
    canvas.hidden = true;
    return { destroy() {}, ripple: false };
  }

  let cssW = 0;
  let cssH = 0;
  function sizeCanvas() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    cssW = window.innerWidth || root.documentElement.clientWidth || 0;
    cssH = window.innerHeight || root.documentElement.clientHeight || 0;
    if (!cssW || !cssH) return false;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return true;
  }

  readRipplePalette(window);
  const onTheme = () => readRipplePalette(window);
  window.addEventListener('fc:themechange', onTheme);

  /** @type {{x:number,y:number,r0:number,r1:number,t0:number,alpha:number}[]} */
  const ripples = [];
  let raf = 0;
  let running = false;
  let lastMove = -Infinity;
  let destroyed = false;

  const maxRadius = () => Math.max(90, Math.min(cssW, cssH) * PAGE_RIPPLE_SCALE);

  function frame(now) {
    if (destroyed) return;
    ctx.clearRect(0, 0, cssW, cssH);
    const alive = paintRipples(ctx, ripples, now, maxRadius());
    for (let i = ripples.length - 1; i >= 0; i -= 1) {
      if (now - ripples[i].t0 >= RIPPLE_LIFE) ripples.splice(i, 1);
    }
    if (alive === 0) {
      // Nothing left to draw: stop rather than hold a permanent rAF loop.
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

  function onPointerMove(event) {
    if (event.pointerType === 'touch') return; // a finger has no resting cursor
    const now = performance.now();
    if (now - lastMove < MOVE_THROTTLE_MS) return;
    lastMove = now;
    if (ripples.length >= MAX_RIPPLES) ripples.shift();
    ripples.push({
      x: event.clientX,
      y: event.clientY,
      r0: 8,
      r1: maxRadius(),
      t0: now,
      // Deliberately fainter than the card rings. This surface passes behind
      // body copy, and at 0.38 the smallest labels dropped to 4.34:1 where a
      // ring peaked. 0.24 holds them at 5.27:1, still visible water. The value
      // is a token so the Soft theme can go fainter still without touching it.
      alpha: pageRippleAlpha(),
    });
    start();
  }

  function onVisibility() {
    if (document.visibilityState === 'hidden') {
      running = false;
      window.cancelAnimationFrame(raf);
    }
  }

  root.addEventListener('pointermove', onPointerMove, { passive: true });
  window.addEventListener('resize', sizeCanvas, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  sizeCanvas();

  return {
    destroy() {
      destroyed = true;
      running = false;
      window.cancelAnimationFrame(raf);
      root.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('resize', sizeCanvas);
      document.removeEventListener('visibilitychange', onVisibility);
    },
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
  window.__fcPageRippleApi = initPageRipple(document);
}
