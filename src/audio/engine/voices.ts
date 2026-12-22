/**
 * The engine voices the game ships with, and the rule that picks one for a car.
 *
 * Both are our own designs built from textbook acoustics (firing orders, manifold layouts, pipe
 * resonances). Nothing is sampled, and neither imitates a particular car.
 *
 * - `i6-turbo`: a turbocharged straight six whose front and rear three cylinders feed separate
 *   turbine scrolls. Each scroll fires at the 1.5th crank order, the engine at the 3rd; the two
 *   scrolls' paths are unequal, which gives the growl between the firing harmonics. The turbines
 *   round the pulses off, so the note is deep and dense rather than sharp. This is the voice of
 *   the player's coupe (800 to 7200 rpm) and the default.
 * - `v12-na`: a naturally aspirated, even-firing twelve: two banks of six that meet in a
 *   crossover. Smooth and high-pitched (firing frequency 1100 Hz at 11 000 rpm).
 *
 * To add a voice: add a record here, add its (zeroed) tables to ./calibration.ts, run the two
 * calibration commands named there, and audition it in the bench (dev/audio).
 */
import type { EngineVoice } from './voice';

const SHARED_LOUDNESS = { baseDb: -30.5, rpmDb: 7, rpmExponent: 0.8, loadDb: 9, loadExponent: 0.55 } as const;

export const I6_TURBO: EngineVoice = {
  id: 'i6-turbo',
  label: 'Turbo straight six',
  cylinders: 6,
  // 1-5-3-6-2-4: consecutive firings alternate between the front three and the rear three
  firingOrder: [0, 4, 2, 5, 1, 3],
  bankOf: [0, 0, 0, 1, 1, 1],
  aspiration: 'turbo',
  idleRpm: 800,
  redlineRpm: 7200,
  idle: { load: 0.14, fuelAboveIdleRpm: 350, cutAboveIdleRpm: 1000, huntRpm: 9 },
  inertia: { slewUpRpmPerS: 22000, slewDownRpmPerS: 26000, smoothingS: 0.03 },
  limiter: { rpm01: 0.99, hz: 13 },
  speedWander: 0.0016,
  speedWanderS: 0.7,
  timbreWander: 0.07,
  exhaust: {
    bankSeparation: 0.2,
    bankGain: [1, 0.8],
    bankDelayS: [0, 0.0003],
    pipeLengthM: [1.12, 1.2],
    soundSpeedCold: 400,
    soundSpeedHot: 540,
    reflectionLight: 0.3,
    reflectionFull: 0.25,
    loopLowpassHz: 1700,
    silencer: {
      // the same stages on both sides: the two tailpipes must add up, not comb each other
      delaysS: [
        [0.0019, 0.0037, 0.0061],
        [0.0019, 0.0037, 0.0061],
      ],
      gainIdle: 0.55,
      gainLoad: 0.45,
    },
    formants: [
      [
        [205, 2.0, 0.4],
        [690, 3.0, 0.95],
        [1650, 3.2, 0.7],
      ],
      [
        [224, 2.0, 0.4],
        [745, 3.0, 0.95],
        [1820, 3.2, 0.7],
      ],
    ],
    cylinderGain: [1.06, 0.95, 1.02, 0.93, 1.05, 0.98],
    cylinderDelayS: [0, 0.00017, 0.00033, 0.00027, 0.0001, 0.00004],
    cylinderGainSpread: 0.03,
    cylinderDelaySpreadS: 0.00005,
    idleSpreadBoost: 1.6,
    cylinderDrift: 0.04,
    cylinderDriftS: 3,
    cycleJitterLight: 0.05,
    cycleJitterFull: 0.025,
    phasingJitterLightDeg: 1.6,
    phasingJitterFullDeg: 0.7,
    phasingJitterMaxS: 0.0002,
    pumpingLevel: 0.06,
    highpassHz: 140,
    tilt: { baseHz: 16, hzPerRpm: 0.042, loadFloor: 0.8, loadGain: 1.1 },
    blowdown: { baseHz: 300, speedHz: 2200, loadHz: 1100, loadExponent: 1.1, speedFloor: 0.4, qBase: 0.62, qLoad: 0.25 },
    drive: { base: 0.4, loadGain: 2.2, speedShare: 0.4 },
    bias: 0.16,
    rasp: { base: 0.065, load: 0.1, lowHz: 280, highHz: 3200 },
    roar: { base: 0.003, flow: 0.02, hz: 900, q: 0.6 },
    jet: { level: 0.08, exponent: 2.4, hz: 1150 },
  },
  intake: {
    formants: [
      [310, 2.2, 0.85],
      [660, 3.0, 0.7],
      [1280, 3.4, 0.45],
    ],
    highpassHz: 60,
    relativeDb: -7,
    lowpassRatio: 1.6,
    closedLevel: 0.035,
    hiss: 0.25,
  },
  turbo: {
    spoolUpLowS: 0.55,
    spoolUpHighS: 0.16,
    spoolDownS: 0.6,
    boostFrom: 0.1,
    boostFull: 0.4,
    offBoostStrength: 0.6,
    whistleHz: [1500, 6200],
    whistleDb: -33,
    whooshHz: [700, 2100],
    whooshDb: -31,
    blowOffDb: -23,
    blowOffS: 0.22,
    blowOffFlutterHz: 31,
    blowOffThreshold: 0.3,
  },
  mechanical: {
    whineOrders: [19, 38],
    whineDb: [-52, 8, 3],
    tickBandsHz: [3100, 5600],
    tickDb: [-22, 6],
    tickSpread: 0.35,
  },
  overrun: {
    heatRiseS: 1.3,
    heatFallS: 1.9,
    crackleRate: 14,
    burbleRate: 20,
    fromAboveIdleRpm: 1100,
    fullAboveIdleRpm: 3200,
    popLevel: 1.4,
    popS: 0.0022,
    crackS: 0.008,
  },
  shift: { cutAttackS: 0.004, cutHoldS: 0.06, cutReleaseS: 0.03, crack: 0.3, blipS: 0.14, blipLoad: 0.45 },
  loudness: SHARED_LOUDNESS,
};

