/**
 * W-beam guardrail: a corrugated galvanised beam on C-section posts about every 4 m, following
 * the road edge (grade and banking), in lapped, bolted panels with slightly different weathering,
 * the odd dent, and proper ends — a rounded end piece, or a turned-down end that slopes into the
 * ground on the side traffic approaches from.
 *
 * Two levels of detail go into the chunk's `steelNear` and `steelFar` buckets, and one box
 * collider per bay.
 */
import { clamp, cross3, dot3, hash01, lerp, madd3, norm3, smoothstep, sub3, type V3 } from '../math';
import { MeshBuilder, quatFromAxes, type MeshData } from '../mesh-builder';
import { edgeLength, stationsAlongEdge, type RoadSurface } from '../road-profile';
import type { GuardrailRun } from '../types';
import { emitGrassTuft, emitLeaf } from './foliage';
import { edgeFrame, UP, type EdgeFrame } from './frames';
import { tally, type ChunkSet, type Parts } from './parts';
import { STEEL_KIND } from '../materials/kinds';

export const RAIL = {
  /** top of the beam above the paved edge */
  top: 0.75,
  halfHeight: 0.156,
  /** corrugation depth */
  depth: 0.083,
  /** nominal post spacing */
  bay: 4,
  /** half the overlap of two panels at a post */
  lap: 0.16,
  postWidth: 0.1,
  postDepth: 0.05,
  postLip: 0.016,
  /** length over which a turned-down end sinks to the ground */
  turndown: 8,
  /** radius of the rounded end piece */
  noseRadius: 0.15,
} as const;

export interface ProfilePoint {
  /** depth toward traffic from the beam's back plane */
  x: number;
  /** height from the beam's centre line */
  y: number;
  /** arc length from the bottom edge */
  v: number;
}

/** Half of the W, from the centre line out to an edge: [height from the centre, depth toward traffic], millimetres. */
const W_HALF: readonly (readonly [number, number])[] = [
  [0, 0], [9, 0], [18, 7], [58, 76], [66, 83], [88, 83], [96, 76], [136, 7], [145, 0], [156, 0],
];
/** The same without the small radii at the folds (the far level of detail). */
const W_HALF_COARSE: readonly (readonly [number, number])[] = [[0, 0], [62, 83], [92, 83], [140, 0], [156, 0]];

/**
 * The W cross-section, bottom edge to top edge: two flat crests toward traffic, a flat valley on
 * the back plane (where the beam bolts to its posts) and flat returns at the edges, joined by
 * straight webs through tight folds — pressed steel, not a pair of pipes. `n` ≥ 19 gives the
 * folds their radii; fewer points give the bare trapezoids.
 */
export function wBeamProfile(n: number): ProfilePoint[] {
  const half = n >= 19 ? W_HALF : W_HALF_COARSE;
  const scale = RAIL.halfHeight / 156;
  const pts: ProfilePoint[] = [];
  const list: (readonly [number, number])[] = [...half.slice(1).map(([y, x]) => [-y, x] as const).reverse(), ...half];
  let v = 0;
  for (const [y, x] of list) {
    const p = { x: (x / 83) * RAIL.depth, y: y * scale, v: 0 };
    if (pts.length > 0) v += Math.hypot(p.x - pts[pts.length - 1]!.x, p.y - pts[pts.length - 1]!.y);
    p.v = v;
    pts.push(p);
  }
  return pts;
}

/** Height of the middle of a crest above the beam's centre line. */
const CREST = (77 / 156) * RAIL.halfHeight;

const PROFILE_NEAR = wBeamProfile(19);
const PROFILE_FAR = wBeamProfile(9);

