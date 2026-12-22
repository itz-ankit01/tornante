/**
 * Pure boot and game-loop helpers for src/main.ts (unit-tested in Node, no DOM or GPU):
 *
 * - URL options: `?renderer=webgl2`, `?tier=low|medium|high|ultra|auto`, plus `?d=<metres>`,
 *   `?camera=tpv|fpv|roadside`, `?autopilot=1` and `?hud=0` for sharing a view and for tests.
 * - Device-loss resume state (review decision R4), kept in sessionStorage across one reload.
 * - Control arbitration between the player and the autopilot (review decision R5).
 * - Road tracking (arc length, lateral offset, distance travelled across the loop seam) for
 *   the R key, the HUD and diagnostics, and automatic recovery when the car is lost.
 * - Loading-screen phases and user-facing error text.
 */
import { CAMERA_MODES, type Autopilot, type CameraMode, type Controls, type QualityTierName, type RenderBackend, type RoadPath, type SceneData, type Vec3, type VehicleState } from './types';
import { parseTier } from '../config/quality';

// ---------------------------------------------------------------------------------------------
// URL options
// ---------------------------------------------------------------------------------------------

export interface BootOptions {
  /** `?renderer=webgl2` forces the WebGL2 backend (review decision R2) */
  readonly forceWebGL: boolean;
  /** `?tier=` wins, then the tier last chosen with Q, otherwise the warm-up benchmark decides */
  readonly tier: QualityTierName | 'auto';
  /**
   * Tier the world is built with. Forest density and LOD distances are fixed when the world is
   * built; with 'auto' the benchmark runs only once the world exists, so it is built at
   * AUTO_WORLD_TIER.
   */
  readonly worldTier: QualityTierName;
  /** `?d=` starting distance along the road, metres (null = the scene's spawn point) */
  readonly spawnDistance: number | null;
  /** `?camera=` initial camera (null = chase) */
  readonly camera: CameraMode | null;
  /** `?autopilot=1` engages the autopilot as soon as the drive starts */
  readonly autopilot: boolean;
  /** `?hud=0` starts with the drive HUD hidden (H shows it) */
  readonly hud: boolean;
}

/**
 * World tier used when the render tier is picked by the benchmark (a first visit). Medium, the
 * tier most machines land on: a world built at high under a render tier the benchmark then lowered
 * carried high's planting into medium or low, missed their frame rate and was stepped down to low
 * (measured on the M4, 2026-12-22). From the next visit the world matches the stored tier.
 */
export const AUTO_WORLD_TIER: QualityTierName = 'medium';

function flag(value: string | null): boolean {
  if (value === null) return false;
  const v = value.trim().toLowerCase();
  return v === '' || v === '1' || v === 'true' || v === 'yes' || v === 'on';
}

export function parseBootOptions(search: string, storedTier: QualityTierName | null): BootOptions {
  const params = new URLSearchParams(search);
  const renderer = (params.get('renderer') ?? '').trim().toLowerCase();
  const forceWebGL = renderer === 'webgl2' || renderer === 'webgl';

  const tierParam = params.get('tier');
  const explicitAuto = tierParam !== null && tierParam.trim().toLowerCase() === 'auto';
  const tier: QualityTierName | 'auto' = explicitAuto ? 'auto' : (parseTier(tierParam) ?? storedTier ?? 'auto');

  const d = params.get('d');
  const parsedDistance = d === null || d.trim() === '' ? Number.NaN : Number(d);
  const cameraParam = (params.get('camera') ?? '').trim().toLowerCase();
  const camera = (CAMERA_MODES as readonly string[]).includes(cameraParam) ? (cameraParam as CameraMode) : null;

  return {
    forceWebGL,
    tier,
    worldTier: tier === 'auto' ? AUTO_WORLD_TIER : tier,
    spawnDistance: Number.isFinite(parsedDistance) ? parsedDistance : null,
    camera,
    autopilot: flag(params.get('autopilot')),
    hud: params.get('hud') === null ? true : flag(params.get('hud')),
  };
}

/**
 * Look-tuning overrides for dev builds only: `?sunAz=<deg>&sunEl=<deg>` move the sun without
 * editing config/scene-autumn.ts. Returns `scene` itself when nothing valid is given.
 */
