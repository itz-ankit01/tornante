/**
 * The synthesised sample data (noise, textures, impacts, UI, birdsong) and its scheduling.
 *
 * Generating it takes a few tens of milliseconds in total (measured: docs/audio.md). Done inside
 * the first key press that would be a visible hitch, so `createAudio()` starts generating in the
 * background straight away, one small step per timer tick, typically while the loading screen is
 * up. `finish()` completes whatever is still missing; by the time the player starts the engine
 * there is normally nothing left to do.
 */
import { Prng } from '../prng';
import type { UiSound } from '../types';
import {
  type BirdPhrase,
  CrunchBuilder,
  GlassBuilder,
  type ModalBuilder,
  type StereoBuffer,
  birdPhrases,
  forestImpulseResponse,
  impactBodyBuilder,
  impactCrunchBuilder,
  impactDebris,
  impactScrape,
  impactThump,
  slowRandom,
  uiSound,
  whiteNoise,
} from './synth';

export interface SoundData {
  /** sample rate the buffers were synthesised at */
  sampleRate: number;
  /** sample rate of the two surface textures (half of `sampleRate`: they hold nothing up there) */
  textureRate: number;
  /** stereo white noise, a few seconds, loops seamlessly */
  noise: StereoBuffer;
  /** slow random control curves in [-1, 1] */
  lfoA: Float32Array;
  lfoB: Float32Array;
  impulseResponse: StereoBuffer;
  leaves: StereoBuffer;
  gravel: StereoBuffer;
  /** the weight under a hit, mono */
  thumps: Float32Array[];
  /** bodywork taking the hit */
  bodies: StereoBuffer[];
  /** panels and plastic giving way after a hard one */
  crunches: StereoBuffer[];
  /** wreckage dragged over the road */
  scrape: StereoBuffer;
  glass: StereoBuffer;
  debris: StereoBuffer;
  ui: Record<UiSound, Float32Array>;
  birds: BirdPhrase[];
}

/** rate used when the context's rate is not known yet (the usual hardware rate) */
export const DEFAULT_SYNTHESIS_RATE = 48000;
export const IMPULSE_RESPONSE_SECONDS = 0.9;
const TEXTURE_SECONDS = 2.4;

type Timer = ReturnType<typeof setTimeout>;

export class SoundBank {
  readonly sampleRate: number;
  private readonly seed: number;
  private readonly data: Partial<SoundData>;
  private jobs: (() => void)[];
  private timer: Timer | null = null;

  constructor(sampleRate: number = DEFAULT_SYNTHESIS_RATE, seed = 0x70a17e) {
    this.sampleRate = sampleRate;
    this.seed = seed;
    const fs = sampleRate;
    const textureRate = Math.max(16000, Math.round(fs / 2));
    const data: Partial<SoundData> = { sampleRate: fs, textureRate };
    const leaves = new CrunchBuilder('leaves', textureRate, TEXTURE_SECONDS, new Prng(seed ^ Math.imul(7, 0x9e3779b1)));
    const gravel = new CrunchBuilder('gravel', textureRate, TEXTURE_SECONDS, new Prng(seed ^ Math.imul(8, 0x9e3779b1)));
    const glass = new GlassBuilder(fs, new Prng(seed ^ Math.imul(13, 0x9e3779b1)));
    this.data = data;
    // every job has its own random stream, so the order they run in does not change the result
    const rnd = (salt: number): Prng => new Prng(seed ^ Math.imul(salt, 0x9e3779b1));
    const bodies = [impactBodyBuilder(fs, rnd(15)), impactBodyBuilder(fs, rnd(16))];
    const crunches = [impactCrunchBuilder(fs, rnd(11)), impactCrunchBuilder(fs, rnd(12))];
    /** a resonator bank a quarter at a time, then its finished buffer */
    const modal = (builder: ModalBuilder, done: (buffer: StereoBuffer) => void): (() => void)[] => {
      const quarter = Math.ceil(builder.modeCount / 4);
      return [() => void builder.step(quarter), () => void builder.step(quarter), () => void builder.step(quarter), () => done(builder.result())];
    };
    this.jobs = [
      () => {
        const n = Math.round(2.6 * fs);
        data.noise = { left: whiteNoise(n, rnd(1)), right: whiteNoise(n, rnd(2)) };
        data.lfoA = slowRandom(256, rnd(3));
        data.lfoB = slowRandom(256, rnd(4));
      },
      () => {
        data.ui = { click: uiSound('click', fs), confirm: uiSound('confirm', fs), back: uiSound('back', fs) };
      },
      () => {
        data.impulseResponse = forestImpulseResponse(fs, IMPULSE_RESPONSE_SECONDS, rnd(5));
      },
      () => {
        data.birds = birdPhrases(rnd(6));
      },
      // the two surface textures are heavy items: three steps each
      () => void leaves.step(300),
      () => void leaves.step(300),
      () => {
        data.leaves = leaves.result();
      },
      () => void gravel.step(140),
      () => void gravel.step(140),
      () => {
        data.gravel = gravel.result();
      },
      () => {
        data.thumps = [impactThump(fs, rnd(9)), impactThump(fs, rnd(10))];
      },
      ...modal(bodies[0]!, (b) => {
        data.bodies = [b];
      }),
      ...modal(bodies[1]!, (b) => {
        data.bodies = [...(data.bodies ?? []), b];
      }),
      ...modal(crunches[0]!, (b) => {
        data.crunches = [b];
      }),
      ...modal(crunches[1]!, (b) => {
        data.crunches = [...(data.crunches ?? []), b];
      }),
      () => {
        data.scrape = impactScrape(fs, rnd(17));
      },
      () => void glass.step(90),
      () => void glass.step(90),
      () => void glass.step(90),
      () => {
        data.glass = glass.result();
      },
      () => {
        data.debris = impactDebris(fs, rnd(14));
      },
    ];
  }

  /** true once every buffer exists */
  get ready(): boolean {
    return this.jobs.length === 0;
  }

  /** how many steps are still to do */
  get pending(): number {
    return this.jobs.length;
  }

  /** Do the next step of the work. Returns true while more remain. */
  step(): boolean {
    const job = this.jobs.shift();
    if (job) job();
    return this.jobs.length > 0;
  }

  /** Generate in the background, one step per timer tick. Safe to call more than once. */
  warmUp(): void {
    if (this.timer !== null || this.jobs.length === 0 || typeof setTimeout !== 'function') return;
    const tick = (): void => {
      this.timer = null;
      if (this.step()) this.timer = setTimeout(tick, 12);
    };
    this.timer = setTimeout(tick, 30);
  }

  /** Generate whatever is still missing, now, and return the complete set. */
  finish(): SoundData {
    this.cancel();
    for (const job of this.jobs) job();
    this.jobs = [];
    return this.data as SoundData;
  }

  /** Stop background generation (the data made so far is kept). */
  cancel(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  /** The forest impulse response at another sample rate (a ConvolverNode needs the context's own). */
  impulseResponseAt(sampleRate: number): StereoBuffer {
    const data = this.finish();
    if (sampleRate === this.sampleRate) return data.impulseResponse;
    return forestImpulseResponse(sampleRate, IMPULSE_RESPONSE_SECONDS, new Prng(this.seed ^ Math.imul(5, 0x9e3779b1)));
  }
}
