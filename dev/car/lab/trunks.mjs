// Measures the real trunk of every tree and sapling in the flora library from its near mesh, to
// check the catalogue's colliderRadius (public/assets/flora/index.json). The wood (non-cutout)
// vertices 0.3 to 1.2 m above the base are binned by angle round the trunk's axis; in each angular
// bin the innermost cluster is the bark, branches lie further out. The trunk radius is the median
// over the bins of the 20th percentile of distance. Prints one line per species.
//   node dev/car/lab/trunks.mjs [species…]
import { readFileSync } from 'node:fs';
import { MeshoptDecoder } from '../../../node_modules/three/examples/jsm/libs/meshopt_decoder.module.js';

const root = new URL('../../../public/assets/flora/', import.meta.url);
const index = JSON.parse(readFileSync(new URL('index.json', root), 'utf8'));
await MeshoptDecoder.ready;
const want = new Set(process.argv.slice(2));

function readGlb(url) {
  const b = readFileSync(url);
  const jsonLen = b.readUInt32LE(12);
  const json = JSON.parse(b.subarray(20, 20 + jsonLen).toString('utf8'));
  const binStart = 20 + jsonLen + 8;
  const binLen = b.readUInt32LE(20 + jsonLen);
  const bin = b.subarray(binStart, binStart + binLen);
  const views = json.bufferViews.map((v) => {
    const ext = v.extensions?.EXT_meshopt_compression;
    if (!ext) return bin.subarray(v.byteOffset ?? 0, (v.byteOffset ?? 0) + v.byteLength);
    const out = new Uint8Array(ext.count * ext.byteStride);
    const src = new Uint8Array(bin.buffer, bin.byteOffset + (ext.byteOffset ?? 0), ext.byteLength);
    MeshoptDecoder.decodeGltfBuffer(out, ext.count, ext.byteStride, src, ext.mode, ext.filter ?? 'NONE');
    return out;
  });
  return { json, views };
}

function positions(glb, prim, node) {
  const acc = glb.json.accessors[prim.attributes.POSITION];
  const view = glb.views[acc.bufferView];
  const stride = glb.json.bufferViews[acc.bufferView].byteStride ?? 6;
  const dv = new DataView(view.buffer, view.byteOffset, view.byteLength);
  const out = new Float32Array(acc.count * 3);
  const [tx, ty, tz] = node.translation ?? [0, 0, 0];
  const [sx, sy, sz] = node.scale ?? [1, 1, 1];
  for (let i = 0; i < acc.count; i++) {
    const o = (acc.byteOffset ?? 0) + i * stride;
    const q = acc.componentType === 5123 ? [dv.getUint16(o, true) / 65535, dv.getUint16(o + 2, true) / 65535, dv.getUint16(o + 4, true) / 65535] : [dv.getFloat32(o, true), dv.getFloat32(o + 4, true), dv.getFloat32(o + 8, true)];
    out[i * 3] = tx + sx * q[0];
    out[i * 3 + 1] = ty + sy * q[1];
    out[i * 3 + 2] = tz + sz * q[2];
  }
  return out;
}

const pct = (a, p) => { if (!a.length) return NaN; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

for (const r of index.species) {
  if (r.kind !== 'tree' && r.kind !== 'sapling') continue;
  if (want.size && !want.has(r.id)) continue;
  const glb = readGlb(new URL(r.mesh.url.replace(/^.*\/mesh\//, 'mesh/'), root));
  const nodeIndex = glb.json.nodes.findIndex((n) => n.name === 'near');
  const node = glb.json.nodes[nodeIndex];
  const mesh = glb.json.meshes[node.mesh];
  const wood = [];
  for (const prim of mesh.primitives) {
    const mat = glb.json.materials[prim.material];
    if (mat.alphaMode === 'MASK' || mat.alphaMode === 'BLEND') continue;
    const P = positions(glb, prim, node);
    for (let i = 0; i < P.length; i += 3) wood.push([P[i], P[i + 1], P[i + 2]]);
  }
  const lo = 0.3, hi = Math.min(1.2, 0.15 * r.height);
  const band = wood.filter((p) => p[1] > lo && p[1] < hi);
  // the trunk's axis: the centre of the innermost vertices near the base
  const base = wood.filter((p) => p[1] > 0.05 && p[1] < Math.max(0.6, hi));
  let cx = 0, cz = 0;
  for (let it = 0; it < 4; it++) {
    const d = base.map((p) => Math.hypot(p[0] - cx, p[2] - cz));
    const near = base.filter((_, i) => d[i] <= pct(d, 0.35));
    cx = near.reduce((a, p) => a + p[0], 0) / Math.max(1, near.length);
    cz = near.reduce((a, p) => a + p[2], 0) / Math.max(1, near.length);
  }
  const bins = Array.from({ length: 12 }, () => []);
  for (const p of band) {
    const dx = p[0] - cx, dz = p[2] - cz;
    const k = Math.min(11, Math.floor(((Math.atan2(dz, dx) + Math.PI) / (2 * Math.PI)) * 12));
    bins[k].push(Math.hypot(dx, dz));
  }
  const perBin = bins.filter((b) => b.length >= 3).map((b) => pct(b, 0.2));
  const trunk = pct(perBin, 0.5);
  const all = band.map((p) => Math.hypot(p[0] - cx, p[2] - cz));
  console.log(`${r.id.padEnd(16)} ${r.kind.padEnd(8)} h ${r.height.toFixed(1).padStart(5)} m  catalogue ${r.colliderRadius.toFixed(3)}  trunk ${trunk.toFixed(3)} m (wood in band: ${band.length}, p10 ${pct(all, 0.1).toFixed(3)} p50 ${pct(all, 0.5).toFixed(3)} p90 ${pct(all, 0.9).toFixed(3)}; axis ${cx.toFixed(2)},${cz.toFixed(2)})`);
}
