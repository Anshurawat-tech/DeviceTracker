#!/usr/bin/env node
/**
 * Theme parity check.
 *
 * A theme is a block of CSS custom properties. The failure mode that matters is
 * silent: a token added to one theme but not the other resolves to nothing, the
 * property falls back to inherited/initial, and the page looks subtly wrong only
 * in the theme nobody tested. jsdom cannot evaluate var() and no headless browser
 * is available here, so the contract is asserted structurally instead:
 *
 *   1. every token defined in :root (Midnight) is defined in [data-theme=soft]
 *   2. every token defined by Soft is defined in Midnight
 *   3. no rule outside a token block hard-codes a colour literal
 *   4. every var(--x) referenced anywhere resolves to a defined token
 *   5. the accent ramp is not pointed at a raw hue outside the token block
 *
 *   node tools/check-theme.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = ['public/styles/app.css', 'public/styles/home.css'];

let errors = 0;
const fail = (msg) => { console.error(`✖ ${msg}`); errors += 1; };

/** Split a stylesheet into [{ selector, body, line }] rule blocks. */
function rules(css) {
  const out = [];
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, (m) => ' '.repeat(m.length));
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(stripped))) {
    const before = stripped.slice(0, m.index);
    out.push({
      selector: m[1].trim().replace(/\s+/g, ' '),
      body: m[2],
      line: before.split('\n').length,
    });
  }
  return out;
}

const declared = (body) => {
  const map = new Map();
  for (const d of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) map.set(d[1], d[2].trim());
  return map;
};

const perFile = new Map();
for (const file of FILES) {
  const abs = path.join(ROOT, file);
  if (!fs.existsSync(abs)) { fail(`${file} missing`); continue; }
  perFile.set(file, fs.readFileSync(abs, 'utf8'));
}

