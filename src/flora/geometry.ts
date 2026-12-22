/**
 * Turns a species' prepared GLB (scripts/flora/prepare.py: quantised positions, normals, texture
 * coordinates and the per-vertex shading/wind data) into plain float geometries, one per material
 * slot and level.
 */
import { BufferAttribute, BufferGeometry, Sphere, Vector3, type Mesh, type Object3D } from 'three/webgpu';
import type { SpeciesRecord } from './catalog';

export interface LevelPart {
  readonly slot: number;
  readonly geometry: BufferGeometry;
  readonly triangles: number;
}

const X5 = 255 / 248;

type AttrLike = { count: number; getX(i: number): number; getY(i: number): number; getZ(i: number): number; getW(i: number): number };

function meshesOf(scene: Object3D, level: string): Mesh[] {
  const node = scene.getObjectByName(level);
  if (!node) return [];
  if ((node as Mesh).isMesh) return [node as Mesh];
  return node.children.filter((c): c is Mesh => (c as Mesh).isMesh === true);
}

/** Dequantises one level. Positions come back in metres with the pivot at the origin. */
export function levelParts(scene: Object3D, record: SpeciesRecord, level: 'near' | 'mid' | 'shadow'): LevelPart[] {
  const meshes = meshesOf(scene, level);
  const groups = record.levels[level]?.groups ?? [];
  const [minX, minY, minZ] = record.bounds.min;
  const sx = record.bounds.max[0] - minX, sy = record.bounds.max[1] - minY, sz = record.bounds.max[2] - minZ;
  const parts: LevelPart[] = [];
  for (let i = 0; i < Math.min(meshes.length, groups.length); i++) {
    const src = meshes[i]!.geometry;
    const group = groups[i]!;
    const pos = src.getAttribute('position') as unknown as AttrLike | undefined;
    const nrm = src.getAttribute('normal') as unknown as AttrLike | undefined;
    const uv = src.getAttribute('uv') as unknown as AttrLike | undefined;
    const extra = src.getAttribute('_flora') as unknown as AttrLike | undefined;
    if (!pos || !src.index) continue;
    const n = pos.count;
    const p = new Float32Array(n * 3), nn = new Float32Array(n * 3), t = new Float32Array(n * 2), x = new Float32Array(n * 4);
    const [u0, v0, us, vs] = group.uv;
    for (let k = 0; k < n; k++) {
      p[k * 3] = minX + pos.getX(k) * sx; p[k * 3 + 1] = minY + pos.getY(k) * sy; p[k * 3 + 2] = minZ + pos.getZ(k) * sz;
      if (nrm) {
        const a = nrm.getX(k), b = nrm.getY(k), c = nrm.getZ(k);
        const len = Math.hypot(a, b, c) || 1;
        nn[k * 3] = a / len; nn[k * 3 + 1] = b / len; nn[k * 3 + 2] = c / len;
      } else nn[k * 3 + 1] = 1;
      if (uv) { t[k * 2] = u0 + uv.getX(k) * us; t[k * 2 + 1] = v0 + uv.getY(k) * vs; }
      // the shading data is 5 bits in the top of a byte: 248 is 1.0
      if (extra) { x[k * 4] = extra.getX(k) * X5; x[k * 4 + 1] = extra.getY(k) * X5; x[k * 4 + 2] = extra.getZ(k) * X5; x[k * 4 + 3] = extra.getW(k) * X5; } else x[k * 4] = 1;
    }
    const g = new BufferGeometry();
    g.setAttribute('position', new BufferAttribute(p, 3));
    g.setAttribute('normal', new BufferAttribute(nn, 3));
    g.setAttribute('uv', new BufferAttribute(t, 2));
    g.setAttribute('_flora', new BufferAttribute(x, 4));
    const idx = src.index.array;
    g.setIndex(new BufferAttribute(n > 65535 ? Uint32Array.from(idx) : Uint16Array.from(idx), 1));
    g.boundingSphere = new Sphere(new Vector3(), 1e6);
    parts.push({ slot: group.slot, geometry: g, triangles: idx.length / 3 });
  }
  return parts;
}

/** The impostor card: one quad whose position.xy is the corner in −1..1. */
export function cardGeometry(): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array([-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0]), 3));
  g.setAttribute('normal', new BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  g.setAttribute('uv', new BufferAttribute(new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), 2));
  g.setIndex(new BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
  g.boundingSphere = new Sphere(new Vector3(), 1e6);
  return g;
}
