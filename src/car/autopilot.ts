/**
 * Road-following autopilot (spec: Car -> Autopilot, review decision R5).
 *
 * - Following: pure pursuit from the rear axle to a point on the right-hand lane centre
 *   (lookahead 6 + 0.8 v metres) plus a small cross-track correction. Speed is the cruise speed
 *   (70 km/h) limited by the curvature ahead so sideways acceleration stays near 3 m/s², reached
 *   with a comfortable braking profile. Pedals come from a rate-limited PI controller.
 * - Rejoining: engaged away from the lane (on the verge, in the other lane) it slows down and
 *   lengthens its aim so the approach is never steeper than a set angle.
 * - Turning round: engaged facing the wrong way it makes a three-point turn within the road and
 *   its verges, then follows the lane.
 * - It will not engage while the car is in the air or on its side or roof, and it lets go of the
 *   controls if that happens while engaged.
 *
 * R5 is unchanged: steering or braking by the player disengages it (see `takeoverRequested`).
 *
 * compute() assumes it is called once per physics step (PHYSICS_DT).
 */
import type { Autopilot, Controls, RoadPath, Vec3, VehicleState } from '../app/types';
import { PHYSICS_DT } from '../app/types';
import { gripAcceleration } from './assists';
import { DEFAULT_SETUP } from './config';
import { type AutopilotVehicle, linkedVehicle } from './link';
import { add, approach, clamp, cross, dot, normalize, rotate, scale, smoothstep, sub } from './math';
import { DRIVE_MODES } from './modes';
import { ASSIST_MIN_SPEED, bodySlip, counterSteer, steerLimit } from './steering';
import { AUTOPILOT, CHASSIS_DEFAULTS, GRAVITY } from './tuning';

export type AutopilotPhase = 'follow' | 'rejoin' | 'turn-forward' | 'turn-reverse' | 'passive';

export interface AutopilotTelemetry {
  /** arc length of the closest road point */
  distance: number;
  /** signed metres from the right-lane centre (+ = right of it) */
  laneError: number;
  /** heading relative to the road direction, rad (+ = pointing left of it, ±π = backwards) */
  headingError: number;
  targetSpeed: number;
  lookahead: number;
  phase: AutopilotPhase;
  /**
   * True once the autopilot has given up getting the car going by itself (blocked again and again,
   * or a long time without following its lane): the game should put the car back on the road.
   * Clears when it is following its lane at speed again, and on (re-)engaging.
   */
  stuck: boolean;
  /** times it has backed off something in the way since it last drove off in its lane */
  recoveries: number;
}

/**
 * Something in the autopilot's lane ahead of it (another car), as the traffic sees it: how much
 * road is left between the autopilot car's nose and the obstacle's tail, and how fast the obstacle
 * moves along the road in the autopilot's direction of travel (negative: coming towards it).
 */
export interface ObstacleAhead {
  /** metres from the nose to the obstacle, along the road */
  gap: number;
  /** m/s along the road in the car's direction of travel */
  speed: number;
}

/** Asked once per step while the autopilot follows its lane; `distance` is the car's road distance. */
export type ObstacleSource = (state: VehicleState, distance: number) => ObstacleAhead | null;

/** Following a slower car: standstill gap (m), time gap (s) and the braking rate it plans with (m/s²). */
const FOLLOW = { standstill: 6, timeGap: 1.6, decel: 2.0, oncomingLook: 2.5 } as const;

export interface AutopilotOptions {
  /** cruise speed, m/s (default 70 km/h) */
  cruiseSpeed?: number;
  /** override the lateral target (metres right of the centre line); default = half the half-width */
  laneOffset?: number;
  /** the vehicle being driven; by default the one created on this road */
  vehicle?: AutopilotVehicle;
  /** a slower car ahead in its lane (see `setObstacleSource`); none by default */
  obstacle?: ObstacleSource;
}

export type EngageRefusal = 'airborne' | 'overturned';

export interface EngageResult {
  readonly ok: boolean;
  readonly reason?: EngageRefusal;
}

