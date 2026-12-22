/**
 * RoadPath: the single owner of road geometry (spec: World / RoadPath).
 *
 * A centripetal Catmull–Rom spline (alpha = 0.5) through SceneData control points, with an
 * arc-length table so callers address the road by distance in metres. Pure maths: no three.js,
 * so it runs in Node unit tests and in the physics/autopilot hot path without allocations beyond
 * the returned objects.
 */
import type { RoadPath, RoadSample, SceneData, Vec3 } from '../app/types';

/** Arc-length table resolution (metres between table entries). */
const TABLE_STEP = 0.25;
/** Half window (metres) searched around `hintDistance` in `closest()`. */
const HINT_WINDOW = 40;
/** A windowed result farther than this from the road triggers a full search (stale hint). */
const HINT_TRUST = 25;

export interface RoadPathSpec {
  readonly controlPoints: readonly (readonly [number, number, number])[];
  readonly closed: boolean;
  /** half of the paved width, metres (two lanes: one lane width) */
  readonly halfWidth: number;
}

/** Mutable sample used by allocation-free queries. */
export interface RoadFrame {
  px: number; py: number; pz: number;
  tx: number; ty: number; tz: number;
  rx: number; rz: number;
  ux: number; uy: number; uz: number;
  /** signed horizontal curvature, 1/m, positive = turning left */
  curvature: number;
  distance: number;
}

export const createRoadFrame = (): RoadFrame => ({ px: 0, py: 0, pz: 0, tx: 1, ty: 0, tz: 0, rx: 0, rz: 1, ux: 0, uy: 1, uz: 0, curvature: 0, distance: 0 });

/**
 * Centripetal Catmull–Rom road. Implements the shared `RoadPath` contract and adds
 * allocation-free helpers used by the world builders.
 */
export class CatmullRomRoadPath implements RoadPath {
  readonly length: number;
  readonly closed: boolean;
  readonly halfWidth: number;
  readonly segmentCount: number;

  /** per segment: ax ay az bx by bz cx cy cz dx dy dz, P(u) = a u³ + b u² + c u + d */
  private readonly coef: Float64Array;
  /** arc-length table: global spline parameter, cumulative length, position */
  private readonly tableT: Float64Array;
  private readonly tableS: Float64Array;
  private readonly tableX: Float64Array;
  private readonly tableY: Float64Array;
  private readonly tableZ: Float64Array;
  private readonly frame = createRoadFrame();

