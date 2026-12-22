/**
 * Scripted drive cycles for auditioning and for the offline previews.
 *
 * A cycle is a pedal script run through a small longitudinal car model (traction-limited launch,
 * drag, engine braking, an automatic gearbox with the same shift rules as the game's car), so the
 * rpm, speed and gear traces the audio receives look like the ones the real game produces.
 * Development tooling — the game does not import this file.
 */
import type { CameraMode } from '../../app/types';
import { DEFAULT_VOICE_ID, type EngineVoiceId } from '../engine/voices';
import { clamp, clamp01, lerp, rpmTo01, smoothstep } from '../mapping';
import type { AudioSurface } from '../types';

/** One sample of game state, shaped like the argument of `AudioHandle.update()`. */
export interface CycleFrame {
  rpm01: number;
  throttle: number;
  speedMps: number;
  slip01: number;
  gear: number;
  onGround: boolean;
  cameraMode: CameraMode;
  surface: AudioSurface;
  distanceM: number;
  closingSpeedMps: number;
  /** extras for plots and tests (not part of the audio API) */
  rpm: number;
  brake: number;
}

export interface CycleKey {
  /** seconds */
  t: number;
  throttle?: number;
  brake?: number;
  slip?: number;
}

export type CycleEvent =
  | { t: number; type: 'impact'; strength: number }
  | { t: number; type: 'ui'; sound: 'click' | 'confirm' | 'back' }
  | { t: number; type: 'camera'; mode: CameraMode }
  | { t: number; type: 'surface'; surface: AudioSurface };

export interface CyclePass {
  /** time at which the car is level with the camera */
  t: number;
  /** closest distance between camera and car, metres */
  lateralM: number;
  /** the pass owns the camera from this time (a cut happens here) */
  from: number;
}

export interface CycleDefinition {
  name: string;
  duration: number;
  camera: CameraMode;
  /** which stand-in car drives the cycle (default: the default voice's) */
  voice?: EngineVoiceId;
  surface?: AudioSurface;
  initialSpeedMps?: number;
  keys: readonly CycleKey[];
  events?: readonly CycleEvent[];
  /** roadside passes: the camera stands still and the car drives by */
  passes?: readonly CyclePass[];
}

export interface DriveCycle {
  definition: CycleDefinition;
  car: DemoCar;
  dt: number;
  frames: CycleFrame[];
  shifts: { t: number; from: number; to: number }[];
}

export interface DemoCar {
  voice: EngineVoiceId;
  idleRpm: number;
  redlineRpm: number;
  mass: number;
  wheelRadius: number;
  /** overall ratios (gear times final drive), first gear first */
  ratios: readonly number[];
  efficiency: number;
  torqueCurve: readonly (readonly [number, number])[];
  launchRpm: number;
  upshiftRpmFull: number;
  upshiftRpmLight: number;
  downshiftRpm: number;
  kickdownRpm: number;
  shiftTime: number;
  tractionForce: number;
  maxBrakeForce: number;
  dragArea: number;
  rollingForce: number;
}

/**
 * Stand-in cars, one per engine voice. The six mirrors the coupe's spec.json (mass,
 * tyre radius, eight ratios, final drive, 650 Nm and 375 kW between 800 and 7200 rpm) with the
 * Sport mode's shift points; the twelve is the mid-engined hypercar the game was first built
 * around. Copied, not imported: the audio domain does not depend on the car domain.
 */
export const DEMO_CARS: Readonly<Record<EngineVoiceId, DemoCar>> = {
  'i6-turbo': {
    voice: 'i6-turbo',
    idleRpm: 800,
    redlineRpm: 7200,
    mass: 1725,
    wheelRadius: 0.34,
    ratios: [15.77, 10.093, 6.759, 5.425, 4.144, 3.154, 2.593, 2.019],
    efficiency: 0.92,
    torqueCurve: [
      [0, 240],
      [600, 300],
      [1000, 370],
      [1500, 470],
      [2000, 560],
      [2750, 650],
      [5500, 650],
      [6000, 597],
      [6500, 551],
      [7000, 512],
      [7200, 497],
      [7520, 0],
    ],
    launchRpm: 2850,
    upshiftRpmFull: 7000,
    upshiftRpmLight: 3100,
    downshiftRpm: 1700,
    kickdownRpm: 6300,
    shiftTime: 0.14,
    tractionForce: 1.15 * 1725 * 9.81 * 0.58,
    maxBrakeForce: 18600,
    dragArea: 0.5 * 1.225 * 0.66,
    rollingForce: 0.012 * 1725 * 9.81,
  },
  'v12-na': {
    voice: 'v12-na',
    idleRpm: 950,
    redlineRpm: 11000,
    mass: 1280,
    wheelRadius: 0.36,
    ratios: [15.7, 11.1, 8.55, 6.95, 5.85, 5.15, 4.6],
    efficiency: 0.92,
    torqueCurve: [
      [0, 480],
      [1000, 520],
      [2000, 620],
      [3000, 700],
      [4000, 760],
      [5000, 800],
      [6000, 830],
      [7000, 850],
      [8000, 850],
      [9000, 830],
      [10000, 790],
      [10500, 760],
      [11000, 700],
      [11300, 0],
    ],
    launchRpm: 3200,
    upshiftRpmFull: 10650,
    upshiftRpmLight: 6300,
    downshiftRpm: 4000,
    kickdownRpm: 9000,
    shiftTime: 0.09,
    tractionForce: 1.45 * 1280 * 9.81 * 0.62,
    maxBrakeForce: 16500,
    dragArea: 0.5 * 1.225 * 0.72,
    rollingForce: 0.012 * 1280 * 9.81,
  },
};

