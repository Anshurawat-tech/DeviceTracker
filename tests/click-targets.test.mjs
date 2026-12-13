/**
 * Every button on the marketing page must be able to receive a click.
 *
 * This file exists because of the worst bug this page has shipped: the hero CTAs
 * ("Create your family circle" and "I already have an account") rendered
 * perfectly, showed their hover state, and did absolutely nothing when clicked.
 * Reproduced in a real browser: 0 of 25 sample points inside the primary hero
 * button hit the button. Every sample landed on <main> instead.
 *
 * The cause was not a handler, not a missing listener, not `[hidden]`, not a
 * z-index and not a scrim. It was the depth stage's own 3D geometry:
 *
 *   · [data-depth-plane] pushed every section BEHIND its container with a
 *     negative translateZ inside a `transform-style: preserve-3d` parent.
 *     Chromium sorted the pushed-back subtree deeper for painting but
 *     hit-tested it in the un-pushed coordinate space.
 *   · `.home-stage-band` was `preserve-3d` for no reason — every plane inside it
 *     is `transform-style: flat`, so nothing was ever 3d-sorted. All it did was
 *     desync hit-testing.
 *   · `.hgo-plane { pointer-events: none }` switched off the plane holding the
 *     three member cards. `.hgo-card { pointer-events: auto }` cannot rescue a
 *     button whose ancestor declined the hit.
 *   · The hero's own `rotateX` re-projected `.home-3d`'s preserve-3d subtree and
 *     killed the member cards at every scroll position but the first.
 *   · The rule meant to exempt the hero used `>`, but the hero is a grandchild
 *     of the band, so it matched nothing at all — for as long as it existed.
 *
 * All of those are static properties of the stylesheet, so they are all
 * assertable here without a browser. The browser measurements live in
 * tools/dom-smoke.mjs and in the notes on each rule.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { JSDOM } from 'jsdom';

const root = new URL('..', import.meta.url);
const css = readFileSync(new URL('public/styles/home.css', root), 'utf8');
const html = readFileSync(new URL('public/index.html', root), 'utf8');

/** `css` with every comment removed, so rules can be found by shape, not prose. */
const bare = css.replace(/\/\*[\s\S]*?\*\//g, '');

/** The declarations of the first rule whose selector is exactly `selector`. */
function ruleBody(selector) {
  // Anchored at the start of a line so `.home-3d {` never picks up a rule that
  // merely begins with the same text, and run against the comment-stripped copy
  // so a selector only *mentioned* in prose is never mistaken for a live rule.
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(^|\\n)${escaped}\\s*\\{`);
  const hit = re.exec(bare);
  assert.ok(hit, `no rule found for ${selector}`);
  const open = bare.indexOf('{', hit.index);
  return bare.slice(open + 1, bare.indexOf('}', open));
}

test('no depth plane pushes itself behind its container', () => {
  // Negative z inside preserve-3d is the specific thing that broke hit-testing.
  // A positive z is fine; zero is fine; anything below zero is not.
  assert.doesNotMatch(ruleBody('[data-depth-plane]'), /translate3d|translateZ/,
    'planes must not translate on z — a negative z desyncs hit-testing in Chromium');
});

test('the depth band is not preserve-3d', () => {
  // Every plane inside it is transform-style: flat, so there was never anything
  // to sort in 3d. Its only remaining effect was breaking hit-testing after a
  // scroll: the footer sign-in link measured 0/2 hittable with it, 2/2 without.
  const body = ruleBody('.home-stage-band');
  assert.match(body, /transform-style:\s*flat/,
    'the band must be flat; preserve-3d desyncs input from paint');
  assert.doesNotMatch(body, /transform-style:\s*preserve-3d/);
});

test('the hero is exempt from the camera tilt, by a selector that matches', () => {
  const doc = new JSDOM(html).window.document;
  const hero = doc.getElementById('home');
  const band = doc.querySelector('.home-stage-band');

  // Prove the selector shape against the real tree, not against a string.
  assert.ok(band.contains(hero));
  assert.notEqual(hero.parentElement, band,
    'if the hero ever becomes a direct child, the `>` form would start matching — but it does not today');
  assert.ok(doc.querySelector('.home-stage-band .home-hero') === hero,
    'the descendant selector must resolve to the hero');

  const body = ruleBody('.home-stage-band .home-hero');
  assert.doesNotMatch(body, /rotateX/, 'a tilt here breaks clicks inside the hologram');
  assert.doesNotMatch(body, /translate3d|translateZ/, 'no z translate on the hero');
});

test('the plane that carries the member cards keeps working pointer events', () => {
  // .hgo-plane used to be a blanket `pointer-events: none`. Planes 1 and 2 are
  // scenery, but plane 3 holds three real buttons, and a child cannot re-enable
  // what an ancestor has refused.
  assert.doesNotMatch(ruleBody('.hgo-plane'), /pointer-events:\s*none/,
    '.hgo-plane must not blanket-disable pointer events; plane 3 holds the member cards');

  // The scenery planes are switched off explicitly instead.
  const scenery = ruleBody('.hgo-desk, .hgo-field, .hgo-plane-1, .hgo-plane-2');
  assert.match(scenery, /pointer-events:\s*none/);

  const doc = new JSDOM(html).window.document;
  const cards = [...doc.querySelectorAll('.hgo-card')];
  assert.equal(cards.length, 3, 'the three member cards are the reason plane 3 must stay live');
  for (const card of cards) {
    assert.equal(card.tagName, 'BUTTON', 'each member card must stay a real button');
    assert.ok(card.getAttribute('data-hero-member'));
  }
  // They all live on plane 3, so that is the plane that must not be off.
  for (const card of cards) {
    assert.ok(card.closest('.hgo-plane-3'), 'a member card escaped plane 3');
  }
});

test('every button on the marketing page is inside a layer that accepts pointer events', () => {
  // Static next-best-thing to clicking: walk each button's ancestors and reject
  // any that the stylesheet switches off wholesale. This is the check that would
  // have caught .hgo-plane { pointer-events: none } without a browser.
  const doc = new JSDOM(html).window.document;
  const home = doc.getElementById('home-screen');
  assert.ok(home);

  const offLimits = [
    '.hgo-plane-1', '.hgo-plane-2', '.hgo-field', '.hgo-desk',
    '.home-orrery', '.home-sky', '.home-stage-far', '.app-bg',
  ];
  const buttons = [...home.querySelectorAll('button')];
  assert.ok(buttons.length >= 12, `expected the marketing page to have buttons, found ${buttons.length}`);

  const offenders = [];
  for (const btn of buttons) {
    for (const sel of offLimits) {
      const hit = btn.closest(sel);
      if (hit) offenders.push(`${sel} contains a button ("${(btn.textContent || '').trim().slice(0, 24)}")`);
    }
  }
  assert.deepEqual(offenders, [], `a button is inside a layer that cannot receive clicks:\n${offenders.join('\n')}`);
});

test('the sticky header cannot grow tall enough to bury content', () => {
  // The marketing header is sticky at top: 0, so its height is permanent cover
  // over the top of the page. On a 390px phone it measured 235px, because the
  // wordmark was wrapping one character per line: .brand-name was 18px wide and
  // 218px tall. "Create your family circle" then sat under the bar for every
  // scroll position except dead centre, and read as a dead button.
  //
  // The cause was flex shrink pressure landing on the brand, so the guard is
  // that the wordmark cannot be squeezed below the width of its own text.
  const appCss = readFileSync(new URL('public/styles/app.css', root), 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const nameRule = appCss.slice(appCss.indexOf('.brand-name {'));
  const body = nameRule.slice(0, nameRule.indexOf('}'));

  assert.match(body, /min-width:\s*max-content/,
    '.brand-name needs min-width: max-content, or flex shrinks it into a per-character wrap');
  assert.match(body, /white-space:\s*nowrap/,
    '.brand-name must not wrap');

  // And the mark must not shrink either, or the layout trades one squash for another.
  const markRule = appCss.slice(appCss.indexOf('.brand-mark {'));
  assert.match(markRule.slice(0, markRule.indexOf('}')), /flex:\s*0 0 auto/,
    '.brand-mark must keep its size');
});
