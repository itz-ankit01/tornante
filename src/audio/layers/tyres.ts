/**
 * Tyres: rolling noise that follows speed and surface, and squeal / scrub that follows slip.
 *
 * Rolling is three filtered-noise bands (a mid "roar" whose centre rises with speed, a low
 * rumble, a high hiss for wet roads) plus granular textures for leaves and gravel.
 *
 * Squeal is stick-slip: the tread grabs the road and lets go several hundred times a second. Two
 * voices (the two axles, a few percent apart in pitch) each sing a bright, sawtooth-like tone
 * whose pitch is never steady and whose level breathes; a narrow band of noise around the same
 * pitch is the breath of the slide underneath. Loose surfaces scrub instead of squealing.
 */
import { clamp01, dbToGain, squealHz, squealLevel, tyreRollCentreHz, tyreRollLevel } from '../mapping';
import { type ParamBank, TAU_MEDIUM, TAU_QUICK, TAU_SLOW, biquad, chain, gainNode, lfoSource, loopSource } from '../nodes';
import type { AudioSurface } from '../types';

interface SurfaceMix {
  roar: number;
  rumble: number;
  hiss: number;
  leaves: number;
  gravel: number;
  squeal: number;
  scrub: number;
}

/** How each surface weights the rolling bands and the slip sounds. */
export const SURFACE_MIX: Readonly<Record<AudioSurface, SurfaceMix>> = {
  asphalt: { roar: 1, rumble: 0.5, hiss: 0.07, leaves: 0, gravel: 0, squeal: 1, scrub: 0.25 },
  wet: { roar: 0.75, rumble: 0.45, hiss: 0.5, leaves: 0, gravel: 0, squeal: 0.3, scrub: 0.3 },
  leaves: { roar: 0.4, rumble: 0.55, hiss: 0.12, leaves: 1, gravel: 0, squeal: 0.12, scrub: 0.7 },
  grass: { roar: 0.3, rumble: 0.85, hiss: 0.2, leaves: 0.4, gravel: 0, squeal: 0.04, scrub: 0.8 },
  gravel: { roar: 0.5, rumble: 0.9, hiss: 0.2, leaves: 0, gravel: 1, squeal: 0, scrub: 1 },
};

export function surfaceMix(surface: AudioSurface): SurfaceMix {
  return SURFACE_MIX[surface] ?? SURFACE_MIX.asphalt;
}

/** Output gains (dB) of the bands at full level. Tuned against offline renders. */
const LEVEL = {
  roarDb: -8.5,
  rumbleDb: -4.5,
  hissDb: -5,
  // the grains of leaves and gravel are sparse and peaky: at these levels a loose surface is some
  // 3 dB louder than asphalt at the same speed, and its peaks stay well under those of an impact
  leavesDb: -6,
  gravelDb: -7,
  /** the two stick-slip voices together */
  squealDb: -14,
  /** the band of noise around the squeal's pitch */
  squealBreathDb: 5,
  scrubDb: -8,
} as const;

/** second resonator pair sits at this ratio above the first */
const SQUEAL_RATIO = 1.52;
/** the rear axle's voice sits this far above the front's */
const SQUEAL_DETUNE = 1.052;
/** harmonics of a stick-slip voice (at 1.3 kHz the top one is beyond 16 kHz: the browser drops what does not fit) */
const SQUEAL_HARMONICS = 24;

/** The waveform of a tread block that sticks, bends and snaps back: close to a sawtooth, rounded at the top. */
function stickSlipWave(ctx: BaseAudioContext): PeriodicWave {
  const real = new Float32Array(SQUEAL_HARMONICS + 1);
  const imag = new Float32Array(SQUEAL_HARMONICS + 1);
  for (let n = 1; n <= SQUEAL_HARMONICS; n++) {
    const magnitude = 1 / Math.pow(n, 0.95) / (1 + (n / 14) * (n / 14));
    // (a little of every other harmonic taken out: the snap back is not instantaneous)
    imag[n] = magnitude * (n % 2 === 0 ? 0.8 : 1);
  }
  return ctx.createPeriodicWave(real, imag);
}

export interface TyreLayer {
  /** stereo, as heard outside the car */
  readonly exterior: AudioNode;
  /** stereo, as heard in the cabin (structure-borne: mostly low) */
  readonly cabin: AudioNode;
  /** Write this frame's targets into the parameter bank (the graph flushes it). */
  update(speedMps: number, slip01: number, onGround: boolean, surface: AudioSurface): void;
}

export interface TyreBuffers {
  noise: AudioBuffer;
  lfo: AudioBuffer;
  leaves: AudioBuffer;
  gravel: AudioBuffer;
}

