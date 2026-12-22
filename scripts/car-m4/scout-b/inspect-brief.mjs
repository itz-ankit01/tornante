#!/usr/bin/env node
/**
 * Scout B: print the part of work/car-m4/<slug>/inspect.json that matters for adapting the model:
 * material list (with alpha/transmission), the keyword census, the largest objects.
 *   node scripts/car-m4/scout-b/inspect-brief.mjs <slug> [--objects N]
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const slug = process.argv[2];
const nObj = process.argv.includes('--objects') ? Number(process.argv[process.argv.indexOf('--objects') + 1]) : 14;
const j = JSON.parse(readFileSync(resolve(ROOT, 'work/car-m4', slug, 'inspect.json'), 'utf8'));
console.log(`## ${slug}: ${j.triangles} tris, ${j.mesh_objects} mesh objects, ${j.materials} materials, ${j.images} images (max ${j.max_image}px), dropped: ${(j.dropped_scene_dressing ?? []).length}`);
console.log('materials:');
for (const m of j.material_rows) console.log(`   ${m.name.padEnd(58)} base=${JSON.stringify(m.base)} metal=${m.metal} rough=${m.rough} alpha=${m.alpha}${m.transmission ? ' transmission=' + m.transmission : ''} ${m.blend ?? ''}`);
console.log('census:');
for (const [k, v] of Object.entries(j.census)) console.log(`   ${k.padEnd(9)} obj ${String(v.objects).padStart(4)} mat ${String(v.materials).padStart(3)}  ${[...v.object_sample.slice(0, 5), '||', ...v.material_sample.slice(0, 6)].join(', ').slice(0, 260)}`);
console.log('largest objects:');
for (const o of j.largest_objects.slice(0, nObj)) console.log(`   ${String(o.tris).padStart(7)}  ${o.name.slice(0, 70).padEnd(70)} [${o.materials.slice(0, 4).join(', ').slice(0, 90)}]`);
