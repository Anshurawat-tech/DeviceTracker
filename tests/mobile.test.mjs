/**
 * Phone and tablet layout.
 *
 * CSS layout has no exceptions: a rule that is wrong on a phone does not throw,
 * it just looks broken to every user on one. Nothing here can replace a real
 * browser at 360px, so this file does the next best thing — it asserts the
 * handful of properties whose absence has a known, visible failure mode:
 *
 *   · a page that scrolls sideways
 *   · a header under the notch
 *   · a control too small for a thumb
 *   · a full-height shell that collapses on an older Android WebView
 *   · a hero that piles five floating things into 350px
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');
const home = fs.readFileSync(path.join(ROOT, 'public/styles/home.css'), 'utf8');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');

/** The body block, which is where the global overflow guards live. */
const bodyRule = app.match(/\nbody \{([^}]*)\}/)[1];

test('the page cannot scroll sideways', () => {
  // `overflow-x: hidden` alone is not enough: a single unbreakable token (an
  // invite code, an email) still forces the layout wider than the viewport, and
  // the body clips it into a page that cannot be read without panning.
  assert.match(bodyRule, /overflow-x:\s*hidden/, 'body does not clip horizontal overflow');
  assert.match(bodyRule, /overflow-wrap:\s*anywhere/,
    'long words can still force the page wider than the phone');
});

test('the app header pays back the notch inset', () => {
  // index.html sets viewport-fit=cover, so the page draws under the notch and
  // the sticky header is the element that must not.
  assert.match(html, /viewport-fit=cover/,
    'the viewport meta lost viewport-fit=cover, so the safe-area tokens are always 0');
  const header = app.match(/\n\.app-header \{([^}]*)\}/)[1];
  assert.match(header, /padding-top:\s*var\(--safe-t\)/, 'the header ignores the top inset');

  // The token has to be defined, or the padding resolves to nothing.
  assert.match(app, /--safe-t:\s*env\(safe-area-inset-top/, '--safe-t is not defined');
  assert.match(home, /padding-top:\s*var\(--safe-t\)/,
    'the landing page top bar ignores the notch');
});

test('the bottom bar is legible and its five targets fit', () => {
  const nav = app.match(/\n\.bottom-nav button \{([^}]*)\}/)[1];
  // 0.63rem was too small to read at arm's length on a phone.
  const size = Number(nav.match(/font-size:\s*([\d.]+)rem/)[1]);
  assert.ok(size >= 0.68, `the nav label is ${size}rem, too small to read on a phone`);

  // Without min-width:0 the label's intrinsic width pushes the 5-column grid
  // wider than the viewport instead of ellipsing.
  assert.match(nav, /min-width:\s*0/, 'the nav label can force the grid wider than the screen');
  assert.match(nav, /white-space:\s*nowrap/, 'nav labels wrap onto two lines');

  // The pending dot used a magic offset that overlapped the icon.
  const dot = app.match(/\.bottom-nav button \.nav-dot \{([^}]*)\}/)[1];
  assert.match(dot, /left:\s*calc\(50%/, 'the pending dot is positioned with a magic offset');
});

test('controls grow to a thumb-sized target on touch screens', () => {
  // 32px is fine with a mouse and missable with a thumb. The query keeps the
  // compact desktop sizes and grows them only where pointer: coarse applies.
  const block = app.match(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}/);
  assert.ok(block, 'there is no touch-specific sizing');
  assert.match(block[1], /\.btn-icon \{ width: 44px; min-width: 44px; min-height: 44px; \}/,
    'icon buttons stay under the 44px touch minimum');
  assert.ok(!/width:\s*(2\d|3[0-3])px/.test(block[1]),
    'a touch target in the coarse-pointer block is still under 34px');
});

test('full-height layout survives a browser without dvh', () => {
  // `100dvh` is dropped whole by Android WebView before 108 and older Samsung
  // Internet. Without a preceding `vh` declaration the shell collapses to the
  // height of its content, which looks like the app failing to load.
  for (const file of [app, home]) {
    const dvhLines = file.split('\n').filter((l) => /height:.*100dvh/.test(l));
    assert.ok(dvhLines.length > 0, 'expected at least one dvh height');
  }
  // Every dvh length needs a vh one before it — `max-height` and `height`
  // alike. The first version of this test only matched `height:`, so the modal's
  // `max-height: min(86dvh, 720px)` slipped through and a browser without dvh
  // would size that modal by content alone.
  const lines = app.split('\n');
  lines.forEach((line, i) => {
    if (!/\d+dvh/.test(line)) return;
    if (/^(\s*)\/\*/u.test(line)) return; // a comment, not a declaration
    const prev = lines[i - 1] || '';
    assert.match(prev, /\d+vh\b/, `no vh fallback before: ${line.trim()}`);
  });
});

