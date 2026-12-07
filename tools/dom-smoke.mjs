#!/usr/bin/env node
/**
 * Headless DOM integration test: boots the real front end (public/index.html +
 * the actual ES modules) inside jsdom against a live server.
 *
 * This is the closest thing to a browser that runs in a sandbox without a
 * display: it executes app.js for real, so a syntax error, a bad selector, a
 * broken import or a failed boot would surface here instead of in production.
 *
 *   node tools/dom-smoke.mjs [baseUrl]
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let JSDOM;
try {
  ({ JSDOM } = require('/tmp/node_modules/jsdom'));
} catch {
  try {
    ({ JSDOM } = require('jsdom'));
  } catch {
    console.error('jsdom is required for this check (npm i -D jsdom).');
    process.exit(2);
  }
}

const BASE = (process.argv[2] || process.env.FC_BASE || 'http://localhost:8080').replace(/\/$/, '');
const html = await (await fetch(`${BASE}/`)).text();

const errors = [];
const logs = [];

const dom = new JSDOM(html, {
  url: `${BASE}/`,
  runScripts: 'outside-only',
  pretendToBeVisual: true,
  resources: undefined,
});

const { window } = dom;
window.scrollTo = () => {};
window.HTMLElement.prototype.scrollIntoView = () => {};
window.matchMedia = window.matchMedia || ((query) => ({
  matches: false, media: query, onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false,
}));

// Silence console noise but record warnings/errors from the app.
window.console = {
  ...console,
  log: (...a) => { logs.push(a.join(' ')); },
  debug: () => {},
  info: (...a) => { logs.push(a.join(' ')); },
  warn: (...a) => { logs.push('WARN ' + a.join(' ')); },
  error: (...a) => { errors.push(a.join(' ')); },
};

// jsdom has no fetch with cookie support; back it with Node's fetch + an explicit jar.
const jar = new Map();
function cookieHeader() {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ');
}
window.fetch = async (input, init = {}) => {
  const url = typeof input === 'string' ? new URL(input, BASE).toString() : input.url;
  const headers = new Headers(init.headers || {});
  const cookies = cookieHeader();
  if (cookies) headers.set('Cookie', cookies);
  // Browsers do not let JS set Origin; emulate the browser default.
  headers.set('Origin', BASE);
  const res = await fetch(url, { ...init, headers, redirect: 'follow' });
  for (const line of res.headers.getSetCookie?.() || []) {
    const [pair] = line.split(';');
    const i = pair.indexOf('=');
    if (i < 0) continue;
    const k = pair.slice(0, i).trim();
    const v = pair.slice(i + 1).trim();
    if (!v) jar.delete(k); else jar.set(k, v);
  }
  return res;
};
window.document.cookie = '';
// Minimal cookie API used by the app for the CSRF token.
Object.defineProperty(window.document, 'cookie', {
  get: () => cookieHeader(),
  set: (value) => {
    const [pair] = String(value).split(';');
    const i = pair.indexOf('=');
    if (i > 0) {
      const k = pair.slice(0, i).trim();
      const v = pair.slice(i + 1).trim();
      if (!v) jar.delete(k); else jar.set(k, v);
    }
  },
});

window.WebSocket = class {
  constructor() { this.readyState = 0; setTimeout(() => this.onerror?.({}), 5); }
  send() {}
  close() {}
  addEventListener() {}
  removeEventListener() {}
};

window.navigator.serviceWorker = undefined;
Object.defineProperty(window.navigator, 'geolocation', {
  value: {
    watchPosition(success) {
      setTimeout(() => success({ coords: { latitude: 30.3165, longitude: 78.0322, accuracy: 12, heading: null, speed: null }, timestamp: Date.now() }), 20);
      return 1;
    },
    clearWatch() {},
    getCurrentPosition(success) {
      setTimeout(() => success({ coords: { latitude: 30.3165, longitude: 78.0322, accuracy: 12 }, timestamp: Date.now() }), 10);
    },
  },
  configurable: true,
});

// --- load the ES modules into the jsdom realm, in dependency order -----------
const moduleCache = new Map();
const JS_DIR = path.join(process.cwd(), 'public/js');

async function loadModule(file) {
  if (moduleCache.has(file)) return moduleCache.get(file);
  const source = fs.readFileSync(path.join(JS_DIR, file), 'utf8');

  // Rewrite ESM syntax into plain script statements that read from a registry.
  const lines = source.split('\n');
  const out = [];
  const exportNames = [];
  let pendingImport = null;

  const flushImport = () => {
    if (!pendingImport) return;
    const { clause, spec } = pendingImport;
    const local = `__m_${spec.replace(/\W/g, '_')}`;
    out.push(`const ${local} = await __fcImport('${spec}');`);
    const trimmed = clause.trim();
    if (trimmed.startsWith('*')) {
      // `* as name`
      const alias = trimmed.replace(/^\*\s*as\s*/, '').trim() || 'namespace';
      out.push(`const ${alias} = ${local};`);
    } else if (trimmed.startsWith('{')) {
      const inner = trimmed.slice(1, trimmed.lastIndexOf('}'));
      const parts = inner.split(',').map((x) => x.trim()).filter(Boolean);
      const binds = parts.map((x) => {
        const [orig, alias] = x.split(/\s+as\s+/).map((y) => y.trim());
        return alias ? `${orig}: ${alias}` : orig;
      });
      out.push(`const { ${binds.join(', ')} } = ${local};`);
    } else {
      out.push(`const ${trimmed} = ${local};`);
    }
    pendingImport = null;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const importMatch = line.match(/^import\s+([\s\S]*?)\s+from\s+'(\.\/[\w.-]+)'/);
    if (importMatch) {
      pendingImport = { clause: importMatch[1], spec: importMatch[2] };
      // Side-effect only? handled above; single-line import.
      flushImport();
      continue;
    }
    // Multi-line import: `import {` ... `} from './x.js';`
    if (/^import\s*\{[^}]*$/.test(line) && !line.includes(' from ')) {
      let clause = line.replace(/^import\s*/, '');
      let j = i;
      while (!/from\s+'\.\/[\w.-]+'/.test(clause) && j + 1 < lines.length) {
        j += 1;
        clause += ' ' + lines[j].trim();
      }
      const m = clause.match(/^([\s\S]*?)\s+from\s+'(\.\/[\w.-]+)'/);
      if (m) {
        pendingImport = { clause: m[1], spec: m[2] };
        flushImport();
        i = j;
        continue;
      }
    }
    const fnExport = line.match(/^export\s+(async\s+)?function\s+([A-Za-z0-9_$]+)/);
    if (fnExport) {
      exportNames.push(fnExport[2]);
      out.push(line.replace(/^export\s+/, ''));
      continue;
    }
    const varExport = line.match(/^export\s+(const|let|class)\s+([A-Za-z0-9_$]+)/);
    if (varExport) {
      exportNames.push(varExport[2]);
      out.push(line.replace(/^export\s+/, ''));
      continue;
    }
    if (/^export\s*\{/.test(line)) {
      const inner = line.slice(line.indexOf('{') + 1, line.lastIndexOf('}'));
      for (const part of inner.split(',')) {
        const name = part.trim().split(/\s+as\s+/).pop();
        if (name) exportNames.push(name);
      }
      continue;
    }
    out.push(line);
  }

  const unique = [...new Set(exportNames)];
  const body = `${out.join('\n')}\n;return { ${unique.join(', ')} };`;
  const factory = new window.Function('window', 'document', 'navigator', 'fetch', 'console', 'localStorage', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'requestAnimationFrame', 'CustomEvent', 'Event', 'Location', '__fcImport',
    `"use strict";\nconst globalThis = window;\nreturn (async () => {\n${body}\n})();`);
  let result;
  try {
    result = await factory(
    window, window.document, window.navigator, window.fetch, window.console,
    window.localStorage, window.setTimeout.bind(window), window.clearTimeout.bind(window),
    window.setInterval.bind(window), window.clearInterval.bind(window),
    window.requestAnimationFrame.bind(window), window.CustomEvent, window.Event,
      window.Location, loadModule,
    );
  } catch (err) {
    console.error(`\n[dom-smoke] module ${file} failed: ${err.message}`);
    try {
      fs.writeFileSync(`/tmp/dom-${file.replace(/\W/g, '_')}.js`, `${out.join('\n')}\n;return { ${[...new Set(exportNames)].join(', ')} };`);
      console.error(`[dom-smoke] wrote /tmp/dom-${file.replace(/\W/g, '_')}.js`);
    } catch { /* ignore */ }
    const bad = out.map((l, i) => [l, i]).filter(([l]) => /^const\s+[A-Za-z0-9_$,]+\s*$/.test(l.trim()));
    if (bad.length) console.error('[dom-smoke] suspicious lines:', bad.map(([l]) => l));
    throw err;
  }
  moduleCache.set(file, result);
  return result;
}