const X: Vec3 = { x: 1, y: 0, z: 0 };
const Y: Vec3 = { x: 0, y: 1, z: 0 };
const Z: Vec3 = { x: 0, y: 0, z: 1 };

/** Deceleration at full brake pedal with grip to spare, m/s² (see CHASSIS_DEFAULTS.brakeAuthority). */
const BRAKE_DECEL = CHASSIS_DEFAULTS.brakeAuthority * GRAVITY;
/** What lifting off already gives at road speeds (drag, rolling and a little engine braking), m/s². */
const COAST_DECEL = 0.3;

/** R5: steering beyond the dead zone, or any braking (incl. handbrake), disengages. Throttle does not. */
export function takeoverRequested(player: Controls): boolean {
  return Math.abs(player.steer) > AUTOPILOT.steerDeadzone || player.brake > AUTOPILOT.brakeDeadzone || player.handbrake;
}

/** Whether an autopilot may take a car in this state: enough wheels on the ground and the right way up. */
export function canEngage(state: VehicleState): EngageResult {
  const up = rotate(state.quaternion, Y);
  if (up.y < AUTOPILOT.minUpright) return { ok: false, reason: 'overturned' };
  let down = 0;
  for (const w of state.wheels) if (w.inContact) down++;
  if (down < AUTOPILOT.minWheelsDown) return { ok: false, reason: 'airborne' };
  return { ok: true };
}

export class RoadAutopilot implements Autopilot {
  private active = false;
  private hint: number | undefined;
  private integral = 0;
  private throttle = 0;
  private brake = 0;
  private steer = 0;
  /** heading at the last step and the yaw rate measured from it, rad and rad/s (positive = left) */
  private lastYaw = 0;
  private yawRate = 0;
  /** smoothed rate of gaining speed, m/s², and the pedal ceiling it sets */
  private lastSpeed = 0;
  private gain = 0;
  private pedalCeiling: number = AUTOPILOT.rejoinThrottle;
  /** braking for something ahead */
  private slowing = false;
  /** seconds since the brake pedal was last on */
  private sinceBrake = 10;
  private phase: AutopilotPhase = 'follow';
  /** steering sign of the forward legs of a turn-round (+1 = left) */
  private turnSide: 1 | -1 = 1;
  private phaseTime = 0;
  /** seconds the car has been asked to move and has not (something in the way) */
  private blocked = 0;
  /** the same within the present leg of a turn */
  private legBlocked = 0;
  /** blocked starts since the car last drove off in its lane */
  private recoveries = 0;
  /** seconds since the car was last following its lane at speed */
  private sinceFollowing = 0;
  /** backing off something in the way: the first reverse leg runs before the lane follower may take over */
  private backingOff = false;
  /** metres covered in the present leg of a turn */
  private legTravel = 0;
  private readonly info: AutopilotTelemetry = { distance: 0, laneError: 0, headingError: 0, targetSpeed: 0, lookahead: 0, phase: 'follow', stuck: false, recoveries: 0 };
  readonly cruiseSpeed: number;
  /** why the last attempt to engage was refused, if it was */
  lastRefusal: EngageRefusal | null = null;
  private obstacle: ObstacleSource | null;
  /** the obstacle it last planned around (for telemetry and tests) */
  lastObstacle: ObstacleAhead | null = null;

  constructor(
    private readonly road: RoadPath,
    private readonly options: AutopilotOptions = {},
  ) {
    this.cruiseSpeed = options.cruiseSpeed ?? AUTOPILOT.cruiseSpeed;
    this.obstacle = options.obstacle ?? null;
  }

  /**
   * Where to ask about a slower car ahead in the lane (the traffic). With one set, the autopilot
   * keeps a time gap behind it, slows to its speed, and stops behind a stopped one; null removes it.
   */
  setObstacleSource(source: ObstacleSource | null): void {
    this.obstacle = source;
    this.lastObstacle = null;
  }

  private vehicle(): AutopilotVehicle | undefined {
    return this.options.vehicle ?? linkedVehicle(this.road);
  }

  get engaged(): boolean {
    return this.active;
  }

