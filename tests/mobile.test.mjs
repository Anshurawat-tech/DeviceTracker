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
import { JSDOM } from 'jsdom';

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
  // At 360px the hero was three depth planes, three beams, three glass cards
  // and a phone in ~350px. Shrinking them still collided, so the scene
  // simplifies: the two outer cards and the phone go, the arc becomes one card,
  // and the tilt is flattened because a rotated panel clips its own corners at
  // this width. The map face keeps its angle — that is the projection.
  const small = home.match(/@media \(max-width: 620px\) \{([\s\S]*?)\n\}/);
  assert.ok(small, 'there is no phone breakpoint for the hero');
  assert.match(small[1], /\.home-3d \{[^}]*transform: none/,
    'the hero card is still tilted 3D at phone width, which clips its corners');
  assert.match(small[1], /\.card-left, \.card-right \{ display: none; \}/,
    'the curved card arc is still crammed onto a phone');
  assert.match(small[1], /\.hgo-phone \{ display: none; \}/,
    'the phone mock is still crowding the phone-width hero');
  assert.match(small[1], /\.card-center \{[^}]*transform: none/,
    'the remaining card is still rotated at phone width');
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

test('the live map fills the window instead of leaving an empty strip', () => {
  // The map view used to be a single column of stacked cards, and then briefly it
  // was a flex layout that collapsed: `.map-shell` was given `height: auto` so
  // that `flex: 1` could size it, but the shell has NO intrinsic content height.
  // Leaflet's containers are `position: absolute; inset: 0`, and out-of-flow
  // children contribute nothing, so `auto` resolved to 0 and only the 320px
  // `min-height` kept the map visible — leaving a strip of empty page underneath.
  //
  // The fix is a chain of definite heights from the window down to the shell, so
  // that `flex: 1` actually has something to resolve against.

  // 1. Two columns on desktop: map flexible, rail fixed.
  const wide = app.match(/@media \(min-width: 900px\) \{\s*\/\*[^*]*\*\/\s*\.map-layout \{ ([^}]*)\}/);
  assert.ok(wide, 'no desktop breakpoint for .map-layout');
  // The rail width is asserted as a range, not a fixed pair: it was widened from
  // 300-360 to 380-440 so the location card's three actions fit on one line and
  // member names stop truncating. A hardcoded pair here fails on every deliberate
  // change to the split, which is not what this assertion is about.
  const cols = wide[1].match(/grid-template-columns: minmax\(0, 1fr\) minmax\((\d+)px, (\d+)px\)/);
  assert.ok(cols, 'the map and the rail are not two columns on desktop');
  assert.ok(Number(cols[1]) >= 380, `the rail collapsed to ${cols[1]}px, which overflows the location actions`);

  // 2. The base rule must have a definite height, not merely a max-height. This is
  //    what the shell and the rail are percentage-sized and stretched against.
  const base = app.match(/^\.map-layout \{([\s\S]*?)\n\}/m);
  assert.ok(base, '.map-layout has no rule');
  assert.match(base[1], /\n\s*height: var\(--map-h\)/, 
    '.map-layout has no definite height, so everything inside it is sized from nothing');

  // 3. The shell must never be `height: auto` outside the flex chain, or it
  //    collapses to its min-height. Guard the base .map-shell rule directly.
  const shell = app.match(/^\.map-shell \{([^}]*)\}/m);
  assert.ok(shell, '.map-shell has no base rule');
  assert.ok(!/height:\s*auto/.test(shell[1]),
    '.map-shell base height is auto, which collapses the map: its Leaflet children are absolutely positioned');

  // 4. The window-height chain: shell -> app-main -> view -> map-side -> layout,
  //    each with a definite height. Without `100dvh` on .shell the 1fr row has no
  //    height, and without `flex: 1` on #map-side the layout is sized by content.
  assert.match(app, /\.shell:has\(#view-map:not\(\[hidden\]\) \.map-layout\) \{[^}]*height: 100dvh/,
    'the shell is not pinned to the viewport on the map view');
  assert.match(app, /#map-side \{[^}]*flex: 1 1 auto/,
    '#map-side does not fill the space the page head leaves');

  // 5. `:not([hidden])` is load-bearing: switchView() toggles `hidden` and never
  //    empties #map-side, so a bare `:has(.map-layout)` stays true for the rest of
  //    the session and would pin the shell on every other view too.
  //
  //    The selector has to be read with balanced parentheses: `[^)]*` stops at the
  //    first `)`, which is inside `:not([hidden])`, and truncates every selector
  //    before the part the assertion is about. That produced a false failure that
  //    looked like a real one.
  const hasSelectors = [...app.matchAll(/\.shell:has\(/g)].map((m) => {
    let i = m.index + m[0].length;
    let depth = 1;
    while (i < app.length && depth > 0) {
      if (app[i] === '(') depth++;
      else if (app[i] === ')') depth--;
      i++;
    }
    return app.slice(m.index, i);
  });
  assert.ok(hasSelectors.length > 0, 'no :has() chain for the map view');
  for (const sel of hasSelectors) {
    assert.match(sel, /#view-map:not\(\[hidden\]\)|#view-overview:not\(\[hidden\]\)/,
      `:has() chain is not scoped to a visible view: ${sel.slice(0, 90)}`);
  }

  // 6. The rail scrolls internally, so a long member list cannot push the page.
  assert.match(app, /\.map-rail \{[^}]*overflow-y: auto/, 'the rail does not scroll internally');
  assert.match(app, /\.map-rail-members \{[^}]*flex: 1 1 auto/,
    'the member list does not absorb the leftover rail height, leaving a gap');
});

test('the map refresh control sits above the map, not beside the page head', () => {
  // It was a button in the page head's right-hand column: an action on the map,
  // parked in the page's own header, a long way from the thing it refreshes at
  // wide widths. It now lives in a bar attached to the map stage.
  const views = fs.readFileSync(path.join(ROOT, 'public/js/views.js'), 'utf8');
  const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');

  assert.match(views, /class="map-stage-bar"[\s\S]{0,400}?data-action="refresh"/,
    'the map stage has no bar containing the refresh action');
  // Scoped to the live map section: other views legitimately have a Refresh
  // button in their own page head (the dashboard does), so an unscoped match
  // reads a correct page as a broken one.
  const mapSection = html.slice(html.indexOf('id="view-map"'), html.indexOf('id="view-members"'));
  assert.ok(mapSection.length > 0, 'the live map section is missing from index.html');
  assert.ok(!/data-action="refresh"\s*>\s*(<svg[^>]*>[\s\S]*?<\/svg>)?\s*Refresh map/.test(mapSection),
    'the refresh button is still in the live map page head');

  // The stage must be a column so the bar does not eat the map's height, and
  // the slot must be able to shrink or the page overflows on a short window.
  const noComments = app.replace(/\/\*[\s\S]*?\*\//g, '');
  assert.match(noComments, /\.map-stage \{[^}]*display: flex; flex-direction: column/,
    'the map stage is not a flex column, so the bar adds to the page height');
  assert.match(noComments, /\.map-stage-bar \{[^}]*flex: 0 0 auto/,
    'the refresh bar can grow and steal height from the map');
  assert.match(noComments, /\.map-stage > #map-view-slot \{[^}]*flex: 1 1 auto; min-height: 0/,
    'the map slot cannot shrink, so the bar pushes the map past the window');
});

test('the route line is a solid blue line, not a dotted trail', () => {
  // `dashArray: '1 8'` is a 1px dash every 8px: a row of dots. On a map that
  // reads as footprints or a breadcrumb of where someone has already been, which
  // is the opposite of what a route to a target means. Same for MapLibre's
  // `'line-dasharray': [0.2, 2]`.
  const route = fs.readFileSync(path.join(ROOT, 'public/js/route-ui.js'), 'utf8');
  // Strip both comment styles: a comment *explaining* why the dash was wrong
  // must not read as a dash declaration. That false positive has cost this
  // suite a round before, in the CSS.
  const noComments = route
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');

  assert.ok(!/dashArray/.test(noComments),
    'the Leaflet route line is still dashed/dotted');
  assert.ok(!/line-dasharray/.test(noComments),
    'the MapLibre route line is still dashed/dotted');

  // Blue core, white casing, soft halo — three layers on each engine.
  assert.match(noComments, /drawLeafletRoute\(L, map, route, \{ color = '#2563eb'/,
    'the Leaflet route is not the solid blue core colour');
  assert.match(noComments, /return \{ halo, casing, line \}/,
    'the Leaflet route has no white casing, so it disappears on a dark basemap');
  assert.match(noComments, /for \(const layer of \[drawn\.halo, drawn\.casing, drawn\.line\]\)/,
    'the casing layer is never removed, so the next route leaves a white line behind');

  // MapLibre: all three layers added, all three removed.
  for (const id of ['-halo', '-casing', 'LAYER_LINE,']) {
    assert.ok(noComments.includes(id), `the MapLibre stack is missing its ${id} layer`);
  }
  assert.match(noComments, /for \(const id of \[`\$\{LAYER_LINE\}-halo`, `\$\{LAYER_LINE\}-casing`, LAYER_LINE\]\)/,
    'MapLibre clears only some of its route layers');

  // The panel reports the time, and says honestly what it knows about traffic.
  assert.match(noComments, /export function trafficStrip/,
    'the route panel has no time/traffic summary');
  assert.match(noComments, /not live/, 'the panel claims live traffic the engine cannot provide');
  assert.match(noComments, /Traffic does not apply/,
    'the panel shows a traffic band for walking and cycling, where it means nothing');
});

test('the dashboard no longer offers to install the app', () => {
  // The install prompt was a card in the dashboard's right column. The same
  // action stays in Account settings; the dashboard reads as the family state,
  // not a changelog of ways to install.
  const views = fs.readFileSync(path.join(ROOT, 'public/js/views.js'), 'utf8');
  assert.ok(!/overview-install/.test(views),
    'the dashboard still renders the install card');
  assert.ok(!/Install FamilyCircle/.test(views),
    'the dashboard still advertises installing the app');
  // ...but the capability must still exist somewhere.
  assert.match(views, /action: 'open-install'/,
    'installing the app is no longer offered anywhere');
});

test('the live map gives the rail a real width', () => {
  // The rail holds two cards. At 300-360px it was the map that took every spare
  // pixel, and the location card's three actions did not fit on one line.
  const noComments = app.replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = noComments.match(/\.map-layout \{ grid-template-columns: minmax\(0, 1fr\) minmax\((\d+)px, (\d+)px\)/);
  assert.ok(rule, 'the map/rail split is not the expected two-column grid');
  const min = Number(rule[1]);
  assert.ok(min >= 380, `the rail collapses to ${min}px, which the location actions overflow`);
  // Scoped to .map-layout: the dashboard's own .grid-dash is also 300-360px, and
  // that column holds different cards with different content.
  assert.ok(!/\.map-layout \{[^}]*minmax\(300px, 360px\)/.test(noComments),
    'the map rail is still 300-360px');
});

test('the live map rail gives its leftover height to the member list', () => {
  // The rail is one column, ~616px tall at 1280x800, holding two cards. The
  // current-location card grew to 475px — a full displayName plus four rows of
  // label-above-value in the address block — which left the member list ~56px of
  // usable rows. "On the map" was present and unreadable.
  //
  // Two things have to hold: the location card has to be short (dense), and the
  // member list has to be the item that absorbs the height. Without the second,
  // shortening the card just leaves a gap under the list instead of filling it.
  const noComments = app.replace(/\/\*[\s\S]*?\*\//g, '');

  // Dense: one line per tile, one line per address part, actions on one row.
  assert.match(noComments, /\.card-dense \.loc-item \{[^}]*display: flex/,
    'the dense location tiles are still two-line blocks');
  assert.match(noComments, /\.card-dense \.addr-part \{[^}]*display: flex/,
    'the dense address parts still stack label above value');
  assert.match(noComments, /\.card-dense \.card-body > \.row \{[^}]*flex-wrap: nowrap/,
    'the dense actions wrap onto a second row, costing 36px each time');

  // The member list absorbs the leftover, the location card does not.
  assert.match(noComments, /\.map-rail > \.map-rail-members \{[^}]*flex: 1 1 auto/,
    'the member list cannot absorb the rail\'s leftover height, so the rail will have a gap under it');
  assert.match(noComments, /\.map-rail > \* \{[^}]*flex: 0 0 auto/,
    'the location card is allowed to grow, competing with the member list');

  // The rail must actually ask for the dense variant.
  const views = fs.readFileSync(path.join(ROOT, 'public/js/views.js'), 'utf8');
  assert.match(views, /currentLocationCard\(\{ compact: true, dense: true \}\)/,
    'the live map renders the full-size location card, which starves the member list');

  // Dense drops the redundant full address label (the parts below repeat it) but
  // must not drop any *data*. The four parts and the coordinate tiles stay.
  assert.match(views, /\$\{dense \? '' : `<span class="addr-sub">/,
    'dense still renders the displayName that the address parts already spell out');
  for (const field of ['Latitude', 'Longitude', 'Accuracy', 'Last updated']) {
    assert.ok(views.includes(`<dt>${field}</dt>`), `the location card no longer shows ${field}`);
  }
  for (const part of ['Road', 'Colony', 'City', 'PIN']) {
    assert.ok(views.includes(`<span>${part}</span>`), `the address block no longer shows ${part}`);
  }
});

test('the location card is sized by its column, not by the window', () => {
  // This card only ever renders in a column capped at 360px — the dashboard's
  // right stack and the live map's rail. It used to switch its 4-tile grid on
  // `@media (min-width: 640px)`, a viewport query, so on any desktop screen it
  // went four-across inside ~284px of card body: 63.5px per tile, 39.5px of text
  // room for a coordinate that needs ~78px and a label that needs ~86px. Every
  // value was clipped by that element's own `text-overflow: ellipsis`.
  //
  // A viewport query cannot answer a question about a 320px column, so the rule
  // must now be container-based. Assert the absence of the bad rule and the
  // presence of the good one — a stray `@media` reintroducing 4 columns is the
  // exact regression this guards.
  const noComments = app.replace(/\/\*[\s\S]*?\*\//g, '');

  const viewportFour = noComments.match(/@media[^{]*\{[^}]*\.loc-grid[^}]*\}/g) || [];
  assert.equal(viewportFour.length, 0,
    'the location grid switches columns on a viewport query, but it only ever lives in a <=360px column');

  assert.match(noComments, /\.loc-grid \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/,
    'the location grid must default to two columns, which is what fits 284px');

  // The container must be declared, or the @container rule never matches.
  assert.match(noComments, /\{[^}]*container-type: inline-size/,
    'nothing declares a container, so the container query for 4 tiles can never match');
  assert.match(noComments, /@container \(min-width: 560px\)[\s\S]{0,200}?\.loc-grid/,
    'the 4-column layout is not gated on container width');

  // The address parts read as one sentence when inline; the label must be a
  // caption above its value, one part per row.
  assert.match(noComments, /\.addr-parts \{[^}]*grid-template-columns: 1fr/,
    'the address parts are still an inline wrap, which reads as one run-on sentence');
  assert.match(noComments, /\.addr-part span \{[^}]*text-transform: uppercase/,
    'the address label is not styled as a caption');
});

test('the dashboard grows to fill a tall window but never crushes the map', () => {
  // The dashboard is content-sized, which fails in both directions: too short and
  // it leaves a band of empty page under the footer, too tall and the footer is
  // pushed off-screen. It now grows into leftover height, but only where there is
  // room — a forced fill would squeeze the map to ~340px on a 1280x800 laptop,
  // because the right column needs ~456px of its own.
  //
  // The first version of this fix shipped three selectors that matched NOTHING,
  // and a regex over the stylesheet could not see it: the text of the rule was
  // perfect, the DOM it addressed did not exist. So this test now builds the real
  // rendered tree — `renderOverview()`'s markup with `attachMap()`'s injected card
  // — and asserts, for every link in the chain, the property that carries the
  // height *and* the flex container that makes it meaningful.

  // Unwrap the :has() block: jsdom drops both @supports and @media rule bodies, so
  // vendoring the block in would silently assert nothing. Strip the two at-rules
  // and keep the declarations, then let the real cascade decide.
  const block = app.slice(app.indexOf('@supports selector(:has(*))'));
  const inner = block.slice(0, block.indexOf('.card-header-end {'));
  // The two closing braces that belonged to the stripped at-rules have to go too,
  // or the block ends as `} }` and the parser swallows every rule into a stray
  // rule body — which reads as "all my selectors are broken" when the only fault
  // was an unbalanced brace. Assert the balance so this cannot rot silently.
  const unwrapped = inner
    .replace(/@supports selector\(:has\(\*\)\) \{/, '')
    .replace(/@media \(min-width: 1024px\) \{/, '')
    .replace(/\}\s*\}\s*$/, '');
  const opens = (unwrapped.match(/\{/g) || []).length;
  const closes = (unwrapped.match(/\}/g) || []).length;
  assert.equal(opens, closes, `the unwrapped dashboard block is unbalanced (${opens} open, ${closes} close)`);

  // The base sheet comes along too: `display: grid` on `.grid-dash` lives in the
  // `.grid` utility, not in the chain, and judging the chain against a tree that
  // never got the base declarations would fail on rules that are actually fine.
  // The unwrapped block is appended last so source order matches the real sheet.
  const stylesheet = `${app}\n${unwrapped}`;

  const dom = new JSDOM(`<!doctype html><html><head><style>${stylesheet}</style></head>
    <body><div id="app-screen" class="shell"><main class="app-main" id="app-main">
      <section class="view" id="view-overview">
        <div class="page-head"><div><h1>Hi</h1></div></div>
        <div id="overview-content" class="stack">
          <div class="stat-grid"></div>
          <div class="grid grid-dash">
            <div class="card card-map">
              <div class="card-header"><h2>Family map</h2></div>
              <div id="overview-map-slot" data-mini="true">
                <div class="map-card" id="map-card">
                  <div class="map-toolbar"></div>
                  <div class="map-shell" id="map-shell"></div>
                </div>
              </div>
            </div>
            <div class="stack">
              <div class="card" id="pending"></div>
              <div class="card" data-grow><div class="card-body"></div></div>
              <div class="install-card" id="overview-install"></div>
            </div>
          </div>
          <div class="card dash-foot"></div>
        </div>
      </section></main></div></body></html>`);
  const { window } = dom;
  const doc = window.document;
  const cs = (sel) => window.getComputedStyle(doc.querySelector(sel));

  // Two different mechanisms carry the height, and conflating them is how the
  // original bug survived review. The vertical chain is flex; the grid row is a
  // grid, and its cells fill the row by `align-items: stretch` rather than by
  // flex properties — so a `flex` on `.card-map` is inert there, and asserting it
  // would be testing a fiction.
  //
  // flex-basis is not asserted: jsdom lays nothing out, so `0%` and `auto` both
  // serialise to ''. The container and the shrink factor carry the real meaning.
  const flexChain = [
    ['#app-main', 'the app main column'],
    ['#view-overview', 'the dashboard section'],
    ['#overview-content', 'the dashboard content stack'],
    ['#overview-map-slot', 'the map slot'],
    ['#overview-map-slot > #map-card', 'the map card attached by attachMap()'],
  ];
  for (const [sel, label] of flexChain) {
    const el = doc.querySelector(sel);
    assert.ok(el, `${label} (${sel}) is not in the dashboard tree at all`);
    const style = window.getComputedStyle(el);
    assert.equal(style.display, 'flex',
      `${label} (${sel}) is not a flex container, so flex on its child is inert`);
    if (sel !== '#app-main') {
      assert.equal(style.flexGrow, '1', `${label} (${sel}) cannot absorb leftover height`);
      assert.equal(style.flexShrink, '1', `${label} (${sel}) cannot give height back on a short window`);
    }
  }

  // The grid must stay a grid — it is the two-column dashboard — while still being
  // the one flex item that grows to fill the window.
  const grid = cs('.grid-dash');
  assert.equal(grid.display, 'grid', 'the dashboard grid stopped being a grid');
  assert.equal(grid.flexGrow, '1', 'the dashboard grid cannot absorb leftover height');
  assert.equal(grid.alignItems, 'stretch', 'the map card would not fill the grid row');

  // The map card is the grid cell: it is a flex column so its own child (the slot)
  // can absorb the row height that grid stretch hands it.
  const cardMap = cs('.card-map');
  assert.equal(cardMap.display, 'flex', 'the map card is not a flex column, so the slot cannot fill it');
  assert.equal(cardMap.flexDirection, 'column', 'the map card flexes the wrong way');

  // The leaves that must NOT absorb height, or they steal it from the map.
  assert.equal(cs('#view-overview > .page-head').flex, '0 0 auto',
    'the page head can absorb growth — it is a child of #view-overview, not of #overview-content');
  assert.equal(cs('#overview-content > .stat-grid').flex, '0 0 auto', 'the stat tiles can absorb growth');
  assert.equal(cs('.dash-foot').flex, '0 0 auto', 'the footer can absorb growth');
  assert.equal(cs('#overview-map-slot #map-card .map-toolbar').flex, '0 0 auto',
    'the map toolbar competes with the map for height');

  // The map keeps a real floor: its own children are absolutely positioned, so an
  // auto height with no min-height collapses the map to nothing.
  const shell = cs('#overview-map-slot .map-shell');
  assert.equal(shell.minHeight, '400px', 'the dashboard map has no height floor and can collapse');
  assert.equal(shell.height, 'auto', 'the map shell is pinned to a fixed height instead of taking the row');
  assert.equal(shell.flexGrow, '1', 'the map does not fill the height its card was given');

  // Right column: the current-location card absorbs the leftover height. It is
  // marked explicitly — an install card renders after it conditionally, so any
  // positional rule (`:last-child`, `:last-of-type`) stops matching depending on
  // whether the install prompt fires. The shipped version used `:last-of-type`,
  // which matches on tag: the last div is the install card, so it matched nothing.
  const grow = doc.querySelector('#overview-content .grid-dash > .stack > [data-grow]');
  assert.ok(grow, 'no card claims the right column\'s leftover height');
  assert.equal(window.getComputedStyle(grow).flexGrow, '1',
    'the right column\'s growth card cannot absorb the leftover height');
  assert.equal(window.getComputedStyle(grow.querySelector('.card-body')).overflowY, 'auto',
    'the growth card clips instead of scrolling its own body');

  // The real markup must actually carry that hook — the tree above is modelled on
  // renderOverview(), so assert the source agrees with the model.
  const views = fs.readFileSync(path.join(ROOT, 'public/js/views.js'), 'utf8');
  assert.match(views, /currentLocationCard\(\{ compact: true, grow: true \}\)/,
    'the dashboard does not mark its current-location card as the growth card');
  assert.match(views, /\$\{grow \? ' data-grow' : ''\}/,
    'currentLocationCard cannot emit the data-grow hook the CSS keys on');

  // The sharing card's status rows are what made the right column too tall for a
  // laptop; the dashboard must ask for the compact variant.
  assert.match(views, /sharingControlCard\(\{ variant: 'compact' \}\)/,
    'the dashboard renders the full sharing card, which overflows a laptop window');
});
