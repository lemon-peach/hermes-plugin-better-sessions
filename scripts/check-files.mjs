import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const root = fileURLToPath(new URL('../', import.meta.url));
const files = [];
async function collect(directory) {
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const target = path.join(directory, entry.name);
    assert.ok(!entry.isSymbolicLink(), `Unexpected symlink: ${target}`);
    if (entry.isDirectory()) await collect(target);
    else files.push(target);
  }
}
await collect(root);
let modules = 0;
let inlineScripts = 0;
for (const file of files) {
  const relative = path.relative(root, file);
  const source = await fs.readFile(file, 'utf8');
  assert.ok(!source.startsWith('\uFEFF'), `${relative}: unexpected BOM`);
  assert.ok(source.endsWith('\n'), `${relative}: missing final newline`);
  assert.doesNotMatch(source, /[^\S\r\n]+\r?$/m, `${relative}: trailing whitespace`);
  if (/\.(?:js|mjs)$/.test(file)) {
    const module = new vm.SourceTextModule(source, { identifier: relative });
    modules += 1;
    if (relative === 'plugin.js') {
      assert.deepEqual(module.dependencySpecifiers, ['@hermes/plugin-sdk', 'react']);
      assert.doesNotMatch(source, /\bimport\s*\(/, 'Runtime plugin must not use dynamic imports');
    }
  }
  if (file.endsWith('.json')) JSON.parse(source);
  if (file.endsWith('.html')) {
    for (const match of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      assert.doesNotMatch(match[1], /\bsrc\s*=/i, `${relative}: external preview script`);
      new vm.Script(match[2], { filename: relative });
      inlineScripts += 1;
    }
  }
}
const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
assert.equal(manifest.name, 'better-session-panel');
assert.equal(manifest.type, 'module');
assert.equal(Object.keys(manifest.dependencies ?? {}).length, 0);
assert.equal(Object.keys(manifest.devDependencies ?? {}).length, 0);
console.log(JSON.stringify({ verdict: 'PASS', files: files.length, modules, inlineScripts, runtimeImports: ['@hermes/plugin-sdk', 'react'] }));