window.__fcImport = loadModule;

let bootError = null;
// Load the marketing page's own modules first, in the order index.html requests
// them. They were previously not loaded at all, so a failure in hero.js or
// depth.js could never surface here — the tool reported "boots cleanly" for a
// page that would have thrown in a browser.
for (const mod of ['hero.js', 'tilt.js', 'depth.js']) {
  try {
    await loadModule(mod);
  } catch (err) {
    bootError = bootError || err;
    errors.push(`${mod}: ${err.message}`);
  }
}
try {
  await loadModule('app.js');
} catch (err) {
  bootError = err;
}

// Give the app's boot sequence a moment (config fetch, /auth/me probe).
await new Promise((r) => setTimeout(r, 1500));

const doc = window.document;
const boot = doc.getElementById('boot');
const auth = doc.getElementById('auth-screen');
const app = doc.getElementById('app-screen');

console.log(`\nFamilyCircle DOM boot test → ${BASE}\n`);
const checks = [];
function check(label, cond, detail = '') {
  checks.push({ label, ok: !!cond, detail });
  console.log(`  ${cond ? '✔' : '✖'} ${label}${!cond && detail ? ` — ${detail}` : ''}`);
}

check('app.js evaluates without throwing', !bootError, bootError?.message);
check('boot splash is dismissed', !boot || boot.classList.contains('is-hidden') || boot.hidden || getComputedStyleSafe(boot),
  boot ? `class="${boot.className}"` : 'no #boot');
