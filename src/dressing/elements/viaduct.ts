/**
 * The landmark: a multi-span stone arch viaduct of our own design, built to the road it carries.
 *
 * Semicircular arches with proud voussoir rings and a keystone spring from tapered piers that
 * stand on wider plinths; an impost band marks the springing and a buttress runs up the outer
 * face of each pier, carried on above the string course as a capped pier in the parapet — the
 * row of caps is the bridge's outline against the sky. A corbelled string course with stone
 * water spouts carries solid parapets under copings laid stone by stone (a few have slipped, one
 * or two are gone). The arrises of piers and arch rings are worn round, not knife edges. Weeds
 * and ivy stand at the pier feet.
 *
 * The structure follows the RoadPath between two distances (so it can curve and climb); its piers
 * reach down to the ground under them — to a given depth when no ground is known. The masonry
 * below the road is level; on a banked road each parapet and footway stands at its own edge of
 * the pavement, and the slab under the road tilts with it.
 *
 * Buckets: `ashlar` (stonework), `concrete` (deck slab), `foliage` (growth at the feet); box
 * colliders for the parapets, and ramps up the footways. The world's own road surface is the
 * carriageway; its terrain must be absent or far below between `from` and `to`.
 *
 * Vertex contract of the masonry material: see materials/masonry.ts.
 */
import { clamp, hash01, lerp, norm3, type V3 } from '../math';
import { quatFromAxes, type Data4, type MeshBuilder } from '../mesh-builder';
import type { RoadSurface } from '../road-profile';
import type { ViaductSpec } from '../types';
import { CONCRETE_KIND, MASONRY_KIND } from '../materials/kinds';
import { emitGrassTuft, emitIvy } from './foliage';
import { UP } from './frames';
import { tally, type Parts } from './parts';
import { upstandColliders } from './ramps';

export const VIADUCT = {
  /** paved edge → inner face of the parapet (a narrow footway) */
  footway: 0.55,
  parapetThickness: 0.42,
  parapetHeight: 1.05,
  kerbHeight: 0.12,
  /** solid length at each end before the first arch */
  abutment: 3.5,
  /** pier thickness at the springing */
  pier: 2.4,
  /** depth of the arch ring (the voussoirs) */
  ring: 0.7,
  /** deck surface → crown of the intrados */
  crown: 1.5,
  /** outward lean of pier faces, metres per metre of height */
  batter: 0.03,
  /** arch segments per span */
  segments: 20,
  /** width of the worn bevel along arrises */
  chamfer: 0.07,
  /** shortest viaduct that still has an arch between its abutments */
  minLength: 12,
} as const;

/** the lead onto each end of the parapet: how far it stands back from the face at its start, over what length, metres */
const END_LEAD = 0.9;
const END_LEAD_LENGTH = 3.5;

export interface ViaductLayout {
  length: number;
  spans: number;
  /** clear width of one arch */
  clearSpan: number;
  radius: number;
  /** springing level below the deck (negative) */
  springing: number;
  /** x (metres from the start) where each arch begins */
  spanStarts: number[];
  /** [x0, x1] of each pier (between arches) */
  piers: [number, number][];
}

/** Longitudinal layout for a length and a number of arches. */
export function viaductLayout(length: number, spans: number): ViaductLayout {
  const n = Math.max(1, Math.round(spans));
  const clear = (length - 2 * VIADUCT.abutment - (n - 1) * VIADUCT.pier) / n;
  if (!(clear > 3)) throw new Error(`viaduct: ${length.toFixed(1)} m is too short for ${n} arches`);
  const radius = clear / 2;
  const spanStarts: number[] = [];
  const piers: [number, number][] = [];
  for (let k = 0; k < n; k++) {
    const x0 = VIADUCT.abutment + k * (clear + VIADUCT.pier);
    spanStarts.push(x0);
    if (k < n - 1) piers.push([x0 + clear, x0 + clear + VIADUCT.pier]);
  }
  return { length, spans: n, clearSpan: clear, radius, springing: -(VIADUCT.crown + radius), spanStarts, piers };
}

/** The number of arches that suits a length: spans of about 17 m, fewer when that would leave them too narrow. */
export function archesFor(length: number): number {
  let n = Math.max(1, Math.round(length / 17));
  while (n > 1 && (length - 2 * VIADUCT.abutment - (n - 1) * VIADUCT.pier) / n <= 4) n--;
  return n;
}

/** Height of the intrados relative to the deck at x, or null inside a pier or an abutment. */
export function intradosAt(layout: ViaductLayout, x: number): number | null {
  for (const x0 of layout.spanStarts) {
    const u = x - (x0 + layout.radius);
    if (Math.abs(u) <= layout.radius + 1e-6) return layout.springing + Math.sqrt(Math.max(0, layout.radius * layout.radius - u * u));
  }
  return null;
}

export interface ViaductOptions {
  seed: number;
  /** ground depth below the deck to assume when there is no ground sampler, metres */
  depth: number;
  /** corbels, keystones, spouts and single coping stones (fine detail) */
  corbels: boolean;
  /** weeds and ivy at the feet, 0..1 (default 0) */
  growth?: number;
}

export interface ViaductResult {
  layout: ViaductLayout;
  /** tallest pier, deck to ground, metres */
  tallest: number;
  /** half the overall width (to the outer face of the parapets) */
  halfWidth: number;
}

