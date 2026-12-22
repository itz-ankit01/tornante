#!/usr/bin/env node
/**
 * Scout B: unauthenticated GitHub repository search for projects that may host a BMW M4 model.
 * Paced to the anonymous search limit (10 requests a minute). Sends a generic User-Agent only.
 *
 *   node scripts/car-m4/scout-b/gh-search.mjs
 *
 * Writes work/car-m4/scout-b/_leads/gh-search-all.json (unique repositories, newest queries merged)
 * and prints the ones big enough to hold a model.
 */
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const OUT = resolve(ROOT, 'work/car-m4/scout-b/_leads');
const UA = { 'User-Agent': 'asset-fetch/1.0', Accept: 'application/vnd.github+json' };
mkdirSync(OUT, { recursive: true });

const QUERIES = process.argv.slice(2).length
  ? process.argv.slice(2)
  : [
      'bmw m4',
      'm4 competition',
      'bmw g82',
      'g82 m4',
      'bmw m4 csl',
      'bmw m4 3d',
      'bmw showroom',
      'bmw configurator',
      'bmw three.js',
      'bmw threejs',
      'bmw r3f',
      'bmw react three fiber',
      'bmw glb',
      'bmw gltf',
      'bmw 3d model',
      'bmw 3d website',
      'bmw f82',
      'bmw m4 blender',
      'bmw m4 unity',
      'bmw m4 godot',
      'bmw m4 unreal',
      'bmw babylon',
      'bmw webgl',
      'bmw m4 showcase',
      'bmw m4 landing',
      'bmw m4 website',
      'bmw 3d experience',
      'bmw scroll 3d',
      '"bmw m4" in:readme glb',
      '"m4 competition" in:readme sketchfab',
      '"g82" in:readme glb',
      '"bmw m4" in:readme fbx',
      '"bmw m4" in:readme blend',
      'bmw car game three',
      'bmw model-viewer',
    ];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const allPath = resolve(OUT, 'gh-search-all.json');
const all = existsSync(allPath) ? JSON.parse(readFileSync(allPath, 'utf8')) : {};

async function page(q, p) {
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(q)}&per_page=100&page=${p}`;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(url, { headers: UA });
    if (r.status === 403 || r.status === 429) {
      const reset = Number(r.headers.get('x-ratelimit-reset') ?? 0) * 1000;
      const wait = Math.max(5000, Math.min(70000, reset - Date.now() + 1500));
      console.error(`   rate limited on "${q}" p${p}; waiting ${Math.round(wait / 1000)}s`);
      await sleep(wait);
      continue;
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    return r.json();
  }
  throw new Error('rate limit did not clear');
}

for (const q of QUERIES) {
  let total = 0;
  let got = 0;
  try {
    for (let p = 1; p <= 3; p++) {
      const j = await page(q, p);
      total = j.total_count ?? 0;
      for (const r of j.items ?? []) {
        got++;
        const prev = all[r.full_name];
        all[r.full_name] = {
          full_name: r.full_name,
          size_kb: r.size,
          stars: r.stargazers_count,
          pushed: (r.pushed_at ?? '').slice(0, 10),
          default_branch: r.default_branch,
          description: r.description ?? '',
          homepage: r.homepage ?? '',
          queries: [...new Set([...(prev?.queries ?? []), q])],
        };
      }
      await sleep(6500);
      if (!j.items || j.items.length < 100 || p * 100 >= Math.min(total, 1000)) break;
    }
    console.error(`## "${q}": total ${total}, fetched ${got}`);
  } catch (e) {
    console.error(`## "${q}": FAILED ${e.message}`);
  }
  writeFileSync(allPath, JSON.stringify(all, null, 1) + '\n');
}
const rows = Object.values(all).sort((a, b) => b.size_kb - a.size_kb);
console.log(`unique repositories: ${rows.length}; with size >= 1500 KB: ${rows.filter((r) => r.size_kb >= 1500).length}`);