  constructor(spec: RoadPathSpec) {
    const pts = spec.controlPoints;
    const minPoints = spec.closed ? 3 : 2;
    if (pts.length < minPoints) throw new Error(`RoadPath: need at least ${minPoints} control points, got ${pts.length}`);
    if (!(spec.halfWidth > 0)) throw new Error('RoadPath: halfWidth must be positive');
    for (const p of pts) {
      if (p.length !== 3 || !p.every(Number.isFinite)) throw new Error('RoadPath: control points must be finite [x, y, z]');
    }
    this.closed = spec.closed;
    this.halfWidth = spec.halfWidth;

    const n = pts.length;
    this.segmentCount = spec.closed ? n : n - 1;
    this.coef = new Float64Array(this.segmentCount * 12);

    const point = (i: number): readonly [number, number, number] => {
      if (spec.closed) return pts[((i % n) + n) % n]!;
      if (i < 0) {
        // reflect the first point: P(-1) = 2 P0 - P1
        const a = pts[0]!, b = pts[1]!;
        return [2 * a[0] - b[0], 2 * a[1] - b[1], 2 * a[2] - b[2]];
      }
      if (i >= n) {
        const a = pts[n - 1]!, b = pts[n - 2]!;
        return [2 * a[0] - b[0], 2 * a[1] - b[1], 2 * a[2] - b[2]];
      }
      return pts[i]!;
    };

    for (let s = 0; s < this.segmentCount; s++) {
      const p0 = point(s - 1), p1 = point(s), p2 = point(s + 1), p3 = point(s + 2);
      // centripetal knot spacing: |Pi+1 - Pi|^0.5, guarded for coincident points
      let dt0 = Math.pow(dist2(p0, p1), 0.25);
      let dt1 = Math.pow(dist2(p1, p2), 0.25);
      let dt2 = Math.pow(dist2(p2, p3), 0.25);
      if (dt1 < 1e-4) dt1 = 1.0;
      if (dt0 < 1e-4) dt0 = dt1;
      if (dt2 < 1e-4) dt2 = dt1;
      for (let k = 0; k < 3; k++) {
        const x0 = p0[k]!, x1 = p1[k]!, x2 = p2[k]!, x3 = p3[k]!;
        // tangents of the non-uniform Catmull–Rom, scaled to the [0, 1] segment parameter
        let t1 = (x1 - x0) / dt0 - (x2 - x0) / (dt0 + dt1) + (x2 - x1) / dt1;
        let t2 = (x2 - x1) / dt1 - (x3 - x1) / (dt1 + dt2) + (x3 - x2) / dt2;
        t1 *= dt1;
        t2 *= dt1;
        const o = s * 12;
        this.coef[o + k] = 2 * x1 - 2 * x2 + t1 + t2; // a
        this.coef[o + 3 + k] = -3 * x1 + 3 * x2 - 2 * t1 - t2; // b
        this.coef[o + 6 + k] = t1; // c
        this.coef[o + 9 + k] = x1; // d
      }
    }

    // arc-length table by fine chord summation
    const steps: number[] = [];
    let total = 0;
    for (let s = 0; s < this.segmentCount; s++) {
      const a = point(s), b = point(s + 1);
      const m = Math.max(8, Math.ceil(Math.sqrt(dist2(a, b)) * 1.15 / TABLE_STEP));
      steps.push(m);
      total += m;
    }
    const count = total + 1;
    this.tableT = new Float64Array(count);
    this.tableS = new Float64Array(count);
    this.tableX = new Float64Array(count);
    this.tableY = new Float64Array(count);
    this.tableZ = new Float64Array(count);
    let idx = 0;
    let acc = 0;
    let lx = 0, ly = 0, lz = 0;
    const tmp = { x: 0, y: 0, z: 0 };
    for (let s = 0; s < this.segmentCount; s++) {
      const m = steps[s]!;
      for (let j = 0; j < m; j++) {
        const t = s + j / m;
        this.position(t, tmp);
        if (idx > 0) acc += Math.hypot(tmp.x - lx, tmp.y - ly, tmp.z - lz);
        this.tableT[idx] = t;
        this.tableS[idx] = acc;
        this.tableX[idx] = tmp.x; this.tableY[idx] = tmp.y; this.tableZ[idx] = tmp.z;
        lx = tmp.x; ly = tmp.y; lz = tmp.z;
        idx++;
      }
    }
    this.position(this.segmentCount, tmp);
    acc += Math.hypot(tmp.x - lx, tmp.y - ly, tmp.z - lz);
    this.tableT[idx] = this.segmentCount;
    this.tableS[idx] = acc;
    this.tableX[idx] = tmp.x; this.tableY[idx] = tmp.y; this.tableZ[idx] = tmp.z;
    this.length = acc;
  }

  /** Wraps (closed) or clamps (open) a distance into [0, length]. */
  wrap(distance: number): number {
    if (!Number.isFinite(distance)) return 0;
    if (this.closed) {
      const d = distance % this.length;
      return d < 0 ? d + this.length : d;
    }
    return Math.min(Math.max(distance, 0), this.length);
  }

  sample(distance: number): RoadSample {
    const f = this.frameAt(distance, this.frame);
    return {
      position: { x: f.px, y: f.py, z: f.pz },
      tangent: { x: f.tx, y: f.ty, z: f.tz },
      up: { x: f.ux, y: f.uy, z: f.uz },
      right: { x: f.rx, y: 0, z: f.rz },
      distance: f.distance,
      curvature: f.curvature,
      halfWidth: this.halfWidth,
    };
  }

