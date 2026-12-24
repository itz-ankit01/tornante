/**
 * Engine, torque converter and gearbox for one car: pedals and wheel speed in, wheel torque out.
 *
 * - The pedal goes through the drive mode's map and a short lag (turbo and intake response).
 * - Below idle speed the converter slips: the engine holds its launch revs and the car creeps
 *   with no pedal, as an automatic does. Once the wheels catch up the drive locks and the engine
 *   turns with them (and its inertia is felt at the wheels).
 * - Closed throttle gives engine braking; the redline has a fuel-cut limiter; the top speed has a
 *   soft limiter.
 * - Brake held at rest selects reverse (the keyboard's S key brakes, then backs up); throttle
 *   selects drive again. With no pedal at rest the car is held (auto-hold), so it only creeps
 *   after it has been set in motion.
 *
 * Pure logic, no physics engine: unit tests drive it with numbers.
 */
import { RAD_TO_RPM, netEngineTorque, torqueAt } from './engine';
import { Gearbox } from './gearbox';
import { approach, clamp } from './math';
import type { DriveMode } from './modes';
import type { CarSetup } from './setup';
import type { TorqueCurve } from './spec';
import { DRIVELINE } from './tuning';

export { torqueAt } from './engine';

/** Engine torque (Nm) at `rpm`, linear between curve points, 0 past the limiter. */
export function engineTorque(rpm: number, curve: TorqueCurve): number {
  return torqueAt(curve, rpm);
}

/** Engine rpm for a road speed in a given overall ratio (no slip). */
export function rpmFor(speedMps: number, ratio: number, wheelRadius: number): number {
  return (Math.abs(speedMps) / wheelRadius) * ratio * RAD_TO_RPM;
}

export interface DrivetrainInput {
  /** pedals, 0..1 */
  readonly throttle: number;
  readonly brake: number;
  /** mean angular speed of the driven wheels, rad/s (forward rolling is positive) */
  readonly wheelSpeed: number;
  /** signed speed of the car along its forward axis, m/s */
  readonly speed: number;
  /** longitudinal and sideways acceleration, m/s² (smoothed; used by the shift logic) */
  readonly accel?: number;
  readonly lateralAccel?: number;
  /** share of engine torque the traction and stability systems allow, 0..1 */
  readonly torqueLimit?: number;
  /**
   * The brake key (Space) is held: full pressure on all four wheels through the anti-lock, and the
   * car is held where it stops. It never selects reverse, unlike the brake pedal held at rest.
   */
  readonly handbrake?: boolean;
  readonly dt: number;
}

export interface DrivetrainOutput {
  /**
   * Total torque on the driven wheels, N m. Positive pushes the car forward; engine braking is
   * negative while rolling forward. In reverse the signs flip.
   */
  wheelTorque: number;
  /** engine and gearbox inertia seen at the driven wheels in total, kg m² (the gearbox alone while the converter slips) */
  wheelInertia: number;
  /** service-brake request, 0..1 (in reverse the throttle pedal brakes) */
  brake: number;
  /** the car is being held at rest */
  hold: boolean;
  /** -1 reverse, 1..n forward */
  gear: number;
  rpm: number;
  /** pedal position in the direction of travel, 0..1 */
  throttle: number;
  /** engine torque being delivered as a share of what is available at these revs, 0..1 */
  load: number;
  reversing: boolean;
  shifting: boolean;
  /** +1 / -1 on the step a gear change starts */
  shift: -1 | 0 | 1;
  /** the fuel cut is acting */
  limiter: boolean;
  /** the gearbox is in its temporary manual mode */
  manual: boolean;
  /** 0..1 brake-light level */
  brakeLight: number;
}

export class Drivetrain {
  readonly gearbox: Gearbox;
  /** -1 reverse, +1 forward */
  private direction: -1 | 1 = 1;
  rpm: number;
  private demand = 0;
  private locked = false;
  private fuelCut = false;
  private hold = true;
  private reverseHold = 0;
  private forwardHold = 0;
  private lastForce = 0;
  private readonly out: DrivetrainOutput;