/** The default voice's stand-in car. */
export const DEMO_CAR: DemoCar = DEMO_CARS[DEFAULT_VOICE_ID];

export function demoCarFor(voice: EngineVoiceId | undefined): DemoCar {
  return DEMO_CARS[voice ?? DEFAULT_VOICE_ID] ?? DEMO_CAR;
}

export function demoTorque(rpm: number, car: DemoCar = DEMO_CAR): number {
  const curve = car.torqueCurve;
  const first = curve[0]!;
  const last = curve[curve.length - 1]!;
  if (rpm <= first[0]) return first[1];
  if (rpm >= last[0]) return last[1];
  for (let i = 1; i < curve.length; i++) {
    const a = curve[i - 1]!;
    const b = curve[i]!;
    if (rpm <= b[0]) return lerp(a[1], b[1], (rpm - a[0]) / (b[0] - a[0]));
  }
  return 0;
}

export function demoRpmFor(speedMps: number, ratio: number, car: DemoCar = DEMO_CAR): number {
  return ((Math.abs(speedMps) / car.wheelRadius) * ratio * 60) / (2 * Math.PI);
}

function keyValue(keys: readonly CycleKey[], t: number, field: 'throttle' | 'brake' | 'slip'): number {
  let prevT = 0;
  let prevV = 0;
  for (const key of keys) {
    const v = key[field];
    if (v === undefined) continue;
    if (key.t >= t) {
      if (key.t === prevT) return v;
      return lerp(prevV, v, clamp01((t - prevT) / (key.t - prevT)));
    }
    prevT = key.t;
    prevV = v;
  }
  return prevV;
}