  /** Allocation-free sample into `out`. */
  frameAt(distance: number, out: RoadFrame): RoadFrame {
    const d = this.wrap(distance);
    const t = this.paramAt(d);
    let seg = Math.floor(t);
    if (seg >= this.segmentCount) seg = this.segmentCount - 1;
    if (seg < 0) seg = 0;
    const u = t - seg;
    const o = seg * 12;
    const c = this.coef;
    const u2 = u * u, u3 = u2 * u;
    out.px = c[o]! * u3 + c[o + 3]! * u2 + c[o + 6]! * u + c[o + 9]!;
    out.py = c[o + 1]! * u3 + c[o + 4]! * u2 + c[o + 7]! * u + c[o + 10]!;
    out.pz = c[o + 2]! * u3 + c[o + 5]! * u2 + c[o + 8]! * u + c[o + 11]!;
    const dx = 3 * c[o]! * u2 + 2 * c[o + 3]! * u + c[o + 6]!;
    const dy = 3 * c[o + 1]! * u2 + 2 * c[o + 4]! * u + c[o + 7]!;
    const dz = 3 * c[o + 2]! * u2 + 2 * c[o + 5]! * u + c[o + 8]!;
    const ddx = 6 * c[o]! * u + 2 * c[o + 3]!;
    const ddz = 6 * c[o + 2]! * u + 2 * c[o + 5]!;
    const len = Math.hypot(dx, dy, dz) || 1;
    out.tx = dx / len; out.ty = dy / len; out.tz = dz / len;
    // horizontal right = T × Y (car frame: +X forward, +Z right)
    const h = Math.hypot(out.tx, out.tz) || 1;
    out.rx = -out.tz / h; out.rz = out.tx / h;
    // up = right × T
    out.ux = -out.rz * out.ty;
    out.uy = out.rz * out.tx - out.rx * out.tz;
    out.uz = out.rx * out.ty;
    // signed curvature of the horizontal projection, positive = turning left (toward -right)
    const hd2 = dx * dx + dz * dz;
    out.curvature = hd2 > 1e-12 ? (dz * ddx - dx * ddz) / Math.pow(hd2, 1.5) : 0;
    out.distance = d;
    return out;
  }

  closest(point: Vec3, hintDistance?: number): { distance: number; lateral: number } {
    const n = this.tableS.length;
    let best = -1;
    let bestD2 = Infinity;
    if (hintDistance !== undefined && Number.isFinite(hintDistance) && 2 * HINT_WINDOW < this.length) {
      // walk the table from (hint - window) for 2 * window metres, wrapping on closed roads
      const h = this.wrap(hintDistance);
      const start = this.closed ? this.wrap(h - HINT_WINDOW) : Math.max(0, h - HINT_WINDOW);
      const span = this.closed ? 2 * HINT_WINDOW : Math.min(this.length, h + HINT_WINDOW) - start;
      let i = this.indexAt(start);
      let walked = 0;
      for (let guard = 0; guard < n; guard++) {
        const ddx = this.tableX[i]! - point.x, ddz = this.tableZ[i]! - point.z;
        const d2 = ddx * ddx + ddz * ddz;
        if (d2 < bestD2) { bestD2 = d2; best = i; }
        if (walked > span + 2 * TABLE_STEP) break;
        let next = i + 1;
        if (next >= n) {
          if (!this.closed) break;
          next = 1; // entry n-1 duplicates entry 0 on closed roads
          walked += this.tableS[1]! - this.tableS[0]!;
        } else {
          walked += this.tableS[next]! - this.tableS[i]!;
        }
        i = next;
      }
      if (bestD2 > HINT_TRUST * HINT_TRUST) { best = -1; bestD2 = Infinity; }
    }
    if (best < 0) {
      for (let i = 0; i < n; i++) {
        const ddx = this.tableX[i]! - point.x, ddz = this.tableZ[i]! - point.z;
        const d2 = ddx * ddx + ddz * ddz;
        if (d2 < bestD2) { bestD2 = d2; best = i; }
      }
    }
    // refine on the two neighbouring chords (XZ projection)
    let bestS = this.tableS[best]!;
    let refineD2 = Infinity;
    for (const [i0, i1] of [[best - 1, best], [best, best + 1]] as const) {
      const a = this.neighbour(i0), b = this.neighbour(i1);
      if (a < 0 || b < 0) continue;
      const ax = this.tableX[a]!, az = this.tableZ[a]!;
      const bx = this.tableX[b]!, bz = this.tableZ[b]!;
      const ex = bx - ax, ez = bz - az;
      const ee = ex * ex + ez * ez;
      let f = ee > 0 ? ((point.x - ax) * ex + (point.z - az) * ez) / ee : 0;
      f = Math.min(1, Math.max(0, f));
      const qx = ax + ex * f - point.x, qz = az + ez * f - point.z;
      const d2 = qx * qx + qz * qz;
      if (d2 < refineD2) {
        refineD2 = d2;
        let sa = this.tableS[a]!, sb = this.tableS[b]!;
        if (sb < sa) sb += this.length; // seam
        bestS = sa + (sb - sa) * f;
      }
    }
    const distance = this.wrap(bestS);
    const fr = this.frameAt(distance, this.frame);
    const lateral = (point.x - fr.px) * fr.rx + (point.z - fr.pz) * fr.rz;
    return { distance, lateral };
  }

