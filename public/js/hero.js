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
const MAX_RIPPLES = 8;
const RIPPLE_LIFE = 1500; // ms from spawn to fully faded
const MOVE_THROTTLE_MS = 90; // ~11 rings/s; 42ms read as camera shake when scrolling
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

/**
 * Paint the live ripples.
 *
 * These are rings, not discs: everything inside radius*0.68 is transparent and
 * the visible colour lives in a band about a third of the radius wide. The
 * previous version expressed that with a radial-gradient disc worth of fill per
 * ripple — correct, but it forced the compositor to blend a full-screen-size
 * gradient up to fourteen times a frame, which is where the scroll lag came
 * from on a high-DPI display.
 *
 * Stroking an annulus at the band's centre paints ~1/3 of the radius instead of
 * all of it, and two strokes with decreasing alpha give the same soft falloff.
 * On a 1920x1080 viewport at DPR 2 that took the per-frame canvas work from
 * roughly 32 MB of blended pixels to under 10 MB.
 */
function paintRipples(ctx, ripples, now, maxRadius) {
  let alive = 0;
  const { core, edge } = ripplePalette;
  ctx.globalCompositeOperation = 'lighter';
  for (const r of ripples) {
    const t = (now - r.t0) / RIPPLE_LIFE;
    if (t >= 1) continue;
    alive += 1;
    const radius = r.r0 + (Math.min(maxRadius, r.r1) - r.r0) * easeOut(t);
    const fade = (1 - t) ** 1.6;
    // The band the old gradient drew between 0.68r and r, centred at ~0.84r.
    const mid = radius * 0.84;
    const width = Math.max(1, radius * 0.32);
    ctx.lineWidth = width;
    ctx.strokeStyle = `rgba(${core}, ${(r.alpha * fade * 0.55).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(r.x, r.y, mid, 0, Math.PI * 2);
    ctx.stroke();
    // A tighter, brighter core stroke stands in for the gradient's peak so the
    // ring still reads as water rather than as a plain outline.
    ctx.lineWidth = Math.max(1, width * 0.45);
    ctx.strokeStyle = `rgba(${edge}, ${(r.alpha * fade * 0.30).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(r.x, r.y, mid * 0.97, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.globalCompositeOperation = 'source-over';
  return alive;
}

/**
 * The people the hero card shows. Small, fixed, and deliberately fake: this is
 * a preview of the product, not a data source. Kept next to the controller so
 * the marker, chip, phone row and caption cannot drift out of sync.
 */
const HERO_MEMBERS = {
  aarav: { name: 'Aarav', place: 'School', when: '2 min ago', acc: '±18 m', tone: 'a' },
  priya: { name: 'Priya', place: 'Home', when: 'just now', acc: '±6 m', tone: 'b' },
  dev: { name: 'Dev', place: 'Market Road', when: '6 min ago', acc: '±12 m', tone: 'c' },
};

/**
 * Wire the preview's pins and chips to each other.
 *
 * Hovering previews a member; clicking (or tapping, or tabbing and pressing
 * Enter) selects one and keeps it selected. The mini map, the phone's readout
 * and the caption all read from the same `active` id, so there is no second
 * source of truth to keep in step.
 *
 * Returns a teardown so the caller can detach everything on unmount; this runs
 * on the marketing page, which the app can navigate away from.
 */
function initHeroSelection(root) {
  const card = root.getElementById('hero-3d-card');
  if (!card) return null;
  const readout = card.querySelector('[data-hero-readout]');
  const caption = card.querySelector('[data-hero-caption]');
  const chips = [...card.querySelectorAll('[data-hero-member]')];
  const pins = [...card.querySelectorAll('[data-hero-jump]')];
  /* Radar blips in the card's empty middle are a third way in to the same
     selection. They are their own attribute (not data-hero-jump) because
     "jump" means "marker on the phone screen". */
  const blips = [...card.querySelectorAll('[data-hero-blip]')];
  if (!chips.length && !pins.length && !blips.length) return null;

  let active = readout?.dataset.heroReadout || 'priya';

  function paint() {
    const member = HERO_MEMBERS[active];
    if (!member) return;

    chips.forEach((chip) => {
      const on = chip.dataset.heroMember === active;
      chip.classList.toggle('is-active', on);
      chip.setAttribute('aria-pressed', String(on));
    });
    pins.forEach((pin) => {
      pin.classList.toggle('is-active', pin.dataset.heroJump === active);
    });
    blips.forEach((blip) => {
      const on = blip.dataset.heroBlip === active;
      blip.classList.toggle('is-active', on);
      blip.setAttribute('aria-pressed', String(on));
    });
    if (readout) {
      readout.dataset.heroReadout = active;
      const who = readout.querySelector('b');
      const where = readout.querySelector('small');
      const acc = readout.querySelector('[data-hero-acc]');
      if (who) who.textContent = member.name;
      if (where) where.textContent = `${member.place} · ${member.when}`;
      if (acc) acc.textContent = member.acc;
    }
    if (caption) {
      caption.textContent = `${member.name} is sharing from ${member.place} · updated ${member.when}`;
    }
    card.dataset.heroFocus = active;
  }

  /* Hover only *previews*: it repaints, but the committed selection is restored
     on leave. That way mousing across the card does not silently change what a
     subsequent click on another chip means. */
  let committed = active;

  function select(id) {
    if (!HERO_MEMBERS[id]) return;
    active = id;
    paint();
  }

  function preview(id) {
    if (!HERO_MEMBERS[id]) return;
    active = id;
    paint();
  }

  function restore() {
    active = committed;
    paint();
  }

  const onChipEnter = (event) => {
    const chip = event.currentTarget;
    preview(chip.dataset.heroMember);
  };
  const onChipLeave = restore;
  const onChipClick = (event) => {
    const chip = event.currentTarget;
    committed = chip.dataset.heroMember;
    active = committed;
    paint();
    // A tiny nudge on the card makes the tap feel acknowledged even when the
    // pointer is already sitting on the chip.
    card.classList.remove('is-poked');
    void card.offsetWidth; // restart the animation
    card.classList.add('is-poked');
  };
  const onPinClick = (event) => {
    const id = event.currentTarget.dataset.heroJump;
    committed = id;
    active = id;
    paint();
  };
  const onBlipEnter = (event) => preview(event.currentTarget.dataset.heroBlip);
  const onBlipClick = (event) => {
    committed = event.currentTarget.dataset.heroBlip;
    active = committed;
    paint();
  };

  chips.forEach((chip) => {
    chip.addEventListener('pointerenter', onChipEnter);
    chip.addEventListener('pointerleave', onChipLeave);
    chip.addEventListener('focus', onChipEnter);
    chip.addEventListener('blur', onChipLeave);
    chip.addEventListener('click', onChipClick);
  });
  pins.forEach((pin) => pin.addEventListener('click', onPinClick));
  blips.forEach((blip) => {
    blip.addEventListener('pointerenter', onBlipEnter);
    blip.addEventListener('focus', onBlipEnter);
    blip.addEventListener('pointerleave', restore);
    blip.addEventListener('blur', restore);
    blip.addEventListener('click', onBlipClick);
  });

  paint();

  return {
    paint,
    select,
    blips,
    get active() { return active; },
    destroy() {
      chips.forEach((chip) => {
        chip.removeEventListener('pointerenter', onChipEnter);
        chip.removeEventListener('pointerleave', onChipLeave);
        chip.removeEventListener('focus', onChipEnter);
        chip.removeEventListener('blur', onChipLeave);
        chip.removeEventListener('click', onChipClick);
      });
      pins.forEach((pin) => pin.removeEventListener('click', onPinClick));
      blips.forEach((blip) => {
        blip.removeEventListener('pointerenter', onBlipEnter);
        blip.removeEventListener('focus', onBlipEnter);
        blip.removeEventListener('pointerleave', restore);
        blip.removeEventListener('blur', restore);
        blip.removeEventListener('click', onBlipClick);
      });
    },
  };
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
    // Still show the card, just never move it. The pins stay clickable: picking
    // a member is a state change, not motion, so reduced-motion users should not
    // lose a feature the rest of the page gets.
    canvas.hidden = true;
    const selection = initHeroSelection(root);
    return {
      destroy() { selection?.destroy(); },
      tilt: false,
      ripple: false,
      selection,
    };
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
    // An off-screen card still costs fill time. IntersectionObserver below
    // stops the loop entirely once the hero leaves the viewport; this is the
    // cheap guard for the frame already in flight.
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

  /*
   * Stop animating once the hero card scrolls out of view.
   *
   * The loop already stops when a nudge settles, but a pointer that rests over
   * the card while the user scrolls down to the feature cards keeps spawning
   * ripples — and every one of those frames is drawn into a canvas nobody can
   * see. On a long marketing page that is the difference between idle and a
   * laptop fan during reading. `visible` gates the pointer handler so no new
   * ripple is created off-screen either.
   */
  let visible = true;
  const intersection = window.IntersectionObserver
    ? new IntersectionObserver((entries) => {
      visible = entries.some((entry) => entry.isIntersecting);
      if (!visible) {
        running = false;
        window.cancelAnimationFrame(raf);
      }
    }, { threshold: 0 })
    : null;
  intersection?.observe(scene);

  // Replaces onPointerMove on the scene: same work, but only while on screen.
  function onScenePointerMove(event) {
    if (!visible) return;
    onPointerMove(event);
  }

  scene.addEventListener('pointermove', onScenePointerMove, { passive: true });
  scene.addEventListener('pointerleave', onPointerLeave, { passive: true });
  document.addEventListener('visibilitychange', onVisibility);
  sizeCanvas();

  // Chips and pins work independently of the tilt, so they are wired here rather
  // than inside the animation loop.
  const selection = initHeroSelection(root);

  return {
    destroy() {
      destroyed = true;
      running = false;
      window.cancelAnimationFrame(raf);
      scene.removeEventListener('pointermove', onScenePointerMove);
      intersection?.disconnect();
      scene.removeEventListener('pointerleave', onPointerLeave);
      document.removeEventListener('visibilitychange', onVisibility);
      resizeObserver?.disconnect();
      selection?.destroy();
    },
    tilt: true,
    ripple: true,
    selection,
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
    /*
     * Capped at 1x, not 2x.
     *
     * This canvas covers the viewport and is repainted every frame while a
     * ripple is alive. At DPR 2 a 1512x982 window is 5.9 Mpx — 22 MB of pixels
     * — blended up to eight times a frame. The content is a translucent ring
     * at alpha 0.24 behind body copy: there is no visible detail above 1x, so
     * the extra pixels bought nothing and cost the scroll.
     */
    const dpr = Math.min(window.devicePixelRatio || 1, 1);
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
