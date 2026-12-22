/**
 * Public types of the audio domain. Shared contracts (CameraMode) come from src/app/types.ts.
 */
import type { CameraMode } from '../app/types';
import type { EngineVoiceId } from './engine/voices';

/** What the tyres are rolling on. Unknown values are treated as 'asphalt'. */
export type AudioSurface = 'asphalt' | 'wet' | 'leaves' | 'grass' | 'gravel';

export type UiSound = 'click' | 'confirm' | 'back';

export type AmbienceId = 'forest' | 'off';

/** Which engine implementation is sounding: the AudioWorklet model or the oscillator fallback. */
export type EngineKind = 'worklet' | 'fallback' | 'none';

/**
 * The buses a player can balance: the engine, the car's other sounds (tyres, wind, impacts), the
 * forest, and the interface.
 */
export type AudioBus = 'engine' | 'effects' | 'ambience' | 'ui';

/**
 * - `idle`: created, no AudioContext yet (browsers only allow one after a user gesture)
 * - `starting`: `resume()` was called, the context or the engine is still coming up
 * - `running`: audible
 * - `suspended`: stopped by `suspend()`, a hidden tab, or the browser (needs a gesture again)
 * - `closed`: disposed
 * - `unsupported`: no Web Audio in this environment; every call is a silent no-op
 */
export type AudioState = 'idle' | 'starting' | 'running' | 'suspended' | 'closed' | 'unsupported';

/**
 * Per-frame game state. Reuse one object and overwrite its fields: `update()` copies what it
 * needs and never keeps a reference.
 */
export interface AudioFrame {
  /** engine speed, 0 at the car's idle and 1 at its redline (see `rpmTo01`) */
  rpm01: number;
  /** pedal position 0..1 */
  throttle: number;
  /** signed speed along the car's forward axis, m/s (the sign is ignored) */
  speedMps: number;
  /** tyre slip, 0 = gripping, 1 = sliding freely */
  slip01: number;
  /**
   * Current gear: 1..n forward, -1 reverse, 0 neutral. A change between two forward gears plays
   * the shift, also when the gearbox passes through neutral on the way.
   */
  gear: number;
  /** false while all wheels are off the ground: tyre sounds stop */
  onGround: boolean;
  cameraMode: CameraMode;
  surface: AudioSurface;
  /**
   * Optional, roadside camera only: camera-to-car distance in metres. Enables distance
   * attenuation, air absorption and (through the changing propagation delay) Doppler shift.
   */
  distanceM?: number;
  /**
   * Optional: true while the car's rev limiter is cutting fuel. Without it the limiter is
   * inferred from `rpm01` at the redline with the pedal down.
   */
  limiter?: boolean;
}

/** What the sound engine needs to know about the car: which engine it has and its rev range. */
export interface AudioCar {
  /** engine voice (default: the one in use) */
  voice?: EngineVoiceId;
  /** engine speed at `rpm01` 0 and 1 (default: the voice's own idle and redline) */
  idleRpm?: number;
  redlineRpm?: number;
}

export interface AudioOptions extends AudioCar {
  /** initial master volume 0..1 (default 0.9) */
  masterVolume?: number;
  /** initial bus volumes 0..1 (default 1 each) */
  volumes?: Partial<Record<AudioBus, number>>;
  /** start muted (default false) */
  muted?: boolean;
  /** `auto` (default) tries the AudioWorklet engine and falls back to oscillators */
  engine?: 'auto' | 'worklet' | 'fallback';
  /** lift-off burble and crackle amount 0..1 (default 0.6) */
  burble?: number;
  /** seed for every random choice; fix it for reproducible renders (default: time-based) */
  seed?: number;
  /** suspend while the tab is hidden and resume when it returns (default true) */
  pauseWhenHidden?: boolean;
  /**
   * Advanced / testing: build the graph on this context instead of creating an AudioContext on
   * the first `resume()`. Offline previews pass an OfflineAudioContext here.
   */
  context?: BaseAudioContext;
}

export interface AudioHandle {
  readonly state: AudioState;
  readonly engine: EngineKind;
  /** the engine voice in use */
  readonly voice: EngineVoiceId;
  readonly muted: boolean;
  readonly paused: boolean;
  readonly masterVolume: number;
  /**
   * Start or restart sound. Call it from a user gesture (key, click, tap): browsers refuse to
   * start audio otherwise. Safe to call on every gesture; cheap once running. The promise
   * resolves when the engine is sounding and never rejects.
   */
  resume(): Promise<void>;
  /**
   * Stop all processing: nothing is heard, menus included (app in the background). `resume()`
   * restarts it. For a pause menu use `setPaused()`. The promise always settles.
   */
  suspend(): Promise<void>;
  /**
   * Pause: the car's sounds (engine, tyres, wind) fade out in about 60 ms and stay out whatever
   * `update()` is fed; the forest, impacts already ringing and the interface sounds carry on.
   */
  setPaused(paused: boolean): void;
  setMuted(muted: boolean): void;
  /** 0..1; values outside are clamped */
  setMasterVolume(volume01: number): void;
  /** Volume of one bus, 0..1 (default 1). Master volume applies on top. */
  setVolume(bus: AudioBus, volume01: number): void;
  volume(bus: AudioBus): number;
  /** Lift-off burble and crackle, 0 (none) to 1 (a lot). A drive mode's exhaust setting. */
  setBurble(amount01: number): void;
  /** A different car: another engine voice and / or rev range. Takes effect at once, without a gap in the rest of the mix. */
  setCar(car: AudioCar): void;
  /** Feed the current game state. Call once per rendered frame. Creates no objects (docs/audio.md, Cost). */
  update(frame: AudioFrame): void;
  /**
   * A collision. `strength01`: 0 = a touch, 1 = a wreck. `pan` (optional): which side of the car
   * was hit, -1 = left, +1 = right.
   */
  impact(strength01: number, pan?: number): void;
  /**
   * A gear change. Optional: a change of `gear` in `update()` triggers the same sound, and the
   * two are de-duplicated. Pass +1 for an upshift or -1 for a downshift when the gear is not
   * tracked through `update()`.
   */
  gearShift(direction?: 1 | -1): void;
  ui(sound: UiSound): void;
  setAmbience(id: AmbienceId): void;
  /** Release everything. The handle is inert afterwards. */
  dispose(): void;
}

/** Internal: a snapshot of the last frame, kept as plain numbers. */
export interface FrameState {
  rpm01: number;
  throttle: number;
  speedMps: number;
  slip01: number;
  gear: number;
  onGround: boolean;
  cameraMode: CameraMode;
  surface: AudioSurface;
  distanceM: number;
  limiter: boolean;
}
