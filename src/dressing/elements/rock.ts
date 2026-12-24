/**
 * Cut rock faces beside the road, built to read as rock and not as walling.
 *
 * - Strata: beds of very different thickness (massive ribs, ordinary beds, packets of thin
 *   flags) that dip and fold along the face, so no course runs level for long; each bed stands
 *   proud or back by an amount that changes along it, and so pinches out.
 * - Joints: every group of beds has its own set, at its own spacing and lean, so cracks stop at
 *   bedding planes instead of running the height of the face. Mesh vertices are drawn onto the
 *   joints and the rows follow the bedding planes, which keeps both crisp without extra geometry.
 * - Form: the batter changes along the run, buttresses stand out and re-entrants and gullies cut
 *   back, the odd block is missing, and the top leans back and is notched.
 * - Brow: a lip of soil and turf overhangs the rock, with grass and roots; at the foot lie
 *   rockfall and an apron of scree.
 *
 * With a ground sampler the height follows the real terrain and the relief is held clear of the
 * ground behind the face; otherwise the plan's height is used, with tapered ends.
 *
 * Buckets: `rockNear` / `rockFar` (the far mesh is a thinning of the near one, so silhouettes
 * agree), `gravel` for the apron and the soil over the brow, `foliage` for the growth. Colliders
 * come from a layout on fixed stations, so physics does not depend on the mesh's level of detail.
 *
 * Vertex contract of the rock material: `uv` = (metres along the face, bedding coordinate in
 * metres — so the texture's own strata dip with the beds); `uv1` = (bed tone, seep);
 * `aData` = (distance to the nearest joint or bedding plane in metres, height above the toe,
 * cap 0..1, kind).
 */
import { clamp, cross3, fbm2, hash01, lerp, madd3, noise1, noise2, norm3, ridged2, smoothstep, sub3, TAU, type V3 } from '../math';
import { quatFromAxes, type ColliderBox } from '../mesh-builder';
import { CUT_FACE_SLOPE, cutProfile } from '../plan';
import { reliefFromGround } from '../relief';
import type { RoadSurface } from '../road-profile';
import type { RockFaceRun } from '../types';
import { GRAVEL_KIND, ROCK_KIND } from '../materials/kinds';
import { emitGrassTuft, emitHanging, emitIvy } from './foliage';
import { edgeFrame, UP, type EdgeFrame } from './frames';
import { tally, type ChunkSet } from './parts';
import { emitStone } from './stones';

export const ROCK = {
  /** spacing of the stations the height, toe and colliders are worked out on, metres */
  layoutStep: 1,
  /** length of one collider box, metres */
  colliderStep: 4,
  /** colliders stand no higher than this: a car never reaches further up */
  colliderHeight: 4,
  /** half the width of the strip of mesh that carries a joint, metres */
  jointHalf: 0.022,
  /** rows this far either side of a bedding plane carry its ledge, metres */
  bedEdge: 0.028,
  /** nothing stands further toward the road than this from the design plane, metres */
  maxProud: 0.9,
} as const;

export interface RockOptions {
  seed: number;
  /** spacing of the mesh columns along the face at the fine level, metres */
  step: number;
  /** fallen stones per metre of face (0 = none) */
  stones: number;
  /** ivy and weeds, 0..1 */
  growth: number;
  /** metres the drawn face stands back from its design plane (scanned cliffs stand in front of it); the colliders do not move */
  setBack?: number;
}

export type BedKind = 'massive' | 'medium' | 'flaggy';

export interface Bed {
  base: number;
  thick: number;
  /** how far the bed stands proud (+) or back (−) at its fullest, metres */
  offset: number;
  /** a weak bed: eroded back, damp, mossy */
  soft: boolean;
  tone: number;
  kind: BedKind;
  /** beds of one group share a set of joints */
  group: number;
}

/**
 * Beds from `lo` up to `hi` in bedding coordinates: massive ribs, runs of ordinary beds and
 * packets of thin flags, in a seeded order.
 */
export function bedding(lo: number, hi: number, seed: number): Bed[] {
  const beds: Bed[] = [];
  let y = lo, unit = 0, group = 0;
  while (y < hi) {
    const r = (k: number, j = 0): number => hash01(unit, k, 71 + j, seed);
    const pick = r(1);
    const push = (thick: number, kind: BedKind, offset: number, soft: boolean, k: number): void => {
      beds.push({ base: y, thick, offset, soft, tone: r(6, k), kind, group });
      y += thick;
    };
    if (pick < 0.24) {
      // a massive rib: stands proud
      push(lerp(1.25, 2.6, r(2)), 'massive', lerp(0.04, 0.36, r(3)), false, 0);
    } else if (pick < 0.86) {
      const n = 1 + Math.floor(r(2) * 3);
      for (let k = 0; k < n && y < hi; k++) {
        const thick = lerp(0.36, 1.05, r(3, k) ** 1.4);
        const soft = r(4, k) < 0.2 && thick < 0.72;
        push(thick, 'medium', soft ? -lerp(0.2, 0.42, r(5, k)) : (r(5, k) - 0.5) * 0.44, soft, k);
      }
    } else {
      // a packet of flags: thin beds weathered back a little, each its own amount
      // (few and not too thin: a tall stack of them read as a pile of planks)
      const n = 2 + Math.floor(r(2) * 3);
      const back = -lerp(0.04, 0.2, r(3));
      for (let k = 0; k < n && y < hi; k++) push(lerp(0.15, 0.32, r(4, k)), 'flaggy', back + (r(5, k) - 0.5) * 0.12, false, k);
    }
    unit++;
    group++;
  }
  return beds;
}

interface Joint { m: number; lean: number }

/** Joints of one group of beds from `from` to `to` along the face: spacing by the kind of rock. */
export function jointSet(kind: BedKind, group: number, from: number, to: number, seed: number): Joint[] {
  const [lo, hi] = kind === 'massive' ? [2.4, 7.2] : kind === 'medium' ? [1.25, 4.2] : [0.7, 1.9];
  const out: Joint[] = [];
  const r = (k: number, i: number): number => hash01(group, k, i, seed + 733);
  for (let m = from - hi + r(1, 0) * hi; m < to + hi; m += lerp(lo, hi, r(2, out.length) ** 1.25)) {
    out.push({ m, lean: (r(3, out.length) - 0.5) * 0.56 });
  }
  return out;
}

/** The face on fixed stations: where its toe stands and how high and deep the cut is. Independent of the mesh's detail. */
export interface RockFaceLayout {
  n: number;
  /** metres between stations */
  ds: number;
  /** centre line → toe, per station */
  offset: Float32Array;
  /** height of the cut above the toe */
  H: Float32Array;
  /** how far back from the toe the brow lies */
  depth: Float32Array;
}

