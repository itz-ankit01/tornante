/**
 * Wind by speed. Outside the car it is a low rush that brightens as speed rises, with slow
 * gusts; inside it is the duller rush of air around the cabin. A roadside camera stands still,
 * so the mixer mutes this layer there.
 */
import { dbToGain, windCutoffHz, windLevel } from '../mapping';
import { type ParamBank, TAU_SLOW, biquad, chain, gainNode, lfoSource, loopSource } from '../nodes';

/** Output gains (dB) at top speed. Tuned against offline renders. */
const LEVEL = { rushDb: -7, hissDb: -21, cabinDb: -2.5 } as const;

export interface WindLayer {
  /** stereo, exterior cameras that travel with the car */
  readonly exterior: AudioNode;
  /** stereo, cockpit */
  readonly cabin: AudioNode;
  /** Write this frame's targets into the parameter bank (the graph flushes it). */
  update(speedMps: number): void;
}

export function createWind(ctx: BaseAudioContext, buffers: { noise: AudioBuffer; lfo: AudioBuffer }, bank: ParamBank): WindLayer {
  const noise = loopSource(ctx, buffers.noise, 1.13, 1.9);

  // slow gusts: +-30 % in level, shared by every band
  const gusts = gainNode(ctx, 1);
  const gustLfo = lfoSource(ctx, buffers.lfo, 27, 0.34);
  chain(gustLfo, gainNode(ctx, 0.3)).connect(gusts.gain);
  noise.connect(gusts);

  const rushFilter = biquad(ctx, 'lowpass', 300, 0.45);
  const rushGain = gainNode(ctx, 0);
  chain(gusts, rushFilter, biquad(ctx, 'highpass', 85, 0.7), rushGain);
  const hissGain = gainNode(ctx, 0);
  chain(gusts, biquad(ctx, 'bandpass', 2700, 0.5), hissGain);
  const exterior = gainNode(ctx, 1);
  rushGain.connect(exterior);
  hissGain.connect(exterior);
  // Two unrelated noise channels sound like wind inside the head on headphones. Adding their sum
  // back to both sides keeps the width but anchors it (channel correlation about 0.6).
  const anchor = (from: AudioNode, to: AudioNode): void => {
    const mono = gainNode(ctx, 1);
    mono.channelCount = 1;
    mono.channelCountMode = 'explicit';
    chain(from, mono, to);
  };
  anchor(rushGain, exterior);
  anchor(hissGain, exterior);

  const cabinGain = gainNode(ctx, 0);
  const cabin = gainNode(ctx, 1);
  chain(gusts, biquad(ctx, 'bandpass', 430, 0.45), biquad(ctx, 'lowpass', 1500, 0.6), cabinGain, cabin);
  anchor(cabinGain, cabin);

  const RUSH_HZ = bank.add(rushFilter.frequency, 300, TAU_SLOW);
  const RUSH = bank.add(rushGain.gain, 0, TAU_SLOW);
  const HISS = bank.add(hissGain.gain, 0, TAU_SLOW);
  const CABIN = bank.add(cabinGain.gain, 0, TAU_SLOW);
  const rushK = dbToGain(LEVEL.rushDb);
  const hissK = dbToGain(LEVEL.hissDb);
  const cabinK = dbToGain(LEVEL.cabinDb);

  return {
    exterior,
    cabin,
    update(speedMps): void {
      const t = bank.next;
      const level = windLevel(speedMps);
      t[RUSH_HZ] = windCutoffHz(speedMps);
      t[RUSH] = level * rushK;
      // the hiss comes in later than the rush: it needs real speed
      t[HISS] = level * Math.sqrt(level) * hissK;
      t[CABIN] = level * cabinK;
    },
  };
}
