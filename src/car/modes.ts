/**
 * Drive modes: Comfort, Sport and Track. A mode changes how the pedal maps to torque, when and
 * how fast the gearbox shifts, how heavy and how assisted the steering is, and how early the
 * traction and stability systems step in.
 *
 * Rev thresholds are fractions of the rev range (0 = idle, 1 = redline) so one table fits every
 * engine, from a turbo six to a high-revving twelve.
 */

export type DriveModeId = 'comfort' | 'sport' | 'track';
export type DriveModeName = 'Comfort' | 'Sport' | 'Track';

export interface ShiftTuning {
  /** upshift revs at a feather throttle, fraction of the rev range above idle */
  readonly upLight: number;
  /** upshift revs at full throttle, fraction of the redline (always just short of the limiter) */
  readonly upFull: number;
  /** throttle range over which the upshift point moves from light to full */
  readonly upThrottle: readonly [number, number];
  /** coasting downshift revs, fraction of the rev range above idle */
  readonly downCoast: number;
  /** downshift revs while braking, fraction of the rev range above idle (rev-matched engine braking) */
  readonly downBrake: number;
  /** a kickdown lands at most at this fraction of the full-throttle upshift revs */
  readonly kickdown: number;
  /** pedal position that asks for a kickdown */
  readonly kickdownThrottle: number;
  /** shift time multiplier at full throttle and at a light throttle */
  readonly timeFull: number;
  readonly timeLight: number;
  /** share of the engine torque that still reaches the wheels during a shift */
  readonly torqueDuringShift: number;
  /** least seconds between two automatic shifts in opposite directions, when the second is urgent */
  readonly dwell: number;
  /**
   * Seconds the box stays in a gear it has just chosen before an optional shift back the other
   * way (feathering the pedal, brushing the brake). Kickdowns, revs near the limit, firm braking
   * and a labouring engine do not wait this long, only `dwell`.
   */
  readonly settle: number;
  /**
   * The shift schedule reads a slow average of the pedal: time constants, in seconds, for the
   * average to rise and to fall. Dabs at a key then look like the light pedal they add up to,
   * and the gear is held for a while after a lift. (Engine torque follows the real pedal at once.)
   */
  readonly pedalRise: number;
  readonly pedalFall: number;
  /**
   * Seconds the pedal has to stay at or past `kickdownThrottle` for a kickdown. From then on the
   * schedule follows the real pedal, until it is released.
   */
  readonly kickdownHold: number;
  /**
   * Seconds after the pedal was last held down during which the box keeps the lower gear: no
   * upshift that is not forced by the revs. Stops it cycling when the driver accelerates in bursts.
   */
  readonly kickMemory: number;
  /** seconds the gearbox stays in manual after a paddle request */
  readonly manualHold: number;
  /** true: sit on the rev limiter in manual instead of shifting up */
  readonly holdAtLimiter: boolean;
  /** true: shift up when the driver lifts off and coasts (calm); false: hold the gear for engine braking */
  readonly coastUpshift: boolean;
  /** true: no automatic upshift in the middle of a hard corner */
  readonly holdInCorners: boolean;
}

export interface SteeringTuning {
  /**
   * Full lock at speed asks for this share of the tyres' sideways grip (at the player's default
   * sensitivity; see steering.ts `sensitivityLockScale`).
   */
  readonly gripShare: number;
  /**
   * How fast the rack follows the request at a standstill: slew rates away from and back to
   * centre, 1/s. Kept above the keyboard ramp's rates at every speed and steering setting, so on
   * the keys it is the player's settings that decide how quickly the wheels turn.
   */
  readonly rateIn: number;
  readonly rateOut: number;
  /** speed at which those rates have halved, m/s (lower = calmer steering at speed) */
  readonly calmSpeed: number;
  /** extra smoothing of the road-wheel angle, seconds (the steering's weight) */
  readonly weight: number;
  /**
   * Counter-steer help from the body slip angle, used only when the player switches the steering
   * assist on: gain (rad per rad) and its cap (rad).
   */
  readonly assistGain: number;
  readonly assistMax: number;
}

export interface TractionTuning {
  /** driven-wheel slip ratio the system aims for when it has to act */
  readonly slipTarget: number;
  /** most drive torque allowed, as a multiple of what the driven tyres can carry right now */
  readonly ceiling: number;
  /** how fast the limit falls per unit of excess slip, 1/s */
  readonly cutRate: number;
  /** how fast the limit returns while the wheels grip, 1/s */
  readonly recoverRate: number;
  /** least share of the engine's torque the system leaves */
  readonly floor: number;
}

export interface StabilityTuning {
  readonly enabled: boolean;
  /** yaw-rate error tolerated before a wheel is braked, rad/s */
  readonly yawDeadband: number;
  /** rear slip angle tolerated before a wheel is braked, as a multiple of the tyres' peak slip angle */
  readonly slipLimit: number;
  /** corrective yaw moment per unit of yaw-rate error (N m per rad/s) per kg m² of yaw inertia */
  readonly yawGain: number;
  /** corrective yaw moment per rad of excess rear slip, per kg m² of yaw inertia */
  readonly slipGain: number;
  /** share of engine torque left while the system is working hard */
  readonly torqueFloor: number;
}

