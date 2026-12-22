/**
 * Car configuration entry point.
 *
 * Per-car numbers come from the car's spec (spec.ts → setup.ts); shared tunables live in
 * tuning.ts and modes.ts. This file re-exports them and keeps `CAR`, `DRIVETRAIN` and `STEERING`,
 * the views of the built-in hypercar that older code and tools read.
 */
import { DRIVE_MODES } from './modes';
import { deriveSetup } from './setup';
import { HYPERCAR_SPEC } from './spec';
import { DRIVELINE, GRAVITY, TYRE } from './tuning';

export { WHEEL_IDS, type WheelId } from './spec';
export { AUTOPILOT, GRAVITY } from './tuning';
export type { AxleSetup as AxleTuning } from './setup';

/** Set-up of the car used when no spec is given. */
export const DEFAULT_SETUP = deriveSetup(HYPERCAR_SPEC);

const S = DEFAULT_SETUP;
const E = S.engine;
const comfort = DRIVE_MODES.comfort;

/** The built-in hypercar's chassis numbers (see `deriveSetup` for any other car). */
export const CAR = {
  mass: S.mass,
  wheelbase: S.wheelbase,
  track: S.track,
  wheelRadius: S.tyreRadius,
  centerOfMass: S.com,
  inertia: S.inertia,
  restLength: S.front.restLength,
  maxTravel: S.front.maxTravel,
  front: S.front,
  rear: S.rear,
  /** peak tyre friction sideways and lengthwise on dry asphalt */
  frictionSlip: S.gripY,
  muLong: S.gripX,
  aero: S.aero,
  crr: 0.012,
} as const;

/** The built-in hypercar's engine and gearbox numbers. */
export const DRIVETRAIN = {
  idleRpm: E.idleRpm,
  redlineRpm: E.redlineRpm,
  /** revs the converter lets the engine reach while launching from rest (Comfort) */
  launchRpm: E.idleRpm + (E.redlineRpm - E.idleRpm) * comfort.launchRevs,
  torqueCurve: E.curve,
  /** overall ratios (gearbox × final drive) */
  ratios: S.gearbox.ratios,
  reverseRatio: S.gearbox.reverseRatio,
  efficiency: S.gearbox.efficiency,
  shiftTime: S.gearbox.shiftTime,
  /** speed limiter, m/s */
  maxSpeed: S.topSpeed,
  maxReverseSpeed: DRIVELINE.maxReverseSpeed,
  holdSpeed: DRIVELINE.holdSpeed,
  reverseDelay: DRIVELINE.reverseDelay,
} as const;

/** The built-in hypercar's steering numbers in the default (Comfort) mode. */
export const STEERING = {
  maxAngle: S.steering.maxAngle,
  /** sideways acceleration (m/s²) full lock asks for at speed, before downforce */
  limitLatAccel: comfort.steering.gripShare * S.gripY * GRAVITY,
  rateIn: comfort.steering.rateIn,
  rateOut: comfort.steering.rateOut,
  ackermann: S.steering.ackermann,
  assistGain: comfort.steering.assistGain,
  assistMax: comfort.steering.assistMax,
  peakSlipAngle: TYRE.peakSlipAngle,
} as const;
