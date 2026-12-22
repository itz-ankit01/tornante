/**
 * Pure mapping functions: game state in, synthesis parameters out. No Web Audio, no state, no
 * allocation — the AudioWorklet, the oscillator fallback, the mixer and the unit tests all share
 * these, so the two engine implementations cannot drift apart.
 *
 * Functions that describe an engine take the voice (./engine/voice.ts) as their first argument.
 * Two measures of engine speed appear:
 *   rpm01  : position in the car's rev range, 0 at its idle and 1 at its redline (what the game feeds)
 *   speed  : position in the voice's own design range (see `voiceSpeed`); timbre follows this one,
 *            so a car that runs a voice over a narrower range does not change how it sounds at a
 *            given engine speed
 */
import { DISTANCE, SPEED_OF_SOUND } from './config';
import type { EngineVoice } from './engine/voice';
import { DEFAULT_VOICE_ID, VOICES } from './engine/voices';

// ---------------------------------------------------------------------------------------------
// Scalars
// ---------------------------------------------------------------------------------------------

export function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Clamp to [0, 1]. NaN becomes 0, +Infinity 1: safe to feed straight into an AudioParam. */
export function clamp01(x: number): number {
  return x > 0 ? (x < 1 ? x : 1) : 0;
}

export function finiteOr(x: number, fallback: number): number {
  return Number.isFinite(x) ? x : fallback;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

export function dbToGain(db: number): number {
  return Math.pow(10, db / 20);
}

/** One-pole smoothing coefficient for a step of `dt` seconds and time constant `tau` seconds. */
export function smoothingCoefficient(dt: number, tau: number): number {
  return tau > 0 ? 1 - Math.exp(-dt / tau) : 1;
}

// ---------------------------------------------------------------------------------------------
// Engine speed -> frequencies
// ---------------------------------------------------------------------------------------------

const DEFAULT_IDLE_RPM: number = VOICES[DEFAULT_VOICE_ID].idleRpm;
const DEFAULT_REDLINE_RPM: number = VOICES[DEFAULT_VOICE_ID].redlineRpm;

/** `rpm01` is 0 at idle and 1 at the redline. The defaults are the default voice's own range. */
export function rpmFrom01(rpm01: number, idleRpm: number = DEFAULT_IDLE_RPM, redlineRpm: number = DEFAULT_REDLINE_RPM): number {
  return idleRpm + clamp01(rpm01) * (redlineRpm - idleRpm);
}

/**
 * Inverse of `rpmFrom01`: what the integrator feeds `AudioHandle.update()`. Pass the car's own
 * idle and redline (the same two numbers given to `createAudio`).
 */
export function rpmTo01(rpm: number, idleRpm: number = DEFAULT_IDLE_RPM, redlineRpm: number = DEFAULT_REDLINE_RPM): number {
  return clamp01((rpm - idleRpm) / (redlineRpm - idleRpm));
}

/** Position of an engine speed in the voice's own design range, 0..1. */
export function voiceSpeed(voice: EngineVoice, rpm: number): number {
  return clamp01((rpm - voice.idleRpm) / (voice.redlineRpm - voice.idleRpm));
}

/** Frequency of the whole four-stroke cycle (two crank revolutions): the "half order". */
export function cycleHz(rpm: number): number {
  return rpm / 120;
}

export function crankHz(rpm: number): number {
  return rpm / 60;
}

/** Frequency of crank order `order` (order 1 = once per revolution). */
export function orderHz(rpm: number, order: number): number {
  return crankHz(rpm) * order;
}

/** Firing frequency: every cylinder fires once per cycle, so cylinders / 2 per revolution. */
export function firingHz(rpm: number, cylinders: number): number {
  return (rpm / 120) * cylinders;
}

/** Crank order of the firing frequency (3 for a six, 6 for a twelve). */
export function firingOrder(cylinders: number): number {
  return cylinders / 2;
}

/**
 * Audible rpm follows the game's rpm through a slew-limited one-pole: small changes glide with
 * `tau`, a gear-change jump is covered at the slew rate, so a shift sounds like a fast clutch
 * hand-over instead of a pitch teleport.
 */
export function slewRpm(current: number, target: number, dt: number, upPerS: number, downPerS: number, tau: number): number {
  if (!(dt > 0)) return current;
  const step = (target - current) * smoothingCoefficient(dt, tau);
  const limit = (step > 0 ? upPerS : downPerS) * dt;
  return current + clamp(step, -limit, limit);
}

/** `slewRpm` with a voice's own inertia. */
export function slewVoiceRpm(voice: EngineVoice, current: number, target: number, dt: number): number {
  return slewRpm(current, target, dt, voice.inertia.slewUpRpmPerS, voice.inertia.slewDownRpmPerS, voice.inertia.smoothingS);
}

// ---------------------------------------------------------------------------------------------
// Load -> timbre
// ---------------------------------------------------------------------------------------------

/**
 * Effective combustion load 0..1. The pedal maps almost linearly; with the pedal closed the idle
 * controller fuels just above the car's idle speed and the injectors cut further up (overrun).
 */
export function combustionLoad(voice: EngineVoice, throttle: number, rpm: number, idleRpm: number = voice.idleRpm): number {
  const t = clamp01(throttle);
  const pedal = t <= 0.02 ? 0 : Math.pow((t - 0.02) / 0.98, 0.9);
  const idle = voice.idle.load * (1 - smoothstep(idleRpm + voice.idle.fuelAboveIdleRpm, idleRpm + voice.idle.cutAboveIdleRpm, rpm));
  return pedal > idle ? pedal : idle;
}

/** Breathing curve 0..1 (how well the cylinders fill): 0.6 at idle, 1 near 72 %, 0.88 at the redline. */
export function volumetricEfficiency(speed: number): number {
  const x = clamp01(speed);
  if (x < 0.72) {
    const d = (0.72 - x) / 0.72;
    return 1 - 0.4 * d * d;
  }
  const d = (x - 0.72) / 0.28;
  return 1 - 0.12 * d * d;
}

/**
 * Corner of the 6 dB/octave tilt of the exhaust pulse spectrum. A pulse lasts a roughly fixed
 * crank angle, so in time it shortens as the engine speeds up (the corner rises with rpm), and
 * load makes it harder still.
 */
export function tiltCornerHz(voice: EngineVoice, load: number, rpm: number): number {
  const t = voice.exhaust.tilt;
  return (t.baseHz + t.hzPerRpm * (rpm > 0 ? rpm : 0)) * (t.loadFloor + t.loadGain * clamp01(load));
}

/** Cut-off of the 12 dB/octave low-pass on the exhaust pulse: load and revs open it. */
export function blowdownCutoffHz(voice: EngineVoice, load: number, speed: number): number {
  const b = voice.exhaust.blowdown;
  const s = clamp01(speed);
  return b.baseHz + b.speedHz * s + b.loadHz * Math.pow(clamp01(load), b.loadExponent) * (b.speedFloor + (1 - b.speedFloor) * s);
}

/** Gain into the exhaust saturation stage: near-linear when coasting, biting at full load. */
export function shaperDrive(voice: EngineVoice, load: number, speed: number): number {
  const d = voice.exhaust.drive;
  return d.base + d.loadGain * clamp01(load) * (1 - d.speedShare + d.speedShare * clamp01(speed));
}

/** Open-end reflection of the exhaust pipe: flow losses lower it as load rises. */
export function exhaustReflection(voice: EngineVoice, load: number): number {
  return lerp(voice.exhaust.reflectionLight, voice.exhaust.reflectionFull, clamp01(load));
}

/** Speed of sound in the exhaust gas for a heat state 0..1. */
export function exhaustSoundSpeed(voice: EngineVoice, heat: number): number {
  return lerp(voice.exhaust.soundSpeedCold, voice.exhaust.soundSpeedHot, clamp01(heat));
}

/** Round-trip delay of a pipe (seconds): the loop delay of the exhaust waveguide. */
export function pipeDelaySeconds(voice: EngineVoice, lengthM: number, heat: number): number {
  return (2 * lengthM) / exhaustSoundSpeed(voice, heat);
}

/** Resonance `mode` (0, 1, 2 ...) of a pipe closed at the valve and open at the tail: odd quarter waves. */
export function pipeResonanceHz(voice: EngineVoice, lengthM: number, heat: number, mode: number): number {
  return ((2 * mode + 1) * exhaustSoundSpeed(voice, heat)) / (4 * lengthM);
}

/** Cycle-to-cycle scatter of pulse strength (1 sigma, relative). */
export function cycleJitter(voice: EngineVoice, load: number): number {
  return lerp(voice.exhaust.cycleJitterLight, voice.exhaust.cycleJitterFull, clamp01(load));
}

/** Combustion phasing scatter (1 sigma, seconds): fixed in crank angle, capped in time. */
export function phasingJitterSeconds(voice: EngineVoice, load: number, rpm: number): number {
  const e = voice.exhaust;
  const deg = lerp(e.phasingJitterLightDeg, e.phasingJitterFullDeg, clamp01(load));
  const seconds = deg / (6 * (rpm > 300 ? rpm : 300));
  return seconds < e.phasingJitterMaxS ? seconds : e.phasingJitterMaxS;
}

/**
 * How much stronger the cylinder-to-cylinder differences are at this load: 1 under load, more at
 * idle, where mixture and timing differ most between cylinders (the texture of an idling engine).
 */
export function cylinderSpreadScale(voice: EngineVoice, load: number): number {
  return 1 + voice.exhaust.idleSpreadBoost * (1 - smoothstep(0.1, 0.45, clamp01(load)));
}

/**
 * Target loudness of the engine (RMS, dBFS, before the master chain). A real engine spans well
 * over 30 dB between idle and full load; a game needs the same shape in about 18 dB. `rpm01` is
 * the position in the car's own rev range.
 */
export function engineLoudnessDb(voice: EngineVoice, rpm01: number, load: number): number {
  const l = voice.loudness;
  return l.baseDb + l.rpmDb * Math.pow(clamp01(rpm01), l.rpmExponent) + l.loadDb * Math.pow(clamp01(load), l.loadExponent);
}

/** Induction level 0..1: a closed throttle plate blocks the intake's sound almost completely. */
export function intakeLevel(voice: EngineVoice, throttle: number, speed: number): number {
  const t = clamp01(throttle);
  const closed = voice.intake.closedLevel;
  return (closed + (1 - closed) * Math.pow(t, 1.4)) * volumetricEfficiency(speed) * (0.35 + 0.65 * clamp01(speed));
}

/** Mass air flow proxy 0..1, drives hiss, turbulence and jet noise. */
export function airFlow(throttle: number, speed: number): number {
  return clamp01(throttle) * volumetricEfficiency(speed) * (0.12 + 0.88 * clamp01(speed));
}

/**
 * Boost a turbocharged voice settles at for a load and engine speed, 0..1 (0 for a naturally
 * aspirated one). There is none just off idle however far the pedal is down.
 */
export function boostTarget(voice: EngineVoice, load: number, speed: number): number {
  const turbo = voice.turbo;
  if (!turbo) return 0;
  return Math.pow(clamp01(load), 0.8) * smoothstep(turbo.boostFrom, turbo.boostFull, clamp01(speed));
}

/** Time constant of the turbocharger's speed: quick at high revs, slow low down, slower still coasting. */
export function spoolSeconds(voice: EngineVoice, speed: number, rising: boolean): number {
  const turbo = voice.turbo;
  if (!turbo) return 0.1;
  return rising ? lerp(turbo.spoolUpLowS, turbo.spoolUpHighS, smoothstep(turbo.boostFrom, 0.8, clamp01(speed))) : turbo.spoolDownS;
}

/**
 * Share of full pulse strength at a given boost: a boosted engine off boost makes a fraction of
 * its full-load pulse, which is the swell heard as the turbo comes in. 1 for an unboosted voice.
 */
export function boostStrength(voice: EngineVoice, boost: number): number {
  const turbo = voice.turbo;
  if (!turbo) return 1;
  return turbo.offBoostStrength + (1 - turbo.offBoostStrength) * clamp01(boost);
}

// ---------------------------------------------------------------------------------------------
// Cockpit / exterior
// ---------------------------------------------------------------------------------------------

/** Cabin low-pass on the exhaust: the bulkhead opens up a little as the engine works harder. */
export function cabinCutoffHz(load: number, rpm01: number): number {
  return 900 + 800 * clamp01(load) + 400 * clamp01(rpm01);
}

// ---------------------------------------------------------------------------------------------
// Tyres and wind
// ---------------------------------------------------------------------------------------------

/** Reference top speed for the speed-driven layers, m/s (220 km/h). */
export const SPEED_REFERENCE = 220 / 3.6;

/**
 * Wind level 0..1. Real wind noise grows far faster than this with speed; the curve is flattened
 * so a 70 km/h cruise already has air around it and 220 km/h does not swallow the mix.
 */
export function windLevel(speedMps: number): number {
  const v = Math.abs(finiteOr(speedMps, 0)) / SPEED_REFERENCE;
  return clamp01(Math.pow(v, 1.1));
}

export function windCutoffHz(speedMps: number): number {
  return 260 + 26 * clamp(Math.abs(finiteOr(speedMps, 0)), 0, 90);
}

/** Tyre roar level 0..1: present from town speeds, growing slowly after that. */
export function tyreRollLevel(speedMps: number, onGround: boolean): number {
  if (!onGround) return 0;
  const v = Math.abs(finiteOr(speedMps, 0)) / SPEED_REFERENCE;
  return clamp01(Math.pow(v, 0.55));
}

export function tyreRollCentreHz(speedMps: number): number {
  return 420 + 14 * clamp(Math.abs(finiteOr(speedMps, 0)), 0, 90);
}

/** Squeal needs both slip and speed: none below walking pace, none while the tyre still grips. */
export function squealLevel(slip01: number, speedMps: number, onGround: boolean): number {
  if (!onGround) return 0;
  const speed = smoothstep(2.5, 11, Math.abs(finiteOr(speedMps, 0)));
  return smoothstep(0.18, 0.78, clamp01(slip01)) * speed;
}

/** Squeal pitch: rises with speed, drops as the slide deepens. */
export function squealHz(slip01: number, speedMps: number): number {
  return clamp(700 + 9 * Math.abs(finiteOr(speedMps, 0)) - 170 * clamp01(slip01), 520, 1300);
}

// ---------------------------------------------------------------------------------------------
// Distance (roadside camera)
// ---------------------------------------------------------------------------------------------

export function distanceGain(distanceM: number): number {
  const d = clamp(finiteOr(distanceM, DISTANCE.referenceM), DISTANCE.referenceM, DISTANCE.maxM);
  return Math.pow(DISTANCE.referenceM / d, DISTANCE.exponent);
}

/** Air absorption as a low-pass corner: 16 kHz beside the car, about 6 kHz at 100 m. */
export function airAbsorptionHz(distanceM: number): number {
  const d = clamp(finiteOr(distanceM, DISTANCE.referenceM), 0, DISTANCE.maxM);
  return 19000 / (1 + d / 45);
}

/**
 * Time sound takes to arrive. The exterior bus runs through a delay line set to this; as the car
 * closes at v the delay shrinks and everything it carries is heard raised by (1 + v / c), then
 * lowered by (1 - v / c) as it leaves: the Doppler shift, with no pitch-shifting code at all.
 */
export function propagationDelayS(distanceM: number): number {
  return clamp(finiteOr(distanceM, 0), 0, DISTANCE.maxM) / SPEED_OF_SOUND;
}

// ---------------------------------------------------------------------------------------------
// Master
// ---------------------------------------------------------------------------------------------

/** Volume slider 0..1 to linear gain (square law: 0.5 is -12 dB). */
export function volumeToGain(volume01: number): number {
  const v = clamp01(volume01);
  return v * v;
}

/** Soft clipper: identity below `knee`, then a tanh shoulder that never exceeds `ceiling`. */
export function softClip(x: number, knee: number, ceiling: number): number {
  const a = x < 0 ? -x : x;
  if (a <= knee) return x;
  const span = ceiling - knee;
  const y = knee + span * Math.tanh((a - knee) / span);
  return x < 0 ? -y : y;
}

/** WaveShaper curve for `softClip` over inputs in [-inputRange, inputRange]. */
export function makeSoftClipCurve(points: number, inputRange: number, knee: number, ceiling: number): Float32Array {
  const n = Math.max(3, points | 1);
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = ((i / (n - 1)) * 2 - 1) * inputRange;
    curve[i] = softClip(x, knee, ceiling);
  }
  return curve;
}