/** Run a cycle definition through the car model at a fixed step. Deterministic. */
export function simulateDriveCycle(definition: CycleDefinition, dt = 1 / 240, car: DemoCar = demoCarFor(definition.voice)): DriveCycle {
  const frames: CycleFrame[] = [];
  const shifts: DriveCycle['shifts'] = [];
  let v = definition.initialSpeedMps ?? 0;
  let gear = 1;
  // start in the gear the gearbox would have settled in
  while (gear < car.ratios.length && demoRpmFor(v, car.ratios[gear - 1]!, car) > car.upshiftRpmLight) gear++;
  let shiftTimer = 0;
  let position = 0;
  let camera = definition.camera;
  let surface: AudioSurface = definition.surface ?? 'asphalt';
  const events = [...(definition.events ?? [])].sort((a, b) => a.t - b.t);
  let eventIndex = 0;
  const steps = Math.round(definition.duration / dt);
  const positions = new Float64Array(steps + 1);

  for (let i = 0; i <= steps; i++) {
    const t = i * dt;
    while (eventIndex < events.length && events[eventIndex]!.t <= t) {
      const event = events[eventIndex]!;
      if (event.type === 'camera') camera = event.mode;
      if (event.type === 'surface') surface = event.surface;
      eventIndex++;
    }
    const throttle = clamp01(keyValue(definition.keys, t, 'throttle'));
    const brake = clamp01(keyValue(definition.keys, t, 'brake'));
    const scriptedSlip = clamp01(keyValue(definition.keys, t, 'slip'));

    if (shiftTimer > 0) shiftTimer = Math.max(0, shiftTimer - dt);
    const ratioOf = (g: number): number => car.ratios[clamp(g, 1, car.ratios.length) - 1]!;
    if (shiftTimer <= 0) {
      const rpmNow = demoRpmFor(v, ratioOf(gear), car);
      const upAt = lerp(car.upshiftRpmLight, car.upshiftRpmFull, smoothstep(0.15, 0.95, throttle));
      const from = gear;
      if (rpmNow > upAt && gear < car.ratios.length && (throttle > 0.05 || rpmNow > car.upshiftRpmFull)) {
        // (no upshift while coasting: the box holds the gear for engine braking, as a sport mode does)
        gear += 1;
        shiftTimer = car.shiftTime;
      } else if (gear > 1 && rpmNow < car.downshiftRpm) {
        gear -= 1;
        shiftTimer = car.shiftTime * 0.6;
      } else if (gear > 1 && throttle > 0.85 && demoRpmFor(v, ratioOf(gear - 1), car) < car.kickdownRpm) {
        // kick-down: straight to the lowest gear that stays under the kick-down revs
        while (gear > 1 && demoRpmFor(v, ratioOf(gear - 1), car) < car.kickdownRpm) gear -= 1;
        shiftTimer = car.shiftTime * 0.6;
      }
      if (gear !== from) shifts.push({ t, from, to: gear });
    }
    const ratio = ratioOf(gear);
    const wheelRpm = demoRpmFor(v, ratio, car);
    const rpm = Math.min(car.redlineRpm, Math.max(car.idleRpm, wheelRpm, wheelRpm < car.launchRpm ? car.launchRpm * throttle : 0));

    let drive = 0;
    let wheelspin = 0;
    if (throttle > 0 && shiftTimer <= 0) {
      const wanted = (demoTorque(rpm, car) * throttle * ratio * car.efficiency) / car.wheelRadius;
      drive = Math.min(wanted, car.tractionForce);
      // a traction-limited launch scrubs the rear tyres a little
      if (wanted > car.tractionForce * 1.6 && v < 22) wheelspin = 0.3 * smoothstep(22, 4, v);
    }
    const engineBrake = throttle < 0.05 && v > 1 ? ((40 + 0.0045 * rpm * (11000 / car.redlineRpm)) * ratio) / car.wheelRadius : 0;
    const drag = car.dragArea * v * v + (v > 0.1 ? car.rollingForce : 0);
    const braking = v > 0.05 ? Math.min(brake * car.maxBrakeForce, car.tractionForce * 1.55) : 0;
    v = Math.max(0, v + ((drive - engineBrake - drag - braking) / car.mass) * dt);
    position += v * dt;
    positions[i] = position;

    frames.push({
      rpm01: rpmTo01(rpm, car.idleRpm, car.redlineRpm),
      throttle,
      speedMps: v,
      slip01: clamp01(Math.max(scriptedSlip, wheelspin)),
      gear,
      onGround: true,
      cameraMode: camera,
      surface,
      distanceM: 0,
      closingSpeedMps: 0,
      rpm,
      brake,
    });
  }

  // roadside passes: the car's position is known, so distance and closing speed follow
  const passes = [...(definition.passes ?? [])].sort((a, b) => a.from - b.from);
  if (passes.length > 0) {
    for (let i = 0; i < frames.length; i++) {
      const t = i * dt;
      let pass = passes[0]!;
      for (const candidate of passes) if (candidate.from <= t) pass = candidate;
      const passIndex = clamp(Math.round(pass.t / dt), 0, steps);
      const along = positions[i]! - positions[passIndex]!;
      const distance = Math.hypot(pass.lateralM, along);
      const frame = frames[i]!;
      frame.distanceM = distance;
      // closing speed is minus the rate of change of distance
      frame.closingSpeedMps = distance > 1e-6 ? (-along * frame.speedMps) / distance : 0;
    }
  }
  return { definition, car, dt, frames, shifts };
}

/** Frame at time `t` (nearest simulation step). */
export function cycleFrameAt(cycle: DriveCycle, t: number): CycleFrame {
  const i = clamp(Math.round(t / cycle.dt), 0, cycle.frames.length - 1);
  return cycle.frames[i]!;
}

/**
 * Camera-to-car distance at time `t`, interpolated between simulation steps. A game passes the
 * distance of the frame it is drawing, not one rounded to a 240 Hz grid; for the roadside
 * camera's propagation delay that rounding would be a timing error.
 */
export function cycleDistanceAt(cycle: DriveCycle, t: number): number {
  const x = clamp(t / cycle.dt, 0, cycle.frames.length - 1);
  const i = Math.floor(x);
  const a = cycle.frames[i]!;
  const b = cycle.frames[Math.min(cycle.frames.length - 1, i + 1)]!;
  // a camera cut is a jump, not a slope: never interpolate across one
  if (Math.abs(b.distanceM - a.distanceM) > 6) return (x - i < 0.5 ? a : b).distanceM;
  return a.distanceM + (b.distanceM - a.distanceM) * (x - i);
}

/** Events with `from < t <= to`, in time order. */
export function cycleEventsBetween(cycle: DriveCycle, from: number, to: number): CycleEvent[] {
  return (cycle.definition.events ?? []).filter((e) => e.t > from && e.t <= to).sort((a, b) => a.t - b.t);
}

// ---------------------------------------------------------------------------------------------
// The cycles the previews render
// ---------------------------------------------------------------------------------------------

