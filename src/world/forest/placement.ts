/**
 * Forest placement (pure, seeded): rows of trees lining the road just outside the clear corridor
 * (their crowns reach over the road, so the canopy closes overhead as in images.jpeg), then a
 * jittered-grid forest whose density thins with distance from the road.
 */
import type { SceneData } from '../../app/types';
import { createRng, hash2, smoothstep } from '../noise';
import type { CatmullRomRoadPath } from '../road-path';
import { createRoadFrame } from '../road-path';
import type { TerrainModel } from '../terrain-model';

export interface TreeInstances {
  count: number;
  x: Float32Array;
  y: Float32Array;
  z: Float32Array;
  /** rotation about +Y, radians; for lining trees local +X faces the road */
  yaw: Float32Array;
  /** uniform scale applied to the variant */
  scale: Float32Array;
  variant: Uint8Array;
  /** 0..1 per-tree colour seed */
  tint: Float32Array;
  /** metres from the road centre line */
  roadDistance: Float32Array;
}

export interface PlacementOptions {
  /** canopy variants are 0..variants-1 (even indices reach toward +X, used for the lining rows) */
  variants: number;
  /** understory variants follow the canopy ones */
  understoryVariants?: number;
  /** young trees per hectare under the canopy */
  understoryDensity?: number;
  /** multiplies SceneData density (quality tiers) */
  densityScale?: number;
  /** trees farther than this from the road are not placed */
  maxRoadDistance?: number;
}

export function placeForest(road: CatmullRomRoadPath, terrain: TerrainModel, forest: SceneData['forest'], opts: PlacementOptions): TreeInstances {
  const rng = createRng(forest.seed ^ 0x5eed);
  const xs: number[] = [], zs: number[] = [], yaws: number[] = [], scales: number[] = [], variants: number[] = [], tints: number[] = [], dists: number[] = [];
  const density = forest.density * (opts.densityScale ?? 1);
  const maxD = opts.maxRoadDistance ?? 260;
  const corridor = Math.max(forest.corridor, road.halfWidth + 1.2);

  // occupancy hash to keep trunks apart
  const occ = new Map<number, number[]>();
  const key = (x: number, z: number): number => (Math.floor(x / 4) + 4096) * 8192 + (Math.floor(z / 4) + 4096);
  const tooClose = (x: number, z: number, minD: number): boolean => {
    const cx = Math.floor(x / 4), cz = Math.floor(z / 4);
    for (let i = -1; i <= 1; i++) {
      for (let k = -1; k <= 1; k++) {
        const list = occ.get((cx + i + 4096) * 8192 + (cz + k + 4096));
        if (!list) continue;
        for (let j = 0; j < list.length; j++) {
          const t = list[j]!;
          if (Math.hypot(xs[t]! - x, zs[t]! - z) < minD) return true;
        }
      }
    }
    return false;
  };
  const push = (x: number, z: number, yaw: number, scale: number, d: number, kind: 'lining' | 'canopy' | 'understory' = 'canopy'): void => {
    const i = xs.length;
    xs.push(x); zs.push(z); yaws.push(yaw); scales.push(scale); dists.push(d);
    const h = hash2(Math.round(x * 10), Math.round(z * 10), forest.seed);
    const u = opts.understoryVariants ?? 0;
    let v: number;
    if (kind === 'understory' && u > 0) v = opts.variants + (Math.floor(h * u) % u);
    else if (kind === 'lining') { const even = Math.ceil(opts.variants / 2); v = (Math.floor(h * even) % even) * 2; }
    else v = Math.floor(h * opts.variants) % opts.variants;
    variants.push(v);
    tints.push(rng());
    const k = key(x, z);
    const list = occ.get(k);
    if (list) list.push(i); else occ.set(k, [i]);
  };
  const clearOfRoad = (x: number, z: number, minD: number): boolean => terrain.df.distanceAt(x, z) >= minD;

  // ---- lining rows along both sides
  const f = createRoadFrame();
  for (const side of [-1, 1]) {
    const rows: [number, number, number, number][] = [
      // [lateral min, lateral max, spacing min, spacing max]
      [corridor, corridor + 2.6, 3.6, 6.2],
      [corridor + 4.5, corridor + 9, 4.5, 7.5],
    ];
    for (const [lmin, lmax, smin, smax] of rows) {
      for (let s = rng() * smax; s < road.length; s += smin + rng() * (smax - smin)) {
        road.frameAt(s, f);
        const lat = side * (lmin + rng() * (lmax - lmin));
        const x = f.px + f.rx * lat, z = f.pz + f.rz * lat;
        if (!clearOfRoad(x, z, lmin - 0.3) || tooClose(x, z, 2.6)) continue;
        // local +X toward the road: direction to the centre line is -side * right
        const tx = -side * f.rx, tz = -side * f.rz;
        const yaw = Math.atan2(-tz, tx) + (rng() - 0.5) * 0.5;
        push(x, z, yaw, 0.88 + rng() * 0.26, Math.abs(lat), 'lining');
      }
    }
  }

  // ---- forest interior: jittered grid
  const cell = Math.sqrt(10000 / Math.max(1, density));
  const { minX, minZ, maxX, maxZ } = terrain.bounds;
  for (let gz = minZ + cell * 0.5; gz < maxZ; gz += cell) {
    for (let gx = minX + cell * 0.5; gx < maxX; gx += cell) {
      const x = gx + (rng() - 0.5) * cell * 0.9, z = gz + (rng() - 0.5) * cell * 0.9;
      const d = terrain.df.distanceAt(x, z);
      if (d < corridor + 9.5 || d > maxD) continue;
      const keep = 0.92 - 0.35 * smoothstep(90, 150, d);
      if (rng() > keep) continue;
      if (tooClose(x, z, cell * 0.55)) continue;
      push(x, z, rng() * Math.PI * 2, 0.74 + rng() * 0.42, d);
    }
  }

  // ---- understory: young beeches filling the mid-level with green (as in the photo's distance)
  const uDensity = (opts.understoryDensity ?? 0) * (opts.densityScale ?? 1);
  if ((opts.understoryVariants ?? 0) > 0 && uDensity > 0) {
    const ucell = Math.sqrt(10000 / uDensity);
    for (let gz = minZ + ucell * 0.5; gz < maxZ; gz += ucell) {
      for (let gx = minX + ucell * 0.5; gx < maxX; gx += ucell) {
        const x = gx + (rng() - 0.5) * ucell * 0.95, z = gz + (rng() - 0.5) * ucell * 0.95;
        const d = terrain.df.distanceAt(x, z);
        if (d < corridor + 1.5 || d > Math.min(maxD, 200)) continue;
        if (rng() > 0.85 - 0.35 * smoothstep(60, 180, d)) continue;
        if (tooClose(x, z, 1.8)) continue;
        push(x, z, rng() * Math.PI * 2, 0.7 + rng() * 0.55, d, 'understory');
      }
    }
  }

  const n = xs.length;
  const out: TreeInstances = {
    count: n,
    x: Float32Array.from(xs),
    y: new Float32Array(n),
    z: Float32Array.from(zs),
    yaw: Float32Array.from(yaws),
    scale: Float32Array.from(scales),
    variant: Uint8Array.from(variants),
    tint: Float32Array.from(tints),
    roadDistance: Float32Array.from(dists),
  };
  for (let i = 0; i < n; i++) out.y[i] = terrain.heightAt(out.x[i]!, out.z[i]!) - 0.12;
  return out;
}
