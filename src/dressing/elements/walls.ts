/**
 * Stone walls beside the road.
 *
 * - Retaining wall: mortared rubble holding back a low cut, battered (leaning into the bank),
 *   with a dressed coping course, weep holes, and a top that follows the ground behind it.
 * - Dry-stone wall: a free-standing field wall, slightly wandering, capped with slabs set on
 *   edge and leaning one way (a few laid flat), with the odd stretch that has tumbled.
 *
 * Faces go to the `retaining` / `drystone` masonry buckets, copings and rubble to the rock
 * buckets, weep pipes to `concrete`; box colliders along both.
 */
import { clamp, cross3, hash01, lerp, madd3, noise1, norm3, plateau, smoothstep, sub3, TAU, type V3 } from '../math';
import { quatFromAxes, type MeshBuilder } from '../mesh-builder';
import { cutProfile } from '../plan';
import { reliefFromGround } from '../relief';
import type { RoadSurface } from '../road-profile';
import type { WallRun } from '../types';
import { CONCRETE_KIND, MASONRY_KIND, ROCK_KIND } from '../materials/kinds';
import { edgeFrame, UP, type EdgeFrame } from './frames';
import { tally, type ChunkSet, type Parts } from './parts';
import { emitSlab, emitStone } from './stones';

export interface WallOptions {
  seed: number;
  /** individual coping stones (fine level); otherwise a plain capping strip */
  copings: boolean;
}

export interface WallResult { length: number; peak: number }

const groupByChunk = (chunks: ChunkSet, from: number, ds: number, n: number, visit: (parts: Parts, a: number, b: number) => void): void => {
  let a = 0;
  while (a < n) {
    let b = a;
    const ci = chunks.index(from + (a + 0.5) * ds);
    while (b + 1 < n && chunks.index(from + (b + 1.5) * ds) === ci) b++;
    visit(chunks.chunks[ci]!, a, b);
    a = b + 1;
  }
};

function boxColliders(chunks: ChunkSet, run: WallRun, frames: EdgeFrame[], ds: number, height: (j: number) => number, base: (j: number) => V3, thickness: number, kind: 'wall'): void {
  const n = frames.length - 1;
  const stride = Math.max(1, Math.round(4 / ds));
  for (let j = 0; j < n; j += stride) {
    const j1 = Math.min(n, j + stride);
    const h = (height(j) + height(j1)) / 2;
    if (h < 0.35) continue;
    const pa = base(j), pb = base(j1);
    const fo = frames[Math.min(n, j + (stride >> 1))]!.out;
    const ex = norm3(sub3(pb, pa));
    const dotOut = fo[0] * ex[0] + fo[2] * ex[2];
    const ez = norm3([fo[0] - ex[0] * dotOut, -ex[1] * dotOut, fo[2] - ex[2] * dotOut]);
    const ey = cross3(ez, ex);
    const mid: V3 = [(pa[0] + pb[0]) / 2, (pa[1] + pb[1]) / 2 + h / 2, (pa[2] + pb[2]) / 2];
    chunks.at(run.from + (j + stride / 2) * ds).colliders.push({
      center: madd3(mid, ez, thickness / 2), half: [Math.hypot(pb[0] - pa[0], pb[1] - pa[1], pb[2] - pa[2]) / 2 + 0.05, h / 2, thickness / 2], quat: quatFromAxes(ex, ey, ez), kind,
    });
  }
}

