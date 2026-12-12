/**
 * The marketing page's structure and claims.
 *
 * This page is the only thing a visitor sees before signing up, and it is pure
 * static HTML with no test that would notice a broken section. The failures
 * here are the quiet kind: a nav link pointing at an id that was renamed, a
 * feature listed twice, a section whose heading promises something the product
 * does not do.
 *
 * The last two tests are the important ones. This page makes specific privacy
 * claims — "no analytics", "deleted after 24 hours" — and a claim that quietly
 * stops being true is worse than no claim at all. Those are pinned against the
 * rest of the repository rather than against the paragraph itself.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const homeCss = fs.readFileSync(path.join(ROOT, 'public/styles/home.css'), 'utf8');

/**
 * The marketing section of the document, without the app shell.
 *
 * Anchored on the two section *element* openings, not on the bare id strings:
 * a nav link to #home-faq appears earlier in the document than the section it
 * points at, and slicing on the id would cut the marketing page short.
 */
const homeStart = html.indexOf('<section id="home-screen"');
const homeEnd = html.indexOf('<section', html.indexOf('id="auth-screen"'));
const home = html.slice(homeStart, homeEnd);

/** All ids the page defines. */
const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));

test('every in-page nav link points at a section that exists', () => {
  const links = [...home.matchAll(/<a href="#([^"]+)"/g)].map((m) => m[1]);
  assert.ok(links.length >= 4, 'the nav has links');
  for (const id of new Set(links)) {
    assert.ok(ids.has(id), `nav links to #${id}, which no element defines`);
  }
});