/** A button-head bolt: local z is the surface normal, the head sits on z = 0. */
function boltPrefab(): MeshData {
  const b = new MeshBuilder(16, 64);
  const r0 = 0.017, r1 = 0.011, h = 0.009;
  const ring0: number[] = [], ring1: number[] = [];
  for (let i = 0; i < 6; i++) {
    const a = (i / 6) * Math.PI * 2;
    const c = Math.cos(a), s = Math.sin(a);
    ring0.push(b.vertex([c * r0, s * r0, 0], norm3([c, s, 0.5]), 0, 0));
    ring1.push(b.vertex([c * r1, s * r1, h], norm3([c * 0.5, s * 0.5, 1]), 0, 0));
  }
  const top = b.vertex([0, 0, h * 1.15], [0, 0, 1], 0, 0);
  for (let i = 0; i < 6; i++) {
    const j = (i + 1) % 6;
    b.quad(ring0[i]!, ring0[j]!, ring1[j]!, ring1[i]!);
    b.tri(ring1[i]!, ring1[j]!, top);
  }
  return b.build();
}
let BOLT: MeshData | null = null;

export interface GuardrailOptions {
  seed: number;
  /** chance of a grass tuft at a post, 0..1 */
  tufts: number;
  /** beam cross-sections per bay at the fine level (4 = one per metre) */
  sections: number;
  /** also build bolts and lap joints */
  hardware: boolean;
}

export interface GuardrailResult {
  bays: number;
  posts: number;
  /** length along the rail, metres */
  length: number;
  /** bay length actually used */
  baySize: number;
}

interface Station {
  f: EdgeFrame;
  /** metres along the rail from its start */
  m: number;
  /** beam centre: on the traffic face plane */
  c: V3;
  /** 0 = full height … 1 = turned down to the ground */
  lower: number;
}

interface Dent { m: number; half: number; depth: number; row: number }

/** how far the collision box of a rail's free end stands back from the line of the rail, metres */
const END_LEAD = 0.9;
const LEAD_LENGTH = 3.5;
/** how far each box reaches past its posts, metres */
const LAP = 0.03;

