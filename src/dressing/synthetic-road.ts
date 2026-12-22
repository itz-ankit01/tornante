/**
 * A synthetic RoadPath for the kit's dev page, its unit tests and anyone who wants to try the
 * kit without the world: straights and bends given as a list of segments, with eased curvature
 * (so bends have transitions like a real alignment), an elevation profile and optional
 * superelevation (banking) in the bends. Implements the shared RoadPath contract only; it is not
 * the game's road.
 */
import type { RoadPath, RoadSample, Vec3 } from '../app/types';

export interface RoadSegment {
  /** metres along the centre line */
  length: number;
  /** signed radius, metres: positive turns left, negative right; omit for a straight */
  radius?: number;
  /** metres of curvature transition at each end of a bend (default: a quarter of its length, at most 25) */
  ease?: number;
}

export interface SyntheticRoadOptions {
  segments: readonly RoadSegment[];
  /** centre-line elevation at a distance, metres (default: level) */
  elevation?: (distance: number) => number;
  /** half the paved width (default 3.2) */
  halfWidth?: number;
  /** bank the road in bends: radians of roll per unit curvature, clamped to ±maxBank (default 0 = flat) */
  bankGain?: number;
  maxBank?: number;
  /** start position and heading (radians, 0 = +X, positive = turned left) */
  origin?: { x: number; z: number; heading?: number };
  /** join the end to the start (the segments must already close up to within a metre) */
  closed?: boolean;
}

const STEP = 0.25;

const smooth = (t: number): number => {
  const c = t < 0 ? 0 : t > 1 ? 1 : t;
  return c * c * (3 - 2 * c);
};

export class SyntheticRoad implements RoadPath {
  readonly length: number;
  readonly closed: boolean;
  readonly halfWidth: number;
  private readonly n: number;
  private readonly xs: Float64Array;
  private readonly zs: Float64Array;
  private readonly heading: Float64Array;
  private readonly kappa: Float64Array;
  private readonly elevation: (d: number) => number;
  private readonly bankGain: number;
  private readonly maxBank: number;

  constructor(opts: SyntheticRoadOptions) {
    this.halfWidth = opts.halfWidth ?? 3.2;
    this.closed = opts.closed ?? false;
    this.elevation = opts.elevation ?? (() => 0);
    this.bankGain = opts.bankGain ?? 0;
    this.maxBank = opts.maxBank ?? (6 * Math.PI) / 180;
    let total = 0;
    for (const s of opts.segments) total += s.length;
    if (!(total > 0)) throw new Error('SyntheticRoad: no length');
    this.length = total;
    this.n = Math.round(total / STEP) + 1;
    const ds = total / (this.n - 1);
    this.xs = new Float64Array(this.n);
    this.zs = new Float64Array(this.n);
    this.heading = new Float64Array(this.n);
    this.kappa = new Float64Array(this.n);

    // curvature per sample from the segment list, eased at both ends of each bend
    const starts: number[] = [];
    let acc = 0;
    for (const s of opts.segments) { starts.push(acc); acc += s.length; }
    const curvatureAt = (d: number): number => {
      let k = 0;
      for (let i = 0; i < opts.segments.length; i++) {
        const seg = opts.segments[i]!;
        if (seg.radius === undefined) continue;
        const local = d - starts[i]!;
        if (local < 0 || local > seg.length) continue;
        const ease = Math.min(seg.ease ?? Math.min(25, seg.length / 4), seg.length / 2);
        const w = ease > 0 ? smooth(local / ease) * smooth((seg.length - local) / ease) : 1;
        k += w / seg.radius;
      }
      return k;
    };
    let x = opts.origin?.x ?? 0, z = opts.origin?.z ?? 0, psi = opts.origin?.heading ?? 0;
    for (let i = 0; i < this.n; i++) {
      const k = curvatureAt(i * ds);
      this.kappa[i] = k;
      this.xs[i] = x; this.zs[i] = z; this.heading[i] = psi;
      // midpoint step: +X forward, +Z right, heading grows turning left
      const kMid = curvatureAt((i + 0.5) * ds);
      const mid = psi + kMid * ds * 0.5;
      x += Math.cos(mid) * ds;
      z -= Math.sin(mid) * ds;
      psi += kMid * ds;
    }
    if (this.closed) {
      // spread the closing error along the loop so the seam is exact
      const ex = this.xs[this.n - 1]! - this.xs[0]!, ez = this.zs[this.n - 1]! - this.zs[0]!;
      if (Math.hypot(ex, ez) > 2) throw new Error(`SyntheticRoad: loop does not close (gap ${Math.hypot(ex, ez).toFixed(2)} m)`);
      for (let i = 0; i < this.n; i++) {
        const t = i / (this.n - 1);
        this.xs[i] = this.xs[i]! - ex * t;
        this.zs[i] = this.zs[i]! - ez * t;
      }
    }
  }

  private wrap(distance: number): number {
    if (!Number.isFinite(distance)) return 0;
    if (this.closed) {
      const d = distance % this.length;
      return d < 0 ? d + this.length : d;
    }
    return Math.min(Math.max(distance, 0), this.length);
  }

