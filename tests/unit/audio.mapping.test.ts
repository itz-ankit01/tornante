import { describe, expect, it } from 'vitest';
import { audioCarFromSpec } from '../../src/audio';
import { CAMERA_MIX, DISTANCE, ENGINE_MIX, MASTER, SPEED_OF_SOUND } from '../../src/audio/config';
import { type EngineVoice, validateVoice } from '../../src/audio/engine/voice';
import { DEFAULT_VOICE_ID, I6_TURBO, V12_NA, VOICES, VOICE_IDS, isVoiceId, voiceById, voiceIdForSpec } from '../../src/audio/engine/voices';
import {
  SPEED_REFERENCE,
  airAbsorptionHz,
  airFlow,
  blowdownCutoffHz,
  boostStrength,
  boostTarget,
  cabinCutoffHz,
  clamp01,
  combustionLoad,
  crankHz,
  cycleHz,
  cycleJitter,
  cylinderSpreadScale,
  dbToGain,
  distanceGain,
  engineLoudnessDb,
  exhaustReflection,
  exhaustSoundSpeed,
  finiteOr,
  firingHz,
  firingOrder,
  impactBody,
  impactCrunch,
  impactCrunchSeconds,
  impactDebris,
  impactGlass,
  impactScrape,
  impactScrapeSeconds,
  impactThump,
  intakeLevel,
  makeSoftClipCurve,
  orderHz,
  phasingJitterSeconds,
  pipeDelaySeconds,
  pipeResonanceHz,
  propagationDelayS,
  rpmFrom01,
  rpmTo01,
  shaperDrive,
  slewVoiceRpm,
  smoothingCoefficient,
  softClip,
  spoolSeconds,
  squealHz,
  squealLevel,
  tiltCornerHz,
  tyreRollCentreHz,
  tyreRollLevel,
  voiceSpeed,
  volumeToGain,
  volumetricEfficiency,
  windCutoffHz,
  windLevel,
} from '../../src/audio/mapping';

const steps = (from: number, to: number, count: number): number[] => Array.from({ length: count }, (_, i) => from + ((to - from) * i) / (count - 1));
const nonDecreasing = (values: number[], eps = 1e-9): boolean => values.every((v, i) => i === 0 || v >= values[i - 1]! - eps);
const nonIncreasing = (values: number[], eps = 1e-9): boolean => values.every((v, i) => i === 0 || v <= values[i - 1]! + eps);
const ALL = VOICE_IDS.map((id) => VOICES[id]);

describe('scalars', () => {
  it('clamps to [0, 1] and never lets NaN or infinity through', () => {
    expect(clamp01(-3)).toBe(0);
    expect(clamp01(0.25)).toBe(0.25);
    expect(clamp01(7)).toBe(1);
    expect(clamp01(Number.NaN)).toBe(0);
    expect(clamp01(Number.POSITIVE_INFINITY)).toBe(1);
    expect(clamp01(Number.NEGATIVE_INFINITY)).toBe(0);
    expect(finiteOr(Number.NaN, 3)).toBe(3);
    expect(finiteOr(Number.POSITIVE_INFINITY, 3)).toBe(3);
    expect(finiteOr(2, 3)).toBe(2);
  });

  it('converts decibels both ways', () => {
    expect(dbToGain(0)).toBe(1);
    expect(dbToGain(-6.0206)).toBeCloseTo(0.5, 4);
    expect(20 * Math.log10(dbToGain(-17.3))).toBeCloseTo(-17.3, 9);
    expect(dbToGain(-200)).toBeGreaterThan(0);
  });

  it('gives one-pole coefficients between 0 and 1', () => {
    expect(smoothingCoefficient(0, 0.1)).toBe(0);
    expect(smoothingCoefficient(0.1, 0.1)).toBeCloseTo(1 - Math.exp(-1), 12);
    expect(smoothingCoefficient(1, 0)).toBe(1);
  });
});