test('the landing hero simplifies on a phone instead of shrinking', () => {
  // At 360px the hero was three depth planes, three beams, three glass cards
  // and a phone in ~350px. Shrinking them still collided, so the scene
  // simplifies: the two outer cards and the phone go, the arc becomes one card,
  // and the tilt is flattened because a rotated panel clips its own corners at
  // this width. The map face keeps its angle — that is the projection.
  const small = home.match(/@media \(max-width: 620px\) \{([\s\S]*?)\n\}/);
  assert.ok(small, 'there is no phone breakpoint for the hero');
  assert.match(small[1], /\.home-3d \{[^}]*transform: none/,
    'the hero card is still tilted 3D at phone width, which clips its corners');
  assert.match(small[1], /\.card-left, \.card-right \{ display: none; \}/,
    'the curved card arc is still crammed onto a phone');
  assert.match(small[1], /\.hgo-phone \{ display: none; \}/,
    'the phone mock is still crowding the phone-width hero');
  assert.match(small[1], /\.card-center \{[^}]*transform: none/,
    'the remaining card is still rotated at phone width');
});

test('the access matrix is usable at phone width', () => {
  // A 4-column table with switches cannot shrink to 360px. It scrolls, and the
  // scroller has to advertise itself or it reads as a cut-off table.
  const scroll = app.match(/\.scroll-x \{([^}]*)\}/)[1];
  assert.match(scroll, /overflow-x:\s*auto/, 'the matrix cannot scroll');
  assert.match(scroll, /overscroll-behavior-x:\s*contain/,
    'swiping the matrix can trigger the browser back gesture');

  // And the switches inside it need a bigger target on a phone.
  const matrix = home.includes('.matrix') ? home : app;
  assert.match(matrix, /@media \(max-width: 560px\) \{[^}]*\.matrix/s,
    'the matrix has no phone sizing');
});

test('no stylesheet points at a script that no longer exists', () => {
  // The bubbles.js tag was removed but its explanatory comment stayed, which
  // advertises a module that is not there.
  assert.ok(!/bubbles\.js/.test(html), 'index.html still references the deleted bubbles.js');
  // Every module script must exist on disk.
  for (const m of html.matchAll(/<script type="module" src="(\/js\/[\w.-]+)"/g)) {
    const file = path.join(ROOT, 'public', m[1]);
    assert.ok(fs.existsSync(file), `index.html loads ${m[1]}, which does not exist`);
  }
});

test('the live map fills the window instead of leaving an empty strip', () => {
  // The map view used to be a single column of stacked cards, and then briefly it
  // was a flex layout that collapsed: `.map-shell` was given `height: auto` so
  // that `flex: 1` could size it, but the shell has NO intrinsic content height.
  // Leaflet's containers are `position: absolute; inset: 0`, and out-of-flow
  // children contribute nothing, so `auto` resolved to 0 and only the 320px
  // `min-height` kept the map visible — leaving a strip of empty page underneath.
  //
  // The fix is a chain of definite heights from the window down to the shell, so
  // that `flex: 1` actually has something to resolve against.

  // 1. Two columns on desktop: map flexible, rail fixed.
  const wide = app.match(/@media \(min-width: 900px\) \{\s*\/\*[^*]*\*\/\s*\.map-layout \{ ([^}]*)\}/);
  assert.ok(wide, 'no desktop breakpoint for .map-layout');
  assert.match(wide[1], /grid-template-columns: minmax\(0, 1fr\) minmax\(300px, 360px\)/,
    'the map and the rail are not two columns on desktop');

  // 2. The base rule must have a definite height, not merely a max-height. This is
  //    what the shell and the rail are percentage-sized and stretched against.
  const base = app.match(/^\.map-layout \{([\s\S]*?)\n\}/m);
  assert.ok(base, '.map-layout has no rule');
  assert.match(base[1], /\n\s*height: var\(--map-h\)/, 
    '.map-layout has no definite height, so everything inside it is sized from nothing');

  // 3. The shell must never be `height: auto` outside the flex chain, or it
  //    collapses to its min-height. Guard the base .map-shell rule directly.
  const shell = app.match(/^\.map-shell \{([^}]*)\}/m);
  assert.ok(shell, '.map-shell has no base rule');
  assert.ok(!/height:\s*auto/.test(shell[1]),
    '.map-shell base height is auto, which collapses the map: its Leaflet children are absolutely positioned');

  // 4. The window-height chain: shell -> app-main -> view -> map-side -> layout,
  //    each with a definite height. Without `100dvh` on .shell the 1fr row has no
  //    height, and without `flex: 1` on #map-side the layout is sized by content.
  assert.match(app, /\.shell:has\(#view-map:not\(\[hidden\]\) \.map-layout\) \{[^}]*height: 100dvh/,
    'the shell is not pinned to the viewport on the map view');
  assert.match(app, /#map-side \{[^}]*flex: 1 1 auto/,
    '#map-side does not fill the space the page head leaves');

  // 5. `:not([hidden])` is load-bearing: switchView() toggles `hidden` and never
  //    empties #map-side, so a bare `:has(.map-layout)` stays true for the rest of
  //    the session and would pin the shell on every other view too.
  //
  //    The selector has to be read with balanced parentheses: `[^)]*` stops at the
  //    first `)`, which is inside `:not([hidden])`, and truncates every selector
  //    before the part the assertion is about. That produced a false failure that
  //    looked like a real one.
  const hasSelectors = [...app.matchAll(/\.shell:has\(/g)].map((m) => {
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < app.length && depth > 0) {
      if (app[i] === '(') depth++;
      else if (app[i] === ')') depth--;
      i++;
    }
    return app.slice(m.index, i);
  });
  assert.ok(hasSelectors.length > 0, 'no :has() chain for the map view');
  for (const sel of hasSelectors) {
    assert.match(sel, /#view-map:not\(\[hidden\]\)|#view-overview:not\(\[hidden\]\)/,
      `:has() chain is not scoped to a visible view: ${sel.slice(0, 90)}`);
  }

  // 6. The rail scrolls internally, so a long member list cannot push the page.
  assert.match(app, /\.map-rail \{[^}]*overflow-y: auto/, 'the rail does not scroll internally');
  assert.match(app, /\.map-rail-members \{[^}]*flex: 1 1 auto/,
    'the member list does not absorb the leftover rail height, leaving a gap');
});

