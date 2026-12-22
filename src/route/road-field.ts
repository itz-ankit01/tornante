/**
 * Where the road is, from anywhere: a spatial index over the centre line that answers "which
 * stretches of road pass near this point, and how far off am I from each?" (pure maths).
 *
 * A point between two legs of a hairpin is near two stretches at once, and the ground there has
 * to respect both road beds, so a query returns every stretch ("branch") within its radius: for
 * each, the nearest point of that stretch.
 */
import type { CatmullRomRoadPath } from '../world/road-path';
import { createRoadFrame } from '../world/road-path';

export interface Branch {
  /** arc length of the nearest point of this stretch, metres */
  distance: number;
  /** signed metres from the centre line, positive = right of travel */
  lateral: number;
  /** horizontal distance from the centre line, metres */
  gap: number;
  /** road elevation at that point */
  y: number;
}

/** Samples of the centre line are this far apart, metres. */
const STEP = 2;
/** Samples further apart than this along the road belong to different stretches. */
const BRANCH_GAP = 40;

export class RoadField {
  readonly road: CatmullRomRoadPath;
  readonly count: number;
  readonly step: number;
  /** per sample: position, unit horizontal tangent */
  readonly px: Float32Array;
  readonly py: Float32Array;
  readonly pz: Float32Array;
  readonly tx: Float32Array;
  readonly tz: Float32Array;
  readonly curvature: Float32Array;

  private readonly cell: number;
  private readonly minX: number;
  private readonly minZ: number;
  private readonly nx: number;
  private readonly nz: number;
  /** cell → [start, end) into `items` */
  private readonly cellStart: Uint32Array;
  private readonly items: Uint32Array;
  private readonly pool: Branch[] = [];
  private readonly found: Branch[] = [];
  private readonly candidates: number[] = [];