export function buildRetainingWall(run: WallRun, surface: RoadSurface, chunks: ChunkSet, opts: WallOptions): WallResult {
  const { side } = run;
  const len = run.to - run.from;
  const n = Math.max(2, Math.round(len / 1.0));
  const ds = len / n;
  const seed = Math.floor(hash01(Math.round(run.from * 10), side, 7, opts.seed) * 1e6);
  const relief = surface.ground ? reliefFromGround(surface.road, surface.ground) : null;
  const frames: EdgeFrame[] = [];
  const H = new Float32Array(n + 1);
  const foot: V3[] = [];
  for (let j = 0; j <= n; j++) {
    const d = run.from + j * ds;
    const f = edgeFrame(surface, d, side, run.offset);
    frames.push(f);
    const raw = relief ? clamp(cutProfile(relief, d, side, run.offset).height + 0.35, 0.7, 3.6) : run.height * (0.85 + 0.15 * noise1(d / 14, seed));
    H[j] = raw * plateau(run.from, run.to, Math.min(5, len / 3), d);
    foot.push([f.p[0], (surface.ground ? Math.min(f.ground, f.p[1]) : f.p[1] - 0.12) - 0.3, f.p[2]]);
  }
  for (let pass = 0; pass < 2; pass++) {
    const src = Float32Array.from(H);
    for (let j = 1; j < n; j++) H[j] = (src[j - 1]! + 2 * src[j]! + src[j + 1]!) / 4;
  }
  let peak = 0;
  for (let j = 0; j <= n; j++) peak = Math.max(peak, H[j]!);
  const BATTER = 0.1, COPE = 0.14;
  const flip = side === -1;
  const point = (j: number, h: number, extraOut = 0): V3 => {
    const f = frames[j]!, t = foot[j]!;
    return [t[0] + f.out[0] * (h * BATTER + extraOut), t[1] + h, t[2] + f.out[2] * (h * BATTER + extraOut)];
  };
  const m = (j: number): number => run.from + j * ds;

  groupByChunk(chunks, run.from, ds, n, (parts, a, b) => {
    tally(parts, 'retaining', 'retainingWall', () => {
      const mb = parts.retaining;
      // ---- face: foot, a row low down (for the mossy base) and the underside of the coping
      const first = mb.vertexCount;
      for (let j = a; j <= b + 1; j++) {
        const f = frames[j]!, top = Math.max(0.05, H[j]! - COPE);
        const nrm = norm3([-f.out[0], BATTER, -f.out[2]]);
        const tone = noise1(m(j) / 7, seed + 1);
        for (const [h, moss] of [[0, 1], [Math.min(0.75, top * 0.5), 0.45], [top, 0.25]] as const) {
          mb.vertex(point(j, h), nrm, m(j), h, [tone, H[j]! - h, moss, MASONRY_KIND.wall]);
        }
      }
      mb.grid(first, b - a + 2, 3, flip);
      // ---- coping: a dressed course oversailing the face a little
      const c0 = mb.vertexCount;
      for (let j = a; j <= b + 1; j++) {
        const f = frames[j]!, top = Math.max(0.05, H[j]! - COPE), tone = noise1(m(j) / 3, seed + 2);
        const toRoad: V3 = [-f.out[0], 0, -f.out[2]];
        const ring: [number, number, Readonly<V3>, number][] = [
          [-0.05, 0, [0, -1, 0], 0], [-0.05, 0, toRoad, 0], [-0.05, COPE, toRoad, COPE], [-0.05, COPE, UP, COPE], [0.5, COPE - 0.02, UP, COPE + 0.55],
        ];
        // underside lip first: from the face out to the oversail
        mb.vertex(point(j, top), [0, -1, 0], m(j), -0.05, [tone, 0, 0.1, MASONRY_KIND.dressed]);
        for (const [o, y, nn, v] of ring) mb.vertex(point(j, top + y, o), nn, m(j), v, [tone, 0, y > 0 ? 0.35 : 0.1, MASONRY_KIND.dressed]);
      }
      mb.grid(c0, b - a + 2, 6, flip);
    });
    // weep holes: short pipe stubs low in the wall
    tally(parts, 'concrete', 'retainingWall', () => {
      for (let j = a; j <= b; j++) {
        if (j % 3 !== 1 || H[j]! < 1.1) continue;
        const f = frames[j]!;
        const p = point(j, 0.75);
        const axis: V3 = [-f.out[0], -0.06, -f.out[2]];
        parts.concrete.tube(madd3(p, f.out, 0.02), norm3(axis), f.along, UP, 0.07, 0.045, 0.045, 7, [0.3, CONCRETE_KIND.pipe, 0.45, 0.6], true);
      }
    });
  });

  boxColliders(chunks, run, frames, ds, (j) => H[j]!, (j) => foot[j]!, 0.8, 'wall');
  return { length: len, peak };
}

