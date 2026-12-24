/**
 * Growable indexed triangle mesh in plain typed arrays (no three.js), so the kit's geometry is
 * generated and unit-tested in Node and merged per material before it ever becomes a
 * BufferGeometry.
 *
 * Vertex layout: position(3) normal(3) uv(2) uv1(2) data(4). `data` carries per-vertex inputs for
 * the kit's materials (tone, wear, height above ground, part kind … — each material documents
 * its own meaning).
 */
import { cross3, dot3, norm3, sub3, type V3 } from './math';

export interface MeshData {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  uv1: Float32Array;
  data: Float32Array;
  indices: Uint32Array;
  vertexCount: number;
  triangleCount: number;
}

export type Data4 = readonly [number, number, number, number];

/** How `append` treats a prefab's texture coordinates. */
export interface UvMap {
  /** multiplies uv (a prefab scaled up needs its texture coordinates scaled with it) */
  scale?: number;
  offset?: readonly [number, number];
  /** replaces uv1 on every vertex */
  uv1?: readonly [number, number];
}
const ZERO4: Data4 = [0, 0, 0, 0];

/** An oriented box for physics: unit axes are the columns of the rotation given by `quat`. */
export interface ColliderBox {
  center: V3;
  /** half extents along the box's own x, y, z */
  half: V3;
  /** x, y, z, w */
  quat: [number, number, number, number];
  kind: 'guardrail' | 'wall' | 'rock' | 'parapet' | 'deck' | 'tunnel' | 'post' | 'kerb';
  /** a piece that stands alone across its x axis, not one of a run laid end to end: it keeps its square ends */
  alone?: boolean;
}

export class MeshBuilder {
  private pos: Float32Array;
  private nor: Float32Array;
  private uv: Float32Array;
  private uvb: Float32Array;
  private dat: Float32Array;
  private idx: Uint32Array;
  private nv = 0;
  private ni = 0;

  constructor(vertexCapacity = 1024, indexCapacity = 3072) {
    this.pos = new Float32Array(vertexCapacity * 3);
    this.nor = new Float32Array(vertexCapacity * 3);
    this.uv = new Float32Array(vertexCapacity * 2);
    this.uvb = new Float32Array(vertexCapacity * 2);
    this.dat = new Float32Array(vertexCapacity * 4);
    this.idx = new Uint32Array(indexCapacity);
  }

  get vertexCount(): number { return this.nv; }
  get indexCount(): number { return this.ni; }
  get triangleCount(): number { return this.ni / 3; }

  private growV(extra: number): void {
    const need = this.nv + extra;
    if (need * 3 <= this.pos.length) return;
    const cap = Math.max(need, Math.ceil((this.pos.length / 3) * 1.8));
    const grow = (a: Float32Array, n: number): Float32Array => { const b = new Float32Array(cap * n); b.set(a); return b; };
    this.pos = grow(this.pos, 3);
    this.nor = grow(this.nor, 3);
    this.uv = grow(this.uv, 2);
    this.uvb = grow(this.uvb, 2);
    this.dat = grow(this.dat, 4);
  }

  private growI(extra: number): void {
    const need = this.ni + extra;
    if (need <= this.idx.length) return;
    const b = new Uint32Array(Math.max(need, Math.ceil(this.idx.length * 1.8)));
    b.set(this.idx);
    this.idx = b;
  }

  /** Adds a vertex and returns its index. */
  vertex(p: Readonly<V3>, n: Readonly<V3>, u: number, v: number, data: Data4 = ZERO4, u1 = 0, v1 = 0): number {
    this.growV(1);
    const i = this.nv++;
    this.pos[i * 3] = p[0]; this.pos[i * 3 + 1] = p[1]; this.pos[i * 3 + 2] = p[2];
    this.nor[i * 3] = n[0]; this.nor[i * 3 + 1] = n[1]; this.nor[i * 3 + 2] = n[2];
    this.uv[i * 2] = u; this.uv[i * 2 + 1] = v;
    this.uvb[i * 2] = u1; this.uvb[i * 2 + 1] = v1;
    this.dat[i * 4] = data[0]; this.dat[i * 4 + 1] = data[1]; this.dat[i * 4 + 2] = data[2]; this.dat[i * 4 + 3] = data[3];
    return i;
  }

  position(i: number): V3 {
    return [this.pos[i * 3]!, this.pos[i * 3 + 1]!, this.pos[i * 3 + 2]!];
  }

  setPosition(i: number, p: Readonly<V3>): void {
    this.pos[i * 3] = p[0]; this.pos[i * 3 + 1] = p[1]; this.pos[i * 3 + 2] = p[2];
  }