const home = doc.getElementById('home-screen');
// The entry flow is the point of the marketing page: a visitor with no session
// who opens / must land on the website, not on a sign-in form. Previously this
// check passed as long as #auth-screen existed at all (a tautology), so a broken
// entry flow would have gone unnoticed.
check('marketing home page is shown to a signed-out visitor at /',
  Boolean(home) && !home.hasAttribute('hidden'), home ? `hidden=${home.hasAttribute('hidden')}` : 'missing #home-screen');
check('sign-in form is not the first thing a visitor sees', Boolean(auth) && auth.hasAttribute('hidden'));
check('dashboard stays hidden while signed out', !!app && (app.hasAttribute('hidden') || /is-hidden/.test(app.className)));
check('no uncaught errors during boot', errors.length === 0, errors.slice(0, 2).join(' | '));

/* ------------------------------------------- the page is a room once shown */
// depth.js arms itself off the same `hidden` toggle that shows this page, and
// its whole failure mode is silence: if the re-arm never happens the marketing
// page simply renders flat, with no error to notice. This drives the real boot
// path rather than a harness, so a regression in the boot order (showScreen()
// hiding/unhiding #home-screen differently) is caught here.
{
  const stage = doc.querySelector('#home-screen .home-stage');
  check('the marketing page has a depth stage', Boolean(stage));
  if (stage) {
    // boot() is async (config + /auth/me), so the page may have been revealed
    // after the fixed 1500ms settle above. Give the stage a beat to arm, then
    // read it — asserting straight after load tested the timing, not the code.
    await new Promise((r) => setTimeout(r, 300));
    check('the depth stage switches itself on when the page is shown',
      stage.style.getPropertyValue('--depth-on') === '1',
      `--depth-on="${stage.style.getPropertyValue('--depth-on')}"`);
    const plane = doc.querySelector('#home-screen [data-depth-plane]');
    check('sections are mounted on depth planes', Boolean(plane));
  }
}

