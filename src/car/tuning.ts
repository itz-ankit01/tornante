/**
 * Tunables shared by every car: tyre and surface behaviour, default chassis set-up for specs that
 * do not give their own, assistance systems and the autopilot. Per-car numbers come from the
 * car's spec (spec.ts) and are combined with these in setup.ts.
 *
 * SI units; vehicle frame +X forward, +Y up, +Z right.
 */

export const GRAVITY = 9.81;

/** What a tyre is rolling on. The names match the sound engine's surfaces. */
export type SurfaceId = 'asphalt' | 'leaves';

export interface SurfaceTuning {
  readonly id: SurfaceId;
  /** friction relative to dry asphalt */
  readonly grip: number;
  /** how much more slip the surface needs to reach its peak grip (loose surfaces: more) */
  readonly peakScale: number;
  /** grip left when fully sliding, as a share of the peak */
  readonly slideRatio: number;
  /** rolling resistance coefficient at speed */
  readonly rolling: number;
  /**
   * Rolling resistance at a walking pace, and the speed (m/s) by which it has grown to `rolling`.
   * On rough ground most of the drag is the ground's unevenness (roots, hummocks, litter piling up
   * in front of the tyres), which grows with speed; at a crawl only the soil's own give is left.
   */
  readonly rollingCrawl: number;
  readonly rollingSpeed: number;
}

export const SURFACES: Readonly<Record<SurfaceId, SurfaceTuning>> = Object.freeze({
  asphalt: { id: 'asphalt', grip: 1, peakScale: 1, slideRatio: 0.84, rolling: 0.012, rollingCrawl: 0.012, rollingSpeed: 1 },
  // dry leaf litter over soil: about half the grip, a late and flat peak (it never snaps), and
  // enough drag to cost speed; at a crawl it lets the car climb what a car climbs on dirt (about
  // 35 % forwards, 25 % in reverse for the M4), where the full drag would stop it at 25 % / 20 %
  leaves: { id: 'leaves', grip: 0.56, peakScale: 1.6, slideRatio: 0.94, rolling: 0.11, rollingCrawl: 0.035, rollingSpeed: 12 },
});

/**
 * The weather on the road: the share of its dry grip the asphalt keeps (1 dry). One factor for the
 * whole drive, set from the scene before the car is made (main.ts: the rain's wet road); leaf litter
 * is not changed. Read by vehicle.ts each step.
 */
export const ROAD_WEATHER: { asphaltGrip: number } = { asphaltGrip: 1 };

/** Wet asphalt keeps about three quarters of its dry grip when soaked (tyre-test figures 0.7-0.8). */
export function wetAsphaltGrip(wetness: number): number {
  const w = Number.isFinite(wetness) ? Math.min(1, Math.max(0, wetness)) : 0;
  return 1 - 0.26 * w;
}

/** Sets ROAD_WEATHER.asphaltGrip (clamped to 0.3 … 1). */
export function setRoadGrip(factor: number): void {
  ROAD_WEATHER.asphaltGrip = Number.isFinite(factor) ? Math.min(1, Math.max(0.3, factor)) : 1;
}

/** Rolling resistance coefficient of a surface at a speed (m/s). */
export function rollingAt(surface: SurfaceTuning, speed: number): number {
  const t = Math.min(1, Math.abs(speed) / surface.rollingSpeed);
  return surface.rollingCrawl + (surface.rolling - surface.rollingCrawl) * t * t * (3 - 2 * t);
}

/**
 * Where the asphalt ends: grip blends from asphalt to leaf litter between these offsets from the
 * paved edge (negative = still on the tarmac, where the leaves gather).
 */
export const EDGE_BLEND = { from: -0.35, to: 0.3 } as const;

export const TYRE = {
  /** slip ratio and slip angle (rad) of peak grip on asphalt */
  peakSlipRatio: 0.1,
  peakSlipAngle: 0.135,
  /** slope of the normalised force curve at zero slip (the peak is 1 at slip 1) */
  slope0: 1.8,
  /** how quickly grip falls from the peak to the sliding level, in units of peak slip */
  slideDecay: 2.5,
  /** lengthwise grip relative to sideways grip */
  longitudinalGain: 1.1,
  /** grip lost per unit of load above the static wheel load (and gained below it) */
  loadSensitivity: 0.12,
  /** speed floors: below them the tyre behaves as a friction contact instead of a slipping one */
  stiffSpeedFloor: 0.02,
  slipRatioSpeedFloor: 3,
  slipAngleSpeedFloor: 1.5,
  /** rotating inertia of a wheel and tyre per square metre of radius, kg */
  inertiaPerRadiusSq: 13,
} as const;

