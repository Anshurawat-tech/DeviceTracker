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
  // At 360px the hero was a 3D card, a phone, three floating chips and a ripple
  // in ~350px. Shrinking them still collided, so the scene simplifies instead.
  //
  // The diorama keeps the model — it is the whole subject — but drops the two
  // things that need a cursor: drag-to-orbit (which fights a full-height hero's
  // scroll) and the gimbal puck (whose 54px dial is a quarter of a phone's
  // width). The pins stay live, so it is still something you can poke.
  const small = home.match(/@media \(max-width: 620px\) \{([\s\S]*?)\n\}/);
  assert.ok(small, 'there is no phone breakpoint for the hero');
  assert.match(small[1], /\.home-3d \{[^}]*transform: none/,
    'the hero card is still tilted 3D at phone width, which clips its corners');
  assert.match(small[1], /\.dio-board \{ pointer-events: none/,
    'drag-to-orbit still eats the phone scroll gesture');
  assert.match(small[1], /\.dio-pin \{ pointer-events: auto/,
    'turning off board dragging also turned off the pins');
  assert.match(small[1], /\.dio-gimbal \{ display: none/,
    'the 54px gimbal is still crowding a 360px hero');
  assert.match(small[1], /\.dio-pin-head \{[^}]*width: 24px/,
    'the pins are still 20px tap targets on a phone');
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