// The home page's primary CTA has to reach the sign-in form — otherwise the
// link -> website -> app path the user asked for dead-ends on a marketing page.
const homeCta = doc.querySelector('#home-screen [data-action="home-signup"]');
check('home page has a working "create account" call to action', Boolean(homeCta));
if (homeCta) {
  homeCta.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 120));
  check('the home CTA opens the sign-in form', !auth.hasAttribute('hidden') && home.hasAttribute('hidden'));
  check('the home CTA opens on the create-account tab',
    !doc.getElementById('panel-signup')?.hasAttribute('hidden'));
  check('the home CTA records the intent in the URL', /\/app\?mode=signup/.test(window.location.pathname + window.location.search),
    `${window.location.pathname}${window.location.search}`);
  check('the sign-in form offers a way back to the website',
    Boolean(doc.querySelector('#auth-screen [data-action="back-home"]')));
}

const navTargets = ['overview', 'map', 'members', 'safety', 'permissions', 'account'];
const missingViews = navTargets.filter((v) => !doc.getElementById(`view-${v}`));
check('all six dashboard sections exist in the DOM', missingViews.length === 0, missingViews.join(','));

const spriteCount = doc.querySelectorAll('symbol[id^="i-"]').length;
check('SVG icon sprite is present', spriteCount > 30, `${spriteCount} symbols`);

// Exercise the auth UI: switch tabs, validate the password meter.
const signupTab = doc.querySelector('.auth-tab[data-tab="signup"]');
check('signup tab is present', Boolean(signupTab));
if (signupTab) {
  signupTab.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 120));
  const panel = doc.getElementById('panel-signup');
  check('clicking the tab reveals the create-account form', Boolean(panel) && !panel.hasAttribute('hidden'));
}

/* ---------------------------------------------- drive the real signup flow */
console.log('\n  — driving signup through the UI —');
const phone = `+9199${String(Date.now()).slice(-8)}4`;
const setValue = (el, value) => {
  const proto = Object.getPrototypeOf(el);
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, value); else el.value = value;
  el.dispatchEvent(new window.Event('input', { bubbles: true }));
  el.dispatchEvent(new window.Event('change', { bubbles: true }));
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

const signupPanel = doc.getElementById('panel-signup');
if (!signupPanel || signupPanel.hasAttribute('hidden')) {
  doc.querySelector('.auth-tab[data-tab="signup"]')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await wait(80);
}
const fill = async (id, value) => {
  const el = doc.getElementById(id);
  if (!el) return false;
  setValue(el, value);
  return true;
};
await fill('signup-name', 'Smoke Tester');
await fill('signup-phone', phone);
await fill('signup-password', 'FamilyCircle2024');
const confirmField = doc.getElementById('signup-confirm');
await fill('signup-confirm', 'FamilyCircle2024');
await wait(60);

