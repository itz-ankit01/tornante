/**
 * Road and corridor geometry (pure typed arrays, no three.js), built from RoadPath and the
 * terrain model. The asphalt ribbon and the ground ribbon share their edge vertices, so the paved
 * surface, shoulders, swales and banks form one continuous surface for rendering and physics.
 */
import type { CatmullRomRoadPath, RoadFrame } from './road-path';
import { createRoadFrame } from './road-path';
import { CORRIDOR_WIDTH, type TerrainModel } from './terrain-model';

/** Road crown: the edge of the paved surface sits this far below the centre line. */
export const CROWN_DROP = 0.065;

export interface MeshArrays {
  positions: Float32Array;
  normals: Float32Array;
  /** asphalt: (lateral m, distance m); ground: (world x, world z) */
  uvs: Float32Array;
  /** per vertex: |lateral| metres from the centre line */
  roadDistance: Float32Array;
  indices: Uint32Array;
}

export interface RoadChunk {
  /** first and last road distance covered */
  from: number;
  to: number;
  asphalt: MeshArrays;
  ground: MeshArrays;
}

/** Lateral offsets across the asphalt (centre crown, marking edges, paved edges). */
export function asphaltOffsets(halfWidth: number): number[] {
  const inner = [0.06, 0.2, 0.45, 0.9, 1.5];
  const out = new Set<number>([0, halfWidth, halfWidth - 0.25, halfWidth - 0.7]);
  for (const o of inner) if (o < halfWidth - 0.8) out.add(o);
  for (let o = 2.1; o < halfWidth - 0.8; o += 0.6) out.add(Math.round(o * 100) / 100);
  const pos = [...out].sort((a, b) => a - b);
  return [...pos.slice(1).map((o) => -o).reverse(), ...pos];
}

/** Ground offsets (one side) from the paved edge out to the corridor edge, dense near the road. */
export function groundOffsets(halfWidth: number, shoulderWidth: number): number[] {
  const edge = halfWidth + shoulderWidth;
  const o = [halfWidth, halfWidth + 0.3, halfWidth + 0.7, edge, edge + 0.4, edge + 0.9, edge + 1.5, edge + 2.2, 7.6, 9, 10.7, 12.8, 15.3, 18.3, 21.8, 25.8, 30.3, 35, CORRIDOR_WIDTH];
  return [...new Set(o.filter((v) => v >= halfWidth).map((v) => Math.round(v * 1000) / 1000))].sort((a, b) => a - b);
}

/** Skirt below the outer corridor edge, hiding any sliver against the far grid. */
const SKIRT = { offset: 0.6, drop: 0.6 };

interface Section { frame: RoadFrame; distance: number }

function sections(road: CatmullRomRoadPath, spacing: number): Section[] {
  const out: Section[] = [];
  road.forEachPoint(spacing, (f) => { const c = createRoadFrame(); Object.assign(c, f); out.push({ frame: c, distance: f.distance }); });
  if (road.closed) {
    // close the loop with a duplicate of the first section carrying distance = length
    const c = createRoadFrame();
    road.frameAt(0, c);
    out.push({ frame: c, distance: road.length });
  }
  return out;
}

/** Area-weighted vertex normals for an indexed triangle mesh. */
export function computeNormals(positions: Float32Array, indices: Uint32Array): Float32Array {
  const n = new Float32Array(positions.length);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t]! * 3, b = indices[t + 1]! * 3, c = indices[t + 2]! * 3;
    const e1x = positions[b]! - positions[a]!, e1y = positions[b + 1]! - positions[a + 1]!, e1z = positions[b + 2]! - positions[a + 2]!;
    const e2x = positions[c]! - positions[a]!, e2y = positions[c + 1]! - positions[a + 1]!, e2z = positions[c + 2]! - positions[a + 2]!;
    const nx = e1y * e2z - e1z * e2y, ny = e1z * e2x - e1x * e2z, nz = e1x * e2y - e1y * e2x;
    for (const v of [a, b, c]) { n[v] = n[v]! + nx; n[v + 1] = n[v + 1]! + ny; n[v + 2] = n[v + 2]! + nz; }
  }
  for (let i = 0; i < n.length; i += 3) {
    const l = Math.hypot(n[i]!, n[i + 1]!, n[i + 2]!) || 1;
    n[i] = n[i]! / l; n[i + 1] = n[i + 1]! / l; n[i + 2] = n[i + 2]! / l;
  }
  return n;
}

