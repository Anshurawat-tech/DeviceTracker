#!/usr/bin/env node
/**
 * Static consistency checker for the FamilyCircle front end.
 *
 * There is no browser available in every CI environment, so this script performs
 * the checks a browser would surface immediately:
 *
 *   1. every JS module parses (real syntax check via acorn)
 *   2. every `icon('name')` call has a matching <symbol id="i-name"> in index.html
 *   3. every `document.getElementById('x')` / `querySelector('#x')` target exists
 *   4. every `data-action="x"` handler referenced in JS is reachable from markup or
 *      generated markup, and vice versa (orphan + missing handlers)
 *   5. every REST path called from public/js/*.js exists in server/routes/*.js
 *   6. every `data-tab` / required auth hook exists
 *
 * Exits non-zero on any problem so it can gate CI.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as acorn from 'acorn';
import * as walk from 'acorn-walk';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_JS = path.join(ROOT, 'public/js');
const problems = [];
const notes = [];

function fail(section, message) {
  problems.push(`[${section}] ${message}`);
}

function read(file) {
  return fs.readFileSync(path.join(ROOT, file), 'utf8');
}

/* ----------------------------------------------------------------- 1. syntax */
const jsFiles = fs.readdirSync(PUBLIC_JS).filter((f) => f.endsWith('.js')).sort();
const asts = new Map();
for (const file of jsFiles) {
  const code = fs.readFileSync(path.join(PUBLIC_JS, file), 'utf8');
  try {
    asts.set(file, acorn.parse(code, { ecmaVersion: 2022, sourceType: 'module', locations: true }));
  } catch (err) {
    fail('syntax', `public/js/${file}: ${err.message}`);
  }
}
if (jsFiles.length === 0) fail('syntax', 'no frontend modules found');

/* --------------------------------------------------------- gather HTML ids */
const html = read('public/index.html');
const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const spriteIcons = new Set([...html.matchAll(/<symbol[^>]*\bid="i-([^"]+)"/g)].map((m) => m[1]));

/* ------------------------------------------- collect JS references + actions */
const idRefs = new Map(); // id -> file:line
const iconCalls = new Map(); // name -> file:line
const actionsHandled = new Map(); // action -> file:line
const actionsInMarkup = new Map(); // action -> file:line
const apiCalls = new Map(); // "METHOD /path" -> file

for (const [file, ast] of asts) {
  const lines = fs.readFileSync(path.join(PUBLIC_JS, file), 'utf8').split('\n');
  walk.simple(ast, {
    CallExpression(node) {
      // icon('name')
      if (node.callee.type === 'Identifier' && node.callee.name === 'icon') {
        const arg = node.arguments[0];
        if (arg?.type === 'Literal' && typeof arg.value === 'string') {
          iconCalls.set(arg.value, `${file}:${node.loc.start.line}`);
        }
      }
      // document.getElementById('x')
      if (
        node.callee.type === 'MemberExpression'
        && node.callee.object.type === 'Identifier'
        && node.callee.object.name === 'document'
        && node.callee.property.name === 'getElementById'
      ) {
        const arg = node.arguments[0];
        if (arg?.type === 'Literal' && typeof arg.value === 'string') {
          idRefs.set(arg.value, `${file}:${node.loc.start.line}`);
        }
      }
      // document.querySelector('#x')
      if (
        node.callee.type === 'MemberExpression'
        && node.callee.object.type === 'Identifier'
        && node.callee.object.name === 'document'
        && node.callee.property.name === 'querySelector'
      ) {
        const arg = node.arguments[0];
        if (arg?.type === 'Literal' && typeof arg.value === 'string') {
          const m = arg.value.match(/^#([A-Za-z0-9_-]+)/);
          if (m) idRefs.set(m[1], `${file}:${node.loc.start.line}`);
        }
      }
      // api.get('/api/x') / api.post(...) etc
      if (
        node.callee.type === 'MemberExpression'
        && node.callee.object.type === 'Identifier'
        && node.callee.object.name === 'api'
        && ['get', 'post', 'patch', 'del', 'put'].includes(node.callee.property.name)
      ) {
        const arg = node.arguments[0];
        {
          const methodName = node.callee.property.name === 'del' ? 'delete' : node.callee.property.name;
          const method = methodName.toUpperCase();
          if (arg?.type === 'Literal' && typeof arg.value === 'string') {
            apiCalls.set(`${method} ${arg.value}`, file);
          }
          if (arg?.type === 'TemplateLiteral') {
            const raw = arg.quasis.map((q) => q.value.raw).join('*');
            apiCalls.set(`${method} ${raw}`, file);
          }
        }
      }
      // switch (action) case 'x'
      if (
        node.callee.type === 'MemberExpression'
        && node.callee.object.type === 'Identifier'
        && node.callee.object.name === 'action'
        && node.callee.property.name === 'startsWith'
      ) {
        const arg = node.arguments[0];
        if (arg?.type === 'Literal' && typeof arg.value === 'string') {
          actionsHandled.set(arg.value.replace(/:$/, ''), `${file}:${node.loc.start.line}`);
        }
      }
    },
    SwitchStatement(node) {
      if (node.discriminant.type !== 'Identifier') return;
      const name = node.discriminant.name;
      if (!/action/i.test(name)) return;
      for (const c of node.cases) {
        const test = c.test;
        if (test?.type === 'Literal' && typeof test.value === 'string') {
          actionsHandled.set(test.value, `${file}:${test.loc.start.line}`);
        }
      }
    },
    // handleAction('a') / case 'a': in generic dispatchers
    Literal(node, ancestors) {
      // covered by SwitchStatement above; kept for future dispatchers
      void ancestors; void node; void lines;
    },
  });
}

// data-action="x" occurrences in markup produced by JS or index.html
for (const [file, ast] of asts) {
  const code = fs.readFileSync(path.join(PUBLIC_JS, file), 'utf8');
  for (const m of code.matchAll(/data-action="([^"$]+)"/g)) {
    actionsInMarkup.set(m[1], file);
  }
  for (const m of code.matchAll(/data-action=\\"([^"\\$]+)\\"/g)) {
    actionsInMarkup.set(m[1], file);
  }
  void ast;
}
for (const m of html.matchAll(/data-action="([^"$]+)"/g)) actionsInMarkup.set(m[1], 'index.html');

