/**
 * Quality tiers — the single source of truth for every scalable rendering and world setting.
 *
 * Other modules import `QUALITY_TIERS[tier]` and read the fields they need; they never copy
 * the numbers. The render lane consumes `resolution`, `targetFps`, `antialias`, `ao`, `shadows`,
 * `shafts`, `reflections`, `headlights`, `bloom` and `environment`; the world lane may consume `world`.
 *
 * Also exports the pure logic used around tiers:
 * - `chooseTier()` picks a tier from a warm-up benchmark (never from adapter info), against each
 *   tier's own frame-rate target;
 * - `createRenderScaleController()` drives the dynamic render scale with hysteresis
 *   (holds the tier's target, reacts faster below the 30 fps floor);
 * - `nextTier()`, `parseTier()`, `readStoredTier()` and `storeTier()` for the Q key and persistence.
 *   A tier the benchmark picked is remembered for a few days only; one the player picked stays.
 */
import { QUALITY_TIER_ORDER, type QualityTierName } from '../app/types';

export type AntiAliasingMode = 'traa' | 'fxaa' | 'smaa';
/** `godrays`: shadow-map raymarched shafts; `radial`: screen-space radial blur of a sun mask. */
export type ShaftMode = 'godrays' | 'radial' | 'off';

export interface AmbientOcclusionSettings {
  /** fraction of the internal resolution GTAO runs at */
  readonly resolutionScale: number;
  readonly samples: number;
  /** view-space radius in metres */
  readonly radius: number;
  readonly temporal: boolean;
}

export interface ShadowSettings {
  readonly cascades: number;
  /** per-cascade shadow map size in texels */
  readonly mapSize: number;
  /** metres from the camera covered by the cascades */
  readonly maxFar: number;
  /** blend between cascades */
  readonly fade: boolean;
  /** PCF filter radius in texels */
  readonly radius: number;
  /**
   * Frames between two renders of each cascade, nearest first. The world is static and a far
   * cascade moves by a fraction of a texel per frame, so only the nearest one needs every frame.
   * The others (and the shaft light's map) are spread over the frames: with shares that add up
   * to one (1/2 + 1/4 + 1/4) every frame renders exactly one of them and carries the same load.
   */
  readonly updateEvery: readonly number[];
}

export interface ShaftSettings {
  readonly mode: ShaftMode;
  /** fraction of the internal resolution the shafts are computed at */
  readonly resolutionScale: number;
  /** raymarch steps (godrays) or radial blur taps (radial) */
  readonly steps: number;
  /** size of the dedicated shaft-light shadow map (godrays only) */
  readonly shadowMapSize: number;
  /** width of the square volume around the focus that can produce shafts, metres (godrays only) */
  readonly extent: number;
  /** bilateral blur sigma; 0 disables the blur */
  readonly blurSigma: number;
  /** frames between two renders of the shaft-light shadow map (godrays only) */
  readonly shadowUpdateEvery: number;
  /**
   * Depth taps per pixel that keep the reduced-resolution shafts from haloing around trunks when
   * they are scaled up (godrays only): 0 = plain bilinear, 4 or 8 = search for a neighbour at the
   * pixel's own depth. Paid at full resolution.
   */
  readonly edgeTaps: 0 | 4 | 8;
}

/** Screen-space reflections on smooth surfaces (puddles, water, paint); the environment fills the rest. */
export interface ReflectionSettings {
  /** fraction of the internal resolution the rays are traced at */
  readonly resolutionScale: number;
  /** linear steps along a ray */
  readonly steps: number;
  /** 0 = take a hit where a step lands; any other value bisects it to the surface (8 steps, three's `traceLinear`) */
  readonly refineSteps: number;
  /** metres a ray travels at most */
  readonly maxDistance: number;
  /** surfaces rougher than this keep their environment reflection */
  readonly maxRoughness: number;
}

export interface HeadlightSettings {
  /** 2: one light per lamp; 1: both lamps merged into one light with a two-lobed pattern */
  readonly beams: 1 | 2;
}

export interface MirrorSettings {
  readonly width: number;
  readonly height: number;
  /** frames between two renders (1 = every frame) */
  readonly every: number;
}

/** Falling rain and the drops on the windscreen (render/rain.ts), in a mood with rain. */
export interface RainSettings {
  /** streaks drawn round the camera (one instanced draw; a downpour shows all of them) */
  readonly streaks: number;
  /** drops on the windscreen in the cockpit view */
  readonly screenDrops: boolean;
}

export interface BloomSettings {
  readonly resolutionScale: number;
  readonly strength: number;
  readonly radius: number;
  /** luminance threshold in pre-exposed scene units */
  readonly threshold: number;
}

