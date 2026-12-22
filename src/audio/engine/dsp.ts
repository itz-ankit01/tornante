/**
 * Engine voice synthesis: a multi-cylinder model driven by engine speed and load. What kind of
 * engine it is comes entirely from the voice record it is given (./voice.ts, ./voices.ts).
 *
 * Signal flow (per sample, nothing allocates):
 *
 *   crank phase --> firing events (one per cylinder per cycle, each with its own strength, runner
 *                   delay, slow drift, cycle-to-cycle scatter and phasing jitter; each cylinder
 *                   feeds one of two exhaust branches)
 *     exhaust, per branch: band-limited impulses -> pulse tilt (6 dB/oct) -> blow-down low-pass
 *                          (12 dB/oct, opens with load) -> flow noise carried by each pulse
 *     the branches meet in a crossover, then per tailpipe:
 *                          pipe turbulence -> pipe waveguide (odd quarter-wave resonances)
 *                          -> silencer (all-pass stages that spread each pulse) + overrun pops
 *                          -> fixed formants -> load-driven saturation -> jet noise
 *                          -> radiation high-pass
 *     intake:              suction pulses half a firing interval later -> rpm-tracking low-pass
 *                          -> saturation -> airbox formants -> throttle hiss
 *                          + turbocharger: compressor whistle, rush of air, diverter valve
 *     mechanical:          valve and injector ticks (each cylinder its own) + gear whine locked to
 *                          the crank
 *
 * The four stems (exhaust left, exhaust right, intake, mechanical) leave unmixed so the mixer can
 * build a cockpit and an exterior balance from them.
 *
 * Control inputs are plain fields; the caller sets them before `process()`. This file has no Web
 * Audio dependency: the AudioWorklet wraps it, and the unit tests and the lab run it in Node.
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
  cycleJitter,
  cylinderSpreadScale,
  dbToGain,
  engineLoudnessDb,
  exhaustReflection,
  firingHz,
  intakeLevel,
  lerp,
  orderHz,
  phasingJitterSeconds,
  pipeDelaySeconds,
  shaperDrive,
  slewVoiceRpm,
  smoothingCoefficient,
  smoothstep,
  spoolSeconds,
  tiltCornerHz,
  voiceSpeed,
  volumetricEfficiency,
} from '../mapping';
import { Prng } from '../prng';
import { BLIT_PHASES, BLIT_TAPS, makeBlitTable } from './blit';
import { type VoiceCalibration, calibrationFor, rawExhaustDb, rawIntakeDb } from './calibration';
import { Allpass, OnePole, PipeLoop, Svf } from './filters';
import type { EngineVoice } from './voice';
import { voiceById } from './voices';

/** stems, in output order: exhaust left, exhaust right, intake, mechanical */
export const STEM_COUNT = 4;

export interface EngineDspOptions {
  sampleRate: number;
  /** a voice record, or the id of one of the built-in voices (default: the default voice) */
  voice?: EngineVoice | string;
  /** seed for every random choice (cylinder spread, jitter, noise) */
  seed?: number;
  /** the car's own idle and redline: what `rpm01` 0 and 1 mean (default: the voice's range) */
  idleRpm?: number;
  redlineRpm?: number;
}

const BANKS = 2;
const FORMANTS = 3;
/** slow random processes: pulse hardness, blow-down, two pipes, six formant gains, turbo, speed */
const WANDER_HARDNESS = 0;
const WANDER_BLOWDOWN = 1;
const WANDER_PIPE = 2; // and 3
const WANDER_FORMANT = 4; // .. 9
const WANDER_TURBO = 10;
const WANDER_SPEED = 11;
const WANDERS = 12;
/** RMS of the uniform white noise the generator makes */
const NOISE_RMS = 1 / Math.sqrt(3);

/** tanh approximation (Pade 3/2): monotonic, within 2 %, saturating at |x| >= 3. Local so the per-sample loop calls it directly. */
function fastTanh(x: number): number {
  if (x > 3) return 1;
  if (x < -3) return -1;
  const x2 = x * x;
  return (x * (27 + x2)) / (27 + 9 * x2);
}

/** Gain that brings white noise through a unity-peak band-pass of this centre and Q to unit RMS. */
function bandNoiseNorm(hz: number, q: number, sampleRate: number): number {
  const bandwidth = Math.min(sampleRate / 2, ((Math.PI / 2) * hz) / q);
  return 1 / (NOISE_RMS * Math.sqrt(bandwidth / (sampleRate / 2)));
}

export class EngineDsp {
  readonly sampleRate: number;
  readonly voice: EngineVoice;
  /** the car's idle and redline: `rpm01` 0 and 1 */
  readonly idleRpm: number;
  readonly redlineRpm: number;

  // ---- control inputs -------------------------------------------------------------------------
  /** 0 at the car's idle, 1 at its redline */
  rpm01 = 0;
  /** pedal position 0..1 */
  throttle = 0;
  /** lift-off burble and crackle amount 0..1 */
  burble = 0.6;
  /** above 0.5: the car's rev limiter is cutting fuel right now (optional; without it the limiter is inferred) */
  limiter = 0;
  /** analysis hook: >= 0 forces the combustion load and disables overrun logic */
  loadOverride = -1;
  /** analysis hook: 0 removes every random element (jitter, noise, wander) */
  randomness = 1;
  /** analysis hook: 0 removes the slow wander only (used when measuring levels) */
  wander = 1;
  /** analysis hook: false bypasses the loudness tables (used to measure them) */
  calibrated = true;

  // ---- observable state (read-only for callers) -------------------------------------------------
  /** audible engine speed after slew limiting */
  rpm: number;
  /** effective combustion load 0..1 after ignition cuts */
  load = 0;
  /** exhaust heat 0..1 */
  heat = 0;
  /** ignition cut 0..1 (gear change or rev limiter) */
  cut = 0;
  /** turbocharger speed 0..1 (always 0 for a naturally aspirated voice) */
  boost = 0;
  /** diverter-valve envelope 0..1: jumps up when the throttle shuts under boost */
  blowOff = 0;