test('the nav is reachable at every width, not just on desktop', () => {
  /**
   * The reported bug: the section links did nothing, because the nav was
   * `display: none` and only revealed by `@media (min-width: 900px)`. On any
   * phone, tablet, or a laptop window narrower than 900px there was no menu at
   * all — the bar showed only the theme button and the two auth buttons.
   */
  const base = homeCss.match(/\n\.home-nav \{([^}]*)\}/);
  assert.ok(base, '.home-nav rule is missing');
  assert.doesNotMatch(base[1], /display:\s*none/, 'the nav is hidden by default again');
  assert.match(base[1], /display:\s*flex/, 'the nav must lay out as a row');

  // No breakpoint may switch it off/on; it is always available.
  assert.doesNotMatch(homeCss, /@media[^{]*\{\s*\.home-nav \{ display: (none|flex); \}/,
    'a media query still gates the nav on viewport width');
});

test('in-page links land below the sticky bar', () => {
  // Without scroll-margin the browser puts the section top at y=0, under 64px
  // of opaque sticky chrome, so a click looks like it did nothing.
  for (const id of ['home-how', 'home-tour', 'home-why', 'home-included', 'home-faq']) {
    assert.match(homeCss, new RegExp(`#${id}[^{]*\\{[^}]*scroll-margin-top`),
      `#${id} does not reserve space for the sticky bar`);
    assert.ok(ids.has(id), `#${id} is in the scroll-margin list but no element defines it`);
  }
});

test('smooth scrolling is on, and off for reduced motion', () => {
  assert.match(homeCss, /\.home \{[^}]*scroll-behavior:\s*smooth/, 'the home page does not scroll smoothly');
  const reduced = homeCss.slice(homeCss.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(reduced, /scroll-behavior:\s*auto/, 'reduced motion must not smooth-scroll');
});

test('the nav marks the section you are reading', () => {
  // A click that scrolls the page gives no lasting feedback otherwise.
  assert.match(homeCss, /\.home-nav a\[data-current='true'\]/, 'no active-section style');
  const app = fs.readFileSync(path.join(ROOT, 'public/js/app.js'), 'utf8');
  assert.match(app, /dataset\.current = String/, 'nothing ever sets data-current');
  assert.match(app, /initHomeNavHighlight/, 'the highlight is styled but never initialised');
});

test('the tour section names every screen the app actually has', () => {
  const tour = home.slice(home.indexOf('id="home-tour"'), home.indexOf('id="home-why"'));
  assert.ok(tour.length > 500, 'the tour section exists');
  // These are the view titles in app.js. A rename there should break this.
  for (const screen of ['Dashboard', 'Live map', 'Members', 'Safety', 'Settings']) {
    assert.ok(tour.includes(`<h3>${screen}</h3>`), `the tour is missing the ${screen} screen`);
  }
});

test('every tour card states a limit, not just a feature', () => {
  const tour = home.slice(home.indexOf('id="home-tour"'), home.indexOf('id="home-why"'));
  // Split on the class inside the tag rather than the exact literal: the cards
  // now also carry a data-tone attribute, and a test that pins attribute order
  // breaks on every future addition for no design reason.
  const cards = tour.split(/<article\b[^>]*\bclass="home-tour-card"[^>]*>/).slice(1);
  assert.equal(cards.length, 6, 'six screens are toured');
  for (const card of cards) {
    assert.match(card, /class="home-tour-note"/, 'each card must carry its own limitation');
  }
});

test('no feature is described twice in the grid', () => {
  const start = home.indexOf('class="home-features"');
  assert.ok(start > -1, 'the feature grid exists');
  // The grid closes with </div> then </div></section>; take everything from the
  // grid up to the next id="home-... so the slice cannot run past it.
  // Close the grid on the section that contains it. The tour sits *before*
  // this section, so it cannot be used as the upper bound.
  const end = home.indexOf('id="home-included"', start);
  assert.ok(end > start, 'the included band follows the feature grid');
  const grid = home.slice(start, end);
  const titles = [...grid.matchAll(/<h3>([^<]+)<\/h3>/g)].map((m) => m[1]);
  assert.ok(titles.length >= 9, `expected at least 9 feature cards, found ${titles.length}`);
  assert.equal(new Set(titles).size, titles.length, `a feature is listed twice: ${titles}`);
});

test('the class used by each new block is styled', () => {
  for (const cls of ['.home-tour-card', '.home-tour-note', '.home-included-item', '.home-included-n']) {
    assert.ok(homeCss.includes(`${cls} `) || homeCss.includes(`${cls} {`) || homeCss.includes(`${cls},`),
      `${cls} is used in markup but has no rule`);
  }
  // The grids must actually reflow; a two-column strip on a phone is unreadable.
  assert.match(homeCss, /\.home-tour \{ grid-template-columns: repeat\(2, 1fr\); \}/);
  assert.match(homeCss, /\.home-tour \{ grid-template-columns: repeat\(3, 1fr\); \}/);
  assert.match(homeCss, /\.home-included \{ grid-template-columns: repeat\(3, 1fr\); \}/);
});

test('feature cards keep the horizontal layout that fixed the dead space', () => {
  /**
   * These cards were vertical once: icon above text, stretched to the tallest
   * card in the row, text top-aligned. With nine of them that left ~100px of
   * empty underside on the short ones and read as a wall of boxes.
   *
   * The fix is that the icon occupies a grid *column*, which is what removes
   * the need for equal heights to look deliberate. Reverting any one of these
   * properties brings the problem back without breaking anything visible, so
   * they are pinned together.
   */
  const ruleOf = (sel) => {
    const re = new RegExp(`(?:^|\\n)\\${sel.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
    const m = homeCss.match(re);
    return m ? m[1] : '';
  };

  const card = ruleOf('.home-feature');
  assert.match(card, /display:\s*grid/, 'the card is a grid of icon + text');
  assert.match(card, /grid-template-columns:\s*40px/, 'the icon has its own column');

  const icon = ruleOf('.home-feature-icon');
  assert.match(icon, /grid-row:\s*1\s*\/\s*span\s*2/, 'the icon spans the title and body rows');
  assert.match(icon, /margin:\s*0/, 'no vertical margin — the grid row provides the offset');

  const body = ruleOf('.home-feature p');
  assert.match(body, /max-width:\s*46ch/, 'the line length stays readable');

  // Nine cards at three per row is what made the wall. Two wider columns.
  const wide = homeCss.slice(homeCss.indexOf('@media (min-width: 900px)'));
  assert.ok(!wide.includes('.home-features'), 'no three-column override at the wide breakpoint');

  // Colours must stay tokens; check:theme enforces this too, but a literal here
  // is the specific mistake that is easy to make when hand-tuning a gradient.
  for (const [name, block] of Object.entries({ card, icon })) {
    assert.doesNotMatch(block, /#[0-9a-f]{3,8}\b/i, `${name} hard-codes a colour`);
  }
});

test('every feature card has the same child order', () => {
  // The grid places the icon with grid-row/grid-column, so a card with its
  // icon or body in a different order would place its text in the icon column.
  const grid = home.slice(home.indexOf('class="home-features"'), home.indexOf('id="home-included"'));
  const cards = grid.split('<article class="home-feature">').slice(1);
  assert.equal(cards.length, 9);
  for (const card of cards) {
    // Lookahead for a tag delimiter, not \b: the span's class attribute ends in a
    // quote, so there is no word boundary between it and ">".
    const order = [...card.matchAll(/<(span class="home-feature-icon"|h3|p)(?=[\s>])/g)]
      .map((m) => m[1].split(' ')[0]);
    assert.deepEqual(order.slice(0, 3), ['span', 'h3', 'p'],
      `unexpected child order in a feature card: ${order.join(', ')}`);
  }
});

test('no block is marked as the alternate background twice in a row', () => {
  // Two adjacent .home-section-alt bands read as one giant block and lose the
  // separation the alternating background exists to create.
  const sections = [...home.matchAll(/<section class="([^"]*home-section[^"]*)"/g)].map((m) => m[1]);
  for (let i = 1; i < sections.length; i += 1) {
    const a = sections[i - 1].includes('home-section-alt');
    const b = sections[i].includes('home-section-alt');
    assert.ok(!(a && b), `sections ${i - 1} and ${i} are both alt-backgrounded`);
  }
});

test('the page claims no analytics, and nothing loads one', () => {
  assert.match(home, /no third-party pixel|No analytics script/i);
  // If an analytics script is ever added, the claim above becomes a lie. This
  // fails instead of shipping.
  const offenders = [];
  for (const file of fs.readdirSync(path.join(ROOT, 'public/js'))) {
    const src = fs.readFileSync(path.join(ROOT, 'public/js', file), 'utf8');
    if (/googletagmanager|gtag\(|plausible\.io|hotjar|clarity\.ms|\.fbevents\.js/.test(src)) offenders.push(file);
  }
  if (/googletagmanager|gtag\(|plausible\.io|hotjar|clarity\.ms/.test(html)) offenders.push('index.html');
  assert.deepEqual(offenders, [], `analytics found in: ${offenders}`);
});

test('the 24-hour claim matches what the server actually enforces', () => {
  assert.match(home, /24&nbsp;h|24 hours/i, 'the page states the retention window');
  const service = fs.readFileSync(path.join(ROOT, 'server/services/locationHistory.js'), 'utf8');
  const match = service.match(/RETENTION_MS\s*=\s*(\d+)\s*\*\s*(\d+)\s*\*\s*(\d+)\s*\*\s*(\d+)/);
  assert.ok(match, 'RETENTION_MS is written as an arithmetic expression');
  const ms = Number(match[1]) * Number(match[2]) * Number(match[3]) * Number(match[4]);
  assert.equal(ms / 3600000, 24, 'the page promises 24 hours; the server must keep 24 hours');
});

test('the page does not promise background location', () => {
  // The app cannot track with the tab closed, and says so. The marketing page
  // must not imply otherwise, because that is the one thing people assume.
  assert.match(home, /cannot share a location while the browser tab is closed/i);
  assert.doesNotMatch(home, /tracks? (?:them|your family) (?:24\/7|in the background|even when)/i);
});

test('every grid has a base rule, not just breakpoint overrides', () => {
  // A real bug, shipped: the tour cards were given tones, and in replacing the
  // block that opened with `.home-tour { display: grid; gap: 14px; }` the base
  // rule was deleted. The two media queries survived, so the columns were set
  // at 760px and 900px -- but nothing ever made the container a grid, and every
  // card stacked in one column at every width. Screen widths in a test would
  // not have caught it, because the failure was a missing declaration, not a
  // wrong one.
  for (const grid of ['home-tour', 'home-features', 'home-included', 'home-faq']) {
    const base = new RegExp(`^\\.${grid} \\{[^}]*display:\\s*grid`, 'm');
    assert.match(homeCss, base,
      `.${grid} has breakpoint rules but no base display:grid — it cannot lay out`);
  }
});

test('the card grids use the same, tight gutter', () => {
  // 14px between two cards is wider than either card's own vertical padding,
  // which made each card read as an island rather than a member of a set.
  for (const grid of ['home-tour', 'home-features']) {
    const rule = homeCss.match(new RegExp(`^\\.${grid} \\{([^}]*)\\}`, 'm'))[1];
    const gap = Number(rule.match(/gap:\s*(\d+)px/)?.[1]);
    assert.ok(gap && gap <= 10, `.${grid} uses a ${gap}px gutter; the grids should agree at 10px or less`);
  }
});

test('the one-family section has a ground of its own', () => {
  // It was nine bordered cards on the bare page, which is why its gutter read
  // as empty space rather than as structure.
  assert.match(home, /class="home-section home-section-band"[^>]*id="home-why"/,
    'the one-family section lost its band class');
  const band = homeCss.match(/\.home-section-band::before \{([\s\S]*?)\n\}/)?.[1] ?? '';
  assert.ok(band, 'no rule paints the band');
  // A ::before behind the plane, never a background on the section: a fill on a
  // rotated depth plane becomes a lit wall across the stage.
  assert.match(band, /position:\s*absolute/, 'the band is not a positioned layer');
  assert.match(band, /z-index:\s*-1/, 'the band is not behind the content');
  // The negative half: no rule may give .home-section-band itself a fill. The
  // first version of this read an optional match and defaulted to '', which
  // passes against an empty string -- so painting the plane red slipped
  // straight through it. Now every rule naming the selector (but not its
  // ::before) is collected, and none of them may carry a background.
  // The bare selector only: `\.home-section-band .home-feature` is a
  // *descendant* rule and legitimately gives the cards a surface. Matching that
  // too made this check fail on a clean stylesheet, which is the other way a
  // test stops being trusted.
  const planeRules = [...homeCss.matchAll(/^[ \t]*\.home-section-band[ \t]*\{([^}]*)\}/gm)]
    .map((m) => m[1]);
  for (const body of planeRules) {
    assert.doesNotMatch(body, /(?:^|[;{\s])background(?!-color)/,
      'the band was painted on the plane itself, which turns it into a wall');
  }
});