export interface WorldQualitySettings {
  /** multiplier on the forest instance density */
  readonly treeDensity: number;
  /** multiplier on LOD switch distances */
  readonly lodDistanceScale: number;
  /** multiplier on ground-cover (leaf litter, ferns) density */
  readonly groundCoverDensity: number;
  /** metres; geometry beyond this may be culled or impostored */
  readonly drawDistance: number;
  /** max texture anisotropy */
  readonly anisotropy: number;
  /** whether the streamed 2k texture variants should be used */
  readonly largeTextures: boolean;
}

export interface QualityTier {
  readonly name: QualityTierName;
  readonly label: string;
  /**
   * GPU cost relative to `high` (= 1), used to predict frame times between tiers. From burst
   * benchmarks of the integrated game and the render sandbox (Chrome, WebGPU, M4, a display with
   * device pixel ratio 2) at each tier's own pixel-ratio cap and render scale 1.
   */
  readonly relativeCost: number;
  readonly resolution: {
    /** cap applied to window.devicePixelRatio */
    readonly maxPixelRatio: number;
    /** dynamic render-scale bounds; the scale multiplies the capped pixel ratio */
    readonly minScale: number;
    readonly maxScale: number;
    /**
     * Down to this scale resolution is given up freely to hold 60 fps; below it only to hold
     * `targetFps`. The performance target is measured at this scale.
     */
    readonly comfortScale: number;
  };
  /** frame rate the dynamic render scale defends once it has given up resolution down to the comfort scale */
  readonly targetFps: number;
  /** frame rate the automatic choice requires of this tier at its comfort scale */
  readonly autoFps: number;
  readonly antialias: AntiAliasingMode;
  /** null = no ambient occlusion pass */
  readonly ao: AmbientOcclusionSettings | null;
  readonly shadows: ShadowSettings;
  readonly shafts: ShaftSettings;
  /** null = reflections come from the environment alone */
  readonly reflections: ReflectionSettings | null;
  readonly headlights: HeadlightSettings;
  /**
   * The mirrors' view behind the car while the camera is in the cabin (render/rear-view.ts): its
   * size in pixels and how often it is rendered. null: the mirrors reflect the environment.
   */
  readonly mirrors: MirrorSettings | null;
  readonly rain: RainSettings;
  /** null = no bloom */
  readonly bloom: BloomSettings | null;
  readonly environment: { readonly pmremSize: number };
  readonly world: WorldQualitySettings;
}

const BLOOM: BloomSettings = { resolutionScale: 0.5, strength: 0.3, radius: 0.55, threshold: 2.2 };

function freezeDeep<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) freezeDeep((value as Record<string, unknown>)[key]);
    Object.freeze(value);
  }
  return value;
}

/**
 * The tier table. Frozen: read it, never mutate or copy it.
 *
 * Tuned for an Apple M4 in Chrome on WebGPU at 1440x900 CSS px and device pixel ratio 2: medium
 * holds 60 fps and high 45 fps or better at a render scale of 0.8 or more (docs/perf.md).
 */