  // ---- random sources ---------------------------------------------------------------------------
  private readonly prng: Prng;
  private noiseState: number;
  private readonly cal: VoiceCalibration;

  // ---- excitation -------------------------------------------------------------------------------
  private readonly cylinders: number;
  private readonly order: Int32Array;
  private readonly bankOf: Int32Array;
  private readonly blit: Float32Array;
  private readonly ringA: Float32Array;
  private readonly ringB: Float32Array;
  private readonly ringI: Float32Array;
  private readonly ringMask: number;
  private ringPos = 0;
  /** each cylinder's fixed deviation from unit strength */
  private readonly cylDeviation: Float32Array;
  /** each cylinder's slowly drifting deviation */
  private readonly cylDrift: Float32Array;
  private readonly cylIntakeGain: Float32Array;
  /** runner plus branch delay of each cylinder, samples */
  private readonly cylDelay: Float32Array;
  private readonly cylTick: Float32Array;
  private readonly bankAmp: Float32Array;
  private driftIndex = 0;
  private fireIndex = 0;
  private intakeIndex = 0;
  private firingPhase = 0;
  private intakeDone = false;
  private phaseInc = 0;
  private whineA = 0;
  private whineB = 0;
  private lastTick = 1;

  // ---- block-rate synthesis parameters ------------------------------------------------------------
  private rpmCore: number;
  private thr = 0;
  private thrPrevious = 0;
  private wanderT = 0;
  private readonly wanderPhase1: number;
  private readonly wanderPhase2: number;
  private readonly slow = new Float32Array(WANDERS);
  private limiterPhase = 0;
  private shiftCutTimer = 0;
  private shiftCutDepth = 0;
  private barkPending = false;
  private blipTimer = 0;
  private bark = 0;
  private overrun = false;
  private crackleProbability = 0;
  private burbleProbability = 0;
  private combAmp = 0;
  private pumpAmp: number;
  private intakeAmp = 0;
  private ampJitter = 0;
  private timeJitterSamples = 0;
  private spreadScale = 1;
  private exciteScale = 1;
  private readonly baseDelay: number;
  private intakeExciteScale = 1;
  private raspK = 0;
  private roarK = 0;
  private drive = 0.5;
  private bias = 0;
  private biasOffset = 0;
  private jetK = 0;
  private hissLevel = 0;
  private tickLevel = 0;
  private whineLevel = 0;
  private popLevel = 0;
  private gainDb = -60;
  private gain = 0;
  private intakeGainDb = -60;
  private intakeGain = 0;
  private heatSlow = 0;
  private readonly raspNorm: number;
  private readonly roarNorm: number;
  private readonly jetNorm: number;

  // ---- turbocharger ---------------------------------------------------------------------------------
  private whistlePhase = 0;
  private whistleInc = 0;
  private whistleToneK = 0;
  private whistleNoiseK = 0;
  private whooshK = 0;
  private blowOffK = 0;
  private blowOffDecay = 0.999;
  private flutterPhase = 0;
  private flutterInc = 0;

  // ---- envelopes -----------------------------------------------------------------------------------
  private readonly pop = new Float32Array(BANKS);
  private readonly crack = new Float32Array(BANKS);
  private tickEnv = 0;
  private popDecay = 0.99;
  private crackDecay = 0.99;
  private tickDecay = 0.99;

  // ---- filters --------------------------------------------------------------------------------------
  private readonly tilt = [new OnePole(), new OnePole()] as const;
  private readonly blow = [new Svf(), new Svf()] as const;
  private readonly raspLow = [new OnePole(), new OnePole()] as const;
  private readonly raspHigh = [new OnePole(), new OnePole()] as const;
  private readonly roar = [new Svf(), new Svf()] as const;
  private readonly pipe: readonly [PipeLoop, PipeLoop];
  private readonly silencer: readonly Allpass[];
  private readonly form: readonly Svf[];
  private readonly formGain = new Float32Array(BANKS * FORMANTS);
  private readonly formGainNow = new Float32Array(BANKS * FORMANTS);
  private readonly jet = [new Svf(), new Svf()] as const;
  private readonly crackLp = [new OnePole(), new OnePole()] as const;
  private readonly exhaustHp = [new OnePole(), new OnePole()] as const;
  private readonly intakeLp = new Svf();
  private readonly intakeForm: readonly Svf[];
  private readonly intakeFormGain = new Float32Array(FORMANTS);
  private readonly hiss = new Svf();
  private readonly intakeHp = new OnePole();
  private readonly whistleBp = new Svf();
  private readonly whooshBp = new Svf();
  private readonly blowOffBp = new Svf();
  private readonly tickBand1 = new Svf();
  private readonly tickBand2 = new Svf();
  private readonly mechHp = new OnePole();

