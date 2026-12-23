/**
 * Writes src/route/roadside/catalogue.json from what scripts/roadside/prep_roadside.py measured
 * (work/roadside/prep/catalogue.json): per model the file, its size, the footprint of what stands
 * on the ground, the deck height, triangles per level and whether it has a window mask.
 *
 *   node scripts/roadside/pack-catalogue.mjs
 */
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const prep = JSON.parse(readFileSync(resolve(ROOT, 'work/roadside/prep/catalogue.json'), 'utf8'));
const out = {};
for (const [key, m] of Object.entries(prep).sort(([a], [b]) => a.localeCompare(b))) {
  const file = `${key}.glb`;
  if (!existsSync(resolve(ROOT, 'public/assets/roadside', file))) continue;
  const bytes = statSync(resolve(ROOT, 'public/assets/roadside', file)).size;
  out[key] = { file, bytes, size: m.size, min: m.min, max: m.max, base: m.base, deck: m.deck, triangles: m.triangles, windows: m.windows };
}
writeFileSync(resolve(ROOT, 'src/route/roadside/catalogue.json'), JSON.stringify(out, null, 1) + '\n');
console.log(Object.keys(out).length, 'models,', Object.values(out).reduce((s, m) => s + m.bytes, 0), 'bytes');
