#!/usr/bin/env node
/**
 * Scout B: read only the JSON chunk of a remote .glb (HTTP Range requests) to triage it before a
 * full download: who made it (Sketchfab's exporter writes asset.extras), how big it is, how it is
 * split into nodes and materials, and whether Blender can import it (Draco yes, meshopt/KTX2 no).
 *
 *   node scripts/car-m4/scout-b/glb-peek.mjs <url-or-owner/repo@branch:path> [...]
 *
 * Writes work/car-m4/scout-b/_leads/peek/<key>.json and prints a short summary. Nothing is executed.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const OUT = resolve(ROOT, 'work/car-m4/scout-b/_leads/peek');
const UA = { 'User-Agent': 'asset-fetch/1.0' };

function toUrls(spec) {
  if (/^https?:\/\//.test(spec)) return [spec];
  const m = /^([^@]+)@([^:]+):(.+)$/.exec(spec);
  if (!m) throw new Error(`bad spec ${spec}`);
  const p = m[3].split('/').map(encodeURIComponent).join('/');
  return [
    `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${p}`,
    `https://media.githubusercontent.com/media/${m[1]}/${m[2]}/${p}`,
  ];
}

async function range(url, from, to) {
  const r = await fetch(url, { headers: { ...UA, Range: `bytes=${from}-${to}` }, redirect: 'follow' });
  if (!(r.status === 206 || r.status === 200)) throw new Error(`HTTP ${r.status} for ${url}`);
  const buf = Buffer.from(await r.arrayBuffer());
  const cr = r.headers.get('content-range');
  const total = cr ? Number(cr.split('/')[1]) : Number(r.headers.get('content-length'));
  return { buf: r.status === 200 ? buf.subarray(from, to + 1) : buf, total };
}

async function peek(spec) {
  const urls = toUrls(spec);
  let url = urls[0];
  let head = await range(url, 0, 199);
  if (head.buf.toString('utf8', 0, 40).startsWith('version https://git-lfs') && urls[1]) {
    url = urls[1];
    head = await range(url, 0, 199);
  }
  const magic = head.buf.toString('latin1', 0, 4);
  if (magic !== 'glTF') return { spec, url, bytes: head.total, error: `not a glb (starts ${JSON.stringify(head.buf.toString('latin1', 0, 60))})` };
  const jsonLen = head.buf.readUInt32LE(12);
  const { buf } = await range(url, 20, 20 + jsonLen - 1);
  const g = JSON.parse(buf.toString('utf8'));
  let tris = 0;
  let prims = 0;
  for (const mesh of g.meshes ?? []) {
    for (const p of mesh.primitives ?? []) {
      prims++;
      if (p.mode !== undefined && p.mode !== 4) continue;
      const acc = p.indices !== undefined ? g.accessors[p.indices] : g.accessors[p.attributes.POSITION];
      tris += Math.floor((acc?.count ?? 0) / 3);
    }
  }
  // instanced meshes: count per node reference
  let trisInst = 0;
  const meshTris = (g.meshes ?? []).map((mesh) =>
    (mesh.primitives ?? []).reduce((s, p) => {
      if (p.mode !== undefined && p.mode !== 4) return s;
      const acc = p.indices !== undefined ? g.accessors[p.indices] : g.accessors[p.attributes.POSITION];
      return s + Math.floor((acc?.count ?? 0) / 3);
    }, 0),
  );
  for (const n of g.nodes ?? []) if (n.mesh !== undefined) trisInst += meshTris[n.mesh] ?? 0;
  const info = {
    spec,
    url,
    bytes: head.total,
    jsonBytes: jsonLen,
    asset: g.asset,
    extensionsUsed: g.extensionsUsed ?? [],
    extensionsRequired: g.extensionsRequired ?? [],
    counts: {
      scenes: g.scenes?.length ?? 0,
      nodes: g.nodes?.length ?? 0,
      meshes: g.meshes?.length ?? 0,
      primitives: prims,
      materials: g.materials?.length ?? 0,
      textures: g.textures?.length ?? 0,
      images: g.images?.length ?? 0,
      animations: g.animations?.length ?? 0,
      trianglesUnique: tris,
      trianglesInstanced: trisInst,
    },
    materials: (g.materials ?? []).map((m) => m.name ?? '(unnamed)'),
    images: (g.images ?? []).map((i) => `${i.name ?? i.uri ?? '(unnamed)'}:${i.mimeType ?? ''}`),
    nodeNames: (g.nodes ?? []).map((n) => n.name ?? '(unnamed)'),
  };
  return info;
}

mkdirSync(OUT, { recursive: true });
for (const spec of process.argv.slice(2)) {
  try {
    const info = await peek(spec);
    const key = spec.replace(/^https?:\/\//, '').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 150);
    writeFileSync(resolve(OUT, `${key}.json`), JSON.stringify(info, null, 2) + '\n');
    if (info.error) {
      console.log(`## ${spec}\n   ${info.bytes} bytes; ${info.error}`);
      continue;
    }
    const c = info.counts;
    console.log(`## ${spec}`);
    console.log(`   ${(info.bytes / 1e6).toFixed(1)} MB; generator=${info.asset?.generator}; extras=${JSON.stringify(info.asset?.extras ?? null)}`);
    console.log(`   nodes=${c.nodes} meshes=${c.meshes} prims=${c.primitives} mats=${c.materials} tex=${c.textures} img=${c.images} anim=${c.animations} tris=${c.trianglesUnique} (instanced ${c.trianglesInstanced})`);
    console.log(`   ext used=${info.extensionsUsed.join(',')} required=${info.extensionsRequired.join(',')}`);
    console.log(`   materials: ${info.materials.slice(0, 60).join(' | ')}`);
    console.log(`   nodes(sample): ${info.nodeNames.filter((n) => !/^Object_\d+$/.test(n)).slice(0, 45).join(' | ')}`);
  } catch (e) {
    console.log(`## ${spec}\n   FAILED: ${e.message}`);
  }
}