  /**
   * Setting this to true is refused (it stays false, see `lastRefusal`) while the car is in the
   * air or overturned. Use `tryEngage` to get the reason back directly.
   */
  set engaged(value: boolean) {
    if (!value) {
      this.active = false;
      return;
    }
    if (this.active) return;
    const vehicle = this.vehicle();
    this.tryEngage(vehicle ? vehicle.state() : undefined);
  }

  /** Engages unless the car is in the air or overturned. Without a state the check is made on the first step. */
  tryEngage(state?: VehicleState): EngageResult {
    if (this.active) return { ok: true };
    if (state) {
      const check = canEngage(state);
      if (!check.ok) {
        this.lastRefusal = check.reason ?? null;
        return check;
      }
    }
    this.lastRefusal = null;
    this.hint = undefined;
    this.integral = 0;
    this.throttle = 0;
    this.brake = 0;
    this.steer = 0;
    this.gain = 0;
    this.yawRate = 0;
    this.lastYaw = Number.NaN;
    this.lastSpeed = state ? state.speedMps : 0;
    this.pedalCeiling = AUTOPILOT.rejoinThrottle;
    this.slowing = false;
    this.sinceBrake = 10;
    this.phase = 'follow';
    this.phaseTime = 0;
    this.blocked = 0;
    this.legBlocked = 0;
    this.recoveries = 0;
    this.sinceFollowing = 0;
    this.backingOff = false;
    this.legTravel = 0;
    this.info.stuck = false;
    this.info.recoveries = 0;
    this.active = true;
    return { ok: true };
  }

  /** Keeps count of how long the car has gone without following its lane, and says when it is stuck. */
  private judge(speed: number, dt: number): void {
    if (this.phase === 'follow' && speed > 4) {
      this.sinceFollowing = 0;
      this.recoveries = 0;
    } else {
      this.sinceFollowing += dt;
    }
    this.info.recoveries = this.recoveries;
    this.info.stuck = this.recoveries > AUTOPILOT.maxRecoveries || this.sinceFollowing > AUTOPILOT.stuckTime;
  }

  /**
   * Something is in the way: back off it and turn like a driver. The reverse leg swings the nose
   * toward the road's direction (or, pointing along the road already, toward the roomier side),
   * the forward leg carries on the turn, and the lane follower takes over once the car points
   * near enough along the road.
   */
  private startRecovery(headingError: number, laneError: number): void {
    this.recoveries += 1;
    this.turnSide = Math.abs(headingError) > 0.2 ? (headingError > 0 ? -1 : 1) : laneError > 0 ? 1 : -1;
    this.phase = 'turn-reverse';
    this.phaseTime = 0;
    this.blocked = 0;
    this.legBlocked = 0;
    this.legTravel = 0;
    this.backingOff = true;
    this.integral = 0;
  }

  telemetry(): Readonly<AutopilotTelemetry> {
    return this.info;
  }

  shouldDisengage(player: Controls): boolean {
    return takeoverRequested(player);
  }

  private laneOffset(halfWidth: number): number {
    return this.options.laneOffset ?? halfWidth / 2;
  }

