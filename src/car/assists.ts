/**
 * Driver assistance: anti-lock brakes, traction control and stability control.
 * Pure controllers on plain numbers; the vehicle feeds them wheel slips and body motion and
 * applies what they return (brake pressure shares, an engine torque share, extra brake torque).
 */
import { clamp } from './math';
import type { StabilityTuning, TractionTuning } from './modes';
import { ASSISTS, GRAVITY } from './tuning';

// ---------------------------------------------------------------------------------------------
// Anti-lock brakes
// ---------------------------------------------------------------------------------------------

const enum AbsPhase {
  Idle = 0,
  Release = 1,
  Reapply = 2,
}

/**
 * Four-channel anti-lock. A wheel that slips past its release threshold has its pressure dumped
 * quickly; once it spins back up the pressure returns at once to just under the level that
 * locked it, then creeps up until it slips again. The cycle that results (several per second) is
 * the pulsing felt through a real pedal, and the average stays close to the tyre's peak.
 */
export class AntiLock {
  /** brake pressure applied to each wheel, 0..1 (never more than the pedal asks for) */
  readonly pressure: [number, number, number, number] = [0, 0, 0, 0];
  private readonly phase: [AbsPhase, AbsPhase, AbsPhase, AbsPhase] = [AbsPhase.Idle, AbsPhase.Idle, AbsPhase.Idle, AbsPhase.Idle];
  /** pressure at which each wheel last began to lock */
  private readonly learned: [number, number, number, number] = [1, 1, 1, 1];
  private lamp = 0;
  /** number of pressure releases since the last reset (for tests and tuning) */
  cycles = 0;

  /** true while the system is intervening, held a moment so a lamp does not flicker */
  get active(): boolean {
    return this.lamp > 0;
  }

  /** true on the steps where at least one wheel is in its release phase (the pulse itself) */
  get releasing(): boolean {
    return this.phase.includes(AbsPhase.Release);
  }

  reset(): void {
    for (let i = 0; i < 4; i++) {
      this.pressure[i as 0] = 0;
      this.learned[i as 0] = 1;
      this.phase[i as 0] = AbsPhase.Idle;
    }
    this.lamp = 0;
    this.cycles = 0;
  }

  /** Call once per step before the wheels. */
  tick(dt: number): void {
    if (this.lamp > 0) this.lamp = Math.max(0, this.lamp - dt);
  }

  /**
   * @param i wheel index
   * @param slipRatio signed slip ratio of the wheel (negative while braking forwards)
   * @param speed car speed along the wheel, m/s
   * @param demand brake pressure the pedal asks of this wheel, 0..1 (0 = not braking)
   * @param peak slip ratio of peak grip on the present surface
   * @param release slip (multiple of `peak`) at which pressure is dumped
   * @returns pressure to apply to this wheel, 0..demand
   */
  update(i: number, slipRatio: number, speed: number, demand: number, peak: number, release: number, dt: number): number {
    const k = i as 0;
    if (demand <= 0.01 || Math.abs(speed) < ASSISTS.absMinSpeed) {
      this.phase[k] = AbsPhase.Idle;
      this.pressure[k] = Math.max(0, demand);
      return this.pressure[k];
    }
    // the wheel is turning slower than the road by this share (either direction of travel)
    const lag = -slipRatio * Math.sign(speed);
    if (lag > peak * release) {
      if (this.phase[k] !== AbsPhase.Release) {
        this.cycles++;
        this.learned[k] = this.phase[k] === AbsPhase.Idle ? demand : this.pressure[k];
      }
      this.phase[k] = AbsPhase.Release;
    } else if (this.phase[k] === AbsPhase.Release && lag < peak * ASSISTS.absRestore) {
      this.phase[k] = AbsPhase.Reapply;
    }
    let p = this.pressure[k];
    if (this.phase[k] === AbsPhase.Release) {
      p = Math.max(ASSISTS.absFloor * demand, p - ASSISTS.absReleaseRate * dt);
    } else if (this.phase[k] === AbsPhase.Reapply) {
      // quickly back to just under the pressure that locked the wheel, then a slow search upward
      const knee = this.learned[k] * ASSISTS.absLearnedShare;
      p += (p < knee ? ASSISTS.absFastReapplyRate : ASSISTS.absSlowReapplyRate) * dt;
      if (p >= demand) this.phase[k] = AbsPhase.Idle;
    } else {
      p = demand;
    }
    this.pressure[k] = Math.min(p, demand);
    if (this.phase[k] !== AbsPhase.Idle) this.lamp = ASSISTS.lampHold;
    return this.pressure[k];
  }
}

