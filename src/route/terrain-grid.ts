/**
 * The terrain away from the road as nested regular grids (pure typed arrays, no three.js): a fine
 * grid over the lake and the country the road runs through, and coarser ones out to the peaks.
 *
 * Where two levels meet nothing may show: the outer band of a finer level is drawn onto the
 * surface of the coarser one (so its edge lies exactly on it), and the coarser level is dropped
 * a little under the finer one's footprint and has no cells that the finer one covers entirely.
 * The road's own ribbon of ground (road-ribbon.ts) joins the finest grid by the same rule.
 */

export interface GridSpec {
  minX: number;
  minZ: number;
  /** metres per cell */
  cell: number;
  /** vertices along X and Z */
  nx: number;
  nz: number;
}

export interface Rect {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

const smooth01 = (t: number): number => {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return c * c * (3 - 2 * c);
};

/** Distance inside a rectangle to its nearest edge (negative outside). */
export const insideRect = (r: Rect, x: number, z: number): number => Math.min(x - r.minX, r.maxX - x, z - r.minZ, r.maxZ - z);

export class GridLevel implements GridSpec {
  readonly minX: number;
  readonly minZ: number;
  readonly cell: number;
  readonly nx: number;
  readonly nz: number;
  /** ground height at every vertex (what `interp` reads and what finer levels are joined to) */
  readonly heights: Float32Array;
  /** how far each vertex is drawn below `heights` (under a finer level's footprint) */
  readonly sink: Float32Array;

  constructor(spec: GridSpec) {
    this.minX = spec.minX;
    this.minZ = spec.minZ;
    this.cell = spec.cell;
    this.nx = spec.nx;
    this.nz = spec.nz;
    this.heights = new Float32Array(spec.nx * spec.nz);
    this.sink = new Float32Array(spec.nx * spec.nz);
  }

  get rect(): Rect {
    return { minX: this.minX, maxX: this.minX + (this.nx - 1) * this.cell, minZ: this.minZ, maxZ: this.minZ + (this.nz - 1) * this.cell };
  }

  x(i: number): number {
    return this.minX + i * this.cell;
  }

  z(k: number): number {
    return this.minZ + k * this.cell;
  }

  /** Fills `heights` from a function of (x, z, i, k). */
  fill(height: (x: number, z: number, i: number, k: number) => number): void {
    for (let k = 0; k < this.nz; k++) {
      const z = this.z(k);
      for (let i = 0; i < this.nx; i++) this.heights[k * this.nx + i] = height(this.x(i), z, i, k);
    }
  }

  /**
   * Height of the drawn surface's own triangles at a point (cells are split along the diagonal
   * from (i+1, k) to (i, k+1), as `buildGridTile` indexes them). Clamped at the edges.
   */
  interp(x: number, z: number): number {
    const { nx, nz, cell, heights } = this;
    let u = (x - this.minX) / cell, v = (z - this.minZ) / cell;
    u = u < 0 ? 0 : u > nx - 1 ? nx - 1 : u;
    v = v < 0 ? 0 : v > nz - 1 ? nz - 1 : v;
    let i = Math.floor(u), k = Math.floor(v);
    if (i >= nx - 1) i = nx - 2;
    if (k >= nz - 1) k = nz - 2;
    const fu = u - i, fv = v - k;
    const o = k * nx + i;
    const a = heights[o]!, b = heights[o + 1]!, c = heights[o + nx]!, d = heights[o + nx + 1]!;
    return fu + fv <= 1 ? a + (b - a) * fu + (c - a) * fv : d + (c - d) * (1 - fu) + (b - d) * (1 - fv);
  }

  /**
   * Draws the outer `band` metres of this level onto a coarser level's surface: at the edge the
   * heights are the coarser level's own, `band` metres in they are untouched.
   */
  joinTo(coarser: GridLevel, band: number): void {
    const r = this.rect;
    for (let k = 0; k < this.nz; k++) {
      const z = this.z(k);
      for (let i = 0; i < this.nx; i++) {
        const x = this.x(i);
        const inside = insideRect(r, x, z);
        if (inside >= band) continue;
        const w = 1 - smooth01(inside / band);
        const o = k * this.nx + i;
        this.heights[o] = this.heights[o]! + (coarser.interp(x, z) - this.heights[o]!) * w;
      }
    }
  }

  /**
   * Sinks this level under a finer level's footprint: nothing at the footprint's edge, `depth`
   * metres `band` metres inside it.
   */
  sinkUnder(footprint: Rect, band: number, depth: number): void {
    for (let k = 0; k < this.nz; k++) {
      const z = this.z(k);
      for (let i = 0; i < this.nx; i++) {
        const inside = insideRect(footprint, this.x(i), z);
        if (inside > 0) this.sink[k * this.nx + i] = depth * smooth01(inside / band);
      }
    }
  }

