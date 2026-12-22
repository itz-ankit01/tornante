import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ENGINE_PROCESSOR_NAME } from '../../src/audio/engine/worklet-name';
import { peakAbs, rms } from '../../src/audio/tools/analysis';

vi.setConfig({ testTimeout: 120_000 });

/**
 * The AudioWorklet wrapper, run in Node: the three globals an AudioWorkletGlobalScope provides
 * are stubbed, the module is imported (which registers the processor) and the processor is driven
 * block by block exactly as the audio thread drives it.
 */
interface Processor {
  port: { postMessage: ReturnType<typeof vi.fn>; onmessage: ((event: { data: unknown }) => void) | null };
  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
}
type ProcessorClass = (new (options?: { processorOptions?: Record<string, unknown> }) => Processor) & { parameterDescriptors: { name: string; automationRate: string; defaultValue: number; minValue: number; maxValue: number }[] };

const scope = globalThis as Record<string, unknown>;
let registered: { name: string; ctor: ProcessorClass } | null = null;

beforeAll(async () => {
  scope.sampleRate = 48000;
  scope.AudioWorkletProcessor = class {
    port = { postMessage: vi.fn(), onmessage: null };
  };
  scope.registerProcessor = (name: string, ctor: ProcessorClass): void => {
    registered = { name, ctor };
  };
  await import('../../src/audio/engine/worklet');
});

afterAll(() => {
  delete scope.sampleRate;
  delete scope.AudioWorkletProcessor;
  delete scope.registerProcessor;
});

const params = (rpm01: number, throttle: number, shift = 0, burble = 0.6, limiter = 0): Record<string, Float32Array> => ({
  rpm01: new Float32Array([rpm01]),
  throttle: new Float32Array([throttle]),
  burble: new Float32Array([burble]),
  limiter: new Float32Array([limiter]),
  shift: new Float32Array([shift]),
});
const quantum = (channels = 4, frames = 128): Float32Array[][] => [Array.from({ length: channels }, () => new Float32Array(frames))];

