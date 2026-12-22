/**
 * Seeded procedural beech (Fagus sylvatica, forest-grown): a tall, slender, slightly sinuous
 * trunk with a fluted root flare and a clear bole, a high crown of upward-reaching limbs with
 * secondary branches, and flat leaf-spray cards in near-horizontal layers. Pure geometry
 * (typed arrays): two levels of detail from one skeleton so the transition does not change shape.
 *
 * Per-vertex attributes (see forest-materials.ts):
 *   treeA = (kind 0 bark | 1 leaf, branch sway weight, leaf flutter weight, phase 0..1)
 *   treeB = (crown normal xyz for leaves, exposure 0..1 / bark: 0, 0, 0, 0)
 *   uv    = bark: (around, along); leaf: atlas coordinates of the spray cell
 */
import { createRng, gradientNoise2 } from '../noise';

type V = [number, number, number];

export interface BeechParams {
  seed: number;
  /** total height, metres */
  height: number;
  /** trunk radius at breast height, metres */
  radius: number;
  /** fraction of the height where the crown starts */
  crownBase: number;
  /** 0..1, how much the crown reaches toward local +X (light from a road gap) */
  crownBias: number;
  /** spray atlas grid (cells per side) */
  sprayGrid: number;
  /** young understory beech: short, low dense crown */
  understory?: boolean;
}

export interface TreeArrays {
  positions: Float32Array;
  normals: Float32Array;
  uvs: Float32Array;
  treeA: Float32Array;
  treeB: Float32Array;
  /** bark triangles first, then leaf cards */
  indices: Uint32Array;
  /** number of indices drawn by the bark material (the rest are leaf cards) */
  barkIndexCount: number;
}

export interface BeechVariant {
  params: BeechParams;
  lod0: TreeArrays;
  lod1: TreeArrays;
  height: number;
  /** crown centre (local) and radius, for lighting and bounds */
  crownCenter: V;
  crownRadius: number;
}