  constructor(options: EngineDspOptions) {
    const fs = options.sampleRate;
    const voice = typeof options.voice === 'object' && options.voice !== null ? options.voice : voiceById(options.voice);
    const e = voice.exhaust;
    this.sampleRate = fs;
    this.voice = voice;
    this.cal = calibrationFor(voice.id);
    this.idleRpm = options.idleRpm ?? voice.idleRpm;
    this.redlineRpm = Math.max(this.idleRpm + 1000, options.redlineRpm ?? voice.redlineRpm);
    this.rpm = this.idleRpm;
    this.rpmCore = this.idleRpm;
    this.pumpAmp = e.pumpingLevel;
    const seed = options.seed ?? 0x5712ada;
    this.prng = new Prng(seed);
    this.noiseState = (this.prng.next() * 0x7fffffff) | 1;
    this.blit = makeBlitTable();

    const n = voice.cylinders;
    this.cylinders = n;
    this.order = Int32Array.from(voice.firingOrder);
    this.bankOf = Int32Array.from(voice.bankOf);
    this.cylDeviation = new Float32Array(n);
    this.cylDrift = new Float32Array(n);
    this.cylIntakeGain = new Float32Array(n);
    this.cylDelay = new Float32Array(n);
    this.cylTick = new Float32Array(n);
    this.bankAmp = Float32Array.from(e.bankGain);

    // Every cylinder is a little different: that pattern repeats once per cycle and is what puts
    // energy on the orders between the firing harmonics. Part of it belongs to the design (runner
    // lengths, which branch a cylinder feeds), part to the individual engine (the seed).
    const build = new Prng(seed ^ 0x51ed270b);
    let longest = 0;
    for (let c = 0; c < n; c++) {
      this.cylDeviation[c] = e.cylinderGain[c]! - 1 + e.cylinderGainSpread * clamp(build.gauss(), -2, 2);
      this.cylIntakeGain[c] = 1 + 0.05 * clamp(build.gauss(), -2, 2);
      const delay = (e.cylinderDelayS[c]! + build.next() * e.cylinderDelaySpreadS + e.bankDelayS[voice.bankOf[c]!]!) * fs;
      this.cylDelay[c] = delay;
      if (delay > longest) longest = delay;
      this.cylTick[c] = Math.max(0.3, 1 + voice.mechanical.tickSpread * clamp(build.gauss(), -1.5, 1.5));
    }
    this.wanderPhase1 = build.next() * Math.PI * 2;
    this.wanderPhase2 = build.next() * Math.PI * 2;

    // constant latency, long enough that phasing jitter never asks for a negative delay
    this.baseDelay = Math.ceil(2.5 * e.phasingJitterMaxS * fs) + 2;
    let ring = 256;
    while (ring < 2 * this.baseDelay + longest + BLIT_TAPS + 8) ring *= 2;
    this.ringA = new Float32Array(ring);
    this.ringB = new Float32Array(ring);
    this.ringI = new Float32Array(ring);
    this.ringMask = ring - 1;

    const maxPipe = Math.ceil(pipeDelaySeconds(voice, Math.max(e.pipeLengthM[0], e.pipeLengthM[1]), 0) * fs * 1.25) + 8;
    this.pipe = [new PipeLoop(maxPipe), new PipeLoop(maxPipe)];
    const form: Svf[] = [];
    const silencer: Allpass[] = [];
    for (let b = 0; b < BANKS; b++) {
      for (let k = 0; k < 3; k++) silencer.push(new Allpass(e.silencer.delaysS[b]![k]! * fs));
      this.pipe[b]!.setDamping(e.loopLowpassHz, fs);
      this.exhaustHp[b]!.setCutoff(e.highpassHz, fs);
      this.crackLp[b]!.setCutoff(4200, fs);
      this.raspLow[b]!.setCutoff(e.rasp.lowHz, fs);
      this.raspHigh[b]!.setCutoff(e.rasp.highHz, fs);
      this.roar[b]!.set(e.roar.hz * (1 + 0.08 * b), e.roar.q, fs);
      this.jet[b]!.set(e.jet.hz * (1 + 0.11 * b), 0.45, fs);
      for (let k = 0; k < FORMANTS; k++) {
        const spec = e.formants[b]![k]!;
        const filter = new Svf();
        filter.set(spec[0], spec[1], fs);
        form.push(filter);
        this.formGain[b * FORMANTS + k] = spec[2];
        this.formGainNow[b * FORMANTS + k] = spec[2];
      }
    }
    this.form = form;
    this.silencer = silencer;
    // Noise through the difference of two one-pole low-passes has the equivalent bandwidth
    // (pi / 2) (fh - fl)^2 / (fh + fl); the gains below bring each noise band to unit RMS at any
    // sample rate, so the voice's levels mean the same thing at 44.1 and 96 kHz.
    const raspBand = ((Math.PI / 2) * (e.rasp.highHz - e.rasp.lowHz) * (e.rasp.highHz - e.rasp.lowHz)) / (e.rasp.highHz + e.rasp.lowHz);
    this.raspNorm = 1 / (NOISE_RMS * Math.sqrt(Math.min(1, raspBand / (fs / 2))));
    this.roarNorm = bandNoiseNorm(e.roar.hz, e.roar.q, fs);
    this.jetNorm = bandNoiseNorm(e.jet.hz, 0.45, fs);

    const intakeForm: Svf[] = [];
    for (let k = 0; k < FORMANTS; k++) {
      const spec = voice.intake.formants[k]!;
      const filter = new Svf();
      filter.set(spec[0], spec[1], fs);
      intakeForm.push(filter);
      this.intakeFormGain[k] = spec[2];
    }
    this.intakeForm = intakeForm;
    this.intakeHp.setCutoff(voice.intake.highpassHz, fs);
    this.hiss.set(2000, 0.7, fs);
    this.whistleBp.set(2000, 28, fs);
    this.whooshBp.set(1000, 0.9, fs);
    this.blowOffBp.set(2500, 1.1, fs);
    this.tickBand1.set(voice.mechanical.tickBandsHz[0], 1.2, fs);
    this.tickBand2.set(voice.mechanical.tickBandsHz[1], 2.0, fs);
    this.mechHp.setCutoff(180, fs);
    this.popDecay = Math.exp(-1 / (voice.overrun.popS * fs));
    this.crackDecay = Math.exp(-1 / (voice.overrun.crackS * fs));
    this.tickDecay = Math.exp(-1 / (0.0007 * fs));
    if (voice.turbo) {
      this.blowOffDecay = Math.exp(-1 / (voice.turbo.blowOffS * fs));
      this.flutterInc = voice.turbo.blowOffFlutterHz / fs;
    }
    this.phaseInc = cycleHz(this.idleRpm) / fs;
  }

  /** Trigger a gear change: +1 cuts the ignition briefly (upshift), -1 blips the throttle (downshift). */
  shift(direction: number): void {
    const s = this.voice.shift;
    if (direction >= 0) {
      const depth = smoothstep(0.2, 0.7, this.thr) * smoothstep(0.08, 0.3, clamp01(this.rpm01));
      if (depth > 0.02) {
        this.shiftCutDepth = depth;
        this.shiftCutTimer = s.cutHoldS * (0.5 + 0.5 * depth) + s.cutAttackS;
        this.barkPending = depth > 0.45;
      }
    } else {
      this.blipTimer = s.blipS;
    }
  }