export function createTyres(ctx: BaseAudioContext, buffers: TyreBuffers, bank: ParamBank): TyreLayer {
  const noise = loopSource(ctx, buffers.noise, 1, 0.37);
  const rollBus = gainNode(ctx, 1);
  const slipBus = gainNode(ctx, 1);

  // ---- rolling bands ----
  const roarFilter = biquad(ctx, 'bandpass', 600, 0.6);
  const roarGain = gainNode(ctx, 0);
  chain(noise, roarFilter, roarGain, rollBus);
  const rumbleGain = gainNode(ctx, 0);
  chain(noise, biquad(ctx, 'lowpass', 150, 0.7), biquad(ctx, 'highpass', 38, 0.7), rumbleGain, rollBus);
  const hissGain = gainNode(ctx, 0);
  chain(noise, biquad(ctx, 'highpass', 2400, 0.7), biquad(ctx, 'lowpass', 7500, 0.7), hissGain, rollBus);

  // ---- granular textures: the faster the car, the faster the grains pass ----
  const leavesSource = loopSource(ctx, buffers.leaves, 1, 0.9);
  const leavesGain = gainNode(ctx, 0);
  chain(leavesSource, leavesGain, rollBus);
  const gravelSource = loopSource(ctx, buffers.gravel, 1, 1.7);
  const gravelGain = gainNode(ctx, 0);
  chain(gravelSource, gravelGain, rollBus);

  // ---- squeal ----
  const squealNoise = loopSource(ctx, buffers.noise, 0.83, 1.31);
  const squealGain = gainNode(ctx, 0);
  const wobble = lfoSource(ctx, buffers.lfo, 5.3, 0.12);
  const wobbleDepth = gainNode(ctx, 45); // cents, shared by everything that squeals
  wobble.connect(wobbleDepth);
  // the two noise channels drive the two voices' unsteadiness independently
  const squealChannels = ctx.createChannelSplitter(2);
  squealNoise.connect(squealChannels);
  const wave = stickSlipWave(ctx);
  const voiceFrequencies: AudioParam[] = [];
  const voices = gainNode(ctx, dbToGain(LEVEL.squealDb));
  for (let v = 0; v < 2; v++) {
    const osc = ctx.createOscillator();
    osc.setPeriodicWave(wave);
    osc.frequency.value = 800 * (v === 0 ? 1 : SQUEAL_DETUNE);
    // pitch: 1 to 3 % of random movement, a couple of dozen times a second
    const jitter = gainNode(ctx, 520); // cents per unit of low-passed noise (about 0.06 RMS): some 30 cents RMS
    const jitterBand = biquad(ctx, 'lowpass', 22 + 9 * v, 0.5);
    squealChannels.connect(jitterBand, v);
    chain(jitterBand, jitter).connect(osc.detune);
    wobbleDepth.connect(osc.detune);
    // level: slow breathing plus a fast, rough flutter
    const vca = gainNode(ctx, 0.75);
    const breath = lfoSource(ctx, buffers.lfo, 3.1 + 1.3 * v, 0.37 + 0.41 * v);
    chain(breath, gainNode(ctx, 0.32)).connect(vca.gain);
    const rough = biquad(ctx, 'lowpass', 70, 0.5);
    squealChannels.connect(rough, 1 - v);
    chain(rough, gainNode(ctx, 1.6)).connect(vca.gain);
    const pan = ctx.createStereoPanner();
    pan.pan.value = v === 0 ? -0.18 : 0.18;
    chain(osc, vca, pan, voices);
    osc.start();
    voiceFrequencies.push(osc.frequency);
  }
  // the tread and the wheel arch colour the tone: a presence peak, then the top rolled away
  chain(voices, biquad(ctx, 'peaking', 2500, 1.2, 7), biquad(ctx, 'lowpass', 6800, 0.6), squealGain);

  // the breath of the slide: noise through two cascaded pairs of resonators around the same pitch
  const lowA = biquad(ctx, 'bandpass', 800, 13);
  const lowB = biquad(ctx, 'bandpass', 800, 9);
  const highA = biquad(ctx, 'bandpass', 800 * SQUEAL_RATIO, 15);
  const highB = biquad(ctx, 'bandpass', 800 * SQUEAL_RATIO, 10);
  // the squeal comes from the car, not from all around: one channel of noise feeds the resonators
  const squealMono = gainNode(ctx, 1);
  squealMono.channelCount = 1;
  squealMono.channelCountMode = 'explicit';
  squealNoise.connect(squealMono);
  const breathBus = gainNode(ctx, dbToGain(LEVEL.squealBreathDb));
  chain(squealMono, lowA, lowB, breathBus);
  chain(squealMono, highA, highB, gainNode(ctx, 0.55), breathBus);
  for (const f of [lowA, lowB, highA, highB]) wobbleDepth.connect(f.detune);
  const flutterVca = gainNode(ctx, 1);
  chain(wobble, gainNode(ctx, 0.3)).connect(flutterVca.gain);
  chain(breathBus, flutterVca, squealGain);
  squealGain.connect(slipBus);

  // ---- scrub: broadband, for loose surfaces and deep slides ----
  const scrubGain = gainNode(ctx, 0);
  chain(squealNoise, biquad(ctx, 'bandpass', 520, 0.8), scrubGain, slipBus);

  // ---- outputs ----
  const exterior = gainNode(ctx, 1);
  rollBus.connect(exterior);
  slipBus.connect(exterior);
  const cabin = gainNode(ctx, 1);
  // in the cabin the road arrives through the structure: low, and stronger than its airborne share
  chain(rollBus, biquad(ctx, 'lowpass', 640, 0.6), biquad(ctx, 'lowshelf', 130, 0.7, 4), gainNode(ctx, dbToGain(5.5)), cabin);
  chain(slipBus, biquad(ctx, 'lowpass', 2300, 0.6), gainNode(ctx, 0.6), cabin);

  // slots in the parameter bank: update() only writes numbers into a typed array
  const ROAR_HZ = bank.add(roarFilter.frequency, 600, TAU_MEDIUM);
  const ROAR = bank.add(roarGain.gain, 0, TAU_MEDIUM);
  const RUMBLE = bank.add(rumbleGain.gain, 0, TAU_MEDIUM);
  const HISS = bank.add(hissGain.gain, 0, TAU_MEDIUM);
  const LEAVES = bank.add(leavesGain.gain, 0, TAU_MEDIUM);
  const GRAVEL = bank.add(gravelGain.gain, 0, TAU_MEDIUM);
  const LEAVES_RATE = bank.add(leavesSource.playbackRate, 1, TAU_SLOW, 0.02);
  const GRAVEL_RATE = bank.add(gravelSource.playbackRate, 1, TAU_SLOW, 0.02);
  const SQUEAL = bank.add(squealGain.gain, 0, TAU_QUICK);
  const SCRUB = bank.add(scrubGain.gain, 0, TAU_QUICK);
  const LOW_A = bank.add(lowA.frequency, 800, TAU_QUICK, 0.005);
  const LOW_B = bank.add(lowB.frequency, 800, TAU_QUICK, 0.005);
  const HIGH_A = bank.add(highA.frequency, 800 * SQUEAL_RATIO, TAU_QUICK, 0.005);
  const HIGH_B = bank.add(highB.frequency, 800 * SQUEAL_RATIO, TAU_QUICK, 0.005);
  const VOICE_A = bank.add(voiceFrequencies[0]!, 800, TAU_QUICK, 0.005);
  const VOICE_B = bank.add(voiceFrequencies[1]!, 800 * SQUEAL_DETUNE, TAU_QUICK, 0.005);

  const roarK = dbToGain(LEVEL.roarDb);
  const rumbleK = dbToGain(LEVEL.rumbleDb);
  const hissK = dbToGain(LEVEL.hissDb);
  const leavesK = dbToGain(LEVEL.leavesDb);
  const gravelK = dbToGain(LEVEL.gravelDb);
  const scrubK = dbToGain(LEVEL.scrubDb);

  return {
    exterior,
    cabin,
    update(speedMps, slip01, onGround, surface): void {
      const t = bank.next;
      const mix = surfaceMix(surface);
      const roll = tyreRollLevel(speedMps, onGround);
      const speed = speedMps < 0 ? -speedMps : speedMps;
      t[ROAR_HZ] = tyreRollCentreHz(speedMps);
      t[ROAR] = roll * mix.roar * roarK;
      t[RUMBLE] = roll * mix.rumble * rumbleK;
      t[HISS] = roll * mix.hiss * hissK;
      // granular surfaces are loudest at low and middle speeds, where single grains are heard
      const grain = onGround ? Math.sqrt(clamp01(speed / 18)) : 0;
      t[LEAVES] = grain * mix.leaves * leavesK;
      t[GRAVEL] = grain * mix.gravel * gravelK;
      const rate = 0.55 + 0.045 * (speed < 40 ? speed : 40);
      t[LEAVES_RATE] = rate;
      t[GRAVEL_RATE] = rate;

      const slide = squealLevel(slip01, speedMps, onGround);
      t[SQUEAL] = slide * mix.squeal;
      t[SCRUB] = slide * mix.scrub * scrubK;
      const hz = squealHz(slip01, speedMps);
      t[LOW_A] = hz;
      t[LOW_B] = hz * 1.006;
      t[HIGH_A] = hz * SQUEAL_RATIO;
      t[HIGH_B] = hz * SQUEAL_RATIO * 0.994;
      t[VOICE_A] = hz;
      t[VOICE_B] = hz * SQUEAL_DETUNE;
    },
  };
}
