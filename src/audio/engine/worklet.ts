/**
 * AudioWorklet wrapper around the engine DSP. Runs on the audio thread.
 *
 * Loaded through `audioWorklet.addModule()` from the URL in ./worklet-url.ts; Vite bundles this
 * file (and the DSP it imports) into one self-contained script for production.
 *
 * Which engine it is comes with the node's options (`voice`: the id of a built-in voice, or a
 * whole voice record). Control is by k-rate AudioParams only, so the game thread never posts
 * messages and offline renders are sample-exact:
 *   rpm01, throttle, burble : see EngineDsp
 *   limiter                 : 1 while the car's rev limiter is cutting fuel
 *   shift                   : a counter; a step up triggers an upshift cut, a step down a
 *                             downshift blip
 * Output 0 has four channels: exhaust left, exhaust right, intake, mechanical.
 */
import { EngineDsp, STEM_COUNT } from './dsp';
import type { EngineVoice } from './voice';
import { ENGINE_PROCESSOR_NAME } from './worklet-name';

// AudioWorkletGlobalScope (not in TypeScript's DOM lib)
declare const sampleRate: number;
declare function registerProcessor(name: string, processor: unknown): void;
declare class AudioWorkletProcessor {
  constructor(options?: unknown);
  readonly port: MessagePort;
}

interface EngineProcessorOptions {
  processorOptions?: { voice?: EngineVoice | string; seed?: number; idleRpm?: number; redlineRpm?: number; profile?: boolean };
}

/** blocks between two load reports when profiling */
const PROFILE_BLOCKS = 700;

const QUANTUM = 128;

class EngineProcessor extends AudioWorkletProcessor {
  static get parameterDescriptors(): unknown[] {
    return [
      { name: 'rpm01', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'throttle', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'burble', defaultValue: 0.6, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'limiter', defaultValue: 0, minValue: 0, maxValue: 1, automationRate: 'k-rate' },
      { name: 'shift', defaultValue: 0, minValue: -1e9, maxValue: 1e9, automationRate: 'k-rate' },
    ];
  }

  private readonly dsp: EngineDsp;
  private lastShift = 0;
  private alive = true;
  // development only: how much of real time the DSP uses on this thread
  private readonly profile: boolean;
  private profileBlocks = 0;
  private profileBusyMs = 0;
  private profileFrames = 0;
  /** stand-in channels if the host gives this node fewer than four */
  private readonly spare: Float32Array[] = [];

  constructor(options?: EngineProcessorOptions) {
    super(options);
    const o = options?.processorOptions ?? {};
    this.dsp = new EngineDsp({ sampleRate, voice: o.voice, seed: o.seed, idleRpm: o.idleRpm, redlineRpm: o.redlineRpm });
    this.profile = o.profile === true;
    for (let c = 0; c < STEM_COUNT; c++) this.spare.push(new Float32Array(QUANTUM));
    // the node asks the processor to end when the engine is disposed (returning false frees it)
    this.port.onmessage = (event: MessageEvent): void => {
      if (event.data === 'stop') this.alive = false;
    };
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean {
    if (!this.alive) return false;
    const out = outputs[0];
    const first = out?.[0];
    if (!out || !first) return true;
    const dsp = this.dsp;
    const rpm01 = parameters.rpm01;
    const throttle = parameters.throttle;
    const burble = parameters.burble;
    const limiter = parameters.limiter;
    const shift = parameters.shift;
    if (rpm01) dsp.rpm01 = rpm01[0]!;
    if (throttle) dsp.throttle = throttle[0]!;
    if (burble) dsp.burble = burble[0]!;
    if (limiter) dsp.limiter = limiter[0]!;
    if (shift) {
      const value = shift[0]!;
      if (value !== this.lastShift) {
        dsp.shift(value > this.lastShift ? 1 : -1);
        this.lastShift = value;
      }
    }
    let frames = first.length;
    const spare = this.spare;
    if (out.length < STEM_COUNT && frames > spare[0]!.length) frames = spare[0]!.length;
    if (!this.profile) {
      dsp.process(first, out[1] ?? spare[1]!, out[2] ?? spare[2]!, out[3] ?? spare[3]!, frames);
      return true;
    }
    // The only clock in this scope ticks in whole milliseconds, far coarser than one block. Summed
    // over hundreds of blocks the tick crossings are still an unbiased measure of the time spent.
    const t0 = Date.now();
    dsp.process(first, out[1] ?? spare[1]!, out[2] ?? spare[2]!, out[3] ?? spare[3]!, frames);
    this.profileBusyMs += Date.now() - t0;
    this.profileFrames += frames;
    if (++this.profileBlocks >= PROFILE_BLOCKS) {
      this.port.postMessage({ type: 'load', load: this.profileBusyMs / ((this.profileFrames / sampleRate) * 1000) });
      this.profileBlocks = 0;
      this.profileBusyMs = 0;
      this.profileFrames = 0;
    }
    return true;
  }
}

registerProcessor(ENGINE_PROCESSOR_NAME, EngineProcessor);
