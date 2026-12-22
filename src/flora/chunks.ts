/**
 * Chunk store and per-frame instance selection for the flora renderer (pure: typed arrays only).
 *
 * A chunk's batches are packed once into the two per-instance vec4 streams the shaders read:
 *   A = (x, y, z, scale)    B = (yaw, tint, lean.x, lean.z)
 * so the per-frame work is distance tests and block copies, never object churn.
 */
import { FLORA_STRIDE, type FloraBatch } from './types';

export interface PackedBatch {
  /** index into the species table */
  readonly species: number;
  readonly count: number;
  readonly a: Float32Array;
  readonly b: Float32Array;
  /** bounding sphere of the placements' base points */
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly radius: number;
}

export interface PackedChunk {
  readonly id: string;
  readonly batches: readonly PackedBatch[];
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  /** bounding sphere of every placement, padded by the largest species extent */
  readonly radius: number;
  /** total placements */
  readonly count: number;
}

/** Deterministic 0..1 hash of a position (tints, thinning). */
export function hash01(x: number, z: number, salt = 0): number {
  const s = Math.sin(x * 12.9898 + z * 78.233 + salt * 37.719) * 43758.5453;
  return s - Math.floor(s);
}

export interface SpeciesExtent {
  /** horizontal radius and height of the model at scale 1 */
  readonly radius: number;
  readonly height: number;
  /** fraction of placements kept (plants and grass thin out on lower tiers) */
  readonly keep: number;
}

/**
 * Packs one batch. Returns null when the batch is empty, malformed or thinned to nothing.
 * `speciesIndex` and `extent` describe the batch's species.
 */
export function packBatch(batch: FloraBatch, speciesIndex: number, extent: SpeciesExtent): PackedBatch | null {
  const t = batch.transforms;
  const total = Math.floor(t.length / FLORA_STRIDE);
  if (total === 0) return null;
  const normals = batch.normals && batch.normals.length >= total * 3 ? batch.normals : null;
  const tints = batch.tints && batch.tints.length >= total ? batch.tints : null;
  const a = new Float32Array(total * 4);
  const b = new Float32Array(total * 4);
  let n = 0;
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < total; i++) {
    const o = i * FLORA_STRIDE;
    const x = t[o]!, y = t[o + 1]!, z = t[o + 2]!;
    const scale = t[o + 4]!;
    if (!(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z)) || !(scale > 0)) continue;
    if (extent.keep < 1 && hash01(x, z, 3) > extent.keep) continue;
    const p = n * 4;
    a[p] = x; a[p + 1] = y; a[p + 2] = z; a[p + 3] = scale;
    b[p] = t[o + 3]!;
    b[p + 1] = tints ? Math.min(1, Math.max(0, tints[i]!)) : hash01(x, z, 1);
    if (normals) {
      const nx = normals[i * 3]!, ny = normals[i * 3 + 1]!, nz = normals[i * 3 + 2]!;
      const len = Math.hypot(nx, ny, nz) || 1;
      // the shaders rebuild the up component, so the normal must point up
      const s = ny < 0 ? -1 / len : 1 / len;
      b[p + 2] = nx * s; b[p + 3] = nz * s;
    }
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (z < minZ) minZ = z; if (z > maxZ) maxZ = z;
    n++;
  }
  if (n === 0) return null;
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2, cz = (minZ + maxZ) / 2;
  let maxScale = 0;
  for (let i = 0; i < n; i++) maxScale = Math.max(maxScale, a[i * 4 + 3]!);
  const pad = Math.hypot(extent.radius, extent.height) * maxScale;
  const radius = Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2 + pad;
  return { species: speciesIndex, count: n, a: n === total ? a : a.slice(0, n * 4), b: n === total ? b : b.slice(0, n * 4), cx, cy, cz, radius };
}

export function packChunk(id: string, batches: readonly PackedBatch[]): PackedChunk {
  let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity, count = 0;
  for (const p of batches) {
    minX = Math.min(minX, p.cx - p.radius); maxX = Math.max(maxX, p.cx + p.radius);
    minY = Math.min(minY, p.cy - p.radius); maxY = Math.max(maxY, p.cy + p.radius);
    minZ = Math.min(minZ, p.cz - p.radius); maxZ = Math.max(maxZ, p.cz + p.radius);
    count += p.count;
  }
  if (batches.length === 0) return { id, batches, cx: 0, cy: 0, cz: 0, radius: 0, count: 0 };
  return { id, batches, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, cz: (minZ + maxZ) / 2, radius: Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) / 2, count };
}

/** Six planes as (nx, ny, nz, d) with the inside where n·p + d >= 0. */
export type FrustumPlanes = Float32Array;

export function sphereInFrustum(planes: FrustumPlanes, x: number, y: number, z: number, radius: number): boolean {
  for (let i = 0; i < 24; i += 4) {
    if (planes[i]! * x + planes[i + 1]! * y + planes[i + 2]! * z + planes[i + 3]! < -radius) return false;
  }
  return true;
}

