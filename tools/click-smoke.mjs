/**
 * ============================================================================
 *  click-smoke.mjs — prove the marketing page can actually be clicked
 * ============================================================================
 *
 * WHY THIS EXISTS
 *
 * The hero's two CTAs — "Create your family circle" and "I already have an
 * account" — shipped broken, and nothing in this repo noticed. The unit suite
 * asserted that the buttons existed and that `data-action="home-signup"` had a
 * handler. Both were true the entire time. The buttons were never *hit*.
 *
 * The bug lived entirely in 3D geometry and could only be seen by putting a
 * real event into a real browser:
 *
 *   · negative translateZ inside preserve-3d            -> hit-test desync
 *   · preserve-3d on the band, where nothing was sorted -> hit-test desync
 *   · .hgo-plane { pointer-events: none }               -> plane 3 dead
 *   · rotateX on the hero around a preserve-3d scene    -> member cards dead
 *
 * Measured before the fix: 0 of 25 sample points inside the primary hero
 * button hit that button. `document.elementsFromPoint` listed the button while
 * `document.elementFromPoint` returned <main>, which is the signature of input
 * and paint disagreeing about where an element is.
 *
 * WHAT IT CHECKS
 *
 * For every reachable control on the home page, at several scroll offsets and
 * two viewports: scroll it to the middle of the screen, then confirm that the
 * element at its own centre is the control (or inside it). It also clicks the
 * primary CTA for real and asserts the app navigates to the signup tab — a
 * hit-test can pass while a handler is still wrong, and this is the exact
 * journey the user reported.
 *
 * USAGE
 *
 *   node tools/click-smoke.mjs [base-url]
 *
 * Requires a browser. Set CHROME_PATH to a Chromium/Chrome binary, or install
 * `puppeteer-core` and let it find one. Exit code 1 on any dead control.
 */

import { existsSync } from 'node:fs';

const base = (process.argv[2] || 'http://127.0.0.1:3000').replace(/\/$/, '');

const candidates = [
  process.env.CHROME_PATH,
  '/tmp/chromium',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
].filter(Boolean);

const executablePath = candidates.find((p) => existsSync(p));
if (!executablePath) {
  console.error('No Chromium found. Set CHROME_PATH to a Chrome/Chromium binary.');
  process.exit(1);
}

let puppeteer;
try {
  ({ default: puppeteer } = await import('puppeteer-core'));
} catch {
  console.error('puppeteer-core is not installed. `npm i -D puppeteer-core` to run this check.');
  process.exit(1);
}

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, isMobile: true, hasTouch: true },
];

/** Every control a person could plausibly aim at on the marketing page. */
const CONTROL_SELECTOR = '#home-screen button, #home-screen [data-action], #home-screen a[href]';

const browser = await puppeteer.launch({
  executablePath,
  headless: true,
  args: [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--no-zygote',
    '--single-process',
    '--disable-setuid-sandbox',
  ],
});

let failures = 0;
let checks = 0;
const fail = (msg) => { failures += 1; console.log(`  \u2718 ${msg}`); };
const pass = (msg) => { checks += 1; console.log(`  \u2714 ${msg}`); };