const add = (a: V, b: V): V => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const mul = (a: V, s: number): V => [a[0] * s, a[1] * s, a[2] * s];
const dot = (a: V, b: V): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const len = (a: V): number => Math.hypot(a[0], a[1], a[2]);
const norm = (a: V): V => { const l = len(a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
const lerpV = (a: V, b: V, t: number): V => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

/** Rotates v about unit axis k by angle a (Rodrigues). */
function rotate(v: V, k: V, a: number): V {
  const c = Math.cos(a), s = Math.sin(a);
  return add(add(mul(v, c), mul(cross(k, v), s)), mul(k, dot(k, v) * (1 - c)));
}

class Builder {
  pos: number[] = []; nrm: number[] = []; uv: number[] = []; a: number[] = []; b: number[] = [];
  bark: number[] = []; leaf: number[] = [];
  vertex(p: V, n: V, u: number, v: number, ta: [number, number, number, number], tb: [number, number, number, number]): number {
    const i = this.pos.length / 3;
    this.pos.push(p[0], p[1], p[2]); this.nrm.push(n[0], n[1], n[2]); this.uv.push(u, v); this.a.push(...ta); this.b.push(...tb);
    return i;
  }
  tri(a: number, b: number, c: number): void { this.bark.push(a, b, c); }
  leafTri(a: number, b: number, c: number): void { this.leaf.push(a, b, c); }
  build(): TreeArrays {
    return {
      positions: Float32Array.from(this.pos), normals: Float32Array.from(this.nrm), uvs: Float32Array.from(this.uv),
      treeA: Float32Array.from(this.a), treeB: Float32Array.from(this.b),
      indices: Uint32Array.from([...this.bark, ...this.leaf]), barkIndexCount: this.bark.length,
    };
  }
}

interface Axis { points: V[]; radii: number[]; sway: number[]; phase: number }

/** Tube along an axis with parallel-transport frames; `flare` modulates the first rings. */
function tube(bld: Builder, axis: Axis, sides: number, uScale: number, vPerMetre: number, flare?: (ring: number, angle: number) => number): void {
  const { points, radii } = axis;
  const n = points.length;
  const tangents: V[] = points.map((_, i) => norm(sub(points[Math.min(n - 1, i + 1)]!, points[Math.max(0, i - 1)]!)));
  let normal: V = Math.abs(tangents[0]![1]) < 0.9 ? norm(cross(tangents[0]!, [0, 1, 0])) : norm(cross(tangents[0]!, [1, 0, 0]));
  let vAcc = 0;
  const base = bld.pos.length / 3;
  for (let i = 0; i < n; i++) {
    const t = tangents[i]!;
    normal = norm(sub(normal, mul(t, dot(normal, t))));
    const binormal = cross(t, normal);
    if (i > 0) vAcc += len(sub(points[i]!, points[i - 1]!)) * vPerMetre;
    for (let s = 0; s <= sides; s++) {
      const ang = (s / sides) * Math.PI * 2;
      const dir = add(mul(normal, Math.cos(ang)), mul(binormal, Math.sin(ang)));
      const r = radii[i]! * (flare ? flare(i, ang) : 1);
      const p = add(points[i]!, mul(dir, r));
      // moss: on the local -Z (shaded) side and near the base, broken up by noise
      const mossSide = Math.min(1, Math.max(0, (-dir[2] + 0.3) / 1.0)) * (0.5 + 0.5 * gradientNoise2(p[1] * 0.45 + ang, p[1] * 0.2, 91));
      const mossLow = Math.max(0, 1 - Math.max(0, p[1]) / 3.5) * 0.45;
      bld.vertex(p, dir, (s / sides) * uScale, vAcc, [0, axis.sway[i]!, 0, axis.phase], [Math.min(0.85, mossSide * 0.6 + mossLow), 0, 0, 0]);
    }
  }
  const ring = sides + 1;
  for (let i = 0; i < n - 1; i++) {
    for (let s = 0; s < sides; s++) {
      const a = base + i * ring + s, b = a + 1, c = a + ring, d = c + 1;
      // (a, b, c): around × along = outward
      bld.tri(a, b, c); bld.tri(b, d, c);
    }
  }
}

interface Card { center: V; normal: V; up: V; size: number; cell: number; tint: number; phase: number; sway: number }

/** A leaf-spray card bent along its middle (two quads; one flat quad when `flat`), attached at its bottom edge. */
function card(bld: Builder, c: Card, crownCenter: V, crownRadius: number, grid: number, flat = false): void {
  const right = norm(cross(c.up, c.normal));
  const half = c.size * 0.5;
  const cx = c.cell % grid, cy = Math.floor(c.cell / grid);
  const u0 = cx / grid, v0 = cy / grid, du = 1 / grid;
  const fold = 0.16 * c.size;
  // rows: bottom (attach), middle (folded up along the normal), top
  const rows: [number, number][] = flat ? [[0, 0], [1, fold * 0.35]] : [[0, 0], [0.5, fold], [1, fold * 0.35]];
  const crownN = norm(sub(c.center, crownCenter));
  const exposure = Math.min(1, len(sub(c.center, crownCenter)) / Math.max(1e-3, crownRadius));
  const base = bld.pos.length / 3;
  for (const [t, lift] of rows) {
    for (const s of flat ? [-1, 1] : [-1, 0, 1]) {
      const p = add(add(add(c.center, mul(c.up, (t - 0.5) * c.size)), mul(right, s * half)), mul(c.normal, lift * (1 - Math.abs(s) * 0.6)));
      const flutter = Math.min(1, t * 0.8 + Math.abs(s) * 0.35);
      bld.vertex(p, c.normal, u0 + (s * 0.5 + 0.5) * du, v0 + t * du, [1, c.sway, flutter, c.phase], [crownN[0], crownN[1], crownN[2], exposure * 0.7 + c.tint * 0.3]);
    }
  }
  const cols = flat ? 2 : 3;
  for (let r = 0; r < rows.length - 1; r++) {
    for (let s = 0; s < cols - 1; s++) {
      const a = base + r * cols + s, b = a + 1, d = a + cols, e = d + 1;
      bld.leafTri(a, b, d); bld.leafTri(b, e, d);
    }
  }
}

interface Limb { axis: Axis; length: number; children: Axis[] }

/** Generates one beech variant (both LODs). Deterministic in `params.seed`. */
export function generateBeech(params: BeechParams): BeechVariant {
  const rng = createRng(params.seed);
  const H = params.height;
  const r0 = params.radius;
  const grid = params.sprayGrid;

  // ---- trunk axis: slight lean and two low-frequency bends
  const lean: V = [(rng() - 0.5) * 0.1 + params.crownBias * 0.05, 1, (rng() - 0.5) * 0.1];
  const bendA = (rng() - 0.5) * 0.8, bendB = (rng() - 0.5) * 0.6, phA = rng() * 6.28, phB = rng() * 6.28;
  const trunkAt = (t: number): V => {
    const y = t * H;
    return [lean[0] * y + Math.sin(t * 5.1 + phA) * bendA * t, y, lean[2] * y + Math.sin(t * 4.3 + phB) * bendB * t];
  };
  const trunkRadius = (t: number): number => {
    const y = t * H;
    const taper = r0 * (1.05 - 0.86 * Math.pow(t, 0.85));
    return Math.max(0.035, taper * (1 + 0.55 * Math.exp(-y / 0.55)));
  };
  const lobes = 4 + Math.floor(rng() * 3), lobePh = rng() * 6.28;

  // ---- limbs from the crown base up: many, slender, gently curving, with sub-branches
  const crownStart = params.crownBase;
  const limbCount = (params.understory ? 11 : 12) + Math.floor(rng() * 4);
  const limbs: Limb[] = [];
  let azimuth = rng() * Math.PI * 2;
  for (let i = 0; i < limbCount; i++) {
    const t = crownStart + Math.pow(i / limbCount, 0.85) * (0.92 - crownStart) + (rng() - 0.5) * 0.025;
    azimuth += 2.4 + (rng() - 0.5) * 0.7;
    // bias toward +X: pull azimuths toward 0 with probability crownBias
    let az = azimuth;
    if (rng() < params.crownBias * 0.55) az = (rng() - 0.5) * 1.7;
    const toward = az > -0.85 && az < 0.85 ? 1 : 0;
    const spread = params.understory ? 0.95 : 0.55;
    const fromVertical = (spread + (1 - t) * 0.55 + (rng() - 0.5) * 0.25) * (1 + toward * params.crownBias * 0.3);
    const dir: V = norm([Math.cos(az) * Math.sin(fromVertical), Math.cos(fromVertical), Math.sin(az) * Math.sin(fromVertical)]);
    const length = (H * (1 - t) * (0.42 + rng() * 0.26) + 1.2) * (1 + toward * params.crownBias * 0.35) * (params.understory ? 1.15 : 1);
    const start = trunkAt(t);
    const rStart = trunkRadius(t) * (0.42 + rng() * 0.1);
    const pts: V[] = [], radii: number[] = [], sway: number[] = [];
    const segs = 6;
    let d = dir;
    let p = start;
    const wobble = (rng() - 0.5) * 0.25;
    for (let s = 0; s <= segs; s++) {
      const f = s / segs;
      pts.push(p); radii.push(Math.max(0.01, rStart * (1 - 0.85 * f))); sway.push(0.15 + 0.85 * f * f);
      // curve upward (phototropism), a little sideways wobble, droop at the tip
      d = norm(add(d, [wobble * 0.1, 0.06 - f * 0.11, -wobble * 0.08]));
      p = add(p, mul(d, length / segs));
    }
    const axis: Axis = { points: pts, radii, sway, phase: rng() };
    const children: Axis[] = [];
    const childCount = 5 + Math.floor(rng() * 4);
    for (let c = 0; c < childCount; c++) {
      const s = 0.22 + (c / childCount) * 0.72 + (rng() - 0.5) * 0.06;
      const k = Math.min(segs - 1, Math.floor(s * segs));
      const at = lerpV(pts[k]!, pts[k + 1]!, s * segs - k);
      const ld = norm(sub(pts[k + 1]!, pts[k]!));
      const side = norm(cross(ld, [0, 1, 0]));
      const cd = norm(rotate(add(ld, mul(side, (c % 2 ? 1 : -1) * (0.6 + rng() * 0.5))), ld, (rng() - 0.5) * 0.9));
      const cLen = length * (0.34 + rng() * 0.22) * (1 - s * 0.35);
      const cp: V[] = [], cr: number[] = [], cs: number[] = [];
      let q = at, qd = norm(add(cd, [0, 0.2, 0]));
      const cr0 = radii[k]! * 0.5;
      for (let j = 0; j <= 3; j++) {
        const f = j / 3;
        cp.push(q); cr.push(Math.max(0.006, cr0 * (1 - 0.8 * f))); cs.push(sway[k]! + 0.25 * f);
        qd = norm(add(qd, [0, -0.07 * f, 0]));
        q = add(q, mul(qd, cLen / 3));
      }
      children.push({ points: cp, radii: cr, sway: cs, phase: rng() });
    }
    limbs.push({ axis, length, children });
  }

  // ---- leaf cards: sprays along the children and the outer limbs, densest at the tips
  const cards: Card[] = [];
  const addCardsAlong = (ax: Axis, from: number, count: number, size: number): void => {
    const pts = ax.points;
    for (let i = 0; i < count; i++) {
      const f = from + (1 - from) * Math.pow((i + 0.3 + rng() * 0.5) / count, 0.8);
      const k = Math.min(pts.length - 2, Math.floor(f * (pts.length - 1)));
      const at = lerpV(pts[k]!, pts[k + 1]!, f * (pts.length - 1) - k);
      const dir = norm(sub(pts[k + 1]!, pts[k]!));
      // flat sprays: normal mostly up, tilted toward the branch's outward side
      const tilt = (rng() - 0.5) * 1.0;
      const side = norm(cross(dir, [0, 1, 0]));
      let normal = norm(rotate([0, 1, 0], side, tilt * 0.6));
      normal = norm(rotate(normal, dir, (rng() - 0.5) * 1.0));
      let up = norm(sub(add(dir, mul(side, (rng() - 0.5) * 1.4)), mul(normal, dot(dir, normal))));
      if (!Number.isFinite(up[0])) up = [1, 0, 0];
      const center = add(at, add(mul(up, size * 0.38), mul(normal, (rng() - 0.3) * 0.3)));
      cards.push({ center, normal, up, size: size * (0.8 + rng() * 0.45), cell: Math.floor(rng() * grid * grid), tint: rng(), phase: ax.phase, sway: Math.min(1, ax.sway[k]! + 0.15) });
    }
  };
  const cardScale = params.understory ? 1.0 : 1.45;
  for (const limb of limbs) {
    addCardsAlong(limb.axis, 0.38, 3, 1.25 * cardScale);
    for (const ch of limb.children) addCardsAlong(ch, 0.05, 3, 1.15 * cardScale);
  }
  // leader (top of the main stem)
  const leaderPts: V[] = [], leaderR: number[] = [], leaderS: number[] = [];
  for (let i = 0; i <= 5; i++) { const t = 0.9 + i * 0.02; leaderPts.push(trunkAt(t)); leaderR.push(trunkRadius(t)); leaderS.push(0.4 + i * 0.1); }
  const leader: Axis = { points: leaderPts, radii: leaderR, sway: leaderS, phase: rng() };
  addCardsAlong(leader, 0, 6, 1.35 * cardScale);

  // crown centre/radius from the cards
  let cc: V = [0, 0, 0];
  for (const c of cards) cc = add(cc, c.center);
  cc = mul(cc, 1 / cards.length);
  let cr = 0;
  for (const c of cards) cr = Math.max(cr, len(sub(c.center, cc)));

  // ---- LOD 0
  const vPerMetre = 1 / (Math.PI * r0); // bark texture is 2:1, wrapped once around the trunk
  const b0 = new Builder();
  const trunkPts: V[] = [], trunkR: number[] = [], trunkS: number[] = [];
  const trunkRings = 22;
  for (let i = 0; i <= trunkRings; i++) {
    const t = Math.pow(i / trunkRings, 1.35) * 0.97; // denser near the flare
    trunkPts.push(trunkAt(t)); trunkR.push(trunkRadius(t)); trunkS.push(0.12 * t * t);
  }
  trunkPts[0] = [trunkPts[0]![0], -0.35, trunkPts[0]![2]]; // sink into the ground
  const flare = (ring: number, ang: number): number => {
    const y = Math.max(0, trunkPts[ring]![1]);
    return 1 + 0.16 * Math.cos(ang * lobes + lobePh) * Math.exp(-y / 0.7);
  };
  tube(b0, { points: trunkPts, radii: trunkR, sway: trunkS, phase: 0 }, 12, 1, vPerMetre, flare);
  for (const limb of limbs) {
    tube(b0, limb.axis, 6, 1, vPerMetre * 2.5);
    for (const ch of limb.children) tube(b0, ch, 3, 1, vPerMetre * 4);
  }
  for (const c of cards) card(b0, c, cc, cr, grid);

  // ---- LOD 1: same skeleton, coarser tubes, fewer larger cards
  const b1 = new Builder();
  const lodPts = trunkPts.filter((_, i) => i % 4 === 0 || i === trunkPts.length - 1);
  const lodR = trunkR.filter((_, i) => i % 4 === 0 || i === trunkR.length - 1);
  const lodS = trunkS.filter((_, i) => i % 4 === 0 || i === trunkS.length - 1);
  tube(b1, { points: lodPts, radii: lodR, sway: lodS, phase: 0 }, 6, 1, vPerMetre);
  for (const limb of limbs) {
    const ax = limb.axis;
    const keep = (_: unknown, i: number): boolean => i % 3 === 0 || i === ax.points.length - 1;
    tube(b1, { points: ax.points.filter(keep), radii: ax.radii.filter(keep), sway: ax.sway.filter(keep), phase: ax.phase }, 3, 1, vPerMetre * 2.5);
  }
  const cards1 = cards.filter((_, i) => i % 3 === 0).map((c) => ({ ...c, size: c.size * 1.6 }));
  for (const c of cards1) card(b1, c, cc, cr, grid, true);

  return { params, lod0: b0.build(), lod1: b1.build(), height: H, crownCenter: cc, crownRadius: cr };
}

/** Default variant parameters: canopy beeches first, then young understory beeches. */
export function beechVariantParams(index: number, seed: number, sprayGrid: number, understory = false): BeechParams {
  const rng = createRng(seed * 7919 + index * 104729 + (understory ? 7717 : 17));
  if (understory) {
    return { seed: seed * 37 + index * 1213 + 9, height: 7 + rng() * 5, radius: 0.06 + rng() * 0.05, crownBase: 0.16 + rng() * 0.14, crownBias: 0.3, sprayGrid, understory: true };
  }
  return {
    seed: seed * 31 + index * 977 + 5,
    height: 24 + rng() * 8,
    radius: 0.17 + rng() * 0.15,
    crownBase: 0.4 + rng() * 0.14,
    crownBias: index % 2 === 0 ? 0.7 : 0.3,
    sprayGrid,
  };
}

export const triangleCount = (a: TreeArrays): number => a.indices.length / 3;
