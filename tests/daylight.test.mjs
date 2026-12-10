/**
 * The day/night switch.
 *
 * This replaced a three-way theme picker (Midnight, Soft, Bloom). The reasons
 * are worth writing down, because "we removed two themes" looks like a
 * regression unless the reasoning survives:
 *
 *   - Soft and Bloom were two more products wearing the same layout. A theme
 *     picker is a design decision pushed onto the user; a day/night switch is
 *     a preference. Those are not the same kind of question.
 *   - The picker was a one-way door. Nothing in it said which theme you had
 *     started on, so going back meant remembering.
 *   - A grid of swatches cannot be flipped at night in one gesture. The switch
 *     can, from the header, without opening anything.
 *
 * These tests hold the pair in place: two themes, exactly, and a control that
 * reports its own state rather than inferring it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

const theme = await import(path.join(ROOT, 'public/js/theme.js'));
const css = read('public/styles/app.css');
const views = read('public/js/views.js');
const appSrc = read('public/js/app.js');
const html = read('public/index.html');

/* ------------------------------------------------------------------ the pair */

test('there are exactly two themes, and they are day and night', () => {
  assert.deepEqual(theme.THEMES, ['midnight', 'daylight']);
  assert.equal(theme.DEFAULT_THEME, 'midnight',
    'the default stays dark: an app that greets you with an unexpected white flash is worse than one that greets you dark');
  assert.equal(theme.DAY_THEME, 'daylight');
  assert.equal(theme.NIGHT_THEME, 'midnight');
});

