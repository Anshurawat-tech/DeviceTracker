#!/usr/bin/env node
/**
 * Deployment build — produces everything the static host must serve itself.
 *
 *   node scripts/build.js      (npm run build)
 *
 * 1. PWA icons. The PNGs are generated, not hand-drawn, so regenerating them here
 *    means a deploy needs nothing binary in source control and re-branding is a
 *    one-line change followed by a rebuild.
 * 2. public/vendor — Leaflet, MapLibre and the Inter subsets. A static host
 *    cannot serve files out of node_modules, so they are copied to the paths
 *    index.html already references.
 *
 * Both steps are idempotent; running the build twice changes nothing.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

const steps = [
  { name: 'PWA icons', script: 'scripts/build-icons.mjs' },
  { name: 'vendor assets', script: 'scripts/copy-vendor.js' },
];

for (const step of steps) {
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, step.script)], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    process.stdout.write(out);
  } catch (err) {
    console.error(`✖ build failed at "${step.name}" (${step.script})`);
    if (err.stdout) process.stderr.write(err.stdout);
    if (err.stderr) process.stderr.write(err.stderr);
    process.exit(1);
  }
}

// Fail the deploy rather than shipping a site with a broken map or missing icons.
const required = [
  'public/favicon.png',
  'public/icons/icon-192.png',
  'public/icons/icon-512.png',
  'public/icons/maskable-512.png',
  'public/icons/apple-touch-icon.png',
  'public/vendor/leaflet/leaflet.js',
  'public/vendor/leaflet/leaflet.css',
  'public/vendor/maplibre/maplibre-gl.js',
  'public/vendor/maplibre/maplibre-gl.css',
];
const missing = required.filter((rel) => !fs.existsSync(path.join(ROOT, rel)));
if (missing.length) {
  console.error(`✖ build incomplete, missing:\n${missing.map((m) => `   - ${m}`).join('\n')}`);
  process.exit(1);
}

console.log(`✔ build complete — ${required.length} required assets present`);

/*
 * Report which database configuration reached the build.
 *
 * Connecting a store in the dashboard and then forgetting to redeploy is the
 * single most likely way to end up with a deployment that still answers
 * DATABASE_NOT_CONFIGURED, and there is no way to see the runtime environment
 * from a build log otherwise. Print the *variable name* only, never the value:
 * this log is visible to anyone with project access.
 */
const dbVars = ['DATABASE_URL', 'POSTGRES_URL', 'POSTGRES_PRISMA_URL', 'POSTGRES_URL_NON_POOLING'];
const found = dbVars.filter((k) => process.env[k]);
if (found.length) {
  const raw = process.env[found[0]] || '';
  let host = '';
  try { host = new URL(raw).hostname; } catch { host = '(unparseable)'; }
  console.log(`✔ database configured via ${found[0]} → host ${host}`);
} else {
  console.log('⚠ no database variable is set for this build — the API will answer DATABASE_NOT_CONFIGURED');
}
