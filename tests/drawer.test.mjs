/**
 * The navigation drawer.
 *
 * These run the real drawer module against a real DOM, because every bug this
 * fixes was a *behaviour* bug that no amount of CSS reading would catch: the
 * scrim class was never added, the delegated action forgot `aria-expanded`, and
 * there was no way to dismiss the drawer except by navigating.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom');
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const drawer = await import(path.join(ROOT, 'public/js/drawer.js'));

/** A minimal DOM with the drawer markup app.js expects. */
function makeDom() {
  const dom = new JSDOM(`<!doctype html><html><body>
    <header class="app-header">
      <button id="btn-sidebar" aria-expanded="false" aria-label="Open navigation">menu</button>
    </header>
    <aside id="sidebar">
      <nav>
        <button class="nav-item" data-nav="overview">Dashboard</button>
        <button class="nav-item" data-nav="map">Live map</button>
      </nav>
    </aside>
    <main id="app-main">content</main>
  </body></html>`, { url: 'http://localhost/' });
  return { dom, document: dom.window.document, window: dom.window };
}

/** Bind with a controllable mobile/desktop state. */
function bind(document, window, { mobile = true } = {}) {
  const teardown = drawer.bindDrawer(document, window, { isMobile: () => mobile });
  return teardown;
}

test('the hamburger opens the drawer and reports it to assistive tech', () => {
  const { document, window } = makeDom();
  bind(document, window);
  const button = document.getElementById('btn-sidebar');

  assert.equal(drawer.isDrawerOpen(document), false);
  button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  assert.equal(drawer.isDrawerOpen(document), true);
  assert.ok(document.getElementById('sidebar').classList.contains('open'));
  assert.equal(button.getAttribute('aria-expanded'), 'true');
});

test('opening the drawer also shows the scrim and locks the page', () => {
  // These are one state, not three. The body class is what draws the scrim and
  // stops the page scrolling behind the drawer; it was never added, which is
  // why the drawer opened onto an undimmed, still-scrollable page.
  const { document, window } = makeDom();
  bind(document, window);
  document.getElementById('btn-sidebar').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  assert.ok(document.body.classList.contains('sidebar-open'),
    'the body never got the class that draws the scrim and locks scrolling');
});

test('clicking the hamburger again closes it', () => {
  const { document, window } = makeDom();
  bind(document, window);
  const button = document.getElementById('btn-sidebar');
  const click = () => button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  click();
  assert.equal(drawer.isDrawerOpen(document), true);
  click();
  assert.equal(drawer.isDrawerOpen(document), false);
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  assert.ok(!document.body.classList.contains('sidebar-open'), 'the scrim survived the close');
});

test('the button label follows the state', () => {
  // "Open navigation" while the drawer is open tells a screen-reader user the
  // opposite of what the button does.
  const { document, window } = makeDom();
  bind(document, window);
  const button = document.getElementById('btn-sidebar');
  button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(button.getAttribute('aria-label'), 'Close navigation');
  button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(button.getAttribute('aria-label'), 'Open navigation');
});

test('tapping the dimmed page behind the drawer closes it', () => {
  const { document, window } = makeDom();
  bind(document, window);
  document.getElementById('btn-sidebar').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  document.getElementById('app-main').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(drawer.isDrawerOpen(document), false, 'a tap outside the drawer did not dismiss it');
});

test('tapping inside the drawer does not dismiss it', () => {
  // Navigation items live inside the drawer; closing on their click would race
  // the navigation handler.
  const { document, window } = makeDom();
  bind(document, window);
  document.getElementById('btn-sidebar').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  document.querySelector('[data-nav="map"]').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(drawer.isDrawerOpen(document), true);
});

test('Escape closes the drawer', () => {
  const { document, window } = makeDom();
  bind(document, window);
  document.getElementById('btn-sidebar').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  assert.equal(drawer.isDrawerOpen(document), false);
});

test('a leftward swipe hides the drawer', () => {
  const { document, window } = makeDom();
  bind(document, window);
  const sidebar = document.getElementById('sidebar');
  document.getElementById('btn-sidebar').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  // jsdom has no PointerEvent constructor on every version; MouseEvent carries
  // the same clientX/clientY and the handlers only read those.
  sidebar.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, clientX: 260, clientY: 300 }));
  sidebar.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, clientX: 120, clientY: 306 }));

  assert.equal(drawer.isDrawerOpen(document), false, 'swiping aside did not hide the drawer');
});

test('a rightward swipe does not close it', () => {
  // The drawer is on the left; the gesture that hides it moves left. A right
  // swipe is not a dismissal.
  const { document, window } = makeDom();
  bind(document, window);
  const sidebar = document.getElementById('sidebar');
  document.getElementById('btn-sidebar').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  sidebar.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, clientX: 120, clientY: 300 }));
  sidebar.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, clientX: 250, clientY: 302 }));
  assert.equal(drawer.isDrawerOpen(document), true);
});

test('a short drag is not treated as a swipe', () => {
  const { document, window } = makeDom();
  bind(document, window);
  const sidebar = document.getElementById('sidebar');
  document.getElementById('btn-sidebar').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  sidebar.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, clientX: 200, clientY: 300 }));
  sidebar.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, clientX: 180, clientY: 300 }));
  assert.equal(drawer.isDrawerOpen(document), true);
});

test('a mostly-vertical drag scrolls the drawer instead of closing it', () => {
  // The nav list is long enough to scroll on a short phone. If a diagonal
  // scroll closed the drawer, the list would be unusable.
  const { document, window } = makeDom();
  bind(document, window);
  const sidebar = document.getElementById('sidebar');
  document.getElementById('btn-sidebar').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  sidebar.dispatchEvent(new window.MouseEvent('pointerdown', { bubbles: true, clientX: 240, clientY: 400 }));
  sidebar.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true, clientX: 170, clientY: 200 }));
  assert.equal(drawer.isDrawerOpen(document), true);
});

test('shouldCloseOnSwipe follows the geometry rules directly', () => {
  assert.equal(drawer.shouldCloseOnSwipe({ startX: 280, startY: 300, endX: 180, endY: 300 }), true);
  assert.equal(drawer.shouldCloseOnSwipe({ startX: 280, startY: 300, endX: 220, endY: 300 }), false);
  assert.equal(drawer.shouldCloseOnSwipe({ startX: 100, startY: 300, endX: 220, endY: 300 }), false);
  assert.equal(drawer.shouldCloseOnSwipe({ startX: 280, startY: 100, endX: 180, endY: 400 }), false);
});

test('closing returns focus to the button that opened it', () => {
  // Focus left inside a hidden panel is a keyboard trap.
  const { document, window } = makeDom();
  bind(document, window);
  const button = document.getElementById('btn-sidebar');
  button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  document.querySelector('[data-nav="map"]').focus();
  drawer.closeDrawer(document);

  assert.equal(document.activeElement, button, 'focus was left inside the closed drawer');
});

test('the header button does nothing on a desktop layout', () => {
  // Above 1023px the sidebar is a permanent column, not a drawer. Toggling a
  // class there would hide it entirely.
  const { document, window } = makeDom();
  bind(document, window, { mobile: false });
  document.getElementById('btn-sidebar').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(drawer.isDrawerOpen(document), false);
  assert.ok(!document.getElementById('sidebar').classList.contains('open'));
});

test('binding twice does not double-handle a click', () => {
  // app.js binds on boot; a second bind after a re-render must not make the
  // button open and immediately close.
  const { document, window } = makeDom();
  bind(document, window);
  bind(document, window);
  document.getElementById('btn-sidebar').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(drawer.isDrawerOpen(document), true);
});