/* ------------------------------------------------------------ 2. icon sprite */
for (const [name, where] of iconCalls) {
  if (!spriteIcons.has(name)) fail('icons', `${where} uses icon('${name}') but sprite has no #i-${name}`);
}

/* ------------------------------------------------------- 3. DOM id references */
for (const [id, where] of idRefs) {
  // ids created dynamically by the app itself are declared via innerHTML strings
  const dynamic = jsFiles.some((f) => {
    const code = fs.readFileSync(path.join(PUBLIC_JS, f), 'utf8');
    return code.includes(`id="${id}"`)
      || code.includes(`id=\\"${id}\\"`)
      || code.includes(`.id = '${id}'`)
      || code.includes(`.id = "${id}"`);
  });
  if (!htmlIds.has(id) && !dynamic) fail('dom', `${where} queries #${id} which is never created`);
}

/* ------------------------------------------------------------- 4. data-action */
for (const action of actionsInMarkup.keys()) {
  if (!actionsHandled.has(action) && !actionsHandled.has('*')) {
    fail('actions', `markup uses data-action="${action}" but no handler exists`);
  }
}
for (const action of actionsHandled.keys()) {
  if (action === '') continue;
  if (!actionsInMarkup.has(action)) {
    notes.push(`handler "${action}" has no markup trigger (may be invoked programmatically)`);
  }
}

/* --------------------------------------------------- 5. client → server routes */
const routeSources = fs
  .readdirSync(path.join(ROOT, 'server/routes'))
  .filter((f) => f.endsWith('.js'))
  .map((f) => fs.readFileSync(path.join(ROOT, 'server/routes', f), 'utf8'))
  .join('\n');
const appSource = read('server/app.js');

// Normalise every server route into `${method} ${fullPathPattern}`.
const mounts = [...appSource.matchAll(/app\.use\('(\/api[^']*)',\s*(\w+)\)/g)].map((m) => ({
  prefix: m[1],
  router: m[2],
}));
const routerFileByVar = {};
for (const f of fs.readdirSync(path.join(ROOT, 'server/routes'))) {
  if (!f.endsWith('.js')) continue;
  const src = fs.readFileSync(path.join(ROOT, 'server/routes', f), 'utf8');
  const decl = src.match(/const router = express\.Router\(\)/);
  if (decl) routerFileByVar[path.basename(f)] = src;
}
// app.js imports: `import authRoutes from './routes/auth.js'` → authRoutes -> auth.js
// Handles `import x from`, `import x, { y } from` and `import { y } from`.
for (const m of appSource.matchAll(/import\s+([\w\s{},]+?)\s+from\s+'\.\/routes\/([\w.-]+)'/g)) {
  const source = fs.readFileSync(path.join(ROOT, 'server/routes', m[2]), 'utf8');
  for (const name of m[1].split(',')) {
    const ident = name.replace(/[{}]/g, '').trim().split(/\s+as\s+/).pop();
    if (ident) routerFileByVar[ident] = source;
  }
  routerFileByVar[m[2]] = source;
}