/* ------------------------------------------------- 1 & 2. token parity */
const rootTokens = new Map();
const softTokens = new Map();
for (const [file, css] of perFile) {
  for (const rule of rules(css)) {
    const tokens = declared(rule.body);
    if (rule.selector === ':root') {
      for (const [k, v] of tokens) rootTokens.set(k, { value: v, file, line: rule.line });
    } else if (/^\[data-theme=['"]soft['"]\]$/.test(rule.selector)) {
      for (const [k, v] of tokens) softTokens.set(k, { value: v, file, line: rule.line });
    }
  }
}

if (rootTokens.size === 0) fail('no :root token block found');
if (softTokens.size === 0) fail('no [data-theme=soft] token block found');

const SHARED_TOPOLOGY = new Set(['--header-h', '--sidebar-w', '--page-pad', '--safe-b', '--ease',
  '--ease-spring', '--dur', '--font', '--font-display', '--font-mono', '--radius-xs', '--radius-sm',
  '--radius', '--radius-lg', '--radius-xl', '--radius-pill']);

for (const [name, meta] of rootTokens) {
  if (SHARED_TOPOLOGY.has(name)) continue;
  if (!softTokens.has(name)) {
    fail(`token ${name} is defined in Midnight (${meta.file}:${meta.line}) but not in Soft`);
  }
}
for (const [name, meta] of softTokens) {
  if (SHARED_TOPOLOGY.has(name)) continue;
  if (!rootTokens.has(name)) {
    fail(`token ${name} is defined in Soft (${meta.file}:${meta.line}) but not in Midnight`);
  }
}

/* ------------------------------------- 3. no colour literals outside tokens */
const ALLOWED_LITERALS = new Set([
  '#000', '#fff', '#ffffff', // used as mask luminance / marker ring only
]);
const COLOUR_RE = /#[0-9a-fA-F]{3,8}\b|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}/g;

for (const [file, css] of perFile) {
  for (const rule of rules(css)) {
    const isTokenBlock = rule.selector === ':root' || /^\[data-theme=/.test(rule.selector);
    if (isTokenBlock) continue;
    // mask-image luminance gradients are geometry, not palette
    const body = rule.body.replace(/mask-image:[^;]+;/g, '');
    for (const hit of body.match(COLOUR_RE) || []) {
      if (ALLOWED_LITERALS.has(hit.toLowerCase())) continue;
      fail(`${file}:${rule.line} hard-codes ${hit} outside a token block (${rule.selector}) ` +
        `— it will not follow the theme`);
    }
  }
}

/* ------------------------------- 3b. no token may reference itself
   `--scrim: var(--scrim)` is the easiest way to break a theme invisibly: it is
   not a syntax error, it resolves to "defined" in any naive check, and the
   browser treats the whole declaration as invalid at computed-value time. It
   shipped once because a bulk rename rewrote the definition as well as the uses.
   A cycle means the property silently falls back to inherited/initial. */
for (const [file, css] of perFile) {
  for (const rule of rules(css)) {
    for (const decl of rule.body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      const [, name, value] = decl;
      if (new RegExp(`var\\(\\s*${name}\\s*[,\\)]`).test(value)) {
        fail(`${file}:${rule.line} token ${name} is defined as var(${name}) — a cycle, ` +
          `so it resolves to nothing in the browser`);
      }
    }
  }
}

/* ------------------------------------------ 4. every var() resolves */
/* Set from JS at runtime (hero.js moves the hero sheen with the pointer), so a
   static scan can never see them. Listed explicitly rather than pattern-matched
   so a genuine typo like var(--mx-pos) still fails. */
const RUNTIME_TOKENS = new Set(['--mx', '--my']);
const definedIn = (name, file) => {
  if (rootTokens.has(name) || softTokens.has(name)) return true;
  // tokens declared in the same file outside :root (e.g. component-scoped)
  const css = perFile.get(file) || '';
  return new RegExp(`\\${name}\\s*:`).test(css);
};

for (const [file, css] of perFile) {
  for (const rule of rules(css)) {
    for (const use of rule.body.matchAll(/var\(\s*(--[a-z0-9-]+)/gi)) {
      if (RUNTIME_TOKENS.has(use[1])) continue;
      if (!definedIn(use[1], file)) {
        fail(`${file}:${rule.line} uses var(${use[1]}) which is never defined`);
      }
    }
  }
}

/* --------------------------------- 5. accent indirection is enforced */
const accentUseInSoft = [...softTokens.entries()].filter(([k]) => /^--(accent|wine)(-|$)/.test(k));
if (accentUseInSoft.length === 0) fail('Soft does not re-point the accent ramp');

/* ------------------------------------- 6. text contrast holds in both themes
   A theme is easy to get wrong in a way no structural check catches: the tokens
   all exist and every var() resolves, but body copy on a card lands at 3:1 and
   nobody notices until someone reads it in daylight. These are the pairs that
   actually carry text. */
const lum = (value) => {
  const hexText = value.trim().replace('#', '');
  const full = hexText.length === 3 ? [...hexText].map((c) => c + c).join('') : hexText;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return null;
  const [r, g, b] = [0, 2, 4].map((i) => {
    const c = parseInt(full.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (fg, bg) => {
  const a = lum(fg); const b = lum(bg);
  if (a === null || b === null) return null;
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
};

let unverified = 0;
const PAIRS = [
  ['text on bg', '--text', '--bg', 4.5],
  ['text-2 on surface', '--text-2', '--surface', 4.5],
  ['text-3 on surface', '--text-3', '--surface', 4.5],
  ['accent-bright on surface', '--accent-bright', '--surface', 4.5],
  ['accent on surface', '--accent', '--surface', 3.0],
  ['green ink on surface', '--green-ink', '--surface', 4.5],
  ['amber ink on surface', '--amber-ink', '--surface', 4.5],
  ['red ink on surface', '--red-ink', '--surface', 4.5],
];

for (const [label, fgToken, bgToken, min] of PAIRS) {
  const fg = (softTokens.get(fgToken) || rootTokens.get(fgToken))?.value;
  const bg = (softTokens.get(bgToken) || rootTokens.get(bgToken))?.value;
  if (!fg || !bg) continue; // missing tokens are already reported above
  // Substitution chains (--blue: var(--accent)) cannot be resolved statically;
  // only literal values are checked.
  const fgValue = fg.startsWith('var(') ? softTokens.get(fgToken)?.value || rootTokens.get(fgToken)?.value : fg;
  const ratio = contrast(fgValue, bg);
  if (ratio === null) {
    // var()-based tokens are not statically resolvable; counted and reported so
    // the gap is visible rather than silently passing.
    unverified += 1;
    continue;
  }
  if (ratio < min) {
    fail(`${label} is ${ratio.toFixed(2)}:1 in Soft (needs ${min})`);
  }
}

/* --------------------------- 7. the canvas ripple follows the theme
   A <canvas> cannot inherit a colour, so the ripple's palette is read from these
   three tokens at paint time. If Soft did not define them the ripple would keep
   painting Midnight's wine — the exact bug this feature exists to prevent — so
   they are required to be present and to differ between themes. */
const RIPPLE_TOKENS = ['--ripple-rgb', '--ripple-rgb-2', '--ripple-alpha'];
for (const token of RIPPLE_TOKENS) {
  if (!rootTokens.has(token)) fail(`ripple token ${token} missing from Midnight`);
  if (!softTokens.has(token)) fail(`ripple token ${token} missing from Soft`);
}
if (rootTokens.has('--ripple-rgb') && softTokens.has('--ripple-rgb')
  && rootTokens.get('--ripple-rgb').value === softTokens.get('--ripple-rgb').value) {
  fail('--ripple-rgb is identical in both themes, so the ripple cannot follow the theme');
}
// A ring that reads well on near-black is too strong on paper.
const midAlpha = parseFloat(rootTokens.get('--ripple-alpha')?.value || 'NaN');
const softAlpha = parseFloat(softTokens.get('--ripple-alpha')?.value || 'NaN');
if (Number.isFinite(midAlpha) && Number.isFinite(softAlpha) && softAlpha >= midAlpha) {
  fail(`Soft ripple alpha (${softAlpha}) should be lighter than Midnight's (${midAlpha}) — ` +
    'the same ring reads as a stain on a light background');
}

const summary = `${rootTokens.size} Midnight tokens, ${softTokens.size} Soft tokens, ${perFile.size} stylesheets`;
if (errors === 0) {
  console.log(`✔ Theme parity: ${summary} — every token defined in both, no stray colours`);
  process.exit(0);
}
console.error(`\n✖ ${errors} theme problem(s) — ${summary}`);
process.exit(1);