describe('engine worklet processor', () => {
  it('registers under the name the node asks for, with k-rate parameters', () => {
    expect(registered).not.toBeNull();
    expect(registered!.name).toBe(ENGINE_PROCESSOR_NAME);
    const descriptors = registered!.ctor.parameterDescriptors;
    expect(descriptors.map((d) => d.name).sort()).toEqual(['burble', 'limiter', 'rpm01', 'shift', 'throttle']);
    for (const d of descriptors) {
      expect(d.automationRate).toBe('k-rate');
      expect(d.defaultValue >= d.minValue && d.defaultValue <= d.maxValue).toBe(true);
    }
  });

  it('fills four stems and keeps running', () => {
    const processor = new registered!.ctor({ processorOptions: { seed: 9 } });
    const out = quantum();
    let alive = true;
    for (let k = 0; k < 400; k++) alive = processor.process([], out, params(0.6, 1)) && alive;
    expect(alive).toBe(true);
    // exhaust left and right, intake, mechanical: all sounding, all finite
    for (const channel of out[0]!) {
      expect(rms(channel)).toBeGreaterThan(1e-4);
      expect(peakAbs(channel)).toBeLessThan(2);
      expect(channel.every((v) => Number.isFinite(v))).toBe(true);
    }
    // the exhaust dominates, the mechanical layer is the quietest
    expect(rms(out[0]![0]!)).toBeGreaterThan(rms(out[0]![3]!));
  });

  it('is deterministic for a seed', () => {
    const run = (seed: number): number[] => {
      const processor = new registered!.ctor({ processorOptions: { seed } });
      const out = quantum();
      for (let k = 0; k < 60; k++) processor.process([], out, params(0.4, 0.5));
      return Array.from(out[0]![0]!.subarray(0, 32));
    };
    expect(run(4)).toEqual(run(4));
    expect(run(4)).not.toEqual(run(5));
  });

  it('turns a step of the shift counter into a gear change', () => {
    const level = (shiftAfter: number): number => {
      const processor = new registered!.ctor({ processorOptions: { seed: 2 } });
      const out = quantum();
      // settle at high revs and full throttle
      for (let k = 0; k < 600; k++) processor.process([], out, params(0.8, 1, 0));
      let sum = 0;
      let count = 0;
      // the ignition cut sits in the first 40 ms or so after the step
      for (let k = 0; k < 12; k++) {
        processor.process([], out, params(0.8, 1, shiftAfter));
        if (k >= 3) {
          sum += rms(out[0]![0]!) ** 2 + rms(out[0]![1]!) ** 2;
          count += 2;
        }
      }
      return Math.sqrt(sum / count);
    };
    const steady = level(0);
    const upshift = level(1);
    expect(20 * Math.log10(steady / upshift)).toBeGreaterThan(6);
  });

  it('is the engine its options name: a built-in voice by id, or a whole voice record', async () => {
    const { I6_TURBO, V12_NA } = await import('../../src/audio/engine/voices');
    // Each voice has its own gear-mesh order in the mechanical stem, a steady tone locked to the
    // crank: at 4000 rpm the six's is at 19 x 66.7 Hz and the twelve's at 29 x 66.7 Hz.
    const whine = (options: Record<string, unknown>): { six: number; twelve: number } => {
      const processor = new registered!.ctor({ processorOptions: { seed: 3, idleRpm: 1000, redlineRpm: 7000, ...options } });
      const out = quantum();
      for (let k = 0; k < 400; k++) processor.process([], out, params(0.5, 1));
      const blocks = 96;
      const x = new Float32Array(blocks * 128);
      for (let k = 0; k < blocks; k++) {
        processor.process([], out, params(0.5, 1));
        x.set(out[0]![3]!, k * 128);
      }
      // strength of one frequency: a single-bin Fourier sum, searched a little either side (engine speed is never quite still)
      const line = (hz: number): number => {
        let best = 0;
        for (let d = -0.006; d <= 0.006; d += 0.001) {
          let re = 0;
          let im = 0;
          const w = (2 * Math.PI * hz * (1 + d)) / 48000;
          for (let i = 0; i < x.length; i++) {
            re += x[i]! * Math.cos(w * i);
            im += x[i]! * Math.sin(w * i);
          }
          best = Math.max(best, Math.hypot(re, im));
        }
        return best;
      };
      const crank = 4000 / 60;
      return { six: line(I6_TURBO.mechanical.whineOrders[0] * crank), twelve: line(V12_NA.mechanical.whineOrders[0] * crank) };
    };
    const six = whine({ voice: 'i6-turbo' });
    expect(six.six).toBeGreaterThan(4 * six.twelve);
    const twelve = whine({ voice: 'v12-na' });
    expect(twelve.twelve).toBeGreaterThan(4 * twelve.six);
    // a record travels whole (structured clone) and gives the same engine
    const cloned = whine({ voice: JSON.parse(JSON.stringify(V12_NA)) });
    expect(cloned.twelve).toBeGreaterThan(4 * cloned.six);
    // nothing named: the default voice
    const unnamed = whine({});
    expect(unnamed.six).toBeGreaterThan(4 * unnamed.twelve);
  });

  it('cuts the ignition for as long as the limiter parameter says so', () => {
    const level = (limiter: number): number => {
      const processor = new registered!.ctor({ processorOptions: { seed: 2 } });
      const out = quantum();
      for (let k = 0; k < 600; k++) processor.process([], out, params(0.9, 1));
      let sum = 0;
      for (let k = 0; k < 40; k++) {
        processor.process([], out, params(0.9, 1, 0, 0.6, limiter));
        if (k >= 20) sum += rms(out[0]![0]!) ** 2 + rms(out[0]![1]!) ** 2;
      }
      return Math.sqrt(sum / 40);
    };
    expect(20 * Math.log10(level(0) / level(1))).toBeGreaterThan(10);
  });

  it('copes with a host that gives it fewer channels, or none', () => {
    const processor = new registered!.ctor();
    const stereo = quantum(2);
    expect(processor.process([], stereo, params(0.3, 0.4))).toBe(true);
    for (let k = 0; k < 200; k++) processor.process([], stereo, params(0.3, 0.4));
    expect(rms(stereo[0]![0]!)).toBeGreaterThan(0);
    expect(processor.process([], [], params(0.3, 0.4))).toBe(true);
    expect(processor.process([], [[]], params(0.3, 0.4))).toBe(true);
    // missing parameters keep their last values
    expect(processor.process([], quantum(), {})).toBe(true);
  });

  it('ends when the node tells it to stop', () => {
    const processor = new registered!.ctor();
    expect(processor.process([], quantum(), params(0, 0))).toBe(true);
    processor.port.onmessage?.({ data: 'something else' });
    expect(processor.process([], quantum(), params(0, 0))).toBe(true);
    processor.port.onmessage?.({ data: 'stop' });
    // returning false lets the browser free the processor
    expect(processor.process([], quantum(), params(0, 0))).toBe(false);
  });

  it('reports its own load only when profiling is asked for', () => {
    const quiet = new registered!.ctor({ processorOptions: {} });
    const profiled = new registered!.ctor({ processorOptions: { profile: true } });
    const out = quantum();
    for (let k = 0; k < 1500; k++) {
      quiet.process([], out, params(0.7, 1));
      profiled.process([], out, params(0.7, 1));
    }
    expect(quiet.port.postMessage).not.toHaveBeenCalled();
    expect(profiled.port.postMessage).toHaveBeenCalledTimes(2);
    const message = profiled.port.postMessage.mock.calls[0]![0] as { type: string; load: number };
    expect(message.type).toBe('load');
    // a share of real time: zero or more, and far below one on any machine that could run the game
    expect(message.load).toBeGreaterThanOrEqual(0);
    expect(message.load).toBeLessThan(1);
  });
});