  constructor(road: CatmullRomRoadPath, cell = 32) {
    this.road = road;
    const n = Math.max(8, Math.round(road.length / STEP));
    this.count = n;
    this.step = road.length / n;
    this.px = new Float32Array(n);
    this.py = new Float32Array(n);
    this.pz = new Float32Array(n);
    this.tx = new Float32Array(n);
    this.tz = new Float32Array(n);
    this.curvature = new Float32Array(n);
    const f = createRoadFrame();
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      road.frameAt(i * this.step, f);
      this.px[i] = f.px; this.py[i] = f.py; this.pz[i] = f.pz;
      const h = Math.hypot(f.tx, f.tz) || 1;
      this.tx[i] = f.tx / h; this.tz[i] = f.tz / h;
      this.curvature[i] = f.curvature;
      minX = Math.min(minX, f.px); maxX = Math.max(maxX, f.px);
      minZ = Math.min(minZ, f.pz); maxZ = Math.max(maxZ, f.pz);
    }
    this.cell = cell;
    this.minX = minX - cell;
    this.minZ = minZ - cell;
    this.nx = Math.ceil((maxX - minX) / cell) + 3;
    this.nz = Math.ceil((maxZ - minZ) / cell) + 3;
    const counts = new Uint32Array(this.nx * this.nz + 1);
    const cellOf = (i: number): number => Math.floor((this.pz[i]! - this.minZ) / cell) * this.nx + Math.floor((this.px[i]! - this.minX) / cell);
    for (let i = 0; i < n; i++) counts[cellOf(i) + 1] = counts[cellOf(i) + 1]! + 1;
    for (let c = 0; c < this.nx * this.nz; c++) counts[c + 1] = counts[c + 1]! + counts[c]!;
    this.cellStart = counts;
    this.items = new Uint32Array(n);
    const fill = new Uint32Array(this.nx * this.nz);
    for (let i = 0; i < n; i++) {
      const c = cellOf(i);
      this.items[counts[c]! + fill[c]!] = i;
      fill[c] = fill[c]! + 1;
    }
  }

  /** The bounding box of the centre line. */
  get bounds(): { minX: number; maxX: number; minZ: number; maxZ: number } {
    return { minX: this.minX + this.cell, maxX: this.minX + (this.nx - 2) * this.cell, minZ: this.minZ + this.cell, maxZ: this.minZ + (this.nz - 2) * this.cell };
  }

  /**
   * Every stretch of road within `radius` metres of a point, nearest first. The returned array
   * and its entries are reused by the next call.
   */
  query(x: number, z: number, radius: number): readonly Branch[] {
    const { cell, nx, nz, candidates, found } = this;
    found.length = 0;
    candidates.length = 0;
    const i0 = Math.max(0, Math.floor((x - radius - this.minX) / cell)), i1 = Math.min(nx - 1, Math.floor((x + radius - this.minX) / cell));
    const k0 = Math.max(0, Math.floor((z - radius - this.minZ) / cell)), k1 = Math.min(nz - 1, Math.floor((z + radius - this.minZ) / cell));
    if (i1 < i0 || k1 < k0) return found;
    // a sample counts when it is within the radius plus half a step (its chord may come closer)
    const reach = radius + this.step;
    const r2 = reach * reach;
    for (let k = k0; k <= k1; k++) {
      for (let i = i0; i <= i1; i++) {
        const c = k * nx + i;
        for (let j = this.cellStart[c]!; j < this.cellStart[c + 1]!; j++) {
          const s = this.items[j]!;
          const dx = this.px[s]! - x, dz = this.pz[s]! - z;
          if (dx * dx + dz * dz <= r2) candidates.push(s);
        }
      }
    }
    if (candidates.length === 0) return found;
    candidates.sort((a, b) => a - b);
    const n = this.count;
    const gapSamples = BRANCH_GAP / this.step;
    // runs of neighbouring samples are stretches; a run touching the end joins one touching the start
    let runStart = 0;
    const runs: [number, number][] = [];
    for (let j = 1; j <= candidates.length; j++) {
      if (j === candidates.length || candidates[j]! - candidates[j - 1]! > gapSamples) {
        runs.push([runStart, j - 1]);
        runStart = j;
      }
    }
    const wraps = runs.length > 1 && this.road.closed && candidates[0]! + n - candidates[candidates.length - 1]! <= gapSamples;
    let used = 0;
    for (let r = 0; r < runs.length; r++) {
      if (wraps && r === runs.length - 1) continue; // handled with the first run
      let best = -1, bestD2 = Infinity;
      const scan = (a: number, b: number): void => {
        for (let j = a; j <= b; j++) {
          const s = candidates[j]!;
          const dx = this.px[s]! - x, dz = this.pz[s]! - z;
          const d2 = dx * dx + dz * dz;
          if (d2 < bestD2) { bestD2 = d2; best = s; }
        }
      };
      scan(runs[r]![0], runs[r]![1]);
      if (wraps && r === 0) scan(runs[runs.length - 1]![0], runs[runs.length - 1]![1]);
      if (best < 0) continue;
      const b = (this.pool[used] ??= { distance: 0, lateral: 0, gap: 0, y: 0 });
      this.refine(best, x, z, b);
      if (b.gap <= radius) {
        used++;
        found.push(b);
      }
    }
    if (found.length > 1) found.sort((a, b) => a.gap - b.gap);
    return found;
  }

  /** The nearest stretch within `radius`, or null. */
  nearest(x: number, z: number, radius: number): Branch | null {
    return this.query(x, z, radius)[0] ?? null;
  }

  /** Nearest point on the two chords either side of sample `s`. */
  private refine(s: number, x: number, z: number, out: Branch): void {
    const n = this.count;
    const closed = this.road.closed;
    let bestD2 = Infinity;
    for (let side = -1; side <= 0; side++) {
      let a = s + side, b = a + 1;
      if (closed) { a = (a + n) % n; b = b % n; } else if (a < 0 || b >= n) continue;
      const ax = this.px[a]!, az = this.pz[a]!, bx = this.px[b]!, bz = this.pz[b]!;
      const ex = bx - ax, ez = bz - az;
      const ee = ex * ex + ez * ez;
      let f = ee > 0 ? ((x - ax) * ex + (z - az) * ez) / ee : 0;
      f = f < 0 ? 0 : f > 1 ? 1 : f;
      const qx = ax + ex * f, qz = az + ez * f;
      const d2 = (x - qx) * (x - qx) + (z - qz) * (z - qz);
      if (d2 < bestD2) {
        bestD2 = d2;
        let d = (a + f) * this.step;
        if (closed && d >= this.road.length) d -= this.road.length;
        out.distance = d;
        // right of travel = (−tz, tx): sign of the offset along it
        const tx = this.tx[a]! + (this.tx[b]! - this.tx[a]!) * f, tz = this.tz[a]! + (this.tz[b]! - this.tz[a]!) * f;
        const side2 = (x - qx) * -tz + (z - qz) * tx;
        out.gap = Math.sqrt(d2);
        out.lateral = side2 >= 0 ? out.gap : -out.gap;
        out.y = this.py[a]! + (this.py[b]! - this.py[a]!) * f;
      }
    }
  }

  /** Road elevation at an arc length (linear between samples: enough for shaping the ground). */
  elevation(distance: number): number {
    const n = this.count;
    let u = distance / this.step;
    if (this.road.closed) u = ((u % n) + n) % n;
    else u = Math.min(n - 1, Math.max(0, u));
    const a = Math.floor(u), b = this.road.closed ? (a + 1) % n : Math.min(n - 1, a + 1);
    return this.py[a]! + (this.py[b]! - this.py[a]!) * (u - a);
  }

  /**
   * True when another stretch of road passes within `radius` of the road at `distance`
   * (a hairpin's other leg): there the ground cannot be worked out from this stretch alone.
   */
  hasNeighbour(distance: number, radius: number): boolean {
    const f = this.road.frameAt(distance, this.frame);
    const found = this.query(f.px, f.pz, radius);
    return found.length > 1;
  }

  private readonly frame = createRoadFrame();
}