  /** Render `frames` samples of the four stems. The arrays must be at least `frames` long. */
  process(exhaustL: Float32Array, exhaustR: Float32Array, intake: Float32Array, mechanical: Float32Array, frames: number): void {
    if (frames <= 0) return;
    const gain0 = this.gain;
    const intakeGain0 = this.intakeGain;
    const inc0 = this.phaseInc;
    this.updateControls(frames);
    const gainStep = (this.gain - gain0) / frames;
    const intakeGainStep = (this.intakeGain - intakeGain0) / frames;
    const incStep = (this.phaseInc - inc0) / frames;

    const ringA = this.ringA;
    const ringB = this.ringB;
    const ringI = this.ringI;
    const ringMask = this.ringMask;
    const tiltA = this.tilt[0];
    const tiltB = this.tilt[1];
    const blowA = this.blow[0];
    const blowB = this.blow[1];
    const raspLowA = this.raspLow[0];
    const raspLowB = this.raspLow[1];
    const raspHighA = this.raspHigh[0];
    const raspHighB = this.raspHigh[1];
    const roarA = this.roar[0];
    const roarB = this.roar[1];
    const pipeA = this.pipe[0];
    const pipeB = this.pipe[1];
    const sA0 = this.silencer[0]!;
    const sA1 = this.silencer[1]!;
    const sA2 = this.silencer[2]!;
    const sB0 = this.silencer[3]!;
    const sB1 = this.silencer[4]!;
    const sB2 = this.silencer[5]!;
    const form = this.form;
    const fA0 = form[0]!;
    const fA1 = form[1]!;
    const fA2 = form[2]!;
    const fB0 = form[3]!;
    const fB1 = form[4]!;
    const fB2 = form[5]!;
    const fg = this.formGainNow;
    const gA0 = fg[0]!;
    const gA1 = fg[1]!;
    const gA2 = fg[2]!;
    const gB0 = fg[3]!;
    const gB1 = fg[4]!;
    const gB2 = fg[5]!;
    const jetA = this.jet[0];
    const jetB = this.jet[1];
    const crackLpA = this.crackLp[0];
    const crackLpB = this.crackLp[1];
    const hpA = this.exhaustHp[0];
    const hpB = this.exhaustHp[1];
    const iF0 = this.intakeForm[0]!;
    const iF1 = this.intakeForm[1]!;
    const iF2 = this.intakeForm[2]!;
    const iG0 = this.intakeFormGain[0]!;
    const iG1 = this.intakeFormGain[1]!;
    const iG2 = this.intakeFormGain[2]!;
    const pop = this.pop;
    const crack = this.crack;
    const mech = this.voice.mechanical;

    const cylinders = this.cylinders;
    const raspK = this.raspK;
    const roarK = this.roarK;
    const drive = this.drive;
    const bias = this.bias;
    const biasOffset = this.biasOffset;
    const jetK = this.jetK;
    const hissLevel = this.hissLevel;
    const tickLevel = this.tickLevel * this.randomness;
    const whineLevel = this.whineLevel;
    const popLevel = this.popLevel;
    const popDecay = this.popDecay;
    const crackDecay = this.crackDecay;
    const tickDecay = this.tickDecay;
    const crackleP = this.crackleProbability * this.randomness;
    // cycles of each gear-mesh tone per engine cycle (120 rpm is one cycle per second)
    const whineOrderA = orderHz(120, mech.whineOrders[0]);
    const whineOrderB = orderHz(120, mech.whineOrders[1]);
    const separation = this.voice.exhaust.bankSeparation;
    const crossOwn = (1 + separation) / 2;
    const crossOther = (1 - separation) / 2;
    const turbo = this.voice.turbo !== null;
    const whistleInc = this.whistleInc;
    const whistleToneK = this.whistleToneK;
    const whistleNoiseK = this.whistleNoiseK;
    const whooshK = this.whooshK;
    const blowOffK = this.blowOffK;
    const blowOffDecay = this.blowOffDecay;
    const flutterInc = this.flutterInc;
    const TWO_PI = Math.PI * 2;
    const NOISE_SCALE = 4.656612873077393e-10;

    let inc = inc0;
    let gain = gain0;
    let intakeGain = intakeGain0;
    let phase = this.firingPhase;
    let pos = this.ringPos;
    let noise = this.noiseState;
    let tickEnv = this.tickEnv;
    let whineA = this.whineA;
    let whineB = this.whineB;
    let popA = pop[0]!;
    let popB = pop[1]!;
    let crackA = crack[0]!;
    let crackB = crack[1]!;
    let whistlePhase = this.whistlePhase;
    let flutterPhase = this.flutterPhase;
    let blowOff = this.blowOff;

    for (let i = 0; i < frames; i++) {
      inc += incStep;
      gain += gainStep;
      intakeGain += intakeGainStep;

      // ---- crank: one firing event per cylinder per cycle, the intake stroke half an interval later ----
      const step = inc * cylinders;
      phase += step;
      if (phase >= 1) {
        phase -= 1;
        this.intakeDone = false;
        this.ringPos = pos;
        this.fire(phase / step);
        tickEnv = this.lastTick;
      } else if (!this.intakeDone && phase >= 0.5) {
        this.intakeDone = true;
        this.ringPos = pos;
        this.draw((phase - 0.5) / step);
        if (tickEnv < 0.7) tickEnv = 0.7;
      }
      whineA += inc * whineOrderA;
      whineA -= Math.floor(whineA);
      whineB += inc * whineOrderB;
      whineB -= Math.floor(whineB);

      // ---- lift-off crackle: sparse random detonations in one of the two pipes ----
      if (crackleP > 0) {
        noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
        if ((noise >>> 0) * 2.3283064365386963e-10 < crackleP) {
          noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
          // many small crackles, a few bangs
          const u = ((noise >>> 8) & 0xffff) * (1 / 65535);
          const strength = popLevel * (0.3 + 0.7 * u * u);
          if ((noise & 1) === 0) {
            popA += strength;
            crackA += strength * 2;
          } else {
            popB += strength;
            crackB += strength * 2;
          }
        }
      }

      const eA = ringA[pos]!;
      ringA[pos] = 0;
      const eB = ringB[pos]!;
      ringB[pos] = 0;
      const eI = ringI[pos]!;
      ringI[pos] = 0;
      pos = (pos + 1) & ringMask;

      // six independent noise samples: two branches, two pipes, intake, mechanics
      noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
      const nA = noise * NOISE_SCALE;
      noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
      const nB = noise * NOISE_SCALE;
      noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
      const nC = noise * NOISE_SCALE;
      noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
      const nD = noise * NOISE_SCALE;
      noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
      const nE = noise * NOISE_SCALE;
      noise = (Math.imul(noise, 1664525) + 1013904223) | 0;
      const nF = noise * NOISE_SCALE;

      // ---- exhaust: each branch's pulses, the flow noise every pulse carries, and the overrun pops ----
      let a = blowA.lowpass(tiltA.lowpass(eA));
      a += a * (raspHighA.lowpass(nA) - raspLowA.lowpass(nA)) * raspK;
      let b = blowB.lowpass(tiltB.lowpass(eB));
      b += b * (raspHighB.lowpass(nB) - raspLowB.lowpass(nB)) * raspK;
      popA *= popDecay;
      crackA *= crackDecay;
      popB *= popDecay;
      crackB *= crackDecay;

      // crossover: the branches meet before the tailpipes, so each pipe carries mostly their sum
      let x = a * crossOwn + b * crossOther + roarK * roarA.bandpass(nC);
      let y = b * crossOwn + a * crossOther + roarK * roarB.bandpass(nD);

      // ---- tailpipe, silencer, formants, saturation and radiation, left ----
      // (an overrun pop goes off past the silencer: it keeps its crack)
      x = sA2.process(sA1.process(sA0.process(pipeA.process(x)))) + popA + crackLpA.lowpass(nC * crackA);
      x += gA0 * fA0.bandpass(x) + gA1 * fA1.bandpass(x) + gA2 * fA2.bandpass(x);
      x = fastTanh(x * drive + bias) - biasOffset;
      x += jetK * jetA.bandpass(nA);
      exhaustL[i] = hpA.highpass(x) * gain;

      // ---- right ----
      y = sB2.process(sB1.process(sB0.process(pipeB.process(y)))) + popB + crackLpB.lowpass(nD * crackB);
      y += gB0 * fB0.bandpass(y) + gB1 * fB1.bandpass(y) + gB2 * fB2.bandpass(y);
      y = fastTanh(y * drive + bias) - biasOffset;
      y += jetK * jetB.bandpass(nB);
      exhaustR[i] = hpB.highpass(y) * gain;

      // ---- intake ----
      let u = fastTanh(this.intakeLp.lowpass(eI) * 1.4);
      u += iG0 * iF0.bandpass(u) + iG1 * iF1.bandpass(u) + iG2 * iF2.bandpass(u);
      u += hissLevel * this.hiss.bandpass(nE);
      let out = this.intakeHp.highpass(u) * intakeGain;
      if (turbo) {
        // compressor whistle (a narrow band of noise around a tone), the rush of air, and the
        // diverter valve letting go when the throttle shuts under boost
        whistlePhase += whistleInc;
        whistlePhase -= Math.floor(whistlePhase);
        out += whistleToneK * Math.sin(TWO_PI * whistlePhase) + whistleNoiseK * this.whistleBp.bandpass(nE) + whooshK * this.whooshBp.bandpass(nF);
        if (blowOff > 1e-4) {
          blowOff *= blowOffDecay;
          flutterPhase += flutterInc;
          flutterPhase -= Math.floor(flutterPhase);
          out += blowOffK * blowOff * (0.72 + 0.28 * Math.sin(TWO_PI * flutterPhase)) * this.blowOffBp.bandpass(nB);
        }
      }
      intake[i] = out;

      // ---- mechanical ----
      tickEnv *= tickDecay;
      const ticks = tickEnv * nF;
      const m =
        tickLevel * (this.tickBand1.bandpass(ticks) + 0.6 * this.tickBand2.bandpass(ticks)) +
        whineLevel * (Math.sin(TWO_PI * whineA) + 0.45 * Math.sin(TWO_PI * whineB));
      mechanical[i] = this.mechHp.highpass(m);
    }

    this.firingPhase = phase;
    this.ringPos = pos;
    this.noiseState = noise;
    this.tickEnv = tickEnv;
    this.whineA = whineA;
    this.whineB = whineB;
    pop[0] = popA;
    pop[1] = popB;
    crack[0] = crackA;
    crack[1] = crackB;
    this.whistlePhase = whistlePhase;
    this.flutterPhase = flutterPhase;
    this.blowOff = blowOff;
  }