describe('engine voices', () => {
  it('are well-formed records', () => {
    expect(VOICE_IDS).toContain('i6-turbo');
    expect(VOICE_IDS).toContain('v12-na');
    expect(isVoiceId(DEFAULT_VOICE_ID)).toBe(true);
    for (const voice of ALL) {
      expect(validateVoice(voice)).toEqual([]);
      expect(VOICES[voice.id as keyof typeof VOICES]).toBe(voice);
      // consecutive firings alternate between the two exhaust branches in both layouts
      for (let j = 0; j < voice.cylinders; j++) {
        const a = voice.bankOf[voice.firingOrder[j]!]!;
        const b = voice.bankOf[voice.firingOrder[(j + 1) % voice.cylinders]!]!;
        expect(a).not.toBe(b);
      }
    }
    expect(I6_TURBO.cylinders).toBe(6);
    expect(I6_TURBO.turbo).not.toBeNull();
    expect(V12_NA.cylinders).toBe(12);
    expect(V12_NA.turbo).toBeNull();
    // the six is the voice of the player's car: its rev range is the car's
    expect([I6_TURBO.idleRpm, I6_TURBO.redlineRpm]).toEqual([800, 7200]);
  });

  it('reports what is wrong with a broken record', () => {
    const broken = { ...I6_TURBO, cylinders: 5, firingOrder: [0, 0, 1, 2, 3], bankOf: [0, 1, 2, 1, 0], redlineRpm: 900, aspiration: 'natural' } as unknown as EngineVoice;
    const problems = validateVoice(broken);
    expect(problems.length).toBeGreaterThanOrEqual(5);
    expect(problems.some((p) => p.includes('firingOrder'))).toBe(true);
    expect(problems.some((p) => p.includes('bankOf'))).toBe(true);
    expect(problems.some((p) => p.includes('cylinderGain'))).toBe(true);
    expect(problems.some((p) => p.includes('redlineRpm'))).toBe(true);
    expect(problems.some((p) => p.includes('aspiration'))).toBe(true);
  });

  it('picks a voice for a car from its spec', () => {
    // named outright
    expect(voiceIdForSpec({ engine: { voice: 'v12-na' }, redlineRpm: 7000 })).toBe('v12-na');
    // described
    expect(voiceIdForSpec({ engine: { cylinders: 12, aspiration: 'natural' } })).toBe('v12-na');
    expect(voiceIdForSpec({ engine: { cylinders: 6, aspiration: 'turbo' } })).toBe('i6-turbo');
    expect(voiceIdForSpec({ engine: { cylinders: 8 } })).toBe('i6-turbo');
    expect(voiceIdForSpec({ engine: { aspiration: 'natural' } })).toBe('v12-na');
    // an unknown name falls through to the description, then to the rev range
    expect(voiceIdForSpec({ engine: { voice: 'steam' }, redlineRpm: 11000 })).toBe('v12-na');
    // no engine block: the rev range decides (the coupe's spec.json and the hypercar's built-in one)
    expect(voiceIdForSpec({ idleRpm: 800, redlineRpm: 7200 })).toBe('i6-turbo');
    expect(voiceIdForSpec({ idleRpm: 950, redlineRpm: 11000 })).toBe('v12-na');
    expect(voiceIdForSpec(null)).toBe(DEFAULT_VOICE_ID);
    expect(voiceIdForSpec(undefined)).toBe(DEFAULT_VOICE_ID);
    expect(voiceById('nonsense')).toBe(VOICES[DEFAULT_VOICE_ID]);
    expect(voiceById('v12-na')).toBe(V12_NA);
    expect(isVoiceId('toString')).toBe(false);
  });

  it('turns a spec into what createAudio and rpmTo01 need', () => {
    expect(audioCarFromSpec({ idleRpm: 800, redlineRpm: 7200 })).toEqual({ voice: 'i6-turbo', idleRpm: 800, redlineRpm: 7200 });
    expect(audioCarFromSpec({ idleRpm: 950, redlineRpm: 11000 })).toEqual({ voice: 'v12-na', idleRpm: 950, redlineRpm: 11000 });
    // nothing given: the default voice over its own range
    expect(audioCarFromSpec(null)).toEqual({ voice: 'i6-turbo', idleRpm: 800, redlineRpm: 7200 });
    // a named voice with the car's own (narrower) range
    expect(audioCarFromSpec({ engine: { voice: 'v12-na' }, idleRpm: 900, redlineRpm: 8500 })).toEqual({ voice: 'v12-na', idleRpm: 900, redlineRpm: 8500 });
    // nonsense is repaired rather than passed on
    expect(audioCarFromSpec({ idleRpm: Number.NaN, redlineRpm: 500 }).redlineRpm).toBeGreaterThanOrEqual(1800);
  });
});