export const QUALITY_TIERS: Readonly<Record<QualityTierName, QualityTier>> = freezeDeep({
  low: {
    name: 'low',
    label: 'Low',
    // relative costs from bursts of the same still views at render scale 0.8, M4 at full power
    // (Low Power Mode off), 2026-12-22: low 2.1 to 2.7 ms, medium 4.9 to 6.2, high 13 to 19.1
    relativeCost: 0.15,
    resolution: { maxPixelRatio: 1, minScale: 0.5, maxScale: 1, comfortScale: 0.7 },
    targetFps: 60,
    autoFps: 60,
    antialias: 'fxaa',
    ao: null,
    shadows: { cascades: 2, mapSize: 1024, maxFar: 90, fade: false, radius: 1.5, updateEvery: [1, 3] },
    shafts: { mode: 'radial', resolutionScale: 0.5, steps: 32, shadowMapSize: 0, extent: 0, blurSigma: 0, shadowUpdateEvery: 1, edgeTaps: 0 },
    reflections: null,
    headlights: { beams: 1 },
    mirrors: null,
    rain: { streaks: 7000, screenDrops: true },
    bloom: { ...BLOOM, resolutionScale: 0.35 },
    environment: { pmremSize: 128 },
    world: { treeDensity: 0.6, lodDistanceScale: 0.6, groundCoverDensity: 0.4, drawDistance: 350, anisotropy: 2, largeTextures: false },
  },
  medium: {
    name: 'medium',
    label: 'Medium',
    relativeCost: 0.33,
    resolution: { maxPixelRatio: 1.5, minScale: 0.6, maxScale: 1, comfortScale: 0.8 },
    targetFps: 60,
    autoFps: 60,
    antialias: 'traa',
    // Medium gives up the two costliest effects (measured on the M4: ambient occlusion about 1 ms,
    // screen-space reflections 1 to 1.5 ms with their composite, at 1728 x 1080). Without the
    // reflections the road is evenly damp, with no puddles (render/surface-hints.ts): the cheaper
    // reflections drew them as pale outlines round dark holes.
    ao: null,
    shadows: { cascades: 3, mapSize: 1536, maxFar: 160, fade: true, radius: 2, updateEvery: [1, 2, 4] },
    shafts: { mode: 'godrays', resolutionScale: 0.25, steps: 16, shadowMapSize: 512, extent: 110, blurSigma: 2, shadowUpdateEvery: 4, edgeTaps: 0 },
    reflections: null,
    headlights: { beams: 1 },
    mirrors: { width: 320, height: 128, every: 2 },
    rain: { streaks: 14000, screenDrops: true },
    bloom: BLOOM,
    environment: { pmremSize: 256 },
    world: { treeDensity: 0.8, lodDistanceScale: 0.8, groundCoverDensity: 0.7, drawDistance: 500, anisotropy: 4, largeTextures: false },
  },
  high: {
    name: 'high',
    label: 'High',
    relativeCost: 1,
    resolution: { maxPixelRatio: 2, minScale: 0.6, maxScale: 1, comfortScale: 0.8 },
    targetFps: 45,
    // The automatic choice asks 60 fps of high, not its 45: a machine that only just holds 45
    // at a cool start does not hold it for long. On the fanless M4 at full power high ran at 52 to
    // 60 fps at 0.8 from cold, then the same view cost 35 % more after three minutes and the
    // render scale fell to 0.6 or 0.7, where medium holds a steady 60 at 0.9 or more. A player who
    // picks high with Q keeps it.
    autoFps: 60,
    antialias: 'traa',
    // measured on the M4 at 2304 x 1440: ambient occlusion 3.5 ms at half resolution and 8 samples,
    // reflections 4 to 6 ms, shafts 3 to 4.5 ms. Ambient occlusion at 0.4 and 6 samples speckled
    // the cabin seen through the glass in motion, and reflections at 0.4 and 12 steps blotched the
    // car's clear coat (test-results/perf/speck-*), so those two stay as they were; the shafts are
    // cheaper (0.25 of the resolution, 18 steps, a 512 map, no edge search: no visible change)
    ao: { resolutionScale: 0.5, samples: 8, radius: 0.8, temporal: true },
    shadows: { cascades: 3, mapSize: 2048, maxFar: 240, fade: true, radius: 2.5, updateEvery: [1, 2, 4] },
    shafts: { mode: 'godrays', resolutionScale: 0.25, steps: 18, shadowMapSize: 512, extent: 120, blurSigma: 2, shadowUpdateEvery: 4, edgeTaps: 0 },
    reflections: { resolutionScale: 0.5, steps: 16, refineSteps: 8, maxDistance: 60, maxRoughness: 0.36 },
    headlights: { beams: 2 },
    mirrors: { width: 400, height: 160, every: 2 },
    rain: { streaks: 20000, screenDrops: true },
    bloom: BLOOM,
    environment: { pmremSize: 256 },
    world: { treeDensity: 1, lodDistanceScale: 1, groundCoverDensity: 1, drawDistance: 700, anisotropy: 8, largeTextures: true },
  },
  ultra: {
    name: 'ultra',
    label: 'Ultra',
    relativeCost: 1.25,
    resolution: { maxPixelRatio: 2, minScale: 0.75, maxScale: 1, comfortScale: 0.9 },
    targetFps: 30,
    // a tier nobody asked for should still be smooth: ultra is chosen only where it holds 60
    autoFps: 60,
    antialias: 'traa',
    ao: { resolutionScale: 0.5, samples: 12, radius: 0.9, temporal: true },
    shadows: { cascades: 4, mapSize: 2048, maxFar: 320, fade: true, radius: 3, updateEvery: [1, 1, 2, 4] },
    shafts: { mode: 'godrays', resolutionScale: 0.5, steps: 36, shadowMapSize: 2048, extent: 150, blurSigma: 3, shadowUpdateEvery: 4, edgeTaps: 8 },
    reflections: { resolutionScale: 0.75, steps: 28, refineSteps: 8, maxDistance: 90, maxRoughness: 0.46 },
    headlights: { beams: 2 },
    mirrors: { width: 480, height: 192, every: 1 },
    rain: { streaks: 24000, screenDrops: true },
    bloom: BLOOM,
    environment: { pmremSize: 512 },
    world: { treeDensity: 1.25, lodDistanceScale: 1.4, groundCoverDensity: 1.3, drawDistance: 1000, anisotropy: 16, largeTextures: true },
  },
});