  sample(distance: number): RoadSample {
    const d = this.wrap(distance);
    const f = (d / this.length) * (this.n - 1);
    const i = Math.min(this.n - 2, Math.floor(f));
    const t = f - i;
    const x = this.xs[i]! + (this.xs[i + 1]! - this.xs[i]!) * t;
    const z = this.zs[i]! + (this.zs[i + 1]! - this.zs[i]!) * t;
    const psi = this.heading[i]! + (this.heading[i + 1]! - this.heading[i]!) * t;
    const k = this.kappa[i]! + (this.kappa[i + 1]! - this.kappa[i]!) * t;
    const y = this.elevation(d);
    const e = 0.5;
    const grade = (this.elevation(Math.min(this.length, d + e)) - this.elevation(Math.max(0, d - e))) / (Math.min(this.length, d + e) - Math.max(0, d - e));
    const inv = 1 / Math.hypot(1, grade);
    const tx = Math.cos(psi) * inv, ty = grade * inv, tz = -Math.sin(psi) * inv;
    // horizontal right = T × Y
    const h = Math.hypot(tx, tz) || 1;
    let rx = -tz / h, ry = 0, rz = tx / h;
    // level up = right × T
    let ux = ry * tz - rz * ty, uy = rz * tx - rx * tz, uz = rx * ty - ry * tx;
    // superelevation: a left bend (k > 0) lifts the right edge
    const bank = Math.max(-this.maxBank, Math.min(this.maxBank, k * this.bankGain));
    if (bank !== 0) {
      const c = Math.cos(bank), s = Math.sin(bank);
      const nrx = rx * c + ux * s, nry = ry * c + uy * s, nrz = rz * c + uz * s;
      const nux = ux * c - rx * s, nuy = uy * c - ry * s, nuz = uz * c - rz * s;
      rx = nrx; ry = nry; rz = nrz; ux = nux; uy = nuy; uz = nuz;
    }
    return {
      position: { x, y, z },
      tangent: { x: tx, y: ty, z: tz },
      up: { x: ux, y: uy, z: uz },
      right: { x: rx, y: ry, z: rz },
      distance: d,
      curvature: k,
      halfWidth: this.halfWidth,
    };
  }

  closest(point: Vec3, hintDistance?: number): { distance: number; lateral: number } {
    const ds = this.length / (this.n - 1);
    let lo = 0, hi = this.n - 1;
    if (hintDistance !== undefined && Number.isFinite(hintDistance) && !this.closed) {
      const c = Math.round(this.wrap(hintDistance) / ds);
      lo = Math.max(0, c - 240);
      hi = Math.min(this.n - 1, c + 240);
    }
    let best = lo, bestD2 = Infinity;
    // coarse pass every 8 samples (2 m), then refine around the winner
    for (let i = lo; i <= hi; i += 8) {
      const dx = this.xs[i]! - point.x, dz = this.zs[i]! - point.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; best = i; }
    }
    const a = Math.max(0, best - 8), b = Math.min(this.n - 1, best + 8);
    for (let i = a; i <= b; i++) {
      const dx = this.xs[i]! - point.x, dz = this.zs[i]! - point.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; best = i; }
    }
    // project onto the neighbouring chords
    let bestS = best * ds, refine = Infinity;
    for (const i0 of [best - 1, best]) {
      const i1 = i0 + 1;
      if (i0 < 0 || i1 > this.n - 1) continue;
      const ax = this.xs[i0]!, az = this.zs[i0]!;
      const ex = this.xs[i1]! - ax, ez = this.zs[i1]! - az;
      const ee = ex * ex + ez * ez || 1;
      const f = Math.min(1, Math.max(0, ((point.x - ax) * ex + (point.z - az) * ez) / ee));
      const qx = ax + ex * f - point.x, qz = az + ez * f - point.z;
      const d2 = qx * qx + qz * qz;
      if (d2 < refine) { refine = d2; bestS = (i0 + f) * ds; }
    }
    const s = this.sample(bestS);
    const h = Math.hypot(s.right.x, s.right.z) || 1;
    const lateral = ((point.x - s.position.x) * s.right.x + (point.z - s.position.z) * s.right.z) / h;
    return { distance: s.distance, lateral };
  }
}

export function createSyntheticRoad(opts: SyntheticRoadOptions): SyntheticRoad {
  return new SyntheticRoad(opts);
}

/**
 * The dev page's road: about 1.2 km with a long S, a tight bend, a straight over a valley (for
 * the viaduct), a short tunnel and a climb, banked in the bends.
 */
export const DEV_ROAD_SEGMENTS: readonly RoadSegment[] = [
  { length: 70 },
  { length: 120, radius: 150 },   // gentle left
  { length: 30 },
  { length: 110, radius: -95 },   // right, with the left before it: a double bend
  { length: 60 },
  { length: 95, radius: 46, ease: 22 },  // tight left: chevrons
  { length: 45 },
  { length: 150 },                 // straight across the valley: the viaduct
  { length: 40 },
  { length: 120, radius: -120 },  // right
  { length: 50 },
  { length: 80 },                  // straight through the ridge: the tunnel
  { length: 40 },
  { length: 130, radius: 80 },    // left
  { length: 60 },
];

export const DEV_ROAD_FEATURES = {
  viaduct: { from: 545, to: 665 },
  tunnel: { from: 858, to: 928 },
} as const;

export function createDevRoad(): SyntheticRoad {
  return new SyntheticRoad({
    segments: DEV_ROAD_SEGMENTS,
    // a steady climb with a sag and a crest, about 3 % at its steepest
    elevation: (d) => 4 + d * 0.012 + 3.2 * Math.sin(d / 150) + 1.1 * Math.sin(d / 47 + 1.3),
    bankGain: 4.2,
    maxBank: (5 * Math.PI) / 180,
  });
}
