/**
 * Script-free engine: the same voice built from native nodes only, for browsers or situations
 * where the AudioWorklet cannot run. No code executes on the audio thread.
 *
 * - One ConstantSource carries the cycle frequency; every oscillator's frequency is a fixed
 *   multiple of it, so the whole harmonic stack stays phase-locked while the revs move.
 * - Each exhaust branch is one PeriodicWave, one engine cycle long, computed from the voice's
 *   firing order: a pulse for every cylinder that feeds the branch, at its place in the cycle,
 *   with its own strength and runner delay. The orders between the firing harmonics (the growl)
 *   are therefore in the wave itself, for any cylinder count and layout.
 * - Low-passed noise on the pitch and on the level of the oscillators stands in for the
 *   cycle-to-cycle scatter of the worklet model; noise gated by the pulse wave is the flow noise.
 * - Load opens a low-pass and drives a waveshaper; peaking filters stand in for the pipe
 *   resonances and formants, all-pass filters for the silencer; the loudness law is the same as
 *   the worklet engine's.
 * - The intake is its own rounder oscillator at the firing frequency, with the turbocharger's
 *   whistle, rush and diverter valve beside it when the voice has one; the mechanical layer is
 *   gear whine plus pulsed noise; overrun crackle is a pre-rendered loop.
 *
 * It is less alive than the worklet model (no per-event scatter), but it follows revs and load
 * the same way and feeds the mixer the same four stems.
 */
import {
  airFlow,
  blowdownCutoffHz,
  boostStrength,
  boostTarget,
  clamp,
  clamp01,
  combustionLoad,
  cycleHz,
  dbToGain,
  engineLoudnessDb,
  firingHz,
  intakeLevel,
  lerp,
  orderHz,
  pipeResonanceHz,
  shaperDrive,
  slewVoiceRpm,
  smoothingCoefficient,
  smoothstep,
  spoolSeconds,
  tiltCornerHz,
  voiceSpeed,
} from '../mapping';
import { Prng } from '../prng';
import { ParamBank, TAU_FAST, TAU_QUICK, TAU_SNAP, biquad, chain, gainNode, lfoSource, loopSource, monoBuffer } from '../nodes';
import { crackleLoop } from '../layers/synth';
import { calibrationFor, rawExhaustDb, rawIntakeDb } from './calibration';
import type { EngineOptions, EngineSource } from './source';
import type { EngineVoice } from './voice';

/** harmonics of the cycle frequency in a branch wave */
const CYCLE_HARMONICS = 384;
/**
 * Every oscillator runs at a fixed multiple of the cycle frequency. At 120 rpm one four-stroke
 * cycle takes one second, so a frequency mapping evaluated there gives its multiple directly.
 */
const RPM_OF_ONE_CYCLE_PER_SECOND = 120;
const SHAPER_RANGE = 4;
/** RMS pitch scatter of the oscillators, cents */
const JITTER_CENTS = 14;

/**
 * One exhaust branch over one engine cycle: the pulses of the cylinders that feed it, as a
 * Fourier series. `seed` sets the imperfections both branches share.
 */