  compute(state: VehicleState): Controls {
    const dt = PHYSICS_DT;
    const road = this.road;
    const vehicle = this.vehicle();
    const setup = vehicle?.setup ?? DEFAULT_SETUP;
    const q = state.quaternion;
    const fwd = rotate(q, X);
    const right = rotate(q, Z);
    const speed = state.speedMps;
    const v = Math.max(0, speed);

    const near = road.closest(state.position, this.hint);
    this.hint = near.distance;
    const here = road.sample(near.distance);
    const hereRight = normalize(cross(here.tangent, here.up));
    const laneError = near.lateral - this.laneOffset(here.halfWidth);
    // heading relative to the road: + = pointing left of it
    const headingError = Math.atan2(-dot(fwd, hereRight), dot(fwd, here.tangent));
    this.info.distance = near.distance;
    this.info.laneError = laneError;
    this.info.headingError = headingError;

    // --- in the air or overturned: hands off until the car is on its wheels again -----------------
    if (!canEngage(state).ok) {
      this.phase = 'passive';
      this.info.phase = 'passive';
      this.info.targetSpeed = 0;
      this.throttle = approach(this.throttle, 0, AUTOPILOT.throttleReleaseRate * dt);
      this.brake = approach(this.brake, 0, AUTOPILOT.brakeRate * dt);
      this.steer = approach(this.steer, 0, AUTOPILOT.steerRate * dt);
      this.integral = 0;
      this.blocked = 0;
      this.judge(speed, dt);
      return { throttle: this.throttle, brake: this.brake, steer: this.steer, handbrake: false };
    }
    if (this.phase === 'passive') this.phase = 'follow';

    // --- something in the way: back off and turn ------------------------------------------------
    const turning = this.phase === 'turn-forward' || this.phase === 'turn-reverse';
    if (!turning && this.blocked > AUTOPILOT.blockedTime) this.startRecovery(headingError, laneError);

    // --- facing the wrong way: three-point turn ---------------------------------------------------
    if (!turning && this.phase !== 'turn-reverse' && Math.abs(headingError) > AUTOPILOT.wrongWayAngle) {
      // turn the short way round, unless the car points almost straight back: then towards the roomier side
      let side: 1 | -1 = headingError > 0 ? -1 : 1;
      if (Math.abs(headingError) > 2.6) {
        const leftPointsRight = -dot(right, hereRight) >= 0 ? 1 : -1; // which road side the car's left faces
        const edge = here.halfWidth + AUTOPILOT.turnMargin;
        const roomLeft = edge - leftPointsRight * near.lateral;
        const roomRight = edge + leftPointsRight * near.lateral;
        side = roomLeft >= roomRight ? 1 : -1;
      }
      this.turnSide = side;
      this.phase = 'turn-forward';
      this.phaseTime = 0;
      this.integral = 0;
    }
    if (this.phase === 'turn-forward' || this.phase === 'turn-reverse') {
      return this.turnRound(state, setup, fwd, hereRight, here.halfWidth, headingError, speed);
    }

    // --- steering: pure pursuit from the rear axle ------------------------------------------------
    const away = Math.abs(laneError);
    // with hysteresis, so the phase does not flicker as the car arrives
    const wasRejoining = this.phase === 'rejoin';
    const rejoining = wasRejoining ? away > 0.5 || Math.abs(headingError) > 0.2 : away > 1.2 || Math.abs(headingError) > 0.45;
    this.phase = rejoining ? 'rejoin' : 'follow';
    // far from the lane the aim point moves out, so the approach is never steeper than rejoinAngle
    // In a hairpin the aim point must not reach round the bend: a long chord across a tight arc
    // would pull the car to the inside. The reach is kept to a share of the tightest radius within it.
    let reach = AUTOPILOT.lookaheadBase + AUTOPILOT.lookaheadGain * v;
    let bend = 0;
    for (let ds = 0; ds <= reach; ds += 3) bend = Math.max(bend, Math.abs(road.sample(near.distance + ds).curvature));
    if (bend > 1e-4) reach = Math.min(reach, Math.max(AUTOPILOT.lookaheadBase, AUTOPILOT.lookaheadArc / bend));
    const lookahead = Math.max(reach, away / Math.tan(AUTOPILOT.rejoinAngle));
    const ahead = road.sample(near.distance + lookahead);
    const aheadRight = normalize(cross(ahead.tangent, ahead.up));
    const target = add(ahead.position, scale(aheadRight, this.laneOffset(ahead.halfWidth)));
    const rearAxle = add(state.position, scale(fwd, setup.rear.x));
    const d = sub(target, rearAxle);
    // Pure pursuit steers the rear axle's path, and in a bend the tyres' slip angles turn the car
    // a little into the corner relative to that path. Aiming along the direction the rear axle is
    // actually travelling (instead of where the nose points) removes the lane error that would
    // otherwise build up in every long bend.
    const yaw = Math.atan2(-fwd.z, fwd.x);
    let turned = Number.isNaN(this.lastYaw) ? 0 : yaw - this.lastYaw;
    if (turned > Math.PI) turned -= 2 * Math.PI;
    else if (turned < -Math.PI) turned += 2 * Math.PI;
    this.lastYaw = yaw;
    this.yawRate += (clamp(turned / dt, -2, 2) - this.yawRate) * (1 - Math.exp(-dt / 0.1));
    const rearSideways = dot(state.linearVelocity, right) + this.yawRate * (setup.com.x - setup.rear.x);
    const course = clamp(Math.atan2(rearSideways, Math.max(v, 1)), -0.15, 0.15) * smoothstep(3, 8, v);
    const cc = Math.cos(course);
    const sc = Math.sin(course);
    const xf = dot(d, fwd) * cc + dot(d, right) * sc;
    const yr = dot(d, right) * cc - dot(d, fwd) * sc;
    const tightest = Math.tan(setup.steering.maxAngle) / setup.wheelbase;
    let curvature: number;
    if (xf > 0.5) {
      curvature = (-2 * yr) / Math.max(xf * xf + yr * yr, 1);
    } else {
      curvature = yr <= 0 ? tightest : -tightest; // target behind: turn toward it as tightly as allowed
    }
    // cross-track correction (small, speed-scaled) on top of pure pursuit
    const correction = Math.atan((AUTOPILOT.crossTrackGain * clamp(laneError, -1.5, 1.5)) / (v + 4));
    // the car understeers a little more with speed: steer that much more than geometry says
    const vc = setup.characteristicSpeed;
    let delta = Math.atan(setup.wheelbase * curvature) * (1 + (v * v) / (vc * vc)) + correction;

    // the vehicle maps normalised steering to a road-wheel angle that depends on speed and drive
    // mode, and adds a counter-steer assist: read both from it so the path is exact in any mode
    let lock: number;
    let assist = 0;
    if (vehicle) {
      const t = vehicle.telemetry();
      lock = t.steerLock;
      assist = t.steerAssist;
    } else {
      const tuning = DRIVE_MODES.comfort.steering;
      const down = 0.5 * setup.aero.rho * setup.aero.clA * v * v;
      lock = steerLimit(v, setup.wheelbase, setup.steering.maxAngle, tuning.gripShare * gripAcceleration(setup.gripY, setup.mass, down), setup.characteristicSpeed);
      if (v > ASSIST_MIN_SPEED) assist = counterSteer(bodySlip(speed, dot(state.linearVelocity, right)), tuning.assistGain, tuning.assistMax);
    }
    delta -= assist;
    const steerWanted = clamp(delta / Math.max(lock, 1e-3), -1, 1);
    // following needs no extra filter; a rejoin starts from wherever the wheel was
    this.steer = rejoining ? approach(this.steer, steerWanted, AUTOPILOT.steerRate * dt) : steerWanted;

    // --- speed planning: curvature-limited, with a braking envelope -------------------------------
    // vTarget is the speed to hold or build; `need` is the deceleration it takes to be down to
    // the speed of everything ahead (a bend, the end of the road) by the time the car gets there.
    let vTarget = this.cruiseSpeed;
    let need = 0;
    const horizon = (v * v) / (2 * AUTOPILOT.comfortDecel) + 45;
    for (let ds = 0; ds <= horizon; ds += 4) {
      const k = this.laneCurvature(near.distance + ds);
      if (k < 1e-4) continue;
      const vCurve = Math.sqrt(AUTOPILOT.maxLatAccel / k);
      const room = Math.max(0, ds - 6);
      // The speed worth building towards a bend is planned with a gentler rate than the brakes
      // would use: the car stops gaining speed early and rolls up to the bend, instead of
      // accelerating until the last moment and then braking.
      const vAllowed = Math.sqrt(vCurve * vCurve + 2 * AUTOPILOT.planDecel * room);
      if (vAllowed < vTarget) vTarget = vAllowed;
      // What it takes to be down to this speed by there. For what is right under the nose the
      // distance counted is at least what the car covers in a moment, so being a touch over the
      // speed of the bend it is already in is a matter for the throttle, not a dab of brake.
      if (v > vCurve) need = Math.max(need, (v * v - vCurve * vCurve) / (2 * Math.max(room, AUTOPILOT.brakeReach * v, 4)));
    }
    if (xf <= 0.5) vTarget = Math.min(vTarget, 4);
    if (rejoining) {
      // gently back to the lane: slow, and never faster than the arc being steered allows
      const arc = Math.abs(curvature);
      const vArc = arc > 1e-4 ? Math.sqrt(AUTOPILOT.maxLatAccel / arc) : Infinity;
      vTarget = Math.min(vTarget, Math.max(4, Math.min(AUTOPILOT.rejoinSpeed, vArc)));
    }
    // a slower car ahead in the lane: no faster than it can still be followed at the time gap,
    // and the braking it takes to be down to its speed short of the standstill gap
    const obstacle = this.obstacle?.(state, near.distance) ?? null;
    this.lastObstacle = obstacle;
    if (obstacle !== null) {
      const lead = Math.max(0, obstacle.speed);
      // something coming towards the car closes the gap by its own speed as well
      const gap = obstacle.gap - Math.max(0, -obstacle.speed) * FOLLOW.oncomingLook;
      const room = gap - FOLLOW.standstill;
      const vFollow = Math.sqrt(lead * lead + 2 * FOLLOW.decel * Math.max(0, room - v * FOLLOW.timeGap));
      vTarget = Math.min(vTarget, room <= 0 ? 0 : vFollow);
      if (v > lead) need = Math.max(need, (v * v - lead * lead) / (2 * Math.max(room, 0.5)));
    }
    if (!road.closed) {
      // open road: come to a gentle stop ~10 m before its end
      const remaining = road.length - near.distance - 10;
      vTarget = Math.min(vTarget, Math.sqrt(2 * AUTOPILOT.comfortDecel * Math.max(0, remaining)));
      need = Math.max(need, (v * v) / (2 * Math.max(remaining, 0.5)));
    }

    // --- smooth longitudinal control: lift off before braking, release brakes before throttle ----
    const err = vTarget - v;
    let thr = 0;
    let brk = 0;
    // A passenger's idea of brisk: the pedal's ceiling falls while the car gains speed faster
    // than that and creeps back up otherwise, so a powerful car pulls away as gently as a mild one.
    const gaining = (speed - this.lastSpeed) / dt;
    this.lastSpeed = speed;
    this.gain += (gaining - this.gain) * (1 - Math.exp(-dt / 0.2));
    const ceiling = rejoining ? AUTOPILOT.rejoinThrottle : AUTOPILOT.maxThrottle;
    this.pedalCeiling = clamp(this.pedalCeiling + (this.gain > AUTOPILOT.comfortAccel ? -2 : 0.35) * dt, 0.06, ceiling);
    // Brake by the deceleration that is needed, not by how far the speed is over: the car then
    // slows at one steady, comfortable rate and arrives at the bend (or the stop) on speed.
    // It starts once most of the comfortable rate is needed and keeps on until little is.
    const wasSlowing = this.slowing;
    this.slowing = need > AUTOPILOT.comfortDecel * (this.slowing ? 0.35 : 0.8);
    // a new braking phase starts from a clean sheet: what the throttle had learned about holding
    // the old speed would only push the car back over the new one afterwards
    if (this.slowing && !wasSlowing) this.integral = 0;
    let decel = this.slowing ? need : 0;
    // well over the target for any other reason (the target fell: a rejoin, a new limit)
    if (err < -0.6) decel = Math.max(decel, 0.9 * (-err - 0.6));
    if (decel > 0) {
      this.integral *= 0.995;
      // the brakes give about BRAKE_DECEL m/s² at full pedal; coasting already gives a little
      brk = clamp((Math.min(decel, AUTOPILOT.maxDecel) - COAST_DECEL) / BRAKE_DECEL, 0, 0.7);
    } else if (err > -0.6) {
      const most = this.pedalCeiling;
      // the integral only winds while the pedal has room, so a long pull does not overshoot the cruise speed
      const wanted = AUTOPILOT.speedKp * err + AUTOPILOT.speedKi * this.integral;
      if (wanted < most || err < 0) this.integral = clamp(this.integral + err * dt, -4, 25);
      thr = clamp(wanted, 0, most);
    }
    // Coming to a halt (the end of an open road): an automatic creeps at idle, so the brake stays
    // on until the car has stopped, then comes off at once. The car's auto-hold keeps it there,
    // and a brake held at rest would select reverse.
    const stopping = vTarget < 0.3;
    if (stopping && v > 0.15 && v < 2.5) brk = Math.max(brk, 0.2);
    // rolling backwards (after a turn-round or on a slope): the throttle stops the car and selects drive
    if (speed < -0.3) {
      thr = Math.max(thr, 0.3);
      brk = 0;
    }
    // one pedal at a time, with a chauffeur's pause between coming off the brake and going back
    // on the throttle (rolling backwards excepted: there the throttle is what stops the car)
    this.sinceBrake = this.brake > 0.005 ? 0 : this.sinceBrake + dt;
    const paused = this.sinceBrake < AUTOPILOT.pedalPause && speed >= -0.3;
    const thrTarget = this.brake > 0.005 || paused ? 0 : thr;
    // the pedal goes down more slowly the harder the car is already pulling, so a powerful car in
    // a low gear builds up to the comfortable rate instead of shooting past it
    const building = clamp(1 - this.gain / AUTOPILOT.comfortAccel, 0.05, 1);
    const thrRate = thrTarget > this.throttle ? AUTOPILOT.throttleRate * building : AUTOPILOT.throttleReleaseRate;
    this.throttle = approach(this.throttle, thrTarget, thrRate * dt);
    const brkTarget = this.throttle > 0.005 ? 0 : brk;
    this.brake = approach(this.brake, brkTarget, AUTOPILOT.brakeRate * dt);
    if (stopping && v <= 0.15) {
      this.brake = 0;
      this.throttle = 0;
      this.integral = 0;
    }

    this.info.targetSpeed = vTarget;
    this.info.lookahead = lookahead;
    this.info.phase = this.phase;

    // asking the car to go and it goes nowhere: something is in the way (see startRecovery)
    const asking = this.throttle > 0.1 && speed > -AUTOPILOT.blockedSpeed;
    if (asking && Math.abs(speed) < AUTOPILOT.blockedSpeed) this.blocked += dt;
    else this.blocked = 0;
    this.judge(speed, dt);

    return { throttle: this.throttle, brake: this.brake, steer: this.steer, handbrake: false };
  }