describe('engine speed to frequencies', () => {
  it('maps rpm01 to rpm and back over the car\'s own range', () => {
    // the defaults are the default voice's range
    expect(rpmFrom01(0)).toBe(I6_TURBO.idleRpm);
    expect(rpmFrom01(1)).toBe(I6_TURBO.redlineRpm);
    expect(rpmFrom01(2)).toBe(I6_TURBO.redlineRpm);
    expect(rpmTo01(I6_TURBO.idleRpm)).toBe(0);
    expect(rpmTo01(I6_TURBO.redlineRpm)).toBe(1);
    for (const x of [0, 0.13, 0.5, 0.87, 1]) expect(rpmTo01(rpmFrom01(x))).toBeCloseTo(x, 12);
    expect(rpmTo01(500)).toBe(0);
    expect(rpmFrom01(0.5, 1000, 9000)).toBe(5000);
    expect(rpmTo01(5000, 1000, 9000)).toBe(0.5);
    expect(rpmTo01(5975, 950, 11000)).toBeCloseTo(0.5, 6);
  });

  it('places the firing frequency at half the cylinder count in crank orders', () => {
    expect(crankHz(6000)).toBe(100);
    expect(cycleHz(6000)).toBe(50);
    expect(firingHz(6000, 6)).toBe(300);
    expect(firingHz(6000, 6)).toBeCloseTo(orderHz(6000, 3), 12);
    expect(firingHz(6000, 12)).toBeCloseTo(orderHz(6000, 6), 12);
    expect(firingOrder(6)).toBe(3);
    expect(firingOrder(12)).toBe(6);
    // the six at its redline and at idle
    expect(firingHz(I6_TURBO.redlineRpm, I6_TURBO.cylinders)).toBe(360);
    expect(firingHz(I6_TURBO.idleRpm, I6_TURBO.cylinders)).toBe(40);
    expect(firingHz(V12_NA.redlineRpm, V12_NA.cylinders)).toBe(1100);
    // other layouts: a four fires at the second order, an eight at the fourth
    expect(firingHz(6000, 4)).toBeCloseTo(orderHz(6000, 2), 12);
    expect(firingHz(6000, 8)).toBeCloseTo(orderHz(6000, 4), 12);
  });

  it('measures engine speed against the voice\'s own range, whatever the car\'s', () => {
    expect(voiceSpeed(I6_TURBO, 800)).toBe(0);
    expect(voiceSpeed(I6_TURBO, 7200)).toBe(1);
    expect(voiceSpeed(I6_TURBO, 4000)).toBeCloseTo(0.5, 9);
    expect(voiceSpeed(I6_TURBO, 100)).toBe(0);
    expect(voiceSpeed(V12_NA, 20000)).toBe(1);
  });

  it('glides small rpm changes and rate-limits a gear-change jump', () => {
    for (const voice of ALL) {
      const dt = 1 / 375;
      // small change: a plain one-pole
      expect(slewVoiceRpm(voice, 5000, 5010, dt)).toBeCloseTo(5000 + 10 * smoothingCoefficient(dt, voice.inertia.smoothingS), 9);
      // big drop: never faster than the slew rate
      const next = slewVoiceRpm(voice, 6800, 4500, dt);
      expect(6800 - next).toBeLessThanOrEqual(voice.inertia.slewDownRpmPerS * dt + 1e-9);
      expect(6800 - next).toBeGreaterThan(0);
      // no time, no change
      expect(slewVoiceRpm(voice, 5000, 6500, 0)).toBe(5000);
      // an upshift drop is covered in roughly a tenth of a second, without overshoot
      let rpm = 6800;
      let t = 0;
      let min = rpm;
      while (rpm > 4650 && t < 1) {
        rpm = slewVoiceRpm(voice, rpm, 4500, dt);
        min = Math.min(min, rpm);
        t += dt;
      }
      expect(t).toBeGreaterThan(0.05);
      expect(t).toBeLessThan(0.2);
      expect(min).toBeGreaterThanOrEqual(4500);
      // rises are limited too
      expect(slewVoiceRpm(voice, 2000, 7000, dt) - 2000).toBeLessThanOrEqual(voice.inertia.slewUpRpmPerS * dt + 1e-9);
    }
  });
});