test('the dashboard grows to fill a tall window but never crushes the map', () => {
  // The dashboard is content-sized, which fails in both directions: too short and
  // it leaves a band of empty page under the footer, too tall and the footer is
  // pushed off-screen. It now grows into leftover height, but only where there is
  // room — a forced fill would squeeze the map to ~340px on a 1280x800 laptop,
  // because the right column needs ~456px of its own.

  const chain = app.match(/\.shell:has\(#view-overview:not\(\[hidden\]\) \.grid-dash\)/);
  assert.ok(chain, 'the dashboard has no :has() chain, so it cannot grow into the window');

  // The grid flexes; head, tiles and footer keep their natural height. Without the
  // explicit `flex: 0 0 auto` these would all share the growth and the footer
  // would drift down the page.
  // These three share one grouped selector, each on its own line ending in a
  // comma, with the declaration after the final one. Find the group's body and
  // check that all three selectors are in it.
  const group = app.match(/#overview-content > \.page-head,[\s\S]{0,400}?\{\s*flex: 0 0 auto\s*;?\s*\}/);
  assert.ok(group, 'the page head / tiles / footer group is missing or does not pin its height');
  for (const part of ['dash-foot', 'stat-grid', 'page-head']) {
    assert.ok(group[0].includes(`#overview-content > .${part}`),
      `.${part} is allowed to stretch instead of keeping its natural height`);
  }

  // Growing must not mean shrinking: the chain deliberately omits `min-height: 0`
  // on the flex parents so the row never compresses below its content.
  // Strip comments first: a comment *describing* `min-height: 0` must not read as
  // the declaration itself. That false positive cost a debugging round.
  const appNoComments = app.replace(/\/\*[\s\S]*?\*\//g, '');
  const main = appNoComments.match(
    /\.shell:has\(#view-overview:not\(\[hidden\]\) \.grid-dash\) \.app-main \{([^}]*)\}/);
  assert.ok(main, 'no .app-main rule for the dashboard chain');
  assert.ok(!/min-height:\s*0/.test(main[1]),
    'the dashboard app-main can shrink to 0, which clips the page instead of letting it scroll');

  // The map keeps a real floor: its own children are absolutely positioned, so an
  // auto height with no min-height collapses the map to nothing.
  assert.match(app, /#overview-map-slot \.map-shell \{[^}]*min-height: 400px/,
    'the dashboard map has no height floor and can collapse');

  // The sharing card's status rows are what made the right column too tall for a
  // laptop; the dashboard must ask for the compact variant.
  const views = fs.readFileSync(path.join(ROOT, 'public/js/views.js'), 'utf8');
  assert.match(views, /sharingControlCard\(\{ variant: 'compact' \}\)/,
    'the dashboard renders the full sharing card, which overflows a laptop window');
});
