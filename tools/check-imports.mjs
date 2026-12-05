#!/usr/bin/env node
/** Verify the ES module import graph: every named import must be exported. */
import fs from 'node:fs';
import path from 'node:path';
import * as acorn from 'acorn';

const DIR = path.join(process.cwd(), 'public/js');
const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.js'));
const sources = Object.fromEntries(files.map((f) => [f, fs.readFileSync(path.join(DIR, f), 'utf8')]));
const exportsBy = {};
const starExports = {};

for (const [file, src] of Object.entries(sources)) {
  const ast = acorn.parse(src, { ecmaVersion: 2022, sourceType: 'module' });
  const names = new Set();
  const reexports = [];
  for (const node of ast.body) {
    if (node.type === 'ExportNamedDeclaration') {
      if (node.declaration) {
        if (node.declaration.id) names.add(node.declaration.id.name);
        if (node.declaration.type === 'VariableDeclaration') {
          for (const d of node.declaration.declarations) {
            if (d.id.type === 'Identifier') names.add(d.id.name);
          }
        }
      }
      for (const spec of node.specifiers || []) {
        names.add(spec.exported.name || spec.exported.value);
      }
    }
    if (node.type === 'ExportDefaultDeclaration') names.add('default');
    if (node.type === 'ExportAllDeclaration') reexports.push(node.source.value);
  }
  exportsBy[file] = names;
  starExports[file] = reexports;
}

const problems = [];
for (const [file, src] of Object.entries(sources)) {
  const ast = acorn.parse(src, { ecmaVersion: 2022, sourceType: 'module' });
  for (const node of ast.body) {
    if (node.type !== 'ImportDeclaration') continue;
    const target = path.basename(node.source.value);
    if (!target.endsWith('.js')) continue;
    if (!(target in exportsBy)) {
      problems.push(`${file}: imports missing module ./${target}`);
      continue;
    }
    for (const spec of node.specifiers) {
      if (spec.type !== 'ImportSpecifier') continue;
      const name = spec.imported.name || spec.imported.value;
      const available = exportsBy[target];
      const viaStar = starExports[target].some((s) => {
        const t = path.basename(s);
        return exportsBy[t]?.has(name);
      });
      if (!available.has(name) && !viaStar) {
        problems.push(`${file}: imports {${name}} from ./${target} but it is not exported`);
      }
    }
  }
}

if (problems.length) {
  console.error(`✖ ${problems.length} import problem(s):`);
  for (const p of problems) console.error(`  ✖ ${p}`);
  process.exit(1);
}
console.log(`✔ Module graph clean: ${files.length} modules, ${Object.values(exportsBy).reduce((n, s) => n + s.size, 0)} exports, all imports resolve.`);