export const V12_NA: EngineVoice = {
  id: 'v12-na',
  label: 'Naturally aspirated V12',
  cylinders: 12,
  // even cylinder indices sit on the left bank, odd on the right; consecutive firings alternate banks
  firingOrder: [0, 7, 8, 3, 4, 11, 10, 1, 2, 9, 6, 5],
  bankOf: [0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1],
  aspiration: 'natural',
  idleRpm: 950,
  redlineRpm: 11000,
  idle: { load: 0.16, fuelAboveIdleRpm: 350, cutAboveIdleRpm: 1650, huntRpm: 9 },
  inertia: { slewUpRpmPerS: 30000, slewDownRpmPerS: 38000, smoothingS: 0.028 },
  limiter: { rpm01: 0.992, hz: 21 },
  speedWander: 0.0014,
  speedWanderS: 0.6,
  timbreWander: 0.06,
  exhaust: {
    bankSeparation: 0.5,
    bankGain: [1, 0.9],
    bankDelayS: [0, 0.00021],
    pipeLengthM: [0.765, 0.785],
    soundSpeedCold: 400,
    soundSpeedHot: 540,
    reflectionLight: 0.3,
    reflectionFull: 0.26,
    loopLowpassHz: 2300,
    silencer: {
      delaysS: [
        [0.0011, 0.0023, 0.0037],
        [0.0011, 0.0023, 0.0037],
      ],
      gainIdle: 0.45,
      // enough spreading under load that the pulses at the top of the rev range stay under full scale
      gainLoad: 0.4,
    },
    formants: [
      [
        [622, 3.2, 0.55],
        [1790, 4.0, 0.7],
        [3400, 3.0, 0.26],
      ],
      [
        [640, 3.2, 0.55],
        [1750, 4.0, 0.7],
        [3480, 3.0, 0.26],
      ],
    ],
    cylinderGain: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1],
    cylinderDelayS: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    cylinderGainSpread: 0.1,
    cylinderDelaySpreadS: 0.00018,
    idleSpreadBoost: 0.8,
    cylinderDrift: 0.04,
    cylinderDriftS: 3,
    cycleJitterLight: 0.055,
    cycleJitterFull: 0.035,
    phasingJitterLightDeg: 1.5,
    phasingJitterFullDeg: 0.75,
    phasingJitterMaxS: 0.00014,
    pumpingLevel: 0.055,
    highpassHz: 62,
    tilt: { baseHz: 40, hzPerRpm: 0.11, loadFloor: 0.75, loadGain: 0.6 },
    blowdown: { baseHz: 900, speedHz: 3200, loadHz: 1200, loadExponent: 1.1, speedFloor: 0.3, qBase: 0.62, qLoad: 0.25 },
    drive: { base: 0.35, loadGain: 0.55, speedShare: 0.4 },
    bias: 0.16,
    rasp: { base: 0.06, load: 0.09, lowHz: 300, highHz: 4200 },
    roar: { base: 0.003, flow: 0.02, hz: 1300, q: 0.6 },
    jet: { level: 0.09, exponent: 2.4, hz: 1250 },
  },
  intake: {
    formants: [
      [430, 2.4, 0.9],
      [905, 3.2, 0.75],
      [1760, 3.6, 0.5],
    ],
    highpassHz: 55,
    relativeDb: -4,
    lowpassRatio: 1.5,
    closedLevel: 0.035,
    hiss: 0.3,
  },
  turbo: null,
  mechanical: {
    whineOrders: [29, 58],
    whineDb: [-47, 11, 3],
    tickBandsHz: [3400, 6200],
    tickDb: [-25, 6],
    tickSpread: 0.25,
  },
  overrun: {
    heatRiseS: 1.3,
    heatFallS: 1.9,
    crackleRate: 24,
    burbleRate: 24,
    fromAboveIdleRpm: 1650,
    fullAboveIdleRpm: 4250,
    popLevel: 0.9,
    popS: 0.0011,
    crackS: 0.006,
  },
  shift: { cutAttackS: 0.004, cutHoldS: 0.05, cutReleaseS: 0.02, crack: 1, blipS: 0.11, blipLoad: 0.5 },
  loudness: SHARED_LOUDNESS,
};