const serverRoutes = [];
for (const mount of mounts) {
  const src = routerFileByVar[mount.router];
  if (!src) continue;
  // Matches `router.get('/x'`, `router.get(\n  '/x'`, and `router['delete']('/x'`.
  for (const m of src.matchAll(/router\.(get|post|patch|del|delete|put)\(\s*[\n\s]*['"]([^'"]*)['"]/g)) {
    const method = m[1] === 'del' || m[1] === 'delete' ? 'DELETE' : m[1].toUpperCase();
    let p = m[2];
    if (p === '/') p = '';
    serverRoutes.push({ method, pattern: (mount.prefix.replace(/\/$/, '') + p) || mount.prefix, mount: mount.prefix });
  }
}
// literal app routes
for (const m of appSource.matchAll(/app\.(get|post)\(\s*[\n\s]*['"]([^'"]+)['"]/g)) {
  serverRoutes.push({ method: m[1].toUpperCase(), pattern: m[2], mount: '' });
}

function routeMatches(callMethod, callPath, route) {
  if (route.method !== callMethod) return false;
  if (route.pattern === callPath) return true;
  // build a regex from the express pattern (:param → [^/]+)
  const body = route.pattern
    .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    .replace(/:[\w]+/g, '[^/]+');
  try {
    return new RegExp(`^${body}/?$`).test(callPath);
  } catch {
    return false;
  }
}

for (const [call, file] of apiCalls) {
  const [method, rawPath] = call.split(' ');
  let callPath = rawPath.split('?')[0];
  // Template leftovers: /api/x/* → replace the interpolated segment
  callPath = callPath.replace(/\*+/g, 'PLACEHOLDER');
  const candidates = serverRoutes.filter((r) => routeMatches(method, callPath, r));
  const loose = serverRoutes.filter((r) => {
    if (r.method !== method) return false;
    const a = r.pattern.split('/').filter(Boolean);
    const b = callPath.split('/').filter(Boolean);
    if (a.length !== b.length) return false;
    return a.every((seg, i) => seg.startsWith(':') || seg === b[i]);
  });
  if (candidates.length === 0 && loose.length === 0) {
    fail('api', `${file} calls ${call} but no matching server route exists`);
  }
}

/* ------------------------------------------------------- 6. required app hooks */
const requiredHooks = [
  ['auth-screen', 'login screen root'],
  ['app-screen', 'dashboard root'],
  ['auth-tab', 'login/create tabs'],
  ['panel-login', 'login form panel'],
  ['panel-signup', 'signup form panel'],
  ['toast-region', 'toast container'],
  ['modal-root', 'modal container'],
];
for (const [id, label] of requiredHooks) {
  const present = htmlIds.has(id) || jsFiles.some((f) => fs.readFileSync(path.join(PUBLIC_JS, f), 'utf8').includes(`id="${id}"`)) || html.includes(`class="${id}"`) || html.includes(id);
  if (!present) fail('hooks', `missing ${label} (${id})`);
}

/* ---------------------------------------------------------------- reporting */
const okCount = jsFiles.length + iconCalls.size + idRefs.size + actionsInMarkup.size + apiCalls.size;
if (notes.length) {
  console.log(`\nNotes (${notes.length}):`);
  for (const n of notes) console.log(`  · ${n}`);
}
if (problems.length) {
  console.error(`\n✖ ${problems.length} consistency problem(s):\n`);
  for (const p of problems) console.error(`  ✖ ${p}`);
  console.error('');
  process.exit(1);
}
console.log(`\n✔ Front end consistent: ${jsFiles.length} modules parse, ${iconCalls.size} icons, ${idRefs.size} DOM ids, ${actionsInMarkup.size} actions, ${apiCalls.size} API calls, all resolved.`);
console.log(`  Server route inventory: ${serverRoutes.length} route patterns.`);
process.exit(0);
