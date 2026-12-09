/**
 * The navigation drawer — open, close, and the ways a user expects to close it.
 *
 * This is a module rather than four lines in app.js because the drawer has more
 * states than it looks like, and every one of them was wrong:
 *
 *   • The button toggled `.open` but nothing ever added `sidebar-open` to the
 *     body, so the dimmed scrim behind the drawer and the scroll lock — both of
 *     which the stylesheet already defined — never appeared. The drawer opened
 *     onto an undimmed page and the page scrolled behind it.
 *   • The `toggle-sidebar` action in the delegated dispatcher toggled the class
 *     without touching `aria-expanded`, so screen readers were told the button
 *     does nothing after the first click.
 *   • Only the header button could open it. There was no scrim to tap, no Esc
 *     handler, and no swipe, so on a phone the *only* way out was to pick a
 *     destination — which is how it ended up described as "it does not hide".
 *   • The drawer was `position: fixed; top: 0`, so it slid over the header and
 *     covered the hamburger. Once open there was no visible control to close it
 *     with, even though one was sitting underneath.
 *
 * State is the body class plus `aria-expanded`, kept in one place so the header
 * button, the delegated action, the scrim, Esc and the gesture cannot disagree.
 */

const BODY_CLASS = 'sidebar-open';
/** Horizontal travel that counts as a deliberate swipe, not a scroll. */
export const SWIPE_THRESHOLD = 64;
/**
 * A swipe must be more horizontal than this ratio to be treated as a gesture.
 * Without it, a diagonal thumb scroll on the drawer's long nav list would close
 * the drawer instead of scrolling it.
 */
const HORIZONTAL_RATIO = 1.6;

/** Is the drawer currently open? Reads the DOM, so it cannot drift from reality. */
export function isDrawerOpen(doc) {
  return doc.body.classList.contains(BODY_CLASS);
}

/** Open or close, updating every piece of state that has to agree. */
export function setDrawer(doc, open) {
  const sidebar = doc.getElementById('sidebar');
  const button = doc.getElementById('btn-sidebar');
  if (!sidebar) return false;

  sidebar.classList.toggle('open', open);
  doc.body.classList.toggle(BODY_CLASS, open);
  if (button) {
    button.setAttribute('aria-expanded', String(open));
    // The same control opens and closes, so its name has to follow the state.
    button.setAttribute('aria-label', open ? 'Close navigation' : 'Open navigation');
  }
  // Focus must not be left inside a panel that is no longer visible: an
  // off-screen drawer with focus still in it traps keyboard users in a
  // zero-height box. Return focus to the control that opened it.
  if (!open && sidebar.contains(doc.activeElement)) {
    button?.focus?.();
  }
  return open;
}

export function closeDrawer(doc) {
  return setDrawer(doc, false);
}

export function toggleDrawer(doc) {
  return setDrawer(doc, !isDrawerOpen(doc));
}

/**
 * Given a pointer's start and end position, should the drawer close?
 *
 * Only a swipe *towards* the left edge counts — the drawer lives on the left, so
 * the gesture that hides it moves left. A rightward swipe on an open drawer is
 * not a request to close it.
 */
export function shouldCloseOnSwipe({ startX, startY, endX, endY }) {
  const dx = endX - startX;
  const dy = endY - startY;
  if (dx > -SWIPE_THRESHOLD) return false;
  return Math.abs(dx) > Math.abs(dy) * HORIZONTAL_RATIO;
}

/**
 * Wire up a drawer. Returns a teardown function.
 *
 * `position()` is the only thing the swipe needs from the caller: the drawer is
 * only draggable where it is actually open, i.e. below the desktop breakpoint.
 */
export function bindDrawer(doc, win, { isMobile }) {
  const sidebar = doc.getElementById('sidebar');
  const button = doc.getElementById('btn-sidebar');
  const cleanups = [];

  // Binding twice would attach two toggle handlers, so one tap would open and
  // immediately close again. A drawer is one object per document, so a second
  // bind replaces the first rather than stacking on it.
  const existing = bindDrawer._bound?.get(doc);
  if (existing) existing();
  if (!bindDrawer._bound) bindDrawer._bound = new WeakMap();

  /** Run `fn` for the click, and stop the event going any further up. */
  const on = (target, type, fn, opts) => {
    if (!target) return;
    const handler = (event) => fn(event);
    target.addEventListener(type, handler, opts);
    cleanups.push(() => target.removeEventListener(type, handler, opts));
  };

  // The hamburger. Toggles, because the drawer no longer covers it — it starts
  // below the header, so the button stays visible and usable while open.
  //
  // The `isMobile()` guard matters on a desktop: there the sidebar is a
  // permanent column, and toggling `.open` on it would hide it entirely. The
  // breakpoint is read here rather than assumed, because this module is also
  // driven by tests and by harnesses with no real viewport.
  on(button, 'click', (event) => {
    event.stopPropagation();
    if (!isMobile()) return;
    toggleDrawer(doc);
  });

  // Tapping the dimmed page behind the drawer closes it — the gesture every
  // mobile user tries first.
  on(doc, 'click', (event) => {
    if (!isDrawerOpen(doc)) return;
    const target = event.target;
    if (!(target instanceof win.Element)) return;
    // A click inside the drawer is navigation, not dismissal.
    if (target.closest('#sidebar')) return;
    // A click on the button is handled above; let it toggle rather than
    // close-then-reopen.
    if (target.closest('#btn-sidebar')) return;
    closeDrawer(doc);
  });

  // Esc closes it. Without this the drawer is a keyboard trap on a laptop
  // narrowed to a phone width.
  on(doc, 'keydown', (event) => {
    if (event.key !== 'Escape' || !isDrawerOpen(doc)) return;
    closeDrawer(doc);
  });

  // Swipe left to hide, per the request. Pointer events rather than touch, so
  // it works with a trackpad, a stylus and a finger alike.
  let start = null;
  on(sidebar, 'pointerdown', (event) => {
    if (!isDrawerOpen(doc) || !isMobile()) return;
    start = { x: event.clientX, y: event.clientY, id: event.pointerId };
  });
  const endSwipe = (event) => {
    if (!start || (event.pointerId !== undefined && event.pointerId !== start.id)) return;
    const gesture = { startX: start.x, startY: start.y, endX: event.clientX, endY: event.clientY };
    start = null;
    if (shouldCloseOnSwipe(gesture)) closeDrawer(doc);
  };
  on(sidebar, 'pointerup', endSwipe);
  // A cancelled pointer (the browser took over for a scroll) must not leave a
  // stale start position behind to be matched against the next gesture.
  on(sidebar, 'pointercancel', () => { start = null; });

  const teardown = () => {
    for (const fn of cleanups) fn();
    cleanups.length = 0;
    if (bindDrawer._bound?.get(doc) === teardown) bindDrawer._bound.delete(doc);
  };
  bindDrawer._bound.set(doc, teardown);
  return teardown;
}