export function applySceneOverrides(scene: SceneData, search: string): SceneData {
  const params = new URLSearchParams(search);
  const read = (key: string, min: number, max: number): number | null => {
    const raw = params.get(key);
    if (raw === null || raw.trim() === '') return null;
    const value = Number(raw);
    return Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : null;
  };
  const azimuthDeg = read('sunAz', -360, 360);
  const elevationDeg = read('sunEl', 1, 89);
  if (azimuthDeg === null && elevationDeg === null) return scene;
  return {
    ...scene,
    sun: {
      ...scene.sun,
      azimuthDeg: azimuthDeg ?? scene.sun.azimuthDeg,
      elevationDeg: elevationDeg ?? scene.sun.elevationDeg,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Device-loss resume (R4)
// ---------------------------------------------------------------------------------------------

export const RESUME_STORAGE_KEY = 'strada.resume';
/** a resume record older than this is ignored (it belongs to an abandoned reload) */
export const RESUME_MAX_AGE_MS = 10 * 60 * 1000;

export interface ResumeState {
  /** arc length of the car on the road, metres */
  readonly distance: number;
  readonly camera: CameraMode;
  readonly autopilot: boolean;
  /** the camera view the player had chosen (camera/views.ts), when there was one */
  readonly view?: string;
}

interface ResumeRecord extends ResumeState {
  readonly v: 1;
  readonly savedAt: number;
}

export function encodeResume(state: ResumeState, nowMs: number): string {
  const record: ResumeRecord = { v: 1, savedAt: nowMs, distance: state.distance, camera: state.camera, autopilot: state.autopilot, ...(state.view !== undefined ? { view: state.view } : {}) };
  return JSON.stringify(record);
}

/** Validates a stored record; anything malformed, stale or from the future yields null. */
export function decodeResume(raw: string | null, nowMs: number, maxAgeMs = RESUME_MAX_AGE_MS): ResumeState | null {
  if (raw === null || raw === '') return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const r = value as Partial<Record<keyof ResumeRecord, unknown>>;
  if (r.v !== 1) return null;
  if (typeof r.savedAt !== 'number' || !Number.isFinite(r.savedAt)) return null;
  const age = nowMs - r.savedAt;
  if (age < -60_000 || age > maxAgeMs) return null;
  if (typeof r.distance !== 'number' || !Number.isFinite(r.distance)) return null;
  if (typeof r.camera !== 'string' || !(CAMERA_MODES as readonly string[]).includes(r.camera)) return null;
  const base = { distance: r.distance, camera: r.camera as CameraMode, autopilot: r.autopilot === true };
  return typeof r.view === 'string' && r.view !== '' ? { ...base, view: r.view } : base;
}

/** Minimal Storage surface (sessionStorage in the browser, a fake in tests). */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Reads and removes the resume record (a resume applies to exactly one reload). */
export function takeResume(store: KeyValueStore | null, nowMs: number): ResumeState | null {
  if (store === null) return null;
  try {
    const raw = store.getItem(RESUME_STORAGE_KEY);
    store.removeItem(RESUME_STORAGE_KEY);
    return decodeResume(raw, nowMs);
  } catch {
    return null; // storage blocked: start fresh
  }
}

/** Best effort: returns false when storage is unavailable. */
export function saveResume(store: KeyValueStore | null, state: ResumeState, nowMs: number): boolean {
  if (store === null) return false;
  try {
    store.setItem(RESUME_STORAGE_KEY, encodeResume(state, nowMs));
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Player / autopilot arbitration (R5)
// ---------------------------------------------------------------------------------------------

export interface ControlDecision {
  readonly controls: Controls;
  /** true on the step where the player took over (the HUD flashes "Autopilot off") */
  readonly disengaged: boolean;
}

/**
 * One fixed step's controls. While the autopilot is engaged it drives; steering beyond its dead
 * zone or any braking hands control back to the player at once (R5), throttle alone does not.
 * The player's throttle is not merged while engaged: the autopilot's curvature speed limit is
 * what keeps it on the road.
 */
export function arbitrateControls(player: Controls, autopilot: Autopilot, state: () => VehicleState): ControlDecision {
  if (!autopilot.engaged) return { controls: player, disengaged: false };
  if (autopilot.shouldDisengage(player)) {
    autopilot.engaged = false;
    return { controls: player, disengaged: true };
  }
  return { controls: autopilot.compute(state()), disengaged: false };
}

// ---------------------------------------------------------------------------------------------
// Road tracking
// ---------------------------------------------------------------------------------------------

export interface RoadFix {
  /** arc length of the closest road point, metres */
  readonly distance: number;
  /** signed metres from the centre line, positive = right */
  readonly lateral: number;
}

export interface RoadTracker {
  /** last fix */
  readonly distance: number;
  readonly lateral: number;
  /** signed road distance covered since the last reset, unwrapped across a closed loop's seam */
  readonly travelled: number;
  /** largest |lateral| seen since the last reset */
  readonly maxAbsLateral: number;
  update(position: Vec3): RoadFix;
  /** forget the history (car reset or teleport) and start again at `distance` */
  reset(distance: number): void;
  /** restart the travelled / max-lateral statistics without losing the fix */
  resetStats(): void;
}

/** Signed shortest arc from `from` to `to` on a closed loop of `length`, else the plain difference. */
export function roadDelta(from: number, to: number, length: number, closed: boolean): number {
  const d = to - from;
  if (!closed || !(length > 0)) return d;
  const half = length / 2;
  let w = ((d % length) + length) % length;
  if (w > half) w -= length;
  return w;
}

export function createRoadTracker(road: RoadPath, startDistance: number): RoadTracker {
  let distance = startDistance;
  let lateral = 0;
  let travelled = 0;
  let maxAbsLateral = 0;
  let hint: number | undefined = startDistance;
  return {
    get distance() {
      return distance;
    },
    get lateral() {
      return lateral;
    },
    get travelled() {
      return travelled;
    },
    get maxAbsLateral() {
      return maxAbsLateral;
    },
    update(position: Vec3): RoadFix {
      const fix = road.closest(position, hint);
      if (Number.isFinite(fix.distance) && Number.isFinite(fix.lateral)) {
        if (hint !== undefined) travelled += roadDelta(distance, fix.distance, road.length, road.closed);
        distance = fix.distance;
        lateral = fix.lateral;
        hint = fix.distance;
        maxAbsLateral = Math.max(maxAbsLateral, Math.abs(lateral));
      }
      return { distance, lateral };
    },
    reset(next: number): void {
      distance = next;
      lateral = 0;
      hint = undefined;
      travelled = 0;
      maxAbsLateral = 0;
    },
    resetStats(): void {
      travelled = 0;
      maxAbsLateral = Math.abs(lateral);
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Recovery: put the car back on the road when it is lost
// ---------------------------------------------------------------------------------------------

export type RecoveryReason = 'invalid' | 'fell' | 'flipped';

export interface RecoveryOptions {
  /** metres below the road surface that count as having fallen through the world */
  readonly fallDepth: number;
  /** chassis up·worldUp below this counts as on its side or roof */
  readonly flippedUp: number;
  /** seconds the car must stay flipped (and slow) before it is reset */
  readonly flippedSeconds: number;
  /** a flipped car moving faster than this is still tumbling, m/s */
  readonly flippedMaxSpeed: number;
}

export const DEFAULT_RECOVERY: RecoveryOptions = Object.freeze({
  fallDepth: 12,
  flippedUp: 0.45,
  flippedSeconds: 2.5,
  flippedMaxSpeed: 3,
});

export interface RecoveryMonitor {
  /** call once per frame; returns a reason when the car should be put back on the road */
  update(state: VehicleState, groundY: number, dt: number): RecoveryReason | null;
  reset(): void;
}

/** y component of the chassis up axis (+Y rotated by q) */
export function chassisUpY(q: VehicleState['quaternion']): number {
  return 1 - 2 * (q.x * q.x + q.z * q.z);
}

export function createRecoveryMonitor(options: Partial<RecoveryOptions> = {}): RecoveryMonitor {
  const o: RecoveryOptions = { ...DEFAULT_RECOVERY, ...options };
  let flippedFor = 0;
  return {
    update(state: VehicleState, groundY: number, dt: number): RecoveryReason | null {
      const p = state.position;
      const q = state.quaternion;
      if (![p.x, p.y, p.z, q.x, q.y, q.z, q.w].every(Number.isFinite)) return 'invalid';
      if (Number.isFinite(groundY) && p.y < groundY - o.fallDepth) return 'fell';
      const v = state.linearVelocity;
      const speed = Math.hypot(v.x, v.y, v.z);
      if (chassisUpY(q) < o.flippedUp && speed < o.flippedMaxSpeed) {
        flippedFor += Number.isFinite(dt) && dt > 0 ? dt : 0;
        if (flippedFor >= o.flippedSeconds) {
          flippedFor = 0;
          return 'flipped';
        }
      } else {
        flippedFor = 0;
      }
      return null;
    },
    reset(): void {
      flippedFor = 0;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Loading screen
// ---------------------------------------------------------------------------------------------

export type LoadingPhase = 'renderer' | 'assets' | 'world' | 'car' | 'compile';

/** Share of the progress bar per phase, [start, end). Asset bytes dominate the wait. */
export const LOADING_PHASES: Readonly<Record<LoadingPhase, readonly [number, number]>> = Object.freeze({
  renderer: [0, 0.05],
  assets: [0.05, 0.72],
  world: [0.72, 0.84],
  car: [0.84, 0.88],
  compile: [0.88, 1],
});

export const LOADING_LABELS: Readonly<Record<LoadingPhase, string>> = Object.freeze({
  renderer: 'Starting the renderer',
  assets: 'Loading the forest',
  world: 'Growing the forest',
  car: 'Bringing the car round',
  compile: 'Preparing the light',
});

/** Maps progress within a phase (0..1) to the whole bar (0..1). */
export function phaseProgress(phase: LoadingPhase, fraction: number): number {
  const [a, b] = LOADING_PHASES[phase];
  const f = Number.isFinite(fraction) ? Math.min(1, Math.max(0, fraction)) : 0;
  return a + (b - a) * f;
}

/** "Loading the forest · 4.2 / 13.0 MB" */
export function assetsLabel(loadedBytes: number, totalBytes: number): string {
  if (!(totalBytes > 0)) return LOADING_LABELS.assets;
  const mb = (n: number): string => (Math.max(0, n) / (1024 * 1024)).toFixed(1);
  return `${LOADING_LABELS.assets} · ${mb(Math.min(loadedBytes, totalBytes))} / ${mb(totalBytes)} MB`;
}

/** Short user-facing text for a failed boot; the details go to the console. */
export function describeBootError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/webgpu|webgl|adapter|context|gpu device|renderer/i.test(message)) {
    return 'Your browser could not start 3D graphics. Use a current Chrome, Edge or Safari with hardware acceleration on, then retry.';
  }
  if (/fetch|network|GET |→ \d{3}|load/i.test(message)) {
    return 'Some of the scenery could not be downloaded. Check the connection and retry.';
  }
  return 'Something went wrong while starting the drive. Retry, or reload the page.';
}

// ---------------------------------------------------------------------------------------------
// HUD text
// ---------------------------------------------------------------------------------------------

export const CAMERA_FLASH: Readonly<Record<CameraMode, string>> = Object.freeze({
  tpv: 'Chase camera',
  fpv: 'Cockpit camera',
  roadside: 'Roadside camera',
});

// ---------------------------------------------------------------------------------------------
// Diagnostics (window.__strada in dev and test builds only)
// ---------------------------------------------------------------------------------------------

/** Read-only state for Playwright and the console. Never present in production builds. */
export interface StradaDiagnostics {
  readonly ready: boolean;
  readonly error: string | null;
  readonly backend: RenderBackend | null;
  readonly tier: QualityTierName | null;
  readonly worldTier: QualityTierName;
  readonly camera: CameraMode | null;
  readonly autopilot: boolean;
  readonly speedKmh: number;
  /** car position on the road (see RoadTracker) */
  readonly road: { readonly length: number; readonly halfWidth: number; readonly distance: number; readonly lateral: number; readonly travelled: number; readonly maxAbsLateral: number } | null;
  /** chassis height above the road surface below it, metres */
  readonly heightAboveRoad: number;
  readonly frames: number;
  readonly physicsSteps: number;
  readonly fps: number;
  readonly frameMs: number;
  readonly gpuMs: number | null;
  readonly cpuMs: number;
  /** CPU ms of the last frame's fixed steps (input, autopilot, vehicle, Rapier) */
  readonly physicsMs: number;
  /** CPU ms of the last frame's scene update (road fix, cameras, world LOD and cover) */
  readonly updateMs: number;
  /** CPU ms spent submitting the last frame (render context) */
  readonly renderCpuMs: number;
  readonly renderScale: number;
  readonly drawCalls: number;
  readonly triangles: number;
  readonly streaming: boolean;
  readonly bootMs: Readonly<Record<string, number>>;
  /** count of camera cuts (mode switches, roadside shots) */
  readonly cuts: number;
  /**
   * Records `seconds` of the running loop: rAF frame deltas, CPU ms spent in the frame callback
   * and GPU ms samples (when timestamp queries are available).
   */
  sample(seconds: number): Promise<FrameSamples>;
}

/** Per-frame series recorded by StradaDiagnostics.sample(). */
export interface FrameSamples {
  /** rAF deltas, ms */
  readonly frameMs: number[];
  /** CPU ms in the frame callback (all of the below plus HUD and bookkeeping) */
  readonly cpuMs: number[];
  readonly physicsMs: number[];
  readonly updateMs: number[];
  readonly renderCpuMs: number[];
  /** smoothed GPU ms (timestamp queries), only frames that had a value */
  readonly gpuMs: number[];
  readonly renderScale: number[];
  /** fixed steps run per frame */
  readonly steps: number[];
}
