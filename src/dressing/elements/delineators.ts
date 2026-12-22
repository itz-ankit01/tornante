/**
 * Delineator posts: a white moulded post with a black band and a reflector on each of the two
 * faces that traffic sees — amber-red for the drivers who have the post on their own side, two
 * white lenses for those across the road — standing about a metre tall, a little out of plumb
 * (and now and then knocked well over). Where a guardrail runs, a small reflector unit sits on
 * top of the beam instead.
 *
 * Everything goes to the `sheet` bucket (faces from the sign atlas); rail clips to steel.
 */
import { cross3, hash01, lerp, madd3, norm3, TAU, type V3 } from '../math';
import type { RoadSurface } from '../road-profile';
import type { UvRect } from '../sign-atlas';
import type { DelineatorItem, Facing, GuardrailRun, Side } from '../types';
import { STEEL_KIND } from '../materials/kinds';
import { edgeFrame, UP } from './frames';
import { RAIL } from './guardrail';
import { tally, type Parts } from './parts';

export const DELINEATOR = {
  height: 1.0,
  /** width of each reflective face */
  face: 0.12,
  depth: 0.1,
  buried: 0.18,
} as const;

export interface DelineatorOptions {
  seed: number;
  rect(key: string): UvRect;
  /** the side a driver travelling in `facing` keeps to */
  nearSide(facing: Facing): Side;
  /** rails, to keep reflector units off turned-down ends */
  guardrails: readonly GuardrailRun[];
  roadLength: number;
  closed: boolean;
}