export const VOICES = { 'i6-turbo': I6_TURBO, 'v12-na': V12_NA } as const satisfies Record<string, EngineVoice>;

export type EngineVoiceId = keyof typeof VOICES;

export const VOICE_IDS = Object.keys(VOICES) as EngineVoiceId[];

export const DEFAULT_VOICE_ID: EngineVoiceId = 'i6-turbo';

export function isVoiceId(value: unknown): value is EngineVoiceId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(VOICES, value);
}

/** The voice with this id, or the default one for anything unknown. */
export function voiceById(id: unknown): EngineVoice {
  return isVoiceId(id) ? VOICES[id] : VOICES[DEFAULT_VOICE_ID];
}

/**
 * The part of a car's spec.json the sound engine reads. `idleRpm` and `redlineRpm` are already in
 * every spec; the `engine` block is optional and is where a car says what it sounds like:
 *
 *   "engine": { "voice": "i6-turbo" }
 *   "engine": { "cylinders": 12, "aspiration": "natural" }
 */
export interface CarEngineSpec {
  readonly idleRpm?: number;
  readonly redlineRpm?: number;
  readonly engine?: {
    /** one of the voice ids; wins over everything else */
    readonly voice?: string;
    readonly cylinders?: number;
    readonly aspiration?: 'natural' | 'turbo' | string;
  };
}

/**
 * Picks the voice for a car: the one it names; else the one whose cylinder count and aspiration
 * match best; else, for a spec with no engine block, the twelve for a rev range no road-going
 * turbo six has (9000 rpm and up) and the default six otherwise.
 */
export function voiceIdForSpec(spec: CarEngineSpec | null | undefined): EngineVoiceId {
  const engine = spec?.engine;
  if (engine && isVoiceId(engine.voice)) return engine.voice;
  if (engine && (typeof engine.cylinders === 'number' || typeof engine.aspiration === 'string')) {
    let best: EngineVoiceId = DEFAULT_VOICE_ID;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const id of VOICE_IDS) {
      const voice: EngineVoice = VOICES[id];
      const cylinders = typeof engine.cylinders === 'number' ? Math.abs(voice.cylinders - engine.cylinders) : 0;
      const aspiration = typeof engine.aspiration === 'string' && engine.aspiration !== voice.aspiration ? 3 : 0;
      const score = cylinders + aspiration + (id === DEFAULT_VOICE_ID ? 0 : 0.5);
      if (score < bestScore) {
        best = id;
        bestScore = score;
      }
    }
    return best;
  }
  const redline = spec?.redlineRpm;
  return typeof redline === 'number' && redline >= 9000 ? 'v12-na' : DEFAULT_VOICE_ID;
}