for (const vp of VIEWPORTS) {
  console.log(`\n${vp.name} (${vp.width}x${vp.height})`);

  const page = await browser.newPage();
  await page.setCacheEnabled(false);
  await page.setViewport(vp);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));

  await page.goto(`${base}/`, { waitUntil: 'networkidle2', timeout: 30000 });
  await page.addStyleTag({ content: 'html,body,.home{scroll-behavior:auto!important}' });
  await new Promise((r) => setTimeout(r, 1200));

  // ---- 1. hit-test every control at every scroll offset --------------------

  // The sticky bar is taller on a phone (the brand, the theme control and the
  // CTA all share one 390px row), so measure it rather than assuming 64px. Any
  // control whose centre falls inside it is legitimately covered — the page is
  // simply scrolled such that the bar is on top of it — and must not be counted
  // as a dead button.
  const headerH = await page.evaluate(() => {
    const bar = document.querySelector('.home-topbar');
    return bar ? Math.ceil(bar.getBoundingClientRect().height) : 64;
  });

  // Use the VISUAL viewport for everything that asks "can a person see it".
  //
  // Under mobile emulation Chromium reports a layout viewport (visibleHeight)
  // that is taller than the physical screen — measured 1241 against a real 844,
  // with visualViewport.offsetTop sitting at 397. Measuring against that taller
  // number makes a control look reachable when it is actually below the fold,
  // and the failure reads as "the button is dead" when the truth is "the test
  // aimed at a pixel that is not on this screen".
  const liveH = await page.evaluate(
    () => Math.round((window.visualViewport && window.visualViewport.height) || document.documentElement.clientHeight),
  );
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  const seen = new Map();

  for (let y = 0; y < height; y += 400) {
    await page.evaluate((yy) => window.scrollTo({ top: yy, behavior: 'instant' }), y);
    await new Promise((r) => setTimeout(r, 350));

    // Do not run past the end of the document; an offset beyond the maximum
    // scroll just parks at the bottom and re-tests the footer under the bar.
    const maxY = await page.evaluate((h) => document.documentElement.scrollHeight - h, liveH);
    if (y > maxY + 1) break;

    const found = await page.evaluate((sel, barH, liveH) => {
      const out = [];
      for (const el of document.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        if (r.width < 6 || r.height < 6) continue;
        // Ignore the sticky header strip and anything clipped by the viewport;
        // a control you can only half see is not a fair hit test.
        if (r.top < barH + 4 || r.bottom > liveH - 2) continue;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const top = document.elementFromPoint(cx, cy);
        out.push({
          label: (el.textContent || el.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ').slice(0, 34),
          ok: Boolean(top) && (top === el || el.contains(top)),
          got: top ? `${top.tagName}.${String(top.className).slice(0, 28)}` : 'null',
          y: Math.round(scrollY),
        });
      }
      return out;
    }, CONTROL_SELECTOR, headerH, liveH);

    for (const f of found) {
      const key = `${f.label}`;
      if (!seen.has(key) || !f.ok) seen.set(key, f);
    }
  }

  for (const [, f] of seen) {
    if (f.ok) pass(`${f.label || '(icon button)'} is hittable`);
    else fail(`${f.label || '(icon button)'} is NOT hittable at y=${f.y} — the click lands on ${f.got}`);
  }

  // ---- 2. click the primary CTA for real ----------------------------------
  await page.goto(`${base}/`, { waitUntil: 'networkidle2', timeout: 30000 });
  await page.addStyleTag({ content: 'html,body,.home{scroll-behavior:auto!important}' });
  await new Promise((r) => setTimeout(r, 1100));

  const acted = async (selector, expectMode) => {
    // Scroll so the control sits in the middle of the *visible* area, then
    // re-measure. scrollIntoView({block:'center'}) can leave a tall control's
    // centre behind the sticky bar on a short viewport, which is not a bug in
    // the page — it is the harness aiming at the wrong pixel.
    const box = await page.evaluate((s) => {
      const el = document.querySelector(s);
      if (!el) return null;
      const bar = document.querySelector('.home-topbar');
      const barH = bar ? bar.getBoundingClientRect().height : 64;
      // visualViewport.height is the part of the page a person can actually see;
      // documentElement.clientHeight is the layout viewport and lies on phones.
      const visible = Math.round((window.visualViewport && window.visualViewport.height) || document.documentElement.clientHeight);
      const r = el.getBoundingClientRect();
      const target = barH + (visible - barH) / 2;      // middle of the usable area
      const centre = r.top + r.height / 2;
      window.scrollBy({ top: centre - target, behavior: 'instant' });
      return { found: true };
    }, selector);
    if (!box) { fail(`could not find ${selector}`); return; }

    await new Promise((r) => setTimeout(r, 400));
    const settled = await page.evaluate((s) => {
      const el = document.querySelector(s);
      const r = el.getBoundingClientRect();
      const bar = document.querySelector('.home-topbar');
      const barH = bar ? bar.getBoundingClientRect().height : 64;
      const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      return {
        x: r.left + r.width / 2,
        y: r.top + r.height / 2,
        covered: r.top < barH || r.bottom > Math.round((window.visualViewport && window.visualViewport.height) || document.documentElement.clientHeight),
        hitSelf: Boolean(top) && (top === el || el.contains(top)),
        hit: top ? `${top.tagName}.${String(top.className).slice(0, 26)}` : 'null',
      };
    }, selector);
    if (settled.covered) { fail(`${selector}: could not bring it clear of the sticky header`); return; }
    if (!settled.hitSelf) { fail(`${selector}: the click would land on ${settled.hit}`); return; }

    if (vp.isMobile) await page.touchscreen.tap(settled.x, settled.y);
    else await page.mouse.click(settled.x, settled.y);
    await new Promise((r) => setTimeout(r, 800));

    const state = await page.evaluate(() => ({
      url: location.pathname + location.search,
      heading: document.getElementById('auth-heading')?.textContent || null,
      authShown: document.getElementById('auth-screen') ? !document.getElementById('auth-screen').hidden : false,
      panel: [...document.querySelectorAll('.auth-panel')].filter((p) => !p.hidden).map((p) => p.id).join(','),
    }));

    if (!state.authShown) { fail(`${selector}: the click did not leave the marketing page (url ${state.url})`); return; }
    if (expectMode && !state.url.includes(`mode=${expectMode}`)) {
      fail(`${selector}: expected mode=${expectMode}, got ${state.url}`); return;
    }
    if (expectMode === 'signup' && state.panel !== 'panel-signup') {
      fail(`${selector}: landed on the wrong tab (${state.panel}, heading "${state.heading}")`); return;
    }
    pass(`${selector} opens ${state.panel} (${state.heading})`);

    await page.goto(`${base}/`, { waitUntil: 'networkidle2', timeout: 30000 });
    await page.addStyleTag({ content: 'html,body,.home{scroll-behavior:auto!important}' });
    await new Promise((r) => setTimeout(r, 1000));
  };

  await acted('.home-cta [data-action="home-signup"]', 'signup');
  await acted('.home-cta [data-action="home-signin"]', 'login');

  // ---- 3. clicking the member cards actually changes the selection ---------
  const headerH2 = await page.evaluate(() => {
    const bar = document.querySelector('.home-topbar');
    return bar ? Math.ceil(bar.getBoundingClientRect().height) : 64;
  });
  const cards = await page.evaluate(() => [...document.querySelectorAll('.hgo-card')]
    .filter((c) => getComputedStyle(c).display !== 'none')
    .map((c) => {
      const r = c.getBoundingClientRect();
      return { member: c.dataset.heroMember, x: r.left + r.width / 2, y: r.top + r.height / 2 };
    }));

  for (const card of cards) {
    if (card.y < headerH2 + 4 || card.y > vp.height - 20) continue;
    const before = await page.evaluate(() => document.querySelector('.hgo-card[aria-pressed="true"]')?.dataset.heroMember);
    if (before === card.member) continue;
    if (vp.isMobile) await page.touchscreen.tap(card.x, card.y);
    else await page.mouse.click(card.x, card.y);
    await new Promise((r) => setTimeout(r, 350));
    const after = await page.evaluate(() => document.querySelector('.hgo-card[aria-pressed="true"]')?.dataset.heroMember);
    if (after === card.member) pass(`member card "${card.member}" responds to a click`);
    else fail(`member card "${card.member}" did not respond (still "${before}")`);
  }

  if (errors.length) fail(`page errors: ${errors.join(' | ')}`);
  else pass('no page errors');

  await page.close();
}

await browser.close();

console.log(`\n${failures === 0 ? '\u2714 PASS' : '\u2718 FAIL'} — ${checks} checks passed, ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
