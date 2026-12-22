#!/usr/bin/env node
/**
 * Scout B: summarise the model files found in the tree listings (work/car-m4/scout-b/_leads/trees).
 *   node scripts/car-m4/scout-b/gh-models.mjs            -> one line per repository with its model files
 *   node scripts/car-m4/scout-b/gh-models.mjs --specs    -> "owner/repo@HEAD:path" lines for glb-peek.mjs
 */
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const OUT = resolve(ROOT, 'work/car-m4/scout-b/_leads');
const all = existsSync(resolve(OUT, 'gh-search-all.json')) ? JSON.parse(readFileSync(resolve(OUT, 'gh-search-all.json'), 'utf8')) : {};
const specs = process.argv.includes('--specs');
const RE = /\.(glb|gltf|fbx|obj|blend|usdz|usd|usdc|dae|3ds|max|c4d|ma|mb|ply|zip|rar|7z|kn5|unitypackage)$/i;
const SKIP = /(^|\/)(node_modules|draco|basis|\.git)\//i;
let repos = 0;
for (const f of readdirSync(resolve(OUT, 'trees')).filter((f) => f.endsWith('.txt')).sort()) {
  const repo = f.replace(/\.txt$/, '').replace('__', '/');
  const paths = readFileSync(resolve(OUT, 'trees', f), 'utf8').split('\n').filter((p) => RE.test(p) && !SKIP.test(p));
  if (!paths.length) continue;
  repos++;
  if (specs) {
    for (const p of paths) if (/\.glb$/i.test(p)) console.log(`${repo}@HEAD:${p}`);
    continue;
  }
  const meta = all[repo];
  console.log(`## ${repo}  (${meta ? meta.size_kb + ' KB, pushed ' + meta.pushed : '?'})  ${meta?.description?.slice(0, 100) ?? ''}`);
  for (const p of paths.slice(0, 25)) console.log(`   ${p}`);
  if (paths.length > 25) console.log(`   ... ${paths.length - 25} more`);
}
if (!specs) console.log(`repositories with model files: ${repos}`);