describe('load to timbre', () => {
  it('models idle fuelling and overrun fuel cut relative to the car\'s idle speed', () => {
    for (const voice of ALL) {
      const idle = voice.idleRpm;
      expect(combustionLoad(voice, 0, idle)).toBeCloseTo(voice.idle.load, 9);
      expect(combustionLoad(voice, 0, idle + voice.idle.cutAboveIdleRpm + 1)).toBe(0);
      expect(combustionLoad(voice, 0, voice.redlineRpm * 0.8)).toBe(0);
      expect(combustionLoad(voice, 1, voice.redlineRpm * 0.8)).toBe(1);
      expect(combustionLoad(voice, 1, idle)).toBe(1);
      // the idle controller only ever adds: the pedal wins as soon as it asks for more
      expect(combustionLoad(voice, 0.5, idle)).toBeGreaterThan(voice.idle.load);
      expect(nonDecreasing(steps(0, 1, 50).map((t) => combustionLoad(voice, t, 4000)))).toBe(true);
      expect(nonIncreasing(steps(idle, idle + 2500, 50).map((rpm) => combustionLoad(voice, 0, rpm)))).toBe(true);
      expect(combustionLoad(voice, Number.NaN, 4000)).toBe(0);
      // a car that idles higher fuels its idle higher
      expect(combustionLoad(voice, 0, idle + 400, idle + 400)).toBeCloseTo(voice.idle.load, 9);
    }
  });

  it('opens the exhaust filters with load and revs', () => {
    for (const voice of ALL) {
      const loads = steps(0, 1, 20);
      expect(nonDecreasing(loads.map((l) => blowdownCutoffHz(voice, l, 0.5)))).toBe(true);
      expect(nonDecreasing(loads.map((l) => tiltCornerHz(voice, l, 5000)))).toBe(true);
      expect(nonDecreasing(steps(0, 1, 20).map((s) => blowdownCutoffHz(voice, 0.5, s)))).toBe(true);
      expect(nonDecreasing(steps(900, voice.redlineRpm, 20).map((rpm) => tiltCornerHz(voice, 0.5, rpm)))).toBe(true);
      // idle is soft, full load at the redline is hard
      expect(blowdownCutoffHz(voice, voice.idle.load, 0)).toBeLessThan(1100);
      expect(blowdownCutoffHz(voice, 1, 1)).toBeGreaterThan(3000);
      expect(blowdownCutoffHz(voice, 1, 1)).toBeLessThan(6000);
      // at a light cruise the pulse corner sits near the firing frequency (within an octave): neither a click nor a sine
      const cruise = voice.idleRpm + 0.27 * (voice.redlineRpm - voice.idleRpm);
      const ratio = tiltCornerHz(voice, 0.15, cruise) / firingHz(cruise, voice.cylinders);
      expect(ratio).toBeGreaterThan(0.5);
      expect(ratio).toBeLessThan(2);
      // and the low-pass above it leaves room for a stack of harmonics
      expect(blowdownCutoffHz(voice, 0.15, voiceSpeed(voice, cruise))).toBeGreaterThan(4 * firingHz(cruise, voice.cylinders));
    }
    // the turbines of the six round its pulses off: it is the darker voice flat out
    expect(blowdownCutoffHz(I6_TURBO, 1, 1)).toBeLessThan(blowdownCutoffHz(V12_NA, 1, 1));
  });

  it('drives the saturation harder with load and never from zero', () => {
    for (const voice of ALL) {
      expect(nonDecreasing(steps(0, 1, 20).map((l) => shaperDrive(voice, l, 0.6)))).toBe(true);
      expect(shaperDrive(voice, 0, 0)).toBeGreaterThan(0.2);
      expect(shaperDrive(voice, 1, 1)).toBeLessThan(3.5);
      expect(shaperDrive(voice, 1, 1)).toBeGreaterThan(2 * shaperDrive(voice, 0, 1));
    }
  });

  it('keeps the pipe model physical', () => {
    for (const voice of ALL) {
      expect(exhaustReflection(voice, 0)).toBe(voice.exhaust.reflectionLight);
      expect(exhaustReflection(voice, 1)).toBe(voice.exhaust.reflectionFull);
      for (const l of steps(0, 1, 11)) {
        expect(exhaustReflection(voice, l)).toBeGreaterThan(0);
        expect(exhaustReflection(voice, l)).toBeLessThan(1);
      }
      expect(exhaustSoundSpeed(voice, 1)).toBeGreaterThan(exhaustSoundSpeed(voice, 0));
      // a hot pipe is acoustically shorter
      expect(pipeDelaySeconds(voice, 0.8, 1)).toBeLessThan(pipeDelaySeconds(voice, 0.8, 0));
      // closed at one end, open at the other: odd quarter waves
      const f0 = pipeResonanceHz(voice, 0.8, 0.5, 0);
      expect(f0).toBeCloseTo(exhaustSoundSpeed(voice, 0.5) / (4 * 0.8), 9);
      expect(pipeResonanceHz(voice, 0.8, 0.5, 1)).toBeCloseTo(3 * f0, 9);
      expect(pipeResonanceHz(voice, 0.8, 0.5, 2)).toBeCloseTo(5 * f0, 9);
      // the loop delay is half the period of the lowest resonance
      expect(pipeDelaySeconds(voice, 0.8, 0.5)).toBeCloseTo(1 / (2 * f0), 12);
    }
  });

  it('scatters less under load, caps phasing jitter in time, and is most uneven at idle', () => {
    for (const voice of ALL) {
      expect(cycleJitter(voice, 1)).toBeLessThan(cycleJitter(voice, 0));
      expect(phasingJitterSeconds(voice, 0, 300)).toBeLessThanOrEqual(voice.exhaust.phasingJitterMaxS);
      expect(phasingJitterSeconds(voice, 1, 6000)).toBeLessThan(phasingJitterSeconds(voice, 0, 6000));
      expect(phasingJitterSeconds(voice, 0.5, 7000)).toBeLessThan(phasingJitterSeconds(voice, 0.5, 3500));
      expect(phasingJitterSeconds(voice, 0.5, 0)).toBeGreaterThan(0);
      expect(cylinderSpreadScale(voice, 1)).toBe(1);
      expect(cylinderSpreadScale(voice, voice.idle.load)).toBeGreaterThan(1.3);
      expect(nonIncreasing(steps(0, 1, 30).map((l) => cylinderSpreadScale(voice, l)))).toBe(true);
    }
  });

  it('breathes best in the upper mid range', () => {
    const values = steps(0, 1, 101).map((r) => volumetricEfficiency(r));
    expect(Math.max(...values)).toBeCloseTo(1, 6);
    expect(values.indexOf(Math.max(...values)) / 100).toBeCloseTo(0.72, 1);
    expect(Math.min(...values)).toBeGreaterThan(0.5);
    expect(volumetricEfficiency(-1)).toBe(volumetricEfficiency(0));
  });

  it('follows the loudness law: louder with revs and load, inside a game-sized range', () => {
    for (const voice of ALL) {
      expect(nonDecreasing(steps(0, 1, 30).map((r) => engineLoudnessDb(voice, r, 0.4)))).toBe(true);
      expect(nonDecreasing(steps(0, 1, 30).map((l) => engineLoudnessDb(voice, 0.6, l)))).toBe(true);
      const idle = engineLoudnessDb(voice, 0, voice.idle.load);
      const flatOut = engineLoudnessDb(voice, 1, 1);
      expect(flatOut).toBeLessThan(-10);
      expect(flatOut).toBeGreaterThan(-16);
      expect(flatOut - idle).toBeGreaterThan(10);
      expect(flatOut - idle).toBeLessThan(20);
      // lifting off at speed drops the level clearly
      expect(engineLoudnessDb(voice, 0.7, 1) - engineLoudnessDb(voice, 0.7, 0)).toBeGreaterThan(8);
    }
  });

  it('shuts the intake behind a closed throttle', () => {
    for (const voice of ALL) {
      expect(intakeLevel(voice, 0, 0.8)).toBeLessThan(0.05 * intakeLevel(voice, 1, 0.8));
      expect(nonDecreasing(steps(0, 1, 30).map((t) => intakeLevel(voice, t, 0.5)))).toBe(true);
      expect(intakeLevel(voice, 1, 1)).toBeLessThanOrEqual(1);
    }
    expect(airFlow(0, 1)).toBe(0);
    expect(airFlow(1, 1)).toBeGreaterThan(airFlow(1, 0.2));
    expect(airFlow(1, 1)).toBeLessThanOrEqual(1);
  });

  it('builds boost with load and revs on the turbo voice only', () => {
    const turbo = I6_TURBO.turbo!;
    // none just off idle, however far the pedal is down
    expect(boostTarget(I6_TURBO, 1, 0)).toBe(0);
    expect(boostTarget(I6_TURBO, 1, turbo.boostFrom)).toBe(0);
    expect(boostTarget(I6_TURBO, 1, turbo.boostFull)).toBe(1);
    expect(boostTarget(I6_TURBO, 1, 1)).toBe(1);
    expect(boostTarget(I6_TURBO, 0, 1)).toBe(0);
    expect(nonDecreasing(steps(0, 1, 30).map((l) => boostTarget(I6_TURBO, l, 0.6)))).toBe(true);
    expect(nonDecreasing(steps(0, 1, 30).map((s) => boostTarget(I6_TURBO, 1, s)))).toBe(true);
    // it spools quicker at high revs than low down, and coasts down slowly
    expect(spoolSeconds(I6_TURBO, 0.9, true)).toBeLessThan(spoolSeconds(I6_TURBO, 0.1, true));
    expect(spoolSeconds(I6_TURBO, 0.5, false)).toBe(turbo.spoolDownS);
    // off boost the engine makes a fraction of its full pulse: the swell as the turbo comes in
    expect(boostStrength(I6_TURBO, 0)).toBe(turbo.offBoostStrength);
    expect(boostStrength(I6_TURBO, 1)).toBe(1);
    expect(boostStrength(I6_TURBO, 0.5)).toBeGreaterThan(boostStrength(I6_TURBO, 0));
    // a naturally aspirated voice has none of it
    expect(boostTarget(V12_NA, 1, 1)).toBe(0);
    expect(boostStrength(V12_NA, 0)).toBe(1);
    expect(spoolSeconds(V12_NA, 0.5, true)).toBeGreaterThan(0);
  });
});