test('the removed themes are gone from the module, not just hidden from the UI', () => {
  // Leaving soft/bloom defined while hiding them from the picker is how a
  // "removed" feature keeps shipping. The only place they may still appear is
  // the boot migration, which has to name them to move those users.
  const themeSrc = read('public/js/theme.js');
  // Comments are stripped first: theme.js documents the removal by naming the
  // two themes it dropped, and that prose is the point.
  const code = themeSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // Object keys can be quoted or bare, and a check that only catches one form
  // is a check that passes while the theme is still there.
  for (const gone of ['soft', 'bloom']) {
    assert.doesNotMatch(code, new RegExp(`(^|[\\s{,])['"]?${gone}['"]?\\s*:`),
      `theme.js still defines a ${gone} theme or meta entry`);
  }
  // And the list itself: exactly two entries, by name.
  const list = code.match(/THEMES\s*=\s*\[([^\]]*)\]/)[1];
  const names = [...list.matchAll(/['"]([a-z-]+)['"]/g)].map((m) => m[1]);
  assert.deepEqual(names, ['midnight', 'daylight'], `THEMES still lists ${names.join(', ')}`);
  assert.doesNotMatch(views, /data-theme-name/, 'the swatch picker is still rendered somewhere');
  assert.doesNotMatch(html, /data-theme-name/, 'the markup still has picker rows');
});

test('a stored soft or bloom choice migrates to daylight instead of being lost', () => {
  // Both were real choices by real users, and both were light themes. The
  // honest migration is to the light end of the switch; dropping them back to
  // dark would look like the setting had been deleted.
  const boot = read('public/js/theme-boot.js');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
  for (const legacy of ['soft', 'bloom']) {
    dom.window.localStorage.setItem('fc_theme', legacy);
    dom.window.eval(boot);
    assert.equal(dom.window.document.documentElement.getAttribute('data-theme'), 'daylight',
      `${legacy} did not migrate to daylight`);
    assert.equal(dom.window.localStorage.getItem('fc_theme'), 'daylight',
      `${legacy} migrated in the DOM but not in storage, so it would migrate again on every load`);
  }
});

test('a value that was never a theme still falls back to the default', () => {
  // The migration must not be a catch-all: turning any unrecognised string into
  // "daylight" is a guess dressed up as a preference.
  const boot = read('public/js/theme-boot.js');
  const dom = new JSDOM(html, { runScripts: 'outside-only', url: 'https://example.test/' });
  for (const junk of ['chartreuse', '', 'daylight-ish', 'SOFT']) {
    dom.window.localStorage.setItem('fc_theme', junk);
    dom.window.eval(boot);
    assert.equal(dom.window.document.documentElement.getAttribute('data-theme'), null,
      `${JSON.stringify(junk)} was treated as a theme`);
  }
});

/* ------------------------------------------------------------------ palette */

const daylightBody = (() => {
  const block = css.slice(css.indexOf("[data-theme='daylight'] {"));
  return block.slice(0, block.indexOf('\n}'));
})();

test('Daylight is the same brand as Midnight, not a second product', () => {
  // The whole point of the change: one site in two lights. If Daylight picks up
  // its own hue family it has quietly become Soft again.
  const hueOf = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255);
    const max = Math.max(r, g, b); const min = Math.min(r, g, b);
    if (max === min) return null;
    const d = max - min;
    let h;
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return (h * 60 + 360) % 360;
  };
  const dayAccent = daylightBody.match(/--accent:\s*(#[0-9a-f]{6})/i)?.[1];
  const nightAccent = css.slice(0, css.indexOf("[data-theme='daylight'] {"))
    .match(/--accent:\s*(#[0-9a-f]{6})/i)[1];
  assert.ok(dayAccent, 'Daylight defines no accent');

  // Wine sits around 340-355deg. Allow a generous band: "the same family" means
  // red-to-magenta, not a different wheel.
  for (const [label, hex] of [['Midnight', nightAccent], ['Daylight', dayAccent]]) {
    const hue = hueOf(hex);
    assert.ok(hue > 320 || hue < 20,
      `${label}'s accent ${hex} is at hue ${hue?.toFixed(0)}deg, off the wine family`);
  }
});

test('Daylight is warm paper, not the old blue-white', () => {
  assert.match(daylightBody, /--bg:\s*#f7f3ec/i, 'Daylight\'s page is not the warm paper colour');
  // The old Soft theme was #f7f7ff: nearly the same lightness, a cold hue. The
  // difference between the two themes is exactly this: one is a product colour
  // and the other is paper. Comments are stripped first — the Daylight block's
  // own comment quotes the old colour to explain why it is gone, and a test
  // that fails on explanatory prose is a test people delete.
  const declarations = css.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.doesNotMatch(declarations, /#f7f7ff/i, 'the old Soft page colour is still a declaration');
  assert.doesNotMatch(declarations, /#fff7fa/i, 'the old Bloom page colour is still a declaration');
  assert.doesNotMatch(declarations, /#6d4aff/i, 'the old Soft violet accent survives somewhere');
});

test('Daylight is a light theme by every signal a browser reads', () => {
  assert.match(daylightBody, /color-scheme:\s*light/,
    'without color-scheme the native controls, scrollbars and autofill stay dark');
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const text = daylightBody.match(/--text:\s*(#[0-9a-f]{6})/i)[1];
  const bg = daylightBody.match(/--bg:\s*(#[0-9a-f]{6})/i)[1];
  assert.ok(lum(text) < lum(bg), `${text} on ${bg} is not dark-on-light`);
});

/* ------------------------------------------------------------------- the UI */

test('the settings row is a switch, not a link into a picker', () => {
  assert.match(views, /id="setting-day-toggle"[\s\S]{0,220}?role="switch"/,
    'the Settings row does not render a switch');
  assert.doesNotMatch(views, /open-theme-picker/, 'the Settings row still opens the old picker');
  // A switch must carry its state, or it is just a checkbox that looks like one.
  assert.match(views, /aria-checked="\$\{isDay\}"/, 'the switch does not report whether it is on');
});

test('the header control flips the theme without opening anything', () => {
  // The picker needed two clicks to change the lights: open, then choose.
  const triggers = [...html.matchAll(/class="[^"]*theme-menu-trigger[^"]*"[\s\S]{0,240}?data-action="([a-z-]+)"/g)]
    .map((m) => m[1]);
  assert.ok(triggers.length >= 2, 'expected the home and auth header triggers');
  for (const action of triggers) {
    assert.equal(action, 'toggle-daylight',
      `a header theme control still does "${action}", which is not a toggle`);
  }
});

test('flipping the switch applies the theme the switch says it wants', () => {
  // The bug this prevents: reading the current theme and inverting it. That is
  // wrong the moment the control and the document disagree: a redrawn sheet
  // with a stale `checked` would then flip the wrong way, and the theme would
  // not match the switch that produced it.
  // Duck-typed, deliberately: `instanceof HTMLInputElement` resolves against a
  // global that a wrapped or foreign-realm module does not have, and throws a
  // ReferenceError that silently kills the rest of the handler.
  assert.match(appSrc, /const wantsDay = el\.type === 'checkbox' \? el\.checked/,
    'the handler does not take the instruction from the control itself');
  // Comments are stripped first: the fix's own comment names the constructor
  // it replaced, and a test that fails on explanatory prose is a test people
  // delete rather than fix.
  const appCode = appSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  assert.doesNotMatch(appCode, /instanceof HTMLInputElement/,
    'instanceof HTMLInputElement is back, and will throw wherever that global is absent');
  assert.match(appSrc, /applyThemeChoice\(wantsDay \? DAY_THEME : NIGHT_THEME\)/,
    'the handler does not map the switch position to a theme');
});

test('every switch on screen is re-synced after a theme change', () => {
  // Three places can hold a switch: the Settings row, the sheet, and in another
  // tab either of them. A switch showing the wrong end is not cosmetic: the
  // next click would apply the theme that is already on.
  assert.match(appSrc, /function syncThemeControls\(\)/);
  assert.match(appSrc, /window\.addEventListener\('fc:themechange', syncThemeControls\)/,
    'a cross-tab theme change does not move the switches');
  const body = appSrc.slice(appSrc.indexOf('function syncThemeControls()'));
  assert.match(body.slice(0, 900), /el\.checked = day/,
    'the sync pass does not set the switch position');
  assert.match(body.slice(0, 900), /setAttribute\('aria-checked', String\(day\)\)/,
    'the sync pass leaves aria-checked stale');
});

test('the header icon agrees with the label beside it', () => {
  // Icon and label are two channels saying one thing: in Midnight you see a
  // moon and the word "Midnight"; in Daylight, a sun and "Daylight". The first
  // version had the icon showing the *other* end, which made the button a
  // riddle — a moon beside the word "Midnight" reads as "click for night",
  // except you are already in it.
  assert.match(appSrc, /use\.setAttribute\('href', day \? '#i-sun' : '#i-moon'\)/,
    'the header icon does not follow the theme');
  for (const name of ['i-sun', 'i-moon']) {
    assert.ok(html.includes(`id="${name}"`), `the sprite has no ${name}`);
  }
});

test('no view still refers to a theme picker that no longer exists', () => {
  for (const [file, src] of Object.entries({
    'app.js': appSrc,
    'views.js': views,
    'theme.js': read('public/js/theme.js'),
    'theme-boot.js': read('public/js/theme-boot.js'),
  })) {
    assert.doesNotMatch(src, /renderThemePickerSheet/, `${file} still calls the removed picker`);
  }
});

/* -------------------------------------------------------------- primary button */

const relLum = (hex) => {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [x, y] = [relLum(a), relLum(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

const themeBlock = (name) => {
  const marker = name === 'midnight' ? ':root {' : `[data-theme='${name}'] {`;
  const start = css.indexOf(marker);
  const block = css.slice(start);
  return block.slice(0, block.indexOf('\n}'));
};

test('the primary button is graphite on paper and wine at night', () => {
  // On Daylight the wine fill competed with the wine text links beside it: two
  // deep reds at two sizes doing two jobs. Graphite is the darkest thing on a
  // pale page, which is what a primary action should be.
  const day = themeBlock('daylight');
  const night = themeBlock('midnight');

  assert.match(day, /--grad-btn:\s*linear-gradient\([^)]*#2b2520/i,
    'the Daylight primary button is not the graphite fill');
  // Midnight keeps the wine fill it has always had: the dark theme was not part
  // of this request, and a graphite button on near-black would disappear.
  assert.match(night, /--grad-btn:\s*var\(--grad-primary\)/,
    'Midnight\'s button fill changed, and the dark theme was not part of the request');
});

test('the button fill is not the same token as the wordmark', () => {
  // --grad-primary paints the "Circle" in the logo and the numbered step
  // badges. Pointing those at graphite would have turned the logo into a black
  // smear along with the button, which is why the button got its own token.
  assert.match(css, /\.brand-name span \{[^}]*var\(--grad-primary\)/,
    'the wordmark stopped using the brand gradient');
  assert.doesNotMatch(css, /--grad-primary:\s*linear-gradient\([^)]*#2b2520/i,
    'the brand gradient itself was darkened, so the logo went with it');
});

test('white text on the graphite button clears AA with room to spare', () => {
  // Read the ends out of the stylesheet rather than hard-coding them, so the
  // contrast check follows the palette if the graphite is ever retuned.
  const grad = themeBlock('daylight').match(/--grad-btn:\s*linear-gradient\([^)]*\)/)[0];
  const ends = [...grad.matchAll(/#([0-9a-f]{6})/gi)].map((m) => `#${m[1]}`);
  assert.ok(ends.length >= 2, 'the button fill is no longer a two-stop gradient');
  // Both ends must carry the label, not just the lighter one.
  for (const end of ends) {
    const r = contrast(end, '#ffffff');
    assert.ok(r >= 4.5, `white on ${end} is ${r.toFixed(2)}:1, below AA for button text`);
  }
  // And the button must stand off the page it sits on.
  const against = contrast(ends[0], '#f7f3ec');
  assert.ok(against >= 3, `the button fill is only ${against.toFixed(2)}:1 against the page`);
});

/* -------------------------------------------------------------- primary button */

test('hover darkens on paper and still brightens at night', () => {
  // A graphite fill under brightness(1.08) drifts toward grey: the button goes
  // washed out at the exact moment it is being pressed. Midnight keeps the
  // brightening hover it has always had, so the fix is scoped, not global.
  assert.match(css, /\.btn-primary:hover \{[^}]*brightness\(1\.08\)/,
    'Midnight\'s hover changed; the dark theme was not part of the request');
  assert.match(css, /\[data-theme='daylight'\] \.btn-primary:hover \{[^}]*brightness\(0\.92\)/,
    'the Daylight hover does not darken, so a graphite fill will wash out');
});

test('the Daylight button comment tells the truth about contrast', () => {
  // Comments are the design record. An overstated ratio is how a future edit
  // gets waved through, so the number in the comment must match the gradient.
  const grad = themeBlock('daylight').match(/--grad-btn:\s*linear-gradient\([^)]*\)/)[0];
  const ends = [...grad.matchAll(/#([0-9a-f]{6})/gi)].map((m) => `#${m[1]}`);
  const claimed = css.match(/White text on it measures ([\d.]+):1 at the light/);
  assert.ok(claimed, 'the comment no longer states a contrast figure for the button');
  const actual = 1.05 / (relLum(ends[0]) + 0.05);
  assert.ok(Math.abs(actual - Number(claimed[1])) < 0.1,
    `the comment claims ${claimed[1]}:1 but white on ${ends[0]} is ${actual.toFixed(2)}:1`);
  // The comment also says the ends bracket --text; that must stay true.
  const textLum = relLum('#221d17');
  assert.ok(relLum(ends[0]) > textLum && relLum(ends[1]) < textLum,
    'the two gradient ends no longer straddle --text as the comment describes');
});
