/**
 * What the road asks of a driver, worked out once per road: the speed each lane allows at every
 * metre (bends, the tunnel, the speed limit, and the braking it takes to be down to the next slow
 * part in time), and where the road is open enough to drive round a stopped car.
 *
 * Pure maths over the shared RoadPath contract: runs in Node unit tests.
 */
import type { RoadPath } from '../app/types';

export interface RoadSpan {
  readonly from: number;
  readonly to: number;
}

export interface ProfileOptions {
  /** metres from the centre line to each lane's centre */
  readonly laneOffset: number;
  readonly latAccel: number;
  readonly planDecel: number;
  readonly roadLimit: number;
  readonly tunnelLimit: number;
  readonly tunnels?: readonly RoadSpan[];
  /** metres between samples (default 1) */
  readonly step?: number;
}

/**
 * Speeds by lane. Index 0 is the lane driven towards increasing road distance (right of the
 * centre line), index 1 the lane driven the other way.
 */
export interface SpeedProfile {
  readonly step: number;
  readonly count: number;
  readonly length: number;
  /** the speed a lane allows right here (bend, tunnel, limit), m/s */
  readonly limit: readonly [Float32Array, Float32Array];
  /** the same, lowered so a car braking at planDecel is down to every slower part in time */
  readonly envelope: readonly [Float32Array, Float32Array];
  /** 1 where there is enough of a view ahead to drive round a stopped car */
  readonly open: Uint8Array;
  /** signed curvature of the centre line, 1/m (positive = turning left towards increasing distance) */
  readonly curvature: Float32Array;
  /** 1 inside a tunnel */
  readonly tunnel: Uint8Array;
}

const wrapIndex = (i: number, n: number): number => ((i % n) + n) % n;

/** Radius of a lane's path where the centre line has curvature k; the lane lies `offset` m right of it. */
export function laneRadius(k: number, offset: number): number {
  const a = Math.abs(k);
  if (a < 1e-6) return Infinity;
  // a left bend (k > 0) has its centre on the left: a lane right of the centre line is on the outside
  return Math.max(3, 1 / a + Math.sign(k) * offset);
}

export function buildSpeedProfile(road: RoadPath, o: ProfileOptions): SpeedProfile {
  const step = o.step ?? 1;
  const n = Math.max(4, Math.round(road.length / step));
  const ds = road.length / n;
  const curvature = new Float32Array(n);
  const tunnel = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const d = i * ds;
    curvature[i] = road.sample(d).curvature;
    for (const t of o.tunnels ?? []) if (d >= t.from - 10 && d <= t.to + 10) tunnel[i] = 1;
  }
  const limits: [Float32Array, Float32Array] = [new Float32Array(n), new Float32Array(n)];
  // the tightest radius within a few metres, so noise in the curvature does not set the speed
  const reach = Math.max(1, Math.round(4 / ds));
  for (let lane = 0; lane < 2; lane++) {
    const offset = lane === 0 ? o.laneOffset : -o.laneOffset;
    const lim = limits[lane]!;
    for (let i = 0; i < n; i++) {
      let r = Infinity;
      for (let j = -reach; j <= reach; j++) r = Math.min(r, laneRadius(curvature[wrapIndex(i + j, n)]!, offset));
      let v = Math.min(o.roadLimit, Math.sqrt(o.latAccel * r));
      if (tunnel[i]) v = Math.min(v, o.tunnelLimit);
      lim[i] = v;
    }
  }
  const envelopes: [Float32Array, Float32Array] = [Float32Array.from(limits[0]), Float32Array.from(limits[1])];
  const grow = 2 * o.planDecel * ds;
  // lane 0 drives towards increasing distance: each point may be no faster than braking allows to the next
  // (twice round, so a slow part just past the seam reaches back over it on a closed road)
  for (let pass = 0; pass < (road.closed ? 2 : 1); pass++) {
    const e = envelopes[0];
    for (let k = n - 1; k >= 0; k--) {
      if (!road.closed && k === n - 1) continue;
      const next = e[wrapIndex(k + 1, n)]!;
      e[k] = Math.min(e[k]!, Math.sqrt(next * next + grow));
    }
    const f = envelopes[1];
    for (let k = 0; k < n; k++) {
      if (!road.closed && k === 0) continue;
      const next = f[wrapIndex(k - 1, n)]!;
      f[k] = Math.min(f[k]!, Math.sqrt(next * next + grow));
    }
  }
  // open road: no bend tighter than 60 m within 45 m either way
  const open = new Uint8Array(n);
  const look = Math.round(45 / ds);
  for (let i = 0; i < n; i++) {
    let ok = 1;
    for (let j = -look; j <= look && ok; j++) if (Math.abs(curvature[wrapIndex(i + j, n)]!) > 1 / 60) ok = 0;
    open[i] = ok;
  }
  return { step: ds, count: n, length: road.length, limit: limits, envelope: envelopes, open, curvature, tunnel };
}

/** Linear lookup of a per-metre table at a road distance (wrapping). */
export function profileAt(table: Float32Array | Uint8Array, profile: SpeedProfile, distance: number): number {
  const x = distance / profile.step;
  const i0 = Math.floor(x);
  const f = x - i0;
  const a = table[wrapIndex(i0, profile.count)]!;
  const b = table[wrapIndex(i0 + 1, profile.count)]!;
  return a + (b - a) * f;
}
