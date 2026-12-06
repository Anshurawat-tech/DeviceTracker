/**
 * The theme must be applied before first paint, and it must actually run in
 * production.
 *
 * Both halves of this have silently broken before:
 *
 *  1. It was an inline <script> in index.html. The production CSP is
 *     `script-src 'self'` with no 'unsafe-inline', so the browser blocked it and
 *     it never executed — every light-theme user got a flash of Midnight on
 *     every cold load, and nothing anywhere failed.
 *  2. The chrome map was hardcoded to `soft`, so adding a third theme left it
 *     booting in the wrong colour.
 *
 * Neither is visible in a passing test suite unless something asserts it, so
 * these tests read index.html as text and run the real boot script in a DOM.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const boot = fs.readFileSync(path.join(ROOT, 'public/js/theme-boot.js'), 'utf8');
const themeModule = fs.readFileSync(path.join(ROOT, 'public/js/theme.js'), 'utf8');

/** Parse the theme list and chrome map out of a source file as plain data. */
function chromeMapFrom(source) {
  const map = {};
  for (const m of source.matchAll(/\b(soft|bloom|midnight)\s*:\s*\{[^}]*?color:\s*'(#[0-9a-f]{3,8})'/gi)) {
    map[m[1].toLowerCase()] = m[2].toLowerCase();
  }
  return map;
}

test('index.html has no inline script, because the CSP would block it', () => {
  // script-src 'self' means an inline <script> silently does nothing. There
  // should be zero of them; every script must be a file. Comments are stripped
  // first — the explanatory comment above the boot script mentions "<script>"
  // and would otherwise trip this.
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');
  const inline = [...markup.matchAll(/<script(?![^>]*\bsrc=)[^>]*>/gi)];
  assert.equal(
    inline.length,
    0,
    `found ${inline.length} inline <script> tag(s); the production CSP is script-src 'self' and will block them`,
  );
});

test('the boot script is a blocking file in <head>, before the stylesheets', () => {
  const bootAt = html.indexOf('/js/theme-boot.js');
  assert.ok(bootAt > -1, 'index.html does not reference /js/theme-boot.js');

  const cssAt = html.indexOf('/styles/app.css');
  assert.ok(cssAt > -1, 'app.css link not found');
  assert.ok(
    bootAt < cssAt,
    'theme-boot.js must load before app.css, or the first paint is already wrong',
  );

  // Blocking, not defer/async: a deferred script runs after the document is
  // parsed, which is well after the first paint.
  const tag = html.slice(html.lastIndexOf('<script', bootAt), html.indexOf('>', bootAt) + 1);
  assert.ok(!/\bdefer\b|\basync\b|\btype=["']module["']/i.test(tag),
    `theme-boot.js must be a classic blocking script, got: ${tag}`);

  const headEnd = html.indexOf('</head>');
  assert.ok(bootAt < headEnd, 'theme-boot.js belongs in <head>');
});

test('the boot script and theme.js agree on every non-default theme', () => {
  const bootMap = chromeMapFrom(boot);
  const moduleMap = chromeMapFrom(themeModule);

  // Midnight is the base token block, so theme.js carries a chrome entry for it
  // but the boot script deliberately does not — no entry means "no attribute".
  assert.equal(bootMap.midnight, undefined, 'Midnight must not be set by the boot script');
  assert.ok(moduleMap.midnight, 'theme.js is missing a Midnight chrome colour');

  const named = Object.keys(moduleMap).filter((k) => k !== 'midnight').sort();
  assert.deepEqual(
    Object.keys(bootMap).sort(),
    named,
    'the boot script and theme.js disagree about which themes exist',
  );

  for (const theme of named) {
    assert.equal(
      bootMap[theme],
      moduleMap[theme],
      `${theme}: boot chrome colour ${bootMap[theme]} != theme.js ${moduleMap[theme]} — ` +
        'the page would paint one colour and settle on another',
    );
  }
});

test('the boot script and theme.js agree on the storage key', () => {
  const fromModule = themeModule.match(/THEME_KEY\s*=\s*'([^']+)'/)?.[1];
  const fromBoot = boot.match(/KEY\s*=\s*'([^']+)'/)?.[1];
  assert.ok(fromModule, 'THEME_KEY not found in theme.js');
  assert.equal(fromBoot, fromModule, 'the boot script and theme.js read different storage keys');
});