export function branchSpectrum(voice: EngineVoice, bank: number, seed: number, harmonics: number = CYCLE_HARMONICS): { real: Float32Array; imag: Float32Array } {
  const e = voice.exhaust;
  const n = voice.cylinders;
  // runner delays are times, a wave holds phases: convert at a speed in the middle of the range
  const referenceRpm = voice.idleRpm + 0.4 * (voice.redlineRpm - voice.idleRpm);
  const referenceCycleHz = cycleHz(referenceRpm);
  const kappa = tiltCornerHz(voice, 0.3, referenceRpm) / referenceCycleHz;
  const taperAt = 18 * n;
  const shared = new Prng(seed);
  const build = new Prng(seed ^ 0x51ed270b);
  const gain = new Float64Array(n);
  const delay = new Float64Array(n);
  for (let c = 0; c < n; c++) {
    gain[c] = e.cylinderGain[c]! + e.cylinderGainSpread * clamp(build.gauss(), -2, 2);
    delay[c] = (e.cylinderDelayS[c]! + build.next() * e.cylinderDelaySpreadS) * referenceCycleHz;
  }
  const real = new Float32Array(harmonics + 1);
  const imag = new Float32Array(harmonics + 1);
  for (let m = 1; m <= harmonics; m++) {
    let re = 0;
    let im = 0;
    for (let j = 0; j < n; j++) {
      const cylinder = voice.firingOrder[j]!;
      if (voice.bankOf[cylinder] !== bank) continue;
      const phase = -2 * Math.PI * m * (j / n + delay[cylinder]!);
      re += gain[cylinder]! * Math.cos(phase);
      im += gain[cylinder]! * Math.sin(phase);
    }
    // each pulse is an exponential decay, 1 / (1 + j m / kappa), tapered at the top: the highest
    // harmonics of a real engine are noise, not tone
    const x = m / kappa;
    const taper = 1 / (1 + (m / taperAt) * (m / taperAt));
    const magnitude = (taper / Math.sqrt(1 + x * x)) * (1 + 0.1 * shared.bipolar());
    const phase = -Math.atan(x) + 0.2 * shared.bipolar();
    const c = Math.cos(phase);
    const s = Math.sin(phase);
    real[m] = magnitude * (re * c - im * s);
    imag[m] = -magnitude * (re * s + im * c);
  }
  return { real, imag };
}

function intakeWave(ctx: BaseAudioContext, prng: Prng): PeriodicWave {
  const count = 16;
  const real = new Float32Array(count + 1);
  const imag = new Float32Array(count + 1);
  for (let n = 1; n <= count; n++) {
    const magnitude = 1 / Math.pow(n, 1.7);
    const phase = 0.5 * prng.bipolar();
    real[n] = magnitude * Math.sin(phase);
    imag[n] = magnitude * Math.cos(phase);
  }
  return ctx.createPeriodicWave(real, imag);
}

function tanhCurve(points: number, drive: number): Float32Array<ArrayBuffer> {
  const curve = new Float32Array(points);
  for (let i = 0; i < points; i++) {
    const x = (i / (points - 1)) * 2 - 1;
    curve[i] = Math.tanh(x * drive);
  }
  return curve;
}

export interface FallbackOptions extends EngineOptions {
  /** analysis hook: bypass the loudness tables so they can be measured */
  rawLevels?: boolean;
  /** analysis hook: >= 0 forces the combustion load */
  loadOverride?: number;
}