  /** Road surface elevation (centre line) at a distance. */
  elevationAt(distance: number): number {
    return this.frameAt(distance, this.frame).py;
  }

  /**
   * Visits points spaced ~`spacing` metres along the centre line (inclusive of the end for open
   * roads; the seam is not duplicated for closed roads).
   */
  forEachPoint(spacing: number, visit: (frame: Readonly<RoadFrame>, index: number) => void): number {
    const count = this.closed ? Math.max(3, Math.round(this.length / spacing)) : Math.max(1, Math.round(this.length / spacing));
    const step = this.length / count;
    const f = createRoadFrame();
    const last = this.closed ? count - 1 : count;
    for (let i = 0; i <= last; i++) {
      this.frameAt(i * step, f);
      visit(f, i);
    }
    return last + 1;
  }

  private neighbour(i: number): number {
    const n = this.tableS.length;
    if (i >= 0 && i < n) return i;
    if (!this.closed) return -1;
    // the last table entry duplicates the first one on closed roads
    return i < 0 ? n - 2 : 1;
  }

  /** Table index with tableS[i] <= d < tableS[i+1]. */
  private indexAt(d: number): number {
    const s = this.tableS;
    let lo = 0, hi = s.length - 1;
    if (d <= 0) return 0;
    if (d >= s[hi]!) return hi - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (s[mid]! <= d) lo = mid; else hi = mid;
    }
    return lo;
  }

  private paramAt(d: number): number {
    const i = this.indexAt(d);
    const s0 = this.tableS[i]!, s1 = this.tableS[i + 1]!;
    const f = s1 > s0 ? (d - s0) / (s1 - s0) : 0;
    return this.tableT[i]! + f * (this.tableT[i + 1]! - this.tableT[i]!);
  }

  private position(t: number, out: { x: number; y: number; z: number }): void {
    let seg = Math.floor(t);
    if (seg >= this.segmentCount) seg = this.segmentCount - 1;
    if (seg < 0) seg = 0;
    const u = t - seg;
    const o = seg * 12;
    const c = this.coef;
    const u2 = u * u, u3 = u2 * u;
    out.x = c[o]! * u3 + c[o + 3]! * u2 + c[o + 6]! * u + c[o + 9]!;
    out.y = c[o + 1]! * u3 + c[o + 4]! * u2 + c[o + 7]! * u + c[o + 10]!;
    out.z = c[o + 2]! * u3 + c[o + 5]! * u2 + c[o + 8]! * u + c[o + 11]!;
  }
}

function dist2(a: readonly number[], b: readonly number[]): number {
  const x = a[0]! - b[0]!, y = a[1]! - b[1]!, z = a[2]! - b[2]!;
  return x * x + y * y + z * z;
}

/** RoadPath factory from SceneData: two lanes of `laneWidth`, so the paved half width is one lane. */
export function createRoadPath(road: SceneData['road']): CatmullRomRoadPath {
  return new CatmullRomRoadPath({ controlPoints: road.controlPoints, closed: road.closed, halfWidth: road.laneWidth });
}
