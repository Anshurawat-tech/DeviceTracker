#!/usr/bin/env node
/**
 * Copies the front-end vendor assets out of node_modules into public/vendor.
 *
 * Why: Express serves /vendor/* straight out of node_modules at runtime, which is
 * fine on a VPS but invisible to a static file host. Vercel only publishes files
 * that exist in the project before the build, so without this step every
 * /vendor/leaflet and /vendor/maplibre request 404s on Vercel and the map library
 * never loads. Materialising the files means the same paths work whether they are
 * served by Express or by Vercel's CDN.
 *
 * Runs automatically from `npm run build` (which `npm start` does not need) and
 * can be re-run any time dependencies change.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const VENDOR = path.join(ROOT, 'public', 'vendor');
const NM = path.join(ROOT, 'node_modules');

const copyDir = (from, to, filter) => {
  if (!fs.existsSync(from)) return 0;
  fs.mkdirSync(to, { recursive: true });
  let n = 0;
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) {
      n += copyDir(src, dest, filter);
      continue;
    }
    if (filter && !filter(entry.name)) continue;
    fs.copyFileSync(src, dest);
    n += 1;
  }
  return n;
};

const copyFile = (from, to) => {
  if (!fs.existsSync(from)) return 0;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  return 1;
};

/**
 * Copy only what the page actually requests. Shipping whole dist folders is
 * ~13 MB (sourcemaps, unminified duplicates, Cyrillic/Greek font subsets); the
 * real page needs four files plus a handful of weights and the marker images.
 */
const LEAF = path.join(NM, 'leaflet', 'dist');
const MAPL = path.join(NM, 'maplibre-gl', 'dist');

let copied = 0;

// Leaflet: the two files index.html links, plus its marker shadow/layers images.
copied += copyFile(path.join(LEAF, 'leaflet.js'), path.join(VENDOR, 'leaflet', 'leaflet.js'));
copied += copyFile(path.join(LEAF, 'leaflet.css'), path.join(VENDOR, 'leaflet', 'leaflet.css'));
copied += copyDir(path.join(LEAF, 'images'), path.join(VENDOR, 'leaflet', 'images'));

// MapLibre: the two files index.html links. It has no external image assets.
copied += copyFile(path.join(MAPL, 'maplibre-gl.js'), path.join(VENDOR, 'maplibre', 'maplibre-gl.js'));
copied += copyFile(path.join(MAPL, 'maplibre-gl.css'), path.join(VENDOR, 'maplibre', 'maplibre-gl.css'));

// Fonts: only the latin normal weights that public/styles/fonts.css references.
// Both formats are copied because every @font-face declares woff2 and woff.
// Derived from stylesheets rather than hardcoded so adding a face means editing
// fonts.css and nothing else. Each family has its own source directory.
const FACES = [
  { pkg: 'inter', family: 'inter' },
  { pkg: 'poppins', family: 'poppins' },
];
const css = fs.readFileSync(path.join(ROOT, 'public', 'styles', 'fonts.css'), 'utf8');
let fontFiles = 0;
for (const face of FACES) {
  const weights = new Set(
    [...css.matchAll(new RegExp(`${face.family}-latin-(\\d+)-normal\\.woff2`, 'g'))].map((m) => m[1]),
  );
  if (weights.size === 0) continue; // family not used yet
  const dir = path.join(NM, '@fontsource', face.pkg, 'files');
  if (!fs.existsSync(dir)) {
    console.error(`✖ vendor: ${face.pkg} is referenced by fonts.css but not installed.`);
    process.exit(1);
  }
  const re = new RegExp(`^${face.family}-latin-(?:${[...weights].join('|')})-normal\\.woff2?$`);
  fontFiles += copyDir(dir, path.join(VENDOR, 'fonts'), (name) => re.test(name));
}
if (fontFiles === 0) {
  console.error('✖ vendor: could not read font weights from public/styles/fonts.css');
  process.exit(1);
}
copied += fontFiles;

// A couple of tiny files worth pinning for offline/PWA completeness.
copied += copyFile(path.join(NM, 'leaflet', 'LICENSE'), path.join(VENDOR, 'leaflet', 'LICENSE'));
copied += copyFile(path.join(NM, 'maplibre-gl', 'LICENSE.txt'), path.join(VENDOR, 'maplibre', 'LICENSE.txt'));

if (copied === 0) {
  console.error('✖ vendor: nothing was copied — run `npm install` first.');
  process.exit(1);
}

const count = (dir) => fs.readdirSync(dir, { withFileTypes: true })
  .reduce((n, e) => n + (e.isDirectory() ? count(path.join(dir, e.name)) : 1), 0);

console.log(`✔ vendor assets ready: public/vendor (${count(VENDOR)} files)`);
