/**
 * Flora quality tiers and per-species level-of-detail ranges (pure).
 *
 * Three levels: 0 = near mesh, 1 = middle mesh, 2 = impostor card. A species' ranges come from
 * the tier's tree distances scaled by its kind and by its size, so a 25 m fir keeps its near
 * mesh further than a 6 m sapling.
 */
import type { QualityTierName } from '../app/types';
import type { FloraKind } from './types';

export interface FloraTier {
  /** trees: the near level has fully faded to the middle level by this distance (m) */
  readonly near: number;
  /** trees: the middle level has fully faded to the impostor by this distance */
  readonly mid: number;
  /** impostors are gone by this distance */
  readonly far: number;
  /** plants and flowers are full meshes up to this distance, crossed cards beyond it */
  readonly plantNear: number;
  /** plants, flowers and grass are gone by this distance */
  readonly plant: number;
  /** trees and cliffs cast sun shadows (through a light stand-in mesh) up to this distance; 0 = none */
  readonly shadow: number;
  /** fraction of plant and grass placements kept */
  readonly plantDensity: number;
  /** cross-fade band as a fraction of the threshold distance */
  readonly band: number;
  /** foliage and bark detail maps (normal, roughness) on the near level */
  readonly detailMaps: boolean;
  readonly anisotropy: number;
  /**
   * Whether the middle meshes and the ground-cover cards look the sun's shadow up. Off on the low
   * tier only: without it they rely on their baked crown occlusion and read brighter than the near
   * level in shade.
   */
  readonly midShadows: boolean;
  readonly coverShadows: boolean;
  /** the ground-cover field (cover-field.ts): plants have shrunk into the ground by this distance, metres */
  readonly cover: number;
  /** ...and every field rule's chance is multiplied by this */
  readonly coverDensity: number;
  /** a sparse ring of tussocks carries the open slopes on from there to this distance, metres; 0 = none */
  readonly coverFar: number;
}

export const FLORA_TIERS: Readonly<Record<QualityTierName, FloraTier>> = {
  low: { near: 12, mid: 40, far: 450, plantNear: 5, plant: 24, shadow: 0, plantDensity: 0.4, band: 0.25, detailMaps: false, anisotropy: 1, midShadows: false, coverShadows: false, cover: 16, coverDensity: 0.55, coverFar: 0 },
  // medium: middle level, impostors, ground cover and shadow stand-ins trimmed (were 55, 800, 36 m at
  // 0.65 and 45 m): the flora was 6 to 7 ms of medium's frame on the M4 (frame-rate lane, 2026-12-22)
  medium: { near: 17, mid: 50, far: 700, plantNear: 8, plant: 32, shadow: 38, plantDensity: 0.55, band: 0.22, detailMaps: true, anisotropy: 2, midShadows: true, coverShadows: true, cover: 26, coverDensity: 0.85, coverFar: 78 },
  // high's middle level, impostors and shadow stand-ins reach less far than they did (75, 1300 and
  // 65 m): on the M4 the middle-level trees and the impostor cards were 4 to 9 ms of a 38 to 45 ms
  // frame, the near trees nothing (frame-rate lane, 2026-12-22)
  high: { near: 24, mid: 64, far: 1100, plantNear: 12, plant: 50, shadow: 52, plantDensity: 1, band: 0.22, detailMaps: true, anisotropy: 4, midShadows: true, coverShadows: true, cover: 40, coverDensity: 1, coverFar: 105 },
  ultra: { near: 36, mid: 110, far: 2000, plantNear: 18, plant: 80, shadow: 100, plantDensity: 1, band: 0.2, detailMaps: true, anisotropy: 8, midShadows: true, coverShadows: true, cover: 56, coverDensity: 1, coverFar: 140 },
};

interface KindPolicy {
  /** multipliers of the tier's tree distances */
  readonly near: number;
  readonly mid: number;
  readonly far: number;
  /** reference height (m) for the size factor */
  readonly refHeight: number;
  /** small ground cover: a full mesh close by, crossed cards (copied in per chunk) further out */
  readonly scattered: boolean;
  readonly castsShadow: boolean;
}