describe('cockpit and exterior', () => {
  it('crossfades between complementary mixes: every camera hears the car exactly once', () => {
    for (const mode of ['tpv', 'fpv', 'roadside'] as const) {
      const mix = CAMERA_MIX[mode];
      // The cockpit and exterior buses carry the same engine, filtered differently. They are
      // largely correlated, so the switch is a short linear crossfade whose weights sum to one.
      expect(mix.exterior + mix.cockpit).toBe(1);
      expect(mix.exhaustWidth).toBeGreaterThanOrEqual(0);
      expect(mix.exhaustWidth).toBeLessThanOrEqual(1);
      expect(mix.reverbSend).toBeGreaterThanOrEqual(0);
      expect(mix.reverbSend).toBeLessThan(0.5);
    }
    // only the cockpit is behind glass; only the roadside camera has distance cues and no wind of its own
    expect(CAMERA_MIX.fpv.ambienceLowpassHz).toBeLessThan(CAMERA_MIX.tpv.ambienceLowpassHz);
    expect(CAMERA_MIX.fpv.ambienceDb).toBeLessThan(CAMERA_MIX.tpv.ambienceDb);
    expect(CAMERA_MIX.roadside.distance).toBe(true);
    expect(CAMERA_MIX.tpv.distance || CAMERA_MIX.fpv.distance).toBe(false);
    expect(CAMERA_MIX.roadside.windDirect).toBe(0);
    expect(CAMERA_MIX.tpv.windDirect).toBe(1);
    // the cockpit is narrower than the chase camera
    expect(ENGINE_MIX.cockpit.exhaustWidth).toBeLessThan(CAMERA_MIX.tpv.exhaustWidth);
    // the two tailpipes never merge completely, and never stop merging
    expect(ENGINE_MIX.nearPipeBias).toBeGreaterThan(0);
    expect(ENGINE_MIX.nearPipeBias).toBeLessThan(0.25);
    for (const voice of ALL) {
      expect(voice.exhaust.bankSeparation).toBeGreaterThan(0);
      expect(voice.exhaust.bankSeparation).toBeLessThan(1);
    }
  });

  it('opens the cabin low-pass as the engine works harder, but keeps it a low-pass', () => {
    expect(nonDecreasing(steps(0, 1, 20).map((l) => cabinCutoffHz(l, 0.5)))).toBe(true);
    expect(nonDecreasing(steps(0, 1, 20).map((r) => cabinCutoffHz(0.5, r)))).toBe(true);
    expect(cabinCutoffHz(0, 0)).toBeGreaterThan(700);
    expect(cabinCutoffHz(1, 1)).toBeLessThan(3500);
  });
});