/** 60 fps */
export const TARGET_FRAME_MS = 1000 / 60;
/** 30 fps: below this the render scale reacts faster */
export const FLOOR_FRAME_MS = 1000 / 30;

export function isQualityTierName(value: unknown): value is QualityTierName {
  return typeof value === 'string' && (QUALITY_TIER_ORDER as readonly string[]).includes(value);
}

/** Q key: low → medium → high → ultra → low. */
export function nextTier(tier: QualityTierName): QualityTierName {
  const index = QUALITY_TIER_ORDER.indexOf(tier);
  return QUALITY_TIER_ORDER[(index + 1) % QUALITY_TIER_ORDER.length] ?? 'high';
}

/** The tier below, or null at the bottom. */
export function lowerTier(tier: QualityTierName): QualityTierName | null {
  const index = QUALITY_TIER_ORDER.indexOf(tier);
  return index > 0 ? (QUALITY_TIER_ORDER[index - 1] ?? null) : null;
}

/** Parses a user/URL/storage value; returns null for anything that isn't a tier name. */
export function parseTier(value: unknown): QualityTierName | null {
  if (typeof value !== 'string') return null;
  const normalised = value.trim().toLowerCase();
  return isQualityTierName(normalised) ? normalised : null;
}

export const TIER_STORAGE_KEY = 'strada.qualityTier';
/** who chose the stored tier and when: `user` or `auto:<epoch ms>` */
export const TIER_SOURCE_STORAGE_KEY = 'strada.qualityTierSource';
/** A tier the benchmark picked is measured again after this long: one bad moment must not stick. */
export const AUTO_TIER_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

export type TierSource = 'user' | 'auto';

type TierStorage = Pick<Storage, 'getItem' | 'setItem'>;

function defaultStorage(): TierStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * The remembered tier, or null (also when storage is unavailable or throws). A tier the player
 * chose is kept for good; one the benchmark chose expires after AUTO_TIER_MAX_AGE_MS, so the next
 * visit measures again. A tier stored without a source (older builds) counts as the player's.
 */
export function readStoredTier(storage: TierStorage | null = defaultStorage(), nowMs: number = Date.now()): QualityTierName | null {
  if (storage === null) return null;
  try {
    const tier = parseTier(storage.getItem(TIER_STORAGE_KEY));
    if (tier === null) return null;
    const source = storage.getItem(TIER_SOURCE_STORAGE_KEY);
    if (typeof source === 'string' && source.startsWith('auto:')) {
      const at = Number(source.slice(5));
      if (!Number.isFinite(at) || nowMs - at > AUTO_TIER_MAX_AGE_MS || nowMs < at) return null;
    }
    return tier;
  } catch {
    return null;
  }
}

/**
 * Persists the tier; silently ignores unavailable or full storage. `source` says who chose it:
 * the default is the benchmark (`auto`), the Q key and the settings pass `user`.
 */
export function storeTier(tier: QualityTierName, storage: TierStorage | null = defaultStorage(), source: TierSource = 'auto', nowMs: number = Date.now()): void {
  if (storage === null) return;
  try {
    storage.setItem(TIER_STORAGE_KEY, tier);
    storage.setItem(TIER_SOURCE_STORAGE_KEY, source === 'user' ? 'user' : `auto:${Math.round(nowMs)}`);
  } catch {
    // private mode, blocked storage or quota: the tier simply isn't remembered
  }
}

// ---------------------------------------------------------------------------------------------
// Warm-up benchmark → tier
// ---------------------------------------------------------------------------------------------

export interface ChooseTierOptions {
  /** tier the samples were measured at (default 'high') */
  readonly benchmarkTier?: QualityTierName;
  /** frame budget in ms for every tier; default: each tier's own `autoFps` */
  readonly targetMs?: number;
  /** fraction of the budget a predicted frame may use (default 0.9) */
  readonly headroom?: number;
  /** fraction of the earliest samples discarded as warm-up (default 0.2) */
  readonly discardFraction?: number;
  /**
   * `burst`: ms per frame of frames rendered back to back (throughput; other work on the machine
   *   only ever adds to it, so the fastest burst is the honest one).
   * `gpu`: GPU timestamp durations (not vsync-quantised).
   * `frame` (default): requestAnimationFrame deltas, which sit on the refresh interval while
   *   the GPU keeps up, so a run that holds the budget keeps the benchmark tier.
   */
  readonly source?: 'burst' | 'gpu' | 'frame';
}

