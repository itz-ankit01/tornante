/**
 * What the mixer needs from an engine implementation: four unmixed mono stems and a few controls.
 * Two implementations exist: the AudioWorklet model (./worklet-node.ts) and the oscillator
 * fallback (./fallback.ts). Both read the same voice record (./voice.ts).
 */
import type { EngineKind } from '../types';
import type { EngineVoice } from './voice';

export interface EngineSource {
  readonly kind: EngineKind;
  /** exhaust at the left and right tailpipe */
  readonly exhaustL: AudioNode;
  readonly exhaustR: AudioNode;
  readonly intake: AudioNode;
  readonly mechanical: AudioNode;
  /**
   * Engine speed (0 at the car's idle .. 1 at its redline), pedal (0..1) and whether the car's
   * rev limiter is cutting fuel right now; called every frame, creates no objects.
   */
  set(rpm01: number, throttle: number, limiter: boolean, now: number): void;
  /** +1 upshift (ignition cut), -1 downshift (rev-match blip) */
  shift(direction: 1 | -1, now: number): void;
  setBurble(amount01: number, now: number): void;
  dispose(): void;
}

export interface EngineOptions {
  voice: EngineVoice;
  seed: number;
  /** the car's own idle and redline: what rpm01 0 and 1 mean */
  idleRpm: number;
  redlineRpm: number;
  burble: number;
  /** development: the worklet reports the share of real time its DSP uses (0..1), every few seconds */
  onLoad?: (load01: number) => void;
}