  constructor(
    private readonly setup: CarSetup,
    private mode: DriveMode,
  ) {
    this.gearbox = new Gearbox(setup, mode);
    this.rpm = setup.engine.idleRpm;
    this.out = {
      wheelTorque: 0,
      wheelInertia: 0,
      brake: 0,
      hold: true,
      gear: 1,
      rpm: this.rpm,
      throttle: 0,
      load: 0,
      reversing: false,
      shifting: false,
      shift: 0,
      limiter: false,
      manual: false,
      brakeLight: 0,
    };
  }

  /** -1 reverse, 1..n forward */
  get gear(): number {
    return this.direction < 0 ? -1 : this.gearbox.gear;
  }

  setMode(mode: DriveMode): void {
    this.mode = mode;
    this.gearbox.setMode(mode);
  }

  reset(): void {
    this.direction = 1;
    this.gearbox.reset(1);
    this.rpm = this.setup.engine.idleRpm;
    this.demand = 0;
    this.locked = false;
    this.fuelCut = false;
    this.hold = true;
    this.reverseHold = 0;
    this.forwardHold = 0;
    this.lastForce = 0;
  }

  /** Manual gear request (+1 up, -1 down). False when refused (see `gearbox.lastRefusal`). */
  requestShift(direction: 1 | -1, wheelSpeed: number): boolean {
    if (this.direction < 0) return false;
    return this.gearbox.requestShift(direction, wheelSpeed);
  }