/** Linear-interpolated percentile of an ascending-sorted array, p in [0, 1]. */
export function percentile(sortedAscending: readonly number[], p: number): number {
  const n = sortedAscending.length;
  if (n === 0) return Number.NaN;
  const clampedP = Math.min(1, Math.max(0, p));
  const position = clampedP * (n - 1);
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const a = sortedAscending[lower] ?? 0;
  const b = sortedAscending[upper] ?? a;
  return a + (b - a) * (position - lower);
}

const MIN_BENCHMARK_SAMPLES = 8;
const MIN_BURST_SAMPLES = 2;
/** share of a frame's GPU time that follows the pixel count (the rest is geometry and shadows) */
export const PIXEL_BOUND_SHARE = 0.65;

/**
 * Frame time at `scale` relative to scale 1, for a frame whose cost is PIXEL_BOUND_SHARE pixels.
 */
export function scaleCostFactor(scale: number): number {
  const s = Math.min(1, Math.max(0, scale));
  return 1 - PIXEL_BOUND_SHARE + PIXEL_BOUND_SHARE * s * s;
}

/**
 * Picks the highest tier that holds the frame rate asked of it (`autoFps`) at its comfort render scale.
 * The prediction scales the measurement by each tier's `relativeCost`: the 75th-percentile
 * sample for `gpu` and `frame`, the fastest sample for `burst`.
 * Returns 'medium' when there are too few valid samples to judge.
 */
export function chooseTier(frameTimesMs: readonly number[], options: ChooseTierOptions = {}): QualityTierName {
  const benchmarkTier = options.benchmarkTier ?? 'high';
  const headroom = options.headroom ?? 0.9;
  const source = options.source ?? 'frame';
  const discardFraction = source === 'burst' ? 0 : Math.min(0.9, Math.max(0, options.discardFraction ?? 0.2));

  const valid = frameTimesMs.filter((ms) => Number.isFinite(ms) && ms > 0 && ms < 10_000);
  const kept = valid.slice(Math.floor(valid.length * discardFraction));
  if (kept.length < (source === 'burst' ? MIN_BURST_SAMPLES : MIN_BENCHMARK_SAMPLES)) return 'medium';

  const sorted = [...kept].sort((a, b) => a - b);
  const measured = source === 'burst' ? (sorted[0] ?? Number.NaN) : percentile(sorted, 0.75);
  const benchCost = QUALITY_TIERS[benchmarkTier].relativeCost;

  let best: QualityTierName = 'low';
  for (const name of QUALITY_TIER_ORDER) {
    const tier = QUALITY_TIERS[name];
    const budget = options.targetMs ?? 1000 / tier.autoFps;
    // the dynamic render scale may sit at the comfort scale to hold the target
    const predicted = ((measured * tier.relativeCost) / benchCost) * scaleCostFactor(tier.resolution.comfortScale);
    if (predicted <= budget * headroom) best = name;
  }

  // rAF deltas cannot go below the refresh interval: a run that holds the budget proves the
  // benchmark tier is sustainable even though its quantised samples leave no visible headroom.
  if (source === 'frame' && measured <= (options.targetMs ?? TARGET_FRAME_MS) * 1.12) {
    const rank = (t: QualityTierName): number => QUALITY_TIER_ORDER.indexOf(t);
    if (rank(best) < rank(benchmarkTier)) best = benchmarkTier;
  }
  return best;
}

// ---------------------------------------------------------------------------------------------
// Dynamic render scale with hysteresis
// ---------------------------------------------------------------------------------------------

export interface RenderScaleControllerOptions {
  readonly min: number;
  readonly max: number;
  /** defaults to max */
  readonly initial?: number;
  /** frame time held while the scale is above `comfort` (default 60 fps) */
  readonly targetMs?: number;
  /**
   * Scale below which the controller settles for `relaxedMs`: it gives up resolution freely down
   * to here to hold `targetMs`, and below it only to hold `relaxedMs`. Defaults to `min`.
   */
  readonly comfort?: number;
  /** frame time held at and below the comfort scale (default: targetMs) */
  readonly relaxedMs?: number;
  readonly floorMs?: number;
  /** scales are quantised to this step to limit render-target reallocations (default 0.05) */
  readonly quantum?: number;
}