/** Quad grid indices for `rows` × `cols` vertices; `flip` selects (a, b, d) winding instead of (a, d, b). */
function gridIndices(rows: number, cols: number, flip: boolean): Uint32Array {
  const idx = new Uint32Array((rows - 1) * (cols - 1) * 6);
  let p = 0;
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c, b = a + 1, d = a + cols, e = d + 1;
      if (flip) { idx[p++] = a; idx[p++] = b; idx[p++] = d; idx[p++] = b; idx[p++] = e; idx[p++] = d; }
      else { idx[p++] = a; idx[p++] = d; idx[p++] = b; idx[p++] = b; idx[p++] = d; idx[p++] = e; }
    }
  }
  return idx;
}

/** Height of the asphalt at lateral `u` (crowned parabola). */
export const asphaltHeight = (centreY: number, u: number, halfWidth: number): number => centreY - CROWN_DROP * Math.min(1, (u / halfWidth) ** 2);

/**
 * Builds the road in chunks of about `chunkLength` metres: the asphalt ribbon (u, v = lateral,
 * distance) and both ground ribbons (shoulder → bank → corridor edge, world-XZ UVs).
 */
export function buildRoadChunks(road: CatmullRomRoadPath, terrain: TerrainModel, opts: { spacing?: number; chunkLength?: number } = {}): RoadChunk[] {
  const spacing = opts.spacing ?? 1.5;
  const chunkLength = opts.chunkLength ?? 100;
  const secs = sections(road, spacing);
  const hw = road.halfWidth;
  const aOff = asphaltOffsets(hw);
  const gOff = groundOffsets(hw, terrain.shoulderWidth);
  const perChunk = Math.max(2, Math.round(chunkLength / spacing));
  const chunks: RoadChunk[] = [];
  for (let s0 = 0; s0 < secs.length - 1; s0 += perChunk) {
    const s1 = Math.min(secs.length - 1, s0 + perChunk);
    const rows = secs.slice(s0, s1 + 1);
    chunks.push({ from: rows[0]!.distance, to: rows[rows.length - 1]!.distance, asphalt: buildAsphalt(rows, aOff, hw), ground: buildGround(rows, gOff, terrain) });
  }
  return chunks;
}

function buildAsphalt(rows: Section[], offsets: number[], hw: number): MeshArrays {
  const cols = offsets.length;
  const n = rows.length * cols;
  const positions = new Float32Array(n * 3), uvs = new Float32Array(n * 2), roadDistance = new Float32Array(n);
  let v = 0;
  for (const { frame: f, distance } of rows) {
    for (const u of offsets) {
      positions[v * 3] = f.px + f.rx * u;
      positions[v * 3 + 1] = asphaltHeight(f.py, u, hw);
      positions[v * 3 + 2] = f.pz + f.rz * u;
      uvs[v * 2] = u;
      uvs[v * 2 + 1] = distance;
      roadDistance[v] = Math.abs(u);
      v++;
    }
  }
  // columns run left (-u) → right (+u); rows run along the road: with e1 = right step and
  // e2 = forward step, e1 × e2 = +Y, so triangles (a, b, d) face up.
  const indices = gridIndices(rows.length, cols, true);
  return { positions, normals: computeNormals(positions, indices), uvs, roadDistance, indices };
}