// ---------------------------------------------------------------------------------------------
// Traction control
// ---------------------------------------------------------------------------------------------

/**
 * Limits engine torque to what the driven tyres can use. The starting point is the torque they
 * can carry right now (their friction × load, plus what it takes to spin the driveline up with
 * the car). A slow loop on the driven wheels' slip then moves the limit up or down: a calm mode
 * stays just under the tyres' capacity, a sporty one leans on them until they slip a little.
 */
export class TractionControl {
  /** present limit as a multiple of the tyres' capacity */
  private gain = 1;
  private lamp = 0;
  /** torque share last returned, 0..1 */
  output = 1;

  get active(): boolean {
    return this.lamp > 0;
  }

  reset(): void {
    this.gain = 1;
    this.lamp = 0;
    this.output = 1;
  }

  /**
   * @param slip largest slip ratio of the driven wheels in the direction of drive
   * @param peakScale how much more slip the surface under the driven wheels needs for its peak
   * @param capacityShare torque the driven tyres can carry ÷ torque the engine would send at this pedal
   * @param demand pedal torque request, 0..1
   */
  update(slip: number, peakScale: number, capacityShare: number, demand: number, tuning: TractionTuning, dt: number): number {
    const target = tuning.slipTarget * peakScale;
    const excess = (slip - target) / target;
    if (excess > 0) this.gain -= tuning.cutRate * Math.min(excess, 2) * dt;
    else this.gain += tuning.recoverRate * -excess * dt;
    this.gain = clamp(this.gain, GAIN_FLOOR, tuning.ceiling);
    // a quick proportional trim on top of the slower loop
    const trim = excess > 0 ? 1 - 0.25 * Math.min(excess, 1) : 1;
    const out = clamp(this.gain * trim * capacityShare, tuning.floor, 1);
    if (demand > 0.05 && out < 0.97) this.lamp = ASSISTS.lampHold;
    else if (this.lamp > 0) this.lamp = Math.max(0, this.lamp - dt);
    this.output = out;
    return out;
  }
}

/** The slip loop never takes the limit below this share of the tyres' capacity. */
const GAIN_FLOOR = 0.35;

// ---------------------------------------------------------------------------------------------
// Stability control
// ---------------------------------------------------------------------------------------------

export interface StabilityInput {
  /** signed forward speed, m/s */
  readonly speed: number;
  /** yaw rate, rad/s, positive = turning left */
  readonly yawRate: number;
  /** mean road-wheel angle, rad, positive = left */
  readonly steerAngle: number;
  /** slip angle of the rear axle, rad, positive = the tail sliding to the right */
  readonly rearSlip: number;
  /** rear slip angle of peak grip on the present surface, rad */
  readonly rearPeakSlip: number;
  /** how hard the front tyres are working: normalised slip of the busier one (1 = at their peak) */
  readonly frontSlip: number;
  /** sideways acceleration the tyres can give right now, m/s² */
  readonly gripAccel: number;
  readonly wheelbase: number;
  readonly track: number;
  /** speed at which the car needs twice the geometric steering angle, m/s */
  readonly characteristicSpeed: number;
  readonly yawInertia: number;
  readonly tyreRadius: number;
  /** largest brake torque the system may ask of a front and of a rear wheel, N m */
  readonly frontBrakeMax: number;
  readonly rearBrakeMax: number;
  /** false when the car is not in a state the system can help (reversing, wheels in the air) */
  readonly available: boolean;
}