/** A growable pair of instance streams with a front-to-back write order. */
export class InstanceList {
  a: Float32Array;
  b: Float32Array;
  count = 0;
  private dist: Float32Array;

  constructor(capacity = 64) {
    this.a = new Float32Array(capacity * 4);
    this.b = new Float32Array(capacity * 4);
    this.dist = new Float32Array(capacity);
  }

  get capacity(): number {
    return this.dist.length;
  }

  clear(): void {
    this.count = 0;
  }

  private grow(min: number): void {
    const cap = Math.max(min, Math.ceil(this.capacity * 1.6) + 16);
    const a = new Float32Array(cap * 4), b = new Float32Array(cap * 4), dist = new Float32Array(cap);
    a.set(this.a.subarray(0, this.count * 4)); b.set(this.b.subarray(0, this.count * 4)); dist.set(this.dist.subarray(0, this.count));
    this.a = a; this.b = b; this.dist = dist;
  }

  push(src: PackedBatch, i: number, d: number): void {
    if (this.count >= this.capacity) this.grow(this.count + 1);
    const o = this.count * 4, s = i * 4;
    this.a[o] = src.a[s]!; this.a[o + 1] = src.a[s + 1]!; this.a[o + 2] = src.a[s + 2]!; this.a[o + 3] = src.a[s + 3]!;
    this.b[o] = src.b[s]!; this.b[o + 1] = src.b[s + 1]!; this.b[o + 2] = src.b[s + 2]!; this.b[o + 3] = src.b[s + 3]!;
    this.dist[this.count++] = d;
  }

  /** Appends a whole batch (no distances: block order is the caller's). */
  append(src: PackedBatch): void {
    if (this.count + src.count > this.capacity) this.grow(this.count + src.count);
    this.a.set(src.a, this.count * 4);
    this.b.set(src.b, this.count * 4);
    this.count += src.count;
  }

  /**
   * Writes the instances nearest first (counting sort over `buckets` bins up to `maxDist`) into
   * `outA` / `outB`, which must hold `count × 4` floats. Near foliage then occludes far fragments
   * before they are shaded.
   */
  writeSorted(outA: Float32Array, outB: Float32Array, maxDist: number, buckets = 32): void {
    const n = this.count;
    if (n === 0) return;
    const starts = new Uint32Array(buckets + 1);
    const scale = buckets / Math.max(1e-6, maxDist);
    for (let i = 0; i < n; i++) starts[Math.min(buckets - 1, Math.floor(this.dist[i]! * scale)) + 1]!++;
    for (let k = 1; k <= buckets; k++) starts[k]! += starts[k - 1]!;
    for (let i = 0; i < n; i++) {
      const k = Math.min(buckets - 1, Math.floor(this.dist[i]! * scale));
      const o = starts[k]!++ * 4, s = i * 4;
      outA[o] = this.a[s]!; outA[o + 1] = this.a[s + 1]!; outA[o + 2] = this.a[s + 2]!; outA[o + 3] = this.a[s + 3]!;
      outB[o] = this.b[s]!; outB[o + 1] = this.b[s + 1]!; outB[o + 2] = this.b[s + 2]!; outB[o + 3] = this.b[s + 3]!;
    }
  }
}

export interface SelectRanges {
  /** instances nearer than this go to the near list */
  readonly nearReach: number;
  /** instances from here on go to the middle list … */
  readonly midStart: number;
  /** … up to here */
  readonly midReach: number;
  /** instances nearer than this go to the shadow list (0 = the species casts no shadow) */
  readonly shadowReach: number;
  /** height above the base that distances are measured to, at scale 1 */
  readonly centerY: number;
  /** bounding radius about that point at scale 1, for the per-instance view test */
  readonly cullRadius: number;
}

/**
 * Per-instance level selection of one batch around the camera. Distances are measured to the
 * instance's mid height, exactly as the shaders do. Instances outside `planes` (when given) are
 * left out of the near and middle lists; the shadow list ignores the view, because a tree behind
 * the camera still casts into it. Returns the number of instances tested.
 */
export function selectBatch(
  batch: PackedBatch, camX: number, camY: number, camZ: number, r: SelectRanges,
  near: InstanceList | null, mid: InstanceList | null, shadow: InstanceList | null, planes: FrustumPlanes | null,
): number {
  const a = batch.a;
  const reach = Math.max(r.nearReach, r.midReach, r.shadowReach);
  for (let i = 0; i < batch.count; i++) {
    const o = i * 4;
    const s = a[o + 3]!;
    const x = a[o]!, y = a[o + 1]! + r.centerY * s, z = a[o + 2]!;
    const dx = x - camX, dy = y - camY, dz = z - camZ;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (d >= reach) continue;
    if (shadow && d < r.shadowReach) shadow.push(batch, i, d);
    if (d >= r.nearReach && (d < r.midStart || d >= r.midReach)) continue;
    if (planes && !sphereInFrustum(planes, x, y, z, r.cullRadius * s)) continue;
    if (near && d < r.nearReach) near.push(batch, i, d);
    if (mid && d >= r.midStart && d < r.midReach) mid.push(batch, i, d);
  }
  return batch.count;
}
