/**
 * Shared contracts between Strada's domains — the single source of truth.
 *
 * Rules (see docs/designs/strada-wedge-build-spec.md):
 * - Import these types; never redeclare them in a domain.
 * - Units are SI (metres, seconds, m/s, radians). World is Y-up.
 * - Car local frame: +X forward, +Y up, +Z right. Positive steering turns LEFT.
 * - Physics runs at a fixed step of PHYSICS_DT seconds.
 */
import type { DataTexture, Object3D, PerspectiveCamera, Scene, Texture } from 'three/webgpu';
import type RAPIER from '@dimforge/rapier3d-compat';

export const PHYSICS_DT = 1 / 120;
export const MAX_SUBSTEPS = 4;
export const MAX_FRAME_DT = 0.1;

export interface Vec3 { x: number; y: number; z: number }
export interface Quat { x: number; y: number; z: number; w: number }

/** Normalised driving input, produced by input/ (player) or car/ autopilot. */
export interface Controls {
  /** 0..1 */
  throttle: number;
  /** 0..1 — also reverses once the car is stopped */
  brake: number;
  /** -1..1, positive = steer LEFT */
  steer: number;
  handbrake: boolean;
}
export const NEUTRAL_CONTROLS: Readonly<Controls> = Object.freeze({ throttle: 0, brake: 0, steer: 0, handbrake: false });

export type Action =
  | 'cycleCamera'
  | 'toggleAutopilot'
  | 'cycleQuality'
  | 'toggleHud'
  | 'resetCar'
  /** manual gear request; the gearbox returns to automatic by itself after a few seconds */
  | 'shiftUp'
  | 'shiftDown'
  /** next drive mode (for example Comfort → Sport → Track) */
  | 'cycleDriveMode'
  | 'toggleHeadlights';

export type CameraMode = 'tpv' | 'fpv' | 'roadside';
export const CAMERA_MODES: readonly CameraMode[] = ['tpv', 'fpv', 'roadside'];

export interface WheelState {
  /** world-space wheel centre */
  position: Vec3;
  /** world-space orientation including steering and spin */
  quaternion: Quat;
  inContact: boolean;
  suspensionLength: number;
  /** radians */
  steering: number;
  /** radians, wrapped to [0, 2π) */
  spin: number;
}

export interface VehicleState {
  /** chassis origin, world space */
  position: Vec3;
  quaternion: Quat;
  /** m/s, world space */
  linearVelocity: Vec3;
  /** signed speed along the car's forward axis, m/s */
  speedMps: number;
  /** FL, FR, RL, RR */
  wheels: readonly [WheelState, WheelState, WheelState, WheelState];
}

export interface RoadSample {
  position: Vec3;
  /** unit, direction of travel */
  tangent: Vec3;
  /** unit, road surface normal */
  up: Vec3;
  /** unit, to the right of travel */
  right: Vec3;
  /** arc length from the start, metres */
  distance: number;
  /** signed, 1/m, positive = turning left */
  curvature: number;
  /** half the paved width, metres */
  halfWidth: number;
}

/** Owned and implemented by world/road. Everything else only queries it. */
export interface RoadPath {
  readonly length: number;
  readonly closed: boolean;
  /** distance wraps when closed, clamps otherwise */
  sample(distance: number): RoadSample;
  /** lateral is signed metres from the centre line, positive = right */
  closest(point: Vec3, hintDistance?: number): { distance: number; lateral: number };
}

export type QualityTierName = 'low' | 'medium' | 'high' | 'ultra';
export const QUALITY_TIER_ORDER: readonly QualityTierName[] = ['low', 'medium', 'high', 'ultra'];
export type RenderBackend = 'WebGPU' | 'WebGL2';

export interface FrameStats {
  fps: number;
  frameMs: number;
  /** null when timestamp queries are unavailable */
  gpuMs: number | null;
  backend: RenderBackend;
  tier: QualityTierName;
  renderScale: number;
  camera: CameraMode;
  speedKmh: number;
  autopilot: boolean;
  drawCalls: number;
  triangles: number;
}

