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
import fs from 'node:fs';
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

test('the header button collapses the navigation column on a desktop layout', () => {
  // This test previously asserted the opposite — that the button "does nothing
  // on a desktop" — which was the reported bug, written down and defended.
  // The sidebar is a permanent column above 1023px, but the button is rendered
  // in the header at every width, so leaving it inert put a visible control on
  // screen that ignored every click. If there is a control, it acts.
  const { document, window } = makeDom();
  bind(document, window, { mobile: false });
  const button = document.getElementById('btn-sidebar');
  const sidebar = document.getElementById('sidebar');
  const click = () => button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  click();
  assert.equal(drawer.isNavCollapsed(document), true, 'first click did not collapse the column');
  assert.ok(sidebar.classList.contains('is-collapsed'), 'the sidebar itself was not marked collapsed');
  assert.equal(button.getAttribute('aria-expanded'), 'false');
  // Collapsed means gone, so it must not take focus either.
  assert.equal(sidebar.getAttribute('aria-hidden'), 'true');
  assert.ok(sidebar.hasAttribute('inert'));

  click();
  assert.equal(drawer.isNavCollapsed(document), false, 'second click did not restore the column');
  assert.ok(!sidebar.classList.contains('is-collapsed'));
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(sidebar.hasAttribute('inert'), false);

  // Collapsing the column must never be mistaken for opening the drawer: the
  // two states style different elements and one of them would cover the page.
  assert.equal(drawer.isDrawerOpen(document), false);
  assert.ok(!sidebar.classList.contains('open'));
});

test('a desktop bind announces the navigation as open, not collapsed', () => {
  // The markup ships aria-expanded="false" for the closed drawer. On a desktop
  // the column is open by default, so that attribute would tell a screen reader
  // the exact opposite of what is on screen — and the button's name would be
  // "Open navigation" for a thing that is already open.
  const { document, window } = makeDom();
  bind(document, window, { mobile: false });
  const button = document.getElementById('btn-sidebar');
  assert.equal(button.getAttribute('aria-expanded'), 'true');
  assert.equal(button.getAttribute('aria-label'), 'Hide navigation');
  // Announcing expanded must not mean the module collapsed anything on boot.
  assert.equal(drawer.isNavCollapsed(document), false);
  assert.equal(document.getElementById('sidebar').hasAttribute('inert'), false);

  // And a mobile bind keeps the closed-drawer description.
  const mobile = makeDom();
  bind(mobile.document, mobile.window, { mobile: true });
  const mBtn = mobile.document.getElementById('btn-sidebar');
  assert.equal(mBtn.getAttribute('aria-expanded'), 'false');
  assert.equal(mBtn.getAttribute('aria-label'), 'Open navigation');
});

test('a collapsed column does not survive into a drawer width', () => {
  // Collapse on a laptop, narrow the window, and the drawer mode would still
  // see `nav-collapsed` on the body — a state it has no rule for, with the
  // sidebar hidden by `visibility` at a width that expects a panel.
  const { document, window } = makeDom();
  let mobile = false;
  // Installed *before* binding: `bindDrawer` reads `matchMedia` at bind time, so
  // a stub applied afterwards is the stub the module never saw.
  window.matchMedia = (q) => ({ matches: mobile, media: q, addEventListener() {}, removeEventListener() {} });
  // Bound directly, not through the `bind` helper: the helper snapshots the
  // breakpoint as a boolean, and this test is specifically about what happens
  // when it changes. A snapshot here would test nothing.
  drawer.bindDrawer(document, window, { isMobile: () => mobile });

  document.getElementById('btn-sidebar').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  assert.equal(drawer.isNavCollapsed(document), true);

  // Cross the breakpoint, then interact. Drawer mode must clear the desktop
  // collapse itself rather than trusting a resize listener to have fired.
  mobile = true;
  document.getElementById('btn-sidebar').dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

  assert.equal(drawer.isNavCollapsed(document), false, 'drawer mode inherited the desktop collapse');
  assert.equal(drawer.isDrawerOpen(document), true, 'the button did not open the drawer after the width change');
  assert.ok(!document.getElementById('sidebar').classList.contains('is-collapsed'));
});

test('the hamburger is never rendered at a width where it does nothing', () => {
  // The reported bug, twice over: a header control that exists at every width
  // but only acts below one. Either it acts everywhere, or it should not be on
  // screen. This asserts the first, because a hamburger that folds the
  // navigation is expected behaviour on a desktop too.
  const drawerSrc = fs.readFileSync(path.join(ROOT, 'public/js/drawer.js'), 'utf8');
  assert.match(drawerSrc, /if \(isMobile\(\)\) \{[\s\S]{0,600}?toggleDrawer\(doc\)/,
    'the button no longer branches on the breakpoint');
  // Both branches must change something; an empty else is the old bug.
  assert.match(drawerSrc, /setNavCollapsed\(doc, !isNavCollapsed\(doc\)\)/,
    'the desktop branch does not collapse the column, so the button is inert there again');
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

test('collapsing the column actually takes the space away', () => {
  // The JS can set every class it likes; if no rule consumes them the button
  // still looks dead. Mutation-testing the class wiring alone passed while the
  // grid was untouched, which is the same shape of mistake as the last round.
  const css = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');
  const noComments = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const desktop = noComments.slice(noComments.indexOf('@media (min-width: 1024px)'));

  // The column width is a token on the grid, so collapsing has to zero the
  // grid template — a `display: none` would leave the column's track behind.
  assert.match(desktop, /body\.nav-collapsed \.shell \{ grid-template-columns: 0 1fr; \}/,
    'nothing shrinks the grid when the navigation is collapsed');
  // And the column itself must stop painting, or it stays on screen at zero width.
  assert.match(desktop, /body\.nav-collapsed \.sidebar \{ visibility: hidden; \}/,
    'the collapsed sidebar is still rendered');
});

test('the open drawer never covers the button that closes it', () => {
  // The reported bug: "clicking it opens, clicking again does not hide".
  // The button *was* toggling correctly — drawer.test.mjs proved that — but once
  // the drawer was open the button sat underneath it, so the second click landed
  // on the drawer panel instead. The module was right and the geometry was wrong,
  // which is why this test reads CSS rather than behaviour.
  const css = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');
  const mobile = css.slice(css.indexOf('@media (max-width: 1023px)'));
  const noComments = mobile.replace(/\/\*[\s\S]*?\*\//g, '');

  // The drawer must start below the header, not at the top of the viewport.
  const drawer = noComments.match(/\.sidebar \{([^}]*)\}/);
  assert.ok(drawer, 'no mobile .sidebar rule');
  assert.ok(!/(^|[\s;{])top: 0\s*;/.test(drawer[1]),
    'the drawer is pinned to top: 0, so it covers the header button that toggles it');
  assert.match(drawer[1], /top: calc\(var\(--header-h\)/,
    'the drawer does not start below the header');

  // The scrim must leave the header uncovered for the same reason.
  const scrim = noComments.match(/body\.sidebar-open::after \{([^}]*)\}/);
  assert.ok(scrim, 'no scrim rule');
  assert.ok(!/inset: 0\s*;/.test(scrim[1]),
    'the scrim covers the whole viewport including the header, so it eats the close click');

  // And the header must be lifted above the scrim while the drawer is open.
  assert.match(noComments, /body\.sidebar-open \.app-header \{ z-index: 70/,
    'the header is below the scrim (z 55) when the drawer opens, so its button is visible but not clickable');
});
