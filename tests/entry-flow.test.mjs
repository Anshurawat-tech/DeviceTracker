/**
 * Entry flow: link -> website -> (CTA) -> sign in -> app.
 *
 * resolveEntryRoute() is a pure function in public/js/app.js, but app.js calls
 * boot() at import time and needs a DOM. Rather than pull a browser into this
 * test, the function is read out of the source and evaluated on its own — the
 * same trick the static checks use to inspect front-end code without booting it.
 * The real end-to-end path is covered separately by tools/dom-smoke.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');

// Pull `export function resolveEntryRoute(...) { ... }` out of the module and
// build a callable from it.
const start = source.indexOf('export function resolveEntryRoute');
assert.ok(start > -1, 'resolveEntryRoute is gone from app.js');
// Skip the parameter list first: its destructuring braces are not the body.
const paramsStart = source.indexOf('(', start);
let i = paramsStart;
let parens = 0;
for (; i < source.length; i += 1) {
  if (source[i] === '(') parens += 1;
  else if (source[i] === ')') {
    parens -= 1;
    if (parens === 0) break;
  }
}
let depth = 0;
let end = source.indexOf('{', i);
for (i = end; i < source.length; i += 1) {
  if (source[i] === '{') depth += 1;
  else if (source[i] === '}') {
    depth -= 1;
    if (depth === 0) { end = i + 1; break; }
  }
}
const body = source.slice(start, end).replace(/^export\s+/, '');
// eslint-disable-next-line no-new-func
const resolveEntryRoute = new Function(`${body}; return resolveEntryRoute;`)();

test('a signed-in visitor goes straight to the dashboard from any URL', () => {
  for (const url of ['/', '/app', '/app?mode=signup', '/some/deep/route']) {
    const [pathname, search = ''] = url.split('?');
    const route = resolveEntryRoute({ signedIn: true, pathname, search: search && `?${search}` });
    assert.equal(route.screen, 'app', `${url} should open the dashboard`);
  }
});

test('a signed-out visitor at / lands on the website, not the sign-in form', () => {
  // This is the behaviour the home page exists for: the link opens the website first.
  const route = resolveEntryRoute({ signedIn: false, pathname: '/' });
  assert.equal(route.screen, 'home');
});

test('a signed-out visitor at /app gets the sign-in form', () => {
  // A shared /app link must not bounce someone back onto a pitch they have read.
  for (const pathname of ['/app', '/app/']) {
    assert.equal(resolveEntryRoute({ signedIn: false, pathname }).screen, 'auth');
  }
});

test('home page calls to action open the requested tab', () => {
  assert.deepEqual(
    resolveEntryRoute({ signedIn: false, pathname: '/app', search: '?mode=signup' }),
    { screen: 'auth', mode: 'signup' },
  );
  assert.deepEqual(
    resolveEntryRoute({ signedIn: false, pathname: '/app', search: '?mode=login' }),
    { screen: 'auth', mode: 'login' },
  );
});

test('an unknown mode falls back to sign in rather than an empty form', () => {
  const route = resolveEntryRoute({ signedIn: false, pathname: '/', search: '?mode=../etc/passwd' });
  assert.equal(route.screen, 'auth');
  assert.equal(route.mode, 'login');
});

test('deep links that are not /app still show the website', () => {
  // Only /app is an app route. Anything else is a marketing URL (or a stale link)
  // and showing the website is the honest response.
  assert.equal(resolveEntryRoute({ signedIn: false, pathname: '/pricing' }).screen, 'home');
});

test('showing the website canonicalises the URL without dropping ?view=', () => {
  // The PWA shortcut /app?view=map is opened by signed-out visitors too. If
  // showHome() replaced the whole URL with '/', someone whose session had
  // expired would lose the section they clicked and land on the overview after
  // signing in.
  const at = source.indexOf('function showHome()');
  assert.ok(at > -1, 'showHome is gone');
  const body = source.slice(at, source.indexOf('\n}\n', at));
  assert.match(body, /url\.searchParams\.delete\('mode'\)/, 'mode is not cleared from the URL');
  assert.match(body, /url\.pathname = '\/'/, 'the home URL is not canonical');
  assert.doesNotMatch(body, /replaceState\(\{\}, '', '\/'\)/, 'a bare "/" throws away ?view=');
});

test('the marketing page offers a route into the app from several places', () => {
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
  const signupCtas = (html.match(/data-action="home-signup"/g) || []).length;
  const signinCtas = (html.match(/data-action="home-signin"/g) || []).length;
  assert.ok(signupCtas >= 2, `expected the create-account CTA in the hero and the closing band, found ${signupCtas}`);
  assert.ok(signinCtas >= 2, `expected a sign-in route in the top bar and the closing band, found ${signinCtas}`);

  // Every CTA must be a real handler, or the page is a dead end.
  assert.match(source, /case 'home-signup':/, 'no handler for home-signup');
  assert.match(source, /case 'home-signin':/, 'no handler for home-signin');
  assert.match(source, /case 'back-home':/, 'the sign-in form lost its way back to the website');
});

test('the home page explains consent and never promises to find a stranger', () => {
  // A standing requirement: the reference site's "locate any number" pitch must
  // not creep in. This app only shares location between approved members.
  const home = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8')
    .split('id="home-screen"')[1]
    .split('auth screen')[0];
  assert.match(home, /host approves/i, 'the home page no longer says the host approves members');
  assert.doesNotMatch(home, /locate any|track (any|someone)|find anyone/i, 'home page implies tracking without consent');
  assert.doesNotMatch(home, /free trial|start trial|\$\d/i, 'home page promises a paid feature that does not exist');
});