/** Scene description consumed by world/, render/ and camera/. Data lives in config/. */
export interface SceneData {
  id: string;
  road: {
    controlPoints: readonly (readonly [number, number, number])[];
    closed: boolean;
    laneWidth: number;
    shoulderWidth: number;
    marking: 'double-yellow' | 'white-dashed' | 'none';
    spawnDistance: number;
  };
  sun: { azimuthDeg: number; elevationDeg: number; illuminance: number; color: string };
  sky: { turbidity: number; rayleigh: number; mieCoefficient: number; mieDirectionalG: number };
  environment: { hdri: string; intensity: number };
  fog: { color: string; density: number; heightFalloff: number; baseHeight: number };
  forest: {
    species: 'beech';
    density: number;
    corridor: number;
    canopyColors: readonly string[];
    trunkColor: string;
    leafLitter: number;
    seed: number;
  };
  grade: { exposure: number; contrast: number; saturation: number; warmth: number };
  /**
   * A photographed sky shown as the visible dome and used for lighting. When absent the analytic
   * sky (`sky`) is drawn. `sun` must point at the sun in the image after the rotation.
   */
  skyDome?: {
    /** asset id of the equirectangular dome image shown as the background */
    image: string;
    /** rotation about +Y in degrees, applied to the dome and to the environment lighting alike */
    rotationDeg: number;
    /** exposure offset in stops for the visible dome only */
    exposure: number;
  };
  /** Still water at a fixed height (a lake): `level` is world Y in metres. */
  water?: { level: number; color: string; clarity: number; waveHeight: number };
  /** 0 dry .. 1 soaked: drives road sheen, puddles and reflections (default 0) */
  wetness?: number;
}

/** Physics context created once at boot (src/app/physics.ts). */
export interface PhysicsContext {
  readonly RAPIER: typeof RAPIER;
  readonly world: RAPIER.World;
  /** advances the world by exactly PHYSICS_DT */
  step(): void;
}

/** Asset loading with the 25 MB first-load budget (review decision R3). */
export interface AssetLoader {
  /** resolves with the small (1k) variant; swaps in the large (2k) one in place once streaming starts */
  texture(id: string, opts?: { colorSpace?: 'srgb' | 'linear'; repeat?: number }): Promise<Texture>;
  hdr(id: string): Promise<DataTexture>;
  gltf(id: string): Promise<{ scene: Object3D }>;
  onProgress(cb: (loadedBytes: number, totalBytes: number) => void): void;
  /** begin upgrading to large variants (call after the first frame of driving) */
  startStreaming(): void;
}

export interface RenderContext {
  readonly backend: RenderBackend;
  readonly scene: Scene;
  readonly canvas: HTMLCanvasElement;
  readonly tier: QualityTierName;
  setTier(tier: QualityTierName): Promise<void>;
  setCamera(camera: PerspectiveCamera): void;
  /** world position the sun-shadow and shaft volumes should follow (usually the car) */
  setFocus(position: Vec3): void;
  render(dtSeconds: number): void;
  /** compile every pipeline variant behind the loading screen */
  precompile(): Promise<void>;
  stats(): { gpuMs: number | null; drawCalls: number; triangles: number; renderScale: number };
  onDeviceLost(cb: (reason: string) => void): void;
  resize(width: number, height: number, pixelRatio: number): void;
  /**
   * Drops temporal history (anti-aliasing, ambient occlusion, reflections) so a camera cut does
   * not ghost. Optional: callers use `render.resetHistory?.()`.
   */
  resetHistory?(): void;
}

export interface WorldHandle {
  readonly road: RoadPath;
  /** per-frame updates such as LOD, wind time and streaming */
  update(dt: number, cameraPosition: Vec3): void;
}

export interface CarHandle {
  readonly model: Object3D;
  /** driver-eye anchor for the FPV camera */
  readonly cockpitAnchor: Object3D;
  /** apply controls for one fixed step; the caller then steps the physics world */
  step(controls: Controls, dt: number): void;
  state(): VehicleState;
  /** place the visual model between the previous and current physics states */
  syncVisual(alpha: number): void;
  resetTo(distance: number): void;
}

export interface Autopilot {
  engaged: boolean;
  compute(state: VehicleState): Controls;
  /** review decision R5: steering beyond the dead zone or any braking disengages; throttle alone does not */
  shouldDisengage(player: Controls): boolean;
}

export interface InputHandle {
  read(): Controls;
  onAction(cb: (action: Action) => void): void;
  dispose(): void;
}

export interface CameraDirector {
  readonly mode: CameraMode;
  cycle(): CameraMode;
  setMode(mode: CameraMode): void;
  update(state: VehicleState, cockpitAnchor: Object3D, dt: number): PerspectiveCamera;
  setAspect(aspect: number): void;
}

export interface Hud {
  update(stats: FrameStats): void;
  flash(message: string): void;
  setVisible(visible: boolean): void;
  loadingProgress(fraction: number, label: string): void;
  loadingDone(): void;
  loadingError(message: string, retry: () => void): void;
  /** review decision R4: "Graphics were reset — click to continue" */
  deviceLost(onContinue: () => void): void;
  showControlsHint(): void;
}
