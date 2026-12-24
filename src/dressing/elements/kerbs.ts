/**
 * The edge of the pavement: kerb stones laid one by one (so curves are made of short straight
 * pieces, each sitting a hair differently), the dished concrete channel that carries water along
 * the foot of a cut, cast-iron drain grates over real pits in it, and gravel shoulder strips.
 *
 * Buckets: `concrete` (kerbs, channel), both steel buckets (grates), `gravel` (shoulders).
 * A kerb's collider is a ramp (elements/ramps.ts), one for every few stones.
 */
import { cross3, hash01, lerp, madd3, noise1, norm3, smoothstep, sub3, type V3 } from '../math';
import { stationsAlongEdge, type RoadSurface } from '../road-profile';
import type { DrainItem, KerbRun, ShoulderRun } from '../types';
import { CONCRETE_KIND, GRAVEL_KIND, STEEL_KIND } from '../materials/kinds';
import { edgeFrame, UP, type EdgeFrame } from './frames';
import { tally, type ChunkSet } from './parts';
import { upstandColliders } from './ramps';

export const KERB = {
  /** upstand above the paved edge */
  height: 0.12,
  width: 0.15,
  chamfer: 0.025,
  stoneLength: 1.0,
  joint: 0.006,
  /** stones per collider ramp */
  colliderStones: 4,
} as const;

/** A drain inlet: half its size, and how deep its pit is below the channel. */
export const DRAIN = { half: 0.2, pit: 0.085 } as const;

export interface KerbOptions {
  seed: number;
  colliders: boolean;
  /** road distances of the drain inlets in this run's channel: the channel is sunk into a pit under each */
  drains?: readonly number[];
}