export function buildGuardrail(run: GuardrailRun, surface: RoadSurface, chunks: ChunkSet, opts: GuardrailOptions): GuardrailResult {
  const { side, offset } = run;
  const length = edgeLength(surface, side, offset, run.from, run.to);
  const bays = Math.max(1, Math.round(length / RAIL.bay));
  const baySize = length / bays;
  const posts = stationsAlongEdge(surface, side, offset, run.from, run.to, baySize);
  while (posts.length > bays + 1) posts.pop();
  while (posts.length < bays + 1) posts.push(run.to);
  posts[bays] = run.to;
  const runSeed = Math.floor(hash01(Math.round(run.from * 10), side, 1, opts.seed) * 1e6);
  const rnd = (k: number, j = 0): number => hash01(runSeed, k, j, opts.seed);

  // ---- how the ends behave
  const td = Math.min(RAIL.turndown, length / 3);
  const lowerAt = (m: number): number => {
    let l = 0;
    if (run.startTerminal === 'turndown') l = Math.max(l, 1 - smoothstep(0, td, m));
    if (run.endTerminal === 'turndown') l = Math.max(l, 1 - smoothstep(0, td, length - m));
    return l;
  };
  const flareAt = (m: number): number => {
    const l = lowerAt(m);
    let f = 0.42 * l * l;
    if (run.startTerminal === 'flare') f = Math.max(f, 0.26 * (1 - smoothstep(0, 4.5, m)) ** 2);
    if (run.endTerminal === 'flare') f = Math.max(f, 0.26 * (1 - smoothstep(0, 4.5, length - m)) ** 2);
    return f;
  };
  const centreHeight = RAIL.top - RAIL.halfHeight;
  const station = (d: number, m: number): Station => {
    const f = edgeFrame(surface, d, side, offset);
    const lower = lowerAt(m);
    const c = madd3([f.p[0], f.p[1] + lerp(centreHeight, -0.02, lower), f.p[2]], f.out, flareAt(m));
    return { f, m, c, lower };
  };

  // ---- dents: something has leaned on the rail here and there
  const dents: Dent[] = [];
  for (let k = 0; k < bays; k++) {
    if (rnd(k, 40) < 0.075) dents.push({ m: (k + rnd(k, 41)) * baySize, half: lerp(0.35, 0.9, rnd(k, 42)), depth: lerp(0.025, 0.075, rnd(k, 43)), row: rnd(k, 44) < 0.5 ? -1 : rnd(k, 44) < 0.8 ? 1 : 0 });
  }
  const dentAt = (m: number, y: number): number => {
    let push = 0;
    for (const dn of dents) {
      const t = (m - dn.m) / dn.half;
      if (Math.abs(t) > 2.2) continue;
      const rowW = dn.row === 0 ? 1 : Math.exp(-(((y - dn.row * CREST) / 0.11) ** 2));
      push += dn.depth * Math.exp(-t * t * 1.6) * rowW;
    }
    return push;
  };

  const flip = side === -1;
  const postStations: Station[] = posts.map((d, k) => station(d, k * baySize));
  const BOLT_MESH = (BOLT ??= boltPrefab());

  // ---- one bay at a time, into the chunk that holds its middle
  for (let k = 0; k < bays; k++) {
    const d0 = posts[k]!, d1 = posts[k + 1]!;
    const parts = chunks.at((d0 + d1) / 2);
    const tone = rnd(k, 1);
    const lapT = RAIL.lap / baySize;

    tally(parts, 'steelNear', 'guardrail', () => {
      const b = parts.steelNear;
      // panel: overlaps its neighbours at the posts, and sits a few millimetres prouder at its far end
      const t0 = opts.hardware && k > 0 ? -lapT : 0;
      const t1 = opts.hardware && k < bays - 1 ? 1 + lapT : 1;
      const cuts: number[] = [];
      if (t0 < 0) cuts.push(t0);
      for (let j = 0; j <= opts.sections; j++) cuts.push(j / opts.sections);
      if (t1 > 1) cuts.push(t1);
      const firstV = b.vertexCount, firstI = b.indexCount;
      for (const t of cuts) {
        const st = station(lerp(d0, d1, t), (k + t) * baySize);
        const proud = opts.hardware ? 0.004 * clamp(t, 0, 1) : 0;
        const lapWear = opts.hardware ? Math.max(0, 1 - Math.abs(t) / (lapT * 2), 1 - Math.abs(t - 1) / (lapT * 2)) * 0.2 : 0;
        for (const pt of PROFILE_NEAR) {
          const dent = dentAt(st.m, pt.y);
          const o = RAIL.depth - pt.x - proud + dent;
          const p: V3 = [st.c[0] + st.f.out[0] * o, st.c[1] + pt.y - dent * 0.25, st.c[2] + st.f.out[2] * o];
          // whatever leaned on the rail rubbed its crests; the valley between them keeps its zinc
          const crest = pt.x / RAIL.depth;
          const wear = clamp(0.02 + lapWear + (dent > 0.004 ? (0.3 + dent * 5) * (0.2 + 0.8 * crest) : 0) + st.lower * 0.12, 0, 1);
          // v is the height on the beam, not the developed width: stains then read as flat
          // patches seen from the road instead of folding with the corrugation; uv1 = (metres to
          // the nearest post, 1 = a beam): rust runs down from the splice bolts there
          b.vertex(p, UP, st.m, pt.y + RAIL.halfHeight, [tone, wear, p[1] - st.f.ground, STEEL_KIND.galvanised], Math.min(Math.abs(t), Math.abs(1 - t)) * baySize, 1);
        }
      }
      b.grid(firstV, cuts.length, PROFILE_NEAR.length, flip);
      b.smoothNormals(firstV, firstI);

      if (opts.hardware) {
        // the post bolt in the valley, and eight splice bolts on the crests
        const st = postStations[k]!;
        if (st.lower < 0.5) {
          const face: V3 = [-st.f.out[0], 0, -st.f.out[2]];
          // right-handed frame with the bolt's z along the beam's traffic face normal
          const bx = cross3(UP, face);
          const mk = (a: number, y: number, depth: number): void => {
            const dent = dentAt(st.m + a, y);
            // the upstream panel lies on top throughout the lap
            const o = RAIL.depth - depth + dent - (k > 0 ? 0.004 : 0) - 0.001;
            const origin: V3 = [st.c[0] + st.f.along[0] * a + st.f.out[0] * o, st.c[1] + y, st.c[2] + st.f.along[2] * a + st.f.out[2] * o];
            b.append(BOLT_MESH, origin, bx, UP, face, (dat) => {
              dat[0] = tone; dat[1] = 0.25 + rnd(k, 60 + Math.round(a * 50)) * 0.5; dat[2] = origin[1] - st.f.ground; dat[3] = STEEL_KIND.hardware;
            });
          };
          mk(0, 0, 0);
          if (k > 0) {
            for (const y of [-CREST, CREST]) for (const a of [-0.125, -0.045, 0.045, 0.125]) mk(a, y, RAIL.depth);
          }
        }
      }
    });

    tally(parts, 'steelFar', 'guardrail-far', () => {
      const b = parts.steelFar;
      const firstV = b.vertexCount, firstI = b.indexCount;
      const n = 2;
      for (let j = 0; j <= n; j++) {
        const t = j / n;
        const st = station(lerp(d0, d1, t), (k + t) * baySize);
        for (const pt of PROFILE_FAR) {
          const o = RAIL.depth - pt.x;
          const p: V3 = [st.c[0] + st.f.out[0] * o, st.c[1] + pt.y, st.c[2] + st.f.out[2] * o];
          b.vertex(p, UP, st.m, pt.y + RAIL.halfHeight, [tone, 0.03 + st.lower * 0.12, p[1] - st.f.ground, STEEL_KIND.galvanised], Math.min(t, 1 - t) * baySize, 1);
        }
      }
      b.grid(firstV, n + 1, PROFILE_FAR.length, flip);
      b.smoothNormals(firstV, firstI);
    });
  }

  // ---- posts
  let postCount = 0;
  for (let k = 0; k <= bays; k++) {
    const st = postStations[k]!;
    const parts = chunks.at(posts[k]!);
    const top = st.c[1] + 0.12;
    const heightAbove = top - st.f.ground;
    if (heightAbove < 0.22) continue;
    postCount++;
    const dentHere = dentAt(st.m, 0);
    // a little out of plumb; more where the rail has been hit
    const leanA = (rnd(k, 5) - 0.5) * 0.035, leanO = (rnd(k, 6) - 0.5) * 0.03 + dentHere * 1.6;
    const axis = norm3([st.f.along[0] * leanA + st.f.out[0] * leanO, 1, st.f.along[2] * leanA + st.f.out[2] * leanO]);
    const web = RAIL.depth + 0.004 + dentHere;
    const foot: V3 = [st.c[0] + st.f.out[0] * web, st.f.ground - 0.1, st.c[2] + st.f.out[2] * web];
    const h = top - foot[1];
    const tone = rnd(k, 7);
    const hw = RAIL.postWidth / 2, dp = RAIL.postDepth, lip = RAIL.postLip;
    // C-section, open away from the road: lip, flange, web, flange, lip
    const section: [number, number][] = [[-hw + lip, dp], [-hw, dp], [-hw, 0], [hw, 0], [hw, dp], [hw - lip, dp]];
    const corner = (a: number, o: number, y: number): V3 => [foot[0] + st.f.along[0] * a + st.f.out[0] * o + axis[0] * y, foot[1] + axis[1] * y, foot[2] + st.f.along[2] * a + st.f.out[2] * o + axis[2] * y];
    const strips = (b: MeshBuilder, pts: [number, number][]): void => {
      let u = 0;
      for (let i = 0; i < pts.length - 1; i++) {
        const [a0, o0] = pts[i]!, [a1, o1] = pts[i + 1]!;
        const w = Math.hypot(a1 - a0, o1 - o0);
        const p0 = corner(a0, o0, 0), p1 = corner(a1, o1, 0), p2 = corner(a1, o1, h), p3 = corner(a0, o0, h);
        let n = norm3(cross3(sub3(p1, p0), sub3(p3, p0)));
        // faces look outward from the section: toward traffic for the web, sideways for the flanges
        const mid: V3 = [(a0 + a1) / 2, 0, (o0 + o1) / 2 - dp / 2];
        const outward: V3 = [st.f.along[0] * mid[0] + st.f.out[0] * mid[2], 0, st.f.along[2] * mid[0] + st.f.out[2] * mid[2]];
        if (dot3(n, outward) < 0) n = [-n[0], -n[1], -n[2]];
        const wear = 0.08 + rnd(k, 8) * 0.12;
        const i0 = b.vertex(p0, n, u, 0, [tone, wear + 0.1, -0.1, STEEL_KIND.galvanised]);
        const i1 = b.vertex(p1, n, u + w, 0, [tone, wear + 0.1, -0.1, STEEL_KIND.galvanised]);
        const i2 = b.vertex(p2, n, u + w, h, [tone, wear, h - 0.1, STEEL_KIND.galvanised]);
        const i3 = b.vertex(p3, n, u, h, [tone, wear, h - 0.1, STEEL_KIND.galvanised]);
        b.quadFacing(i0, i1, i2, i3);
        u += w;
      }
    };
    tally(parts, 'steelNear', 'guardrail', () => strips(parts.steelNear, section));
    tally(parts, 'steelFar', 'guardrail-far', () => strips(parts.steelFar, [[-hw, dp], [-hw, 0], [hw, 0], [hw, dp]]));

    // weeds and blown leaves gather at the foot of posts
    if (rnd(k, 9) < opts.tufts) {
      const base: V3 = [foot[0] + st.f.out[0] * (0.06 + rnd(k, 10) * 0.1) + st.f.along[0] * (rnd(k, 11) - 0.5) * 0.25, st.f.ground, foot[2] + st.f.out[2] * (0.06 + rnd(k, 10) * 0.1) + st.f.along[2] * (rnd(k, 11) - 0.5) * 0.25];
      emitGrassTuft(parts.foliage, base, lerp(0.22, 0.5, rnd(k, 12)), rnd(k, 13), rnd(k, 14));
    }
    if (rnd(k, 15) < opts.tufts * 0.6) {
      const base: V3 = [foot[0] - st.f.out[0] * 0.12 + st.f.along[0] * (rnd(k, 16) - 0.5) * 0.3, st.f.ground + 0.005, foot[2] - st.f.out[2] * 0.12 + st.f.along[2] * (rnd(k, 16) - 0.5) * 0.3];
      emitLeaf(parts.foliage, base, st.f.out, lerp(0.07, 0.1, rnd(k, 17)), lerp(0.08, 0.42, rnd(k, 18)), rnd(k, 19));
    }
  }

  // ---- rounded end pieces
  const nose = (atEnd: boolean): void => {
    const st = atEnd ? postStations[bays]! : postStations[0]!;
    const parts = chunks.at(atEnd ? run.to : run.from);
    const dirA: V3 = atEnd ? st.f.along : [-st.f.along[0], 0, -st.f.along[2]];
    const tone = rnd(atEnd ? bays - 1 : 0, 1);
    const axisPt = madd3(st.c, st.f.out, RAIL.noseRadius);
    const make = (b: MeshBuilder, profile: ProfilePoint[], segs: number): void => {
      const firstV = b.vertexCount, firstI = b.indexCount;
      for (let j = 0; j <= segs; j++) {
        const th = (j / segs) * Math.PI;
        // radial direction: toward traffic at 0, past the end at 90°, behind the rail at 180°
        const rho: V3 = [-st.f.out[0] * Math.cos(th) + dirA[0] * Math.sin(th), 0, -st.f.out[2] * Math.cos(th) + dirA[2] * Math.sin(th)];
        for (const pt of profile) {
          const r = RAIL.noseRadius - (RAIL.depth - pt.x);
          const p: V3 = [axisPt[0] + rho[0] * r, st.c[1] + pt.y, axisPt[2] + rho[2] * r];
          b.vertex(p, UP, st.m + (atEnd ? 1 : -1) * th * RAIL.noseRadius, pt.y + RAIL.halfHeight, [tone, 0.1 + 0.08 * Math.sin(th), p[1] - st.f.ground, STEEL_KIND.galvanised]);
        }
      }
      // rows advance along the sweep: the same handedness as the beam when leaving the end,
      // the opposite when arriving at the start
      b.grid(firstV, segs + 1, profile.length, atEnd ? flip : !flip);
      b.smoothNormals(firstV, firstI);
    };
    tally(parts, 'steelNear', 'guardrail', () => make(parts.steelNear, PROFILE_NEAR, 8));
    tally(parts, 'steelFar', 'guardrail-far', () => make(parts.steelFar, PROFILE_FAR, 3));
  };
  if (run.startTerminal === 'flare') nose(false);
  if (run.endTerminal === 'flare') nose(true);

  // ---- colliders: one box per bay, from the ground to the top of the beam. The bay at a free end
  // turns away from the road: a car brushing past is led along the rail, where the square end of a
  // box stopped it dead from any speed.
  const lead = (st: Station, terminal: GuardrailRun['startTerminal']): V3 => (terminal === 'anchor' ? st.c : madd3(st.c, st.f.out, END_LEAD));
  const box = (a: Station, c: Station, ca: V3, cc: V3, at: number): void => {
    const topA = a.c[1] + RAIL.halfHeight, topC = c.c[1] + RAIL.halfHeight;
    const hA = topA - a.f.ground, hC = topC - c.f.ground;
    if (Math.max(hA, hC) < 0.3) return;
    const pa: V3 = [ca[0], (topA + a.f.ground) / 2, ca[2]];
    const pc: V3 = [cc[0], (topC + c.f.ground) / 2, cc[2]];
    const ex = norm3(sub3(pc, pa));
    const outMid = norm3([a.f.out[0] + c.f.out[0], 0, a.f.out[2] + c.f.out[2]]);
    const ez = norm3(sub3(outMid, [ex[0] * dot3(outMid, ex), ex[1] * dot3(outMid, ex), ex[2] * dot3(outMid, ex)]));
    const ey = cross3(ez, ex);
    const half: V3 = [Math.hypot(pc[0] - pa[0], pc[1] - pa[1], pc[2] - pa[2]) / 2 + LAP, Math.max(0.15, (hA + hC) / 4), 0.09];
    const center: V3 = madd3([(pa[0] + pc[0]) / 2, (pa[1] + pc[1]) / 2, (pa[2] + pc[2]) / 2], ez, 0.09);
    chunks.at(at).colliders.push({ center, half, quat: quatFromAxes(ex, ey, ez), kind: 'guardrail' });
  };
  for (let k = 0; k < bays; k++) {
    const a = postStations[k]!, c = postStations[k + 1]!;
    // (a lead starts where the next box's end reaches, 3 cm past the post: no lip at the joint)
    const freeStart = k === 0 && run.startTerminal !== 'anchor', freeEnd = k === bays - 1 && run.endTerminal !== 'anchor';
    const ca = freeStart ? lead(a, run.startTerminal) : freeEnd && bays > 1 ? madd3(a.c, a.f.along, LAP) : a.c;
    const cc = freeEnd ? lead(c, run.endTerminal) : freeStart && bays > 1 ? madd3(c.c, c.f.along, -LAP) : c.c;
    box(a, c, ca, cc, (posts[k]! + posts[k + 1]!) / 2);
  }
  // an end that meets a rock face or a parapet may stand in front of it: the same lead, past the end
  // (inside whatever it meets, where that stands as far forward as the rail)
  const first = postStations[0]!, last = postStations[bays]!;
  if (run.startTerminal === 'anchor') box(first, first, madd3(madd3(first.c, first.f.along, -LEAD_LENGTH), first.f.out, END_LEAD), madd3(first.c, first.f.along, -LAP), run.from);
  if (run.endTerminal === 'anchor') box(last, last, madd3(last.c, last.f.along, LAP), madd3(madd3(last.c, last.f.along, LEAD_LENGTH), last.f.out, END_LEAD), run.to);

  return { bays, posts: postCount, length, baySize };
}

/** Height of the top of the beam above the paved edge at `m` metres into a run of `length` metres. */
export function railTopAbove(run: Pick<GuardrailRun, 'startTerminal' | 'endTerminal'>, m: number, length: number): number {
  const td = Math.min(RAIL.turndown, length / 3);
  let l = 0;
  if (run.startTerminal === 'turndown') l = Math.max(l, 1 - smoothstep(0, td, m));
  if (run.endTerminal === 'turndown') l = Math.max(l, 1 - smoothstep(0, td, length - m));
  return lerp(RAIL.top, RAIL.halfHeight - 0.02, l);
}

export type { Parts };