  /** Clear all signal state and return to idle (keeps the cylinder spread). */
  reset(): void {
    this.ringA.fill(0);
    this.ringB.fill(0);
    this.ringI.fill(0);
    this.pop.fill(0);
    this.crack.fill(0);
    this.cylDrift.fill(0);
    this.slow.fill(0);
    for (let b = 0; b < BANKS; b++) {
      this.tilt[b]!.reset();
      this.blow[b]!.reset();
      this.raspLow[b]!.reset();
      this.raspHigh[b]!.reset();
      this.roar[b]!.reset();
      this.pipe[b]!.reset();
      this.jet[b]!.reset();
      this.crackLp[b]!.reset();
      this.exhaustHp[b]!.reset();
    }
    for (const f of this.form) f.reset();
    for (const a of this.silencer) a.reset();
    for (const f of this.intakeForm) f.reset();
    this.intakeLp.reset();
    this.hiss.reset();
    this.intakeHp.reset();
    this.whistleBp.reset();
    this.whooshBp.reset();
    this.blowOffBp.reset();
    this.tickBand1.reset();
    this.tickBand2.reset();
    this.mechHp.reset();
    this.rpmCore = this.idleRpm;
    this.rpm = this.idleRpm;
    this.thr = 0;
    this.thrPrevious = 0;
    this.load = 0;
    this.heat = 0;
    this.heatSlow = 0;
    this.cut = 0;
    this.boost = 0;
    this.blowOff = 0;
    this.bark = 0;
    this.shiftCutTimer = 0;
    this.blipTimer = 0;
    this.barkPending = false;
    this.gainDb = -60;
    this.gain = 0;
    this.intakeGainDb = -60;
    this.intakeGain = 0;
    this.tickEnv = 0;
    this.firingPhase = 0;
    this.intakeDone = false;
    this.phaseInc = cycleHz(this.idleRpm) / this.sampleRate;
  }

