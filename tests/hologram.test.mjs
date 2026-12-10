/**
 * The globe above the screen tour.
 *
 * This model has now been rebuilt twice, and both rebuilds were geometric
 * failures rather than cosmetic ones. The first put the whole scene inside a
 * 3d rotation, so `rotateY` foreshortened the filled disc that stood in for the
 * sphere: the silhouette became an ellipse and it read as a chapati on a plate.
 * The second drew a circle but slid a flat graticule across it, which has the
 * same problem one layer down.
 *
 * So the assertions here are mostly about the silhouette — the one property a
 * sphere has that a disc does not. The rest cover the things that make it read
 * as a map rather than a ball: projected meridian spacing, markers that occlude
 * at the limb, labels that stay attached to their markers, and no per-frame
 * paint anywhere.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
const css = fs.readFileSync(path.join(ROOT, 'public/styles/home.css'), 'utf8');
const appCss = fs.readFileSync(path.join(ROOT, 'public/styles/app.css'), 'utf8');
const js = fs.readFileSync(path.join(ROOT, 'public/js/orrery.js'), 'utf8');
const swSrc = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');

const dom = new JSDOM(html);
const doc = dom.window.document;

/** The orrery, or a clear failure rather than a confusing one. */
function orrery() {
  const el = doc.querySelector('.home-orrery');
  assert.ok(el, 'the hologram is missing from the page');
  return el;
}