describe('tyres and wind', () => {
  it('is silent at rest and bounded at any speed', () => {
    expect(windLevel(0)).toBe(0);
    expect(tyreRollLevel(0, true)).toBe(0);
    expect(windLevel(SPEED_REFERENCE)).toBeCloseTo(1, 9);
    expect(tyreRollLevel(SPEED_REFERENCE, true)).toBeCloseTo(1, 9);
    expect(windLevel(500)).toBe(1);
    expect(tyreRollLevel(500, true)).toBe(1);
    expect(windLevel(Number.NaN)).toBe(0);
    expect(tyreRollLevel(Number.NaN, true)).toBe(0);
  });

  it('rises with speed, the same in reverse, and tyres go quiet in the air', () => {
    const speeds = steps(0, 70, 40);
    expect(nonDecreasing(speeds.map(windLevel))).toBe(true);
    expect(nonDecreasing(speeds.map((v) => tyreRollLevel(v, true)))).toBe(true);
    expect(nonDecreasing(speeds.map(windCutoffHz))).toBe(true);
    expect(nonDecreasing(speeds.map(tyreRollCentreHz))).toBe(true);
    expect(windLevel(-30)).toBe(windLevel(30));
    expect(tyreRollLevel(-30, true)).toBe(tyreRollLevel(30, true));
    expect(tyreRollLevel(40, false)).toBe(0);
    // wind needs speed more than tyres do
    expect(windLevel(20) / windLevel(60)).toBeLessThan(tyreRollLevel(20, true) / tyreRollLevel(60, true));
  });

  it('is already there at a 70 km/h cruise: within 6 dB (tyres) and 11 dB (wind) of top speed', () => {
    const cruise = 70 / 3.6;
    expect(20 * Math.log10(tyreRollLevel(cruise, true))).toBeGreaterThan(-6);
    expect(20 * Math.log10(windLevel(cruise))).toBeGreaterThan(-11.5);
    expect(20 * Math.log10(windLevel(cruise))).toBeLessThan(-8);
  });

  it('squeals only when sliding at speed', () => {
    expect(squealLevel(1, 0, true)).toBe(0);
    expect(squealLevel(0.1, 30, true)).toBe(0);
    expect(squealLevel(0.9, 30, true)).toBeCloseTo(1, 6);
    expect(squealLevel(0.9, 30, false)).toBe(0);
    expect(nonDecreasing(steps(0, 1, 30).map((s) => squealLevel(s, 25, true)))).toBe(true);
    expect(squealHz(0.2, 40)).toBeGreaterThan(squealHz(0.9, 40));
    expect(squealHz(0.5, 40)).toBeGreaterThan(squealHz(0.5, 10));
    for (const s of steps(0, 1, 5)) for (const v of steps(0, 90, 5)) {
      expect(squealHz(s, v)).toBeGreaterThanOrEqual(520);
      expect(squealHz(s, v)).toBeLessThanOrEqual(1300);
    }
  });
});