export function buildDryStoneWall(run: WallRun, surface: RoadSurface, chunks: ChunkSet, opts: WallOptions): WallResult {
  const { side } = run;
  const len = run.to - run.from;
  const n = Math.max(2, Math.round(len / 0.75));
  const ds = len / n;
  const seed = Math.floor(hash01(Math.round(run.from * 10), side, 9, opts.seed) * 1e6);
  const THICK_BASE = 0.56, THICK_TOP = 0.4;
  // tumbled stretches
  const gaps: { m: number; half: number }[] = [];
  for (let mm = run.from + 25 + hash01(seed, 1) * 50; mm < run.to - 12; mm += 55 + hash01(seed, 2, gaps.length) * 70) gaps.push({ m: mm, half: lerp(0.9, 1.9, hash01(seed, 3, gaps.length)) });
  const fallen = (mm: number): number => {
    let g = 0;
    for (const gp of gaps) g = Math.max(g, 1 - smoothstep(gp.half * 0.5, gp.half * 1.3, Math.abs(mm - gp.m)));
    return g;
  };
  const frames: EdgeFrame[] = [];
  const H = new Float32Array(n + 1);
  const base: V3[] = [];
  for (let j = 0; j <= n; j++) {
    const d = run.from + j * ds;
    // the wall wanders a few centimetres off its line
    const wander = (noise1(d / 6.5, seed + 4) - 0.5) * 0.14;
    const f = edgeFrame(surface, d, side, run.offset + wander);
    frames.push(f);
    const ends = plateau(run.from, run.to, 0.9, d);
    H[j] = (run.height + (noise1(d / 3.1, seed + 5) - 0.5) * 0.14) * (1 - 0.62 * fallen(d)) * (0.55 + 0.45 * ends);
    const y = surface.ground ? Math.min(f.ground, surface.ground(f.p[0] + f.out[0] * THICK_BASE, f.p[2] + f.out[2] * THICK_BASE)) : f.p[1] - 0.14;
    base.push([f.p[0], y - 0.12, f.p[2]]);
  }
  let peak = 0;
  for (let j = 0; j <= n; j++) peak = Math.max(peak, H[j]!);
  const m = (j: number): number => run.from + j * ds;
  const corner = (j: number, o: number, h: number): V3 => {
    const f = frames[j]!, t = base[j]!;
    return [t[0] + f.out[0] * o, t[1] + h, t[2] + f.out[2] * o];
  };
  const inset = (THICK_BASE - THICK_TOP) / 2;

  groupByChunk(chunks, run.from, ds, n, (parts, a, b) => {
    tally(parts, 'drystone', 'dryStoneWall', () => {
      const mb = parts.drystone;
      const strip = (o0: number, o1: number, towardRoad: boolean): void => {
        const first = mb.vertexCount;
        for (let j = a; j <= b + 1; j++) {
          const f = frames[j]!, h = H[j]! + 0.12;
          const sgn = towardRoad ? -1 : 1;
          const nrm = norm3([f.out[0] * sgn, inset / Math.max(0.3, h), f.out[2] * sgn]);
          const tone = noise1(m(j) / 5, seed + (towardRoad ? 6 : 7));
          for (const [t, moss] of [[0, 1], [0.35, 0.5], [1, 0.75]] as const) {
            mb.vertex(corner(j, lerp(o0, o1, t), h * t), nrm, m(j) + (towardRoad ? 0 : 1.37), h * t, [tone, h * (1 - t), moss, MASONRY_KIND.wall]);
          }
        }
        // toward the road: same handedness as a rock face; the back face is its mirror
        mb.grid(first, b - a + 2, 3, towardRoad ? side === -1 : side === 1);
      };
      strip(0, inset, true);
      strip(THICK_BASE, THICK_BASE - inset, false);
      // the top course, mostly hidden by the copings
      const first = mb.vertexCount;
      for (let j = a; j <= b + 1; j++) {
        const h = H[j]! + 0.12;
        mb.vertex(corner(j, inset, h), UP, m(j), 0, [0.4, 0, 0.9, MASONRY_KIND.wall]);
        mb.vertex(corner(j, THICK_BASE - inset, h), UP, m(j), THICK_TOP, [0.4, 0, 0.9, MASONRY_KIND.wall]);
      }
      mb.grid(first, b - a + 2, 2, side === -1);
      // end faces where the wall starts or stops inside this chunk
      for (const j of [a, b + 1]) {
        if (j !== 0 && j !== n) continue;
        const f = frames[j]!, h = H[j]! + 0.12;
        const dir: V3 = j === 0 ? [-f.along[0], 0, -f.along[2]] : f.along;
        mb.flatQuad(corner(j, 0, 0), corner(j, THICK_BASE, 0), corner(j, THICK_BASE - inset, h), corner(j, inset, h), [[0, 0], [THICK_BASE, 0], [THICK_BASE - inset, h], [inset, h]], [0.5, 0.3, 0.7, MASONRY_KIND.wall], dir);
      }
    });

    // copings: stones set on edge and leaning one way like books on a shelf, the odd one laid
    // flat; thinner where the wall has tumbled. Far away, every three or four stones are one block
    // (a ridge with the same broken outline, not a strip).
    const cope = (bucket: 'rockNear' | 'rockFar', fine: boolean): void => {
      const rb: MeshBuilder = parts[bucket];
      let mm = m(a);
      const end = m(b + 1);
      for (let k = 0; mm < end && k < 20000; k++) {
        const key = Math.round(mm * 100);
        const h = (q: number): number => hash01(key, q, fine ? 61 : 67, seed);
        const flat = fine && h(9) < 0.13;
        // the stone's extent along the wall
        const run2 = fine ? (flat ? lerp(0.24, 0.4, h(1)) : lerp(0.085, 0.17, h(1))) : lerp(0.42, 0.62, h(1));
        const t = (mm + run2 / 2 - run.from) / ds;
        const j = clamp(Math.floor(t), 0, n - 1), u = clamp(t - j, 0, 1);
        const f = frames[j]!;
        const top = lerp(H[j]!, H[j + 1]!, u) + 0.1;
        const p = corner(j, THICK_BASE / 2, top), q = corner(j + 1, THICK_BASE / 2, top);
        const pos: V3 = [lerp(p[0], q[0], u), lerp(p[1], q[1], u) - 0.015, lerp(p[2], q[2], u)];
        const fall = fallen(mm);
        if (h(2) > fall * 0.85) {
          const hgt = (flat ? lerp(0.06, 0.1, h(3)) : lerp(0.15, 0.25, h(3))) * (1 - fall * 0.4);
          // ten to fifteen degrees out of plumb, all the same way
          const lean = flat ? 0 : lerp(0.17, 0.27, h(4));
          const yaw = (h(5) - 0.5) * 0.2;
          const across: V3 = [f.out[0] * Math.cos(yaw) + f.along[0] * Math.sin(yaw), 0, f.out[2] * Math.cos(yaw) + f.along[2] * Math.sin(yaw)];
          const width = THICK_TOP + lerp(0.04, 0.14, h(6));
          emitSlab(
            rb, pos,
            [across[0] * width, 0, across[2] * width],
            [f.along[0] * Math.sin(lean) * hgt, Math.cos(lean) * hgt, f.along[2] * Math.sin(lean) * hgt],
            [f.along[0] * run2, 0, f.along[2] * run2],
            Math.floor(h(7) * 7), h(8), true,
          );
        }
        mm += run2 * (fine ? lerp(0.9, 1.04, h(10)) : 1);
      }
    };
    tally(parts, 'rockNear', 'dryStoneWall', () => cope('rockNear', opts.copings));
    tally(parts, 'rockFar', 'dryStoneWall-far', () => cope('rockFar', false));
    // rubble spilled from the gaps
    tally(parts, 'rockNear', 'dryStoneWall', () => {
      for (const gp of gaps) {
        if (gp.m < m(a) || gp.m >= m(b + 1)) continue;
        const count = 9 + Math.floor(hash01(Math.round(gp.m), 1, 63, seed) * 8);
        for (let k = 0; k < count; k++) {
          const d = gp.m + (hash01(k, 2, 63, seed) - 0.5) * gp.half * 2.4;
          const f = edgeFrame(surface, d, side, run.offset + lerp(-0.9, THICK_BASE + 0.9, hash01(k, 3, 63, seed)));
          const size = lerp(0.14, 0.34, hash01(k, 4, 63, seed));
          emitStone(parts.rockNear, [f.p[0], surface.ground ? f.ground : f.p[1] - 0.14, f.p[2]], size, hash01(k, 5, 63, seed) * TAU, 0.5, k, hash01(k, 6, 63, seed));
        }
      }
    });
  });

  boxColliders(chunks, run, frames, ds, (j) => H[j]! + 0.25, (j) => base[j]!, THICK_BASE, 'wall');
  return { length: len, peak };
}