export function rockFaceLayout(run: RockFaceRun, surface: RoadSurface, seed: number): RockFaceLayout {
  const { side } = run;
  const len = run.to - run.from;
  const n = Math.max(2, Math.round(len / ROCK.layoutStep)) + 1;
  const ds = len / (n - 1);
  const ground = surface.ground;
  const relief = ground ? reliefFromGround(surface.road, ground) : null;
  const offset = new Float32Array(n), H = new Float32Array(n), depth = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let off = run.offset;
    if (ground) {
      // where the terrain already stands high at the planned toe, bring the toe forward onto low ground
      const s = surface.sample(run.from + i * ds);
      for (let k = 0; k < 6 && off > s.halfWidth + 1; k++) {
        if (surface.pointOn(s, side * off).y - surface.edgeHeight(s, side) <= 0.6) break;
        off -= 0.25;
      }
    }
    offset[i] = off;
  }
  const smooth = (a: Float32Array, min: boolean): void => {
    for (let pass = 0; pass < 2; pass++) {
      const src = Float32Array.from(a);
      for (let i = 1; i < n - 1; i++) {
        const v = (src[i - 1]! + 2 * src[i]! + src[i + 1]!) / 4;
        a[i] = min ? Math.min(src[i]!, v) : v;
      }
    }
  };
  smooth(offset, true);
  const ramp = Math.min(8, len / 3);
  for (let i = 0; i < n; i++) {
    const d = run.from + i * ds;
    // the face dies away into the ground at a free end, and stands full height against a portal
    const taper = (run.abutsStart ? 1 : smoothstep(run.from, run.from + ramp, d)) * (run.abutsEnd ? 1 : 1 - smoothstep(run.to - ramp, run.to, d));
    if (relief) {
      const cp = cutProfile(relief, d, side, offset[i]!);
      H[i] = Math.min(cp.height, 18) * taper;
      depth[i] = cp.depth;
    } else {
      H[i] = run.height * (0.7 + 0.3 * noise1(d / 19, seed)) * taper;
      depth[i] = H[i]! / CUT_FACE_SLOPE + 0.4;
    }
  }
  smooth(H, false);
  smooth(depth, false);
  return { n, ds, offset, H, depth };
}

/** The run's own seed: everything about one face follows from it. */
export const rockRunSeed = (run: RockFaceRun, seed: number): number => Math.floor(hash01(Math.round((run.key ?? run.from) * 10), run.side, 3, seed) * 1e6);

/** Buttresses (+) and re-entrants (−) along a face: [centre, half width, amplitude, how high it reaches 0..1]. */
function buttresses(run: RockFaceRun, seed: number): [number, number, number, number][] {
  const out: [number, number, number, number][] = [];
  const r = (k: number): number => hash01(seed, k, out.length, 911);
  for (let m = run.from + 4 + r(1) * 12; m < run.to - 4; m += 8 + r(2) * 17) {
    const proud = r(3) < 0.68;
    out.push([m, lerp(1.4, 4.2, r(4)), proud ? lerp(0.35, 0.95, r(5)) : -lerp(0.3, 0.75, r(5)), lerp(0.45, 1.1, r(6))]);
  }
  return out;
}

/**
 * The large form of a face `m` metres along the road and `hn` (0..1) of the way up: metres
 * toward the road from the design plane. Depends on the run and the seed only, so the colliders
 * can ask it too.
 */
function macroForm(shapes: readonly (readonly [number, number, number, number])[], seed: number, m: number, hn: number, height: number): number {
  let d = 0;
  for (let i = 0; i < shapes.length; i++) {
    const sh = shapes[i]!;
    const t = (m - sh[0]) / sh[1];
    if (t > 2.4 || t < -2.4) continue;
    d += sh[2] * Math.exp(-t * t) * (1 - smoothstep(sh[3] * 0.7, sh[3], hn));
  }
  d += (fbm2(m / 11, (hn * height) / 7, seed + 11, 3) - 0.5) * 0.62 * clamp(height / 5, 0.3, 1);
  return d;
}

/** Fixed colliders along a face, from its layout: one box every few metres, standing as far forward as the rock does. */
export function rockFaceColliders(run: RockFaceRun, surface: RoadSurface, seed: number, known?: RockFaceLayout): { box: ColliderBox; distance: number }[] {
  const rs = rockRunSeed(run, seed);
  const layout = known ?? rockFaceLayout(run, surface, rs);
  const shapes = buttresses(run, rs);
  const { side } = run;
  const stride = Math.max(1, Math.round(ROCK.colliderStep / layout.ds));
  const out: { box: ColliderBox; distance: number }[] = [];
  const frameAt = (i: number): EdgeFrame => edgeFrame(surface, run.from + i * layout.ds, side, layout.offset[i]!);
  const toeOf = (f: EdgeFrame): V3 => [f.p[0], (surface.ground ? f.ground : f.p[1] - 0.12) - 0.3, f.p[2]];
  // First every box: its stretch of toe and how far toward the road the rock stands anywhere a car
  // could touch it along that stretch.
  interface Span { i: number; i1: number; h: number; fa: EdgeFrame; fb: EdgeFrame; fm: EdgeFrame; pa: V3; pb: V3; proud: number }
  const spans: (Span | null)[] = [];
  for (let i = 0; i + 1 < layout.n; i += stride) {
    const i1 = Math.min(layout.n - 1, i + stride);
    const h = Math.min(ROCK.colliderHeight, (layout.H[i]! + layout.H[i1]!) / 2);
    const fa = frameAt(i), fb = frameAt(i1), fm = frameAt((i + i1) >> 1);
    const pa = toeOf(fa), pb = toeOf(fb);
    const span = Math.hypot(pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]);
    if (h < 0.5 || span < 0.2) {
      spans.push(null);
      continue;
    }
    let proud = 0.3;
    for (let k = i; k <= i1; k++) {
      const m = run.from + k * layout.ds, Hk = layout.H[k]!;
      for (const hh of [0.5, 1.2, 2.2]) if (hh < Hk) proud = Math.max(proud, Math.min(ROCK.maxProud, macroForm(shapes, rs, m, hh / Hk, Hk)) + 0.22);
    }
    spans.push({ i, i1, h, fa, fb, fm, pa, pb, proud });
  }
  // Then their road-side faces as one continuous line: at each joint both boxes stand as far out
  // as the prouder of the two, and each face runs straight from one joint to the next. A car
  // brushing the rock slides along a gently kinked face and never meets the square end of a box
  // that stands further out than the last (which stopped it dead). Every face is at least as far
  // out as its own rock, so nothing a car can touch stands in front of its collider.
  for (let k = 0; k < spans.length; k++) {
    const s = spans[k];
    if (!s) continue;
    const before = spans[k - 1];
    const after = spans[k + 1];
    const proudA = Math.max(s.proud, before ? before.proud : 0);
    const proudB = Math.max(s.proud, after ? after.proud : 0);
    const a: V3 = [s.pa[0] - s.fa.out[0] * proudA, s.pa[1], s.pa[2] - s.fa.out[2] * proudA];
    const b: V3 = [s.pb[0] - s.fb.out[0] * proudB, s.pb[1], s.pb[2] - s.fb.out[2] * proudB];
    const length = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    const ex = norm3(sub3(b, a));
    const dt = s.fm.out[0] * ex[0] + s.fm.out[2] * ex[2];
    const ez = norm3([s.fm.out[0] - ex[0] * dt, -ex[1] * dt, s.fm.out[2] - ex[2] * dt]);
    const ey = cross3(ez, ex);
    const depth = 0.75 + Math.max(proudA, proudB) / 2;
    const mid: V3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + s.h / 2, (a[2] + b[2]) / 2];
    // no overhang past the joints: a box end reaching past its neighbour's face would be a lip
    out.push({ box: { center: madd3(mid, ez, depth), half: [length / 2, s.h / 2, depth], quat: quatFromAxes(ex, ey, ez), kind: 'rock' }, distance: run.from + ((s.i + s.i1) / 2) * layout.ds });
  }
  return out;
}