export function buildViaduct(spec: ViaductSpec, surface: RoadSurface, parts: Parts, opts: ViaductOptions): ViaductResult {
  const L = spec.to - spec.from;
  const layout = viaductLayout(L, spec.spans);
  const { radius: r, springing: ys } = layout;
  const hw = surface.sample(spec.from).halfWidth;
  const Win = hw + VIADUCT.footway, Wout = Win + VIADUCT.parapetThickness;
  const rnd = (k: number, j = 0): number => hash01(Math.round(spec.from), k, j, opts.seed);
  const C = VIADUCT.chamfer;

  // ---- frame along the deck
  interface Frame { o: V3; along: V3; right: V3; deck: number; rise: [number, number] }
  const frameAt = (x: number): Frame => {
    const s = surface.sample(spec.from + clamp(x, 0, L));
    const th = Math.hypot(s.tangent.x, s.tangent.z) || 1, rh = Math.hypot(s.right.x, s.right.z) || 1;
    const eR = surface.edgeHeight(s, 1), eL = surface.edgeHeight(s, -1);
    const deck = Math.min(eR, eL);
    return {
      o: [s.position.x, 0, s.position.z],
      along: [s.tangent.x / th, 0, s.tangent.z / th],
      right: [s.right.x / rh, 0, s.right.z / rh],
      // the stonework below the road is level, at the lower paved edge …
      deck,
      // … and each side's kerb, footway and parapet stand this much higher: at its own edge [left, right]
      rise: [eL - deck, eR - deck],
    };
  };
  const cache = new Map<number, Frame>();
  const F = (x: number): Frame => {
    const key = Math.round(x * 1000);
    let f = cache.get(key);
    if (!f) cache.set(key, (f = frameAt(x)));
    return f;
  };
  /** World point at x along, signed lateral, y relative to the level structure; `shift` moves it along the road. */
  const P = (x: number, lat: number, y: number, shift = 0): V3 => {
    const f = F(x);
    return [f.o[0] + f.right[0] * lat + f.along[0] * shift, f.deck + y, f.o[2] + f.right[2] * lat + f.along[2] * shift];
  };
  /** How far a side's edge of the pavement stands above the level structure at x. */
  const rise = (x: number, sgn: 1 | -1): number => F(x).rise[sgn === 1 ? 1 : 0];
  /** As `P`, with y relative to that side's own edge of the pavement. */
  const PS = (x: number, lat: number, y: number, sgn: 1 | -1, shift = 0): V3 => P(x, lat, y + rise(x, sgn), shift);
  const groundRel = (x: number, lat: number): number => {
    if (!surface.ground) return -opts.depth;
    const p = P(x, lat, 0);
    return surface.ground(p[0], p[2]) - p[1];
  };

  const stone: MeshBuilder = parts.ashlar;
  const wall = (tone: number, depth: number, moss: number): Data4 => [tone, depth, moss, MASONRY_KIND.wall];
  const dressed = (tone: number, depth: number, moss = 0.1): Data4 => [tone, depth, moss, MASONRY_KIND.dressed];
  /** moss creeps up from the ground */
  const mossAt = (y: number, ground: number): number => clamp(1 - (y - ground - 0.3) / 2.4, 0.04, 1);
  /** Water spouts under the string course: x of each. */
  const spouts: number[] = [];
  for (const x0 of layout.spanStarts) spouts.push(x0 + r * 0.42, x0 + r * 1.58);
  /** how wet the stone below the string course is at x: 1 under a spout */
  const dripAt = (x: number): number => {
    let v = 0;
    for (const s of spouts) v = Math.max(v, Math.exp(-(((x - s) / 0.3) ** 2)));
    return v;
  };
  /** a point's second coordinate pair for the masonry material: (wet from a spout above, metres below the impost) */
  const below = (y: number): number => (y < ys ? ys - y + 0.001 : 0);
  let tallest = 0;
  /**
   * A tall wall face between two edges (bottom → top at each end), split a little above the
   * ground so the damp, mossy foot does not smear up the whole height. `g` is the ground and
   * `deck` the deck level in world y; u runs along, v is world height. With `n0` / `n1` the face
   * is a rounded strip: the normal turns from one to the other across it (a worn arris).
   */
  const tall = (b0: V3, b1: V3, t0: V3, t1: V3, u0: number, u1: number, tone: number, g: number, deck: number, toward: Readonly<V3>, kind: number = MASONRY_KIND.wall, n0?: Readonly<V3>, n1?: Readonly<V3>): void => {
    const yb = (b0[1] + b1[1]) / 2, yt = (t0[1] + t1[1]) / 2;
    if (yt - yb < 0.05) return;
    const stops = [0, ...[g + 0.3, g + 2.7].map((y) => (y - yb) / (yt - yb)).filter((f) => f > 0.02 && f < 0.98), 1];
    const pt = (b: V3, t: V3, f: number): V3 => [lerp(b[0], t[0], f), lerp(b[1], t[1], f), lerp(b[2], t[2], f)];
    for (let i = 0; i + 1 < stops.length; i++) {
      const f0 = stops[i]!, f1 = stops[i + 1]!;
      const p0 = pt(b0, t0, f0), p1 = pt(b1, t1, f0), p2 = pt(b1, t1, f1), p3 = pt(b0, t0, f1);
      const d = (p: V3): Data4 => [tone, deck - p[1], mossAt(p[1], g), kind];
      const uvb = (p: V3): [number, number] => [0, below(p[1] - deck)];
      if (n0 && n1) {
        const a = stone.vertex(p0, n0, u0, p0[1], d(p0), ...uvb(p0)), b = stone.vertex(p1, n1, u1, p1[1], d(p1), ...uvb(p1));
        const c = stone.vertex(p2, n1, u1, p2[1], d(p2), ...uvb(p2)), e = stone.vertex(p3, n0, u0, p3[1], d(p3), ...uvb(p3));
        stone.quadFacing(a, b, c, e);
      } else {
        stone.face([p0, p1, p2, p3], [[u0, p0[1]], [u1, p1[1]], [u1, p2[1]], [u0, p3[1]]], [d(p0), d(p1), d(p2), d(p3)], toward, [uvb(p0), uvb(p1), uvb(p2), uvb(p3)]);
      }
    }
  };
  const bodies: [number, number, boolean][] = [[0, VIADUCT.abutment, true], ...layout.piers.map(([a, b]): [number, number, boolean] => [a, b, false]), [L - VIADUCT.abutment, L, true]];
  /** the pier (not abutment) whose outer face spans x, for trimming faces back from its worn arrises */
  const pierAt = (x: number): [number, number] | null => layout.piers.find(([a, b]) => x > a - 1e-6 && x < b + 1e-6) ?? null;

  tally(parts, 'ashlar', 'viaduct', () => {
    // ---- stations along x: fine round each arch, coarse across piers and abutments
    const xs = new Set<number>([0, VIADUCT.abutment / 2, L - VIADUCT.abutment / 2, L]);
    for (const x0 of layout.spanStarts) {
      for (let i = 0; i <= VIADUCT.segments; i++) xs.add(Math.round((x0 + r - r * Math.cos((i / VIADUCT.segments) * Math.PI)) * 1000) / 1000);
    }
    for (const [a, b] of layout.piers) xs.add((a + b) / 2);
    for (const s of spouts) { xs.add(Math.round((s - 0.3) * 1000) / 1000); xs.add(Math.round(s * 1000) / 1000); xs.add(Math.round((s + 0.3) * 1000) / 1000); }
    const X = [...xs].filter((x) => x >= 0 && x <= L).sort((a, b) => a - b);

    for (const sgn of [1, -1] as const) {
      const lat = Wout * sgn;
      const toward = (x: number): V3 => { const f = F(x); return [f.right[0] * sgn, 0, f.right[2] * sgn]; };
      // ---- spandrel wall: this side's deck level down to the intrados, or to the ground where solid
      for (let i = 0; i + 1 < X.length; i++) {
        const x0 = X[i]!, x1 = X[i + 1]!;
        const xm = (x0 + x1) / 2;
        const open = intradosAt(layout, xm) !== null;
        const tone = 0.35 + 0.5 * hash01(Math.round(xm), 5, sgn, opts.seed);
        const top0 = rise(x0, sgn), top1 = rise(x1, sgn);
        if (open) {
          const b0 = intradosAt(layout, x0) ?? ys, b1 = intradosAt(layout, x1) ?? ys;
          stone.face(
            [P(x0, lat, b0), P(x1, lat, b1), P(x1, lat, top1), P(x0, lat, top0)],
            [[x0, F(x0).deck + b0], [x1, F(x1).deck + b1], [x1, F(x1).deck + top1], [x0, F(x0).deck + top0]],
            [wall(tone, top0 - b0, 0.12), wall(tone, top1 - b1, 0.12), wall(tone, 0, 0.3), wall(tone, 0, 0.3)], toward(xm),
            [[dripAt(x0), 0], [dripAt(x1), 0], [dripAt(x1), 0], [dripAt(x0), 0]],
          );
        } else {
          // solid above the springing; below it a pier is built with its own faces (see below),
          // and an abutment leans outward into the hillside
          const g0 = groundRel(x0, lat), g1 = groundRel(x1, lat);
          stone.face(
            [P(x0, lat, ys), P(x1, lat, ys), P(x1, lat, top1), P(x0, lat, top0)],
            [[x0, F(x0).deck + ys], [x1, F(x1).deck + ys], [x1, F(x1).deck + top1], [x0, F(x0).deck + top0]],
            [wall(tone, top0 - ys, 0.1), wall(tone, top1 - ys, 0.1), wall(tone, 0, 0.3), wall(tone, 0, 0.3)], toward(xm),
            [[dripAt(x0), 0], [dripAt(x1), 0], [dripAt(x1), 0], [dripAt(x0), 0]],
          );
          tallest = Math.max(tallest, -g0, -g1);
          if (pierAt(xm)) continue;
          const lo0 = Math.min(ys, g0 - 1), lo1 = Math.min(ys, g1 - 1);
          const out0 = (ys - lo0) * VIADUCT.batter, out1 = (ys - lo1) * VIADUCT.batter;
          tall(P(x0, lat + out0 * sgn, lo0), P(x1, lat + out1 * sgn, lo1), P(x0, lat, ys), P(x1, lat, ys), x0, x1, tone, F(xm).deck + Math.min(g0, g1), F(xm).deck, toward(xm));
        }
      }

      // ---- arch rings: voussoirs standing 6 cm proud of the spandrel, their inner arris worn round
      const proud = 0.06;
      for (let k = 0; k < layout.spans; k++) {
        const xc = layout.spanStarts[k]! + r;
        const tone = 0.5 + 0.3 * rnd(20 + k, sgn);
        const ringPt = (th: number, rad: number, extra: number): V3 => P(clamp(xc - rad * Math.cos(th), 0, L), lat + extra * sgn, ys + rad * Math.sin(th), xc - rad * Math.cos(th) - clamp(xc - rad * Math.cos(th), 0, L));
        for (let i = 0; i < VIADUCT.segments; i++) {
          const t0 = (i / VIADUCT.segments) * Math.PI, t1 = ((i + 1) / VIADUCT.segments) * Math.PI;
          const tm = (t0 + t1) / 2;
          const tw = toward(xc - r * Math.cos(tm));
          const depth0 = -(ys + r * Math.sin(t0)), depth1 = -(ys + r * Math.sin(t1));
          // face of the ring: u runs round the arch, v across the ring
          stone.face(
            [ringPt(t0, r + C, proud), ringPt(t1, r + C, proud), ringPt(t1, r + VIADUCT.ring, proud), ringPt(t0, r + VIADUCT.ring, proud)],
            [[t0 * (r + 0.35), C], [t1 * (r + 0.35), C], [t1 * (r + 0.35), VIADUCT.ring], [t0 * (r + 0.35), VIADUCT.ring]],
            [[tone, depth0, 0.08, MASONRY_KIND.ring], [tone, depth1, 0.08, MASONRY_KIND.ring], [tone, depth1 - VIADUCT.ring, 0.08, MASONRY_KIND.ring], [tone, depth0 - VIADUCT.ring, 0.08, MASONRY_KIND.ring]],
            tw,
          );
          // the worn arris between the ring's face and the underside of the arch
          const in0: V3 = norm3([F(xc).along[0] * Math.cos(t0), -Math.sin(t0), F(xc).along[2] * Math.cos(t0)]), in1: V3 = norm3([F(xc).along[0] * Math.cos(t1), -Math.sin(t1), F(xc).along[2] * Math.cos(t1)]);
          const a = stone.vertex(ringPt(t0, r, proud - C), in0, t0 * r, 0, [tone, depth0, 0.1, MASONRY_KIND.ring]);
          const b = stone.vertex(ringPt(t1, r, proud - C), in1, t1 * r, 0, [tone, depth1, 0.1, MASONRY_KIND.ring]);
          const c = stone.vertex(ringPt(t1, r + C, proud), tw, t1 * r, C * 1.4, [tone, depth1, 0.1, MASONRY_KIND.ring]);
          const e = stone.vertex(ringPt(t0, r + C, proud), tw, t0 * r, C * 1.4, [tone, depth0, 0.1, MASONRY_KIND.ring]);
          stone.quadFacing(a, b, c, e);
          // the step from the ring's back edge down to the spandrel
          const outward: V3 = norm3([-Math.cos(tm) * F(xc).along[0], Math.sin(tm), -Math.cos(tm) * F(xc).along[2]]);
          stone.face(
            [ringPt(t0, r + VIADUCT.ring, proud), ringPt(t1, r + VIADUCT.ring, proud), ringPt(t1, r + VIADUCT.ring, 0), ringPt(t0, r + VIADUCT.ring, 0)],
            [[t0 * r, 0], [t1 * r, 0], [t1 * r, proud], [t0 * r, proud]], dressed(tone * 0.8, depth0), outward,
          );
        }
        if (opts.corbels) {
          // the keystone: a taller wedge at the crown, standing further out than its neighbours
          const half = 0.085, kp = 0.13, r0 = r - 0.03, r1 = r + VIADUCT.ring + 0.24;
          const kTone = clamp(tone + 0.2, 0, 1);
          const depthK = -(ys + r);
          const q = (th: number, rad: number, extra: number): V3 => ringPt(Math.PI / 2 + th, rad, extra);
          const d: Data4 = [kTone, depthK, 0.12, MASONRY_KIND.dressed];
          const tw = toward(xc);
          stone.face([q(-half, r0, kp), q(half, r0, kp), q(half * 1.25, r1, kp), q(-half * 1.25, r1, kp)], [[0, 0], [0.3, 0], [0.34, 1], [-0.04, 1]], d, tw);
          for (const s of [-1, 1] as const) {
            const along = F(xc).along;
            stone.face([q(s * half, r0, kp), q(s * half * 1.25, r1, kp), q(s * half * 1.25, r1, 0), q(s * half, r0, 0)], [[0, 0], [0, 1], [kp, 1], [kp, 0]], d, [along[0] * s, 0, along[2] * s]);
          }
          stone.face([q(-half * 1.25, r1, kp), q(half * 1.25, r1, kp), q(half * 1.25, r1, 0), q(-half * 1.25, r1, 0)], [[0, 0], [0.4, 0], [0.4, kp], [0, kp]], d, UP);
          stone.face([q(-half, r0, kp), q(half, r0, kp), q(half, r0, proud - C), q(-half, r0, proud - C)], [[0, 0], [0.3, 0], [0.3, kp], [0, kp]], d, [0, -1, 0]);
        }
      }

      // ---- string course with corbels and spouts, parapet
      const course: [number, number][] = [[0, -0.34], [0.11, -0.3], [0.11, -0.04], [0.02, 0]];
      const step = 2;
      const nSeg = Math.max(2, Math.round(L / step));
      const H = VIADUCT.parapetHeight;
      const li = Win * sgn;
      const kf = (hw + 0.04) * sgn;
      for (let i = 0; i < nSeg; i++) {
        const x0 = (i / nSeg) * L, x1 = ((i + 1) / nSeg) * L, xm = (x0 + x1) / 2;
        const tw = toward(xm), inward: V3 = [-tw[0], 0, -tw[2]];
        const tone = 0.45 + 0.4 * hash01(i, 6, sgn, opts.seed);
        for (let c = 0; c + 1 < course.length; c++) {
          const [o0, y0] = course[c]!, [o1, y1] = course[c + 1]!;
          // outward normal of the profile segment: (dy, -do) in (out, up)
          const nl = Math.hypot(y1 - y0, o1 - o0) || 1;
          const n: V3 = [(tw[0] * (y1 - y0)) / nl, -(o1 - o0) / nl, (tw[2] * (y1 - y0)) / nl];
          stone.face(
            [PS(x0, lat + o0 * sgn, y0, sgn), PS(x1, lat + o0 * sgn, y0, sgn), PS(x1, lat + o1 * sgn, y1, sgn), PS(x0, lat + o1 * sgn, y1, sgn)],
            [[x0, c * 0.3], [x1, c * 0.3], [x1, c * 0.3 + 0.3], [x0, c * 0.3 + 0.3]], dressed(tone, 0.2, 0.2), n,
          );
        }
        // parapet: outer face, inner face
        stone.face(
          [PS(x0, lat, 0, sgn), PS(x1, lat, 0, sgn), PS(x1, lat, H, sgn), PS(x0, lat, H, sgn)],
          [[x0, F(x0).deck], [x1, F(x1).deck], [x1, F(x1).deck + H], [x0, F(x0).deck + H]],
          [wall(tone, H, 0.25), wall(tone, H, 0.25), wall(tone, 0, 0.35), wall(tone, 0, 0.35)], tw,
        );
        stone.face(
          [PS(x0, li, VIADUCT.kerbHeight, sgn), PS(x1, li, VIADUCT.kerbHeight, sgn), PS(x1, li, H, sgn), PS(x0, li, H, sgn)],
          [[x0 + 0.7, F(x0).deck], [x1 + 0.7, F(x1).deck], [x1 + 0.7, F(x1).deck + H], [x0 + 0.7, F(x0).deck + H]],
          [wall(tone, H, 0.55), wall(tone, H, 0.55), wall(tone, 0, 0.3), wall(tone, 0, 0.3)], inward,
        );
        // footway: kerb face and paving between the carriageway and the parapet
        stone.face(
          [PS(x0, kf, -0.05, sgn), PS(x1, kf, -0.05, sgn), PS(x1, kf, VIADUCT.kerbHeight, sgn), PS(x0, kf, VIADUCT.kerbHeight, sgn)],
          [[x0, 0], [x1, 0], [x1, 0.17], [x0, 0.17]], dressed(tone * 0.8, 0.3, 0.3), inward,
        );
        stone.face(
          [PS(x0, kf, VIADUCT.kerbHeight, sgn), PS(x1, kf, VIADUCT.kerbHeight, sgn), PS(x1, li, VIADUCT.kerbHeight, sgn), PS(x0, li, VIADUCT.kerbHeight, sgn)],
          [[x0, 0.2], [x1, 0.2], [x1, 0.2 + VIADUCT.footway], [x0, 0.2 + VIADUCT.footway]], dressed(tone, 0.3, 0.5), UP,
        );
      }

      // ---- coping: laid stone by stone, gabled so it sheds water; the odd one has slipped or gone
      const copeLen = opts.corbels ? 0.95 : 2.4;
      const nCope = Math.max(2, Math.round(L / copeLen));
      const ov = 0.045, ct = 0.12, mid = (Win + Wout) / 2;
      for (let i = 0; i < nCope; i++) {
        const h = (k: number): number => hash01(i, k, 9 * sgn + 40, opts.seed);
        if (opts.corbels && h(1) < 0.018 && i > 1 && i < nCope - 2) continue;
        const gap = opts.corbels ? 0.006 : 0;
        const x0 = (i / nCope) * L + gap, x1 = ((i + 1) / nCope) * L - gap, xm = (x0 + x1) / 2;
        const tw = toward(xm), inward: V3 = [-tw[0], 0, -tw[2]];
        const tone = 0.5 + 0.38 * h(2);
        // a stone or two out of line
        const loose = opts.corbels && h(3) < 0.05;
        const lift = loose ? lerp(0.008, 0.03, h(4)) : (h(4) - 0.5) * 0.006;
        const slide = loose ? (h(5) - 0.5) * 0.07 : (h(5) - 0.5) * 0.008;
        const tip = loose ? (h(6) - 0.5) * 0.05 : 0;
        const cope: [number, number, V3][] = [
          [Wout + ov, H, tw], [Wout + ov, H + ct, tw], [mid, H + ct + 0.035, UP as V3], [Win - ov, H + ct, inward], [Win - ov, H, inward],
        ];
        const Q = (x: number, l: number, y: number): V3 => PS(x, (l + slide) * sgn, y + lift + (x === x0 ? -tip : tip), sgn);
        for (let c = 0; c + 1 < cope.length; c++) {
          const [l0, y0] = cope[c]!, [l1, y1] = cope[c + 1]!;
          const up = c === 1 || c === 2;
          const n: V3 = up ? norm3([tw[0] * (c === 1 ? 0.2 : -0.2), 1, tw[2] * (c === 1 ? 0.2 : -0.2)]) : cope[c]![2];
          stone.face(
            [Q(x0, l0, y0), Q(x1, l0, y0), Q(x1, l1, y1), Q(x0, l1, y1)],
            [[x0, c * 0.25], [x1, c * 0.25], [x1, c * 0.25 + 0.25], [x0, c * 0.25 + 0.25]], dressed(tone * 0.9 + 0.1, 0, up ? 0.45 : 0.15), n,
          );
        }
        // underside lips
        stone.face([Q(x0, Wout + ov, H), Q(x1, Wout + ov, H), Q(x1, Wout, H), Q(x0, Wout, H)], [[x0, 0], [x1, 0], [x1, ov], [x0, ov]], dressed(tone * 0.6, 0.1), [0, -1, 0]);
        stone.face([Q(x0, Win - ov, H), Q(x1, Win - ov, H), Q(x1, Win, H), Q(x0, Win, H)], [[x0, 0], [x1, 0], [x1, ov], [x0, ov]], dressed(tone * 0.6, 0.1), [0, -1, 0]);
        if (opts.corbels) {
          // the stone's two ends show in the joints
          for (const [x, s] of [[x0, -1], [x1, 1]] as const) {
            const f = F(x);
            stone.face([Q(x, Wout + ov, H), Q(x, Wout + ov, H + ct), Q(x, mid, H + ct + 0.035), Q(x, Win - ov, H + ct), Q(x, Win - ov, H)], [[0, 0], [0, ct], [0.25, ct + 0.035], [0.5, ct], [0.5, 0]], dressed(tone * 0.55, 0.05, 0.3), [f.along[0] * s, 0, f.along[2] * s]);
          }
        }
      }
      // the top of the wall shows where a coping stone is gone
      for (let i = 0; i < nSeg; i++) {
        const x0 = (i / nSeg) * L, x1 = ((i + 1) / nSeg) * L;
        stone.face([PS(x0, Wout * sgn, H - 0.002, sgn), PS(x1, Wout * sgn, H - 0.002, sgn), PS(x1, Win * sgn, H - 0.002, sgn), PS(x0, Win * sgn, H - 0.002, sgn)], [[x0, 0], [x1, 0], [x1, VIADUCT.parapetThickness], [x0, VIADUCT.parapetThickness]], wall(0.4, 0, 0.6), UP);
      }

      if (opts.corbels) {
        const count = Math.round(L / 0.62);
        for (let i = 0; i < count; i++) {
          const x = ((i + 0.5) / count) * L;
          const f = F(x);
          const c = PS(x, (Wout + 0.055) * sgn, -0.46, sgn);
          stone.box(c, f.along, UP, [f.right[0] * sgn, 0, f.right[2] * sgn], [0.085, 0.12, 0.055], dressed(0.4 + 0.3 * hash01(i, 7, sgn, opts.seed), 0.4, 0.15), ['+y', '-z'], 1, [x, 0]);
        }
        // stone spouts that carry the footway's water clear of the wall
        for (const x of spouts) {
          const f = F(x);
          const c = PS(x, (Wout + 0.2) * sgn, -0.2, sgn);
          stone.box(c, f.along, UP, [f.right[0] * sgn, 0, f.right[2] * sgn], [0.075, 0.06, 0.2], dressed(0.35, 0.3, 0.55), ['-z'], 1, [x, 0]);
        }
      }

      // ---- piers in the parapet: square blocks with a pyramid cap, at the ends and over every pier
      const parapetPier = (x: number, half: number, extra: number): void => {
        const f = F(x);
        const o: V3 = [f.right[0] * sgn, 0, f.right[2] * sgn];
        const hgt = VIADUCT.parapetHeight + extra;
        const centre = PS(x, ((Win + Wout) / 2) * sgn, hgt / 2, sgn);
        const across = VIADUCT.parapetThickness / 2 + 0.15;
        stone.box(centre, f.along, UP, o, [half, hgt / 2, across], wall(0.6, 0.5, 0.3), ['-y', '+y'], 1, [x, F(x).deck]);
        const base = F(x).deck + rise(x, sgn) + hgt;
        const topC: V3 = [centre[0], base + 0.2, centre[2]];
        const corner = (a: number, b: number): V3 => [centre[0] + f.along[0] * a * (half + 0.04) + o[0] * b * (across + 0.04), base, centre[2] + f.along[2] * a * (half + 0.04) + o[2] * b * (across + 0.04)];
        // the cap oversails the block: its soffit, then the four slopes
        stone.face([corner(-1, -1), corner(1, -1), corner(1, 1), corner(-1, 1)], [[0, 0], [1, 0], [1, 1], [0, 1]], dressed(0.4, 0.1, 0.2), [0, -1, 0]);
        for (const [a0, b0, a1, b1] of [[-1, -1, 1, -1], [1, -1, 1, 1], [1, 1, -1, 1], [-1, 1, -1, -1]] as const) {
          const m: V3 = [f.along[0] * (a0 + a1) + o[0] * (b0 + b1), 1.2, f.along[2] * (a0 + a1) + o[2] * (b0 + b1)];
          stone.face([corner(a0, b0), corner(a1, b1), topC], [[0, 0], [0.8, 0], [0.4, 0.5]], dressed(0.7, 0, 0.4), m);
        }
      };
      parapetPier(0.36, 0.36, 0.32);
      parapetPier(L - 0.36, 0.36, 0.32);
      for (const [a, b] of layout.piers) parapetPier((a + b) / 2, 0.52, 0.26);
    }

    // ---- under the arches: the barrel, pier faces with plinth, impost band and buttresses
    for (let k = 0; k < layout.spans; k++) {
      const xc = layout.spanStarts[k]! + r;
      const first = stone.vertexCount;
      // out to where the rings' worn arrises begin
      const edge = Wout + 0.06 - C;
      const lats = [-edge, -Wout * 0.34, Wout * 0.34, edge];
      for (let i = 0; i <= VIADUCT.segments; i++) {
        const th = (i / VIADUCT.segments) * Math.PI;
        const x = xc - r * Math.cos(th), y = ys + r * Math.sin(th);
        const f = F(x);
        // toward the arch's centre
        const n: V3 = norm3([f.along[0] * Math.cos(th), -Math.sin(th), f.along[2] * Math.cos(th)]);
        for (const lat of lats) {
          const haunch = clamp(1 - Math.sin(th) * 1.3, 0, 1);
          stone.vertex(P(x, lat, y), n, th * r, lat, [0.45, -y, 0.1 + 0.5 * haunch * mossAt(y, groundRel(x, 0)), MASONRY_KIND.soffit]);
        }
      }
      // (lateral step) × (step round the arch) points away from the arch's centre, so flip
      stone.grid(first, VIADUCT.segments + 1, lats.length, true);
    }
    bodies.forEach(([x0, x1, isAbutment], bi) => {
      const xm = (x0 + x1) / 2;
      const g = Math.min(groundRel(xm, 0), groundRel(xm, Wout), groundRel(xm, -Wout), groundRel(x0, 0), groundRel(x1, 0));
      const lo = Math.min(ys - 0.2, g - 1);
      const grow = (ys - lo) * VIADUCT.batter;
      const tone = 0.4 + 0.4 * rnd(30 + bi);
      const fm = F(xm);
      // faces under the arches (an abutment has one, toward the valley), stopping short of the worn corners
      const trim = isAbutment ? 0 : C;
      for (const [x, dir] of [[x0, -1], [x1, 1]] as const) {
        if (isAbutment && ((x0 === 0 && dir === -1) || (x1 === L && dir === 1))) continue;
        const f = F(x);
        const n: V3 = [f.along[0] * dir, 0, f.along[2] * dir];
        tall(P(x, -Wout - grow + trim, lo, grow * dir), P(x, Wout + grow - trim, lo, grow * dir), P(x, -Wout + trim, ys), P(x, Wout - trim, ys), -Wout, Wout, tone, f.deck + g, f.deck, n, MASONRY_KIND.under);
        if (isAbutment) continue;
        // the worn arris at each end of this face: the normal turns from the face under the arch to the outer face
        for (const sgn of [1, -1] as const) {
          const o: V3 = [f.right[0] * sgn, 0, f.right[2] * sgn];
          tall(
            P(x, (Wout + grow - C) * sgn, lo, grow * dir), P(x, (Wout + grow) * sgn, lo, (grow - C) * dir),
            P(x, (Wout - C) * sgn, ys), P(x, Wout * sgn, ys, -C * dir),
            0, C * 1.4, tone, f.deck + g, f.deck, [n[0] + o[0], 0, n[2] + o[2]], MASONRY_KIND.wall, n, o,
          );
        }
      }
      if (isAbutment) return;
      // the pier's two outer faces: wider at the foot, like the faces under the arches, and
      // stopping short of the worn corners
      for (const sgn of [1, -1] as const) {
        const o: V3 = [fm.right[0] * sgn, 0, fm.right[2] * sgn];
        tall(
          P(x0, (Wout + grow) * sgn, lo, -grow + C), P(x1, (Wout + grow) * sgn, lo, grow - C),
          P(x0, Wout * sgn, ys, C), P(x1, Wout * sgn, ys, -C),
          x0, x1, tone, fm.deck + g, fm.deck, o,
        );
      }
      tallest = Math.max(tallest, -g);
      // impost band round the pier at the springing
      const band = 0.11;
      const c = P(xm, 0, ys + 0.02);
      stone.box(c, fm.along, UP, fm.right, [(x1 - x0) / 2 + band, 0.16, Wout + band], dressed(tone + 0.1, -ys, 0.2), ['-y'], 1, [xm, 0]);
      // plinth: a wider foot, standing a metre or so clear of the ground
      const plinthTop = Math.min(ys - 1.5, g + 1.3);
      if (plinthTop > lo + 0.3) {
        const growP = (ys - plinthTop) * VIADUCT.batter + 0.28;
        const pc = P(xm, 0, (plinthTop + lo) / 2);
        stone.box(pc, fm.along, UP, fm.right, [(x1 - x0) / 2 + growP, (plinthTop - lo) / 2, Wout + growP], wall(tone - 0.1, -plinthTop, 1), ['-y'], 1, [xm, fm.deck + lo]);
      }
      // a buttress up each outer face, dying into the string course
      for (const sgn of [1, -1] as const) {
        const o: V3 = [fm.right[0] * sgn, 0, fm.right[2] * sgn];
        const topY = -0.62, botY = lo;
        const bw = Math.min(0.8, (x1 - x0) / 2 - 0.2), proj = 0.26;
        const q = (a: number, out: number, y: number): V3 => {
          const lean = y < ys ? (ys - y) * VIADUCT.batter : 0;
          return P(xm, (Wout + out + lean) * sgn, y, a);
        };
        // front and two cheeks
        tall(q(-bw, proj, botY), q(bw, proj, botY), q(-bw, proj * 0.55, topY), q(bw, proj * 0.55, topY), xm - bw, xm + bw, tone, fm.deck + g, fm.deck, o);
        for (const a of [-bw, bw]) {
          tall(q(a, 0, botY), q(a, proj, botY), q(a, 0, topY), q(a, proj * 0.55, topY), 0, proj, tone, fm.deck + g, fm.deck, [fm.along[0] * Math.sign(a), 0, fm.along[2] * Math.sign(a)]);
        }
        // sloped cap
        stone.face([q(-bw, proj * 0.55, topY), q(bw, proj * 0.55, topY), q(bw, 0, topY + 0.24), q(-bw, 0, topY + 0.24)], [[xm - bw, 0], [xm + bw, 0], [xm + bw, 0.35], [xm - bw, 0.35]], dressed(tone, 0.5, 0.5), [o[0], 1, o[2]]);
      }
    });
  });

  // ---- weeds and ivy at the feet of the piers
  const growth = opts.growth ?? 0;
  if (growth > 0 && surface.ground) {
    const ground = surface.ground;
    tally(parts, 'foliage', 'tufts', () => {
      bodies.forEach(([x0, x1, isAbutment], bi) => {
        if (isAbutment) return;
        const xm = (x0 + x1) / 2, fm = F(xm);
        const count = Math.round(14 * growth);
        for (let i = 0; i < count; i++) {
          const h = (k: number): number => hash01(bi * 31 + i, k, 77, opts.seed);
          // round the foot, a step or two out
          const a = h(1) * Math.PI * 2;
          const rx = (x1 - x0) / 2 + 0.5 + h(2) * 1.3, rz = Wout + 0.6 + h(2) * 1.3;
          const p = P(xm, Math.sin(a) * rz, 0, Math.cos(a) * rx);
          const y = ground(p[0], p[2]);
          if (h(3) < 0.2) {
            const n: V3 = Math.abs(Math.sin(a)) > 0.7 ? [fm.right[0] * Math.sign(Math.sin(a)), 0, fm.right[2] * Math.sign(Math.sin(a))] : [fm.along[0] * Math.sign(Math.cos(a)), 0, fm.along[2] * Math.sign(Math.cos(a))];
            const q = P(xm, Math.sign(Math.sin(a)) * (Math.abs(Math.sin(a)) > 0.7 ? Wout + 0.34 : Math.abs(Math.sin(a)) * Wout), 0, Math.abs(Math.sin(a)) > 0.7 ? Math.cos(a) * (x1 - x0) * 0.4 : Math.sign(Math.cos(a)) * ((x1 - x0) / 2 + 0.34));
            const size = lerp(1.1, 2.2, h(4));
            emitIvy(parts.foliage, [q[0], ground(q[0], q[2]) + size * 0.5, q[2]], n, [0, -1, 0], size, size, h(5), false, 0.06);
          } else emitGrassTuft(parts.foliage, [p[0], y, p[2]], lerp(0.35, 0.9, h(4)), lerp(0.1, 0.9, h(5)), h(6));
        }
      });
    });
  }

  // ---- the slab under the carriageway (the road mesh lies on it): it follows the road's crossfall
  tally(parts, 'concrete', 'viaduct', () => {
    const nSeg = Math.max(2, Math.round(L / 4));
    for (let i = 0; i < nSeg; i++) {
      const x0 = (i / nSeg) * L, x1 = ((i + 1) / nSeg) * L;
      parts.concrete.face(
        [PS(x0, -hw - 0.05, -0.05, -1), PS(x0, hw + 0.05, -0.05, 1), PS(x1, hw + 0.05, -0.05, 1), PS(x1, -hw - 0.05, -0.05, -1)],
        [[0, x0], [1, x0], [1, x1], [0, x1]], [0.5, CONCRETE_KIND.deck, 0.5, 0.3], UP,
      );
    }
  });

  // ---- colliders: parapets, and ramps up the footways
  const cSeg = Math.max(1, Math.round(L / 4));
  for (let i = 0; i < cSeg; i++) {
    const x0 = (i / cSeg) * L, x1 = ((i + 1) / cSeg) * L, xm = (x0 + x1) / 2;
    const f = F(xm);
    for (const sgn of [1, -1] as const) {
      const a = PS(x0, ((Win + Wout) / 2) * sgn, 0, sgn), b = PS(x1, ((Win + Wout) / 2) * sgn, 0, sgn);
      const ex = norm3([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
      const o: V3 = [f.right[0], 0, f.right[2]];
      const dotE = o[0] * ex[0] + o[2] * ex[2];
      const ez = norm3([o[0] - ex[0] * dotE, -ex[1] * dotE, o[2] - ex[2] * dotE]);
      const ey: V3 = [ez[1] * ex[2] - ez[2] * ex[1], ez[2] * ex[0] - ez[0] * ex[2], ez[0] * ex[1] - ez[1] * ex[0]];
      const half = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 2 + 0.03;
      const hgt = VIADUCT.parapetHeight + 0.14;
      parts.colliders.push({ center: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2 + hgt / 2, (a[2] + b[2]) / 2], half: [half, hgt / 2, VIADUCT.parapetThickness / 2], quat: quatFromAxes(ex, ey, ez), kind: 'parapet' });
      const kerbAt = hw + 0.04;
      parts.colliders.push(...upstandColliders(PS(x0, kerbAt * sgn, 0, sgn), PS(x1, kerbAt * sgn, 0, sgn), [f.right[0] * sgn, 0, f.right[2] * sgn], VIADUCT.kerbHeight, 'kerb', VIADUCT.footway));
    }
  }

  // the parapet's square ends stand a little nearer the road than the rails bolted to them, and
  // stopped a car sliding along the rail dead: a box behind the rail leads it onto the parapet's face
  for (const [x, dir] of [[0, -1], [L, 1]] as const) {
    const f = F(x);
    for (const sgn of [1, -1] as const) {
      const out: V3 = [f.right[0] * sgn, 0, f.right[2] * sgn];
      const e = PS(x, Win * sgn, 0, sgn);
      // (it ends where the parapet's own box starts, 3 cm out: no lip at the joint)
      const b: V3 = [e[0] + f.along[0] * dir * 0.03, e[1] + f.along[1] * dir * 0.03, e[2] + f.along[2] * dir * 0.03];
      const a: V3 = [b[0] + f.along[0] * dir * END_LEAD_LENGTH + out[0] * END_LEAD, b[1] + f.along[1] * dir * END_LEAD_LENGTH, b[2] + f.along[2] * dir * END_LEAD_LENGTH + out[2] * END_LEAD];
      const ex = norm3([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
      const dotE = out[0] * ex[0] + out[2] * ex[2];
      const ez = norm3([out[0] - ex[0] * dotE, -ex[1] * dotE, out[2] - ex[2] * dotE]);
      const ey: V3 = [ez[1] * ex[2] - ez[2] * ex[1], ez[2] * ex[0] - ez[0] * ex[2], ez[0] * ex[1] - ez[1] * ex[0]];
      const up = ey[1] < 0 ? -1 : 1;
      const hgt = VIADUCT.parapetHeight + 0.14, thick = 0.09;
      parts.colliders.push({
        center: [(a[0] + b[0]) / 2 + ez[0] * thick, (a[1] + b[1]) / 2 + ez[1] * thick + hgt / 2, (a[2] + b[2]) / 2 + ez[2] * thick],
        half: [Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]) / 2, hgt / 2, thick],
        quat: quatFromAxes([ex[0] * up, ex[1] * up, ex[2] * up], [ey[0] * up, ey[1] * up, ey[2] * up], ez), kind: 'parapet',
      });
    }
  }

  return { layout, tallest, halfWidth: Wout };
}
