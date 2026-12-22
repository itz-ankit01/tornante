/**
 * Master chain: gentle bus compression, a peak limiter, and a soft clipper that makes clipping
 * impossible by construction.
 *
 *   world ─► compressor ─► makeup trim ─►(+)─► limiter ─► makeup trim ─► soft clipper ─► output
 *                                  UI ────┘
 *
 * The Web Audio DynamicsCompressorNode adds makeup gain of its own, derived from its curve; the
 * two trims take exactly that back out (measured, see docs/audio.md), so a quiet signal passes
 * at unity and the chain only ever turns loud things down. The clipper is linear below its knee
 * and its curve tops out at `ceilingLin`, which is the hard ceiling of the whole game: nothing
 * after it adds gain.
 */
import { MASTER } from './config';
import { dbToGain, makeSoftClipCurve } from './mapping';
import { chain, gainNode } from './nodes';

/** the soft clipper's curve covers inputs up to this many times full scale */
const CLIP_RANGE = 2;

export interface MasterChain {
  /** everything in the world: engine, tyres, wind, ambience, impacts, reverb */
  readonly worldInput: AudioNode;
  /** UI sounds join after the bus compressor so a loud engine does not duck them */
  readonly uiInput: AudioNode;
  /** last node; connect it to the destination */
  readonly output: AudioNode;
}

export function createMasterChain(ctx: BaseAudioContext): MasterChain {
  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = MASTER.compressor.thresholdDb;
  compressor.knee.value = MASTER.compressor.kneeDb;
  compressor.ratio.value = MASTER.compressor.ratio;
  compressor.attack.value = MASTER.compressor.attackS;
  compressor.release.value = MASTER.compressor.releaseS;
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = MASTER.limiter.thresholdDb;
  limiter.knee.value = MASTER.limiter.kneeDb;
  limiter.ratio.value = MASTER.limiter.ratio;
  limiter.attack.value = MASTER.limiter.attackS;
  limiter.release.value = MASTER.limiter.releaseS;
  const mix = gainNode(ctx, 1);
  chain(compressor, gainNode(ctx, dbToGain(MASTER.compressor.makeupTrimDb)), mix);
  const clipper = ctx.createWaveShaper();
  clipper.curve = makeSoftClipCurve(4097, CLIP_RANGE, MASTER.kneeLin, MASTER.ceilingLin) as Float32Array<ArrayBuffer>;
  const output = chain(mix, limiter, gainNode(ctx, dbToGain(MASTER.limiter.makeupTrimDb) / CLIP_RANGE), clipper);
  return { worldInput: compressor, uiInput: mix, output };
}
