#!/usr/bin/env node
/**
 * Scout B: print the searched repositories that are big enough to hold a model and have not been
 * tree-listed yet (one "owner/repo" per line), for gh-list.sh.
 *   node scripts/car-m4/scout-b/gh-pick.mjs [minSizeKb=1500] [maxCount=400]
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const OUT = resolve(ROOT, 'work/car-m4/scout-b/_leads');
const min = Number(process.argv[2] ?? 1500);
const max = Number(process.argv[3] ?? 400);
const all = JSON.parse(readFileSync(resolve(OUT, 'gh-search-all.json'), 'utf8'));
const rows = Object.values(all)
  .filter((r) => r.size_kb >= min)
  .filter((r) => !existsSync(resolve(OUT, 'trees', r.full_name.replace('/', '__') + '.txt')))
  .sort((a, b) => a.size_kb - b.size_kb)
  .slice(0, max);
for (const r of rows) console.log(r.full_name);