  // -----------------------------------------------------------------------------------------------
  // Block rate
  // -----------------------------------------------------------------------------------------------

  /** One step of the slow random processes: each drifts around zero with unit variance. */
  private stepWander(dt: number): void {
    const slow = this.slow;
    const prng = this.prng;
    for (let k = 0; k < WANDERS; k++) {
      // the formants and the turbo move at their own pace; engine speed follows the voice's setting
      const tau = k === WANDER_SPEED ? this.voice.speedWanderS : 0.7 + 0.23 * k;
      const rate = Math.min(1, dt / tau);
      slow[k] = slow[k]! * (1 - rate) + Math.sqrt(2 * rate) * prng.gauss();
    }
    // one cylinder per block: its strength drifts on a scale of seconds
    const e = this.voice.exhaust;
    const c = this.driftIndex;
    this.driftIndex = c + 1 === this.cylinders ? 0 : c + 1;
    const rate = Math.min(1, (dt * this.cylinders) / e.cylinderDriftS);
    this.cylDrift[c] = this.cylDrift[c]! * (1 - rate) + e.cylinderDrift * Math.sqrt(2 * rate) * prng.gauss();
  }

  private updateControls(frames: number): void {
    const fs = this.sampleRate;
    const dt = frames / fs;
    const voice = this.voice;
    const e = voice.exhaust;
    const random = this.randomness;
    const wander = random * this.wander;
    const forced = this.loadOverride >= 0;
    const slow = this.slow;
    if (wander > 0) this.stepWander(dt);

    // pedal -> manifold: the plenum takes a couple of hundredths of a second to fill
    this.thrPrevious = this.thr;
    this.thr += (clamp01(this.throttle) - this.thr) * smoothingCoefficient(dt, 0.022);
    const rpm01In = clamp01(this.rpm01);

    // engine speed with inertia, the slow hunting of an idle controller, and the small restless
    // movement any running engine has
    const span = this.redlineRpm - this.idleRpm;
    this.rpmCore = slewVoiceRpm(voice, this.rpmCore, this.idleRpm + rpm01In * span, dt);
    this.wanderT += dt;
    const idleness = 1 - smoothstep(0, 0.1, (this.rpmCore - this.idleRpm) / span);
    const hunt = wander * idleness * voice.idle.huntRpm * (0.64 * Math.sin(2.3 * this.wanderT + this.wanderPhase1) + 0.36 * Math.sin(5.1 * this.wanderT + this.wanderPhase2));
    const rpm = this.rpmCore * (1 + wander * voice.speedWander * slow[WANDER_SPEED]!) + hunt;
    this.rpm = rpm;
    const rpm01 = clamp01((rpm - this.idleRpm) / span);
    const speed = voiceSpeed(voice, rpm);

    // ---- ignition cuts: rev limiter and upshift ----
    let cutTarget = 0;
    if (!forced && this.limiter > 0.5) {
      // the car says its limiter is cutting fuel: follow it
      cutTarget = 1;
      this.limiterPhase = 0.5;
    } else if (!forced && rpm01In >= voice.limiter.rpm01 && this.thr > 0.5) {
      this.limiterPhase += voice.limiter.hz * dt;
      this.limiterPhase -= Math.floor(this.limiterPhase);
      if (this.limiterPhase < 0.5) cutTarget = 1;
    } else {
      this.limiterPhase = 0.5;
    }
    const s = voice.shift;
    if (this.shiftCutTimer > 0) {
      this.shiftCutTimer -= dt;
      if (this.shiftCutDepth > cutTarget) cutTarget = this.shiftCutDepth;
      if (this.shiftCutTimer <= 0 && this.barkPending) {
        // the first cylinders to relight burn rich: a crack and a short bark
        this.barkPending = false;
        this.bark = 0.3 * this.shiftCutDepth * Math.min(1, s.crack * 2);
        const bank = this.prng.next() < 0.5 ? 0 : 1;
        const strength = this.popOutputLevel() * (0.22 + 0.22 * this.shiftCutDepth) * s.crack;
        this.pop[bank]! += strength;
        this.crack[bank]! += strength * 1.6;
      }
    }
    const cutTau = cutTarget > this.cut ? s.cutAttackS : s.cutReleaseS;
    this.cut += (cutTarget - this.cut) * smoothingCoefficient(dt, cutTau * 0.5);
    this.bark *= Math.exp(-dt / 0.035);

    // ---- downshift blip ----
    let pedal = this.thr;
    if (this.blipTimer > 0) {
      this.blipTimer -= dt;
      const t = 1 - this.blipTimer / s.blipS;
      const window = Math.sin(Math.PI * clamp01(t));
      // a gentle nudge when cruising, a proper blip after hard running
      const blip = s.blipLoad * (0.4 + 0.6 * smoothstep(0.1, 0.6, this.heat)) * window * smoothstep(0.1, 0.3, rpm01);
      if (blip > pedal) pedal = blip;
    }

    // ---- load, boost, heat, overrun ----
    const baseLoad = forced ? clamp01(this.loadOverride) : combustionLoad(voice, pedal, rpm, this.idleRpm);
    const load = baseLoad * (1 - this.cut);
    this.load = load;
    const turbo = voice.turbo;
    if (turbo) {
      // the throttle shutting under boost opens the diverter valve: the charge air lets go
      if (!forced && this.thrPrevious > 0.2 && this.thr <= 0.2 && this.boost > turbo.blowOffThreshold) {
        if (this.boost > this.blowOff) this.blowOff = this.boost;
        this.boost *= 0.4;
      }
      const target = boostTarget(voice, load, speed);
      this.boost += (target - this.boost) * smoothingCoefficient(dt, spoolSeconds(voice, speed, target > this.boost));
    }
    const boost = this.boost;
    const o = voice.overrun;
    const heatTarget = load * (0.25 + 0.75 * speed);
    this.heat += (heatTarget - this.heat) * smoothingCoefficient(dt, heatTarget > this.heat ? o.heatRiseS : o.heatFallS);
    this.heatSlow += (this.heat - this.heatSlow) * smoothingCoefficient(dt, 0.6);
    const overrunFrom = this.idleRpm + o.fromAboveIdleRpm;
    this.overrun = !forced && pedal < 0.04 && rpm > overrunFrom && this.shiftCutTimer <= 0;
    const overrunRpm = smoothstep(overrunFrom, this.idleRpm + o.fullAboveIdleRpm, rpm);
    const amount = clamp01(this.burble);
    const fire = firingHz(rpm, this.cylinders);
    this.crackleProbability = this.overrun ? (o.crackleRate * amount * this.heat * this.heat * overrunRpm) / fs : 0;
    // a rate in events per second, turned into a chance per firing event
    this.burbleProbability = this.overrun ? Math.min(0.5, (o.burbleRate * amount * smoothstep(0.03, 0.3, this.heat) * overrunRpm) / fire) : 0;

    // ---- firing-event parameters ----
    const breathing = volumetricEfficiency(speed);
    this.combAmp = Math.pow(load, 0.8) * breathing * boostStrength(voice, boost) * (1 + this.bark);
    this.pumpAmp = e.pumpingLevel * (0.6 + 0.4 * breathing);
    this.ampJitter = cycleJitter(voice, load) * random;
    this.timeJitterSamples = phasingJitterSeconds(voice, load, rpm) * fs * random;
    this.spreadScale = cylinderSpreadScale(voice, load);

    // ---- exhaust filters ----
    const depth = wander * voice.timbreWander;
    const tiltHz = tiltCornerHz(voice, load, rpm) * (1 + 0.6 * depth * slow[WANDER_HARDNESS]!);
    // an event of strength 1 leaves the tilt filter as a pulse that peaks near 1, whatever the
    // corner and the sample rate: the corner then only sets how long the pulse lasts
    this.exciteScale = fs / (2 * Math.PI * tiltHz);
    const blowHz = blowdownCutoffHz(voice, load, speed) * (1 + depth * slow[WANDER_BLOWDOWN]!);
    const blowQ = e.blowdown.qBase + e.blowdown.qLoad * load;
    const reflection = exhaustReflection(voice, load);
    const silencerGain = lerp(e.silencer.gainIdle, e.silencer.gainLoad, smoothstep(0.05, 0.8, load));
    for (let b = 0; b < BANKS; b++) {
      this.tilt[b]!.setCutoff(tiltHz, fs);
      this.blow[b]!.set(blowHz, blowQ, fs);
      const pipe = this.pipe[b]!;
      pipe.delay = pipeDelaySeconds(voice, e.pipeLengthM[b]!, this.heatSlow) * fs * (1 + 0.25 * depth * slow[WANDER_PIPE + b]!);
      pipe.feedback = reflection;
      for (let k = 0; k < 3; k++) this.silencer[b * 3 + k]!.gain = silencerGain;
      for (let k = 0; k < FORMANTS; k++) {
        const index = b * FORMANTS + k;
        const g = this.formGain[index]! * (1 + 2.5 * depth * slow[WANDER_FORMANT + index]!);
        this.formGainNow[index] = g > 0 ? g : 0;
      }
    }
    const flow = airFlow(forced ? baseLoad : pedal, speed);
    this.raspK = (e.rasp.base + e.rasp.load * load) * this.raspNorm * random;
    this.roarK = (e.roar.base + e.roar.flow * flow) * this.roarNorm * random;
    this.drive = shaperDrive(voice, load, speed);
    this.bias = e.bias * load;
    this.biasOffset = fastTanh(this.bias);
    this.jetK = e.jet.level * Math.pow(flow, e.jet.exponent) * this.jetNorm * random;

    // ---- intake ----
    const intakeHz = clamp(voice.intake.lowpassRatio * fire, 160, fs * 0.4);
    this.intakeLp.set(intakeHz, 0.8, fs);
    const opening = forced ? baseLoad : this.thr;
    const closed = voice.intake.closedLevel;
    // the throttle plates snap partly shut while the ignition is cut for a gear change
    this.intakeAmp = (closed + (1 - closed) * Math.pow(opening, 1.4)) * (1 - 0.8 * this.cut) * (1 + 0.5 * this.bark);
    this.intakeExciteScale = fs / (Math.PI * intakeHz);
    this.hiss.set(1800 + 2400 * flow, 0.7, fs);
    this.hissLevel = voice.intake.hiss * Math.sqrt(flow) * random;

    // ---- turbocharger ----
    if (turbo) {
      const turn = Math.pow(boost, 0.7);
      const whistleHz = lerp(turbo.whistleHz[0], turbo.whistleHz[1], turn) * (1 + 0.012 * wander * slow[WANDER_TURBO]!);
      this.whistleBp.set(whistleHz, 28, fs);
      this.whistleInc = whistleHz / fs;
      const whistle = dbToGain(turbo.whistleDb) * Math.pow(boost, 1.5);
      this.whistleToneK = 0.45 * whistle;
      this.whistleNoiseK = 0.95 * whistle * bandNoiseNorm(whistleHz, 28, fs) * random;
      const whooshHz = lerp(turbo.whooshHz[0], turbo.whooshHz[1], boost);
      this.whooshBp.set(whooshHz, 0.9, fs);
      this.whooshK = dbToGain(turbo.whooshDb) * boost * (0.4 + 0.6 * Math.sqrt(flow)) * bandNoiseNorm(whooshHz, 0.9, fs) * random;
      // the valve's hiss falls in pitch as the pressure it releases runs out
      const blowOffHz = 1400 + 2800 * this.blowOff;
      this.blowOffBp.set(blowOffHz, 1.1, fs);
      this.blowOffK = dbToGain(turbo.blowOffDb) * bandNoiseNorm(blowOffHz, 1.1, fs) * random;
    }

    // ---- mechanical ----
    const m = voice.mechanical;
    this.tickLevel = dbToGain(m.tickDb[0] + m.tickDb[1] * speed);
    this.whineLevel = dbToGain(m.whineDb[0] + m.whineDb[1] * speed + m.whineDb[2] * load);

    // ---- loudness: the raw level is divided out, the designed curve applied ----
    let targetDb = 0;
    let intakeTargetDb = 0;
    if (this.calibrated) {
      // (read at the load the pedal asks for, not the load left by an ignition cut: a cut is a
      // hole in the sound, and must not be filled by turning the level up)
      targetDb = engineLoudnessDb(voice, rpm01, baseLoad) - rawExhaustDb(this.cal, rpm, baseLoad);
      intakeTargetDb =
        engineLoudnessDb(voice, rpm01, 1) + voice.intake.relativeDb + 20 * Math.log10(intakeLevel(voice, 1, speed) / intakeLevel(voice, 1, 1)) - rawIntakeDb(this.cal, rpm);
    }
    // rise slowly, fall fast: a ringing pipe must never be turned up while it decays
    const tau = targetDb > this.gainDb ? 0.09 : 0.008;
    this.gainDb += (targetDb - this.gainDb) * smoothingCoefficient(dt, tau);
    this.gain = dbToGain(this.gainDb);
    this.intakeGainDb += (intakeTargetDb - this.intakeGainDb) * smoothingCoefficient(dt, 0.02);
    this.intakeGain = dbToGain(this.intakeGainDb);
    this.popLevel = this.popOutputLevel();

    this.phaseInc = cycleHz(rpm) / fs;
  }