/**
 * 11 s: idle, full-throttle launch through two upshifts, lift-off from high revs (overrun burble),
 * hard braking with tyre squeal, light-throttle cruise with a seamless upshift, then a kick-down
 * and a last full-throttle pull.
 */
export const DRIVE_CYCLE: CycleDefinition = {
  name: 'drive',
  duration: 11,
  camera: 'tpv',
  keys: [
    { t: 0, throttle: 0, brake: 0, slip: 0 },
    { t: 0.9, throttle: 0 },
    { t: 1.02, throttle: 1 },
    { t: 6.2, throttle: 1 },
    { t: 6.26, throttle: 0 },
    { t: 7.45, brake: 0 },
    { t: 7.55, brake: 0.78, slip: 0 },
    { t: 7.75, slip: 0.62 },
    { t: 8.45, slip: 0.55 },
    { t: 8.7, slip: 0, brake: 0.78 },
    { t: 8.8, brake: 0, throttle: 0 },
    { t: 8.92, throttle: 0.3 },
    { t: 9.85, throttle: 0.3 },
    { t: 9.93, throttle: 1 },
    { t: 10.8, throttle: 1 },
    { t: 10.9, throttle: 0.1 },
  ],
};

/**
 * 11 s from a roadside camera: a full-throttle pass, a camera cut, then a coasting pass on a
 * closed throttle with the exhaust crackling. Exercises distance attenuation and Doppler.
 */
export const PASSBY_CYCLE: CycleDefinition = {
  name: 'passby',
  duration: 11,
  camera: 'roadside',
  initialSpeedMps: 27,
  keys: [
    { t: 0, throttle: 0.25, brake: 0, slip: 0 },
    { t: 0.8, throttle: 0.25 },
    { t: 0.95, throttle: 1 },
    { t: 4.6, throttle: 1 },
    { t: 4.7, throttle: 0.55 },
    { t: 6.6, throttle: 0.6 },
    { t: 6.7, throttle: 0 },
    { t: 11, throttle: 0 },
  ],
  passes: [
    { from: 0, t: 3.1, lateralM: 6 },
    { from: 5.4, t: 8.3, lateralM: 9 },
  ],
};

/**
 * 11 s of everything that is not the drive: forest ambience on its own, the three UI sounds, a
 * gentle roll onto the leaf-covered shoulder, then a light, a medium and a heavy impact.
 */
export const EVENTS_CYCLE: CycleDefinition = {
  name: 'events',
  duration: 11,
  camera: 'tpv',
  keys: [
    { t: 0, throttle: 0, brake: 0, slip: 0 },
    { t: 2.6, throttle: 0 },
    { t: 2.8, throttle: 0.34 },
    { t: 5.2, throttle: 0.3 },
    { t: 5.3, throttle: 0.12 },
    { t: 8.4, throttle: 0.2 },
    { t: 8.5, throttle: 0, brake: 0 },
    { t: 8.6, brake: 0.5 },
    { t: 11, brake: 0.5 },
  ],
  events: [
    { t: 0.9, type: 'ui', sound: 'click' },
    { t: 1.4, type: 'ui', sound: 'confirm' },
    { t: 2.0, type: 'ui', sound: 'back' },
    { t: 4.4, type: 'surface', surface: 'leaves' },
    { t: 5.6, type: 'surface', surface: 'asphalt' },
    { t: 6.0, type: 'impact', strength: 0.18 },
    { t: 7.2, type: 'impact', strength: 0.5 },
    { t: 8.5, type: 'impact', strength: 1 },
  ],
};

/**
 * 11 s of what the game is mostly made of: a calm cruise at 60 to 90 km/h. A light throttle, a
 * gentle pull through an upshift, easing off, a lift, a touch of brake, and back on the throttle.
 */
export const CRUISE_CYCLE: CycleDefinition = {
  name: 'cruise',
  duration: 11,
  camera: 'tpv',
  initialSpeedMps: 17,
  keys: [
    { t: 0, throttle: 0.14, brake: 0, slip: 0 },
    { t: 2.0, throttle: 0.14 },
    { t: 2.5, throttle: 0.42 },
    { t: 5.2, throttle: 0.42 },
    { t: 5.7, throttle: 0.12 },
    { t: 7.4, throttle: 0.12 },
    { t: 7.6, throttle: 0, brake: 0 },
    { t: 8.4, brake: 0 },
    { t: 8.6, brake: 0.18 },
    { t: 9.3, brake: 0.18 },
    { t: 9.5, brake: 0, throttle: 0 },
    { t: 9.8, throttle: 0.2 },
    { t: 11, throttle: 0.2 },
  ],
};

export const CYCLES: Readonly<Record<string, CycleDefinition>> = {
  drive: DRIVE_CYCLE,
  cruise: CRUISE_CYCLE,
  passby: PASSBY_CYCLE,
  events: EVENTS_CYCLE,
};