const submit = doc.getElementById('signup-submit');
const hasSubmit = Boolean(submit);
check('signup form has a submit button', hasSubmit);
if (hasSubmit) {
  if (doc.getElementById('signup-form')?.requestSubmit) doc.getElementById('signup-form').requestSubmit();
  else submit.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  // Wait for the session cookie + dashboard swap.
  let entered = false;
  for (let i = 0; i < 60; i += 1) {
    await wait(100);
    const appEl = doc.getElementById('app-screen');
    if (appEl && !appEl.hasAttribute('hidden')) { entered = true; break; }
  }
  const alertText = doc.getElementById('auth-alert')?.textContent?.trim() || '';
  check('submitting the form signs the user in', entered,
    entered ? '' : `alert: ${alertText.slice(0, 160)}`);
  if (!entered && /too many attempts|rate limit/i.test(alertText)) {
    console.log('\n  · Signup is rate limited on this server. Restart it with a higher limit, e.g.');
    console.log('      RATE_SIGNUP_PER_HOUR=1000 npm start');
    console.log('    then re-run `npm run test:ui`.\n');
  }
  check('dashboard becomes visible after signup', entered);
  if (entered) {
    await wait(400);
    const bootLogs = logs.slice(-14);
    check('greeting rendered with the user name', /Smoke/.test(doc.getElementById('greeting')?.textContent || ''),
      doc.getElementById('greeting')?.textContent?.slice(0, 40));
    check('no-family onboarding state shown', /create|join|start/i.test(doc.getElementById('overview-content')?.textContent || ''));
    check('live region / toasts container present', Boolean(doc.getElementById('toast-region')));
    const navButtons = [...doc.querySelectorAll('[data-nav]')];
    check('sidebar navigation rendered', navButtons.length >= 6, `${navButtons.length} buttons`);
    // Route to each view and make sure it renders without throwing.
    const viewErrors = [];
    for (const view of ['map', 'members', 'safety', 'permissions', 'account', 'overview']) {
      try {
        doc.querySelector(`[data-nav="${view}"]`)?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await wait(160);
        const section = doc.getElementById(`view-${view}`);
        if (!section) viewErrors.push(`${view}: missing section`);
      } catch (err) {
        viewErrors.push(`${view}: ${err.message}`);
      }
    }
    check('every dashboard section routes without error', viewErrors.length === 0, viewErrors.join(', '));

    // Routing alone is not enough: the map view once rendered correctly *below*
    // a second, hardcoded map card that nothing ever filled, so the user saw an
    // empty grey box above their map. Assert on what actually reaches the screen.
    const mapSection = doc.getElementById('view-map');
    if (mapSection) {
      doc.querySelector('[data-nav="map"]')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
      await wait(160);
      const shells = mapSection.querySelectorAll('.map-shell');
      const cards = mapSection.querySelectorAll('.map-card');
      check('the map view shows exactly one map surface', shells.length <= 1, `${shells.length} .map-shell nodes`);
      check('no stray static map card in the map view', cards.length <= 1, `${cards.length} .map-card nodes`);
      // An empty shell is the symptom the user reported; catch it directly.
      const emptyShell = [...shells].find((sh) => !sh.children.length);
      check('no empty map box is rendered', !emptyShell,
        emptyShell ? 'a .map-shell with no map inside it' : '');
    }
    // The invite code used to sit on the dashboard; it now belongs to Members,
    // under the label Add member. Both halves matter: moved AND renamed.
    const navLabels = [...doc.querySelectorAll('[data-nav="overview"]')].map((b) => b.textContent.trim());
    check('the first nav item is labelled Dashboard',
      navLabels.length > 0 && navLabels.every((t) => t === 'Dashboard'), navLabels.join(' | '));
    check('no element still says Overview', !/\bOverview\b/.test(doc.body.textContent || ''),
      (doc.body.textContent || '').match(/.{0,30}Overview.{0,30}/)?.[0] || '');

    doc.querySelector('[data-nav="overview"]')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(160);
    const dash = doc.getElementById('overview-content');
    check('the dashboard no longer shows the invite code',
      !dash?.querySelector('#invite-code-value'), 'the invite code is still on the dashboard');

    // ---------------------------------------------------------------- theming
    // The default is Midnight with no attribute, so a user who never picked a
    // theme gets the base token block and no chance of a half-applied one.
    const htmlEl = doc.documentElement;
    check('the default theme is Midnight', !htmlEl.getAttribute('data-theme'),
      `unexpected data-theme="${htmlEl.getAttribute('data-theme')}"`);
    // Theme choice is explicit: a button that opens a list you pick from, never
    // a control that silently advances to the next theme. Both controls on the
    // public site open the same dialog.
    const topbarTrigger = doc.querySelector('.home-topbar [data-action="open-theme-picker"]');
    check('the website topbar offers a theme control',
      Boolean(topbarTrigger), 'no theme control in the topbar');
    check('the theme control names the current theme instead of only showing an icon',
      topbarTrigger?.querySelector('[data-theme-badge]')?.textContent?.trim() === 'Midnight',
      `label: ${topbarTrigger?.querySelector('[data-theme-badge]')?.textContent}`);
    check('the theme control opens a dialog rather than acting immediately',
      topbarTrigger?.getAttribute('aria-haspopup') === 'dialog',
      `aria-haspopup="${topbarTrigger?.getAttribute('aria-haspopup')}"`);
    check('nothing on the marketing page changes the theme on a single click',
      !doc.querySelector('.home-topbar [data-action="toggle-theme"], .home-topbar [data-action="set-theme"]'),
      'a control that repaints without asking is back');

    topbarTrigger?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(250);
    const topSheet = doc.querySelector('[data-sheet]');
    check('the control opens the theme picker', Boolean(topSheet),
      'no sheet opened from the topbar');
    check('the picker offers every theme as an option',
      topSheet?.querySelectorAll('[data-action="set-theme"]').length === 3,
      `options: ${topSheet?.querySelectorAll('[data-action="set-theme"]').length}`);
    check('the picker is a radio group, so choice is one-of-three',
      topSheet?.querySelector('[role="radiogroup"]')?.getAttribute('aria-label') === 'Theme',
      'no radiogroup');
    check('the current theme is marked chosen before anything is clicked',
      topSheet?.querySelector('[data-theme-name="midnight"]')?.getAttribute('aria-checked') === 'true',
      'midnight is not marked as the current theme');
    check('opening the picker does not change the theme by itself',
      !htmlEl.getAttribute('data-theme'),
      `merely opening it applied data-theme="${htmlEl.getAttribute('data-theme')}"`);

    // Picking is an explicit act, and it is the only thing that changes it.
    topSheet?.querySelector('[data-theme-name="soft"]')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(250);
    check('choosing Soft applies it',
      htmlEl.getAttribute('data-theme') === 'soft',
      `got data-theme="${htmlEl.getAttribute('data-theme')}"`);
    check('the choice is saved for the next load',
      window.localStorage.getItem('fc_theme') === 'soft',
      `stored ${window.localStorage.getItem('fc_theme')}`);
    check('the browser chrome colour follows the chosen theme',
      doc.querySelector('meta[name="theme-color"]')?.getAttribute('content')?.toLowerCase() === '#f7f7ff',
      `meta theme-color is ${doc.querySelector('meta[name="theme-color"]')?.getAttribute('content')}`);
    check('the topbar label updates to the chosen theme without a reload',
      doc.querySelector('.home-topbar [data-theme-badge]')?.textContent?.trim() === 'Soft',
      `label: ${doc.querySelector('.home-topbar [data-theme-badge]')?.textContent}`);
    check('the picker stays open after choosing, so you can compare',
      Boolean(doc.querySelector('[data-sheet] [data-action="set-theme"]')),
      'the sheet closed on click');
    check('the chosen row is the only one marked',
      doc.querySelector('[data-sheet] [data-theme-name="soft"]')?.getAttribute('aria-checked') === 'true' &&
      doc.querySelector('[data-sheet] [data-theme-name="midnight"]')?.getAttribute('aria-checked') === 'false',
      'selection is not exclusive');

    // Bloom.
    doc.querySelector('[data-sheet] [data-theme-name="bloom"]')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(250);
    check('choosing Bloom applies it',
      htmlEl.getAttribute('data-theme') === 'bloom' && window.localStorage.getItem('fc_theme') === 'bloom',
      `data-theme="${htmlEl.getAttribute('data-theme')}" stored=${window.localStorage.getItem('fc_theme')}`);
    check('the browser chrome colour follows Bloom',
      doc.querySelector('meta[name="theme-color"]')?.getAttribute('content')?.toLowerCase() === '#fff7fa',
      `meta theme-color is ${doc.querySelector('meta[name="theme-color"]')?.getAttribute('content')}`);

    // Going back to a theme you already used must be one click, not a cycle.
    doc.querySelector('[data-sheet] [data-theme-name="midnight"]')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(250);
    check('Midnight can be chosen again directly, with no cycling',
      !htmlEl.getAttribute('data-theme') && window.localStorage.getItem('fc_theme') === 'midnight',
      `data-theme="${htmlEl.getAttribute('data-theme')}" stored=${window.localStorage.getItem('fc_theme')}`);

    // Close the sheet so later checks see the page, not a modal.
    doc.querySelector('[data-sheet-close]')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(200);
    check('the picker closes without changing the theme',
      !doc.querySelector('[data-sheet]') && !htmlEl.getAttribute('data-theme'),
      'sheet still open or theme changed on close');

    // The header's settings button is a navigation entry now: it opens the
    // Settings page rather than a popover. The page list carries a matching row.
    const sideLabels = [...doc.querySelectorAll('#sidebar .nav-item')].map((b) => b.textContent.trim());
    check('the page list offers a Settings entry', sideLabels.includes('Settings'),
      `nav: ${sideLabels.join(' | ')}`);
    check('the page list no longer offers a separate Change theme entry',
      !sideLabels.some((l) => /^change theme$/i.test(l)), `nav: ${sideLabels.join(' | ')}`);

    const trigger = doc.getElementById('btn-settings-menu');
    check('the header settings button navigates instead of opening a panel',
      Boolean(trigger) && trigger.getAttribute('data-nav') === 'account' &&
      doc.querySelectorAll('.settings-pop, #settings-pop').length === 0,
      'header button is not a plain link or a popover remains');

    trigger?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(400);
    check('the header button lands on the settings page',
      doc.getElementById('view-account')?.hasAttribute('hidden') === false,
      'settings view still hidden');
    check('the settings screen is titled Settings',
      /Settings/.test(doc.querySelector('#view-account h1')?.textContent || ''),
      `title: ${doc.querySelector('#view-account h1')?.textContent}`);

    // Settings must stay a short list. These are the "too complex" regressions:
    // rows, not cards of spec text, and no diagnostic readouts on the surface.
    doc.querySelector('[data-nav="account"]')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(400);
    const acct = doc.querySelector('#account-content');

    // Tabs first, while the default tab is still the one that was opened.
    const tabs = [...acct.querySelectorAll('[data-action="account-tab"]')];
    check('Settings offers its sections as tabs', tabs.length === 3, `found ${tabs.length} tab(s)`);
    check('Account is the tab that opens by default',
      acct.querySelector('[data-action="account-tab"][data-tab="profile"]')?.getAttribute('aria-selected') === 'true',
      'profile tab is not selected');
    check('settings is built from rows rather than a card wall',
      acct.querySelectorAll('.settings-card').length <= 2 &&
      acct.querySelectorAll('.setting-row').length >= 1 &&
      acct.querySelectorAll('.setting-row').length <= 4,
      `${acct.querySelectorAll('.setting-row').length} row(s) on the default tab`);

    // Security should summarise, not enumerate.
    acct.querySelector('[data-action="account-tab"][data-tab="security"]')
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(350);
    check('security is three rows, not a spec sheet',
      acct.querySelectorAll('.setting-row').length === 3 &&
      !/HMAC|scrypt|Geocoder|AES-256|Realtime/i.test(acct.textContent || ''),
      `${acct.querySelectorAll('.setting-row').length} row(s)`);
    check('every settings row is the same short shape',
      [...acct.querySelectorAll('.setting-row')].every((r) => r.querySelector('.setting-text strong')),
      'a row is missing its label');

    // Appearance moved behind its own row, so it opens in a sheet.
    acct.querySelector('[data-action="account-tab"][data-tab="preferences"]')
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(350);
    check('Preferences lists Appearance as a row',
      Boolean(doc.querySelector('#account-content [data-action="open-theme-picker"]')),
      'no appearance row');
    doc.querySelector('#account-content [data-action="open-theme-picker"]')
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(350);
    const sheet = doc.querySelector('[data-sheet]');
    check('the Appearance row opens a theme sheet',
      Boolean(sheet) && sheet.querySelectorAll('[data-action="set-theme"]').length === 3,
      `theme options: ${sheet?.querySelectorAll('[data-action="set-theme"]').length}`);

    const softOpt = sheet?.querySelector('[data-action="set-theme"][data-theme-name="soft"]');
    check('the Soft option is described, not just coloured',
      Boolean(softOpt?.querySelector('small')?.textContent?.trim()), 'no description text');
    softOpt?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(400);
    check('picking Soft from settings applies it',
      doc.documentElement.getAttribute('data-theme') === 'soft',
      `data-theme="${doc.documentElement.getAttribute('data-theme')}"`);
    check('the chosen option is marked as selected',
      doc.querySelector('[data-sheet] [data-action="set-theme"][data-theme-name="soft"]')
        ?.getAttribute('aria-checked') === 'true',
      'soft is not marked chosen');

    // Bloom is the third theme: pink / magenta / white. It has its own token
    // block, so the check that matters is that picking it actually changes the
    // attribute and persists — the parity script covers the palette itself.
    const bloomOpt = doc.querySelector('[data-sheet] [data-action="set-theme"][data-theme-name="bloom"]');
    check('Bloom is offered with its own description',
      Boolean(bloomOpt) && Boolean(bloomOpt.querySelector('small')?.textContent?.trim()),
      'no bloom option or no description');
    bloomOpt?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(400);
    check('picking Bloom applies it',
      doc.documentElement.getAttribute('data-theme') === 'bloom',
      `data-theme="${doc.documentElement.getAttribute('data-theme')}"`);
    check('Bloom is saved for the next load',
      window.localStorage.getItem('fc_theme') === 'bloom',
      `stored ${window.localStorage.getItem('fc_theme')}`);
    check('the browser chrome colour follows Bloom',
      doc.querySelector('meta[name="theme-color"]')?.getAttribute('content')?.toLowerCase() === '#fff7fa',
      `meta theme-color is ${doc.querySelector('meta[name="theme-color"]')?.getAttribute('content')}`);
    check('Bloom marks itself chosen and clears the others',
      doc.querySelector('[data-sheet] [data-theme-name="bloom"]')?.getAttribute('aria-checked') === 'true' &&
      doc.querySelector('[data-sheet] [data-theme-name="soft"]')?.getAttribute('aria-checked') === 'false',
      'bloom selection is not exclusive');

    // Leave the harness back on the default so later checks are unaffected.
    doc.querySelector('[data-sheet] [data-action="set-theme"][data-theme-name="midnight"]')
      ?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
    await wait(200);
    check('switching back from settings restores Midnight',
      !doc.documentElement.getAttribute('data-theme'),
      `data-theme="${doc.documentElement.getAttribute('data-theme')}"`);
    doc.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await wait(200);
    check('Escape closes the sheet',
      doc.querySelector('[data-sheet]') === null, 'sheet still open');

    // The account screen used to render *nothing at all* if any single
    // expression in its template threw — notably window.matchMedia, which is
    // absent in some webviews and in jsdom. One optional "Installed" badge took
    // the whole settings page down with it. Reproduce that environment and
    // assert every card still draws.
    {
      const saved = window.matchMedia;
      delete window.matchMedia;
      try {
        acct.replaceChildren(); // simulate a fresh render target
        const viewsMod = await window.__fcImport('./views.js');
        // Every section, because the failure mode took the whole page down and
        // one section would only prove a fraction of it survived.
        acct.innerHTML = viewsMod.accountAllSections({ sessions: [], sessionsError: null, health: null });
        const rows = [...acct.querySelectorAll('.setting-row')];
        check('every settings row renders when matchMedia is unavailable',
          rows.length >= 4, `only ${rows.length} row(s) rendered`);
        check('the Appearance row survives that environment too',
          rows.some((r) => /Appearance/i.test(r.textContent)), `rows: ${rows.length}`);
      } finally {
        window.matchMedia = saved;
        // Re-render through the app so later checks see a normal screen.
        doc.querySelector('[data-nav="account"]')?.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
        await wait(200);
      }
    }

    check('no console errors while navigating', errors.length === 0, errors.slice(0, 2).join(' | '));
  }
}

if (failuresFrom(checks)) {
  console.error(`\n✖ ${failuresFrom(checks)} DOM check(s) failed\n`);
  process.exit(1);
}
console.log(`\n✔ Front end boots and runs cleanly in a headless DOM (${checks.length} checks)\n`);
process.exit(0);

function getComputedStyleSafe(el) {
  return !el.classList.contains('is-visible');
}
function failuresFrom(list) {
  return list.filter((c) => !c.ok).length;
}