export function buildKerb(run: KerbRun, surface: RoadSurface, chunks: ChunkSet, opts: KerbOptions): { stones: number; length: number } {
  const { side } = run;
  const seed = Math.floor(hash01(Math.round(run.from * 10), side, 21, opts.seed) * 1e6);
  const stations = stationsAlongEdge(surface, side, run.offset, run.from, run.to, KERB.stoneLength);
  if (stations[stations.length - 1]! < run.to - 0.3) stations.push(run.to);
  const frames = stations.map((d) => edgeFrame(surface, d, side, run.offset));
  const kind = run.kind === 'stone' ? CONCRETE_KIND.kerbStone : CONCRETE_KIND.kerbConcrete;
  let stones = 0;
  for (let k = 0; k + 1 < frames.length; k++) {
    const f0 = frames[k]!, f1 = frames[k + 1]!;
    const parts = chunks.at((f0.d + f1.d) / 2);
    const rnd = (i: number): number => hash01(seed, k, i, opts.seed);
    const tone = rnd(1), wear = rnd(2);
    // each stone sits a few millimetres off its neighbours
    const lift = (rnd(3) - 0.5) * (run.kind === 'stone' ? 0.012 : 0.004), tip = (rnd(4) - 0.5) * 0.008;
    const dir = norm3(sub3(f1.p, f0.p));
    const len = Math.hypot(f1.p[0] - f0.p[0], f1.p[1] - f0.p[1], f1.p[2] - f0.p[2]);
    const out: V3 = norm3([f0.out[0] + f1.out[0], 0, f0.out[2] + f1.out[2]]);
    const g = KERB.joint / 2;
    const P = (t: number, o: number, y: number): V3 => {
      const a = lerp(g, len - g, t);
      const base: V3 = [f0.p[0] + dir[0] * a, f0.p[1] + dir[1] * a, f0.p[2] + dir[2] * a];
      return [base[0] + out[0] * o, base[1] + y + lift + tip * (t - 0.5), base[2] + out[2] * o];
    };
    tally(parts, 'concrete', 'kerb', () => {
      const b = parts.concrete;
      const h = KERB.height, w = KERB.width, c = KERB.chamfer;
      const toRoad: V3 = [-out[0], 0, -out[2]];
      const data = (y: number): [number, number, number, number] => [tone, kind, y, wear];
      // uv1 = (metres along this stone, its length): the material darkens the joints by it
      const face = (o0: number, y0: number, o1: number, y1: number, n: Readonly<V3>, u0: number, u1: number): void => {
        const i0 = b.vertex(P(0, o0, y0), n, u0, f0.d, data(y0), 0, len), i1 = b.vertex(P(1, o0, y0), n, u0, f0.d + len, data(y0), len, len);
        const i2 = b.vertex(P(1, o1, y1), n, u1, f0.d + len, data(y1), len, len), i3 = b.vertex(P(0, o1, y1), n, u1, f0.d, data(y1), 0, len);
        b.quadFacing(i0, i1, i2, i3);
      };
      face(0, -0.05, 0, h - c, toRoad, 0, 0.3);
      face(0, h - c, c, h, norm3([toRoad[0], 1, toRoad[2]]), 0.3, 0.4);
      face(c, h, w, h, UP, 0.4, 0.8);
      face(w, h, w, -0.05, out, 0.8, 1);
      // the joint shows as the stones' end faces
      for (const t of [0, 1]) {
        const n: V3 = t === 0 ? [-dir[0], -dir[1], -dir[2]] : dir;
        b.flatQuad(P(t, 0, -0.05), P(t, w, -0.05), P(t, w, h), P(t, 0, h - c), [[0, 0], [1, 0], [1, 1], [0, 1]], [tone * 0.5, kind, 0, 1], n);
      }
    });
    stones++;
  }
  // colliders: a ramp up the kerb's face for every few stones (a 12 cm step would stop a low car dead)
  if (opts.colliders) {
    for (let k = 0; k + 1 < frames.length; k += KERB.colliderStones) {
      const f0 = frames[k]!, f1 = frames[Math.min(frames.length - 1, k + KERB.colliderStones)]!;
      const out: V3 = norm3([f0.out[0] + f1.out[0], 0, f0.out[2] + f1.out[2]]);
      chunks.at((f0.d + f1.d) / 2).colliders.push(...upstandColliders(f0.p, f1.p, out, KERB.height, 'kerb'));
    }
  }

  // ---- the channel between the pavement and the kerb
  if (run.channel) {
    const st = stationsAlongEdge(surface, side, run.offset, run.from, run.to, 2);
    if (st[st.length - 1]! < run.to - 0.3) st.push(run.to);
    // a pit under each drain inlet: extra stations square off its ends
    const pits = (opts.drains ?? []).filter((d) => d > run.from + 0.6 && d < run.to - 0.6);
    for (const d of pits) st.push(d - DRAIN.half - 0.012, d - DRAIN.half + 0.012, d + DRAIN.half - 0.012, d + DRAIN.half + 0.012);
    st.sort((a, b) => a - b);
    for (let i = st.length - 1; i > 0; i--) if (st[i]! - st[i - 1]! < 0.01) st.splice(i, 1);
    const inPit = (d: number): boolean => pits.some((q) => Math.abs(d - q) < DRAIN.half - 0.005);
    const hw = (d: number): number => surface.sample(d).halfWidth;
    let a = 0;
    while (a < st.length - 1) {
      let b2 = a;
      const ci = chunks.index((st[a]! + st[a + 1]!) / 2);
      while (b2 + 2 < st.length && chunks.index((st[b2 + 1]! + st[b2 + 2]!) / 2) === ci) b2++;
      const parts = chunks.chunks[ci]!;
      tally(parts, 'concrete', 'channel', () => {
        const mb = parts.concrete;
        const first = mb.vertexCount, firstI = mb.indexCount;
        // columns across the channel; the two pairs close together are the pit's side walls
        const ts = [0, 0.165, 0.185, 0.5, 0.85, 0.87, 1];
        const cols = ts.length;
        for (let j = a; j <= b2 + 1; j++) {
          const d = st[j]!;
          const inner = hw(d) - 0.02;
          const f: EdgeFrame = edgeFrame(surface, d, side, inner);
          const width = run.offset - inner;
          const pit = inPit(d);
          for (let c = 0; c < cols; c++) {
            const t = ts[c]!;
            const x = f.p[0] + f.out[0] * width * t, z = f.p[2] + f.out[2] * width * t;
            const sunk = pit && c >= 2 && c <= 4;
            const y = channelHeight(surface, f, inner + width * t, t) - (sunk ? DRAIN.pit : 0);
            mb.vertex([x, y, z], norm3([f.out[0] * -Math.cos(Math.PI * t) * 0.2, 1, f.out[2] * -Math.cos(Math.PI * t) * 0.2]), t, d, [hash01(Math.round(d / 2), 1, 23, seed), sunk ? CONCRETE_KIND.pipe : CONCRETE_KIND.channel, 0.2, 0.7]);
          }
        }
        mb.grid(first, b2 - a + 2, cols, side === -1);
        // (a pit's walls are upright: take the normals from the surface itself)
        if (pits.length) mb.smoothNormals(first, firstI);
      });
      a = b2 + 1;
    }
  }
  return { stones, length: run.to - run.from };
}