  /**
   * Raw amplitude of a full-strength overrun pop. Pops are specified at the output (a strong one
   * peaks near half scale in its stem, a hot exhaust pops harder than a cool one) and divided by
   * the current loudness gain, so they do not get quieter or louder with the coasting hum.
   */
  private popOutputLevel(): number {
    // what stands between a pop and the output: the saturation stage's gain and the loudness gain
    const g = (this.gain > 0.02 ? this.gain : 0.02) * (this.drive > 0.1 ? this.drive : 0.1);
    return (this.voice.overrun.popLevel * Math.pow(clamp01(this.burble), 0.8) * (0.35 + 0.65 * this.heat)) / g;
  }

  // -----------------------------------------------------------------------------------------------
  // Events
  // -----------------------------------------------------------------------------------------------

  /** One cylinder fires: write its exhaust pulse `fraction` samples in the past. */
  private fire(fraction: number): void {
    const index = this.fireIndex;
    this.fireIndex = index + 1 === this.cylinders ? 0 : index + 1;
    const cylinder = this.order[index]!;
    const bank = this.bankOf[cylinder]!;
    const prng = this.prng;
    const strength = 1 + this.cylDeviation[cylinder]! * this.spreadScale + this.cylDrift[cylinder]! * this.randomness * this.wander;
    let amp = this.pumpAmp + this.combAmp * strength * (1 + this.ampJitter * prng.gauss());
    if (this.overrun && this.burbleProbability > 0 && prng.next() < this.burbleProbability) {
      // unburnt mixture lights late and soft: the irregular burble under the crackle
      amp += this.popLevel * (0.1 + 0.3 * prng.next());
    }
    if (amp < 0) amp = 0;
    let delay = this.baseDelay + this.cylDelay[cylinder]! + this.timeJitterSamples * clamp(prng.gauss(), -2.5, 2.5) - fraction;
    if (delay < 0) delay = 0;
    this.splat(bank === 0 ? this.ringA : this.ringB, delay, amp * this.bankAmp[bank]! * this.exciteScale);
    this.lastTick = this.cylTick[cylinder]!;
  }

