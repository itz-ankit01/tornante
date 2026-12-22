#!/usr/bin/env node
/**
 * Scout B: group every peeked glb by the model it really is (Sketchfab title when the exporter left
 * it, else triangle and material counts) and list the hosts, uncompressed copies first.
 *   node scripts/car-m4/scout-b/peek-groups.mjs [regex-on-title-or-spec]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DIR = resolve(ROOT, 'work/car-m4/scout-b/_leads/peek');
const filter = process.argv[2] ? new RegExp(process.argv[2], 'i') : null;
const groups = new Map();
for (const f of readdirSync(DIR).filter((f) => f.endsWith('.json'))) {
  const j = JSON.parse(readFileSync(resolve(DIR, f), 'utf8'));
  if (j.error) continue;
  const ex = j.asset?.extras ?? {};
  const title = ex.title ?? '';
  const key = title ? `T:${title}|${(ex.author ?? '').replace(/\s*\(https?:[^)]*\)/, '')}` : `N:${j.counts.trianglesInstanced}|${j.counts.materials}|${j.materials.slice(0, 3).join(',')}`;
  const g = groups.get(key) ?? { title, author: (ex.author ?? '').replace(/\s*\(https?:[^)]*\)/, ''), lic: new Set(), src: ex.source ?? '', hosts: [], mats: j.materials.slice(0, 8).join('|').slice(0, 150), nodes: j.nodeNames.filter((n) => !/^Object_\d+$/.test(n)).slice(0, 8).join('|').slice(0, 150) };
  if (ex.license) g.lic.add(ex.license.replace(/\s*\(https?:[^)]*\)/, ''));
  g.hosts.push({ spec: j.spec, mb: j.bytes / 1e6, tris: j.counts.trianglesInstanced, meshes: j.counts.meshes, mats: j.counts.materials, img: j.counts.images, req: j.extensionsRequired.join(','), gen: (j.asset?.generator ?? '').slice(0, 24) });
  groups.set(key, g);
}
const rows = [...groups.values()].sort((a, b) => Math.max(...b.hosts.map((h) => h.tris)) - Math.max(...a.hosts.map((h) => h.tris)));
for (const g of rows) {
  const text = `${g.title} ${g.author} ${g.hosts.map((h) => h.spec).join(' ')}`;
  if (filter && !filter.test(text)) continue;
  g.hosts.sort((a, b) => (a.req ? 1 : 0) - (b.req ? 1 : 0) || b.mb - a.mb);
  const h0 = g.hosts[0];
  console.log(`${g.title ? `"${g.title}" by ${g.author} [${[...g.lic].join(' / ')}]` : `(no extras) mats: ${g.mats}`}`);
  if (!g.title) console.log(`     nodes: ${g.nodes}`);
  console.log(`     tris ${h0.tris}  meshes ${h0.meshes}  mats ${h0.mats}  img ${h0.img}  hosts ${g.hosts.length}`);
  for (const h of g.hosts.slice(0, 3)) console.log(`     ${h.mb.toFixed(1)} MB  ${h.spec}  ${h.req ? 'req=' + h.req : ''}  ${h.gen}`);
}
console.log(`groups: ${rows.length}`);