const dead = (x: number, band: number): number => (x > band ? x - band : x < -band ? x + band : 0);

/**
 * Compares the car's yaw rate with what the steering asks for and brakes one wheel to correct:
 * the outer front when the tail steps out, the inner rear when the nose pushes wide. It also
 * trims engine torque while it works.
 */
export class StabilityControl {
  /** extra brake torque per wheel, N m (FL, FR, RL, RR) */
  readonly brake: [number, number, number, number] = [0, 0, 0, 0];
  /** engine torque share, 0..1 */
  torqueLimit = 1;
  /** corrective yaw moment being requested, N m (positive = turn left) */
  moment = 0;
  /** yaw rate the steering is asking for, after the car's own response lag, rad/s */
  reference = 0;
  private lamp = 0;

  get active(): boolean {
    return this.lamp > 0;
  }

  reset(): void {
    this.brake.fill(0);
    this.torqueLimit = 1;
    this.moment = 0;
    this.reference = 0;
    this.lamp = 0;
  }

  update(input: StabilityInput, tuning: StabilityTuning, dt: number): void {
    this.brake[0] = this.brake[1] = this.brake[2] = this.brake[3] = 0;
    if (this.lamp > 0) this.lamp = Math.max(0, this.lamp - dt);
    const v = input.speed;
    // reference: what a mildly understeering car would do with this steering at this speed,
    // followed with the lag a real car answers its steering with (so a quick jab at the wheel is
    // not mistaken for the car failing to turn)
    const vc = input.characteristicSpeed;
    let wanted = v > 1 ? (v * input.steerAngle) / (input.wheelbase * (1 + (v * v) / (vc * vc))) : 0;
    const limit = (0.92 * input.gripAccel) / Math.max(v, 1);
    wanted = clamp(wanted, -limit, limit);
    this.reference += (wanted - this.reference) * (1 - Math.exp(-dt / ASSISTS.escResponseTime));
    if (!tuning.enabled || !input.available || v < ASSISTS.escMinSpeed) {
      this.torqueLimit = Math.min(1, this.torqueLimit + 3 * dt);
      this.moment = 0;
      return;
    }
    const reference = this.reference;
    const error = input.yawRate - reference;

    const I = input.yawInertia;
    let moment = -tuning.yawGain * I * dead(error, tuning.yawDeadband);
    // Turning less than asked: only a problem once the front tyres have run out of grip (the nose
    // pushing wide), and even then the help is gentle. Until then the car is simply still turning in.
    const turningLess = moment * reference > 0 && Math.abs(input.yawRate) < Math.abs(reference);
    if (turningLess) moment *= input.frontSlip > 0.9 ? 0.45 : 0;
    moment -= tuning.slipGain * I * dead(input.rearSlip, tuning.slipLimit * input.rearPeakSlip);
    this.moment = moment;

    const magnitude = Math.abs(moment);
    if (magnitude > 1) {
      // a braked wheel on the left turns the car left
      const left = moment > 0;
      const countering = moment * input.yawRate < 0; // against the present rotation: tail-out
      const torque = (magnitude / (input.track / 2)) * input.tyreRadius;
      if (countering) this.brake[left ? 0 : 1] = Math.min(torque, input.frontBrakeMax);
      else this.brake[left ? 2 : 3] = Math.min(torque, input.rearBrakeMax);
      this.lamp = ASSISTS.lampHold;
    }
    // ease the engine back in proportion to how hard the system is working
    const effort = clamp(magnitude / (I * 2.5), 0, 1);
    const share = 1 - (1 - tuning.torqueFloor) * effort;
    this.torqueLimit = share < this.torqueLimit ? share : Math.min(share, this.torqueLimit + 2.5 * dt);
  }
}

/** Sideways acceleration (m/s²) a car with tyre friction `mu` and downforce `down` (N) can reach. */
export function gripAcceleration(mu: number, mass: number, down: number): number {
  return mu * (GRAVITY + down / mass);
}
