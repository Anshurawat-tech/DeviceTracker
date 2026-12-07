/**
 * Sun path for the hero diorama.
 *
 * The brief asked for one specific thing: the model should be lit by the time
 * of day the visitor is actually having. Not a random warm tint, not a fixed
 * "night mode" — the sun's angle, its height, its colour and the length of
 * every cast shadow all follow a real solar curve, so a visitor at 5pm sees
 * the long golden shadows the brief describes and a visitor at 9pm sees a
 * lamp-lit town with the sun below the horizon.
 *
 * How it works, and why it is done this way:
 *
 *   · The only input is the visitor's local hour and minute. No network, no
 *     geolocation permission, no API. Sunrise and sunset are *approximated*
 *     for a mid-latitude city (fixed 06:00 / 18:30) rather than computed from
 *     latitude and date. A model town on a marketing page is not an
 *     almanac; asking for a location fix to draw a shadow would be a far
 *     worse trade than being half an hour off in Reykjavík in June.
 *
 *   · The output is six CSS custom properties on the hero element, not a
 *     filter chain and not a repaint of the DOM. Changing a custom property
 *     degrades to a style recalc on a handful of elements; a filter chain
 *     over the whole card would re-rasterise the entire scene on the GPU,
 *     which is the class of thing that made the ripple lag.
 *
 *   · No rAF loop. The hour does not change 60 times a second, so this runs
 *     once at boot and then on an interval that only fires when the clock
 *     actually rolls over to a new minute. A page that is left open all
 *     evening walks from golden hour into night without a reload, and costs
 *     one style write a minute.
 *
 *   · prefers-reduced-motion does NOT disable this. It is not motion; it is
 *     the scene's lighting, and a still card that is lit for the wrong time
 *     of day is just wrong. Nothing here animates.
 */

/**
 * Keyframes on a 24-hour clock, in hours.
 *
 * Each one carries the whole rig rather than a delta, because interpolating
 * between two complete states is the only way to get a curve that never
 * overshoots. `warmth` is 0 for neutral daylight and 1 for deep sunset amber;
 * `lift` is the sun's height above the horizon, 0 grazed to 1 overhead;
 * `key` and `dim` are how brightly the scene is lit and how strongly it is
 * pulled down into shadow; `shade` is the altitude of a drop shadow as a
 * fraction of the thing casting it, so it grows as the sun sinks.
 */
const KEYS = [
  // hour, angle(deg, 0=from the right), lift, warmth, key, dim, shade
  { h: 0,    a: 200, lift: 0.18, warmth: 0.35, key: 0.42, dim: 0.62, shade: 0.16 },
  { h: 4.5,  a: 210, lift: 0.12, warmth: 0.40, key: 0.38, dim: 0.66, shade: 0.14 },
  { h: 6,    a: 262, lift: 0.05, warmth: 0.72, key: 0.55, dim: 0.42, shade: 0.46 },
  { h: 7.5,  a: 282, lift: 0.28, warmth: 0.86, key: 0.82, dim: 0.20, shade: 0.62 },
  { h: 9.5,  a: 300, lift: 0.58, warmth: 0.55, key: 1.00, dim: 0.08, shade: 0.40 },
  { h: 12,   a: 330, lift: 0.88, warmth: 0.22, key: 1.06, dim: 0.02, shade: 0.20 },
  { h: 14.5, a: 20,  lift: 0.76, warmth: 0.30, key: 1.04, dim: 0.04, shade: 0.26 },
  { h: 17,   a: 62,  lift: 0.36, warmth: 0.90, key: 0.92, dim: 0.12, shade: 0.68 },
  { h: 18.5, a: 82,  lift: 0.08, warmth: 0.98, key: 0.72, dim: 0.30, shade: 0.86 },
  { h: 20,   a: 100, lift: 0.16, warmth: 0.70, key: 0.55, dim: 0.50, shade: 0.30 },
  { h: 22,   a: 160, lift: 0.20, warmth: 0.45, key: 0.46, dim: 0.58, shade: 0.18 },
  { h: 24,   a: 200, lift: 0.18, warmth: 0.35, key: 0.42, dim: 0.62, shade: 0.16 },
];

/** Angle has no end, so interpolate it the short way round the dial. */
function lerpAngle(from, to, t) {
  let delta = ((to - from + 540) % 360) - 180;
  return (from + delta * t + 360) % 360;
}

