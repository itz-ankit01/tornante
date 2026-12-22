/**
 * Terrain model (pure): the world bounds, a road distance field on a regular grid, a smooth base
 * elevation field and the height function with the road carved in.
 *
 * Cross profile, by distance d from the road centre line (hw = paved half width, sh = shoulder):
 *   d < hw            : asphalt (the road mesh); the terrain stays hidden below it
 *   hw .. hw+sh       : shoulder, falling gently from the road edge
 *   hw+sh .. +ditch   : a shallow swale
 *   beyond            : a bank blending into the natural forest floor (base elevation + hills)
 * The same function feeds the road-following corridor mesh, the far terrain grid, the colliders
 * and tree placement, so everything sits on one surface.
 */
import type { SceneData } from '../app/types';
import type { CatmullRomRoadPath } from './road-path';
import { clamp, fbm2, gradientNoise2, lerp, smoothstep } from './noise';

export interface Bounds { minX: number; minZ: number; maxX: number; maxZ: number }

/** Distance from the road centre line to the outer edge of the road-following corridor mesh. */
export const CORRIDOR_WIDTH = 40;
/** The far grid is pushed this far below the corridor mesh where the corridor covers it. */
export const FAR_GRID_SINK = 2.5;

export interface TerrainOptions {
  /** extra metres around the road's bounding box */
  margin?: number;
  /** spacing of the distance field and far terrain grid, metres */
  cell?: number;
}

/**
 * Road distance field on a grid: per node the horizontal distance to the centre line, the road
 * elevation and arc length at the closest point, and the signed lateral offset (+ = right).
 */
export class RoadDistanceField {
  readonly nx: number;
  readonly nz: number;
  readonly distance: Float32Array;
  readonly roadY: Float32Array;
  readonly along: Float32Array;
  readonly lateral: Float32Array;

  constructor(readonly bounds: Bounds, readonly cell: number, road: CatmullRomRoadPath, readonly radius: number) {
    this.nx = Math.floor((bounds.maxX - bounds.minX) / cell) + 1;
    this.nz = Math.floor((bounds.maxZ - bounds.minZ) / cell) + 1;
    const n = this.nx * this.nz;
    this.distance = new Float32Array(n).fill(Infinity);
    this.roadY = new Float32Array(n);
    this.along = new Float32Array(n);
    this.lateral = new Float32Array(n);

    // stamp each centre-line segment into the nodes within `radius`
    const xs: number[] = [], ys: number[] = [], zs: number[] = [], ss: number[] = [], rxs: number[] = [], rzs: number[] = [];
    road.forEachPoint(1.5, (f) => { xs.push(f.px); ys.push(f.py); zs.push(f.pz); ss.push(f.distance); rxs.push(f.rx); rzs.push(f.rz); });
    const count = xs.length;
    const segments = road.closed ? count : count - 1;
    for (let i = 0; i < segments; i++) {
      const j = (i + 1) % count;
      const ax = xs[i]!, az = zs[i]!, bx = xs[j]!, bz = zs[j]!;
      const ex = bx - ax, ez = bz - az, ee = ex * ex + ez * ez || 1;
      const sa = ss[i]!;
      let sb = ss[j]!;
      if (sb < sa) sb += road.length;
      const i0 = Math.max(0, Math.floor((Math.min(ax, bx) - radius - bounds.minX) / cell));
      const i1 = Math.min(this.nx - 1, Math.ceil((Math.max(ax, bx) + radius - bounds.minX) / cell));
      const k0 = Math.max(0, Math.floor((Math.min(az, bz) - radius - bounds.minZ) / cell));
      const k1 = Math.min(this.nz - 1, Math.ceil((Math.max(az, bz) + radius - bounds.minZ) / cell));
      for (let k = k0; k <= k1; k++) {
        const pz = bounds.minZ + k * cell;
        for (let ii = i0; ii <= i1; ii++) {
          const px = bounds.minX + ii * cell;
          const f = clamp(((px - ax) * ex + (pz - az) * ez) / ee, 0, 1);
          const qx = ax + ex * f, qz = az + ez * f;
          const d = Math.hypot(px - qx, pz - qz);
          const idx = k * this.nx + ii;
          if (d < this.distance[idx]!) {
            this.distance[idx] = d;
            this.roadY[idx] = lerp(ys[i]!, ys[j]!, f);
            this.along[idx] = (sa + (sb - sa) * f) % road.length;
            const rx = lerp(rxs[i]!, rxs[j]!, f), rz = lerp(rzs[i]!, rzs[j]!, f);
            this.lateral[idx] = (px - qx) * rx + (pz - qz) * rz >= 0 ? d : -d;
          }
        }
      }
    }
  }

  /** Bilinear distance (clamped at `radius` where unknown). */
  distanceAt(x: number, z: number): number {
    return this.bilinear(this.distance, x, z, this.radius);
  }

  roadYAt(x: number, z: number): number {
    return this.bilinear(this.roadY, x, z, 0);
  }