  /** Unit normal at a vertex from the heights around it. */
  normal(i: number, k: number, out: Float32Array, o: number): void {
    const { nx, nz, heights, cell } = this;
    const i0 = i > 0 ? i - 1 : i, i1 = i < nx - 1 ? i + 1 : i;
    const k0 = k > 0 ? k - 1 : k, k1 = k < nz - 1 ? k + 1 : k;
    const dx = (heights[k * nx + i1]! - heights[k * nx + i0]!) / ((i1 - i0) * cell);
    const dz = (heights[k1 * nx + i]! - heights[k0 * nx + i]!) / ((k1 - k0) * cell);
    const l = Math.hypot(dx, 1, dz);
    out[o] = -dx / l;
    out[o + 1] = 1 / l;
    out[o + 2] = -dz / l;
  }
}

export interface TileArrays {
  positions: Float32Array;
  normals: Float32Array;
  /** per vertex: metres from the paved edge (capped), cut depth, fill height, unused */
  surf: Float32Array;
  indices: Uint32Array;
  /** bounds of the tile, for culling */
  min: [number, number, number];
  max: [number, number, number];
}

export interface TileOptions {
  /** true when the cell with its low corner at (i, k) is not drawn */
  hidden?: (i: number, k: number) => boolean;
  /** metres from the paved edge at a vertex (default: far away) */
  roadGap?: (i: number, k: number) => number;
  /** a skirt this deep hangs from the level's outer edge (0 = none) */
  skirt?: number;
}

/** Road distance stored for ground that is nowhere near the road. */
export const FAR_FROM_ROAD = 60;

/** One tile of a level: the cells [i0, i1) × [k0, k1). Null when every cell is hidden. */
export function buildGridTile(level: GridLevel, i0: number, i1: number, k0: number, k1: number, opts: TileOptions = {}): TileArrays | null {
  const cols = i1 - i0 + 1, rows = k1 - k0 + 1;
  const idx: number[] = [];
  for (let k = k0; k < k1; k++) {
    for (let i = i0; i < i1; i++) {
      if (opts.hidden?.(i, k)) continue;
      const a = (k - k0) * cols + (i - i0), b = a + 1, c = a + cols, d = c + 1;
      // +X columns, +Z rows: (a, c, b) faces +Y; the diagonal runs from b to c
      idx.push(a, c, b, b, c, d);
    }
  }
  if (idx.length === 0) return null;
  // a skirt along the level's own outer edge
  const skirt = opts.skirt ?? 0;
  const edge: [number, number][] = [];
  if (skirt > 0) {
    const onEdge = (i: number, k: number): boolean => i === 0 || k === 0 || i === level.nx - 1 || k === level.nz - 1;
    for (let k = k0; k <= k1; k++) for (let i = i0; i <= i1; i++) if (onEdge(i, k)) edge.push([i, k]);
  }
  const count = cols * rows + edge.length;
  const positions = new Float32Array(count * 3), normals = new Float32Array(count * 3), surf = new Float32Array(count * 4);
  const min: [number, number, number] = [Infinity, Infinity, Infinity], max: [number, number, number] = [-Infinity, -Infinity, -Infinity];
  let v = 0;
  for (let k = k0; k <= k1; k++) {
    for (let i = i0; i <= i1; i++) {
      const o = k * level.nx + i;
      const x = level.x(i), z = level.z(k), y = level.heights[o]! - level.sink[o]!;
      positions[v * 3] = x; positions[v * 3 + 1] = y; positions[v * 3 + 2] = z;
      level.normal(i, k, normals, v * 3);
      surf[v * 4] = opts.roadGap ? Math.min(FAR_FROM_ROAD, opts.roadGap(i, k)) : FAR_FROM_ROAD;
      if (x < min[0]) min[0] = x; if (x > max[0]) max[0] = x;
      if (y < min[1]) min[1] = y; if (y > max[1]) max[1] = y;
      if (z < min[2]) min[2] = z; if (z > max[2]) max[2] = z;
      v++;
    }
  }
  if (edge.length > 0) {
    const local = (i: number, k: number): number => (k - k0) * cols + (i - i0);
    const skirtIndex = new Map<number, number>();
    for (const [i, k] of edge) {
      const src = local(i, k);
      positions[v * 3] = positions[src * 3]!; positions[v * 3 + 1] = positions[src * 3 + 1]! - skirt; positions[v * 3 + 2] = positions[src * 3 + 2]!;
      normals[v * 3] = normals[src * 3]!; normals[v * 3 + 1] = normals[src * 3 + 1]!; normals[v * 3 + 2] = normals[src * 3 + 2]!;
      surf[v * 4] = surf[src * 4]!;
      skirtIndex.set(src, v);
      v++;
    }
    min[1] -= skirt;
    // quads between neighbouring edge vertices (both windings: the skirt is seen from either side)
    const link = (p: number, q: number): void => {
      const sp = skirtIndex.get(p), sq = skirtIndex.get(q);
      if (sp === undefined || sq === undefined) return;
      idx.push(p, q, sp, q, sq, sp, p, sp, q, q, sp, sq);
    };
    for (let k = k0; k <= k1; k++) {
      for (let i = i0; i <= i1; i++) {
        if (i < i1 && (k === 0 || k === level.nz - 1)) link(local(i, k), local(i + 1, k));
        if (k < k1 && (i === 0 || i === level.nx - 1)) link(local(i, k), local(i, k + 1));
      }
    }
  }
  return { positions, normals, surf, indices: Uint32Array.from(idx), min, max };
}