/** Default chassis set-up for a road car whose spec carries no physics hints. */
export const CHASSIS_DEFAULTS = {
  tyreGrip: 1.2,
  frontHz: 1.55,
  rearHz: 1.8,
  zetaBump: 0.4,
  zetaRebound: 0.7,
  antiRollFront: 0.95,
  antiRollRear: 0.45,
  /** wheel travel in bump from static ride height, m, and the progressive stop over its last part */
  bumpTravel: 0.085,
  bumpStopZone: 0.035,
  /** the collision body starts this far above the true ground clearance so kerbs and swales do not scrape */
  colliderClearance: 0.07,
  /** rear tyres relative to the fronts: a little more grip and noticeably more cornering stiffness */
  rearGrip: 1.03,
  frontStiffness: 0.9,
  rearStiffness: 1.25,
  steerLockDeg: 33,
  steeringRatio: 13.5,
  ackermann: 0.55,
  efficiency: 0.9,
  shiftTime: 0.14,
  /** drag coefficient times the share of width × height that is frontal area */
  dragCoefficient: 0.33,
  frontalFill: 0.85,
  downforceArea: 0.12,
  aeroFrontShare: 0.45,
  airDensity: 1.225,
  /** service brakes: deceleration the hydraulics could give at full pedal with endless grip, in g */
  brakeAuthority: 1.45,
  /** seconds for the brake pressure to build */
  brakeRise: 0.07,
  /**
   * Limited-slip differential: locking torque per rad/s of speed difference (N m s), and its cap
   * as a share of the peak torque one wheel sees in first gear. Kept mild: a strong lock drags
   * the car sideways when one side is on leaves.
   */
  diffLock: 80,
  diffLockMaxShare: 0.08,
  awdFrontShare: 0.38,
} as const;

/** What a contact on the body may do to the car in one physics step (vehicle.ts, guardContacts). */
export interface ChassisContactTuning {
  readonly enabled: boolean;
  /** a contact cannot leave the car moving upward faster than this, m/s */
  readonly maxLift: number;
  /** nor rolling or pitching faster than this, rad/s (unless it already was) */
  readonly maxRoll: number;
  readonly maxPitch: number;
  /**
   * Nor yawing faster than its tyres could follow at this speed (`yawGripShare` × grip ÷ speed,
   * never less than `minYaw`, rad/s), unless it already was. A rigid point contact on a corner
   * of the body has a lever arm of two metres: a brush against a wall at 90 km/h would otherwise
   * set the car rotating at 2 rad/s, which no tyre can catch. A real body crumples and slides
   * along instead; the car is turned aside, not spun.
   */
  readonly yawGripShare: number;
  readonly minYaw: number;
}

export const CHASSIS_CONTACT: ChassisContactTuning = Object.freeze({
  enabled: true,
  maxLift: 1.0,
  // a hit low on the body (a rock's corner at floor height) would otherwise pitch the nose down
  // hard enough to lift the rear wheels off, and a car on two wheels cannot stop itself turning
  maxRoll: 0.6,
  maxPitch: 0.5,
  yawGripShare: 1.0,
  minYaw: 0.35,
});

export const ASSISTS = {
  /** anti-lock: slip ratio (as a multiple of peak slip) at which pressure is restored */
  absRestore: 0.7,
  /** pressure release rate, 1/s, and the least pressure left as a share of the pedal's */
  absReleaseRate: 18,
  absFloor: 0.03,
  /** after a release the pressure jumps back to this share of the level that locked the wheel… */
  absLearnedShare: 0.9,
  absFastReapplyRate: 14,
  /** …and then creeps up at this rate, 1/s, until the wheel slips again */
  absSlowReapplyRate: 1.4,
  /** anti-lock is idle below this speed, m/s (the wheels are allowed to lock to a stop) */
  absMinSpeed: 2.2,
  /**
   * Braking with one side on a slippery surface: the front wheel with grip may carry at most this
   * much more pressure than the other (the rear wheels always share the lower pressure), so the
   * car does not swerve toward the grippy side.
   */
  absFrontSplit: 0.22,
  /** seconds the "active" lamp stays on after the last intervention */
  lampHold: 0.25,
  /** stability control is idle below this speed, m/s */
  escMinSpeed: 7,
  /**
   * Traction control at a crawl with one driven wheel light (vehicle.ts, step 9): it follows the
   * wheel that grips below `tractionCrawlFrom` m/s, and the one that slips most from
   * `tractionCrawlTo` (as always on the move)...
   */
  tractionCrawlFrom: 4,
  tractionCrawlTo: 10,
  /**
   * ...once one wheel of the axle can carry this much less than the other (1 − its capacity ÷ the
   * other's): not at all at `tractionUnevenFrom`, fully at `tractionUnevenTo`. Cornering at a crawl
   * on the flat leaves the inside wheel about 30 % lighter.
   */
  tractionUnevenFrom: 0.35,
  tractionUnevenTo: 0.75,
  /** time a car takes to answer its steering, seconds (the lag of the stability reference) */
  escResponseTime: 0.2,
} as const;