  private bilinear(field: Float32Array, x: number, z: number, fallback: number): number {
    const fx = clamp((x - this.bounds.minX) / this.cell, 0, this.nx - 1.0001);
    const fz = clamp((z - this.bounds.minZ) / this.cell, 0, this.nz - 1.0001);
    const i = Math.floor(fx), k = Math.floor(fz);
    const tx = fx - i, tz = fz - k;
    const at = (a: number, b: number): number => {
      const v = field[b * this.nx + a]!;
      return Number.isFinite(v) ? v : fallback;
    };
    const v00 = at(i, k), v10 = at(i + 1, k), v01 = at(i, k + 1), v11 = at(i + 1, k + 1);
    return lerp(lerp(v00, v10, tx), lerp(v01, v11, tx), tz);
  }
}

/**
 * Smooth base elevation: road elevations near the road, harmonically interpolated (Jacobi
 * relaxation on a coarse grid) everywhere else, so the forest floor follows the road's grade
 * without seams where the nearest road section changes.
 */
class BaseElevation {
  readonly nx: number;
  readonly nz: number;
  readonly values: Float32Array;

  constructor(readonly bounds: Bounds, readonly cell: number, df: RoadDistanceField) {
    this.nx = Math.floor((bounds.maxX - bounds.minX) / cell) + 1;
    this.nz = Math.floor((bounds.maxZ - bounds.minZ) / cell) + 1;
    const n = this.nx * this.nz;
    this.values = new Float32Array(n);
    const fixed = new Uint8Array(n);
    let mean = 0, meanCount = 0;
    for (let k = 0; k < this.nz; k++) {
      for (let i = 0; i < this.nx; i++) {
        const x = bounds.minX + i * cell, z = bounds.minZ + k * cell;
        if (df.distanceAt(x, z) < cell * 1.5) {
          const idx = k * this.nx + i;
          this.values[idx] = df.roadYAt(x, z);
          fixed[idx] = 1;
          mean += this.values[idx]!;
          meanCount++;
        }
      }
    }
    mean = meanCount ? mean / meanCount : 0;
    for (let i = 0; i < n; i++) if (!fixed[i]) this.values[i] = mean;
    const tmp = new Float32Array(n);
    for (let it = 0; it < 400; it++) {
      for (let k = 0; k < this.nz; k++) {
        for (let i = 0; i < this.nx; i++) {
          const idx = k * this.nx + i;
          if (fixed[idx]) { tmp[idx] = this.values[idx]!; continue; }
          let s = 0, c = 0;
          if (i > 0) { s += this.values[idx - 1]!; c++; }
          if (i < this.nx - 1) { s += this.values[idx + 1]!; c++; }
          if (k > 0) { s += this.values[idx - this.nx]!; c++; }
          if (k < this.nz - 1) { s += this.values[idx + this.nx]!; c++; }
          tmp[idx] = s / c;
        }
      }
      this.values.set(tmp);
    }
  }

  at(x: number, z: number): number {
    const fx = clamp((x - this.bounds.minX) / this.cell, 0, this.nx - 1.0001);
    const fz = clamp((z - this.bounds.minZ) / this.cell, 0, this.nz - 1.0001);
    const i = Math.floor(fx), k = Math.floor(fz);
    const tx = fx - i, tz = fz - k;
    const v = this.values;
    const a = v[k * this.nx + i]!, b = v[k * this.nx + i + 1]!, c = v[(k + 1) * this.nx + i]!, d = v[(k + 1) * this.nx + i + 1]!;
    return lerp(lerp(a, b, tx), lerp(c, d, tx), tz);
  }
}

export class TerrainModel {
  readonly bounds: Bounds;
  readonly cell: number;
  readonly df: RoadDistanceField;
  readonly halfWidth: number;
  readonly shoulderWidth: number;
  /** distance from the centre line where the shoulder ends and the swale starts */
  readonly shoulderEdge: number;
  private readonly base: BaseElevation;
  private readonly seed: number;

  constructor(readonly road: CatmullRomRoadPath, scene: SceneData, opts: TerrainOptions = {}) {
    const margin = opts.margin ?? 240;
    this.cell = opts.cell ?? 4;
    this.halfWidth = road.halfWidth;
    this.shoulderWidth = scene.road.shoulderWidth;
    this.shoulderEdge = this.halfWidth + this.shoulderWidth;
    this.seed = scene.forest.seed;
    let minX = Infinity, minZ = Infinity, maxX = -Infinity, maxZ = -Infinity;
    road.forEachPoint(5, (f) => {
      minX = Math.min(minX, f.px); maxX = Math.max(maxX, f.px);
      minZ = Math.min(minZ, f.pz); maxZ = Math.max(maxZ, f.pz);
    });
    const snap = (v: number, up: boolean): number => (up ? Math.ceil(v / this.cell) : Math.floor(v / this.cell)) * this.cell;
    this.bounds = { minX: snap(minX - margin, false), minZ: snap(minZ - margin, false), maxX: snap(maxX + margin, true), maxZ: snap(maxZ + margin, true) };
    // radius covers the whole forest band so far-from-road densities and hills are meaningful
    this.df = new RoadDistanceField(this.bounds, this.cell, road, 150);
    this.base = new BaseElevation(this.bounds, 16, this.df);
  }