  normal(i: number): V3 {
    return [this.nor[i * 3]!, this.nor[i * 3 + 1]!, this.nor[i * 3 + 2]!];
  }

  setNormal(i: number, n: Readonly<V3>): void {
    this.nor[i * 3] = n[0]; this.nor[i * 3 + 1] = n[1]; this.nor[i * 3 + 2] = n[2];
  }

  setData(i: number, component: 0 | 1 | 2 | 3, value: number): void {
    this.dat[i * 4 + component] = value;
  }

  /** Counter-clockwise triangle (front face by the right-hand rule). */
  tri(a: number, b: number, c: number): void {
    this.growI(3);
    this.idx[this.ni++] = a; this.idx[this.ni++] = b; this.idx[this.ni++] = c;
  }

  /** Quad a→b→c→d counter-clockwise. */
  quad(a: number, b: number, c: number, d: number): void {
    this.tri(a, b, c);
    this.tri(a, c, d);
  }

  /** Triangle wound so that it faces the same way as its vertex normals. */
  triFacing(a: number, b: number, c: number): void {
    const pa = this.position(a), pb = this.position(b), pc = this.position(c);
    const fn = cross3(sub3(pb, pa), sub3(pc, pa));
    const na = this.normal(a), nb = this.normal(b), nc = this.normal(c);
    const avg: V3 = [na[0] + nb[0] + nc[0], na[1] + nb[1] + nc[1], na[2] + nb[2] + nc[2]];
    if (dot3(fn, avg) >= 0) this.tri(a, b, c);
    else this.tri(a, c, b);
  }

  /** Quad (corners in ring order) wound to face along its vertex normals. */
  quadFacing(a: number, b: number, c: number, d: number): void {
    this.triFacing(a, b, c);
    this.triFacing(a, c, d);
  }

  /**
   * A flat quad from four corners in ring order, with its own vertices and the face normal
   * (flipped to agree with `toward` when given). UVs are assigned per corner.
   */
  flatQuad(p0: Readonly<V3>, p1: Readonly<V3>, p2: Readonly<V3>, p3: Readonly<V3>, uvs: readonly [number, number][], data: Data4 = ZERO4, toward?: Readonly<V3>): void {
    let n = norm3(cross3(sub3(p1, p0), sub3(p3, p0)));
    let order: readonly [Readonly<V3>, Readonly<V3>, Readonly<V3>, Readonly<V3>] = [p0, p1, p2, p3];
    let uvo = uvs;
    if (toward && dot3(n, toward) < 0) {
      n = [-n[0], -n[1], -n[2]];
      order = [p0, p3, p2, p1];
      uvo = [uvs[0]!, uvs[3]!, uvs[2]!, uvs[1]!];
    }
    const a = this.vertex(order[0], n, uvo[0]![0], uvo[0]![1], data);
    const b = this.vertex(order[1], n, uvo[1]![0], uvo[1]![1], data);
    const c = this.vertex(order[2], n, uvo[2]![0], uvo[2]![1], data);
    const d = this.vertex(order[3], n, uvo[3]![0], uvo[3]![1], data);
    this.quad(a, b, c, d);
  }