export interface RenderScaleController {
  readonly scale: number;
  /** smoothed load (ms) the controller is reacting to */
  readonly smoothedMs: number;
  /** true while the scale is at its minimum and frames stay slower than the 30 fps floor */
  readonly struggling: boolean;
  /**
   * Feeds one frame. `gpuMs` (when available) is preferred because it is not vsync-quantised.
   * Returns true when the scale changed.
   */
  update(frameMs: number, gpuMs: number | null, nowMs: number): boolean;
  /** clears the history, e.g. after a tier change or a pause; optionally sets a new scale */
  reset(scale?: number): void;
  setBounds(min: number, max: number): void;
  /** new targets, e.g. after a tier change */
  setTargets(targets: { targetMs?: number; comfort?: number; relaxedMs?: number }): void;
}

const OVER_BUDGET = 1.06;
/**
 * GPU time below which a frame is taken to have room for more pixels. Not much lower: a GPU that
 * has slack clocks itself down (Apple's do so strongly, more so in Low Power Mode), so the time a
 * frame measures stretches towards the frame interval without any frame being late. Measured on
 * an M4 at Low: 13 to 14 ms per frame in the 60 Hz loop for work that takes 5 ms back to back.
 */
const UNDER_BUDGET = 0.97;
/**
 * GPU time this far over the budget is too much whatever the clock: the scale comes down even
 * before frames are seen to be late (the frames would follow).
 */
const GPU_FAR_OVER_BUDGET = 1.35;
const DECREASE_AFTER_MS = 300;
const DECREASE_AFTER_CRITICAL_MS = 100;
const INCREASE_AFTER_MS = 1500;
const COOLDOWN_AFTER_DECREASE_MS = 600;
const COOLDOWN_AFTER_INCREASE_MS = 1000;
const STRUGGLING_AFTER_MS = 3000;
const EMA_ALPHA = 0.12;
/**
 * A scale the controller had to leave because frames were late is not tried again for this long,
 * and twice as long after each further failure (up to the cap): one probe that fails costs a few
 * late frames, and the next one waits.
 */
const RETRY_AFTER_MS = 20_000;
/** a scale reached on the way down counts as failed only if it was held this long */
const HELD_MS = 2000;
/**
 * After a reset (the start of the drive, a tier change) frames that are late but faster than 30 fps
 * do not lower the scale for this long: shaders still compile and the 2k textures stream in, and
 * the hitches say nothing about what the GPU can hold.
 */
const GRACE_MS = 6000;
const RETRY_AFTER_MAX_MS = 320_000;
/**
 * Climbing without the GPU time's word. A GPU that has slack clocks itself down until the frame
 * fills the interval (Apple's do so strongly), so at a low scale its time reads close to the budget
 * and never shows the room there is: the controller then sat at Medium's 0.6 floor for minutes at
 * a steady 60 fps (lead's check, 2026-12-23 00:20). Frames that stay on time this long are taken as
 * room enough to try one step up (a probe); a probe that makes frames late is undone within
 * DECREASE_AFTER_MS and remembered like any failed climb.
 */
const PROBE_AFTER_MS = 3000;
/**
 * A probe does not go back to a scale the controller stepped down from in the last this many
 * milliseconds, twice as long after each probe there that failed: a load genuinely near the budget
 * costs one probe every half minute at first and fewer later, a start-up hitch costs nothing.
 */
const PROBE_RETRY_MS = 25_000;

/** Controller options that hold a tier's targets. */
export function renderScaleOptionsFor(tier: QualityTier): RenderScaleControllerOptions {
  return {
    min: tier.resolution.minScale,
    max: tier.resolution.maxScale,
    comfort: tier.resolution.comfortScale,
    targetMs: Math.min(TARGET_FRAME_MS, 1000 / tier.targetFps),
    relaxedMs: 1000 / tier.targetFps,
  };
}