  /**
   * Three-point turn. Forward legs steer one way at full lock, reverse legs the other, so the
   * heading keeps turning the same way; a leg ends when the nose (or tail) reaches the verge.
   */
  private turnRound(state: VehicleState, setup: typeof DEFAULT_SETUP, fwd: Vec3, roadRight: Vec3, halfWidth: number, headingError: number, speed: number): Controls {
    const dt = PHYSICS_DT;
    this.phaseTime += dt;
    this.legTravel += Math.abs(speed) * dt;
    if (!this.backingOff && Math.abs(headingError) < AUTOPILOT.alignedAngle) {
      // near enough: the lane follower takes it from here
      this.phase = 'rejoin';
      this.integral = 0;
      this.info.phase = 'rejoin';
      this.legBlocked = 0;
      this.throttle = approach(this.throttle, 0, AUTOPILOT.throttleReleaseRate * dt);
      this.brake = approach(this.brake, 0, AUTOPILOT.brakeRate * dt);
      this.judge(speed, dt);
      return { throttle: this.throttle, brake: this.brake, steer: this.steer, handbrake: false };
    }
    const edge = halfWidth + AUTOPILOT.turnMargin;
    const here = this.road.closest(state.position, this.hint);
    const sideways = dot(fwd, roadRight); // how much driving forward moves the car to the road's right
    const forward = this.phase === 'turn-forward';
    const reach = forward ? setup.front.x + setup.spec.frontOverhangM : -(Math.abs(setup.rear.x) + setup.spec.rearOverhangM);
    const tip = here.lateral + sideways * reach;
    const outward = (forward ? sideways : -sideways) * Math.sign(tip);
    const atVerge = Math.abs(tip) > edge && outward > 0.1;
    // a leg that cannot go on (nose or tail against something) gives way to the next one
    const legBlocked = this.legBlocked > AUTOPILOT.legBlockedTime && this.phaseTime > 1.2;
    // backing off something in the way: far enough once clear of it
    const backedOff = this.backingOff && !forward && this.legTravel > AUTOPILOT.backOffDistance;
    if ((atVerge && this.phaseTime > 0.4) || this.phaseTime > 9 || legBlocked || backedOff) {
      if (legBlocked) this.recoveries += 1;
      if (!forward) this.backingOff = false;
      this.phase = forward ? 'turn-reverse' : 'turn-forward';
      this.phaseTime = 0;
      this.legBlocked = 0;
      this.legTravel = 0;
    }

    let thr = 0;
    let brk = 0;
    let steerWanted: number;
    if (this.phase === 'turn-forward') {
      steerWanted = this.turnSide;
      // the throttle also stops a car that is still rolling backwards and selects drive
      if (speed < -0.25) thr = 0.4;
      else thr = clamp(0.35 * (AUTOPILOT.turnSpeed - speed), 0, 0.45);
      if (speed > AUTOPILOT.turnSpeed + 1.2) brk = 0.3;
    } else {
      steerWanted = -this.turnSide;
      // the brake stops the car, then (held at rest) selects reverse and backs it up
      if (speed > 0.25) brk = 0.45;
      else brk = clamp(0.3 * (speed + AUTOPILOT.reverseSpeed), 0, 0.4);
      if (speed < -(AUTOPILOT.reverseSpeed + 1.2)) thr = 0.3;
    }
    // swing the wheel across while the car is nearly stopped between legs
    this.steer = approach(this.steer, steerWanted, AUTOPILOT.steerRate * 1.5 * dt);
    this.throttle = approach(this.throttle, brk > 0 ? 0 : thr, AUTOPILOT.throttleReleaseRate * dt);
    this.brake = approach(this.brake, thr > 0 ? 0 : brk, AUTOPILOT.throttleReleaseRate * dt);
    this.info.phase = this.phase;
    this.info.targetSpeed = this.phase === 'turn-forward' ? AUTOPILOT.turnSpeed : -AUTOPILOT.reverseSpeed;
    // asking the car to move (forward on the throttle, backward on the brake held at rest) and it does not
    const askingLeg = this.phase === 'turn-forward' ? this.throttle > 0.05 && speed > -0.25 : this.brake > 0.05 && speed <= 0.25;
    if (askingLeg && Math.abs(speed) < AUTOPILOT.blockedSpeed) this.legBlocked += dt;
    else if (Math.abs(speed) > 2 * AUTOPILOT.blockedSpeed) this.legBlocked = 0;
    this.judge(speed, dt);
    return { throttle: this.throttle, brake: this.brake, steer: this.steer, handbrake: false };
  }

  /**
   * |curvature| of the right-lane path near `distance`: midway between the mean and the tightest
   * of a short window, which rejects noise without smoothing a real bend's apex away.
   */
  private laneCurvature(distance: number): number {
    let sum = 0;
    let tightest = 0;
    for (const o of [-4, 0, 4]) {
      const s = this.road.sample(distance + o);
      const k = Math.abs(s.curvature);
      if (k < 1e-6) continue;
      // right lane is on the outside of left turns and the inside of right turns
      const r = 1 / k + (s.curvature > 0 ? 1 : -1) * this.laneOffset(s.halfWidth);
      const lane = 1 / Math.max(r, 3);
      sum += lane;
      if (lane > tightest) tightest = lane;
    }
    return 0.5 * (sum / 3 + tightest);
  }
}

export function createAutopilot(road: RoadPath, options?: AutopilotOptions): RoadAutopilot {
  return new RoadAutopilot(road, options);
}