export interface RockFaceResult {
  /** metres along the toe */
  length: number;
  /** highest point above the toe */
  peak: number;
  columns: number;
  rows: number;
  beds: number;
  /** joints drawn into the mesh */
  joints: number;
}

export function buildRockFace(run: RockFaceRun, surface: RoadSurface, chunks: ChunkSet, opts: RockOptions): RockFaceResult {
  const { side } = run;
  const len = run.to - run.from;
  const seed = rockRunSeed(run, opts.seed);
  const rnd = (k: number, j = 0): number => hash01(seed, k, j, opts.seed);
  const ground = surface.ground;
  const pivot = run.pivot ?? (run.from + run.to) / 2;
  const layout = rockFaceLayout(run, surface, seed);
  const shapes = buttresses(run, seed);

  // ---- mesh columns, evenly spaced; everything about a column is read off the layout
  const cols = Math.max(3, Math.round(len / opts.step) + 1);
  const dm = len / (cols - 1);
  const colM = Float64Array.from({ length: cols }, (_, j) => run.from + j * dm);
  const fromLayout = (a: Float32Array, m: number): number => {
    const f = clamp((m - run.from) / layout.ds, 0, layout.n - 1);
    const i = Math.min(layout.n - 2, Math.floor(f));
    return lerp(a[i]!, a[i + 1]!, f - i);
  };
  // the brow is notched where water and frost have taken blocks, and never dead level
  const notches: [number, number, number][] = [];
  for (let m = run.from + 3 + rnd(60) * 9; m < run.to - 3; m += 6 + rnd(61, notches.length) * 15) notches.push([m, lerp(0.6, 1.7, rnd(62, notches.length)), lerp(0.1, 0.3, rnd(63, notches.length))]);
  const notchAt = (m: number): number => {
    let v = 0;
    for (const [c, half, depth] of notches) v = Math.max(v, depth * Math.exp(-(((m - c) / half) ** 2)));
    return v;
  };
  const frames: EdgeFrame[] = [];
  const toe: V3[] = [];
  const H = new Float32Array(cols), depth = new Float32Array(cols), offsets = new Float32Array(cols), slope = new Float32Array(cols), room = new Float32Array(cols);
  for (let j = 0; j < cols; j++) {
    const m = colM[j]!;
    offsets[j] = fromLayout(layout.offset, m);
    const f = edgeFrame(surface, m, side, offsets[j]!);
    frames.push(f);
    toe.push([f.p[0], (ground ? f.ground : f.p[1] - 0.12) - 0.3, f.p[2]]);
    const h0 = fromLayout(layout.H, m);
    H[j] = Math.max(0, h0 * (1 - notchAt(m)) + (noise1(m / 1.7, seed + 41) - 0.5) * 0.22 * smoothstep(0.5, 2, h0));
    depth[j] = fromLayout(layout.depth, m);
    // the batter: as steep as the cut, steeper in stretches (never flatter: that would be inside the hill)
    slope[j] = CUT_FACE_SLOPE * lerp(1, 1.8, smoothstep(0.42, 0.85, noise1(m / 37, seed + 31)));
  }
  {
    // how far the ground stands behind the design plane of the face: hollows may not reach it.
    // Probed every metre or so (the ground does not change faster) and read off for each column.
    const stride = Math.max(1, Math.round(1 / dm));
    const probed: number[] = [], at: number[] = [];
    for (let j = 0; j < cols; j += stride) {
      let free = 2.4;
      if (ground && H[j]! > 0.5) {
        const f = frames[j]!, t = toe[j]!;
        for (const frac of [0.3, 0.6, 0.92]) {
          const h = H[j]! * frac;
          const bx = t[0] + f.out[0] * (h / slope[j]!), bz = t[2] + f.out[2] * (h / slope[j]!), by = t[1] + h;
          for (let back = 0.25; back < free; back += 0.25) {
            if (ground(bx + f.out[0] * back, bz + f.out[2] * back) >= by - 0.05) { free = back - 0.05; break; }
          }
        }
      }
      probed.push(free);
      at.push(j);
    }
    for (let pass = 0; pass < 2; pass++) {
      const src = probed.slice();
      for (let i = 1; i < probed.length - 1; i++) probed[i] = Math.min(src[i]!, (src[i - 1]! + 2 * src[i]! + src[i + 1]!) / 4);
    }
    for (let j = 0; j < cols; j++) {
      const i = Math.min(probed.length - 1, Math.floor(j / stride)), i1 = Math.min(probed.length - 1, i + 1);
      room[j] = Math.min(lerp(probed[i]!, probed[i1]!, i1 > i ? (j - at[i]!) / (at[i1]! - at[i]!) : 0), probed[i]!, probed[i1]!);
    }
  }
  let peak = 0;
  for (let j = 0; j < cols; j++) peak = Math.max(peak, H[j]!);

  // what depends on the distance along the face only, worked out once per column
  const colNotch = Float32Array.from(colM, (m) => notchAt(m));
  const colLean = Float32Array.from(colM, (m) => 0.18 + 0.4 * noise1(m / 9, seed + 25));
  /** the buttresses and re-entrants within reach of each column */
  const colShapes: (readonly [number, number, number, number])[][] = Array.from(colM, (m) => shapes.filter((sh) => Math.abs((m - sh[0]) / sh[1]) <= 2.6));

  interface Column { t: V3; out: V3; H: number; slope: number; room: number; notch: number; lean: number; gully: number; wall: number; shapes: readonly (readonly [number, number, number, number])[] }
  /** Everything about the face at a fractional column: toe, outward direction, height, batter, clearance. */
  const at = (m: number): Column => {
    const f = clamp((m - run.from) / dm, 0, cols - 1);
    const j = Math.min(cols - 2, Math.floor(f)), u = f - j;
    const a = frames[j]!.out, b = frames[j + 1]!.out, ta = toe[j]!, tb = toe[j + 1]!;
    return {
      t: [lerp(ta[0], tb[0], u), lerp(ta[1], tb[1], u), lerp(ta[2], tb[2], u)],
      out: norm3([lerp(a[0], b[0], u), 0, lerp(a[2], b[2], u)]),
      H: lerp(H[j]!, H[j + 1]!, u), slope: lerp(slope[j]!, slope[j + 1]!, u), room: lerp(room[j]!, room[j + 1]!, u),
      notch: lerp(colNotch[j]!, colNotch[j + 1]!, u), lean: lerp(colLean[j]!, colLean[j + 1]!, u), gully: lerp(colGully[j]!, colGully[j + 1]!, u), wall: lerp(colWall[j]!, colWall[j + 1]!, u),
      shapes: colShapes[u < 0.5 ? j : j + 1]!,
    };
  };

  // ---- structure: the beds dip and fold along the face
  const foldAmp = lerp(3.2, 7.5, rnd(1)), foldLen = lerp(55, 110, rnd(2));
  const dip = clamp((rnd(3) - 0.5) * 0.5, -7 / Math.max(len / 2, 1), 7 / Math.max(len / 2, 1));
  const structure = (m: number): number => dip * (m - pivot) + (noise1(m / foldLen, seed + 3) - 0.5) * 2 * foldAmp + (noise1(m / 21, seed + 5) - 0.5) * 1.2;
  const S = Float64Array.from(colM, (m) => structure(m));
  let lo = Infinity, hi = -Infinity;
  for (let j = 0; j < cols; j++) {
    lo = Math.min(lo, S[j]!);
    hi = Math.max(hi, H[j]! + S[j]!);
  }
  const beds = bedding(lo - 0.4, hi + 0.4, seed);
  /** how far block `q` of a group is set in or out of the face, metres (before its tilt): now and then one is missing */
  const blockSet = (group: number, q: number, big: number): number =>
    (hash01(group, q, 1, seed + 17) - 0.5) * 0.4 * big - (hash01(group, q, 4, seed + 17) < 0.07 ? lerp(0.3, 0.62, hash01(group, q, 5, seed + 17)) : 0);
  interface Group { kind: BedKind; base: number; top: number; joints: Joint[]; run: Float32Array; step: Float32Array }
  /** groups by their number (they are numbered from 0 in bedding order) */
  const groups: Group[] = [];
  for (const b of beds) {
    const g = groups[b.group];
    if (g) { g.top = b.base + b.thick; continue; }
    const joints = jointSet(b.kind, b.group, run.from, run.to, seed);
    // along the face the texture runs with the surface: every joint adds the depth of the step
    // between its two blocks to the run of all that follows, so the side of a block is not a
    // smear. The same for every row of the group, so its rows agree.
    // (the step at a joint is what its two blocks differ by there: how far each is set in or
    // out, and how far each has turned by the time it reaches the joint — a block three metres
    // long that is turned a little stands a foot proud at one end)
    const along = new Float32Array(joints.length + 1);
    const step = new Float32Array(joints.length + 2);
    const big = b.kind === 'massive' ? 1 : 0.62;
    const standsAt = (k: number, m: number): number => {
      const l = k > 0 ? joints[k - 1]!.m : -Infinity, r = k < joints.length ? joints[k]!.m : Infinity;
      const turn = Number.isFinite(l) && Number.isFinite(r) ? (hash01(b.group, k, 2, seed + 17) - 0.5) * 0.2 * clamp(m - (l + r) / 2, -3, 3) * big : 0;
      return blockSet(b.group, k, big) + turn;
    };
    for (let q = 1; q <= joints.length; q++) {
      const mq = joints[q - 1]!.m;
      step[q] = b.kind === 'flaggy' ? 0 : Math.abs(standsAt(q, mq) - standsAt(q - 1, mq));
      along[q] = along[q - 1]! + step[q]!;
    }
    groups[b.group] = { kind: b.kind, base: b.base, top: b.base + b.thick, joints, run: along, step };
  }

  // mesh rows in bedding coordinates: a pair hugging each bedding plane (a single row between
  // thin flags), and rows inside the thicker beds
  const rowY: number[] = [], rowBed: number[] = [];
  /** -1: the lowest row of a bed, +1: its highest, 0: inside it, 2: a plane shared by two thin beds */
  const rowEdge: (-1 | 0 | 1 | 2)[] = [];
  beds.forEach((b, bi) => {
    const prevThin = bi > 0 && beds[bi - 1]!.kind === 'flaggy' && b.kind === 'flaggy';
    if (prevThin) { rowY.push(b.base); rowBed.push(bi); rowEdge.push(2); }
    else { rowY.push(b.base + ROCK.bedEdge); rowBed.push(bi); rowEdge.push(-1); }
    const inner = b.kind === 'flaggy' ? 1 : b.thick > 1.7 ? 3 : b.thick > 0.8 ? 2 : 1;
    for (let k = 1; k <= inner; k++) { rowY.push(b.base + (b.thick * k) / (inner + 1)); rowBed.push(bi); rowEdge.push(0); }
    const nextThin = bi + 1 < beds.length && beds[bi + 1]!.kind === 'flaggy' && b.kind === 'flaggy';
    if (!nextThin) { rowY.push(b.base + b.thick - ROCK.bedEdge); rowBed.push(bi); rowEdge.push(1); }
  });
  const R = rowY.length;
  const CAP = 4;
  const rows = R + CAP;

  // gullies where water has cut back into the face
  const gullies: number[] = [];
  for (let m = run.from + 8 + rnd(4) * 25; m < run.to - 8; m += 22 + rnd(5, gullies.length) * 45) gullies.push(m);
  const gullyAt = (m: number): number => {
    let g = 0;
    for (const c of gullies) g = Math.max(g, Math.exp(-(((m - c) / 1.5) ** 2)));
    return g;
  };
  const colGully = Float32Array.from(colM, (m) => gullyAt(m));
  // The sides of a gully run back into the hill, square to the road: `metres along` barely moves
  // across them, and a texture mapped by it alone is smeared into stripes there. So the texture
  // is carried round each side — u also advances by how far the face steps back, as it does
  // across the step of a joint (`run`).
  const colWall = new Float32Array(cols);
  for (let j = 1; j < cols; j++) colWall[j] = colWall[j - 1]! + Math.abs(colGully[j]! - colGully[j - 1]!) * 0.75;

  const bedAt = (y: number): number => {
    let a = 0, b = beds.length - 1;
    while (a < b) {
      const mid = (a + b + 1) >> 1;
      if (beds[mid]!.base <= y) a = mid; else b = mid - 1;
    }
    return a;
  };

  // ---- the grid
  const P = new Float32Array(cols * rows * 3);
  /** per vertex: metres along, height above the toe, bedding coordinate, distance to a joint or bedding plane, tone, seep, cap */
  const A = new Float32Array(cols * rows * 7);
  /** -1: the vertex closes the block on its left (a joint runs just to its right); +1: it opens the block on its right */
  const snap = new Int8Array(cols * rows);
  const fine = dm <= 0.55;
  /** The surface at `m` metres along and `h` metres up a column: writes the vertex (j, r). */
  const place = (j: number, r: number, m: number, h: number, s: number, c: Column, edge: -1 | 0 | 1 | 2, snapped: boolean): void => {
    const y = h + s;
    const bi = bedAt(y), bed = beds[bi]!;
    const group = groups[bed.group]!;
    const gMid = (group.base + group.top) / 2;
    const hn = c.H > 0.01 ? h / c.H : 0;
    // the block this point belongs to: between two joints of its group
    const js = group.joints;
    let lo2 = 0, hi2 = js.length;
    while (lo2 < hi2) {
      const mid = (lo2 + hi2) >> 1;
      if (js[mid]!.m + js[mid]!.lean * (y - gMid) <= m) lo2 = mid + 1; else hi2 = mid;
    }
    const q = lo2;
    const blockLeft = q > 0 ? js[q - 1]!.m + js[q - 1]!.lean * (y - gMid) : -Infinity;
    const blockRight = q < js.length ? js[q]!.m + js[q]!.lean * (y - gMid) : Infinity;
    const phi = clamp((y - bed.base) / bed.thick, 0, 1);
    // ---- displacement toward the road
    let D = macroForm(c.shapes, seed, m, hn, c.H);
    // each bed stands proud or back, more in some stretches than others, and so pinches out
    D += bed.offset * (0.25 + 1.1 * noise1(m / 19 + bi * 3.7, seed + 13));
    if (group.kind !== 'flaggy') {
      // each block is a plane of its own: set in or out (sometimes missing), turned a little
      const big = group.kind === 'massive' ? 1 : 0.62;
      const mc = Number.isFinite(blockLeft) && Number.isFinite(blockRight) ? (blockLeft + blockRight) / 2 : m;
      D += blockSet(bed.group, q, big);
      D += (hash01(bed.group, q, 2, seed + 17) - 0.5) * 0.2 * clamp(m - mc, -3, 3) * big;
      D += (hash01(bed.group, q, 3, seed + 17) - 0.5) * 0.36 * (phi - 0.5);
    } else {
      D += (noise2(m / 0.9, bi * 1.7, seed + 19) - 0.5) * 0.16;
    }
    // a shadow line under every bed
    if (edge === -1) D -= 0.05;
    // broken surface, as fine as the mesh can carry
    D += (ridged2(m / 1.9, y / 1.2, seed + 21) - 0.5) * 0.15;
    if (fine) D += (noise2(m / 1.05, y / 0.9, seed + 23) - 0.5) * 0.07;
    const gully = c.gully;
    D -= gully * 0.75 * smoothstep(0.08, 0.5, hn);
    // the top weathers back
    D -= c.lean * smoothstep(0.72, 1, hn);
    // nothing sticks out at the toe, a low face has little relief, no hollow reaches the ground
    // behind and no nose overhangs the road
    const relief = smoothstep(0, 0.4, h) * (0.35 + 0.65 * smoothstep(0, 1.2, c.H));
    D *= relief;
    D = clamp(D - (opts.setBack ?? 0) * relief, -Math.max(0.05, c.room - 0.18), ROCK.maxProud);

    const cosB = c.slope / Math.hypot(c.slope, 1), sinB = 1 / Math.hypot(c.slope, 1);
    const back = h / c.slope;
    const o = (j * rows + r) * 3;
    P[o] = c.t[0] + c.out[0] * (back - cosB * D);
    P[o + 1] = c.t[1] + h + sinB * D;
    P[o + 2] = c.t[2] + c.out[2] * (back - cosB * D);
    const seamBed = edge === 0 ? Math.min(y - bed.base, bed.base + bed.thick - y) : 0;
    let seamJoint: number;
    if (!snapped) {
      seamJoint = group.kind === 'flaggy' ? 1 : Math.min(m - blockLeft, blockRight - m);
    } else {
      // On a joint. Where its two blocks stand flush it is a crack, and the material draws the
      // strip of mesh that carries it as a dark line. Where one block stands a hand's breadth or
      // more behind the other, that strip is the side of a block: rock in shade (the texture is
      // carried across it by the group's `run`), not a black panel as deep as the step.
      // (joint q lies between blocks q - 1 and q)
      const step = group.step[m - blockLeft < blockRight - m ? q : q + 1]! * relief;
      seamJoint = clamp((step - 0.05) * 0.45, 0, 0.2);
    }
    const a2 = (j * rows + r) * 7;
    A[a2] = m + group.run[q]! + c.wall; A[a2 + 1] = h; A[a2 + 2] = y;
    A[a2 + 3] = clamp(Math.min(seamBed, seamJoint), 0, 0.5);
    A[a2 + 4] = clamp(bed.tone * 0.7 + hash01(bed.group, q, 9, seed) * 0.5 - 0.1, 0, 1);
    A[a2 + 5] = Math.max(gully, bed.soft ? 0.6 : 0, c.notch * 2.4 * smoothstep(0.5, 1, hn));
    A[a2 + 6] = 0.42 * smoothstep(0.86, 1, hn);
  };
  const copyVertex = (j: number, r: number, from: number): void => {
    P.copyWithin((j * rows + r) * 3, (j * rows + from) * 3, (j * rows + from) * 3 + 3);
    A.copyWithin((j * rows + r) * 7, (j * rows + from) * 7, (j * rows + from) * 7 + 7);
  };
  const claimed = new Uint8Array(cols);
  /** what the row below did at each column: 0 live, 1 clamped to the toe, 2 clamped to the brow */
  const below = new Uint8Array(cols);
  const columns: Column[] = Array.from({ length: cols }, (_, j) => ({ t: toe[j]!, out: frames[j]!.out, H: H[j]!, slope: slope[j]!, room: room[j]!, notch: colNotch[j]!, lean: colLean[j]!, gully: colGully[j]!, wall: colWall[j]!, shapes: colShapes[j]! }));
  let jointsDrawn = 0;
  for (let r = 0; r < R; r++) {
    const yb = rowY[r]!, edge = rowEdge[r]!;
    const group = groups[beds[rowBed[r]!]!.group]!;
    const gMid = (group.base + group.top) / 2;
    // draw the nearest pair of columns onto each joint that crosses this row inside the face
    // (thin flags are too closely jointed for that)
    claimed.fill(0);
    if (group.kind !== 'flaggy' && dm <= 1.2) {
      for (const jq of group.joints) {
        const mq = jq.m + jq.lean * (yb - gMid);
        if (mq <= run.from + dm * 1.2 || mq >= run.to - dm * 1.2) continue;
        const jl = Math.floor((mq - run.from) / dm), jr = jl + 1;
        if (jl < 1 || jr > cols - 2 || claimed[jl] || claimed[jr]) continue;
        const hq = yb - structure(mq);
        if (hq <= 0.05 || hq >= Math.min(H[jl]!, H[jr]!) - 0.05) continue;
        claimed[jl] = 1; claimed[jr] = 2;
        snap[jl * rows + r] = -1;
        snap[jr * rows + r] = 1;
        jointsDrawn++;
        const ml = mq - ROCK.jointHalf, mr = mq + ROCK.jointHalf;
        const cl = at(ml), cr = at(mr), sl = structure(ml), sr = structure(mr);
        place(jl, r, ml, clamp(yb - sl, 0, cl.H), sl, cl, edge, true);
        place(jr, r, mr, clamp(yb - sr, 0, cr.H), sr, cr, edge, true);
        below[jl] = below[jr] = 0;
      }
    }
    for (let j = 0; j < cols; j++) {
      if (claimed[j]) continue;
      const raw = yb - S[j]!;
      const state = raw <= 0 ? 1 : raw >= H[j]! ? 2 : 0;
      // rows clamped to the toe or the brow all land on one point: work it out once
      if (state !== 0 && r > 0 && below[j] === state) copyVertex(j, r, r - 1);
      else place(j, r, colM[j]!, clamp(raw, 0, H[j]!), S[j]!, columns[j]!, state === 0 ? edge : 0, false);
      // Rows clamped to the toe or the brow share one point but keep their own place in the
      // texture: where the next column still stands (the side of a notch in the brow, a toe that
      // climbs) the face between them is a fan from that point, and with one texture coordinate
      // for the whole fan it is a smear a metre or two long.
      if (state !== 0) A[(j * rows + r) * 7 + 2] = yb;
      below[j] = state;
    }
  }
  // ---- the brow: a lip of soil and turf over the top of the rock, then back into the ground
  for (let j = 0; j < cols; j++) {
    const f = frames[j]!, t = toe[j]!, m = colM[j]!, Hj = H[j]!;
    const live = smoothstep(0.15, 1, Hj);
    const top: V3 = [P[(j * rows + R - 1) * 3]!, P[(j * rows + R - 1) * 3 + 1]!, P[(j * rows + R - 1) * 3 + 2]!];
    const reach = Math.max(depth[j]!, Hj / slope[j]! + 0.3);
    const lip = (0.03 + 0.15 * noise1(m / 2.9, seed + 27)) * live;
    const thick = (0.06 + 0.11 * noise1(m / 4.3, seed + 29)) * live;
    // [metres back from the top of the rock, height above it]: the underside of the turf, its
    // ragged nose standing out over the rock, and its top going back to the ground
    const nose = 0.03 + 0.05 * noise1(m / 0.83, seed + 37);
    const profile: [number, number][] = [[0.03, 0.01], [-lip, nose * live], [-lip * 0.45 + 0.04, (nose + 0.03) * live + thick * 0.55]];
    for (let k = 0; k < CAP; k++) {
      let x: number, y: number, z: number;
      if (k < CAP - 1) {
        const [back, up] = profile[k]!;
        x = top[0] + f.out[0] * back; z = top[2] + f.out[2] * back; y = top[1] + up;
        // the top of the lip is the ground's own level where that is higher
        if (k === CAP - 2 && ground) y = Math.max(y, Math.min(ground(x, z) + 0.06, top[1] + thick + 0.5));
      } else {
        x = t[0] + f.out[0] * (reach + 0.5); z = t[2] + f.out[2] * (reach + 0.5);
        y = ground ? Math.min(ground(x, z) - 0.25, top[1] + thick) : top[1] - 0.5;
      }
      const o = (j * rows + R + k) * 3;
      P[o] = x; P[o + 1] = y; P[o + 2] = z;
      const a2 = (j * rows + R + k) * 7;
      A[a2] = A[(j * rows + R - 1) * 7]!; A[a2 + 1] = Hj + 0.3; A[a2 + 2] = 0;
      A[a2 + 3] = 0.5; A[a2 + 4] = 0.5; A[a2 + 5] = 0; A[a2 + 6] = [0.85, 1, 1, 1][k]! * live;
    }
  }
  // the soil's own run of texture: on from the top of the rock by its true length
  for (let j = 0; j < cols; j++) {
    for (let k = 0; k < CAP; k++) {
      const r = R + k, o = (j * rows + r) * 3, b = (j * rows + r - 1) * 3;
      A[(j * rows + r) * 7 + 2] = A[(j * rows + r - 1) * 7 + 2]! + Math.hypot(P[o]! - P[b]!, P[o + 1]! - P[b + 1]!, P[o + 2]! - P[b + 2]!);
    }
  }
  const pos = (j: number, r: number): V3 => {
    const o = (clamp(j, 0, cols - 1) * rows + clamp(r, 0, rows - 1)) * 3;
    return [P[o]!, P[o + 1]!, P[o + 2]!];
  };
  /** index of a vertex's position, clamped to the grid */
  const at3 = (j: number, r: number): number => ((j < 0 ? 0 : j > cols - 1 ? cols - 1 : j) * rows + (r < 0 ? 0 : r > rows - 1 ? rows - 1 : r)) * 3;
  /** distance between two vertices */
  const apart = (j0: number, r0: number, j1: number, r1: number): number => {
    const a = at3(j0, r0), b = at3(j1, r1);
    const x = P[a]! - P[b]!, y = P[a + 1]! - P[b + 1]!, z = P[a + 2]! - P[b + 2]!;
    return Math.sqrt(x * x + y * y + z * z);
  };

  // ---- normals from differences: hard across joints and bedding planes, smooth within a block
  const N = new Float32Array(cols * rows * 3);
  const flipSign = side === -1 ? -1 : 1;
  for (let j = 0; j < cols; j++) {
    const f = frames[j]!;
    const cosB = slope[j]! / Math.hypot(slope[j]!, 1), sinB = 1 / Math.hypot(slope[j]!, 1);
    for (let r = 0; r < rows; r++) {
      const sn = r < R ? snap[j * rows + r]! : 0;
      const ua = at3(sn === -1 ? j : j + 1, r), ub = at3(sn === 1 ? j : j - 1, r);
      let dux = P[ua]! - P[ub]!, duy = P[ua + 1]! - P[ub + 1]!, duz = P[ua + 2]! - P[ub + 2]!;
      // the rows that bound a bed look only into their own bed; the stencil widens where clamped
      // rows have collapsed onto each other
      const edge = r < R ? rowEdge[r]! : 0;
      let dvx = 0, dvy = 0, dvz = 0;
      for (let w = 1; w <= 5; w++) {
        const va = at3(j, edge === 1 ? r : r + w), vb = at3(j, edge === -1 ? r : r - w);
        dvx = P[va]! - P[vb]!; dvy = P[va + 1]! - P[vb + 1]!; dvz = P[va + 2]! - P[vb + 2]!;
        if (dvx * dvx + dvy * dvy + dvz * dvz > 0.0016) break;
      }
      if (dux * dux + duy * duy + duz * duz < 1e-10) { dux = f.along[0]; duy = f.along[1]; duz = f.along[2]; }
      // dv × du
      let nx = dvy * duz - dvz * duy, ny = dvz * dux - dvx * duz, nz = dvx * duy - dvy * dux;
      const l = Math.sqrt(nx * nx + ny * ny + nz * nz);
      if (l > 1e-7) { nx = (nx / l) * flipSign; ny = (ny / l) * flipSign; nz = (nz / l) * flipSign; }
      // (the lip's underside may face down; everything else faces out of the hill)
      if (l <= 1e-7 || (r < R && nx * f.out[0] + nz * f.out[2] > 0.2)) { nx = -f.out[0] * cosB; ny = sinB; nz = -f.out[2] * cosB; }
      const o = (j * rows + r) * 3;
      N[o] = nx; N[o + 1] = ny; N[o + 2] = nz;
    }
  }

  // ---- texture coordinates: metres along the face and the bedding coordinate, the same for
  // every column of a row — so nothing shears between neighbours. A little of the developed
  // length (smoothed along the face) is added so ledges and overhangs are not left as smears.
  const extra = new Float32Array(cols * rows);
  {
    const raw = new Float32Array(cols * rows);
    for (let j = 0; j < cols; j++) {
      let acc = 0;
      for (let r = 1; r < rows; r++) {
        // length up the face beyond what the bedding coordinate already counts (not the sideways
        // step a vertex took onto a joint)
        if (r < R) {
          const dy = Math.abs(A[(j * rows + r) * 7 + 2]! - A[(j * rows + r - 1) * 7 + 2]!);
          const o1 = (j * rows + r) * 3, o0 = o1 - 3, fo = frames[j]!.out;
          const across = (P[o1]! - P[o0]!) * fo[0] + (P[o1 + 2]! - P[o0 + 2]!) * fo[2];
          acc += Math.max(0, Math.hypot(across, P[o1 + 1]! - P[o0 + 1]!) - dy);
        }
        raw[j * rows + r] = acc;
      }
    }
    const win = Math.max(1, Math.round(1.6 / dm));
    for (let r = 0; r < rows; r++) {
      let sum = 0, cnt = 0;
      for (let j = 0; j < Math.min(cols, win); j++) { sum += raw[j * rows + r]!; cnt++; }
      for (let j = 0; j < cols; j++) {
        // a running mean over ±win columns
        const add = j + win, drop = j - win - 1;
        if (j > 0 && add < cols) { sum += raw[add * rows + r]!; cnt++; }
        if (drop >= 0) { sum -= raw[drop * rows + r]!; cnt--; }
        extra[j * rows + r] = sum / cnt;
      }
    }
  }
  const u0 = hash01(seed, 5, 77) * 5.75, v0 = hash01(seed, 6, 77) * 5.75;

  // ---- emit per chunk: live quads only (rows clamped to the toe or the brow collapse)
  const cellChunk = (j: number): number => chunks.index((colM[j]! + colM[j + 1]!) / 2);
  const forChunks = (visit: (ci: number, a: number, b: number) => void): void => {
    let a = 0;
    while (a < cols - 1) {
      let b = a;
      const ci = cellChunk(a);
      while (b + 1 < cols - 1 && cellChunk(b + 1) === ci) b++;
      visit(ci, a, b);
      a = b + 1;
    }
  };
  // the far level: a column every 1.6 m or so, and of the rows only bed edges of the thicker beds
  const farRows: number[] = [];
  for (let r = 0; r < R; r++) {
    const b = beds[rowBed[r]!]!;
    if (r === 0 || r === R - 1 || (rowEdge[r] !== 0 && rowEdge[r] !== 2 && b.kind !== 'flaggy')) farRows.push(r);
    else if (b.kind === 'flaggy' && rowEdge[r] === 0 && (rowBed[r]! & 1) === 0) farRows.push(r);
  }
  for (let k = 0; k < CAP; k++) farRows.push(R + k);
  const nearRows = Array.from({ length: rows }, (_, r) => r);
  const farStride = Math.max(1, Math.round(1.6 / dm));
  forChunks((ci, a, b) => {
    const parts = chunks.chunks[ci]!;
    const emit = (bucket: 'rockNear' | 'rockFar', colList: readonly number[], rowList: readonly number[], kind: string): void => {
      tally(parts, bucket, kind, () => {
        const mb = parts[bucket];
        const index = new Int32Array(colList.length * rowList.length).fill(-1);
        const vertex = (ci2: number, ri: number): number => {
          const k = ci2 * rowList.length + ri;
          if (index[k]! >= 0) return index[k]!;
          const j = colList[ci2]!, r = rowList[ri]!;
          const o = (j * rows + r) * 3, q = (j * rows + r) * 7;
          const id = mb.vertex(
            [P[o]!, P[o + 1]!, P[o + 2]!], [N[o]!, N[o + 1]!, N[o + 2]!],
            A[q]! - run.from + u0, A[q + 2]! + extra[j * rows + r]! + v0,
            [A[q + 3]!, A[q + 1]!, A[q + 6]!, ROCK_KIND.face], A[q + 4]!, A[q + 5]!,
          );
          index[k] = id;
          return id;
        };
        for (let c = 0; c + 1 < colList.length; c++) {
          for (let ri = 0; ri + 1 < rowList.length; ri++) {
            const j0 = colList[c]!, j1 = colList[c + 1]!, r0 = rowList[ri]!, r1 = rowList[ri + 1]!;
            // a quad whose two rows have collapsed on both sides has no area
            if (apart(j0, r0, j0, r1) < 1e-4 && apart(j1, r0, j1, r1) < 1e-4) continue;
            const v00 = vertex(c, ri), v10 = vertex(c + 1, ri), v01 = vertex(c, ri + 1), v11 = vertex(c + 1, ri + 1);
            // (step up the face) × (step along the road) points out of the hill on the right side
            if (side === -1) { mb.tri(v00, v10, v01); mb.tri(v10, v11, v01); }
            else { mb.tri(v00, v01, v10); mb.tri(v10, v01, v11); }
          }
        }
      });
    };
    const near: number[] = [];
    for (let j = a; j <= b + 1; j++) near.push(j);
    const far: number[] = [a];
    for (let j = a + 1; j <= b; j++) if ((j - a) % farStride === 0 && b + 1 - j >= farStride / 2) far.push(j);
    far.push(b + 1);
    emit('rockNear', near, nearRows, 'rockFace');
    emit('rockFar', far, farRows, 'rockFace-far');
  });

  // ---- colliders, from the layout
  for (const { box, distance } of rockFaceColliders(run, surface, opts.seed, layout)) chunks.at(distance).colliders.push(box);

  const cellMid = (j: number): number => (colM[j]! + colM[j + 1]!) / 2;

  // ---- rockfall at the foot, and the apron of scree it sits on
  if (opts.stones > 0) {
    for (let j = 0; j < cols - 1; j++) {
      const f = frames[j]!, Hj = H[j]!;
      if (Hj < 0.8) continue;
      const parts = chunks.at(cellMid(j));
      // more has come down below gullies and notches
      const fall = 0.5 + Hj / 5 + colGully[j]! * 2.5 + colNotch[j]! * 6;
      const count = Math.floor(opts.stones * dm * fall + rnd(40, j));
      for (let k = 0; k < count; k++) {
        const u = hash01(j, k, 41, seed);
        // mostly small, a few lumps, the rare boulder
        const size = u < 0.72 ? lerp(0.07, 0.2, hash01(j, k, 42, seed)) : u < 0.96 ? lerp(0.22, 0.48, hash01(j, k, 42, seed)) : lerp(0.55, 0.95, hash01(j, k, 42, seed));
        // (never further toward the road than the kerb line, however big)
        const lateral = Math.max(offsets[j]! + lerp(-1.05, 0.3, hash01(j, k, 43, seed) ** 0.7) - (size > 0.5 ? 0.3 : 0), offsets[j]! - 1.2 + size * 0.6);
        const along = hash01(j, k, 44, seed) * dm;
        const x = f.sample.position.x + f.out[0] * lateral + f.along[0] * along, z = f.sample.position.z + f.out[2] * lateral + f.along[2] * along;
        const y = ground ? ground(x, z) : f.p[1] - 0.14;
        const yaw = hash01(j, k, 45, seed) * TAU;
        const tone = hash01(j, k, 46, seed);
        tally(parts, 'rockNear', 'rockfall', () => emitStone(parts.rockNear, [x, y, z], size, yaw, 0.35, Math.floor(tone * 6), tone));
        if (size > 0.42) tally(parts, 'rockFar', 'rockfall-far', () => emitStone(parts.rockFar, [x, y, z], size, yaw, 0.35, Math.floor(tone * 6), tone));
      }
    }
  }
  // the apron of earth and broken stone banked against the foot, and the soil that creeps over
  // the brow onto the ground behind it: both feathered, so no line shows where rock meets ground
  const ribbonStride = Math.max(1, Math.round(1.5 / dm));
  forChunks((ci, a, b) => {
    const parts = chunks.chunks[ci]!;
    const list: number[] = [a];
    for (let j = a + 1; j <= b; j++) if ((j - a) % ribbonStride === 0 && b + 1 - j >= ribbonStride / 2) list.push(j);
    list.push(b + 1);
    if (opts.stones > 0) {
      tally(parts, 'gravel', 'scree', () => {
        const mb = parts.gravel;
        const first = mb.vertexCount;
        const laterals = [-1.15, -0.5, 0.0, 0.32], rises = [0.03, 0.07, 0.2, 0.62], across = [0, 0.4, 0.75, 1];
        for (const j of list) {
          const f = frames[j]!;
          const fade = smoothstep(0.3, 1.6, H[j]!);
          // the apron swells and thins along the face
          const swell = 0.7 + 0.6 * noise1(colM[j]! / 5.3, seed + 33);
          for (let k = 0; k < laterals.length; k++) {
            const lat = offsets[j]! + laterals[k]! * (k < 2 ? swell : 1);
            const x = f.sample.position.x + f.out[0] * lat, z = f.sample.position.z + f.out[2] * lat;
            const g = ground ? ground(x, z) : f.p[1] - 0.14;
            mb.vertex([x, Math.max(g, toe[j]![1] + 0.2) + rises[k]! * (0.4 + 0.6 * fade) * swell, z], UP, x, z, [across[k]!, fade * 2, 1, GRAVEL_KIND.apron]);
          }
        }
        // rows run along the road, columns outward: (out) × (along) points up on the right side
        mb.grid(first, list.length, laterals.length, side === -1);
      });
    }
    if (ground) {
      tally(parts, 'gravel', 'browSoil', () => {
        const mb = parts.gravel;
        const first = mb.vertexCount;
        const across = [0, 0.3, 0.7, 1];
        for (const j of list) {
          const f = frames[j]!, t = toe[j]!;
          const reach = Math.max(depth[j]!, H[j]! / slope[j]! + 0.3);
          const fade = smoothstep(0.4, 1.4, H[j]!);
          const width = 0.7 + 1.1 * noise1(colM[j]! / 6.1, seed + 35);
          for (let k = 0; k < across.length; k++) {
            const back = reach - 0.15 + width * across[k]!;
            const x = t[0] + f.out[0] * back, z = t[2] + f.out[2] * back;
            mb.vertex([x, ground(x, z) + 0.035, z], UP, x, z, [across[k]! * 0.9 + 0.1, fade * 2, 1, GRAVEL_KIND.soil]);
          }
        }
        mb.grid(first, list.length, across.length, side === -1);
      });
    }
  });

  // ---- growth: grass and roots along the lip, ivy hanging from it, weeds at the foot
  if (opts.growth > 0) {
    for (let j = 0; j < cols - 1; j++) {
      const Hj = H[j]!;
      if (Hj < 0.9) continue;
      const f = frames[j]!, m = colM[j]!;
      const parts = chunks.at(cellMid(j));
      const cosB = slope[j]! / Math.hypot(slope[j]!, 1), sinB = 1 / Math.hypot(slope[j]!, 1);
      const nf: V3 = [-f.out[0] * cosB, sinB, -f.out[2] * cosB];
      const lipFront = pos(j, R + 1), lipTop = pos(j, R + 2);
      const down = norm3(sub3(toe[j]!, pos(j, R - 1)));
      const g = gullyAt(m);
      const h = (k: number): number => hash01(j, k, 51, seed);
      // turf along the lip: the hard edge of the cut is never seen bare
      const tufts = opts.growth * dm * 1.7;
      for (let k = 0; k < Math.floor(tufts + h(20)); k++) {
        const u = hash01(j, k, 52, seed), w = hash01(j, k, 53, seed);
        const p: V3 = [lerp(lipFront[0], lipTop[0], w) + f.along[0] * u * dm, lerp(lipFront[1], lipTop[1], w) - 0.04, lerp(lipFront[2], lipTop[2], w) + f.along[2] * u * dm];
        tally(parts, 'foliage', 'tufts', () => emitGrassTuft(parts.foliage, p, lerp(0.32, 0.78, hash01(j, k, 54, seed)), hash01(j, k, 55, seed), hash01(j, k, 56, seed)));
      }
      // dead grass and roots hanging over the lip
      if (Hj > 1.4 && h(1) < opts.growth * dm * 0.5) {
        const drop = lerp(0.35, 0.85, h(2));
        tally(parts, 'foliage', 'roots', () => emitHanging(parts.foliage, madd3(lipFront, f.along, h(3) * dm), nf, drop * lerp(0.8, 1.4, h(4)), drop, h(5)));
      }
      if (Hj < 1.6) continue;
      // long strands of ivy, thickest where water comes down (round 4: a cut face in these hills is
      // green with it, not bare rock: about three times as many strands, and longer)
      if (h(6) < opts.growth * dm * (0.2 + g * 0.7)) {
        const hgt = Math.min(Hj * 0.85, lerp(1.4, 3.6, h(7)));
        tally(parts, 'foliage', 'ivy', () => emitIvy(parts.foliage, madd3(lipFront, UP, 0.05), nf, down, hgt * lerp(0.55, 0.85, h(8)), hgt, h(9), true, 0.16));
      }
      // ...and a second curtain beside the first where the face is tall
      if (Hj > 2.6 && h(10) < opts.growth * dm * (0.08 + g * 0.4)) {
        const hgt = Math.min(Hj * 0.6, lerp(1.0, 2.2, h(11)));
        tally(parts, 'foliage', 'ivy', () => emitIvy(parts.foliage, madd3(madd3(lipFront, UP, 0.05), f.along, (0.35 + h(12) * 0.4) * dm), nf, down, hgt * lerp(0.5, 0.8, h(13)), hgt, h(21), true, 0.16));
      }
      // weeds where the scree meets the rock (round 4: thick, not one here and there)
      for (let k = 0; k < Math.floor(opts.growth * dm * 1.6 + h(22)); k++) {
        const hk = (n: number): number => hash01(j, k, 60 + n, seed);
        const lat = offsets[j]! + lerp(-0.8, 0.1, hk(1));
        const x = f.sample.position.x + f.out[0] * lat + f.along[0] * hk(2) * dm, z = f.sample.position.z + f.out[2] * lat + f.along[2] * hk(2) * dm;
        const y = (ground ? ground(x, z) : f.p[1] - 0.14) + 0.1;
        tally(parts, 'foliage', 'tufts', () => emitGrassTuft(parts.foliage, [x, y, z], lerp(0.3, 0.75, hk(3)), lerp(0.4, 1, hk(4)), hk(5)));
      }
      if (h(14) < opts.growth * dm * 0.5) {
        const lat = offsets[j]! + lerp(-0.7, 0.1, h(15));
        const x = f.sample.position.x + f.out[0] * lat + f.along[0] * h(16) * dm, z = f.sample.position.z + f.out[2] * lat + f.along[2] * h(16) * dm;
        const y = (ground ? ground(x, z) : f.p[1] - 0.14) + 0.12;
        tally(parts, 'foliage', 'tufts', () => emitGrassTuft(parts.foliage, [x, y, z], lerp(0.25, 0.6, h(17)), lerp(0.3, 1, h(18)), h(19)));
      }
    }
  }

  return { length: len, peak, columns: cols, rows, beds: beds.length, joints: jointsDrawn };
}
