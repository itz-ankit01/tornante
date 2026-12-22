/**
 * Sound meter for tests (dev and e2e builds only: src/main.ts reaches it behind
 * DIAGNOSTICS_ENABLED, so production bundles leave it out). Nobody can listen in an automated
 * run, so the e2e specs measure instead: two analysers, one on the engine's four stems (before
 * the mix) and one on the master output (what the speakers get), each read as an RMS level in dB.
 */
import { audioInternals } from '../../src/audio/audio';
import type { AudioHandle } from '../../src/audio';

export interface SoundLevels {
  /** AudioContext state ('running' once the first key press started it) */
  readonly context: string;
  /** which engine is sounding: 'worklet', 'fallback' or 'none' */
  readonly engine: string;
  /** RMS of the engine stems (exhausts, intake, mechanical), dBFS; -Infinity when silent */
  readonly engineDb: number;
  /** RMS of the master output, dBFS */
  readonly masterDb: number;
  /** seconds on the audio clock */
  readonly time: number;
}

export interface SoundMeter {
  read(): SoundLevels;
}

function rms(analyser: AnalyserNode, buffer: Float32Array<ArrayBuffer>): number {
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (let i = 0; i < buffer.length; i++) sum += buffer[i]! * buffer[i]!;
  const value = Math.sqrt(sum / buffer.length);
  return value > 0 ? 20 * Math.log10(value) : Number.NEGATIVE_INFINITY;
}

export function createSoundMeter(handle: AudioHandle): SoundMeter {
  let engine: AnalyserNode | null = null;
  let master: AnalyserNode | null = null;
  let buffer: Float32Array<ArrayBuffer> | null = null;
  const attach = (): void => {
    if (engine !== null) return;
    const internals = audioInternals(handle);
    const graph = internals?.graph() ?? null;
    const source = internals?.engineSource() ?? null;
    if (graph === null || source === null) return;
    const ctx = graph.context;
    engine = ctx.createAnalyser();
    engine.fftSize = 4096;
    for (const stem of [source.exhaustL, source.exhaustR, source.intake, source.mechanical]) stem.connect(engine);
    master = ctx.createAnalyser();
    master.fftSize = 4096;
    graph.master.connect(master);
    buffer = new Float32Array(new ArrayBuffer(4096 * 4));
  };
  return {
    read(): SoundLevels {
      attach();
      const ctx = audioInternals(handle)?.graph()?.context ?? null;
      return {
        context: ctx === null ? handle.state : (ctx as AudioContext).state ?? handle.state,
        engine: handle.engine,
        engineDb: engine !== null && buffer !== null ? rms(engine, buffer) : Number.NEGATIVE_INFINITY,
        masterDb: master !== null && buffer !== null ? rms(master, buffer) : Number.NEGATIVE_INFINITY,
        time: ctx?.currentTime ?? 0,
      };
    },
  };
}
