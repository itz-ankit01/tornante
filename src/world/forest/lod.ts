/**
 * Forest LOD helpers (pure): the distance metric shared with the shaders and a counting sort for
 * front-to-back instance order.
 */

export interface LodTier { lod0: number; lod1: number; band: number }

/**
 * CPU mirror of the shaders' per-instance LOD state at LOD distance `d`: 1 drawn alone, p fading
 * in, p - 1 fading out, -2 hidden. `cutoff` is the tree's own impostor cut-off distance.
 */
export function lodStateCpu(t: LodTier, level: 0 | 1 | 2, d: number, cutoff: number): number {
  const B = t.band;
  if (level === 0) return d < t.lod0 - B ? 1 : d < t.lod0 ? (d - (t.lod0 - B)) / B - 1 : -2;
  if (level === 1) {
    if (d < t.lod0 - B) return -2;
    if (d < t.lod0) return (d - (t.lod0 - B)) / B;
    if (d < t.lod1 - B) return 1;
    return d < t.lod1 ? (d - (t.lod1 - B)) / B - 1 : -2;
  }
  if (d < t.lod1 - B) return -2;
  if (d < t.lod1) return (d - (t.lod1 - B)) / B;
  if (d < cutoff - B) return 1;
  return d < cutoff ? (d - (cutoff - B)) / B - 1 : -2;
}

/** Coverage of a level for the screen-door dither: the fraction of pixels it draws. */
export function lodCoverage(state: number): number {
  if (state <= -1.5) return 0;
  return state >= 0 ? Math.min(1, state) : -state;
}

let orderScratch = new Uint32Array(0);
let countScratch = new Uint32Array(0);

/** Indices 0..n-1 ordered by `dist` in `buckets` equal bins up to `max` (counting sort, O(n)). */
export function bucketOrder(dist: Float32Array, n: number, max: number, buckets: number): Uint32Array {
  if (orderScratch.length < n) orderScratch = new Uint32Array(Math.max(n, orderScratch.length * 2));
  if (countScratch.length < buckets + 1) countScratch = new Uint32Array(buckets + 1);
  countScratch.fill(0);
  const scale = buckets / Math.max(1e-6, max);
  for (let i = 0; i < n; i++) countScratch[Math.min(buckets - 1, Math.floor(dist[i]! * scale)) + 1]!++;
  for (let b = 1; b <= buckets; b++) countScratch[b]! += countScratch[b - 1]!;
  for (let i = 0; i < n; i++) {
    const b = Math.min(buckets - 1, Math.floor(dist[i]! * scale));
    orderScratch[countScratch[b]!++] = i;
  }
  return orderScratch;
}

