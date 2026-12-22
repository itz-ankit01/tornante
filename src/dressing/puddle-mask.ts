/**
 * Standing water as a road-space mask, for the wet-road material: one byte per texel, 0 = dry …
 * 255 = deepest, `across` texels over the paved width (texel 0 at the left edge) by `along`
 * texels over the road's length. Pure — the same plan and seed give the same mask.
 */
import { clamp, noise2, smoothstep } from './math';
import type { PuddleItem } from './types';

export interface PuddleMaskData {
  data: Uint8Array;
  /** texels along the road (rows) and across it (columns) */
  along: number;
  across: number;
  /** metres per texel along the road */
  step: number;
}

export interface PuddleMaskOptions {
  /** texels across the paved width (default 64) */
  across?: number;
  /** finest metres per texel along the road (default 0.25); coarsened so `along` stays under `maxAlong` */
  step?: number;
  maxAlong?: number;
}

/** Water depth 0..1 of one puddle at a point `ds` metres along and `dl` metres across from its centre. */
export function puddleDepth(p: PuddleItem, ds: number, dl: number): number {
  const r = Math.hypot(ds / (p.length / 2), dl / (p.width / 2)) + (noise2(ds * 0.9 + p.seed * 0.37, dl * 1.7 - p.seed * 0.11, p.seed) - 0.5) * 0.7;
  return 1 - smoothstep(0.55, 1.0, r);
}

export function puddleMaskData(puddles: readonly PuddleItem[], roadLength: number, halfWidth: number, closed: boolean, opts: PuddleMaskOptions = {}): PuddleMaskData {
  const across = opts.across ?? 64;
  const maxAlong = opts.maxAlong ?? 4096;
  const step = Math.max(opts.step ?? 0.25, roadLength / maxAlong);
  const along = Math.max(1, Math.round(roadLength / step));
  const data = new Uint8Array(along * across);
  const texelAcross = (2 * halfWidth) / across;
  for (const p of puddles) {
    const reach = p.length * 0.75;
    const r0 = Math.floor((p.distance - reach) / step), r1 = Math.ceil((p.distance + reach) / step);
    for (let r = r0; r <= r1; r++) {
      let row = r;
      if (closed) row = ((r % along) + along) % along;
      else if (r < 0 || r >= along) continue;
      const ds = (r + 0.5) * step - p.distance;
      for (let c = 0; c < across; c++) {
        const lat = -halfWidth + (c + 0.5) * texelAcross;
        const v = puddleDepth(p, ds, lat - p.lateral);
        if (v <= 0) continue;
        const i = row * across + c;
        data[i] = Math.max(data[i]!, Math.round(clamp(v, 0, 1) * 255));
      }
    }
  }
  return { data, along, across, step: roadLength / along };
}