export function createFallbackEngine(ctx: BaseAudioContext, options: FallbackOptions, noise: AudioBuffer, lfo: AudioBuffer): EngineSource {
  const fs = ctx.sampleRate;
  const voice = options.voice;
  const e = voice.exhaust;
  const cal = calibrationFor(voice.id);
  const prng = new Prng(options.seed ^ 0x0f4b17);
  const idle = options.idleRpm;
  const span = options.redlineRpm - options.idleRpm;
  const firingMultiple = firingHz(RPM_OF_ONE_CYCLE_PER_SECOND, voice.cylinders);
  const sources: AudioScheduledSourceNode[] = [];
  const nodes: AudioNode[] = [];
  const keep = <T extends AudioNode>(node: T): T => {
    nodes.push(node);
    return node;
  };

  // ---- the crank: one control signal, every oscillator a fixed multiple of it ----
  const crank = ctx.createConstantSource();
  crank.offset.value = cycleHz(idle);
  crank.start();
  sources.push(crank);
  // a few cents of slow drift, shared by all oscillators so they stay locked
  const drift = lfoSource(ctx, lfo, 6.4, 0.41);
  sources.push(drift);
  const driftDepth = keep(gainNode(ctx, 5));
  drift.connect(driftDepth);
  // Combustion never repeats exactly. A little low-passed noise on the pitch of every oscillator
  // smears each harmonic in proportion to its number, so the low ones stay tonal and the top of
  // the stack dissolves into noise, as phasing scatter does in the worklet model.
  const jitterNoise = loopSource(ctx, noise, 0.77, 1.05);
  sources.push(jitterNoise);
  const jitterDepth = keep(gainNode(ctx, JITTER_CENTS / 0.049));
  chain(jitterNoise, keep(biquad(ctx, 'lowpass', 100, 0.5)), jitterDepth);

  const oscillator = (multiple: number, wave: PeriodicWave | null): OscillatorNode => {
    const osc = ctx.createOscillator();
    if (wave) osc.setPeriodicWave(wave);
    osc.frequency.value = 0;
    const ratio = keep(gainNode(ctx, multiple));
    crank.connect(ratio);
    ratio.connect(osc.frequency);
    driftDepth.connect(osc.detune);
    jitterDepth.connect(osc.detune);
    osc.start();
    sources.push(osc);
    return osc;
  };

  // the noise buffer is stereo: each branch gets a channel of its own, and every chain stays mono
  const noiseSource = loopSource(ctx, noise, 1.07, 0.21);
  sources.push(noiseSource);
  const noiseChannels = keep(ctx.createChannelSplitter(2));
  noiseSource.connect(noiseChannels);
  const noiseOf = (channel: number): GainNode => {
    const tap = keep(gainNode(ctx, 1));
    noiseChannels.connect(tap, channel);
    return tap;
  };
  const noiseA = noiseOf(0);
  const noiseB = noiseOf(1);
  const crackleBuffer = monoBuffer(ctx, crackleLoop(fs, 4, new Prng(options.seed ^ 0x51c2a9), voice.overrun.popS, voice.overrun.crackS), fs);

  // ---- exhaust: two branches, crossed over into two tailpipes ----
  // the shaper sees the signal at a quarter scale, so its curve covers inputs up to +-4
  const shaperCurve = tanhCurve(2049, SHAPER_RANGE);
  const stems: GainNode[] = [];
  // parameter slots (see ParamBank): set() writes numbers, one flush schedules what changed
  const slots = new ParamBank();
  const BLOW: number[] = [];
  const HARD_HZ: number[] = [];
  const HARD_DB: number[] = [];
  const RASP: number[] = [];
  const ROAR: number[] = [];
  const DRIVE: number[] = [];
  const OUT: number[] = [];
  const CRACKLE: number[] = [];
  const cutGains: GainNode[] = [];
  const branches: AudioNode[] = [];
  const branchOscillators: OscillatorNode[] = [];
  for (let b = 0; b < 2; b++) {
    const spectrum = branchSpectrum(voice, b, options.seed ^ 0x3a7f11);
    const osc = oscillator(1, ctx.createPeriodicWave(spectrum.real, spectrum.imag));
    branchOscillators.push(osc);
    // the branch's extra path to the point where the two meet
    let node: AudioNode = osc;
    if (e.bankDelayS[b]! > 0) {
      const delay = keep(ctx.createDelay(0.05));
      delay.delayTime.value = e.bankDelayS[b]!;
      node = chain(node, delay);
    }
    branches.push(chain(node, keep(gainNode(ctx, e.bankGain[b]!))));
  }
  const own = (1 + e.bankSeparation) / 2;
  const other = (1 - e.bankSeparation) / 2;
  // cycle-to-cycle strength: slow noise on the level of both pipes
  const scatterNoise = loopSource(ctx, noise, 0.61, 0.83);
  sources.push(scatterNoise);
  const scatter = keep(gainNode(ctx, 0.5));
  chain(scatterNoise, keep(biquad(ctx, 'lowpass', 60, 0.5)), scatter);
  for (let b = 0; b < 2; b++) {
    const mix = keep(gainNode(ctx, 1));
    chain(branches[b]!, keep(gainNode(ctx, own)), mix);
    chain(branches[1 - b]!, keep(gainNode(ctx, other)), mix);
    // flow noise that follows the pulses
    const raspVca = keep(gainNode(ctx, 0));
    const raspDepth = keep(gainNode(ctx, 0));
    branchOscillators[b]!.connect(raspDepth);
    raspDepth.connect(raspVca.gain);
    chain(b === 0 ? noiseA : noiseB, keep(biquad(ctx, 'bandpass', Math.sqrt(e.rasp.lowHz * e.rasp.highHz) * (1 + 0.12 * b), 0.5)), raspVca, mix);
    // overrun crackle
    const crackle = loopSource(ctx, crackleBuffer, 1 + 0.07 * b, 0.4 + 1.7 * b);
    sources.push(crackle);
    const crackleGain = keep(gainNode(ctx, 0));
    crackle.connect(crackleGain);

    const blow = keep(biquad(ctx, 'lowpass', 900, 0.75));
    // The wave holds one pulse shape; under load the real pulse is shorter. A shelf above the
    // pulse's corner, raised and lowered with load, stands in for that.
    const hardness = keep(biquad(ctx, 'highshelf', 400, 0.7, 0));
    const breathing = keep(gainNode(ctx, 1));
    scatter.connect(breathing.gain);
    // the crackle and the pipe's own turbulence join after the load low-pass: a pop is bright
    // even when the engine is coasting
    const piped = keep(gainNode(ctx, 1));
    chain(mix, hardness, blow, breathing, piped);
    crackleGain.connect(piped);
    const roarGain = keep(gainNode(ctx, 0));
    chain(b === 0 ? noiseB : noiseA, keep(biquad(ctx, 'bandpass', e.roar.hz * (1 + 0.08 * b), e.roar.q)), roarGain, piped);
    let node: AudioNode = piped;
    for (let mode = 0; mode < 3; mode++) {
      const peak = keep(biquad(ctx, 'peaking', pipeResonanceHz(voice, e.pipeLengthM[b]!, 0.45, mode), 3.2, 5 - mode));
      node.connect(peak);
      node = peak;
    }
    // the silencer: three all-pass sections spread each pulse without changing the spectrum
    for (const delayS of e.silencer.delaysS[b]!) {
      const spread = keep(biquad(ctx, 'allpass', 0.5 / delayS, 0.6));
      node.connect(spread);
      node = spread;
    }
    for (const [hz, q, gain] of e.formants[b]!) {
      const peak = keep(biquad(ctx, 'peaking', hz, q, 20 * Math.log10(1 + gain)));
      node.connect(peak);
      node = peak;
    }
    const drive = keep(gainNode(ctx, 0.4 / SHAPER_RANGE));
    const shaper = keep(ctx.createWaveShaper());
    shaper.curve = shaperCurve;
    shaper.oversample = '2x';
    const cut = keep(gainNode(ctx, 1));
    const out = keep(gainNode(ctx, 0));
    chain(node, drive, shaper, keep(biquad(ctx, 'highpass', e.highpassHz, 0.7)), cut, out);
    cutGains.push(cut);
    stems.push(out);
    BLOW.push(slots.add(blow.frequency, 900, TAU_FAST));
    HARD_HZ.push(slots.add(hardness.frequency, 400, TAU_FAST));
    HARD_DB.push(slots.add(hardness.gain, 0, TAU_FAST, 0.02, 0.05));
    RASP.push(slots.add(raspDepth.gain, 0, TAU_FAST));
    ROAR.push(slots.add(roarGain.gain, 0, TAU_QUICK));
    DRIVE.push(slots.add(drive.gain, 0.4 / SHAPER_RANGE, TAU_FAST));
    OUT.push(slots.add(out.gain, 0, TAU_FAST));
    CRACKLE.push(slots.add(crackleGain.gain, 0, TAU_QUICK));
  }

  // Rev limiter. The cut gain is 1 + chop * square + hold: with chop = 0.45 and hold = -0.45 it
  // alternates between 1 and 0.1 (bursts of ignition cut, never a boost); with hold = -0.9 alone
  // it sits at 0.1 for as long as the car says its limiter is cutting.
  const limiterOsc = ctx.createOscillator();
  limiterOsc.type = 'square';
  limiterOsc.frequency.value = voice.limiter.hz;
  limiterOsc.start();
  sources.push(limiterOsc);
  const limiterChop = keep(gainNode(ctx, 0));
  limiterOsc.connect(limiterChop);
  const limiterOne = ctx.createConstantSource();
  limiterOne.offset.value = 1;
  limiterOne.start();
  sources.push(limiterOne);
  const limiterHold = keep(gainNode(ctx, 0));
  limiterOne.connect(limiterHold);
  for (const cut of cutGains) {
    limiterChop.connect(cut.gain);
    limiterHold.connect(cut.gain);
  }
  const LIMITER_CHOP = slots.add(limiterChop.gain, 0, TAU_SNAP);
  const LIMITER_HOLD = slots.add(limiterHold.gain, 0, TAU_SNAP);

  // ---- intake ----
  const intakeOsc = oscillator(firingMultiple, intakeWave(ctx, prng));
  const intakeLp = keep(biquad(ctx, 'lowpass', 300, 0.8));
  let intakeNode: AudioNode = chain(intakeOsc, intakeLp);
  for (const [hz, q, gain] of voice.intake.formants) {
    const peak = keep(biquad(ctx, 'peaking', hz, q, 20 * Math.log10(1 + gain)));
    intakeNode.connect(peak);
    intakeNode = peak;
  }
  const intakeOut = keep(gainNode(ctx, 0));
  chain(intakeNode, keep(biquad(ctx, 'highpass', voice.intake.highpassHz, 0.7)), intakeOut);
  const hissFilter = keep(biquad(ctx, 'bandpass', 2000, 0.7));
  const hissGain = keep(gainNode(ctx, 0));
  // the stem itself: the induction note behind its level control, plus sounds that have levels of their own
  const intakeStem = keep(gainNode(ctx, 1));
  chain(noiseA, hissFilter, hissGain, intakeOut);
  intakeOut.connect(intakeStem);
  stems.push(intakeStem);
  const INTAKE_LP = slots.add(intakeLp.frequency, 300, TAU_FAST);
  const INTAKE_OUT = slots.add(intakeOut.gain, 0, TAU_FAST);
  const HISS_HZ = slots.add(hissFilter.frequency, 2000, TAU_QUICK);
  const HISS = slots.add(hissGain.gain, 0, TAU_QUICK);

  // ---- turbocharger: whistle, rush of air, diverter valve ----
  const turbo = voice.turbo;
  let WHISTLE_HZ = -1;
  let WHISTLE_BAND_HZ = -1;
  let WHISTLE_TONE = -1;
  let WHISTLE_NOISE = -1;
  let WHOOSH_HZ = -1;
  let WHOOSH = -1;
  let blowOffGain: GainNode | null = null;
  let blowOffFilter: BiquadFilterNode | null = null;
  if (turbo) {
    const whistleOsc = ctx.createOscillator();
    whistleOsc.frequency.value = turbo.whistleHz[0];
    whistleOsc.start();
    sources.push(whistleOsc);
    const whistleTone = keep(gainNode(ctx, 0));
    chain(whistleOsc, whistleTone, intakeStem);
    const whistleBand = keep(biquad(ctx, 'bandpass', turbo.whistleHz[0], 28));
    const whistleNoise = keep(gainNode(ctx, 0));
    chain(noiseB, whistleBand, whistleNoise, intakeStem);
    const whooshBand = keep(biquad(ctx, 'bandpass', turbo.whooshHz[0], 0.9));
    const whoosh = keep(gainNode(ctx, 0));
    chain(noiseA, whooshBand, whoosh, intakeStem);
    blowOffFilter = keep(biquad(ctx, 'bandpass', 2500, 1.1));
    blowOffGain = keep(gainNode(ctx, 0));
    const flutter = ctx.createOscillator();
    flutter.frequency.value = turbo.blowOffFlutterHz;
    flutter.start();
    sources.push(flutter);
    const fluttered = keep(gainNode(ctx, 0.72));
    chain(flutter, keep(gainNode(ctx, 0.28))).connect(fluttered.gain);
    chain(noiseB, blowOffFilter, blowOffGain, fluttered, intakeStem);
    WHISTLE_HZ = slots.add(whistleOsc.frequency, turbo.whistleHz[0], TAU_QUICK, 0.002);
    WHISTLE_BAND_HZ = slots.add(whistleBand.frequency, turbo.whistleHz[0], TAU_QUICK, 0.002);
    WHISTLE_TONE = slots.add(whistleTone.gain, 0, TAU_QUICK);
    WHISTLE_NOISE = slots.add(whistleNoise.gain, 0, TAU_QUICK);
    WHOOSH_HZ = slots.add(whooshBand.frequency, turbo.whooshHz[0], TAU_QUICK);
    WHOOSH = slots.add(whoosh.gain, 0, TAU_QUICK);
  }
  /** gain that brings white noise through a band-pass of this centre and Q to unit RMS */
  const bandNorm = (hz: number, q: number): number => 1 / (Math.sqrt(1 / 3) * Math.sqrt(Math.min(fs / 2, ((Math.PI / 2) * hz) / q) / (fs / 2)));

  // ---- mechanical ----
  const mechOut = keep(gainNode(ctx, 1));
  const whineGain = keep(gainNode(ctx, 0));
  chain(oscillator(orderHz(RPM_OF_ONE_CYCLE_PER_SECOND, voice.mechanical.whineOrders[0]), null), whineGain, mechOut);
  chain(oscillator(orderHz(RPM_OF_ONE_CYCLE_PER_SECOND, voice.mechanical.whineOrders[1]), null), keep(gainNode(ctx, 0.45)), whineGain);
  // valve ticks: noise pulsed twice per firing interval
  const tickVca = keep(gainNode(ctx, 0));
  const valves = oscillator(firingMultiple, null);
  valves.type = 'sawtooth';
  valves.connect(tickVca.gain);
  const tickGain = keep(gainNode(ctx, 0));
  chain(noiseB, keep(biquad(ctx, 'bandpass', voice.mechanical.tickBandsHz[0], 1.2)), tickVca, tickGain, mechOut);
  chain(noiseB, keep(biquad(ctx, 'bandpass', voice.mechanical.tickBandsHz[1], 2)), keep(gainNode(ctx, 0.6)), tickVca);
  stems.push(mechOut);
  const WHINE = slots.add(whineGain.gain, 0, TAU_QUICK);
  const TICK = slots.add(tickGain.gain, 0, TAU_QUICK);
  // pitch is held to a twentieth of a percent: under a cent
  const CRANK = slots.add(crank.offset, cycleHz(idle), TAU_SNAP, 0.0005);
  const BLOW_A = BLOW[0]!;
  const BLOW_B = BLOW[1]!;
  const HARD_HZ_A = HARD_HZ[0]!;
  const HARD_HZ_B = HARD_HZ[1]!;
  const HARD_DB_A = HARD_DB[0]!;
  const HARD_DB_B = HARD_DB[1]!;
  /** load at which the branch waves' pulse shape was computed (see branchSpectrum) */
  const waveLoadFactor = e.tilt.loadFloor + e.tilt.loadGain * 0.3;
  const RASP_A = RASP[0]!;
  const RASP_B = RASP[1]!;
  const ROAR_A = ROAR[0]!;
  const ROAR_B = ROAR[1]!;
  const DRIVE_A = DRIVE[0]!;
  const DRIVE_B = DRIVE[1]!;
  const OUT_A = OUT[0]!;
  const OUT_B = OUT[1]!;
  const CRACKLE_A = CRACKLE[0]!;
  const CRACKLE_B = CRACKLE[1]!;
  const roarNorm = bandNorm(e.roar.hz, e.roar.q);

  // ---- control state (the block-rate half of the worklet model, at frame rate) ----
  // Kept in a typed array: numbers captured by a closure are boxed on every write, a slot is not.
  const RPM = 0;
  const THR = 1;
  const HEAT = 2;
  const LAST_NOW = 3;
  const BLIP_END = 4;
  const CUT_END = 5;
  const BURBLE = 6;
  const BOOST = 7;
  const st = new Float64Array(8);
  st[RPM] = idle;
  st[LAST_NOW] = -1;
  st[BLIP_END] = -1;
  st[CUT_END] = -1;
  st[BURBLE] = clamp01(options.burble);
  const raw = options.rawLevels === true;
  const forcedLoad = options.loadOverride ?? -1;
  const s = voice.shift;
  const o = voice.overrun;
  const m = voice.mechanical;

  return {
    kind: 'fallback',
    exhaustL: stems[0]!,
    exhaustR: stems[1]!,
    intake: stems[2]!,
    mechanical: stems[3]!,
    set(rpm01In, throttleIn, limiter, now): void {
      const dt = st[LAST_NOW]! < 0 ? 0 : clamp(now - st[LAST_NOW]!, 0, 0.1);
      st[LAST_NOW] = now;
      const previousThr = st[THR]!;
      const thr = previousThr + (clamp01(throttleIn) - previousThr) * smoothingCoefficient(dt, 0.022);
      st[THR] = thr;
      const target01 = clamp01(rpm01In);
      const rpm = slewVoiceRpm(voice, st[RPM]!, idle + target01 * span, dt);
      st[RPM] = rpm;
      const rpm01 = clamp01((rpm - idle) / span);
      const speed = voiceSpeed(voice, rpm);
      const t = slots.next;
      t[CRANK] = cycleHz(rpm);

      let pedal = thr;
      if (now < st[BLIP_END]!) {
        const t = 1 - (st[BLIP_END]! - now) / s.blipS;
        const blip = s.blipLoad * (0.4 + 0.6 * smoothstep(0.1, 0.6, st[HEAT]!)) * Math.sin(Math.PI * clamp01(t)) * smoothstep(0.1, 0.3, rpm01);
        if (blip > pedal) pedal = blip;
      }
      const cutting = now < st[CUT_END]!;
      const forced = forcedLoad >= 0;
      const load = forced ? clamp01(forcedLoad) : cutting ? 0 : combustionLoad(voice, pedal, rpm, idle);
      const heatTarget = load * (0.25 + 0.75 * speed);
      const heat = st[HEAT]! + (heatTarget - st[HEAT]!) * smoothingCoefficient(dt, heatTarget > st[HEAT]! ? o.heatRiseS : o.heatFallS);
      st[HEAT] = heat;
      const overrunFrom = idle + o.fromAboveIdleRpm;
      const overrun = !forced && pedal < 0.04 && rpm > overrunFrom && !cutting;
      const crackle = overrun ? (o.popLevel / 3.2) * Math.pow(st[BURBLE]!, 0.8) * heat * smoothstep(overrunFrom, idle + o.fullAboveIdleRpm, rpm) : 0;
      // the car's own limiter flag holds the cut; without it the limiter is inferred and chops
      if (!forced && limiter) {
        t[LIMITER_CHOP] = 0;
        t[LIMITER_HOLD] = -0.9;
      } else if (!forced && target01 >= voice.limiter.rpm01 && thr > 0.5) {
        t[LIMITER_CHOP] = 0.45;
        t[LIMITER_HOLD] = -0.45;
      } else {
        t[LIMITER_CHOP] = 0;
        t[LIMITER_HOLD] = 0;
      }

      // turbocharger speed: it lags the load, and a shut throttle lets the charge air go
      let boost = st[BOOST]!;
      let swell = 1;
      if (turbo) {
        if (!forced && previousThr > 0.2 && thr <= 0.2 && boost > turbo.blowOffThreshold && blowOffGain && blowOffFilter) {
          const level = dbToGain(turbo.blowOffDb) * boost * bandNorm(1400 + 2800 * boost, 1.1);
          const g = blowOffGain.gain;
          g.cancelScheduledValues(now);
          g.setValueAtTime(level, now);
          g.setTargetAtTime(0, now, turbo.blowOffS);
          const f = blowOffFilter.frequency;
          f.cancelScheduledValues(now);
          f.setValueAtTime(1400 + 2800 * boost, now);
          f.setTargetAtTime(1400, now, turbo.blowOffS);
          boost *= 0.4;
        }
        const goal = boostTarget(voice, load, speed);
        boost += (goal - boost) * smoothingCoefficient(dt, spoolSeconds(voice, speed, goal > boost));
        st[BOOST] = boost;
        // the tables hold the settled level; while the turbo is still coming up the engine is short of it
        swell = boostStrength(voice, boost) / boostStrength(voice, goal > boost ? goal : boost);
        const flow = airFlow(pedal, speed);
        const turn = Math.pow(boost, 0.7);
        const whistleHz = lerp(turbo.whistleHz[0], turbo.whistleHz[1], turn);
        const whistle = dbToGain(turbo.whistleDb) * Math.pow(boost, 1.5);
        t[WHISTLE_HZ] = whistleHz;
        t[WHISTLE_BAND_HZ] = whistleHz;
        t[WHISTLE_TONE] = 0.45 * whistle;
        t[WHISTLE_NOISE] = 0.95 * whistle * bandNorm(whistleHz, 28);
        const whooshHz = lerp(turbo.whooshHz[0], turbo.whooshHz[1], boost);
        t[WHOOSH_HZ] = whooshHz;
        t[WHOOSH] = dbToGain(turbo.whooshDb) * boost * (0.4 + 0.6 * Math.sqrt(flow)) * bandNorm(whooshHz, 0.9);
      }

      const blowHz = blowdownCutoffHz(voice, load, speed);
      const drive = shaperDrive(voice, load, speed);
      const outDb = raw ? 0 : engineLoudnessDb(voice, rpm01, load) - rawExhaustDb(cal, rpm, load, true);
      const out = dbToGain(outDb) * swell;
      const flow = airFlow(forced ? load : pedal, speed);
      t[BLOW_A] = blowHz;
      t[BLOW_B] = blowHz;
      const corner = clamp(1.4 * tiltCornerHz(voice, load, rpm), 60, fs * 0.4);
      const harder = 20 * Math.log10((e.tilt.loadFloor + e.tilt.loadGain * load) / waveLoadFactor);
      t[HARD_HZ_A] = corner;
      t[HARD_HZ_B] = corner;
      t[HARD_DB_A] = harder;
      t[HARD_DB_B] = harder;
      const rasp = 3 * (e.rasp.base + e.rasp.load * load);
      t[RASP_A] = rasp;
      t[RASP_B] = rasp;
      const roar = (e.roar.base + e.roar.flow * flow) * roarNorm;
      t[ROAR_A] = roar;
      t[ROAR_B] = roar;
      t[DRIVE_A] = drive / SHAPER_RANGE;
      t[DRIVE_B] = drive / SHAPER_RANGE;
      t[OUT_A] = out;
      t[OUT_B] = out;
      // crackle is specified at the output, like the worklet engine's pops
      const crackleGain = crackle / (out > 0.05 ? out : 0.05) / drive;
      t[CRACKLE_A] = crackleGain;
      t[CRACKLE_B] = crackleGain;

      const fire = firingHz(rpm, voice.cylinders);
      t[INTAKE_LP] = clamp(voice.intake.lowpassRatio * fire, 160, fs * 0.4);
      const closed = voice.intake.closedLevel;
      const opening = closed + (1 - closed) * Math.pow(forced ? load : thr, 1.4);
      const intakeDb = raw ? 0 : engineLoudnessDb(voice, rpm01, 1) + voice.intake.relativeDb + 20 * Math.log10(intakeLevel(voice, 1, speed) / intakeLevel(voice, 1, 1)) - rawIntakeDb(cal, rpm, true);
      t[INTAKE_OUT] = dbToGain(intakeDb) * (raw ? 1 : opening) * (cutting ? 0.2 : 1);
      t[HISS_HZ] = 1800 + 2400 * flow;
      t[HISS] = 1.7 * voice.intake.hiss * Math.sqrt(flow);

      t[WHINE] = dbToGain(m.whineDb[0] + m.whineDb[1] * speed + m.whineDb[2] * load);
      t[TICK] = dbToGain(m.tickDb[0] - 11 + m.tickDb[1] * speed);
      slots.flush(now);
    },
    shift(direction, now): void {
      if (direction >= 0) {
        const depth = smoothstep(0.2, 0.7, st[THR]!) * smoothstep(0.08, 0.3, clamp01((st[RPM]! - idle) / span));
        if (depth < 0.02) return;
        const hold = s.cutHoldS * (0.5 + 0.5 * depth);
        st[CUT_END] = now + hold;
        // (an indexed loop: a gear change creates no iterator objects either)
        for (let k = 0; k < cutGains.length; k++) {
          const g = cutGains[k]!.gain;
          g.cancelScheduledValues(now);
          g.setValueAtTime(1, now);
          g.linearRampToValueAtTime(1 - 0.85 * depth, now + s.cutAttackS);
          g.setValueAtTime(1 - 0.85 * depth, now + hold);
          // relight with a short bark, then settle
          g.linearRampToValueAtTime(1 + 0.25 * depth * Math.min(1, s.crack), now + hold + s.cutReleaseS);
          g.linearRampToValueAtTime(1, now + hold + s.cutReleaseS + 0.05);
        }
      } else {
        st[BLIP_END] = now + s.blipS;
      }
    },
    setBurble(amount01): void {
      st[BURBLE] = clamp01(amount01);
    },
    dispose(): void {
      for (const source of sources) {
        try {
          source.stop();
        } catch {
          // already stopped
        }
        source.disconnect();
      }
      for (const node of nodes) node.disconnect();
    },
  };
}
