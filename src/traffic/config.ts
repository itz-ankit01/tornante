/**
 * Traffic tuning: how many cars, how they drive, and how they look. Units are SI (m, s, m/s).
 */
import type { QualityTierName } from '../app/types';

/** One vehicle of public/assets/traffic/traffic.json (written by scripts/traffic/prep_traffic.py). */
export interface TrafficVehicleInfo {
  readonly file: string;
  readonly lengthM: number;
  readonly widthM: number;
  readonly heightM: number;
  /** nose ahead of the origin (mid-wheelbase), tail behind it, m */
  readonly frontM: number;
  readonly rearM: number;
  readonly wheelbaseM: number;
  readonly trackM: number;
  readonly wheelRadiusM: number;
  /** wheel centres in the car frame (+X forward, +Y up, +Z right) */
  readonly hubs: Readonly<Record<'FL' | 'FR' | 'RL' | 'RR', readonly [number, number, number]>>;
  /** the paint's colour in a painted texture (sRGB 0..1), or null where the paint is a flat colour */
  readonly paintRef: readonly [number, number, number] | null;
  /** where the paint is painted into a texture: a greyscale image of the same layout, 1 = paint (file name) */
  readonly paintMask?: string | null;
  readonly massKg: number;
  readonly lamps: readonly string[];
  /** triangles per part */
  readonly triangles: Readonly<Record<string, number>>;
  readonly provenance: string;
}

export type TrafficVehicleKey = 'hatch' | 'estate' | 'saloon' | 'van' | 'suv';
export const TRAFFIC_VEHICLE_KEYS: readonly TrafficVehicleKey[] = ['hatch', 'estate', 'saloon', 'van', 'suv'];

/** What each kind of vehicle is like to drive: the speed its driver likes, m/s, and its pace. */
export const VEHICLE_HABITS: Readonly<Record<TrafficVehicleKey, { cruise: readonly [number, number]; accel: number; weight: number }>> = {
  hatch: { cruise: [64 / 3.6, 76 / 3.6], accel: 1.3, weight: 3 },
  estate: { cruise: [68 / 3.6, 80 / 3.6], accel: 1.5, weight: 3 },
  saloon: { cruise: [68 / 3.6, 80 / 3.6], accel: 1.6, weight: 2 },
  van: { cruise: [60 / 3.6, 72 / 3.6], accel: 1.1, weight: 2 },
  suv: { cruise: [66 / 3.6, 78 / 3.6], accel: 1.5, weight: 2 },
};

/**
 * Body colours, sRGB: the greys, blacks, whites and blues that fill a real car park, with a few
 * reds and greens. Each car draws one.
 */
export const PAINTS: readonly (readonly [number, number, number])[] = [
  [0.93, 0.93, 0.92], // white
  [0.85, 0.86, 0.87], // silver
  [0.55, 0.57, 0.59], // mid grey
  [0.26, 0.27, 0.29], // graphite
  [0.05, 0.05, 0.055], // black
  [0.09, 0.16, 0.33], // navy
  [0.22, 0.38, 0.6], // mid blue
  [0.55, 0.06, 0.06], // red
  [0.58, 0.47, 0.32], // beige
  [0.16, 0.27, 0.2], // bottle green
  [0.42, 0.13, 0.15], // wine
  [0.8, 0.62, 0.15], // ochre
];

export const TRAFFIC = {
  /** cars on the loop, by the world's quality tier */
  count: { low: 10, medium: 12, high: 14, ultra: 16 } as Readonly<Record<QualityTierName, number>>,
  /** the lane centre lies this share of the half width out from the centre line */
  laneShare: 0.5,
  /** drivers keep this far from the edge of their corridor when they share it, m */
  sideMargin: 0.3,
  /** speed limit of the road and in the tunnel, m/s */
  roadLimit: 80 / 3.6,
  tunnelLimit: 50 / 3.6,
  /** sideways acceleration drivers accept in a bend, m/s² (times their own boldness squared) */
  latAccel: 2.6,
  /** deceleration they plan with towards a bend, m/s² */
  planDecel: 1.7,
  /** intelligent-driver model: standstill gap (m), time gap (s), comfortable braking (m/s²), hardest braking (m/s²) */
  standstill: 3.2,
  timeGap: [1.4, 2.1] as readonly [number, number],
  comfortDecel: 2.2,
  maxDecel: 7.5,
  /** how far ahead a driver looks for something to follow, m */
  lookAhead: 220,
  /** a stopped obstacle, waited behind for this long, is driven round where the road is clear, s */
  passAfter: 3.5,
  /** speed while going round, m/s; clear road needed in the other lane ahead of the pass, m (plus 3 s of an oncoming car) */
  passSpeed: 7,
  passClearAhead: 70,
  passClearBehind: 25,
  /** hit by the player: tyres scrubbing to a stop (m/s²), then a wait (s, a range) with the hazard lights on */
  hitDecel: 6.5,
  hitWait: [4, 7] as readonly [number, number],
  /** most a hit turns the car, rad, and how fast that turn fades as it drives on, per metre */
  hitMaxYaw: 0.35,
  hitYawFade: 1 / 7,
  /** a car the player cannot see may be moved: further than this from the camera (m) and outside its view */
  hideDistance: 360,
  /** cars are kept within this much road of the player (ahead or behind), m; others are moved closer out of sight */
  window: 1250,
  /** where moved cars go: this much road ahead of the player, m */
  placeAhead: [650, 1150] as readonly [number, number],
  /** a moved car keeps at least this much road from any other car in its lane, m */
  placeGap: 70,
  /** the drawn detail: the full model within this distance of the camera, m (with hysteresis) */
  nearDistance: 130,
  nearHysteresis: 15,
  /** how often (s) out-of-sight cars are considered for a move */
  relocateEvery: 0.5,
} as const;