export const KIND_POLICY: Readonly<Record<FloraKind, KindPolicy>> = {
  tree: { near: 1, mid: 1, far: 1, refHeight: 14, scattered: false, castsShadow: true },
  sapling: { near: 0.62, mid: 0.6, far: 0.4, refHeight: 3, scattered: false, castsShadow: true },
  shrub: { near: 0.55, mid: 0.5, far: 0.32, refHeight: 1.6, scattered: false, castsShadow: false },
  plant: { near: 1, mid: 1, far: 1, refHeight: 0.4, scattered: true, castsShadow: false },
  grass: { near: 0.85, mid: 0.85, far: 0.85, refHeight: 0.3, scattered: true, castsShadow: false },
  rock: { near: 0.55, mid: 2.4, far: 0, refHeight: 1.5, scattered: false, castsShadow: false },
  cliff: { near: 1.3, mid: 9, far: 0, refHeight: 8, scattered: false, castsShadow: true },
  log: { near: 0.5, mid: 1.0, far: 0, refHeight: 1, scattered: false, castsShadow: false },
};

export interface LodRanges {
  /** level 0 → 1 completes here (m); the fade starts `nearBand` before */
  readonly nearEnd: number;
  readonly nearBand: number;
  /** level 1 → 2 (or → nothing when the species has no impostor) completes here */
  readonly midEnd: number;
  readonly midBand: number;
  /** level 2 → nothing completes here (0 when there is no impostor) */
  readonly farEnd: number;
  readonly farBand: number;
  /** the species casts shadows up to here (0 = never) */
  readonly shadowEnd: number;
  readonly scattered: boolean;
}

export interface RangeSubject {
  readonly kind: FloraKind;
  readonly height: number;
  readonly hasImpostor: boolean;
  /** ground cover whose cards are its only level (grass) */
  readonly cardsOnly?: boolean;
}

/** How much further a species holds each level than a reference-sized one of its kind. */
export function sizeFactor(kind: FloraKind, height: number): number {
  const ref = KIND_POLICY[kind].refHeight;
  return Math.min(1.6, Math.max(0.6, Math.sqrt(Math.max(height, 0.01) / ref)));
}

export function lodRanges(subject: RangeSubject, tier: FloraTier): LodRanges {
  const k = KIND_POLICY[subject.kind];
  const f = sizeFactor(subject.kind, subject.height);
  if (k.scattered) {
    // level 0 = the plant's mesh, level 1 = its cards; there is no impostor
    const end = tier.plant * k.mid * f;
    const near = subject.cardsOnly ? 1e-3 : Math.min(tier.plantNear * k.near * f, end * 0.5);
    return { nearEnd: near, nearBand: near * 0.35, midEnd: end, midBand: end * 0.3, farEnd: 0, farBand: 0, shadowEnd: 0, scattered: true };
  }
  const nearEnd = tier.near * k.near * f;
  let midEnd = tier.mid * k.mid * f;
  if (!subject.hasImpostor) midEnd = Math.max(midEnd, nearEnd * 2);
  const farEnd = subject.hasImpostor ? Math.max(tier.far * k.far * f, midEnd * 1.5) : 0;
  return {
    nearEnd,
    nearBand: nearEnd * tier.band,
    midEnd,
    midBand: midEnd * tier.band,
    farEnd,
    farBand: farEnd * 0.12,
    shadowEnd: k.castsShadow ? tier.shadow : 0,
    scattered: false,
  };
}

/**
 * State of one level at distance `d`: 1 = drawn alone, p in (0, 1) = fading in (p of the pixels),
 * p − 1 in (−1, 0) = fading out (1 + state of the pixels), −2 = not drawn.
 * This is the CPU mirror of the shaders (materials.ts `lodStateNode`).
 */
export function lodState(r: LodRanges, level: 0 | 1 | 2, d: number): number {
  const fadeOut = (end: number, band: number): number => (d < end - band ? 1 : d < end ? (d - (end - band)) / band - 1 : -2);
  const fadeIn = (end: number, band: number): number => (d < end - band ? -2 : d < end ? (d - (end - band)) / band : 1);
  if (level === 0) return fadeOut(r.nearEnd, r.nearBand);
  if (level === 1) {
    const a = fadeIn(r.nearEnd, r.nearBand);
    return a < 1 ? a : fadeOut(r.midEnd, r.midBand);
  }
  if (r.farEnd <= 0) return -2;
  const a = fadeIn(r.midEnd, r.midBand);
  return a < 1 ? a : fadeOut(r.farEnd, r.farBand);
}

/** Fraction of pixels a level draws in `state` (for tests and statistics). */
export function coverage(state: number): number {
  if (state <= -1.5) return 0;
  return state >= 0 ? Math.min(1, state) : Math.max(0, -state);
}
