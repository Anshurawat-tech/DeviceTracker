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

/* Alpha-blend a colour over a background, so a wash token can be measured as
   the pixel it actually becomes rather than as the saturated colour it is
   declared with. --amber is used at 0.10-0.32 over surface nearly everywhere,
   and the ink on top is judged against that blended value. */
const blend = (hex, alpha, bg = '#ffffff') => {
  const parts = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const [a, b] = [parts(hex), parts(bg)];
  const out = a.map((v, i) => Math.round(v * alpha + b[i] * (1 - alpha)));
  return `#${out.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
};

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

test('Daylight is a morning sky: a blue accent over white, with a sun', () => {
  // Re-authored as its own temperature: a cool morning beside Midnight's dark
  // studio. What must hold is not that the hues match Midnight (they no longer
  // do) but that the roles are right -- accent is sky, ground is white, and
  // there is exactly one warm highlight, which is the yellow.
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
  assert.ok(dayAccent, 'Daylight defines no accent');
  const hue = hueOf(dayAccent);
  assert.ok(hue > 190 && hue < 230,
    `Daylight's accent ${dayAccent} is at hue ${hue?.toFixed(0)}deg, not a sky blue`);

  // The sun must exist, must be yellow rather than amber-brown, and must be
  // bright: a yellow dark enough to be "tasteful" reads as mustard, not light.
  const sun = daylightBody.match(/--amber:\s*(#[0-9a-f]{6})/i)?.[1];
  assert.ok(sun, 'Daylight defines no --amber');
  const sunHue = hueOf(sun);
  assert.ok(sunHue > 40 && sunHue < 65,
    `the highlight ${sun} is at hue ${sunHue?.toFixed(0)}deg, not yellow`);
  // Brightness is the *value* of the colour (its strongest channel), not its
  // weakest: a yellow has a low blue channel by definition -- that is what makes
  // it yellow -- so testing the minimum would reject every real yellow.
  const rgb = [1, 3, 5].map((i) => parseInt(sun.slice(i, i + 2), 16));
  const value = Math.max(...rgb) / 255;
  const sat = (Math.max(...rgb) - Math.min(...rgb)) / Math.max(...rgb);
  assert.ok(value > 0.85, `the highlight ${sun} is too dim to read as sunlight (value ${value.toFixed(2)})`);
  assert.ok(sat > 0.7, `the highlight ${sun} is washed out rather than saturated (sat ${sat.toFixed(2)})`);
});

test('Daylight is white with a sky tint, not paper and not the old blue-white', () => {
  // The page is true white: morning light is bright and even, and the warm
  // paper this theme used to be made the blue beside it look dirty.
  assert.match(daylightBody, /--bg:\s*#ffffff/i, "Daylight's page is not white");

  const declarations = css.replace(/\/\*[\s\S]*?\*\//g, '');
  // The old product palettes must stay gone.
  assert.doesNotMatch(declarations, /#f7f7ff/i, 'the old Soft page colour is still a declaration');
  assert.doesNotMatch(declarations, /#fff7fa/i, 'the old Bloom page colour is still a declaration');
  assert.doesNotMatch(declarations, /#6d4aff/i, 'the old Soft violet accent survives somewhere');
  // And the warm paper palette must not survive the re-author either: leaving
  // one token behind is how a theme ends up warm in a corner and cool
  // everywhere else. Comments are stripped first, because the block's own
  // comment names these colours to explain why they are gone.
  for (const stale of ['#f7f3ec', '#fffdf9', '#221d17', '#a02c46']) {
    assert.doesNotMatch(declarations, new RegExp(stale, 'i'),
      `the old warm-paper colour ${stale} is still declared`);
  }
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

test('the header icon names the mode that is on', () => {
  // The control is icon-only now, so the icon is the whole visible message: a
  // moon while Midnight is on, a sun while Daylight is. An earlier version had
  // it showing the *other* end, which made the button a riddle -- a moon
  // beside the word "Midnight" reads as "click for night", except you are
  // already in it. With the word gone, getting it backwards would leave no
  // second channel to correct it.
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


test('the primary button is the sky, and stays wine at night', () => {
  // The sun is the highlight colour, not the button colour. A page whose largest
  // control is the highlight has no highlight left: the eye lands on the button
  // and never leaves. So the button takes the accent.
  const day = themeBlock('daylight');
  const night = themeBlock('midnight');

  assert.match(day, /--grad-btn:\s*linear-gradient\([^)]*#0369a1/i,
    'the Daylight primary button is not the sky-blue fill');
  // The button must NOT be the yellow. This is the most tempting mistake in the
  // palette: yellow is louder, and it would be wrong.
  assert.doesNotMatch(day, /--grad-btn:[^;]*#facc15/i,
    'the primary button was painted with the sun highlight colour');

  // Midnight keeps the wine fill it has always had.
  assert.match(night, /--grad-btn:\s*var\(--grad-primary\)/,
    "Midnight's button fill changed, and the dark theme was not part of the request");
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

test('white text on the sky button clears AA, and the sun never carries it', () => {
  // Read the ends out of the stylesheet rather than hard-coding them, so the
  // check follows the palette if it is ever retuned.
  const grad = themeBlock('daylight').match(/--grad-btn:\s*linear-gradient\([^)]*\)/)[0];
  const ends = [...grad.matchAll(/#([0-9a-f]{6})/gi)].map((m) => `#${m[1]}`);
  assert.ok(ends.length >= 2, 'the button fill is no longer a two-stop gradient');
  for (const end of ends) {
    const r = contrast(end, '#ffffff');
    assert.ok(r >= 4.5, `white on ${end} is ${r.toFixed(2)}:1, below AA for button text`);
  }
  // And the button must stand off the page it sits on.
  const against = contrast(ends[0], '#ffffff');
  assert.ok(against >= 3, `the button fill is only ${against.toFixed(2)}:1 against the page`);

  /* The sun fills the warning states as a low-alpha wash with --amber-ink
     written on it. That ink has to survive the wash at the strongest alpha the
     stylesheet actually uses, which is 0.32. */
  const day = themeBlock('daylight');
  const sun = day.match(/--amber:\s*(#[0-9a-f]{6})/i)[1];
  const amberInk = day.match(/--amber-ink:\s*(#[0-9a-f]{6})/i)[1];
  const r = contrast(amberInk, blend(sun, 0.32, '#ffffff'));
  assert.ok(r >= 4.5, `amber ink on the yellow wash is ${r.toFixed(2)}:1, below AA`);

  // White on the sun must never be used. It is unreadable, and it is the exact
  // look the brief rules out. This number is why.
  const whiteOnSun = contrast('#ffffff', sun);
  assert.ok(whiteOnSun < 3, `white on the sun measures ${whiteOnSun.toFixed(2)}:1`);
});

test('the sky button darkens on hover while Midnight still brightens', () => {
  // Midnight's fill is deep wine and lifting it is that theme's hover. On a
  // mid-blue, lightening by 14% drops white text to 4.49:1 -- under AA -- and
  // pushes the blue toward cyan, so Daylight darkens instead.
  assert.match(css, /\.btn-primary:hover \{[^}]*brightness\(1\.08\)/,
    "Midnight's hover changed; the dark theme was not part of the request");
  assert.match(css, /\[data-theme='daylight'\] \.btn-primary:hover \{[^}]*brightness\(0\.[89]\d\)/,
    'the Daylight hover does not darken');
});

test('the sun is a fill and highlight, never body text', () => {
  // The one rule this palette cannot break. --amber at full strength is 1.53:1
  // on white, so it may only appear as a low-alpha wash behind --amber-ink, or
  // in decorative gradients. It must never be assigned to a text token.
  const day = themeBlock('daylight');
  const sun = day.match(/--amber:\s*(#[0-9a-f]{6})/i)[1];
  const onWhite = contrast(sun, '#ffffff');
  assert.ok(onWhite < 3,
    `--amber measures ${onWhite.toFixed(2)}:1 on white, so it is only safe as a wash`);

  // No text-bearing token may point at the sun.
  for (const token of ['--text', '--text-2', '--text-3', '--accent', '--amber-ink']) {
    const value = day.match(new RegExp(`${token}:\\s*(#[0-9a-f]{6})`, 'i'))?.[1];
    assert.notEqual(value?.toLowerCase(), sun.toLowerCase(),
      `${token} is set to the sun colour, which cannot carry text`);
  }

  // Structurally, --amber may be a solid fill only on *non-text* things: status
  // dots, password-strength bars, traffic pips, a toast's left border. Those
  // carry no label, so a 1.53:1 fill is a bright dot, which is exactly what it
  // should be. What it must never do is become `color:` on anything, because
  // that is text.
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const textUses = [...stripped.matchAll(/(?:^|[{;\s])color:\s*var\(--amber\)/g)];
  assert.equal(textUses.length, 0,
    '--amber is used as a text colour, and it is unreadable as type');

  // Solid background uses are allowed, but must stay on dot/bar/border selectors
  // rather than a container that holds a label. Call them out by name so adding
  // a new one is a deliberate act that shows up in a diff.
  const solidBgs = [...stripped.matchAll(/([^{}]+)\{[^}]*background:\s*var\(--amber\)/g)]
    .map((m) => m[1].trim().split('\n').pop().trim());
  assert.deepEqual(solidBgs.sort(), [
    '.dot-live.paused',
    '.pw-meter[data-score=\'2\'] .pw-bar:nth-child(-n+2)',
    '.pw-meter[data-score=\'3\'] .pw-bar:nth-child(-n+3)',
    '.route-traffic[data-tone="medium"] .route-traffic-dot',
  ].sort(), `--amber gained a solid background on: ${solidBgs.join(', ')}`);
});

/* ------------------------------------------------------- the page furniture */

test('the theme control is the icon alone, not an icon plus a word', () => {
  // The topbar printed "Midnight" beside the moon. That is the same fact twice,
  // and on a phone it took the width the two account buttons need. The mode is
  // still announced -- aria-label, plus the data-tip tooltip -- so nothing is
  // lost to a screen reader or to a first-time visitor hovering it.
  const topbar = html.slice(html.indexOf('<header class="home-topbar">'),
    html.indexOf('</header>', html.indexOf('<header class="home-topbar">')));
  assert.doesNotMatch(topbar, /data-theme-badge/,
    'the topbar still renders a theme word beside the icon');
  const trigger = topbar.match(/<button[^>]*data-action="toggle-daylight"[^>]*>/)?.[0];
  assert.ok(trigger, 'the topbar has no theme control');
  assert.match(trigger, /data-tip="Switch between day and night"/,
    'the icon-only control lost its tooltip');
  // An icon with no visible text needs an explicit name or it is just a picture.
  assert.ok(/aria-label=/.test(trigger) || /data-tip=/.test(trigger),
    'the icon-only control has no accessible name');
});

test('the Settings row says "Theme", not the theme twice', () => {
  // It read: label "Daylight", value "Daylight mode", control: a switch. Three
  // statements of one bit. The switch shows the state; the row names the
  // setting.
  assert.match(views, /label: 'Theme'/,
    "the Settings row no longer names the setting generically");
  assert.doesNotMatch(views, /<span data-theme-badge>\$\{esc\(label\)\}<\/span> mode/,
    'the Settings row still spells out the current mode beside its own switch');
});

test('the six-screen tour gives each screen its own colour', () => {
  // Six identical cards in one colour is what this section used to be. Each
  // card now carries a tone, and the tone is a token so both themes get their
  // own version rather than one palette bleeding into the other.
  const tour = html.slice(html.indexOf('id="home-tour"'), html.indexOf('id="home-why"'));
  // data-screen, not data-tone: .avatar owns a bare data-tone="1".."6" ramp and
  // two systems on one attribute name is a collision waiting to happen.
  const screens = [...tour.matchAll(/data-screen="(\d)"/g)].map((m) => m[1]);
  assert.deepEqual(screens, ['1', '2', '3', '4', '5', '6'],
    'the six tour cards do not each carry a distinct screen number');
  // Every screen a card can name must have a rule, or the card silently falls
  // back to screen 1 and two cards share a colour.
  const homeCss = read('public/styles/home.css');
  for (const n of new Set(screens)) {
    assert.ok(homeCss.includes(`.home-tour-card[data-screen='${n}']`),
      `no colour rule for tour card ${n}`);
  }
});

test('every tour tone is contrast-checked against its own wash', () => {
  // The icon and the spine sit on the card's own colour at low alpha, so the
  // number that matters is against that blend, not against the flat card. A
  // colour that clears 4.5:1 on white can fail once its own wash is behind it.
  for (const themeName of ['midnight', 'daylight']) {
    const block = themeBlock(themeName);
    const wash = Number(block.match(/--wash-screens:\s*([\d.]+)/)?.[1]);
    assert.ok(wash > 0 && wash < 1, `${themeName} has no usable --wash-screens`);
    const card = block.match(/--surface-2:\s*(#[0-9a-f]{6})/i)[1];
    for (let i = 1; i <= 6; i += 1) {
      const tone = block.match(new RegExp(`--tone-screens-${i}:\\s*(#[0-9a-f]{6})`, 'i'))?.[1];
      assert.ok(tone, `${themeName} is missing --tone-screens-${i}`);
      const r = contrast(tone, blend(tone, wash, card));
      assert.ok(r >= 4.5,
        `--tone-screens-${i} (${tone}) is only ${r.toFixed(2)}:1 on its own wash in ${themeName}`);
    }
  }
});

test('every tour card is tinted behind its text, not left white', () => {
  // The complaint this fixes: six cards whose backgrounds were the page colour,
  // with the colour only in an icon and a 3px spine. The tint has to be in the
  // card's *background*, and it has to reach the text area rather than sitting
  // in a corner, or the card still reads white at a glance.
  const homeCss = read('public/styles/home.css');
  const card = homeCss.slice(homeCss.indexOf('.home-tour-card {'));
  const rule = card.slice(0, card.indexOf('\n}'));
  assert.match(rule, /background:[\s\S]*color-mix\(in oklab, var\(--tone\)/,
    'the tour card background does not use its own tone');
  // A flat `var(--surface-2)` background would be the white box again.
  assert.doesNotMatch(rule, /^\s*background:\s*var\(--surface-2\);$/m,
    'the tour card background is the plain surface colour');

  /* And the text on that tint must still be legible. The footnotes used
     --text-3, which measures under 4.5:1 at the strongest part of the tint, so
     they take their own token picked against the tone. */
  /* The footnotes must actually USE that token. Checking only that the token
     exists lets a future edit put --text-3 back on the card and leave a correct
     but unused token behind -- which is exactly what the mutation test for this
     caught on the first pass. */
  const noteRule = homeCss.slice(homeCss.indexOf('.home-tour-note {'));
  assert.match(noteRule.slice(0, noteRule.indexOf('\n}')),
    /color:\s*var\(--screens-note-ink\)/,
    'the tour footnote is not using the ink picked for the tinted card');
  const subRule = homeCss.match(/\.home-tour-head p \{[^}]*\}/)?.[0] ?? '';
  assert.match(subRule, /color:\s*var\(--screens-note-ink\)/,
    'the tour sub-heading is not using the ink picked for the tinted card');

  for (const themeName of ['midnight', 'daylight']) {
    const block = themeBlock(themeName);
    const ink = block.match(/--screens-note-ink:\s*(#[0-9a-f]{6})/i)?.[1];
    assert.ok(ink, `${themeName} has no --screens-note-ink`);
    const surface2 = block.match(/--surface-2:\s*(#[0-9a-f]{6})/i)[1];
    for (let i = 1; i <= 6; i += 1) {
      const tone = block.match(new RegExp(`--tone-screens-${i}:\\s*(#[0-9a-f]{6})`, 'i'))[1];
      // Worst case: the peak of the radial tint (15%) over the base tint (4%).
      const corner = blend(tone, 0.15, blend(tone, 0.04, surface2));
      const r = contrast(ink, corner);
      assert.ok(r >= 4.5,
        `footnote ink is only ${r.toFixed(2)}:1 on tone ${i} in ${themeName}`);
    }
  }
});

test('the six-screen section ends in a way out, not a dead end', () => {
  // The heading promises "no dead ends"; ending on the sixth card is one.
  const tour = html.slice(html.indexOf('id="home-tour"'), html.indexOf('id="home-why"'));
  assert.match(tour, /class="home-tour-exit"/,
    'the tour section has no exit');
  const exit = tour.slice(tour.indexOf('class="home-tour-exit"'));
  assert.match(exit, /data-action="home-signup"/,
    'the exit does not lead anywhere');
});

test('every icon the markup references exists in the sprite', () => {
  // A missing symbol renders as nothing at all: no error, no placeholder, just
  // a gap where an icon should be. This shipped once in this very change with
  // #i-grid, so it is now a test.
  const valid = new Set(read('public/js/icons.js').match(/ICON_NAMES\s*=\s*\[([\s\S]*?)\]/)[1]
    .match(/'([a-z0-9-]+)'/g).map((q) => q.replace(/'/g, '')));
  const used = new Set([...html.matchAll(/href="#i-([a-z0-9-]+)"/g)].map((m) => m[1]));
  const missing = [...used].filter((n) => !valid.has(n));
  assert.deepEqual(missing, [], `markup references icons that do not exist: ${missing.join(', ')}`);
});

/* --------------------------------------------------------- the hologram rig */
/*
 * The landing hero's centre — the light-table scene — had a whole holo token
 * set tuned for a dark desk: near-white ink, pale amber route lines, a slate
 * glass face, translucent dark member cards. In Daylight the desk is pale, so
 * the cards were near-black text on near-black frosted glass, the phone label
 * sat at 1.17:1, and the graticule and land were invisible.
 *
 * Nobody noticed because this test file checked the palette broadly and the
 * holo rig specifically never. Worse, the failure mode is not "unreadable" in
 * the way a broken token is: it looks like a deliberate moody overlay, which is
 * exactly what the screenshot this fixes showed.
 *
 * These read the rig by resolving the real token chain — the card's glass over
 * the desk, then the ink over that — rather than comparing tokens to tokens,
 * because every one of these layers is semi-transparent and the failure only
 * exists in the composition.
 */

const rgba = (v) => {
  const s = v.trim();
  let m = s.match(/^rgba?\(\s*([\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)(?:[ ,/]+([\d.]+))?\s*\)$/);
  if (m) return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]];
  m = s.match(/^#([0-9a-f]{6})$/i);
  if (m) return [1, 3, 5].map((i) => parseInt(m[1].slice(i - 1, i + 1), 16)).concat(1);
  if (m === null) {
    m = s.match(/^#([0-9a-f]{3})$/i);
    if (m) return [...m[1]].map((c) => parseInt(c + c, 16)).concat(1);
  }
  throw new Error(`not a colour: ${v}`);
};
/* How a semi-transparent layer actually lands on what is behind it. */
const over = (fg, bg) => [0, 1, 2].map((i) => fg[i] * fg[3] + bg[i] * (1 - fg[3]));
const relLumRgb = (c) => {
  const [r, g, b] = c.map((v) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrastRgb = (a, b) => {
  const [x, y] = [relLumRgb(a), relLumRgb(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
const holoToken = (themeName, name) => {
  const block = themeBlock(themeName);
  const m = block.match(new RegExp(`--${name}:\\s*([^;]+);`));
  if (!m) throw new Error(`${themeName} has no --${name}`);
  return m[1].trim();
};

for (const name of ['midnight', 'daylight']) {
  test(`the hologram scene is legible on ${name}`, () => {
    const desk = rgba(holoToken(name, 'holo-desk'));
    // The member card is the darkest/most opaque thing the text sits on. Its
    // gradient's *first* stop is the one over the desk's darkest end.
    const card = over(rgba(holoToken(name, 'holo-card-a')), desk);
    const text = rgba(holoToken(name, 'text'));
    const text2 = rgba(holoToken(name, 'text-2'));
    const pill = over(rgba(holoToken(name, 'holo-pill')), card);

    for (const [what, ink, bg] of [
      ['member name', text, card],
      ['where / when', text2, card],
      ['ETA pill', text, pill],
      ['readout sub-line', text2, card],
    ]) {
      const r = contrastRgb(ink, bg);
      assert.ok(r >= 4.5,
        `${name}: the ${what} is ${r.toFixed(2)}:1 on the scene — under AA. ` +
        'The card fill and the ink are both theme tokens; one of them was retuned without the other.');
    }

    // The scene is not only text. A route line and the selection ring are
    // state, so they answer to the 3:1 non-text threshold, not 1.5:1 "is it
    // slightly different from the background".
    const route = over(rgba(holoToken(name, 'holo-route')), card);
    assert.ok(contrastRgb(route, card) >= 3,
      `${name}: the route line is ${contrastRgb(route, card).toFixed(2)}:1 on the card, under the 3:1 non-text floor`);

    const ring = over(rgba(holoToken(name, 'holo-card-edge-hot')), card);
    assert.ok(contrastRgb(ring, card) >= 3,
      `${name}: the selected-member ring is ${contrastRgb(ring, card).toFixed(2)}:1 — it cannot mark the selection`);

    // --holo-text is used for small type on the desk and on frosted pills
    // (phone label, compass, globe labels, orrery caption). It has to be legible
    // against the desk it sits on, in whichever direction the theme runs.
    const holoText = rgba(holoToken(name, 'holo-text'));
    const onDesk = contrastRgb(holoText, desk);
    assert.ok(onDesk >= 4.5,
      `${name}: --holo-text is ${onDesk.toFixed(2)}:1 on the desk — the phone label and globe captions are unreadable`);
  });
}