// ---------------------------------------------------------------------------------------------
// Impacts
// ---------------------------------------------------------------------------------------------

/**
 * Layer weights for an impact of `strength01`. Every hit rings the bodywork and has a little
 * weight under it; harder ones crumple, scrape, shed debris and finally break glass.
 */
export function impactBody(strength01: number): number {
  return Math.pow(clamp01(strength01), 0.45);
}

export function impactThump(strength01: number): number {
  return Math.pow(clamp01(strength01), 0.8);
}

export function impactCrunch(strength01: number): number {
  const s = clamp01(strength01);
  return smoothstep(0.22, 0.7, s) * (0.35 + 0.65 * s);
}

export function impactScrape(strength01: number): number {
  return smoothstep(0.12, 0.6, clamp01(strength01)) * 0.9;
}

export function impactDebris(strength01: number): number {
  return smoothstep(0.3, 0.8, clamp01(strength01)) * 0.8;
}

export function impactGlass(strength01: number): number {
  return smoothstep(0.5, 0.85, clamp01(strength01));
}

/** How long the crumpling after an impact is let run before it is faded, seconds: only a wreck keeps giving way. */
export function impactCrunchSeconds(strength01: number): number {
  const s = clamp01(strength01);
  return 0.04 + 0.6 * s * Math.sqrt(s);
}

/** How long the scrape of an impact lasts, seconds: a brush is short, a wreck grinds on. */
export function impactScrapeSeconds(strength01: number): number {
  return 0.25 + 0.95 * clamp01(strength01);
}