const lerp = (from, to, t) => from + (to - from) * t;

/**
 * The state for a given hour (0–24, fractional).
 *
 * Exported so it can be tested against the clock directly: the sun being in
 * the wrong place at 18:00 is exactly the kind of bug that only shows up in
 * one city at one time of year, and a test that can only run at sunset is not
 * a test.
 */
export function sunAt(hour) {
  const h = ((Number(hour) % 24) + 24) % 24;
  let i = 0;
  while (i < KEYS.length - 2 && KEYS[i + 1].h <= h) i += 1;
  const a = KEYS[i];
  const b = KEYS[i + 1];
  const span = b.h - a.h || 1;
  // Smoothstep rather than linear: a linear ramp between keyframes puts a
  // visible crease in the light exactly at the hour boundary.
  const raw = Math.min(1, Math.max(0, (h - a.h) / span));
  const t = raw * raw * (3 - 2 * raw);
  return {
    angle: Math.round(lerpAngle(a.a, b.a, t)),
    lift: Number(lerp(a.lift, b.lift, t).toFixed(3)),
    warmth: Number(lerp(a.warmth, b.warmth, t).toFixed(3)),
    key: Number(lerp(a.key, b.key, t).toFixed(3)),
    dim: Number(lerp(a.dim, b.dim, t).toFixed(3)),
    shade: Number(lerp(a.shade, b.shade, t).toFixed(3)),
  };
}

/** Where the sun is, in words, for the caption under the model. */
export function sunLabel(hour) {
  const h = ((Number(hour) % 24) + 24) % 24;
  if (h < 4.5) return 'night';
  if (h < 6.5) return 'first light';
  if (h < 8.5) return 'morning sun';
  if (h < 11.5) return 'late morning';
  if (h < 14) return 'midday';
  if (h < 16.5) return 'afternoon';
  if (h < 18.5) return 'golden hour';
  if (h < 20) return 'dusk';
  return 'lamp light';
}

/**
 * Write the rig onto an element.
 *
 * Kept separate from the clock so a theme change or a test can re-apply the
 * current sun without owning a timer.
 */
export function applySun(el, hour) {
  if (!el) return null;
  const s = sunAt(hour);
  el.style.setProperty('--dia-light-a', `${s.angle}deg`);
  el.style.setProperty('--dia-lift', String(s.lift));
  el.style.setProperty('--dia-warmth', String(s.warmth));
  el.style.setProperty('--dia-key', String(s.key));
  el.style.setProperty('--dia-dim', String(s.dim));
  el.style.setProperty('--dia-shade', String(s.shade));
  // Night is not just "dimmer": the board also loses its sky bounce and the
  // warm glazes invert to lamplight. One extra flag is cheaper than six
  // branches in the stylesheet.
  el.setAttribute('data-sun', s.lift < 0.2 ? 'low' : s.key > 0.95 ? 'high' : 'mid');
  return s;
}

/**
 * Start following the clock.
 *
 * Returns a teardown, because this runs on a marketing page the app can
 * navigate away from. A stray 30-second interval writing to a detached node
 * for the rest of the session is small but it is still a leak.
 */
export function initSunPath() {
  const el = document.getElementById('hero-3d-card');
  if (!el) return null;

  const now = () => {
    const d = new Date();
    return d.getHours() + d.getMinutes() / 60;
  };

  applySun(el, now());
  let lastMinute = new Date().getMinutes();

  // 30s, not 1h: the cheapest way to catch the top of every minute without
  // asking the OS for a precise timer, and it costs a single comparison when
  // the minute has not changed.
  const timer = window.setInterval(() => {
    const minute = new Date().getMinutes();
    if (minute === lastMinute) return;
    lastMinute = minute;
    applySun(el, now());
  }, 30000);

  return {
    destroy() {
      window.clearInterval(timer);
      el.removeAttribute('data-sun');
    },
    refresh: () => applySun(el, now()),
  };
}

// Self-initialise on the landing page only. Inside the app there is no
// #hero-3d-card, so initSunPath returns null and nothing is scheduled.
if (typeof document !== 'undefined' && !window.__fcSunInit) {
  window.__fcSunInit = true;
  window.__fcSunApi = initSunPath();
}