  /**
   * A flat polygon (a fan over three or more coplanar points in ring order) with its own
   * vertices, per-corner UVs and data (and optionally uv1), and the face normal turned to agree
   * with `toward`.
   */
  face(points: readonly Readonly<V3>[], uvs: readonly (readonly [number, number])[], data: readonly Data4[] | Data4, toward: Readonly<V3>, uv1?: readonly (readonly [number, number])[]): void {
    // Newell's method: a sound normal even when two corners coincide
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < points.length; i++) {
      const a = points[i]!, c = points[(i + 1) % points.length]!;
      nx += (a[1] - c[1]) * (a[2] + c[2]);
      ny += (a[2] - c[2]) * (a[0] + c[0]);
      nz += (a[0] - c[0]) * (a[1] + c[1]);
    }
    const area = Math.hypot(nx, ny, nz);
    // nothing to draw: the polygon has collapsed
    if (area < 1e-9) return;
    let n: V3 = [nx / area, ny / area, nz / area];
    const reversed = dot3(n, toward) < 0;
    if (reversed) n = [-n[0], -n[1], -n[2]];
    const per = Array.isArray(data[0]);
    const ids: number[] = [];
    for (let i = 0; i < points.length; i++) {
      const d = (per ? (data as readonly Data4[])[i]! : (data as Data4));
      ids.push(this.vertex(points[i]!, n, uvs[i]![0], uvs[i]![1], d, uv1 ? uv1[i]![0] : 0, uv1 ? uv1[i]![1] : 0));
    }
    for (let i = 1; i + 1 < ids.length; i++) {
      if (reversed) this.tri(ids[0]!, ids[i + 1]!, ids[i]!);
      else this.tri(ids[0]!, ids[i]!, ids[i + 1]!);
    }
  }

  /**
   * Indexes a grid of `rows` × `cols` vertices starting at `first` (row-major). With
   * `flip` false the triangles face along (column step) × (row step).
   */
  grid(first: number, rows: number, cols: number, flip = false): void {
    for (let r = 0; r < rows - 1; r++) {
      for (let c = 0; c < cols - 1; c++) {
        const a = first + r * cols + c, b = a + 1, d = a + cols, e = d + 1;
        if (flip) { this.tri(a, d, b); this.tri(b, d, e); }
        else { this.tri(a, b, d); this.tri(b, e, d); }
      }
    }
  }

  /**
   * Recomputes smooth, area-weighted normals for the vertices in [firstVertex, vertexCount)
   * from the triangles in [firstIndex, indexCount).
   */
  smoothNormals(firstVertex: number, firstIndex: number): void {
    for (let i = firstVertex * 3; i < this.nv * 3; i++) this.nor[i] = 0;
    for (let t = firstIndex; t < this.ni; t += 3) {
      const a = this.idx[t]!, b = this.idx[t + 1]!, c = this.idx[t + 2]!;
      const ax = this.pos[a * 3]!, ay = this.pos[a * 3 + 1]!, az = this.pos[a * 3 + 2]!;
      const e1x = this.pos[b * 3]! - ax, e1y = this.pos[b * 3 + 1]! - ay, e1z = this.pos[b * 3 + 2]! - az;
      const e2x = this.pos[c * 3]! - ax, e2y = this.pos[c * 3 + 1]! - ay, e2z = this.pos[c * 3 + 2]! - az;
      const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
      for (const v of [a, b, c]) {
        if (v < firstVertex) continue;
        this.nor[v * 3] = this.nor[v * 3]! + nx; this.nor[v * 3 + 1] = this.nor[v * 3 + 1]! + ny; this.nor[v * 3 + 2] = this.nor[v * 3 + 2]! + nz;
      }
    }
    for (let i = firstVertex; i < this.nv; i++) {
      const l = Math.hypot(this.nor[i * 3]!, this.nor[i * 3 + 1]!, this.nor[i * 3 + 2]!);
      if (l > 1e-12) { this.nor[i * 3] = this.nor[i * 3]! / l; this.nor[i * 3 + 1] = this.nor[i * 3 + 1]! / l; this.nor[i * 3 + 2] = this.nor[i * 3 + 2]! / l; }
      else { this.nor[i * 3] = 0; this.nor[i * 3 + 1] = 1; this.nor[i * 3 + 2] = 0; }
    }
  }

  /**
   * An oriented box with flat faces. `ex`, `ey`, `ez` are its unit axes, `half` the half extents.
   * UVs are metres across each face (so textures keep their scale); `skip` omits faces by axis
   * sign, e.g. ['-y'] for a box standing on the ground.
   */
  box(center: Readonly<V3>, ex: Readonly<V3>, ey: Readonly<V3>, ez: Readonly<V3>, half: Readonly<V3>, data: Data4 = ZERO4, skip: readonly string[] = [], uvScale = 1, uvOffset: readonly [number, number] = [0, 0]): void {
    const axes = [ex, ey, ez] as const;
    const corner = (sx: number, sy: number, sz: number): V3 => [
      center[0] + ex[0] * half[0] * sx + ey[0] * half[1] * sy + ez[0] * half[2] * sz,
      center[1] + ex[1] * half[0] * sx + ey[1] * half[1] * sy + ez[1] * half[2] * sz,
      center[2] + ex[2] * half[0] * sx + ey[2] * half[1] * sy + ez[2] * half[2] * sz,
    ];
    const names = ['x', 'y', 'z'] as const;
    for (let axis = 0; axis < 3; axis++) {
      for (const sgn of [1, -1] as const) {
        if (skip.includes(`${sgn > 0 ? '+' : '-'}${names[axis]!}`)) continue;
        const u = (axis + 1) % 3, v = (axis + 2) % 3;
        const s: [number, number, number] = [0, 0, 0];
        const pts: V3[] = [];
        for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
          s[axis] = sgn; s[u] = su; s[v] = sv;
          pts.push(corner(s[0], s[1], s[2]));
        }
        const n: V3 = [axes[axis]![0] * sgn, axes[axis]![1] * sgn, axes[axis]![2] * sgn];
        const hu = half[u]!, hv = half[v]!;
        const uvs: [number, number][] = [
          [uvOffset[0] + -hu * uvScale, uvOffset[1] + -hv * uvScale], [uvOffset[0] + hu * uvScale, uvOffset[1] + -hv * uvScale],
          [uvOffset[0] + hu * uvScale, uvOffset[1] + hv * uvScale], [uvOffset[0] + -hu * uvScale, uvOffset[1] + hv * uvScale],
        ];
        this.flatQuad(pts[0]!, pts[1]!, pts[2]!, pts[3]!, uvs, data, n);
      }
    }
  }

  /**
   * A tube along `axis` from `base`: `sides` facets, radius `r0` at the base and `r1` at the top,
   * smooth normals, optionally capped at the top. UV: u = around (0..1), v = metres along + `v0`.
   */
  tube(base: Readonly<V3>, axis: Readonly<V3>, ex: Readonly<V3>, ez: Readonly<V3>, length: number, r0: number, r1: number, sides: number, data: Data4 = ZERO4, cap = true, v0 = 0, rings = 1): void {
    const first = this.nv;
    for (let k = 0; k <= rings; k++) {
      const t = k / rings;
      const r = r0 + (r1 - r0) * t;
      for (let i = 0; i <= sides; i++) {
        const a = (i / sides) * Math.PI * 2;
        const c = Math.cos(a), s = Math.sin(a);
        const n: V3 = [ex[0] * c + ez[0] * s, ex[1] * c + ez[1] * s, ex[2] * c + ez[2] * s];
        const p: V3 = [base[0] + axis[0] * length * t + n[0] * r, base[1] + axis[1] * length * t + n[1] * r, base[2] + axis[2] * length * t + n[2] * r];
        this.vertex(p, n, i / sides, v0 + length * t, [data[0], data[1], data[2] + length * t, data[3]]);
      }
    }
    for (let k = 0; k < rings; k++) {
      for (let i = 0; i < sides; i++) {
        const a = first + k * (sides + 1) + i, b = a + 1, d = a + sides + 1, e = d + 1;
        this.quadFacing(a, b, e, d);
      }
    }
    if (cap) {
      const top: V3 = [base[0] + axis[0] * length, base[1] + axis[1] * length, base[2] + axis[2] * length];
      const c = this.vertex(top, axis, 0.5, v0 + length, [data[0], data[1], data[2] + length, data[3]]);
      const ring = this.nv;
      for (let i = 0; i <= sides; i++) {
        const a = (i / sides) * Math.PI * 2;
        const p: V3 = [top[0] + (ex[0] * Math.cos(a) + ez[0] * Math.sin(a)) * r1, top[1] + (ex[1] * Math.cos(a) + ez[1] * Math.sin(a)) * r1, top[2] + (ex[2] * Math.cos(a) + ez[2] * Math.sin(a)) * r1];
        this.vertex(p, axis, 0.5 + 0.5 * Math.cos(a), v0 + length, [data[0], data[1], data[2] + length, data[3]]);
      }
      for (let i = 0; i < sides; i++) this.triFacing(c, ring + i, ring + i + 1);
    }
  }

  /**
   * Appends another mesh, placing its local (x, y, z) at origin + ex·x + ey·y + ez·z (axes need
   * not be unit: they scale). Normals are transformed by the same axes and renormalised.
   * `mapData` may rewrite each vertex's data; `uvMap` scales and shifts the prefab's uv and may
   * set every vertex's uv1.
   */
  append(mesh: MeshData, origin: Readonly<V3> = [0, 0, 0], ex: Readonly<V3> = [1, 0, 0], ey: Readonly<V3> = [0, 1, 0], ez: Readonly<V3> = [0, 0, 1], mapData?: (d: [number, number, number, number], localPosition: V3) => void, uvMap?: UvMap): void {
    const us = uvMap?.scale ?? 1, uo = uvMap?.offset ?? [0, 0];
    const first = this.nv;
    this.growV(mesh.vertexCount);
    this.growI(mesh.indices.length);
    const d: [number, number, number, number] = [0, 0, 0, 0];
    for (let i = 0; i < mesh.vertexCount; i++) {
      const x = mesh.positions[i * 3]!, y = mesh.positions[i * 3 + 1]!, z = mesh.positions[i * 3 + 2]!;
      const nx = mesh.normals[i * 3]!, ny = mesh.normals[i * 3 + 1]!, nz = mesh.normals[i * 3 + 2]!;
      const j = this.nv++;
      this.pos[j * 3] = origin[0] + ex[0] * x + ey[0] * y + ez[0] * z;
      this.pos[j * 3 + 1] = origin[1] + ex[1] * x + ey[1] * y + ez[1] * z;
      this.pos[j * 3 + 2] = origin[2] + ex[2] * x + ey[2] * y + ez[2] * z;
      const tx = ex[0] * nx + ey[0] * ny + ez[0] * nz, ty = ex[1] * nx + ey[1] * ny + ez[1] * nz, tz = ex[2] * nx + ey[2] * ny + ez[2] * nz;
      const l = Math.hypot(tx, ty, tz) || 1;
      this.nor[j * 3] = tx / l; this.nor[j * 3 + 1] = ty / l; this.nor[j * 3 + 2] = tz / l;
      this.uv[j * 2] = mesh.uvs[i * 2]! * us + uo[0]; this.uv[j * 2 + 1] = mesh.uvs[i * 2 + 1]! * us + uo[1];
      this.uvb[j * 2] = uvMap?.uv1 ? uvMap.uv1[0] : mesh.uv1[i * 2]!; this.uvb[j * 2 + 1] = uvMap?.uv1 ? uvMap.uv1[1] : mesh.uv1[i * 2 + 1]!;
      d[0] = mesh.data[i * 4]!; d[1] = mesh.data[i * 4 + 1]!; d[2] = mesh.data[i * 4 + 2]!; d[3] = mesh.data[i * 4 + 3]!;
      if (mapData) mapData(d, [x, y, z]);
      this.dat[j * 4] = d[0]; this.dat[j * 4 + 1] = d[1]; this.dat[j * 4 + 2] = d[2]; this.dat[j * 4 + 3] = d[3];
    }
    for (let i = 0; i < mesh.indices.length; i++) this.idx[this.ni++] = mesh.indices[i]! + first;
  }

  /** Axis-aligned bounds of everything added so far. */
  bounds(): { min: V3; max: V3 } {
    const min: V3 = [Infinity, Infinity, Infinity], max: V3 = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < this.nv; i++) {
      for (let k = 0; k < 3; k++) {
        const v = this.pos[i * 3 + k]!;
        if (v < min[k]!) min[k] = v;
        if (v > max[k]!) max[k] = v;
      }
    }
    return { min, max };
  }

  build(): MeshData {
    return {
      positions: this.pos.slice(0, this.nv * 3),
      normals: this.nor.slice(0, this.nv * 3),
      uvs: this.uv.slice(0, this.nv * 2),
      uv1: this.uvb.slice(0, this.nv * 2),
      data: this.dat.slice(0, this.nv * 4),
      indices: this.idx.slice(0, this.ni),
      vertexCount: this.nv,
      triangleCount: this.ni / 3,
    };
  }
}

