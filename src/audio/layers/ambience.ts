/**
 * Forest ambience: a calm bed of air moving through an autumn canopy, with distant birdsong.
 *
 * The bed is filtered noise in four overlapping parts that add up to one continuous spectrum: a
 * broad canopy wash, a narrower gust that drifts across the stereo field, low moving air, and the
 * dry rattle of leaves that comes and goes with the gusts. Two slow random curves (played back
 * from buffers, so no script runs) do the moving.
 */
import { dbToGain } from '../mapping';
import { Prng } from '../prng';
import { Smooth, biquad, chain, gainNode, lfoSource, loopSource } from '../nodes';
import type { AmbienceId } from '../types';
import { type BirdChorus, createBirds } from './birds';
import type { BirdPhrase } from './synth';

/** Levels (dB) of the parts. Tuned against offline renders for a bed near -38 dBFS. */
const LEVEL = { canopyDb: -31, gustDb: -27, airDb: -29, rustleDb: -31, birdsDb: -30, birdsReverbDb: -18 } as const;

export interface Ambience {
  /** stereo, dry */
  readonly output: AudioNode;
  /** stereo, to the forest reverb */
  readonly reverbSend: AudioNode;
  tick(now: number): void;
  set(id: AmbienceId, now: number): void;
  /** false once the browser has refused to schedule a bird phrase */
  readonly birdsHealthy: boolean;
}

export interface AmbienceBuffers {
  noise: AudioBuffer;
  lfoA: AudioBuffer;
  lfoB: AudioBuffer;
  leaves: AudioBuffer;
}

export function createAmbience(ctx: BaseAudioContext, buffers: AmbienceBuffers, phrases: readonly BirdPhrase[], prng: Prng): Ambience {
  const bed = gainNode(ctx, 1);
  const noiseA = loopSource(ctx, buffers.noise, 0.93, 0.6);
  const noiseB = loopSource(ctx, buffers.noise, 0.71, 2.1);
  const lfoA = lfoSource(ctx, buffers.lfoA, 36, 0.06);
  const lfoB = lfoSource(ctx, buffers.lfoB, 25, 0.53);

  // canopy: wide, bright, breathing slowly
  const canopyVca = gainNode(ctx, 1);
  chain(lfoA, gainNode(ctx, 0.45)).connect(canopyVca.gain);
  chain(noiseA, biquad(ctx, 'bandpass', 3000, 0.3), biquad(ctx, 'highpass', 450, 0.6), biquad(ctx, 'lowpass', 6500, 0.6), canopyVca, gainNode(ctx, dbToGain(LEVEL.canopyDb)), bed);

  // a gust that wanders from side to side
  const gustVca = gainNode(ctx, 0.5);
  chain(lfoB, gainNode(ctx, 0.5)).connect(gustVca.gain);
  const gustPan = ctx.createStereoPanner();
  chain(lfoA, gainNode(ctx, 0.65)).connect(gustPan.pan);
  chain(noiseB, biquad(ctx, 'bandpass', 2200, 0.5), biquad(ctx, 'highpass', 600, 0.7), gustVca, gustPan, gainNode(ctx, dbToGain(LEVEL.gustDb)), bed);

  // low air
  const airVca = gainNode(ctx, 1);
  chain(lfoB, gainNode(ctx, 0.3)).connect(airVca.gain);
  chain(noiseB, biquad(ctx, 'lowpass', 420, 0.5), biquad(ctx, 'highpass', 60, 0.7), airVca, gainNode(ctx, dbToGain(LEVEL.airDb)), bed);

  // dry leaves rattling when the gust is up
  const rustleVca = gainNode(ctx, 0.45);
  chain(lfoB, gainNode(ctx, 0.55)).connect(rustleVca.gain);
  const rustle = loopSource(ctx, buffers.leaves, 0.42, 0.3);
  chain(rustle, biquad(ctx, 'highpass', 1200, 0.5), rustleVca, gainNode(ctx, dbToGain(LEVEL.rustleDb)), bed);

  const birds: BirdChorus = createBirds(ctx, phrases, buffers.noise, prng);
  const output = gainNode(ctx, 0);
  const reverbSend = gainNode(ctx, 0);
  bed.connect(output);
  chain(birds.output, gainNode(ctx, dbToGain(LEVEL.birdsDb)), output);
  chain(birds.reverbSend, gainNode(ctx, dbToGain(LEVEL.birdsReverbDb)), reverbSend);

  const sOut = new Smooth(output.gain, 0, 0.6);
  const sSend = new Smooth(reverbSend.gain, 0, 0.6);
  let current: AmbienceId = 'off';

  return {
    output,
    reverbSend,
    get birdsHealthy(): boolean {
      return birds.healthy;
    },
    tick(now: number): void {
      if (current !== 'off') birds.tick(now);
    },
    set(id: AmbienceId, now: number): void {
      current = id;
      const on = id === 'forest' ? 1 : 0;
      birds.setActive(on === 1);
      sOut.set(on, now);
      sSend.set(on, now);
    },
  };
}
