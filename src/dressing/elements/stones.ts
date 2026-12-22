/**
 * Loose stones: a handful of angular rock shapes (flat-shaded, so they read as broken rock
 * rather than pebbles), reused for rockfall at the foot of cut faces, wall copings and rubble.
 */
import { cross3, hash01, noise3, norm3, sub3, type V3 } from '../math';
import { MeshBuilder, type MeshData } from '../mesh-builder';
import { ROCK_KIND } from '../materials/kinds';

const ICO_T = (1 + Math.sqrt(5)) / 2;
const ICO_V: V3[] = ([
  [-1, ICO_T, 0], [1, ICO_T, 0], [-1, -ICO_T, 0], [1, -ICO_T, 0],
  [0, -1, ICO_T], [0, 1, ICO_T], [0, -1, -ICO_T], [0, 1, -ICO_T],
  [ICO_T, 0, -1], [ICO_T, 0, 1], [-ICO_T, 0, -1], [-ICO_T, 0, 1],
] as V3[]).map((v) => norm3(v));
const ICO_F: [number, number, number][] = [
  [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
  [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
  [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
  [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
];

/**
 * A unit-sized angular stone (fits roughly in a 1 m cube, resting on y = 0). `detail` 0 gives
 * 20 facets, 1 gives 80.
 */
export function stonePrefab(seed: number, detail: 0 | 1): MeshData {
  let verts = ICO_V.map((v) => [...v] as V3);
  let faces = ICO_F.map((f) => [...f] as [number, number, number]);
  if (detail === 1) {
    const mid = new Map<string, number>();
    const midpoint = (a: number, b: number): number => {
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      let m = mid.get(key);
      if (m === undefined) {
        const pa = verts[a]!, pb = verts[b]!;
        m = verts.length;
        verts.push(norm3([(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2, (pa[2] + pb[2]) / 2]));
        mid.set(key, m);
      }
      return m;
    };
    const next: [number, number, number][] = [];
    for (const [a, b, c] of faces) {
      const ab = midpoint(a, b), bc = midpoint(b, c), ca = midpoint(c, a);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = next;
  }
  // push the vertices in and out, squash to a slab-ish block, and flatten the underside
  const sx = 0.5 + 0.18 * hash01(seed, 1), sy = 0.3 + 0.16 * hash01(seed, 2), sz = 0.42 + 0.16 * hash01(seed, 3);
  verts = verts.map((v) => {
    const r = 0.72 + 0.56 * noise3(v[0] * 1.3 + seed * 0.37, v[1] * 1.3 + 3.1, v[2] * 1.3 - seed * 0.11, seed)
      + (detail === 1 ? 0.14 * (noise3(v[0] * 3.1, v[1] * 3.1 + seed, v[2] * 3.1, seed + 5) - 0.5) : 0);
    const y = Math.max(v[1] * r * sy, -sy * 0.55);
    return [v[0] * r * sx, y + sy * 0.55, v[2] * r * sz];
  });
  const b = new MeshBuilder(faces.length * 3, faces.length * 3);
  for (const [i0, i1, i2] of faces) {
    const p0 = verts[i0]!, p1 = verts[i1]!, p2 = verts[i2]!;
    const n = norm3(cross3(sub3(p1, p0), sub3(p2, p0)));
    // each facet is mapped flat, looking along its dominant axis: no stretching, no blending
    const ax = Math.abs(n[0]), ay = Math.abs(n[1]), az = Math.abs(n[2]);
    const uvOf = (p: V3): [number, number] => (ax >= ay && ax >= az ? [p[2], p[1]] : ay >= az ? [p[0], p[2]] : [p[0], p[1]]);
    const [u0, v0] = uvOf(p0), [u1, v1] = uvOf(p1), [u2, v2] = uvOf(p2);
    const a = b.vertex(p0, n, u0, v0), c = b.vertex(p1, n, u1, v1), d = b.vertex(p2, n, u2, v2);
    b.tri(a, c, d);
  }
  return b.build();
}

/**
 * A unit slab (x, z in -0.5..0.5, y in 0..1) with its eight corners knocked about: the shape of
 * a walling or coping stone, in twelve flat-shaded triangles.
 */
export function slabPrefab(seed: number): MeshData {
  const r = (k: number, i: number): number => hash01(seed, k, i, 331) - 0.5;
  const corner = (sx: number, sy: number, sz: number, i: number): V3 => [
    sx * 0.5 + r(1, i) * 0.16, (sy > 0 ? 1 : 0) + (sy > 0 ? r(2, i) * 0.3 : 0), sz * 0.5 + r(3, i) * 0.16,
  ];
  const c: V3[] = [];
  let i = 0;
  for (const sy of [-1, 1]) for (const sz of [-1, 1]) for (const sx of [-1, 1]) c.push(corner(sx, sy, sz, i++));
  // corner index = (sy > 0 ? 4 : 0) + (sz > 0 ? 2 : 0) + (sx > 0 ? 1 : 0)
  const faces: [number, number, number, number, V3][] = [
    [4, 5, 7, 6, [0, 1, 0]], [0, 2, 3, 1, [0, -1, 0]],
    [1, 3, 7, 5, [1, 0, 0]], [0, 4, 6, 2, [-1, 0, 0]],
    [2, 6, 7, 3, [0, 0, 1]], [0, 1, 5, 4, [0, 0, -1]],
  ];
  const b = new MeshBuilder(24, 36);
  for (const [i0, i1, i2, i3, toward] of faces) {
    const p = [c[i0]!, c[i1]!, c[i2]!, c[i3]!] as const;
    const ax = Math.abs(toward[0]), ay = Math.abs(toward[1]);
    const uvOf = (q: V3): [number, number] => (ax > 0.5 ? [q[2], q[1]] : ay > 0.5 ? [q[0], q[2]] : [q[0], q[1]]);
    b.flatQuad(p[0], p[1], p[2], p[3], [uvOf(p[0]), uvOf(p[1]), uvOf(p[2]), uvOf(p[3])], [0, 0, 0, 0], toward);
  }
  return b.build();
}

const slabCache = new Map<number, MeshData>();

/**
 * Sets a slab with its base centre at `base`: `ex`, `ey`, `ez` are its full length, height and
 * thickness as vectors (they need not be square to each other: a leaning stone). `tone` sets its
 * bed tone in the rock material; `grey` makes it a walling stone (grey, like the wall under it)
 * instead of a piece of the cliff.
 */
export function emitSlab(b: MeshBuilder, base: Readonly<V3>, ex: Readonly<V3>, ey: Readonly<V3>, ez: Readonly<V3>, variant: number, tone: number, grey = false): void {
  const key = ((variant % 7) + 7) % 7;
  let mesh = slabCache.get(key);
  if (!mesh) slabCache.set(key, (mesh = slabPrefab(41 + key * 59)));
  const height = Math.hypot(ey[0], ey[1], ey[2]);
  b.append(
    mesh, base, ex, ey, ez,
    (d, local) => { d[0] = 0.5; d[1] = local[1] * height; d[2] = grey ? 0.25 : 0; d[3] = ROCK_KIND.loose; },
    { scale: Math.max(Math.hypot(ex[0], ex[1], ex[2]), height), offset: [tone * 7.3 + variant * 1.7, tone * 3.1], uv1: [tone, 0] },
  );
}

const cache = new Map<string, MeshData>();

/** One of a few cached stone shapes. */
export function stoneVariant(index: number, detail: 0 | 1): MeshData {
  const key = `${index % 6}:${detail}`;
  let m = cache.get(key);
  if (!m) cache.set(key, (m = stonePrefab(17 + (index % 6) * 101, detail)));
  return m;
}

/**
 * Drops a stone of about `size` metres at `base` (its underside sinks a little), turned by `yaw`
 * (its long axis points along (cos yaw, 0, sin yaw)) and tipped by `tilt` radians, or stood along
 * `upAxis`. `tone` sets its bed tone in the rock material; `stretch` scales its three axes;
 * `detail` picks the 20- or 80-facet shape (by default from the size).
 */
export function emitStone(b: MeshBuilder, base: Readonly<V3>, size: number, yaw: number, tilt: number, variant: number, tone: number, stretch: Readonly<V3> = [1, 1, 1], upAxis?: Readonly<V3>, detail?: 0 | 1): void {
  const mesh = stoneVariant(variant, detail ?? (size > 0.34 ? 1 : 0));
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const tx = Math.sin(tilt) * Math.cos(yaw * 3.1), tz = Math.sin(tilt) * Math.sin(yaw * 3.1);
  // the stone's own up: given, or tipped `tilt` in a direction that varies with the yaw
  const up = norm3(upAxis ? [upAxis[0], upAxis[1], upAxis[2]] : [tx, Math.cos(tilt), tz]);
  const ex = norm3(cross3(up, [-s, 0, c]));
  const ez = cross3(ex, up);
  const origin: V3 = [base[0], base[1] - size * 0.12, base[2]];
  b.append(
    mesh, origin,
    [ex[0] * size * stretch[0], ex[1] * size * stretch[0], ex[2] * size * stretch[0]],
    [up[0] * size * stretch[1], up[1] * size * stretch[1], up[2] * size * stretch[1]],
    [ez[0] * size * stretch[2], ez[1] * size * stretch[2], ez[2] * size * stretch[2]],
    // (a loose stone has no joints: its first value is the rock material's "far from any crack")
    (d, local) => { d[0] = 0.5; d[1] = local[1] * size * stretch[1]; d[2] = 0; d[3] = ROCK_KIND.loose; },
    // texture at true scale, each stone looking at a different part of it; the bed tone rides in uv1
    { scale: size * Math.max(stretch[0], stretch[2]), offset: [tone * 7.3 + variant * 1.7, tone * 3.1], uv1: [tone, 0] },
  );
}
