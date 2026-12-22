#!/usr/bin/env node
/**
 * Scout B: one line per peeked glb (work/car-m4/scout-b/_leads/peek/*.json), grouped by the model
 * it really is (Sketchfab's exporter records title/author/source in asset.extras; re-exports are
 * matched by triangle count and material names).
 *   node scripts/car-m4/scout-b/peek-table.mjs
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const DIR = resolve(ROOT, 'work/car-m4/scout-b/_leads/peek');
const rows = [];
for (const f of readdirSync(DIR).filter((f) => f.endsWith('.json'))) {
  const j = JSON.parse(readFileSync(resolve(DIR, f), 'utf8'));
  if (j.error) { rows.push({ spec: j.spec, err: j.error, bytes: j.bytes }); continue; }
  const ex = j.asset?.extras ?? {};
  rows.push({
    spec: j.spec,
    mb: (j.bytes / 1e6).toFixed(1),
    gen: (j.asset?.generator ?? '').slice(0, 28),
    title: ex.title ?? '',
    author: (ex.author ?? '').replace(/\s*\(https?:[^)]*\)/, ''),
    lic: (ex.license ?? '').replace(/\s*\(https?:[^)]*\)/, ''),
    src: ex.source ?? '',
    tris: j.counts.trianglesInstanced,
    trisU: j.counts.trianglesUnique,
    meshes: j.counts.meshes,
    mats: j.counts.materials,
    nodes: j.counts.nodes,
    tex: j.counts.images,
    req: j.extensionsRequired.join(','),
    matSample: j.materials.slice(0, 6).join('|').slice(0, 110),
    nodeSample: j.nodeNames.filter((n) => !/^Object_\d+$/.test(n)).slice(0, 8).join('|').slice(0, 140),
  });
}
rows.sort((a, b) => (a.title ?? '').localeCompare(b.title ?? '') || (b.tris ?? 0) - (a.tris ?? 0));
for (const r of rows) {
  if (r.err) { console.log(`ERR  ${r.spec}  ${r.bytes}  ${r.err.slice(0, 120)}`); continue; }
  console.log(`${r.title ? `"${r.title}" by ${r.author} [${r.lic}]` : '(no extras)'}`);
  console.log(`     ${r.spec}`);
  console.log(`     ${r.mb} MB  tris ${r.tris}${r.trisU !== r.tris ? ` (unique ${r.trisU})` : ''}  meshes ${r.meshes}  mats ${r.mats}  nodes ${r.nodes}  img ${r.tex}  gen=${r.gen}  req=${r.req || '-'}`);
  if (!r.title) console.log(`     mats: ${r.matSample}\n     nodes: ${r.nodeSample}`);
}