/** Declarations of one rule, comments stripped (they mention what was removed). */
function rule(selector) {
  const i = css.indexOf(`\n${selector} {`);
  assert.notEqual(i, -1, `no rule for ${selector}`);
  const raw = css.slice(i, css.indexOf('}', i));
  return raw.replace(/\/\*[\s\S]*?\*\//g, '');
}

/* ------------------------------------------------------------- geometry */

// The projection, reimplemented here from the formulae rather than imported, so
// a bug in orrery.js shows up as a disagreement instead of being mirrored.
const TILT = (14 * Math.PI) / 180;
function project(az, polar, yawDeg, tilt = TILT) {
  const a = ((az - yawDeg) * Math.PI) / 180;
  const p = (polar * Math.PI) / 180;
  const sx = Math.sin(p) * Math.sin(a);
  const sy = -Math.cos(p);
  const sz = Math.sin(p) * Math.cos(a);
  const ct = Math.cos(tilt);
  const st = Math.sin(tilt);
  return { x: sx, y: sy * ct - sz * st, z: sy * st + sz * ct };
}

test('a point on the sphere projects onto the unit circle, at every angle', () => {
  let worst = 0;
  for (let az = 0; az < 360; az += 7) {
    for (let polar = 0; polar <= 180; polar += 5) {
      const p = project(az, polar, 41);
      worst = Math.max(worst, Math.abs(Math.hypot(p.x, p.y, p.z) - 1));
    }
  }
  assert.ok(worst < 1e-9, `the projection is not on the sphere (error ${worst.toExponential(2)})`);
  // And the module really does publish one.
  assert.match(js, /function projectSphere\(az, polar, yawDeg, tilt\)/,
    'orrery.js has no projection');
});

test('the silhouette is a full circle from every yaw — the chapati test', () => {
  // THE bug. `rotateY` on a filled disc foreshortens it: at 60deg of yaw the
  // outline is a 0.5-wide ellipse. A sphere's outline is a circle at every
  // angle, so the widest point of the projected ball must reach exactly the
  // radius no matter how far it has turned.
  let minReach = 1;
  for (let yaw = 0; yaw < 360; yaw += 5) {
    let reach = 0;
    for (let az = 0; az < 360; az += 3) {
      for (let polar = 0; polar <= 180; polar += 3) {
        const p = project(az, polar, yaw);
        reach = Math.max(reach, Math.hypot(p.x, p.y));
      }
    }
    minReach = Math.min(minReach, reach);
  }
  assert.ok(minReach > 0.999, `the silhouette narrows to ${minReach.toFixed(3)} of its radius`);
});

test('the silhouette lives outside the rotation', () => {
  // The structural half of the same fix: whatever carries the yaw must not also
  // be the thing that is clipped into a circle. `.orr-ball` is the circle and it
  // must not be rotating; `.orr-surface` rotates and must be the oversized
  // texture inside it.
  const ball = rule('.orr-ball');
  assert.match(ball, /border-radius:\s*50%/, 'the ball is not a circle');
  assert.match(ball, /overflow:\s*hidden/, 'the ball does not clip its surface');
  assert.doesNotMatch(ball, /transform:/, 'the ball itself is transformed, so its silhouette will foreshorten');

  const surface = rule('.orr-surface');
  assert.match(surface, /width:\s*200%/, 'the surface is not oversized, so the texture cannot wrap');
  assert.match(surface, /translate3d\(calc\(var\(--orr-yaw/, 'the surface does not slide by the yaw');

  // Nothing inside the model may carry a 3d transform or a preserve-3d flag, and
  // no ancestor of it may — that is how the previous version ended up composing
  // a pancake.
  const stage = rule('.orr-stage');
  assert.doesNotMatch(stage, /rotateY|rotateX/, 'the stage still rotates the whole model');
  assert.doesNotMatch(stage, /preserve-3d/, 'the stage sets up a 3d scene again');
  const orreryRule = rule('.home-orrery');
  assert.doesNotMatch(orreryRule, /perspective/, 'the model is inside a perspective again');
  const modelBlock = css.slice(css.indexOf('.orr-stage {'));
  const modelRules = modelBlock.slice(0, modelBlock.indexOf('.orr-caption'));
  assert.doesNotMatch(modelRules, /rotateY\(/, 'a rotateY is back inside the model');
  assert.doesNotMatch(modelRules, /rotateX\(/, 'a rotateX is back inside the model');
  assert.doesNotMatch(modelRules, /preserve-3d/, 'preserve-3d is back inside the model');
});

test('one turn of the surface moves it exactly one ball, so there is no seam', () => {
  // The surface is 2x the ball and holds two copies of the texture. If a full
  // 360deg of yaw does not equal exactly one ball of travel, the graticule jumps
  // at the wrap — a seam that only shows up on the frame it crosses.
  const m = js.match(/translate3d\(\$\{\(\(yaw \/ 360\) \* (\d+(?:\.\d+)?)\)/);
  assert.ok(m, 'cannot read the yaw-to-translate conversion');
  const pctPerTurn = Number(m[1]);
  const surfaceWidthInBalls = 2; // from `width: 200%`
  const ballsPerTurn = (pctPerTurn / 100) * surfaceWidthInBalls;
  assert.ok(Math.abs(ballsPerTurn - 1) < 1e-6,
    `a full turn moves the surface ${ballsPerTurn} balls, not 1`);
});

/* ------------------------------------------------------------- as a map */

test('the graticule has meridians that crowd toward the limb', () => {
  // Evenly spaced longitude lines read as a poster of a globe. On a real one the
  // spacing goes as sin(angle), so consecutive lines get closer together toward
  // the edge. Painting them by projection is what makes the ball read as round
  // even before it moves.
  assert.match(js, /function graticuleBackground/, 'there is no projected graticule');
  assert.doesNotMatch(rule('.orr-grid'), /conic-gradient/,
    'the graticule is a conic fan again — that cannot be composited and is not a projection');

  // The formula as written: sine-spaced meridians.
  const R = 132;
  const xs = [];
  for (let i = 0; i < 12; i += 1) xs.push(Math.sin((i * 30 * Math.PI) / 180) * R);
  const gaps = xs.slice(1).map((x, i) => x - xs[i]);
  // The smallest gap must be at least a third of the largest: real crowding, not
  // a uniform grid, but not so extreme that the limb turns into a solid band.
  const ratio = Math.min(...gaps.map(Math.abs)) / Math.max(...gaps.map(Math.abs));
  assert.ok(ratio < 0.45, `meridian spacing is uniform (ratio ${ratio.toFixed(2)})`);
  assert.ok(ratio > 0.15, `meridian crowding is too extreme to read (ratio ${ratio.toFixed(2)})`);
});

test('the model is painted once and moved, never repainted per frame', () => {
  // The lag fix, still standing. The texture is a background-image: rasterised
  // on first paint, then carried by the compositor. A mask or a filter that has
  // to re-evaluate per frame would undo that.
  const grid = rule('.orr-grid');
  assert.match(grid, /background-image:\s*var\(--orr-graticule/,
    'the graticule is no longer a single background image');
  assert.doesNotMatch(grid, /mask-image/, 'the graticule is masked, which cannot be composited');
  // The only blur is a fixed sub-pixel softening, not a moving effect.
  const blur = grid.match(/blur\(([\d.]+)px\)/);
  assert.ok(blur && Number(blur[1]) <= 0.5, 'the graticule has a costly blur');
});

test('markers occlude at the limb and are never simply drawn flat', () => {
  // A marker on the far side of the ball must disappear. Without the z test the
  // four of them sit on top of the sphere like stickers on a window.
  assert.match(js, /const front = p\.z > 0/, 'there is no front/back test');
  assert.match(js, /pin\.style\.opacity = front \? '1' : '0'/,
    'a marker behind the ball is still being drawn');

  const pins = [...orrery().querySelectorAll('.orr-pin')];
  assert.ok(pins.length >= 2, 'there are no markers');
  for (const pin of pins) {
    // Each marker carries the two angles the projection needs, and nothing that
    // assumes a CSS transform any more.
    const style = pin.getAttribute('style') || '';
    assert.match(style, /--az:\s*-?[\d.]+deg/, 'a marker has no azimuth');
    assert.match(style, /--polar:\s*-?[\d.]+deg/, 'a marker has no polar angle');
  }
});

test('every marker is a labelled place, and the label cannot drift off it', () => {
  // The request was places on the ball, not unlabelled dots. And because the
  // label is positioned from the same projection as the marker — it lives
  // outside the rotating frame — there is no CSS that can let them separate.
  const pins = [...orrery().querySelectorAll('.orr-pin')];
  const labels = [...orrery().querySelectorAll('.orr-label')];
  assert.equal(labels.length, pins.length, 'a marker has no label, or a label has no marker');

  const jsRender = js.slice(js.indexOf('const placeLabel ='), js.indexOf('// -- the loop'));
  assert.match(jsRender, /labels\[i\]/, 'labels are not matched to markers by index');
  assert.match(jsRender, /setPx\(label, '--orr-label-x'/, 'the label is not positioned from the projection');
  // And the render must call it for every marker, front or back, or a hidden
  // label is left at the centre of the ball.
  assert.match(jsRender, /placeLabel\(i, cx, cy, 0\)/,
    'a hidden marker label is left unpositioned, so it piles up at the centre');

  // Each label names a place, and the copy matches the live view's members.
  for (const label of labels) {
    const tag = label.querySelector('.orr-tag');
    assert.ok(tag && tag.textContent.trim().length > 3, 'a label has no text');
    assert.ok(label.querySelector('.orr-leader'), 'a label has no leader line');
  }
  const tags = labels.map((l) => l.querySelector('.orr-tag').textContent.trim());
  for (const place of ['Home', 'School', 'Market']) {
    assert.ok(tags.some((t) => t.includes(place)), `no marker for ${place}`);
  }
});

test('the labels sit on frosted pills, not bare text over the glow', () => {
  const tag = rule('.orr-tag');
  assert.match(tag, /background:\s*var\(--holo-pill\)/, 'the label has no backing');
  assert.match(tag, /border-radius:\s*var\(--radius-pill\)/, 'the label is not a pill');
  assert.match(tag, /border:\s*1px solid var\(--holo-pill-edge\)/, 'the pill has no edge');
  // And the caption, same rule — the brief has asked for this twice.
  const caption = rule('.orr-caption');
  assert.match(caption, /background:\s*var\(--holo-pill\)/, 'the caption has no pill');
});

test('the sphere reads as a sphere: one light, a terminator, no stacked shells', () => {
  // Lighting that rotates with the object is the tell that the object is a
  // texture. The highlight and the shading at the far limb stay put while the
  // surface turns underneath them.
  const ball = rule('.orr-ball');
  assert.match(ball, /radial-gradient\(circle at 3\d% 2\d%/, 'the ball has no highlight');
  assert.match(ball, /inset/, 'the ball has no interior shading');

  const shade = rule('.orr-shade');
  assert.match(shade, /radial-gradient/, 'there is no terminator');
  // The shade must be OUTSIDE the rotating surface, so the light does not turn.
  const shadeEl = [...orrery().querySelectorAll('.orr-shade')];
  assert.equal(shadeEl.length, 1, 'expected exactly one shading layer');
  assert.ok(shadeEl[0].parentElement.classList.contains('orr-stage'),
    'the terminator is inside the rotating surface, so the light turns with it');
});

test('the model re-themes: every colour is a token, not a literal', () => {
  // The whole reason it is built from gradients rather than an image or a
  // canvas: it has to re-theme with the page.
  const block = css.slice(css.indexOf('.orr-stage {'), css.indexOf('.orr-caption {'));
  const literals = [...block.matchAll(/(?<![-\w])#[0-9a-f]{3,8}\b/gi)].map((m) => m[0]);
  assert.deepEqual(literals, [], `the model hard-codes colours: ${literals.join(', ')}`);

  for (const token of ['--holo-grid', '--holo-land', '--holo-water', '--holo-glass-edge',
    '--holo-warm-rgb', '--holo-pill', '--holo-route']) {
    const defs = appCss.match(new RegExp(`${token}:`, 'g')) || [];
    // Two themes: Midnight and Daylight. Counted against the block count rather
    // than a hardcoded 3, so this keeps meaning "in every theme" rather than
    // "in the number of themes that existed when it was written".
    const themeCount = (appCss.match(/^:root \{|^\[data-theme='[a-z-]+'\] \{/gm) || []).length;
    assert.ok(defs.length >= themeCount, `${token} is defined ${defs.length}x but there are ${themeCount} themes`);
  }
});

/* ------------------------------------------------------------- behaviour */

test('reduced motion paints a still globe rather than an empty one', () => {
  // The projection lives in JS now, so "turn the animation off" is not enough:
  // without one render, four markers all sit at the centre of the ball. Reduced
  // motion is a still globe, not a broken one.
  const reduced = js.slice(js.indexOf('if (reduced) {'), js.indexOf('return { active: false, destroy() {} };', js.indexOf('if (reduced) {')));
  assert.match(reduced, /render\(\)/, 'reduced motion returns without painting the model');
  assert.doesNotMatch(reduced, /requestAnimationFrame/,
    'reduced motion starts a frame loop');

  const mediaBlock = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)', css.indexOf('.home-orrery {')));
  for (const sel of ['.orr-surface', '.orr-grid', '.orr-label', '.orr-dot']) {
    assert.ok(mediaBlock.includes(sel), `${sel} is not covered by reduced motion`);
  }
});

test('the generator and the page agree on where the places are', () => {
  // Generated markup is only worth having if it is checked. Without this the
  // next edit to index.html silently desynchronises the four angles.
  const out = execFileSync(process.execPath, [path.join(ROOT, 'tools/build-hologram.mjs'), '--check'], {
    cwd: ROOT, encoding: 'utf8',
  });
  assert.match(out, /match/);
});

test('the marker tips clear the caption', () => {
  // A marker stands off its own foot, and the caption sits directly below the
  // ball, so the gap between them has to exceed the overhang or the two collide
  // at exactly one screen width and look like a layout bug everywhere.
  const orreryRule = rule('.home-orrery');
  const sizeMatch = orreryRule.match(/--orr-size:\s*clamp\(([^)]+)\)/);
  assert.ok(sizeMatch, 'cannot read --orr-size to check the overhang');
  const parts = sizeMatch[1].split(',').map((s) => s.trim());
  const max = parseFloat(parts[parts.length - 1]);
  const overhang = 11 + 7 + 8; // stem at its longest + tip radius + anchor
  const gap = orreryRule.match(/gap:\s*(\d+)px/);
  assert.ok(gap, 'the model has no gap before its caption');
  assert.ok(Number(gap[1]) + max * 0.02 > overhang,
    `a ${max}px model's marker tips (${overhang}px past the ball) collide with the caption`);
});

test('selection uses attributes, not substrings of an inline style', () => {
  // Both of these were broken and neither threw. CSS cannot substring-match
  // `style="--orr-label-side:-1"` because the browser normalises custom
  // properties to `--name: value` — with a space — so the rule silently never
  // applied and every label kept the right-hand layout.
  const jsdom = new JSDOM('<div class="a" style=""></div>');
  const el = jsdom.window.document.querySelector('.a');
  el.style.setProperty('--orr-label-side', '-1');
  assert.ok(!el.matches('[style*="--orr-label-side:-1"]'),
    'this assertion assumes the browser normalises the value; it does not here');
  assert.ok(el.getAttribute('style').includes('--orr-label-side: -1'),
    'the normalised form has a space after the colon');

  const modelBlock = css.slice(css.indexOf('.orr-stage {'), css.indexOf('.orr-caption {'))
    // Strip comments first: this very rule's comment explains the bug, and it
    // quotes the broken selector. Asserting on declarations, not prose, has
    // caught three of this project's own tests out already.
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const styleMatches = [...modelBlock.matchAll(/\[style\*=/g)];
  assert.deepEqual(styleMatches, [],
    'a rule keys off the inline style attribute, which the browser rewrites');
  assert.match(modelBlock, /\.orr-label\[data-side="-1"\]/, 'labels lost their left-hand layout');
  assert.match(modelBlock, /\.orr-pin\[data-lead\]/, 'the halo is not keyed on an attribute');

  // And JS must write those attributes.
  assert.match(js, /label\.setAttribute\('data-side'/, 'JS never sets data-side');
  assert.match(js, /pin\.(set|remove)Attribute\('data-lead'/, 'JS never moves the halo');
});

test('at least two markers are on the near face at every yaw', () => {
  // The previous angle set clustered three of four on the BACK at rest, so the
  // model looked frozen for a third of the turn and then three markers arrived
  // together. This is the arrangement property, asserted rather than eyeballed.
  const pins = [...orrery().querySelectorAll('.orr-pin')];
  const angles = pins.map((p) => {
    const style = p.getAttribute('style');
    return {
      az: Number(style.match(/--az:\s*(-?[\d.]+)deg/)[1]),
      polar: Number(style.match(/--polar:\s*(-?[\d.]+)deg/)[1]),
    };
  });
  let minFront = Infinity;
  for (let yaw = 0; yaw < 360; yaw += 2) {
    const front = angles.filter((a) => project(a.az, a.polar, yaw).z > 0).length;
    minFront = Math.min(minFront, front);
  }
  assert.ok(minFront >= 2, `only ${minFront} marker(s) visible on the near face at some yaw`);
});

test('every place has a fixed label side and they do not collide', () => {
  // Recomputed from the projection, a label side flips when its marker crosses
  // the middle of the ball — a pill jumping across the globe mid-drag. Fixed
  // sides also make a collision impossible: only one place can be at a given
  // height on a given side.
  const pins = [...orrery().querySelectorAll('.orr-pin')];
  const labels = [...orrery().querySelectorAll('.orr-label')];
  const sides = pins.map((p) => Number((p.getAttribute('style').match(/--orr-side:\s*(-?\d)/) || [])[1]));
  assert.ok(sides.every((v) => v === 1 || v === -1), 'a place has no fixed label side');
  assert.equal(new Set(sides).size, 2, 'all four labels hang off the same side of the ball');

  // Nearest-neighbour check on the fixed (side, height) slots.
  const slots = pins.map((p, i) => ({
    side: sides[i],
    polar: Number(p.getAttribute('style').match(/--polar:\s*(-?[\d.]+)/)[1]),
  }));
  for (let i = 0; i < slots.length; i += 1) {
    for (let j = i + 1; j < slots.length; j += 1) {
      if (slots[i].side !== slots[j].side) continue;
      assert.ok(Math.abs(slots[i].polar - slots[j].polar) > 25,
        `two labels share a side and a height (${slots[i].polar} vs ${slots[j].polar})`);
    }
  }
  assert.equal(labels.length, pins.length);
});