describe('distance (roadside camera)', () => {
  it('attenuates beyond the reference distance and never amplifies', () => {
    expect(distanceGain(1)).toBe(1);
    expect(distanceGain(DISTANCE.referenceM)).toBe(1);
    expect(distanceGain(2 * DISTANCE.referenceM)).toBeCloseTo(Math.pow(0.5, DISTANCE.exponent), 12);
    expect(nonIncreasing(steps(1, 400, 60).map(distanceGain))).toBe(true);
    expect(distanceGain(1e9)).toBeGreaterThan(0);
    expect(distanceGain(Number.NaN)).toBe(1);
  });

  it('darkens with distance and delays by the speed of sound', () => {
    expect(nonIncreasing(steps(0, 300, 40).map(airAbsorptionHz))).toBe(true);
    expect(airAbsorptionHz(0)).toBeGreaterThan(15000);
    expect(airAbsorptionHz(100)).toBeLessThan(8000);
    expect(propagationDelayS(SPEED_OF_SOUND / 2)).toBeCloseTo(0.5, 12);
    expect(propagationDelayS(34.3)).toBeCloseTo(0.1, 12);
    expect(propagationDelayS(-5)).toBe(0);
    expect(propagationDelayS(1e9)).toBeLessThan(1);
  });

  it('yields the Doppler shift from the changing propagation delay', () => {
    // a source closing at v shortens the delay by v / c seconds per second: pitch ratio 1 + v / c
    const v = 40;
    const dt = 0.01;
    const shrink = (propagationDelayS(100) - propagationDelayS(100 - v * dt)) / dt;
    expect(1 + shrink).toBeCloseTo(1 + v / SPEED_OF_SOUND, 9);
    // receding at the same speed lowers it by the same amount
    const grow = (propagationDelayS(100 + v * dt) - propagationDelayS(100)) / dt;
    expect(1 - grow).toBeCloseTo(1 - v / SPEED_OF_SOUND, 9);
  });
});

