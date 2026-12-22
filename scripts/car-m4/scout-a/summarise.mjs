#!/usr/bin/env node
/**
 * Scout A: print a compact summary of the Blender inspection reports.
 *   node scripts/car-m4/scout-a/summarise.mjs [--objects N] [--materials] [uid ...]
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const REP = resolve(ROOT, 'work/car-m4/scout-a/reports');
const args = process.argv.slice(2);
const nObj = args.includes('--objects') ? Number(args[args.indexOf('--objects') + 1]) : 0;
const showMats = args.includes('--materials');
const uids = args.filter((a) => /^[0-9a-f]{32}$/.test(a));
const files = (uids.length ? uids.map((u) => `${u}.json`) : readdirSync(REP).filter((f) => f.endsWith('.json'))).sort();
const f2 = (x) => (x == null ? 'n/a' : Number(x).toFixed(3));

for (const f of files) {
  const r = JSON.parse(readFileSync(resolve(REP, f), 'utf8'));
  const ex = r.asset?.extras ?? {};
  console.log(`\n=== ${f.replace('.json', '')}  "${ex.title ?? '?'}" by ${String(ex.author ?? '?').replace(/ \(.*/, '')}  [${String(ex.license ?? '?').replace(/ \(.*/, '')}]`);
  console.log(`  ${(r.bytes / 1e6).toFixed(1)} MB, ${r.triangles} tris, ${r.mesh_objects} mesh objects, ${r.gltf_counts.materials} materials, ${r.gltf_counts.images} images, ${r.gltf_counts.animations} animations; ext ${JSON.stringify(r.extensionsUsed)}`);
  console.log(`  native L/W/H ${f2(r.length)} x ${f2(r.width)} x ${f2(r.height)} (length along ${r.length_axis}); scale to 4.794 m = ${r.scale_to_real_length.toPrecision(5)}`);
  console.log(`  at real length: width ${f2(r.scaled.width)} (real 1.887 body / 2.081 with mirrors), height ${f2(r.scaled.height)} (real 1.393)`);
  const w = r.wheel_estimate;
  if (w && w.wheelbase)
    console.log(`  contact patches: wheelbase ${f2(r.scaled.wheelbase)} (real 2.857), tracks ${f2(r.scaled.track_pos_end)} / ${f2(r.scaled.track_neg_end)} (real 1.617 F / 1.605 R, centre to centre), overhangs +end ${f2(r.scaled.overhang_pos_end)} / -end ${f2(r.scaled.overhang_neg_end)} (real front 0.87 rear 1.07)`);
  else console.log('  contact patches: not four clusters');
  console.log(`  cabin-volume tris: ${r.cabin_tris}; flagged planes: ${JSON.stringify(r.flagged_planes)}`);
  for (const [k, g] of Object.entries(r.groups)) {
    if (!g.n_objects && !g.materials.length) continue;
    console.log(`  ${k.padEnd(9)} objects ${String(g.n_objects).padStart(3)}  tris ${String(g.tris).padStart(8)}  mats ${g.materials.slice(0, 8).join(', ')}`);
  }
  const big = r.images.filter((i) => i.w >= 16).sort((a, b) => b.w * b.h - a.w * a.h);
  console.log(`  images: ${big.slice(0, 10).map((i) => `${i.name.slice(0, 28)} ${i.w}x${i.h}`).join('; ')}${big.length > 10 ? ` ... (${big.length})` : ''}`);
  if (showMats) {
    for (const m of r.materials) {
      const c = m.baseColor ? m.baseColor.map((v) => v.toFixed(2)).join(',') : '-';
      console.log(`    mat ${String(m.name).padEnd(34)} col ${c.padEnd(20)} met ${Number(m.metallic).toFixed(2)} rgh ${Number(m.roughness).toFixed(2)} ${m.alphaMode}${m.baseColorTexture ? ' +tex' : ''}${m.normalTexture ? ' +nrm' : ''}${m.mrTexture ? ' +mr' : ''}${m.emissiveTexture ? ' +emT' : ''}${m.emissive && m.emissive.some((v) => v > 0) ? ` emis ${m.emissive}` : ''} ${m.extensions.join(',')}`);
    }
  }
  if (nObj) {
    for (const o of r.objects.slice(0, nObj)) {
      const d = o.max.map((v, i) => (v - o.min[i]) * r.scale_to_real_length);
      console.log(`    obj ${String(o.name).slice(0, 44).padEnd(44)} tris ${String(o.tris).padStart(7)} size ${d.map((v) => v.toFixed(2)).join(' x ')}  mats ${Object.keys(o.materials).join(', ').slice(0, 70)}`);
    }
  }
}