/** Run the real boot script against a saved theme and return the resulting DOM. */
function bootWith(stored) {
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
  if (stored !== null) dom.window.localStorage.setItem('fc_theme', stored);
  else dom.window.localStorage.removeItem('fc_theme');
  dom.window.eval(boot);
  return dom.window.document;
}

test('each theme is applied before first paint, with its own chrome colour', () => {
  const expected = {
    soft: { attr: 'soft', color: '#f7f7ff', statusBar: 'default' },
    bloom: { attr: 'bloom', color: '#fff7fa', statusBar: 'default' },
  };

  for (const [theme, want] of Object.entries(expected)) {
    const doc = bootWith(theme);
    assert.equal(doc.documentElement.getAttribute('data-theme'), want.attr,
      `${theme} was not applied before first paint`);
    assert.equal(doc.documentElement.dataset.themeName, theme);
    assert.equal(doc.querySelector('meta[name="theme-color"]').getAttribute('content'), want.color,
      `${theme} booted with the wrong browser chrome colour`);
    assert.equal(
      doc.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]').getAttribute('content'),
      want.statusBar,
      `${theme} booted with a status bar that is invisible on a pale page`,
    );
  }
});

test('Midnight is the default when nothing is stored', () => {
  for (const stored of [null, 'midnight', 'not-a-theme', '']) {
    const doc = bootWith(stored);
    assert.equal(doc.documentElement.getAttribute('data-theme'), null,
      `stored=${JSON.stringify(stored)} should leave Midnight's token block in charge`);
    assert.equal(
      doc.querySelector('meta[name="theme-color"]').getAttribute('content'),
      '#0a0a0b',
      'Midnight should keep the dark chrome colour',
    );
  }
});

test('blocked storage does not throw during boot', () => {
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
  Object.defineProperty(dom.window, 'localStorage', {
    get() { throw new Error('blocked'); },
  });
  assert.doesNotThrow(() => dom.window.eval(boot),
    'private mode must fall back to the default, not break the page');
});

test('every script and stylesheet index.html references exists on disk', () => {
  // A typo'd src is invisible until a browser asks for it, and the failures are
  // confusing: a missing theme-boot.js means light themes silently flash dark,
  // a missing stylesheet means the page renders unstyled. Cheap to assert here,
  // and the service worker precache list has the same exposure, so it is
  // checked alongside.
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');
  const refs = [
    ...[...markup.matchAll(/<script[^>]*\bsrc=["']([^"']+)["']/gi)].map((m) => m[1]),
    ...[...markup.matchAll(/<link[^>]*\bhref=["']([^"']+)["']/gi)].map((m) => m[1]),
  ].filter((href) => href.startsWith('/') && !href.startsWith('//'));

  assert.ok(refs.length > 5, `expected to find asset references, found ${refs.length}`);

  const missing = [];
  for (const ref of refs) {
    const file = path.join(ROOT, 'public', ref.split('?')[0]);
    if (!fs.existsSync(file)) missing.push(ref);
  }
  assert.deepEqual(missing, [], `index.html references files that do not exist: ${missing.join(', ')}`);

  // The precache list is the same class of bug: a stale entry makes install()
  // fail for that asset, and addAll-style precaching would drop the whole shell.
  const sw = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
  const precached = [...sw.matchAll(/^\s*'(\/[^']*)',?$/gm)].map((m) => m[1]);
  assert.ok(precached.length > 10, `expected a precache list, found ${precached.length} entries`);

  const missingFromSw = precached.filter((ref) => {
    if (ref === '/') return !fs.existsSync(path.join(ROOT, 'public/index.html'));
    return !fs.existsSync(path.join(ROOT, 'public', ref));
  });
  assert.deepEqual(missingFromSw, [],
    `sw.js precaches files that do not exist: ${missingFromSw.join(', ')}`);

  assert.ok(precached.includes('/js/theme-boot.js'),
    'theme-boot.js must be precached, or an offline load flashes the default theme');
});