describe('master', () => {
  it('maps the volume slider with a square law', () => {
    expect(volumeToGain(0)).toBe(0);
    expect(volumeToGain(1)).toBe(1);
    expect(volumeToGain(0.5)).toBe(0.25);
    expect(volumeToGain(3)).toBe(1);
    expect(volumeToGain(-1)).toBe(0);
    expect(volumeToGain(Number.NaN)).toBe(0);
  });

  it('soft-clips: identity below the knee, bounded by the ceiling, odd-symmetric, smooth', () => {
    const { kneeLin: knee, ceilingLin: ceiling } = MASTER;
    for (const x of steps(-knee, knee, 21)) expect(softClip(x, knee, ceiling)).toBe(x);
    for (const x of [0.7, 1, 2, 10, 1000]) {
      expect(softClip(x, knee, ceiling)).toBeLessThanOrEqual(ceiling);
      expect(softClip(x, knee, ceiling)).toBeGreaterThan(knee);
      expect(softClip(-x, knee, ceiling)).toBe(-softClip(x, knee, ceiling));
    }
    expect(softClip(1e9, knee, ceiling)).toBeCloseTo(ceiling, 9);
    // slope is continuous across the knee and never negative
    const d = 1e-6;
    expect((softClip(knee + d, knee, ceiling) - softClip(knee, knee, ceiling)) / d).toBeCloseTo(1, 3);
    expect(nonDecreasing(steps(-3, 3, 400).map((x) => softClip(x, knee, ceiling)))).toBe(true);
  });

  it('builds a waveshaper curve that can never exceed the ceiling', () => {
    const curve = makeSoftClipCurve(4097, 2, MASTER.kneeLin, MASTER.ceilingLin);
    expect(curve.length).toBe(4097);
    expect(curve[2048]).toBe(0);
    expect(nonDecreasing(Array.from(curve))).toBe(true);
    expect(Math.max(...curve)).toBeLessThanOrEqual(Math.fround(MASTER.ceilingLin));
    expect(Math.min(...curve)).toBeGreaterThanOrEqual(-Math.fround(MASTER.ceilingLin));
    // the ceiling leaves headroom below full scale
    expect(MASTER.ceilingLin).toBeLessThan(0.9);
    // an even point count is made odd so the curve passes exactly through zero
    expect(makeSoftClipCurve(100, 2, 0.5, 0.8).length % 2).toBe(1);
  });
});

describe('impacts', () => {
  it('rings the bodywork for every hit and breaks things only for hard ones', () => {
    expect(impactBody(0.1)).toBeGreaterThan(0);
    expect(impactThump(0.1)).toBeGreaterThan(0);
    expect(impactCrunch(0.2)).toBe(0);
    expect(impactScrape(0.1)).toBe(0);
    expect(impactGlass(0.4)).toBe(0);
    expect(impactDebris(0.25)).toBe(0);
    expect(impactGlass(1)).toBe(1);
    expect(impactCrunch(1)).toBe(1);
    expect(impactBody(1)).toBe(1);
    for (const fn of [impactBody, impactThump, impactCrunch, impactScrape, impactDebris, impactGlass]) {
      const values = steps(0, 1, 40).map(fn);
      expect(nonDecreasing(values)).toBe(true);
      expect(Math.max(...values)).toBeLessThanOrEqual(1);
      expect(fn(-1)).toBe(0);
      expect(fn(Number.NaN)).toBe(0);
      expect(fn(5)).toBe(fn(1));
    }
    // a light touch is mostly bodywork: the thud under it is weaker still than at full strength
    expect(impactThump(0.18) / impactBody(0.18)).toBeLessThan(impactThump(1) / impactBody(1));
  });

  it('lets the crumple and the scrape run longer the harder the hit', () => {
    expect(nonDecreasing(steps(0, 1, 30).map(impactCrunchSeconds))).toBe(true);
    expect(nonDecreasing(steps(0, 1, 30).map(impactScrapeSeconds))).toBe(true);
    expect(impactCrunchSeconds(0.5)).toBeLessThan(0.3);
    expect(impactCrunchSeconds(1)).toBeGreaterThan(0.55);
    expect(impactScrapeSeconds(0.2)).toBeLessThan(0.5);
    expect(impactScrapeSeconds(1)).toBeGreaterThan(1);
    expect(impactScrapeSeconds(Number.NaN)).toBe(impactScrapeSeconds(0));
  });
});