  update(input: DrivetrainInput): DrivetrainOutput {
    const { setup, mode } = this;
    const E = setup.engine;
    const { dt } = input;
    const thr = clamp(input.throttle, 0, 1);
    const brk = clamp(input.brake, 0, 1);
    const v = input.speed;
    const out = this.out;

    // --- direction: hold the brake at rest to reverse, the throttle to drive forward again -------
    if (this.direction > 0) {
      // only once the car has all but stopped: a light brake against the idle creep must not select reverse
      if (input.handbrake !== true && brk > 0.05 && thr < 0.05 && Math.abs(v) < DRIVELINE.reverseSpeed) {
        this.reverseHold += dt;
        if (this.reverseHold >= DRIVELINE.reverseDelay) {
          this.direction = -1;
          this.reverseHold = 0;
          this.locked = false;
          this.gearbox.reset(1);
        }
      } else {
        this.reverseHold = 0;
      }
    } else if (thr > 0.05 && v > -0.6) {
      this.forwardHold += dt;
      if (this.forwardHold >= DRIVELINE.forwardDelay) {
        this.direction = 1;
        this.forwardHold = 0;
        this.locked = false;
        this.gearbox.reset(1);
      }
    } else {
      this.forwardHold = 0;
    }
    const reversing = this.direction < 0;
    // the brake key (Space): full service brakes whichever way the car rolls, never reverse, no drive
    const stop = input.handbrake === true;
    const drivePedal = stop ? 0 : reversing ? brk : thr;
    const brakePedal = stop ? 1 : reversing ? thr : brk;

    // --- auto-hold -------------------------------------------------------------------------------
    if (drivePedal > 0.05) this.hold = false;
    else if (Math.abs(v) < DRIVELINE.holdSpeed && brakePedal > 0.05) this.hold = true;
    else if (Math.abs(v) < 0.06) this.hold = true;

    // --- pedal map and response lag --------------------------------------------------------------
    const target = Math.pow(drivePedal, mode.throttleExponent);
    const lag = target > this.demand ? mode.throttleLag : mode.throttleLag * 0.45;
    this.demand += (target - this.demand) * (1 - Math.exp(-dt / Math.max(lag, 1e-3)));
    if (Math.abs(target - this.demand) < 1e-4) this.demand = target;
    const demand = this.demand;

    // --- gearbox ---------------------------------------------------------------------------------
    let ratio: number;
    let torqueFactor = 1;
    let shifting = false;
    let shift: -1 | 0 | 1 = 0;
    let manual = false;
    if (reversing) {
      ratio = setup.gearbox.reverseRatio;
    } else {
      const g = this.gearbox.update({
        wheelSpeed: input.wheelSpeed,
        throttle: drivePedal,
        demand,
        brake: brakePedal,
        load: this.lastForce - setup.mass * (input.accel ?? 0),
        lateralAccel: input.lateralAccel ?? 0,
        dt,
      });
      ratio = g.ratio;
      torqueFactor = g.torqueFactor;
      shifting = g.shifting;
      shift = g.event;
      manual = g.manual;
    }

    // revs the driven wheels impose on the engine (0 when they turn against the selected direction)
    const wheelRpm = Math.max(0, input.wheelSpeed * this.direction) * ratio * RAD_TO_RPM;
    const range = E.redlineRpm - E.idleRpm;

    // --- converter: slipping below idle speed and while launching, locked otherwise -------------
    const unlockRpm = E.idleRpm * 1.03;
    const open = this.hold;
    if (open) this.locked = false;
    else if (this.locked) {
      if (wheelRpm < unlockRpm) this.locked = false;
    } else if (wheelRpm >= unlockRpm && wheelRpm >= this.rpm - 40) {
      this.locked = true;
    }

    const limit = clamp(input.torqueLimit ?? 1, 0, 1);
    const speedLimit = reversing ? clamp((DRIVELINE.maxReverseSpeed + v) / 1, 0, 1) : clamp((setup.topSpeed - v) / DRIVELINE.limiterBand, 0, 1);
    let engineTorqueOut: number; // net engine torque at the gearbox input, N m
    let available: number;
    if (this.locked) {
      this.rpm = wheelRpm;
      if (this.rpm >= E.redlineRpm) this.fuelCut = true;
      else if (this.rpm < E.redlineRpm * (1 - DRIVELINE.limiterHysteresis)) this.fuelCut = false;
      available = torqueAt(E.curve, this.rpm);
      // on the limiter the fuel is cut: the engine only brakes
      const net = netEngineTorque(E, this.rpm, this.fuelCut ? 0 : demand);
      engineTorqueOut = net > 0 ? net * limit * speedLimit : net;
      out.wheelInertia = (E.inertia + DRIVELINE.inputInertia) * ratio * ratio;
    } else {
      // the engine runs free of the wheels: idle, or its launch revs when the pedal is down
      const launchRpm = E.idleRpm + range * mode.launchRevs;
      const stall = this.hold ? E.idleRpm : E.idleRpm + (launchRpm - E.idleRpm) * Math.pow(demand, 0.6);
      const goal = Math.max(stall, Math.min(wheelRpm, E.redlineRpm));
      const rate = (goal > this.rpm ? DRIVELINE.revUpRate : DRIVELINE.revDownRate) * range;
      this.rpm = approach(this.rpm, goal, rate * dt);
      this.fuelCut = false;
      available = torqueAt(E.curve, this.rpm);
      if (open) {
        engineTorqueOut = 0;
      } else {
        const creep = DRIVELINE.creepTorqueShare * E.peakTorque * clamp(1 - wheelRpm / (E.idleRpm * 1.05), 0, 1);
        engineTorqueOut = (available * demand * limit + creep) * speedLimit;
      }
      out.wheelInertia = DRIVELINE.inputInertia * ratio * ratio;
    }

    const efficiency = engineTorqueOut > 0 ? setup.gearbox.efficiency : 1;
    const wheelTorque = engineTorqueOut * ratio * efficiency * torqueFactor * this.direction;
    this.lastForce = (wheelTorque * this.direction) / setup.tyreRadius;

    out.wheelTorque = wheelTorque;
    out.brake = brakePedal;
    out.hold = this.hold;
    out.gear = reversing ? -1 : this.gearbox.gear;
    out.rpm = this.rpm;
    out.throttle = drivePedal;
    out.load = available > 1 ? clamp((Math.max(0, engineTorqueOut) * torqueFactor) / available, 0, 1) : 0;
    out.reversing = reversing;
    out.shifting = shifting;
    out.shift = shift;
    out.limiter = this.fuelCut;
    out.manual = manual;
    out.brakeLight = brakePedal > 0.05 ? clamp(0.4 + brakePedal, 0, 1) : 0;
    return out;
  }
}