export function buildDelineator(item: DelineatorItem, surface: RoadSurface, parts: Parts, opts: DelineatorOptions): boolean {
  const { side } = item;
  const key = Math.round(item.distance * 10) * 2 + (side === 1 ? 1 : 0);
  const rnd = (k: number): number => hash01(key, k, 11, opts.seed);
  const wear = lerp(0.1, 0.95, rnd(1) ** 1.2);
  const seed = rnd(2);
  // which face each direction reads: forward traffic sees the face turned back along the road
  const faceKey = (facing: Facing, post: boolean): string => {
    const near = opts.nearSide(facing) === side;
    return post ? (near ? 'delinNear' : 'delinFar') : near ? 'reflRed' : 'reflWhite';
  };

  if (item.mount === 'rail') {
    // not on a turned-down end, where the beam is sinking into the ground
    for (const g of opts.guardrails) {
      if (g.side !== side) continue;
      const inRun = (d: number): boolean => d >= g.from && d <= g.to;
      const d = inRun(item.distance) ? item.distance : opts.closed && inRun(item.distance + opts.roadLength) ? item.distance + opts.roadLength : NaN;
      if (Number.isNaN(d)) continue;
      if ((g.startTerminal === 'turndown' && d - g.from < RAIL.turndown + 2) || (g.endTerminal === 'turndown' && g.to - d < RAIL.turndown + 2)) return false;
    }
    const f = edgeFrame(surface, item.distance, side, item.offset + RAIL.depth * 0.75);
    const base: V3 = [f.p[0], f.p[1] + RAIL.top + 0.004, f.p[2]];
    const w = 0.085, h = 0.095;
    tally(parts, 'sheet', 'delineators', () => {
      const b = parts.sheet;
      for (const facing of [1, -1] as const) {
        const n: V3 = [-f.along[0] * facing, 0, -f.along[2] * facing];
        const ex = cross3(UP, n);
        const r = opts.rect(faceKey(facing, false));
        const o = madd3(base, n, 0.007);
        const p = (x: number, y: number): V3 => [o[0] + ex[0] * x, o[1] + y, o[2] + ex[2] * x];
        const i0 = b.vertex(p(-w / 2, 0.02), n, r.u0, r.v0, [wear * 0.7, seed, 1, 1], 0, 0.5);
        const i1 = b.vertex(p(w / 2, 0.02), n, r.u1, r.v0, [wear * 0.7, seed, 1, 1], 1, 0.5);
        const i2 = b.vertex(p(w / 2, 0.02 + h), n, r.u1, r.v1, [wear * 0.7, seed, 1, 1], 1, 1);
        const i3 = b.vertex(p(-w / 2, 0.02 + h), n, r.u0, r.v1, [wear * 0.7, seed, 1, 1], 0, 1);
        b.quad(i0, i1, i2, i3);
      }
    });
    const clip = (bucket: 'steelNear' | 'steelFar'): void => {
      parts[bucket].box([base[0], base[1] + 0.06, base[2]], f.out, UP, f.along, [w / 2 + 0.004, 0.06, 0.006], [0, 0, RAIL.top + 0.06, STEEL_KIND.plastic]);
    };
    tally(parts, 'steelNear', 'delineators', () => clip('steelNear'));
    tally(parts, 'steelFar', 'delineators-far', () => clip('steelFar'));
    return true;
  }

  const f = edgeFrame(surface, item.distance, side, item.offset);
  // most lean a little; a few have been run over and never straightened
  const knocked = rnd(3) < 0.06;
  const lean = knocked ? lerp(0.14, 0.32, rnd(4)) : lerp(0, 0.05, rnd(4));
  const la = rnd(5) * TAU;
  const axis = norm3([Math.cos(la) * lean, 1, Math.sin(la) * lean]);
  const base: V3 = [f.p[0], f.ground, f.p[2]];
  // triangular section: the apex toward the road, the back away from it
  const ax: V3 = f.along, ox: V3 = f.out;
  const corner = (a: number, o: number, y: number): V3 => [base[0] + ax[0] * a + ox[0] * o + axis[0] * y, base[1] + axis[1] * y, base[2] + ax[2] * a + ox[2] * o + axis[2] * y];
  const A: [number, number] = [0, -DELINEATOR.depth * 0.55], B: [number, number] = [-DELINEATOR.face * 0.5, DELINEATOR.depth * 0.45], C: [number, number] = [DELINEATOR.face * 0.5, DELINEATOR.depth * 0.45];
  const hFront = DELINEATOR.height - 0.04, hBack = DELINEATOR.height + 0.03;
  tally(parts, 'sheet', 'delineators', () => {
    const b = parts.sheet;
    const face = (p: [number, number], q: [number, number], hp: number, hq: number, cell: string): void => {
      const r = opts.rect(cell);
      const p0 = corner(p[0], p[1], -DELINEATOR.buried), p1 = corner(q[0], q[1], -DELINEATOR.buried);
      const p2 = corner(q[0], q[1], hq), p3 = corner(p[0], p[1], hp);
      // outward from the section's centre
      const mid: V3 = [ax[0] * (p[0] + q[0]) * 0.5 + ox[0] * (p[1] + q[1]) * 0.5, 0, ax[2] * (p[0] + q[0]) * 0.5 + ox[2] * (p[1] + q[1]) * 0.5];
      const e: V3 = [p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]];
      let n = norm3(cross3(e, axis));
      if (n[0] * mid[0] + n[2] * mid[2] < 0) n = [-n[0], -n[1], -n[2]];
      // the buried part maps below the cell's bottom edge; the cell spans ground → top
      const vAt = (y: number): number => lerp(r.v0, r.v1, Math.max(0, y) / DELINEATOR.height);
      const lAt = (y: number): number => Math.max(0, y) / DELINEATOR.height;
      const i0 = b.vertex(p0, n, r.u0, vAt(-DELINEATOR.buried), [wear, seed, 1, 1], 0, lAt(-DELINEATOR.buried));
      const i1 = b.vertex(p1, n, r.u1, vAt(-DELINEATOR.buried), [wear, seed, 1, 1], 1, lAt(-DELINEATOR.buried));
      const i2 = b.vertex(p2, n, r.u1, vAt(hq), [wear, seed, 1, 1], 1, lAt(hq));
      const i3 = b.vertex(p3, n, r.u0, vAt(hp), [wear, seed, 1, 1], 0, lAt(hp));
      b.quadFacing(i0, i1, i2, i3);
    };
    // the face between the apex and the upstream back corner is read by forward traffic
    face(A, B, hFront, hBack, faceKey(1, true));
    face(A, C, hFront, hBack, faceKey(-1, true));
    face(B, C, hBack, hBack, 'delinBack');
    // sloping top
    const r = opts.rect('delinBack');
    const t0 = corner(A[0], A[1], hFront), t1 = corner(B[0], B[1], hBack), t2 = corner(C[0], C[1], hBack);
    const tn = norm3(cross3([t1[0] - t0[0], t1[1] - t0[1], t1[2] - t0[2]], [t2[0] - t0[0], t2[1] - t0[1], t2[2] - t0[2]]));
    const up: V3 = tn[1] < 0 ? [-tn[0], -tn[1], -tn[2]] : tn;
    const j0 = b.vertex(t0, up, r.u0, r.v1, [wear, seed, 1, 1], 0.5, 1);
    const j1 = b.vertex(t1, up, r.u1, r.v1, [wear, seed, 1, 1], 0, 1);
    const j2 = b.vertex(t2, up, r.u1, r.v1, [wear, seed, 1, 1], 1, 1);
    b.triFacing(j0, j1, j2);
  });
  return true;
}