test('the hero globe is inlined, because an <img> cannot see theme tokens', () => {
  // An <img src="...svg"> renders in a separate document: this page's custom
  // properties do not exist there, so `var(--globe-land)` and
  // `var(--globe-sea)` fall back to their literal defaults and the globe paints
  // black land on pink sea in every theme. That shipped once and read as a
  // design decision. The globe must therefore be inline SVG.
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');

  assert.ok(
    !/<img[^>]*home-phone-globe/.test(markup),
    'the globe is an <img> again; its theme tokens will not resolve',
  );

  const phone = markup.match(/<div class="home-phone-screen">([\s\S]*?)<\/div>\s*<\/div>/);
  assert.ok(phone, 'the hero phone screen block is gone');
  const body = phone[1];

  const svg = body.match(/<svg class="home-phone-globe"[\s\S]*?<\/svg>/);
  assert.ok(svg, 'the phone has no inline globe');
  assert.match(svg[0], /class="globe-land"/, 'the inlined globe lost its land path');
  assert.match(svg[0], /var\(--globe-sea/, 'the ocean colour is not a theme token');
  assert.match(svg[0], /aria-hidden="true"/, 'the globe is decorative and must be hidden from AT');

  // Portrait, not square: a square globe scaled into a 9:18.5 phone leaves a
  // dead band of ocean at the bottom.
  const vb = svg[0].match(/viewBox="0 0 (\d+) (\d+)"/);
  assert.ok(vb, 'the globe has no viewBox');
  const [, w, h] = vb.map(Number);
  assert.ok(h > w * 1.2, `globe viewBox is ${w}x${h}; it should be portrait`);

  // Inlining means the pins must still be above it and the file must not be
  // duplicated as a separate asset reference.
  assert.ok(/home-phone-pin/.test(body), 'the pins are gone');
  assert.ok(!/src="\/world-globe\.svg"/.test(markup), 'a stale <img> reference remains');
});

test('every theme defines the globe ocean colour', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');
  const blocks = [...css.matchAll(/^:root \{|^\[data-theme='([a-z-]+)'\] \{/gm)];
  assert.ok(blocks.length >= 3, `expected three theme blocks, found ${blocks.length}`);

  for (const m of css.matchAll(/^(:root|\[data-theme='([a-z-]+)'\])\s*\{([\s\S]*?)^\}/gm)) {
    const name = m[2] || 'midnight';
    assert.match(m[3], /--globe-sea:/, `${name} has no --globe-sea, so the globe falls back to pink inside it`);
  }
});

test('the phone map has the detail layers that make it read as a map', () => {
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');
  const phone = markup.match(/<div class="home-phone-screen">([\s\S]*?)<\/div>\s*<\/div>/);
  assert.ok(phone, 'the hero phone screen block is gone');
  const body = phone[1];

  // Each layer earns its place: globe = where in the world, streets = which
  // street, pins = who. Losing one leaves a shape that no longer says "map".
  assert.match(body, /class="home-phone-globe"/, 'the coastline layer is gone');
  assert.match(body, /class="home-phone-streets"/, 'the street layer is gone');
  assert.ok((body.match(/home-phone-road/g) || []).length >= 2, 'expected at least two roads');
  assert.ok((body.match(/home-phone-block/g) || []).length >= 2, 'expected at least two city blocks');

  // Every pin carries its own accuracy halo element. It is a sibling of <i>,
  // not a pseudo-element: the active pin's ::after is already the selection
  // ping, and two rules setting `content` on one pseudo-element silently
  // fight, with the winner decided by source order.
  const pins = [...body.matchAll(/<button[^>]*class="home-phone-pin[^"]*"[^>]*>([\s\S]*?)<\/button>/g)];
  assert.equal(pins.length, 3, `expected 3 pins, found ${pins.length}`);
  for (const pin of pins) {
    assert.match(pin[1], /home-phone-halo/, 'a pin has no accuracy halo');
  }

  // Decorative: the pins are the interactive, described elements.
  assert.match(body, /class="home-phone-streets" aria-hidden="true"/);
  assert.match(body, /class="home-phone-compass" aria-hidden="true"/);
});

test('the roads stay visible in every theme', () => {
  // A road is light on a dark map and white on a light one, but it must never
  // be --surface: on Midnight that is #151517, i.e. black on a near-black
  // globe. This token exists so that mistake cannot be made again.
  const css = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');
  const home = fs.readFileSync(path.join(ROOT, 'public/styles/home.css'), 'utf8');

  assert.match(home, /\.home-phone-road\s*\{[\s\S]*?background:\s*var\(--globe-road\)/,
    'the road colour must come from --globe-road');

  for (const m of css.matchAll(/^(:root|\[data-theme='([a-z-]+)'\])\s*\{([\s\S]*?)^\}/gm)) {
    const name = m[2] || 'midnight';
    const road = m[3].match(/--globe-road:\s*([^;]+);/)?.[1];
    assert.ok(road, `${name} has no --globe-road`);
    assert.ok(!/--surface\b/.test(road), `${name} points --globe-road at --surface`);
  }
});

test('the globe carries country borders, not just one flat landmass', () => {
  // The first version inlined only a land silhouette, and at 200 CSS px it
  // read as a magenta blob — the user's complaint. Borders are what make it a
  // map, so they are asserted rather than left to the generator's goodwill.
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');
  assert.match(markup, /class="globe-border"/, 'the country borders are gone');
  assert.match(markup, /class="globe-land"/, 'the land layer is gone');

  const borders = markup.match(/class="globe-border"[^>]*\sd="([^"]+)"/);
  assert.ok(borders, 'the border path has no geometry');
  const subpaths = (borders[1].match(/M/g) || []).length;
  assert.ok(subpaths >= 50,
    `only ${subpaths} border paths — that is a handful of outlines, not a political map`);
  assert.ok(borders[1].length > 4000, 'the border geometry is too coarse to read as countries');
});

test('the globe viewBox matches the phone screen, so slice crops nothing', () => {
  // .home-phone is width 27% / aspect 9:18.5 with 7px padding, so its screen is
  // about 1:2.13. The globe is drawn portrait and painted with
  // preserveAspectRatio="slice": if the asset's aspect disagrees with the
  // screen's, slice silently crops the sides and whatever was composed in the
  // margins falls off. Matching the aspect is what keeps the framing that was
  // designed. This caught a 1:1.33 asset losing 37% of its width.
  const m = html.match(/<svg class="home-phone-globe" viewBox="0 0 (\d+) (\d+)"/);
  assert.ok(m, 'the globe viewBox is missing or has been renamed');
  const [, w, h] = m.map(Number);
  const screenAspect = (18.5 - 14 / 210) / (9 - 14 / 210); // phone minus padding
  const assetAspect = h / w;
  assert.ok(Math.abs(assetAspect - 2.13) < 0.25,
    `globe aspect ${assetAspect.toFixed(2)} does not match the phone screen (~2.13); slice will crop it`);
  assert.ok(assetAspect < screenAspect + 0.35,
    `globe aspect ${assetAspect.toFixed(2)} is far taller than the screen's ${screenAspect.toFixed(2)}`);
  assert.ok(!/role="img"/.test(html.match(/<svg class="home-phone-globe"[\s\S]*?>/)[0]),
    'the inlined globe must stay aria-hidden, not a second image role');
});

/* ------------------------------------------------------------ crystal bubbles
   The bubble layer is decorative, which is exactly why it needs tests: nothing
   throws if it is deleted, mis-nested or made clickable. These assert the parts
   that would turn a decoration into a bug. */

test('the crystal bubble layer is decorative, not interactive', () => {
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');
  const field = markup.match(/<div class="fc-bubbles"[^>]*aria-hidden="true"[^>]*>([\s\S]*?)<\/div>\s*<\/div>/);
  assert.ok(field, 'the bubble field is missing or lost its aria-hidden');

  // aria-hidden on the wrapper is right, but it must not contain anything
  // focusable, or it becomes the worst case: unreachable by screen reader and
  // still in the tab order.
  assert.ok(!/<(button|a|input|select|textarea)\b/.test(field[1]),
    'the bubble layer contains a focusable element');

  const bubbles = [...field[1].matchAll(/class="fc-bubble ([^"]*)"/g)].map((m) => m[1]);
  assert.ok(bubbles.length >= 6, `expected at least 6 bubbles, found ${bubbles.length}`);
  for (const cls of bubbles) {
    assert.match(cls, /\bb[1-8]\b/, `a bubble has no position class: "${cls}"`);
  }
});

test('the sign-in card carries a bubble cluster above the heading', () => {
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');
  const cluster = markup.match(/<div class="fc-bubble-cluster"[^>]*>([\s\S]*?)<\/div>\s*<\/div>\s*<header class="auth-head">/);
  assert.ok(cluster, 'the bubble cluster above the auth heading is gone');
  assert.ok(!/<(button|a|input)\b/.test(cluster[1]), 'the cluster is interactive');
  const n = (cluster[1].match(/class="fc-bubble c\d/g) || []).length;
  assert.ok(n >= 4, `expected at least 4 cluster bubbles, found ${n}`);

  // The cluster must sit before the heading it decorates, not after the form.
  const cardStart = markup.indexOf('class="auth-card"');
  const headAt = markup.indexOf('id="auth-heading"');
  const clusterAt = markup.indexOf('fc-bubble-cluster');
  assert.ok(clusterAt > cardStart && clusterAt < headAt,
    'the cluster is outside the card, or below the heading');
});

test('every theme defines the bubble material', () => {
  // The layer is built from four gradient stops plus a specular, a rim and a
  // ring. A theme missing any of them inherits Midnight's glass on a light
  // ground, which reads as grey smudges rather than bubbles.
  const css = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');
  const needed = ['--bubble-core', '--bubble-mid', '--bubble-fill', '--bubble-edge',
    '--bubble-spec', '--bubble-rim', '--bubble-ring'];

  for (const m of css.matchAll(/^(:root|\[data-theme='([a-z-]+)'\])\s*\{([\s\S]*?)^\}/gm)) {
    const name = m[2] || 'midnight';
    for (const token of needed) {
      assert.ok(new RegExp(`${token}:`).test(m[3]), `${name} has no ${token}`);
    }
  }
});

test('the bubble rules do not hard-code a colour', () => {
  // Same rule the theme checker enforces, asserted here so a future edit to
  // the bubble block cannot quietly reintroduce a literal white.
  const css = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');
  const start = css.indexOf('/* ------------------------------ crystal bubbles */');
  const block = css.slice(start);
  // `mask-image` luminance is geometry, not palette: a mask has to be black to
  // hide and white to show, and neither is a colour choice. The theme checker
  // exempts exactly this, so this test must too.
  const palette = block.replace(/mask-image:[^;]+;/g, '');
  const bad = [...palette.matchAll(/(rgba\(255,\s*255,\s*255|#[0-9a-f]{3,8})/gi)];
  assert.equal(bad.length, 0,
    `the bubble block hard-codes ${bad.length} colour(s): ${bad.map((b) => b[0]).join(', ')}`);
});

test('the scanner respects reduced motion', () => {
  const css = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');
  // The bubbles themselves no longer animate — the motion is the scanner inside
  // them — so the guard has to name the scanner nodes, not the sphere.
  const guard = css.match(/@media \(prefers-reduced-motion: reduce\) \{\n  \.fc-bubbles-scene[^}]*\}[\s\S]*?\n\}/);
  assert.ok(guard, 'there is no reduced-motion guard around the bubble field');
  assert.match(guard[0], /\.fc-bubble > i,/, 'the scanner is not cancelled under reduced motion');
  assert.match(guard[0], /\.fc-bubble > i::before,/, 'the pulse is not cancelled under reduced motion');
});