export function createRenderScaleController(options: RenderScaleControllerOptions): RenderScaleController {
  let targetMs = options.targetMs ?? TARGET_FRAME_MS;
  let relaxedMs = Math.max(targetMs, options.relaxedMs ?? targetMs);
  const floorMs = options.floorMs ?? FLOOR_FRAME_MS;
  const quantum = options.quantum ?? 0.05;
  let min = options.min;
  let max = Math.max(options.min, options.max);
  let comfort = Math.min(max, Math.max(min, options.comfort ?? min));

  const tidy = (s: number): number => Math.round(s * 1e4) / 1e4;
  const quantise = (s: number): number => tidy(Math.round(s / quantum) * quantum);
  const clampScale = (s: number): number => tidy(Math.min(max, Math.max(min, s)));

  let scale = clampScale(quantise(options.initial ?? max));
  /** smoothed load: GPU time when measured, otherwise the frame time */
  let ema = Number.NaN;
  /** smoothed frame time (rAF deltas): what the player sees */
  let frameEma = Number.NaN;
  let overSince = Number.NaN;
  let underSince = Number.NaN;
  let criticalAtMinSince = Number.NaN;
  let cooldownUntil = Number.NEGATIVE_INFINITY;
  let struggling = false;
  /** scales left because frames were late: when, and how often (keyed by scale × 1e4) */
  const failed = new Map<number, { at: number; count: number }>();
  /**
   * How the current scale was reached and when: a scale climbed to is a probe, and leaving it is a
   * failure to remember; one passed on the way down (a burst of hitches as textures stream in after
   * the start) is only remembered if it was held for a while.
   */
  let climbed = false;
  let enteredAt = Number.NaN;
  /** end of the grace period after a reset (NaN: armed, starts with the next frame; -Infinity: none) */
  let graceUntil = Number.NEGATIVE_INFINITY;
  const key = (s: number): number => Math.round(s * 1e4);
  const mayTry = (s: number, nowMs: number): boolean => {
    const f = failed.get(key(s));
    if (f === undefined) return true;
    return nowMs - f.at >= Math.min(RETRY_AFTER_MAX_MS, RETRY_AFTER_MS * 2 ** (f.count - 1));
  };
  /** when the controller last stepped down from a scale (keyed by scale × 1e4) */
  const left = new Map<number, number>();
  /** a probe (a climb on frame times alone) to scale `s` is allowed now */
  const mayProbe = (s: number, nowMs: number): boolean => {
    const at = left.get(key(s));
    if (at === undefined) return true;
    const failures = failed.get(key(s))?.count ?? 0;
    return nowMs - at >= Math.min(RETRY_AFTER_MAX_MS, PROBE_RETRY_MS * 2 ** failures);
  };
  /** since when frames have been on time (probes), and since when the GPU time has also shown room */
  let onTimeSince = Number.NaN;

  const clearTimers = (): void => {
    overSince = Number.NaN;
    underSince = Number.NaN;
    onTimeSince = Number.NaN;
  };

  return {
    get scale() {
      return scale;
    },
    get smoothedMs() {
      return ema;
    },
    get struggling() {
      return struggling;
    },
    update(frameMs: number, gpuMs: number | null, nowMs: number): boolean {
      // ignore pauses (tab switches, breakpoints, long tasks): they say nothing about the GPU
      if (Number.isFinite(frameMs) && frameMs > 250) return false;
      const frame = Number.isFinite(frameMs) && frameMs > 0 ? frameMs : null;
      const gpu = gpuMs !== null && Number.isFinite(gpuMs) && gpuMs > 0 && gpuMs <= 250 ? gpuMs : null;
      const load = gpu ?? frame;
      if (load === null) return false;
      // the scale in force since the last reset counts from the first frame it is seen
      if (Number.isNaN(enteredAt)) enteredAt = nowMs;
      if (Number.isNaN(graceUntil)) graceUntil = nowMs + GRACE_MS;

      ema = Number.isNaN(ema) ? load : ema + (load - ema) * EMA_ALPHA;
      if (frame !== null) frameEma = Number.isNaN(frameEma) ? frame : frameEma + (frame - frameEma) * EMA_ALPHA;
      /** how long frames really take; the load when no frame time was given */
      const late = Number.isNaN(frameEma) ? ema : frameEma;

      // floor tracking (independent of cooldown): frames at the minimum scale slower than 30 fps
      if (scale <= min + 1e-6 && late > floorMs) {
        if (Number.isNaN(criticalAtMinSince)) criticalAtMinSince = nowMs;
        struggling = nowMs - criticalAtMinSince >= STRUGGLING_AFTER_MS;
      } else {
        criticalAtMinSince = Number.NaN;
        struggling = false;
      }

      if (nowMs < cooldownUntil) return false;

      // above the comfort scale resolution is traded freely for the full target; at and below
      // it only the relaxed target is defended
      const budget = scale > comfort + 1e-6 ? targetMs : relaxedMs;
      // Down when frames are late, or when the GPU time is far beyond what a clock that had come
      // down could explain. A GPU time just over the budget with frames on time is a GPU that has
      // slowed its clock to fit the frame: nothing to correct.
      const framesLate = late > budget * OVER_BUDGET && (nowMs >= graceUntil || late > floorMs);
      // ...but only while frames are at least a little slow: a GPU time far beyond the frame times
      // actually delivered cannot be real (a timer that reads wrong, as WebGL2's can)
      const gpuFarOver = gpu !== null && ema > budget * GPU_FAR_OVER_BUDGET && late > budget;
      if (framesLate || gpuFarOver) {
        underSince = Number.NaN;
        onTimeSince = Number.NaN;
        if (Number.isNaN(overSince)) overSince = nowMs;
        // how far over: the late frames, or the GPU time when that alone is far over
        const worst = Math.max(framesLate ? late : 0, gpuFarOver ? ema : 0);
        const wait = worst > floorMs ? DECREASE_AFTER_CRITICAL_MS : DECREASE_AFTER_MS;
        if (nowMs - overSince >= wait && scale > min + 1e-6) {
          // GPU time ~ pixel count ~ scale², so the scale moves with the square root of the ratio.
          // The GPU time says how far over the frame is; a late frame's delta does not (vsync
          // rounds it up to the next interval), so without a GPU time the step is the frame's
          const over = gpu !== null ? ema : worst;
          const factor = Math.min(0.95, Math.max(0.8, Math.sqrt(budget / Math.max(over, budget * OVER_BUDGET))));
          const stepped = Math.floor((scale * factor) / quantum + 1e-6) * quantum;
          let next = clampScale(Math.min(scale - quantum, stepped));
          // do not jump past the comfort scale in one go: the budget relaxes there
          if (scale > comfort + 1e-6 && next < comfort) next = clampScale(quantise(comfort));
          if (next < scale - 1e-6) {
            const ratio = next / scale;
            // remembered, so the controller does not come straight back to a scale that failed
            if (climbed || nowMs - enteredAt >= HELD_MS) {
              const f = failed.get(key(scale));
              failed.set(key(scale), { at: nowMs, count: (f?.count ?? 0) + 1 });
            }
            climbed = false;
            enteredAt = nowMs;
            left.set(key(scale), nowMs);
            scale = next;
            ema *= ratio * ratio;
            frameEma = Math.max(budget, frameEma * ratio * ratio);
            cooldownUntil = nowMs + COOLDOWN_AFTER_DECREASE_MS;
            clearTimers();
            return true;
          }
        }
        return false;
      }

      overSince = Number.NaN;
      // going up must not land in a band with a tighter budget than the load can meet
      const nextUp = clampScale(quantise(scale + quantum));
      const budgetUp = nextUp > comfort + 1e-6 ? targetMs : relaxedMs;
      const onTime = late <= budgetUp * 1.03;
      // headroom: the GPU time leaves room, and frames are on time
      const room = onTime && ema < budgetUp * UNDER_BUDGET;
      // or frames on time with a GPU time that a clock come down could explain (a probe)
      const probe = onTime && ema < budgetUp * GPU_FAR_OVER_BUDGET;
      if (room) {
        if (Number.isNaN(underSince)) underSince = nowMs;
      } else underSince = Number.NaN;
      if (probe) {
        if (Number.isNaN(onTimeSince)) onTimeSince = nowMs;
      } else onTimeSince = Number.NaN;
      if (room || probe) {
        const ready = (room && nowMs - underSince >= INCREASE_AFTER_MS) || (nowMs - onTimeSince >= PROBE_AFTER_MS && mayProbe(nextUp, nowMs));
        if (ready && scale < max - 1e-6 && mayTry(nextUp, nowMs)) {
          if (nextUp > scale + 1e-6) {
            const ratio = nextUp / scale;
            climbed = true;
            enteredAt = nowMs;
            scale = nextUp;
            ema *= ratio * ratio;
            cooldownUntil = nowMs + COOLDOWN_AFTER_INCREASE_MS;
            clearTimers();
            return true;
          }
        }
      }
      return false;
    },
    reset(newScale?: number): void {
      if (newScale !== undefined) scale = clampScale(quantise(newScale));
      ema = Number.NaN;
      frameEma = Number.NaN;
      failed.clear();
      left.clear();
      climbed = false;
      enteredAt = Number.NaN;
      graceUntil = Number.NaN;
      clearTimers();
      criticalAtMinSince = Number.NaN;
      struggling = false;
      cooldownUntil = Number.NEGATIVE_INFINITY;
    },
    setBounds(newMin: number, newMax: number): void {
      min = newMin;
      max = Math.max(newMin, newMax);
      comfort = Math.min(max, Math.max(min, comfort));
      scale = clampScale(scale);
    },
    setTargets(targets: { targetMs?: number; comfort?: number; relaxedMs?: number }): void {
      if (targets.targetMs !== undefined && targets.targetMs > 0) targetMs = targets.targetMs;
      if (targets.relaxedMs !== undefined && targets.relaxedMs > 0) relaxedMs = targets.relaxedMs;
      relaxedMs = Math.max(targetMs, relaxedMs);
      if (targets.comfort !== undefined) comfort = Math.min(max, Math.max(min, targets.comfort));
    },
  };
}
