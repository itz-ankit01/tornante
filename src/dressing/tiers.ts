/**
 * How much roadside the kit builds and shows at each quality tier: mesh resolution, hardware
 * detail, the share of the plan's clutter and the distances at which chunks swap level of detail
 * or disappear. Nothing here touches the colliders: physics is the same at every tier.
 */
import type { QualityTierName } from '../app/types';

export interface DressingTier {
  /** metres of road per chunk (one merged mesh per material) */
  chunkLength: number;
  /** within this distance of a chunk the fine meshes are shown, beyond it the coarse ones */
  nearDistance: number;
  /** clutter (leaves, foliage cards, branches, gravel) is hidden beyond this */
  clutterDistance: number;
  /** nothing is drawn beyond this */
  maxDistance: number;
  /** guardrail cross-sections per bay */
  railSections: number;
  /** bolts and lapped panels */
  railHardware: boolean;
  /** rock face column spacing, metres */
  rockStep: number;
  /** fallen stones per metre of rock face */
  rockStones: number;
  /** ivy and weeds on rock and stone, 0..1 */
  growth: number;
  /** chance of a grass tuft at a guardrail post */
  postTufts: number;
  /** individual coping stones on walls and the viaduct, its corbels, keystones and spouts */
  stoneDetail: boolean;
  /** share of the plan's clutter that is built: items whose rank is below this */
  clutter: number;
  /** the scanned branches at about 620 triangles each, or about 190 */
  branches: 'fine' | 'coarse';
  /** which things cast shadows */
  shadows: { steel: boolean; sheet: boolean; rock: boolean; masonry: boolean; wood: boolean };
}

export const DRESSING_TIERS: Readonly<Record<QualityTierName, DressingTier>> = {
  low: {
    chunkLength: 160, nearDistance: 40, clutterDistance: 55, maxDistance: 520,
    railSections: 2, railHardware: false, rockStep: 1.0, rockStones: 0.25, growth: 0.3, postTufts: 0.2, stoneDetail: false, clutter: 0.35, branches: 'coarse',
    shadows: { steel: true, sheet: false, rock: true, masonry: true, wood: false },
  },
  // medium's fine meshes and clutter reach less far and the clutter is thinner than they were
  // (70 m, 90 m, 0.6): the kit was 1.5 to 2 ms of medium's frame on the M4 (frame-rate lane, 2026-12-22)
  medium: {
    chunkLength: 150, nearDistance: 60, clutterDistance: 72, maxDistance: 750,
    railSections: 4, railHardware: true, rockStep: 0.7, rockStones: 0.5, growth: 0.6, postTufts: 0.35, stoneDetail: true, clutter: 0.5, branches: 'fine',
    shadows: { steel: true, sheet: true, rock: true, masonry: true, wood: false },
  },
  high: {
    chunkLength: 150, nearDistance: 95, clutterDistance: 130, maxDistance: 1000,
    railSections: 4, railHardware: true, rockStep: 0.5, rockStones: 0.8, growth: 1, postTufts: 0.5, stoneDetail: true, clutter: 0.85, branches: 'fine',
    shadows: { steel: true, sheet: true, rock: true, masonry: true, wood: true },
  },
  ultra: {
    chunkLength: 150, nearDistance: 140, clutterDistance: 190, maxDistance: 1500,
    railSections: 6, railHardware: true, rockStep: 0.4, rockStones: 1.1, growth: 1, postTufts: 0.6, stoneDetail: true, clutter: 1, branches: 'fine',
    shadows: { steel: true, sheet: true, rock: true, masonry: true, wood: true },
  },
};

/** Structures (a viaduct, a tunnel) are landmarks: drawn from at least this far, whatever the tier. */
export const LANDMARK_DISTANCE = 2600;

export interface ChunkLod {
  /** the chunk is drawn at all */
  visible: boolean;
  /** its fine meshes are shown (otherwise the coarse ones) */
  near: boolean;
  /** its clutter is shown */
  clutter: boolean;
}

/**
 * What a chunk shows at `distance` metres from the camera (measured to the chunk's bounding
 * sphere). `wasNear` gives a little hysteresis, so a chunk on the boundary does not flicker
 * between its levels.
 */
export function chunkLod(distance: number, tier: Pick<DressingTier, 'nearDistance' | 'clutterDistance' | 'maxDistance'>, landmark: boolean, wasNear: boolean): ChunkLod {
  const max = landmark ? Math.max(tier.maxDistance, LANDMARK_DISTANCE) : tier.maxDistance;
  return {
    visible: distance < max,
    near: distance < tier.nearDistance * (wasNear ? 1.06 : 0.94),
    clutter: distance < tier.clutterDistance,
  };
}