export interface DriveMode {
  readonly id: DriveModeId;
  readonly name: DriveModeName;
  /** pedal-to-torque exponent: above 1 softens the first part of the travel */
  readonly throttleExponent: number;
  /** time constant of the torque build-up after a pedal change, seconds */
  readonly throttleLag: number;
  /** launch revs as a fraction of the rev range above idle */
  readonly launchRevs: number;
  readonly shift: ShiftTuning;
  readonly steering: SteeringTuning;
  readonly traction: TractionTuning;
  readonly stability: StabilityTuning;
  /** slip ratio at which the anti-lock releases a wheel, as a multiple of the tyre's peak slip */
  readonly absRelease: number;
  /**
   * How loud the exhaust's lift-off burble should be in this mode, 0 (none) to 1 (a lot). Physics
   * does not use it: it is the mode's setting for the sound engine (`audio.setBurble`).
   */
  readonly exhaust: number;
}

export const DRIVE_MODES: Readonly<Record<DriveModeId, DriveMode>> = Object.freeze({
  comfort: {
    id: 'comfort',
    name: 'Comfort',
    throttleExponent: 1.3,
    throttleLag: 0.13,
    launchRevs: 0.26,
    shift: {
      upLight: 0.2,
      upFull: 0.965,
      upThrottle: [0, 0.9],
      downCoast: 0.045,
      downBrake: 0.1,
      kickdown: 0.86,
      kickdownThrottle: 0.85,
      timeFull: 1.05,
      timeLight: 2.6,
      torqueDuringShift: 0.3,
      dwell: 1.1,
      settle: 3.2,
      pedalRise: 2.0,
      pedalFall: 2.5,
      kickdownHold: 0.9,
      kickMemory: 4,
      manualHold: 4.5,
      holdAtLimiter: false,
      coastUpshift: true,
      holdInCorners: false,
    },
    steering: { gripShare: 0.92, rateIn: 7, rateOut: 9, calmSpeed: 120, weight: 0.06, assistGain: 0.85, assistMax: 0.22 },
    traction: { slipTarget: 0.09, ceiling: 0.99, cutRate: 6, recoverRate: 0.8, floor: 0.04 },
    stability: { enabled: true, yawDeadband: 0.07, slipLimit: 1.15, yawGain: 9, slipGain: 26, torqueFloor: 0.25 },
    absRelease: 1.35,
    exhaust: 0.25,
  },
  sport: {
    id: 'sport',
    name: 'Sport',
    throttleExponent: 1.0,
    throttleLag: 0.11,
    launchRevs: 0.32,
    shift: {
      upLight: 0.36,
      upFull: 0.972,
      upThrottle: [0.1, 0.8],
      downCoast: 0.14,
      downBrake: 0.42,
      kickdown: 0.9,
      kickdownThrottle: 0.75,
      timeFull: 1.0,
      timeLight: 1.5,
      torqueDuringShift: 0.2,
      dwell: 0.8,
      settle: 3.0,
      pedalRise: 1.5,
      pedalFall: 2.2,
      kickdownHold: 0.4,
      kickMemory: 6,
      manualHold: 6,
      holdAtLimiter: false,
      coastUpshift: false,
      holdInCorners: true,
    },
    steering: { gripShare: 1.0, rateIn: 7.5, rateOut: 9.5, calmSpeed: 140, weight: 0.05, assistGain: 0.55, assistMax: 0.16 },
    traction: { slipTarget: 0.11, ceiling: 1.12, cutRate: 4, recoverRate: 0.7, floor: 0.06 },
    stability: { enabled: true, yawDeadband: 0.16, slipLimit: 2.1, yawGain: 6, slipGain: 16, torqueFloor: 0.45 },
    absRelease: 1.5,
    exhaust: 0.6,
  },
  track: {
    id: 'track',
    name: 'Track',
    throttleExponent: 0.9,
    throttleLag: 0.06,
    launchRevs: 0.36,
    shift: {
      upLight: 0.55,
      upFull: 0.978,
      upThrottle: [0.08, 0.7],
      downCoast: 0.24,
      downBrake: 0.56,
      kickdown: 0.93,
      kickdownThrottle: 0.65,
      timeFull: 0.8,
      timeLight: 1.0,
      torqueDuringShift: 0.12,
      dwell: 0.6,
      settle: 2.6,
      pedalRise: 1.2,
      pedalFall: 2.6,
      kickdownHold: 0.15,
      kickMemory: 8,
      manualHold: 9,
      holdAtLimiter: true,
      coastUpshift: false,
      holdInCorners: true,
    },
    steering: { gripShare: 1.06, rateIn: 8, rateOut: 10, calmSpeed: 160, weight: 0.04, assistGain: 0.45, assistMax: 0.17 },
    traction: { slipTarget: 0.2, ceiling: 1.3, cutRate: 4, recoverRate: 1.2, floor: 0.1 },
    // Track leaves the car to the driver until the tail is well out, then only catches it
    stability: { enabled: true, yawDeadband: 10, slipLimit: 2.6, yawGain: 0, slipGain: 14, torqueFloor: 0.2 },
    absRelease: 1.6,
    exhaust: 0.9,
  },
} satisfies Record<DriveModeId, DriveMode>);

export const DRIVE_MODE_ORDER: readonly DriveModeId[] = ['comfort', 'sport', 'track'];
export const DEFAULT_DRIVE_MODE: DriveModeId = 'comfort';

export function nextDriveMode(id: DriveModeId): DriveModeId {
  const i = DRIVE_MODE_ORDER.indexOf(id);
  return DRIVE_MODE_ORDER[(i + 1) % DRIVE_MODE_ORDER.length] ?? DEFAULT_DRIVE_MODE;
}

/** Looks a mode up by id or by display name, case-insensitively. */
export function findDriveMode(idOrName: string): DriveMode | null {
  const key = idOrName.trim().toLowerCase();
  return (DRIVE_MODES as Record<string, DriveMode>)[key] ?? null;
}