export const DRIVELINE = {
  /** hold: below this speed with the brake on, the car is held until the throttle is pressed */
  holdSpeed: 0.3,
  /** brake pedal held at rest for this long selects reverse; throttle held at rest selects drive */
  reverseDelay: 0.3,
  forwardDelay: 0.08,
  /** "at rest" for selecting reverse: slower than this, m/s */
  reverseSpeed: 0.2,
  /** reverse is limited to this speed, m/s */
  maxReverseSpeed: 8,
  /** idle creep: clutch torque at rest as a share of peak engine torque */
  creepTorqueShare: 0.05,
  /** inertia of the gearbox input side, which turns with the wheels even while the converter slips, kg m² */
  inputInertia: 0.035,
  /** the top-speed limiter fades torque over this band below the limit, m/s */
  limiterBand: 1.2,
  /** rev limiter: fuel returns this far below the redline, rpm share of the redline */
  limiterHysteresis: 0.02,
  /** how fast a free-revving engine gains and loses revs, rpm/s per rpm of rev range */
  revUpRate: 1.4,
  revDownRate: 1.1,
} as const;

export const AUTOPILOT = {
  cruiseSpeed: 70 / 3.6,
  maxLatAccel: 3,
  comfortDecel: 2.2,
  /** deceleration assumed when deciding how much speed is worth building before a bend, m/s² */
  planDecel: 1.3,
  /** hardest braking it will ask for, m/s² (a surprise, not a plan) */
  maxDecel: 4.5,
  lookaheadBase: 6,
  lookaheadGain: 0.8,
  /** the aim point reaches at most this share of the tightest radius ahead (rad of arc) */
  lookaheadArc: 0.3,
  /**
   * Cross-track trim on top of pure pursuit (rad per m, scaled by 1 / (v + 4)). Kept small: pure
   * pursuit already steers on the lane error, and more gain here only makes the car weave.
   */
  crossTrackGain: 0.3,
  /** most throttle the autopilot uses when following the lane and when rejoining it */
  maxThrottle: 0.55,
  rejoinThrottle: 0.3,
  /** it eases the pedal when the car gains speed faster than this, m/s² */
  comfortAccel: 2.4,
  /** R5: steering beyond this disengages */
  steerDeadzone: 0.15,
  brakeDeadzone: 0.05,
  speedKp: 0.28,
  speedKi: 0.07,
  throttleRate: 1.2,
  throttleReleaseRate: 2.5,
  brakeRate: 1.6,
  /** seconds between coming off the brake and going back on the throttle */
  pedalPause: 0.35,
  /** braking for what is right under the nose counts at least this many seconds of travel as room */
  brakeReach: 0.6,
  /** steering slew of the autopilot's own command, 1/s */
  steerRate: 2.4,
  /** rejoining: the approach to the lane is never steeper than this, rad */
  rejoinAngle: 0.3,
  /** rejoining: speed while well away from the lane, m/s */
  rejoinSpeed: 9,
  /** beyond this heading error (rad) the car is facing the wrong way and turns round */
  wrongWayAngle: 1.9,
  /** the turn-round ends once the heading error is below this, rad */
  alignedAngle: 0.95,
  /** speeds of the turn-round, m/s */
  turnSpeed: 2.6,
  reverseSpeed: 2.0,
  /** the nose and tail may reach this far beyond the paved edge while turning round, m */
  turnMargin: 1.1,
  /**
   * Blocked: asking the car to move and it has gone slower than `blockedSpeed` (m/s) for
   * `blockedTime` seconds (nose or tail against a rail, a rock, a tree). It then backs off and
   * turns like a driver; a leg of a turn that is blocked for `legBlockedTime` gives way to the next.
   */
  blockedSpeed: 0.3,
  blockedTime: 1.0,
  legBlockedTime: 0.8,
  /** backing off something in the way, it reverses this far (m) unless the verge or another obstacle comes first */
  backOffDistance: 4,
  /**
   * It reports itself stuck (`telemetry().stuck`, so the game can put the car back on the road)
   * after more than `maxRecoveries` blocked starts without getting going in its lane again, or
   * `stuckTime` seconds without following its lane at speed (a long three-point turn takes ~30 s).
   */
  maxRecoveries: 4,
  stuckTime: 45,
  /** will not engage (and goes passive) with fewer wheels than this on the ground */
  minWheelsDown: 2,
  /** chassis up·world up below this counts as on its side or roof */
  minUpright: 0.35,
} as const;