  /** One cylinder draws: write its intake pulse. */
  private draw(fraction: number): void {
    const index = this.intakeIndex;
    this.intakeIndex = index + 1 === this.cylinders ? 0 : index + 1;
    const cylinder = this.order[index]!;
    const amp = this.intakeAmp * this.cylIntakeGain[cylinder]! * (1 + 0.5 * this.ampJitter * this.prng.gauss());
    let delay = this.baseDelay + this.cylDelay[cylinder]! * 0.5 - fraction;
    if (delay < 0) delay = 0;
    this.splat(this.ringI, delay, amp * this.intakeExciteScale);
  }

  /** Add a band-limited impulse of `amplitude` to `ring`, `delay` samples after the read position. */
  private splat(ring: Float32Array, delay: number, amplitude: number): void {
    const whole = Math.floor(delay);
    const phase = (delay - whole) * BLIT_PHASES;
    const p = Math.floor(phase);
    const t = phase - p;
    const table = this.blit;
    const mask = this.ringMask;
    let o = p * BLIT_TAPS;
    let w = (this.ringPos + whole) & mask;
    for (let j = 0; j < BLIT_TAPS; j++) {
      const h0 = table[o]!;
      const h1 = table[o + BLIT_TAPS]!;
      ring[w]! += amplitude * (h0 + (h1 - h0) * t);
      o++;
      w = (w + 1) & mask;
    }
  }
}