/**
 * Surface of the dished channel at `offset` metres from the centre line (`t` = 0 at the pavement,
 * 1 at the kerb): dished five centimetres below the paved edge where the ground allows, and never
 * under the ground the world has there — a channel buried by the verge is no channel.
 */
export function channelHeight(surface: RoadSurface, f: EdgeFrame, offset: number, t: number): number {
  const s = f.sample;
  const side: 1 | -1 = f.out[0] * s.right.x + f.out[2] * s.right.z >= 0 ? 1 : -1;
  const dish = surface.edgeHeight(s, side) - 0.05 * Math.sin(Math.PI * t) - 0.004;
  const x = s.position.x + f.out[0] * offset, z = s.position.z + f.out[2] * offset;
  const ground = offset > s.halfWidth ? (surface.ground ? surface.ground(x, z) : surface.planeHeight(s, side * offset)) : -Infinity;
  return Math.max(dish, ground + 0.012);
}

/**
 * A cast-iron grate set in the channel over its pit (buildKerb sinks the channel there). It lies
 * in the channel's own plane — the road's grade along it and the channel's crossfall across it —
 * with its frame let a few millimetres into the concrete.
 */
export function buildDrain(item: DrainItem, surface: RoadSurface, chunks: ChunkSet, seed: number): void {
  const parts = chunks.at(item.distance);
  const rnd = (k: number): number => hash01(Math.round(item.distance * 10), k, 27, seed);
  const half = DRAIN.half;
  const s = surface.sample(item.distance);
  // where the grate's inner and outer edges meet the channel
  const start = s.halfWidth - 0.02;
  const channelWidth = Math.max(0.2, (item.width ?? 0.57));
  const edge = (o: number): V3 => {
    const f = edgeFrame(surface, item.distance, item.side, item.offset + o);
    return [f.p[0], channelHeight(surface, f, item.offset + o, (item.offset + o - start) / channelWidth), f.p[2]];
  };
  const pIn = edge(-half), pOut = edge(half);
  const along: V3 = norm3([s.tangent.x, s.tangent.y, s.tangent.z]);
  const out: V3 = norm3(sub3(pOut, pIn));
  let up = norm3(cross3(out, along));
  if (up[1] < 0) up = [-up[0], -up[1], -up[2]];
  // the top of the frame stands 7 mm proud of the concrete; the rest of it is let in
  const centre: V3 = madd3([(pIn[0] + pOut[0]) / 2, (pIn[1] + pOut[1]) / 2, (pIn[2] + pOut[2]) / 2], up, -0.005);
  const make = (bucket: 'steelNear' | 'steelFar', bars: boolean): void => {
    tally(parts, bucket, bucket === 'steelNear' ? 'drain' : 'drain-far', () => {
      const b = parts[bucket];
      const data = [rnd(1), 0.12 + rnd(2) * 0.3, 0.01, STEEL_KIND.castIron] as const;
      // frame
      for (const [a, o, ha, ho] of [[0, -half, half + 0.025, 0.025], [0, half, half + 0.025, 0.025], [-half, 0, 0.025, half], [half, 0, 0.025, half]] as const) {
        b.box(madd3(madd3(centre, along, a), out, o), along, up, out, [ha, 0.012, ho], data, ['-y']);
      }
      if (bars) {
        for (let i = -3; i <= 3; i++) b.box(madd3(centre, along, i * 0.052), along, up, out, [0.011, 0.01, half - 0.02], data, ['-y']);
      } else {
        // far: one dark plate
        b.box(centre, along, up, out, [half, 0.004, half], [0, 0.6, 0.01, STEEL_KIND.castIron], ['-y']);
      }
    });
  };
  make('steelNear', true);
  make('steelFar', false);
}

