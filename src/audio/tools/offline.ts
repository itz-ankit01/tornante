/**
 * Offline rendering of a drive cycle through the real audio graph.
 *
 * An OfflineAudioContext renders faster than real time; `suspend()` points every 1/60 s stand in
 * for the game's frames, so `AudioHandle.update()` is driven exactly as the game drives it
 * (same code path, same smoothing, same shift detection). Browser only. Development tooling.
 */
import type { CameraMode } from '../../app/types';
import { type AudioDebugOptions, audioInternals, createAudio } from '../audio';
import type { GraphDebug } from '../graph';
import type { EngineVoiceId } from '../engine/voices';
import type { AudioBus, AudioFrame, EngineKind } from '../types';
import { type CycleDefinition, type DriveCycle, cycleDistanceAt, cycleEventsBetween, cycleFrameAt, demoCarFor, simulateDriveCycle } from './drive-cycle';

export interface OfflineRenderOptions {
  cycle: CycleDefinition;
  /** override the cycle's camera */
  camera?: CameraMode;
  engine?: 'auto' | 'worklet' | 'fallback';
  /** engine voice and stand-in car (default: the cycle's, else the default voice) */
  voice?: EngineVoiceId;
  /** run the voice over this rev range instead of the stand-in car's */
  idleRpm?: number;
  redlineRpm?: number;
  sampleRate?: number;
  seed?: number;
  /** simulated game frame rate */
  frameRate?: number;
  masterVolume?: number;
  burble?: number;
  /** hold the whole render at one operating point: these values replace the cycle's */
  steady?: Partial<AudioFrame>;
  rawFallbackLevels?: boolean;
  fallbackLoadOverride?: number;
  ambience?: 'forest' | 'off';
  volumes?: Partial<Record<AudioBus, number>>;
  /** pause the car's sounds between these two times (seconds), as a pause menu does */
  pause?: readonly [number, number];
  debug?: GraphDebug;
  /**
   * Told how far the render has got: once when the graph and the engine are built (`frames` 0),
   * then about once a simulated second. For telling a slow render from a stuck one.
   */
  onProgress?: (frames: number, engine: EngineKind) => void;
}

export interface OfflineRenderResult {
  sampleRate: number;
  left: Float32Array;
  right: Float32Array;
  cycle: DriveCycle;
  engine: EngineKind;
  /** wall-clock time the render took, ms */
  renderMs: number;
  frames: number;
  /** false if the browser refused to schedule birdsong during the render */
  birdsHealthy: boolean;
}

const QUANTUM = 128;

export async function renderOffline(options: OfflineRenderOptions): Promise<OfflineRenderResult> {
  const sampleRate = options.sampleRate ?? 44100;
  const frameRate = options.frameRate ?? 60;
  const voice = options.voice ?? options.cycle.voice;
  const car = demoCarFor(voice);
  const cycle = simulateDriveCycle({ ...options.cycle, voice: car.voice });
  const duration = options.cycle.duration;
  const length = Math.round(duration * sampleRate);
  const ctx = new OfflineAudioContext(2, length, sampleRate);
  const audioOptions: AudioDebugOptions = {
    context: ctx,
    engine: options.engine ?? 'auto',
    voice: car.voice,
    idleRpm: options.idleRpm ?? car.idleRpm,
    redlineRpm: options.redlineRpm ?? car.redlineRpm,
    volumes: options.volumes,
    fallbackLoadOverride: options.fallbackLoadOverride,
    seed: options.seed ?? 20261221,
    masterVolume: options.masterVolume ?? 1,
    burble: options.burble,
    pauseWhenHidden: false,
    rawFallbackLevels: options.rawFallbackLevels,
    debug: options.debug,
  };
  const audio = createAudio(audioOptions);
  await audio.resume();
  options.onProgress?.(0, audio.engine);
  if (options.ambience === 'off') audio.setAmbience('off');
  if (options.burble !== undefined) audio.setBurble(options.burble);

  const frame: AudioFrame = { rpm01: 0, throttle: 0, speedMps: 0, slip01: 0, gear: 1, onGround: true, cameraMode: 'tpv', surface: 'asphalt', distanceM: 0 };
  let last = -1;
  let frames = 0;
  const apply = (t: number): void => {
    for (const event of cycleEventsBetween(cycle, last, t)) {
      if (event.type === 'impact') audio.impact(event.strength);
      else if (event.type === 'ui') audio.ui(event.sound);
    }
    const f = cycleFrameAt(cycle, t);
    frame.rpm01 = f.rpm01;
    frame.throttle = f.throttle;
    frame.speedMps = f.speedMps;
    frame.slip01 = f.slip01;
    frame.gear = f.gear;
    frame.onGround = f.onGround;
    frame.cameraMode = options.camera ?? f.cameraMode;
    frame.surface = f.surface;
    frame.distanceM = cycleDistanceAt(cycle, t);
    if (options.steady) Object.assign(frame, options.steady);
    if (options.pause) audio.setPaused(t >= options.pause[0] && t < options.pause[1]);
    audio.update(frame);
    last = t;
    frames++;
    if (options.onProgress && frames % frameRate === 0) options.onProgress(frames, audio.engine);
  };

  apply(0);
  const quantumSeconds = QUANTUM / sampleRate;
  let lastQuantum = 0;
  const frameCount = Math.floor(duration * frameRate);
  for (let k = 1; k < frameCount; k++) {
    // a suspend lands on a render-quantum boundary; never ask for the same one twice
    const quantum = Math.ceil((k / frameRate) / quantumSeconds);
    if (quantum === lastQuantum) continue;
    lastQuantum = quantum;
    const at = quantum * quantumSeconds;
    if (at >= duration - quantumSeconds) break;
    void ctx.suspend(at).then(() => {
      try {
        apply(ctx.currentTime);
      } finally {
        void ctx.resume();
      }
    });
  }

  const t0 = performance.now();
  const buffer = await ctx.startRendering();
  const renderMs = performance.now() - t0;
  const engine = audio.engine;
  const birdsHealthy = audioInternals(audio)?.graph()?.birdsHealthy ?? false;
  const left = new Float32Array(buffer.getChannelData(0));
  const right = new Float32Array(buffer.getChannelData(1));
  audio.dispose();
  return { sampleRate, left, right, cycle, engine, renderMs, frames, birdsHealthy };
}