  /** Natural forest-floor elevation away from the road (base field + hills + micro relief). */
  naturalHeight(x: number, z: number, d: number): number {
    const hills = fbm2(x / 170, z / 170, this.seed, 3) * 4.2 * smoothstep(8, 70, d);
    const swell = gradientNoise2(x / 41, z / 41, this.seed + 7) * 0.9 * smoothstep(6, 30, d);
    const micro = gradientNoise2(x / 6.5, z / 6.5, this.seed + 11) * 0.12 + gradientNoise2(x / 2.1, z / 2.1, this.seed + 13) * 0.04;
    return this.base.at(x, z) + hills + swell + micro * smoothstep(this.shoulderEdge, this.shoulderEdge + 2, d);
  }

  /**
   * Height of the ground at (x, z), `d` metres from the centre line whose closest point is at
   * elevation `roadY`. Under the asphalt (d < halfWidth) it returns a level safely below the road
   * surface, since the road mesh covers it.
   */
  profileHeight(x: number, z: number, d: number, roadY: number): number {
    const hw = this.halfWidth;
    const edge = this.shoulderEdge;
    if (d < hw) return roadY - 0.4;
    // shoulder: from 4 cm below the road edge (crown) falling ~6 cm across, then a swale
    const crownDrop = 0.065;
    const shoulder = roadY - crownDrop - 0.05 * (d - hw) / this.shoulderWidth;
    const swaleW = 1.6 + 0.8 * (gradientNoise2(x / 23, z / 23, this.seed + 3) * 0.5 + 0.5);
    const swaleDepth = 0.16 + 0.08 * gradientNoise2(x / 17, z / 17, this.seed + 5);
    const t = clamp((d - edge) / swaleW, 0, 1);
    const swale = d <= edge ? shoulder : roadY - crownDrop - 0.05 - swaleDepth * Math.sin(t * Math.PI) * (t < 1 ? 1 : 0);
    // bank: blend to the natural floor beyond the swale
    const bankStart = edge + swaleW * 0.5;
    const bankWidth = 9 + 6 * (gradientNoise2(x / 37, z / 37, this.seed + 9) * 0.5 + 0.5);
    const w = smoothstep(bankStart, bankStart + bankWidth, d);
    const near = d <= edge ? shoulder : swale;
    return lerp(near, this.naturalHeight(x, z, d), w);
  }

  /** Ground height anywhere, from the distance field. */
  heightAt(x: number, z: number): number {
    const d = this.df.distanceAt(x, z);
    return this.profileHeight(x, z, d, this.df.roadYAt(x, z));
  }

  /**
   * Far-grid node height: the true ground beyond the corridor mesh; a few centimetres under it
   * where the two overlap (so the finer corridor mesh wins the depth test); sunk well below it
   * deep inside the corridor (hidden, and no double contact for the physics).
   */
  farGridHeight(i: number, k: number): number {
    const x = this.bounds.minX + i * this.cell, z = this.bounds.minZ + k * this.cell;
    const idx = k * this.df.nx + i;
    const d = this.df.distance[idx]!;
    const dd = Number.isFinite(d) ? d : CORRIDOR_WIDTH + 30;
    const roadY = Number.isFinite(d) ? this.df.roadY[idx]! : this.base.at(x, z);
    const h = this.profileHeight(x, z, dd, roadY);
    if (dd < CORRIDOR_WIDTH - 10) return h - FAR_GRID_SINK;
    return h - 0.06 * (1 - smoothstep(CORRIDOR_WIDTH + 1, CORRIDOR_WIDTH + 4, dd));
  }

  /** True when a far-grid cell lies entirely under the corridor mesh (not drawn). */
  farCellHidden(i: number, k: number): boolean {
    const nx = this.df.nx;
    const lim = CORRIDOR_WIDTH - 10;
    const d = this.df.distance;
    return d[k * nx + i]! < lim && d[k * nx + i + 1]! < lim && d[(k + 1) * nx + i]! < lim && d[(k + 1) * nx + i + 1]! < lim;
  }
}

/**
 * Heights for a Rapier heightfield covering the far grid: (nz) rows along +Z by (nx) columns
 * along +X, column-major, centred on `center` with `scale` = grid extent. Rapier's matrix has
 * (nrows + 1) × (ncols + 1) entries for nrows × ncols cells.
 */
export function heightfieldData(terrain: TerrainModel): { nrows: number; ncols: number; heights: Float32Array; scale: { x: number; y: number; z: number }; center: { x: number; y: number; z: number } } {
  const { nx, nz } = terrain.df;
  const heights = new Float32Array(nx * nz);
  for (let i = 0; i < nx; i++) {
    for (let k = 0; k < nz; k++) heights[i * nz + k] = terrain.farGridHeight(i, k);
  }
  const sx = (nx - 1) * terrain.cell, sz = (nz - 1) * terrain.cell;
  return {
    nrows: nz - 1,
    ncols: nx - 1,
    heights,
    scale: { x: sx, y: 1, z: sz },
    center: { x: terrain.bounds.minX + sx / 2, y: 0, z: terrain.bounds.minZ + sz / 2 },
  };
}
