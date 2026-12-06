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

test('the hero phone has a real map in it, from an asset that exists', () => {
  // The hero is the screen that has to earn trust, and a decorative grid with
  // three dots on it is the kind of thing that quietly survives a redesign.
  // This pins that there is an actual coastline behind the pins, that it is
  // decorative to assistive tech (the chips carry the real labels), and that
  // the file it points at is really there.
  const markup = html.replace(/<!--[\s\S]*?-->/g, '');

  const phone = markup.match(/<div class="home-phone-screen">([\s\S]*?)<\/div>\s*<\/div>/);
  assert.ok(phone, 'the hero phone screen block is gone');

  const globe = phone[1].match(/<img[^>]*class="home-phone-globe"[^>]*>/);
  assert.ok(globe, 'the phone has no globe image — it is back to a bare grid');

  const src = globe[0].match(/src="([^"]+)"/)?.[1];
  assert.equal(src, '/world-globe.svg');
  assert.ok(fs.existsSync(path.join(ROOT, 'public', src)), `${src} is missing from public/`);

  assert.match(globe[0], /alt=""/, 'the globe is decorative; it must have an empty alt');
  assert.match(globe[0], /aria-hidden="true"/);

  // The pins are the interactive part and must stay above it.
  assert.ok(/home-phone-pin/.test(phone[1]), 'the pins are gone');

  const asset = fs.readFileSync(path.join(ROOT, 'public', src), 'utf8');
  assert.match(asset, /<path class="globe-land" d="M/, 'the globe asset has no land path');
  assert.ok(asset.length < 40_000, `globe asset is ${asset.length} bytes; keep it under 40 KB`);
  assert.match(asset, /var\(--globe-sea/, 'the ocean colour must come from the theme, not be baked in');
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
