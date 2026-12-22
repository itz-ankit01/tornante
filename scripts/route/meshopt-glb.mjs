/**
 * Shared by the route's packing scripts: reads the raw meshes the Blender scripts write
 * (<name>.bin + <name>.json: positions f32x3, normals f32x3, uvs f32x2, indices u32) and writes
 * them as one GLB with EXT_meshopt_compression and KHR_mesh_quantization (normals as bytes,
 * texture coordinates as 16-bit), no materials: the game gives each mesh its own.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const { MeshoptEncoder } = await import('meshoptimizer/encoder');
await MeshoptEncoder.ready;

export function readRaw(dir, name) {
  const meta = JSON.parse(readFileSync(resolve(dir, `${name}.json`), 'utf8'));
  const raw = readFileSync(resolve(dir, `${name}.bin`));
  const bytes = new Uint8Array(raw.byteLength);
  bytes.set(raw);
  const V = meta.vertices, T = meta.triangles;
  let o = 0;
  const take = (n, Ctor) => { const a = new Ctor(bytes.buffer, o, n); o += n * Ctor.BYTES_PER_ELEMENT; return a; };
  const position = take(V * 3, Float32Array);
  const normal = take(V * 3, Float32Array);
  const uv = take(V * 2, Float32Array);
  const index = take(T * 3, Uint32Array);
  if (o !== bytes.byteLength) throw new Error(`${name}: ${bytes.byteLength - o} bytes left over`);
  return { name, meta, V, T, position, normal, uv, index };
}

/** `flipV`: write 1 - v (for meshes whose .bin holds glTF-style, top-down coordinates). */
function prepare(mesh, flipV) {
  const indices = Uint32Array.from(mesh.index);
  const [remap, unique] = MeshoptEncoder.reorderMesh(indices, true, true);
  const pos = new Float32Array(unique * 3);
  const nor = new Int8Array(unique * 4);
  const uv = new Uint16Array(unique * 2);
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < mesh.V; i++) {
    const r = remap[i];
    if (r === 0xffffffff) continue;
    for (let c = 0; c < 3; c++) {
      const p = mesh.position[i * 3 + c];
      pos[r * 3 + c] = p;
      if (p < min[c]) min[c] = p;
      if (p > max[c]) max[c] = p;
    }
    const nx = mesh.normal[i * 3], ny = mesh.normal[i * 3 + 1], nz = mesh.normal[i * 3 + 2];
    const l = Math.hypot(nx, ny, nz) || 1;
    nor[r * 4] = Math.round((nx / l) * 127);
    nor[r * 4 + 1] = Math.round((ny / l) * 127);
    nor[r * 4 + 2] = Math.round((nz / l) * 127);
    const u = mesh.uv[i * 2], v = mesh.uv[i * 2 + 1];
    uv[r * 2] = Math.round(Math.min(1, Math.max(0, u)) * 65535);
    uv[r * 2 + 1] = Math.round(Math.min(1, Math.max(0, flipV ? 1 - v : v)) * 65535);
  }
  const small = unique < 65536;
  return { name: mesh.name, unique, tris: mesh.T, pos, nor, uv, idx: small ? Uint16Array.from(indices) : indices, min, max, small };
}

/** Writes the meshes into one GLB; returns its size in bytes and each mesh's counts. */
export function writeGlb(file, meshes, { flipV = false, generator = 'strada scripts/route' } = {}) {
  const lods = meshes.map((m) => prepare(m, flipV));
  const json = {
    asset: { version: '2.0', generator },
    extensionsUsed: ['EXT_meshopt_compression', 'KHR_mesh_quantization'],
    extensionsRequired: ['EXT_meshopt_compression', 'KHR_mesh_quantization'],
    scene: 0,
    scenes: [{ nodes: lods.map((_, i) => i) }],
    nodes: lods.map((l, i) => ({ name: l.name, mesh: i })),
    meshes: [],
    accessors: [],
    bufferViews: [],
    buffers: [],
  };
  const parts = [];
  let offset = 0, virtual = 0;
  const view = (data, count, stride, mode, target) => {
    const enc = Buffer.from(MeshoptEncoder.encodeGltfBuffer(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), count, stride, mode));
    const pad = (-enc.length) & 3;
    parts.push(enc, Buffer.alloc(pad));
    json.bufferViews.push({
      buffer: 1, byteOffset: virtual, byteLength: count * stride, ...(mode === 'ATTRIBUTES' ? { byteStride: stride } : {}), target,
      extensions: { EXT_meshopt_compression: { buffer: 0, byteOffset: offset, byteLength: enc.length, byteStride: stride, count, mode } },
    });
    offset += enc.length + pad;
    virtual += (count * stride + 3) & ~3;
    return json.bufferViews.length - 1;
  };
  const accessor = (a) => { json.accessors.push(a); return json.accessors.length - 1; };
  for (const l of lods) {
    const P = accessor({ bufferView: view(l.pos, l.unique, 12, 'ATTRIBUTES', 34962), componentType: 5126, count: l.unique, type: 'VEC3', min: l.min, max: l.max });
    const N = accessor({ bufferView: view(l.nor, l.unique, 4, 'ATTRIBUTES', 34962), componentType: 5120, normalized: true, count: l.unique, type: 'VEC3' });
    const T = accessor({ bufferView: view(l.uv, l.unique, 4, 'ATTRIBUTES', 34962), componentType: 5123, normalized: true, count: l.unique, type: 'VEC2' });
    const I = accessor({ bufferView: view(l.idx, l.idx.length, l.small ? 2 : 4, 'TRIANGLES', 34963), componentType: l.small ? 5123 : 5125, count: l.idx.length, type: 'SCALAR' });
    json.meshes.push({ name: l.name, primitives: [{ attributes: { POSITION: P, NORMAL: N, TEXCOORD_0: T }, indices: I, mode: 4 }] });
  }
  const body = Buffer.concat(parts);
  json.buffers = [{ byteLength: body.length }, { byteLength: virtual, extensions: { EXT_meshopt_compression: { fallback: true } } }];
  let js = Buffer.from(JSON.stringify(json));
  js = Buffer.concat([js, Buffer.alloc((-js.length) & 3, 0x20)]);
  const header = Buffer.alloc(12);
  header.write('glTF', 0);
  header.writeUInt32LE(2, 4);
  header.writeUInt32LE(12 + 8 + js.length + 8 + body.length, 8);
  const jh = Buffer.alloc(8), bh = Buffer.alloc(8);
  jh.writeUInt32LE(js.length, 0); jh.write('JSON', 4);
  bh.writeUInt32LE(body.length, 0); bh.write('BIN\0', 4);
  mkdirSync(dirname(file), { recursive: true });
  const glb = Buffer.concat([header, jh, js, bh, body]);
  writeFileSync(file, glb);
  return { bytes: glb.length, meshes: lods.map((l) => ({ name: l.name, triangles: l.tris, vertices: l.unique })) };
}