function buildGround(rows: Section[], offsets: number[], terrain: TerrainModel): MeshArrays {
  // one strip per side: left uses -offsets (outer → inner), right uses +offsets (inner → outer)
  const side = (sign: -1 | 1): MeshArrays => {
    const cols = offsets.length + 1;
    const lat = sign < 0 ? [-(offsets.at(-1)! + SKIRT.offset), ...offsets.map((o) => -o).reverse()] : [...offsets, offsets.at(-1)! + SKIRT.offset];
    const n = rows.length * cols;
    const positions = new Float32Array(n * 3), uvs = new Float32Array(n * 2), roadDistance = new Float32Array(n);
    let v = 0;
    for (const { frame: f } of rows) {
      for (const u of lat) {
        const d = Math.abs(u);
        const x = f.px + f.rx * u, z = f.pz + f.rz * u;
        const skirt = d > CORRIDOR_WIDTH + 1e-6;
        const y = skirt ? terrain.profileHeight(x, z, CORRIDOR_WIDTH, f.py) - SKIRT.drop : terrain.profileHeight(x, z, d, f.py);
        positions[v * 3] = x; positions[v * 3 + 1] = y; positions[v * 3 + 2] = z;
        uvs[v * 2] = x; uvs[v * 2 + 1] = z;
        roadDistance[v] = Math.min(d, CORRIDOR_WIDTH);
        v++;
      }
    }
    const indices = gridIndices(rows.length, cols, true);
    return { positions, normals: computeNormals(positions, indices), uvs, roadDistance, indices };
  };
  return mergeArrays([side(-1), side(1)]);
}

export function mergeArrays(parts: MeshArrays[]): MeshArrays {
  const nv = parts.reduce((s, p) => s + p.roadDistance.length, 0);
  const ni = parts.reduce((s, p) => s + p.indices.length, 0);
  const out: MeshArrays = { positions: new Float32Array(nv * 3), normals: new Float32Array(nv * 3), uvs: new Float32Array(nv * 2), roadDistance: new Float32Array(nv), indices: new Uint32Array(ni) };
  let vo = 0, io = 0;
  for (const p of parts) {
    const count = p.roadDistance.length;
    out.positions.set(p.positions, vo * 3);
    out.normals.set(p.normals, vo * 3);
    out.uvs.set(p.uvs, vo * 2);
    out.roadDistance.set(p.roadDistance, vo);
    for (let i = 0; i < p.indices.length; i++) out.indices[io + i] = p.indices[i]! + vo;
    vo += count;
    io += p.indices.length;
  }
  return out;
}

/** Far terrain grid for one tile of cells [i0, i1) × [k0, k1) of the terrain grid, skipping hidden cells. */
export function buildFarTile(terrain: TerrainModel, i0: number, i1: number, k0: number, k1: number): MeshArrays | null {
  const { bounds, cell, df } = terrain;
  const cols = i1 - i0 + 1, rows = k1 - k0 + 1;
  const positions = new Float32Array(cols * rows * 3), uvs = new Float32Array(cols * rows * 2), roadDistance = new Float32Array(cols * rows);
  let v = 0;
  for (let k = k0; k <= k1; k++) {
    for (let i = i0; i <= i1; i++) {
      const x = bounds.minX + i * cell, z = bounds.minZ + k * cell;
      positions[v * 3] = x; positions[v * 3 + 1] = terrain.farGridHeight(i, k); positions[v * 3 + 2] = z;
      uvs[v * 2] = x; uvs[v * 2 + 1] = z;
      const d = df.distance[k * df.nx + i]!;
      roadDistance[v] = Number.isFinite(d) ? Math.min(d, 200) : 200;
      v++;
    }
  }
  const idx: number[] = [];
  for (let k = k0; k < k1; k++) {
    for (let i = i0; i < i1; i++) {
      if (terrain.farCellHidden(i, k)) continue;
      const a = (k - k0) * cols + (i - i0), b = a + 1, c = a + cols, d = c + 1;
      // +X columns, +Z rows: (a, c, b) faces +Y
      idx.push(a, c, b, b, c, d);
    }
  }
  if (!idx.length) return null;
  const indices = Uint32Array.from(idx);
  return { positions, normals: computeNormals(positions, indices), uvs, roadDistance, indices };
}

/** The asphalt height at a world point given its road distance and lateral offset. */
export function roadSurfaceAt(road: CatmullRomRoadPath, distance: number, lateral: number): { x: number; y: number; z: number } {
  const f = road.frameAt(distance, createRoadFrame());
  return { x: f.px + f.rx * lateral, y: asphaltHeight(f.py, lateral, road.halfWidth), z: f.pz + f.rz * lateral };
}