/** Unit quaternion (x, y, z, w) of the rotation whose columns are the orthonormal axes ex, ey, ez. */
export function quatFromAxes(ex: Readonly<V3>, ey: Readonly<V3>, ez: Readonly<V3>): [number, number, number, number] {
  const m00 = ex[0], m10 = ex[1], m20 = ex[2];
  const m01 = ey[0], m11 = ey[1], m21 = ey[2];
  const m02 = ez[0], m12 = ez[1], m22 = ez[2];
  const tr = m00 + m11 + m22;
  let x: number, y: number, z: number, w: number;
  if (tr > 0) {
    const s = Math.sqrt(tr + 1) * 2;
    w = s / 4; x = (m21 - m12) / s; y = (m02 - m20) / s; z = (m10 - m01) / s;
  } else if (m00 > m11 && m00 > m22) {
    const s = Math.sqrt(1 + m00 - m11 - m22) * 2;
    w = (m21 - m12) / s; x = s / 4; y = (m01 + m10) / s; z = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = Math.sqrt(1 + m11 - m00 - m22) * 2;
    w = (m02 - m20) / s; x = (m01 + m10) / s; y = s / 4; z = (m12 + m21) / s;
  } else {
    const s = Math.sqrt(1 + m22 - m00 - m11) * 2;
    w = (m10 - m01) / s; x = (m02 + m20) / s; y = (m12 + m21) / s; z = s / 4;
  }
  const l = Math.hypot(x, y, z, w) || 1;
  return [x / l, y / l, z / l, w / l];
}
