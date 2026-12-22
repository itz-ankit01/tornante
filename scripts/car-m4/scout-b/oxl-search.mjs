#!/usr/bin/env node
/**
 * Scout B: full-text search of the Objaverse-XL index (non-Sketchfab sources: GitHub, Thingiverse,
 * Smithsonian) through Hugging Face's public dataset viewer API. No key, generic User-Agent.
 *   node scripts/car-m4/scout-b/oxl-search.mjs "<query>" [regex-to-keep]
 * Writes work/car-m4/scout-b/_leads/misc/oxl-all-<query>.json and prints matching file URLs.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const OUT = resolve(ROOT, 'work/car-m4/scout-b/_leads/misc');
mkdirSync(OUT, { recursive: true });
const [query, keep] = process.argv.slice(2);
const re = keep ? new RegExp(keep, 'i') : null;
const rows = [];
let total = Infinity;
for (let offset = 0; offset < Math.min(total, 6000); offset += 100) {
  const u = new URL('https://datasets-server.huggingface.co/search');
  u.search = new URLSearchParams({ dataset: 'allenai/objaverse-xl', config: 'default', split: 'train', query, offset: String(offset), length: '100' }).toString();
  let j;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(u, { headers: { 'User-Agent': 'asset-fetch/1.0' } });
    if (r.ok) { j = await r.json(); break; }
    await new Promise((res) => setTimeout(res, 3000 * (attempt + 1)));
  }
  if (!j) { console.error(`stopped at offset ${offset}`); break; }
  total = j.num_rows_total ?? 0;
  for (const r of j.rows ?? []) rows.push(r.row);
  if (!(j.rows ?? []).length) break;
}
writeFileSync(resolve(OUT, `oxl-all-${query.replace(/[^a-z0-9]+/gi, '_')}.json`), JSON.stringify(rows));
const seen = new Set();
let n = 0;
for (const r of rows) {
  const id = String(r.fileIdentifier);
  if (seen.has(id) || r.source === 'sketchfab') continue;
  seen.add(id);
  if (re && !re.test(id)) continue;
  n++;
  console.log(`${r.source} | ${r.fileType} | ${r.license ?? '-'} | ${id}`);
}
console.error(`query "${query}": total ${total}, fetched ${rows.length}, unique non-Sketchfab ${seen.size}, printed ${n}`);