/**
 * A strip of gravel along the pavement edge, draped on the ground, with ragged edges. A verge
 * strip (`kind: 'verge'`) is narrower, wanders in width along the road (0.65 to 1.15 of its
 * width, over tens of metres and in the odd bite), and carries its width to the material.
 */
export function buildShoulder(run: ShoulderRun, surface: RoadSurface, chunks: ChunkSet): void {
  const { side } = run;
  const verge = run.kind === 'verge';
  const st = stationsAlongEdge(surface, side, run.offset, run.from, run.to, 2);
  if (st[st.length - 1]! < run.to - 0.3) st.push(run.to);
  const len = run.to - run.from;
  const wobble = (d: number): number => {
    if (!verge) return 1;
    const slow = noise1(d / 23, side * 31 + 7), quick = noise1(d / 5.5, side * 31 + 11);
    return 0.65 + 0.38 * slow + 0.12 * quick;
  };
  let a = 0;
  while (a < st.length - 1) {
    let b2 = a;
    const ci = chunks.index((st[a]! + st[a + 1]!) / 2);
    while (b2 + 2 < st.length && chunks.index((st[b2 + 1]! + st[b2 + 2]!) / 2) === ci) b2++;
    const parts = chunks.chunks[ci]!;
    tally(parts, 'gravel', 'shoulder', () => {
      const mb = parts.gravel;
      const first = mb.vertexCount;
      const cols = 4;
      for (let j = a; j <= b2 + 1; j++) {
        const d = st[j]!;
        const s = surface.sample(d);
        const rh = Math.hypot(s.right.x, s.right.z) || 1;
        const ends = Math.min(1, smoothstep(0, 3, d - run.from) * smoothstep(0, 3, run.to - d) * 1.2 + (len < 8 ? 0.5 : 0));
        const width = run.width * wobble(d);
        for (let c = 0; c < cols; c++) {
          const t = c / (cols - 1);
          const lat = (run.offset + width * t) * side;
          const x = s.position.x + (s.right.x / rh) * lat, z = s.position.z + (s.right.z / rh) * lat;
          // on the pavement edge the strip rides just above the asphalt; beyond it, on the ground (but
          // never up the hill a tunnel runs into: there it stood as a post beside the portal)
          const y = Math.abs(lat) <= s.halfWidth ? surface.planeHeight(s, lat) : surface.ground ? Math.min(Math.max(surface.ground(x, z), surface.planeHeight(s, lat) - 0.12), surface.planeHeight(s, lat) + 0.35) : surface.planeHeight(s, lat);
          mb.vertex([x, y + 0.022 + 0.012 * Math.sin(Math.PI * t), z], UP, x, z, verge ? [t, ends, width, GRAVEL_KIND.verge] : [t, ends, 0, GRAVEL_KIND.shoulder]);
        }
      }
      mb.grid(first, b2 - a + 2, cols, side === -1);
    });
    a = b2 + 1;
  }
}
