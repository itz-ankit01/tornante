/**
 * Automatic gearbox logic for any number of forward gears, with a temporary manual mode.
 *
 * Shift schedule (per drive mode, see modes.ts):
 * - upshift revs rise with the pedal, from a relaxed light-throttle point to just short of the
 *   redline at full throttle;
 * - downshift revs sit well below the upshift point of the gear below, so the box cannot hunt;
 * - a kickdown picks the lowest gear that still lands under the upshift point;
 * - while braking the box downshifts early for engine braking (how early depends on the mode);
 * - an upshift is refused when the next gear could not hold the present speed (a climb), and in
 *   Sport and Track while cornering hard.
 *
 * What keeps it calm with an on-off pedal (a key) and with a driver who feathers it:
 * - the schedule reads a slow average of the pedal, so holding a speed with dabs at a key looks
 *   to it like the light, steady pedal it amounts to, and the gear is held after a lift instead
 *   of cycling up and down with every press;
 * - a kickdown is asked for by holding the pedal down for a moment (longer in Comfort); from then
 *   on the schedule follows the real pedal, so the gears run out to the full-throttle points;
 * - after a shift the box settles: a shift back the other way waits a few seconds unless it is
 *   urgent (a kickdown, revs near the limit, firm braking, an engine about to labour);
 * - braking downshifts come in with the brake pressure, and first gear is a launch gear: the box
 *   only returns to it at low speed.
 *
 * `requestShift(±1)` switches to manual for a few seconds: the box holds the chosen gear, only
 * protecting the engine (it shifts down before stalling and, except in Track, up at the limiter),
 * then returns to automatic by itself.
 *
 * Pure logic: wheel speed and pedals in, gear and torque factor out.
 */
import { RAD_TO_RPM, netEngineTorque } from './engine';
import { clamp, lerp, smoothstep } from './math';
import type { DriveMode } from './modes';
import type { CarSetup } from './setup';

export interface GearboxInput {
  /** mean angular speed of the driven wheels, rad/s (forward positive) */
  readonly wheelSpeed: number;
  /** pedal position, 0..1 */
  readonly throttle: number;
  /** torque share the pedal is asking for after the mode's mapping, 0..1 */
  readonly demand: number;
  /** service brake, 0..1 */
  readonly brake: number;
  /** force the car needs right now to hold its speed (drive force minus mass × acceleration), N */
  readonly load: number;
  /** sideways acceleration, m/s² */
  readonly lateralAccel: number;
  readonly dt: number;
}

export interface GearboxOutput {
  /** selected gear, 1..n (it changes at the start of a shift) */
  readonly gear: number;
  /** overall ratio in effect, blended across a shift */
  readonly ratio: number;
  readonly shifting: boolean;
  /** share of the engine torque that reaches the wheels (below 1 during a shift) */
  readonly torqueFactor: number;
  /** +1 / -1 on the step a shift starts, else 0 */
  readonly event: -1 | 0 | 1;
  /** true while a manual request is holding the automatic off */
  readonly manual: boolean;
}

export type ShiftRefusal = 'none' | 'top-gear' | 'first-gear' | 'over-rev' | 'too-slow';

export class Gearbox {
  /** selected gear, 1..n */
  gear = 1;
  /** seconds of manual hold left */
  manualLeft = 0;
  /** why the last manual request was refused */
  lastRefusal: ShiftRefusal = 'none';

  private fromRatio: number;
  private shiftDuration = 0;
  private shiftLeft = 0;
  private shiftDirection: -1 | 0 | 1 = 0;
  private sinceShift = 10;
  private lastAutoDirection: -1 | 0 | 1 = 0;
  /** manual requests waiting for the present shift to finish: +n up, -n down */
  private pending = 0;
  private onLimiter = 0;
  private sinceLift = 0;
  private event: -1 | 0 | 1 = 0;
  /** slow average of the pedal (see `pedalRise` and `pedalFall` in modes.ts) */
  private pedalAverage = 0;
  /** seconds the pedal has been at or past the kickdown point without a break */
  private pedalHeld = 0;
  /** the pedal is being held down: a kickdown is asked for */
  private kicking = false;
  /** seconds since the driver last held the pedal down (asked for a kickdown) */
  private sinceKick = 60;
  /** seconds an upshift has been wanted without a break */
  private upshiftWanted = 0;
  /** the pedal as the schedule sees it: the average, or the pedal itself once it is held down */
  private shiftPedal = 0;
  private pedalKnown = false;

  constructor(
    private readonly setup: CarSetup,
    private mode: DriveMode,
  ) {
    this.fromRatio = this.ratioOf(1);
  }

  get gearCount(): number {
    return this.setup.gearbox.ratios.length;
  }

  get shifting(): boolean {
    return this.shiftLeft > 0;
  }

  get manual(): boolean {
    return this.manualLeft > 0;
  }

  setMode(mode: DriveMode): void {
    this.mode = mode;
  }

  reset(gear = 1): void {
    this.gear = clamp(Math.round(gear), 1, this.gearCount);
    this.fromRatio = this.ratioOf(this.gear);
    this.shiftLeft = 0;
    this.shiftDuration = 0;
    this.shiftDirection = 0;
    this.sinceShift = 10;
    this.lastAutoDirection = 0;
    this.pending = 0;
    this.manualLeft = 0;
    this.onLimiter = 0;
    this.sinceLift = 0;
    this.event = 0;
    this.lastRefusal = 'none';
    this.pedalAverage = 0;
    this.pedalHeld = 0;
    this.kicking = false;
    this.sinceKick = 60;
    this.upshiftWanted = 0;
    this.shiftPedal = 0;
    this.pedalKnown = false;
  }

  /** The pedal position the shift schedule is working with, 0..1 (it lags the real pedal). */
  get schedulePedal(): number {
    return this.shiftPedal;
  }

  /** Overall ratio of forward gear `gear` (clamped to the gears that exist). */
  ratioOf(gear: number): number {
    const r = this.setup.gearbox.ratios;
    return r[clamp(Math.round(gear), 1, r.length) - 1] ?? 1;
  }

  /** Engine revs the driven wheels impose in `gear`. */
  rpmIn(gear: number, wheelSpeed: number): number {
    return Math.abs(wheelSpeed) * this.ratioOf(gear) * RAD_TO_RPM;
  }

  // --- schedule (pure functions of the pedal) -----------------------------------------------------

  /** Revs at which the box shifts up for a pedal position. */
  upshiftRpm(throttle: number): number {
    const { idleRpm, redlineRpm } = this.setup.engine;
    const s = this.mode.shift;
    const light = idleRpm + (redlineRpm - idleRpm) * s.upLight;
    const full = redlineRpm * s.upFull;
    return lerp(light, full, smoothstep(s.upThrottle[0], s.upThrottle[1], clamp(throttle, 0, 1)));
  }

  /**
   * Revs (in `gear`) below which the box shifts down one gear. Always low enough that the revs
   * after the downshift stay clearly under the upshift point for the same pedal.
   *
   * `braking` is the brake pedal, 0..1 (`true` = hard on it): the early, rev-matched downshifts
   * come in with the pressure, so brushing the brake does not send the box down the gears.
   */
  downshiftRpm(gear: number, throttle: number, braking: boolean | number = false): number {
    if (gear <= 1) return 0;
    const { idleRpm, redlineRpm } = this.setup.engine;
    const s = this.mode.shift;
    const range = redlineRpm - idleRpm;
    const step = this.ratioOf(gear - 1) / this.ratioOf(gear);
    const up = this.upshiftRpm(throttle);
    const coast = idleRpm + range * s.downCoast;
    // on the pedal: want the revs a kickdown would give, more so the deeper the pedal
    const power = ((s.kickdown * up) / step) * smoothstep(POWER_FROM, s.kickdownThrottle, clamp(throttle, 0, 1));
    let rpm = Math.max(coast, power);
    // never so high that the lower gear would sit at or past its own upshift point
    rpm = Math.min(rpm, up / (step * HYSTERESIS));
    if (gear === 2) {
      // first is a launch gear: the box goes back to it only at low speed, braking or not
      return Math.max(coast, Math.min(rpm, (redlineRpm * FIRST_GEAR_LIMIT) / step));
    }
    const pressure = braking === true ? 1 : braking === false ? 0 : smoothstep(BRAKE_LIGHT, BRAKE_FIRM, braking);
    if (pressure > 0) {
      // engine braking: early downshifts, but the lower gear must stay clear of the redline
      const brake = idleRpm + range * lerp(s.downCoast, s.downBrake, pressure);
      rpm = Math.max(rpm, Math.min(brake, (redlineRpm * OVERREV_GUARD) / step));
    }
    return rpm;
  }

  /** Road speed (m/s) of the upshift out of `gear` for a pedal position. */
  upshiftSpeed(gear: number, throttle: number): number {
    return (this.upshiftRpm(throttle) / RAD_TO_RPM / this.ratioOf(gear)) * this.setup.tyreRadius;
  }

  /** Road speed (m/s) of the downshift out of `gear` for a pedal position. */
  downshiftSpeed(gear: number, throttle: number, braking = false): number {
    return (this.downshiftRpm(gear, throttle, braking) / RAD_TO_RPM / this.ratioOf(gear)) * this.setup.tyreRadius;
  }

  // --- manual requests -------------------------------------------------------------------------

  /**
   * A paddle request. Returns false (and records why in `lastRefusal`) when the shift would
   * over-rev or stall the engine or there is no such gear; a refused request does not start the
   * manual hold. A request made during a shift is carried out when that shift ends.
   */
  requestShift(direction: 1 | -1, wheelSpeed: number): boolean {
    // during a shift, quick taps add up (two downshifts into a corner); each is checked here and
    // again when its turn comes
    const queueing = this.shifting;
    const target = this.gear + (queueing ? this.pending : 0) + direction;
    if (target > this.gearCount) return this.refuse('top-gear');
    if (target < 1) return this.refuse('first-gear');
    const { idleRpm, redlineRpm } = this.setup.engine;
    const rpmAfter = this.rpmIn(target, wheelSpeed);
    if (direction < 0 && rpmAfter > redlineRpm * 0.99) return this.refuse('over-rev');
    if (direction > 0 && rpmAfter < idleRpm * 1.05) return this.refuse('too-slow');
    if (queueing && Math.abs(this.pending + direction) > MAX_PENDING) return false;
    this.lastRefusal = 'none';
    this.manualLeft = this.mode.shift.manualHold;
    if (queueing) this.pending += direction;
    else this.begin(target, 1, false);
    return true;
  }

  private refuse(reason: ShiftRefusal): boolean {
    this.lastRefusal = reason;
    return false;
  }

  // --- per step --------------------------------------------------------------------------------

  update(input: GearboxInput): GearboxOutput {
    const { dt } = input;
    const throttle = clamp(input.throttle, 0, 1);
    const { idleRpm, redlineRpm } = this.setup.engine;
    const s = this.mode.shift;
    this.sinceShift += dt;
    this.sinceLift = throttle < 0.03 ? this.sinceLift + dt : 0;
    // The schedule's view of the pedal. With no history (the first step) it is the pedal itself.
    if (this.pedalKnown) {
      const tau = throttle > this.pedalAverage ? s.pedalRise : s.pedalFall;
      this.pedalAverage += (throttle - this.pedalAverage) * (1 - Math.exp(-dt / tau));
      this.pedalHeld = throttle >= s.kickdownThrottle ? this.pedalHeld + dt : 0;
    } else {
      this.pedalAverage = throttle;
      this.pedalHeld = throttle >= s.kickdownThrottle ? s.kickdownHold : 0;
      this.pedalKnown = true;
    }
    this.kicking = this.pedalHeld >= s.kickdownHold;
    this.sinceKick = this.kicking ? 0 : this.sinceKick + dt;
    this.shiftPedal = this.kicking ? Math.max(this.pedalAverage, throttle) : this.pedalAverage;
    if (this.manualLeft > 0) this.manualLeft = Math.max(0, this.manualLeft - dt);

    if (this.shiftLeft > 0) {
      this.shiftLeft = Math.max(0, this.shiftLeft - dt);
      if (this.shiftLeft === 0) {
        this.fromRatio = this.ratioOf(this.gear);
        this.shiftDirection = 0;
        if (this.pending !== 0) {
          const direction: 1 | -1 = this.pending > 0 ? 1 : -1;
          const rest = this.pending - direction;
          this.pending = 0;
          // checked against the present speed; a refusal here drops what was queued
          if (this.requestShift(direction, input.wheelSpeed)) this.pending = rest;
        }
      }
    }

    if (this.shiftLeft === 0) {
      const rpm = this.rpmIn(this.gear, input.wheelSpeed);
      this.onLimiter = rpm >= redlineRpm * 0.992 && throttle > 0.5 ? this.onLimiter + dt : 0;
      if (this.manualLeft > 0) {
        // manual: only protect the engine
        this.upshiftWanted = 0;
        let target = this.gear;
        while (target > 1 && this.rpmIn(target, input.wheelSpeed) < idleRpm * 1.12) target--;
        if (target < this.gear) this.begin(target, throttle, true);
        else if (this.gear < this.gearCount && !s.holdAtLimiter && this.onLimiter > 0.35) this.begin(this.gear + 1, throttle, true);
      } else {
        this.automatic(input, rpm, throttle);
      }
    }

    const shifting = this.shiftLeft > 0;
    let ratio = this.ratioOf(this.gear);
    let torqueFactor = 1;
    if (shifting) {
      const progress = 1 - this.shiftLeft / this.shiftDuration;
      ratio = lerp(this.fromRatio, ratio, smoothstep(0.15, 0.85, progress));
      // the cut is deepest in the middle of the shift and eases in and out
      const dip = Math.sin(Math.PI * clamp(progress, 0, 1));
      torqueFactor = lerp(1, s.torqueDuringShift, Math.min(1, dip * 1.6));
    }
    // a shift started by a paddle request between two steps is reported on the next step
    const event = this.event;
    this.event = 0;
    return { gear: this.gear, ratio, shifting, torqueFactor, event, manual: this.manualLeft > 0 };
  }

  /**
   * @param rpm revs the wheels impose in the present gear
   * @param pedal the real pedal now (the schedule itself reads the filtered `shiftPedal`)
   */
  private automatic(input: GearboxInput, rpm: number, pedal: number): void {
    const { redlineRpm } = this.setup.engine;
    const s = this.mode.shift;
    const throttle = this.shiftPedal;
    const braking = input.brake > BRAKE_LIGHT;
    // The upshift point never sits below what the pedal is asking for this instant: the box does
    // not shift up just as the driver goes for the throttle. And a downshift for more power is
    // only for a driver who is on the pedal now, however hard it was used a moment ago.
    const up = this.upshiftRpm(Math.max(throttle, pedal));
    const powerPedal = Math.min(throttle, pedal);

    // --- kickdown: straight to the lowest gear that stays under the upshift point --------------
    if (this.gear > 1 && this.kicking && this.sinceShift > 0.25) {
      let target = this.gear;
      while (target > 1 && this.rpmIn(target - 1, input.wheelSpeed) <= this.kickdownLimit(target - 1, up)) target--;
      if (target < this.gear && (this.lastAutoDirection !== 1 || this.sinceShift > s.dwell)) {
        this.begin(target, pedal, true);
        return;
      }
    }

    // --- upshift ---------------------------------------------------------------------------------
    let wanted = false;
    if (this.gear < this.gearCount && rpm > up) {
      const overRev = rpm >= redlineRpm * 0.985;
      // An upshift that has to happen: the pedal is held down, or the driver is on the power with
      // the revs running out. Any other waits for the box to settle, for the driver to have
      // stopped asking for kickdowns, and for the wish to have lasted a moment (a pedal on its
      // way down passes through positions that would ask for one).
      const urgent = overRev || this.kicking || (pedal >= 0.5 && rpm >= redlineRpm * URGENT_UPSHIFT);
      // off the pedal: a calm mode settles into the next gear after a moment; a sporty one holds
      // the gear for the corner, until the driver has plainly gone back to cruising
      const coasting = pedal < 0.03;
      const coastOk = !coasting || overRev || (s.coastUpshift ? this.sinceLift > COAST_SETTLE : throttle < COAST_RELEASE);
      const waited =
        this.sinceShift > (this.lastAutoDirection === -1 ? this.gap(true, urgent) : urgent ? MIN_GAP : Math.max(MIN_GAP, s.dwell)) &&
        (urgent || (this.sinceKick > s.kickMemory && (coasting || this.upshiftWanted >= UPSHIFT_CONFIRM)));
      const cornering = s.holdInCorners && Math.abs(input.lateralAccel) > 5.5 && !overRev;
      // the next gear must not be one a touch of the brake would leave again at once
      const next = this.gear + 1;
      const settles = overRev || this.rpmIn(next, input.wheelSpeed) > this.downshiftRpm(next, powerPedal, coasting) * HYSTERESIS;
      wanted = coastOk && !braking && !cornering && settles && (overRev || this.canPull(next, input));
      if (wanted && waited) {
        this.upshiftWanted = 0;
        this.begin(next, pedal, true);
        return;
      }
    }
    this.upshiftWanted = wanted ? this.upshiftWanted + input.dt : 0;

    // --- downshift (several gears at once after a sudden stop) -----------------------------------
    let target = this.gear;
    while (target > 1 && this.rpmIn(target, input.wheelSpeed) < this.downshiftRpm(target, powerPedal, braking ? input.brake : false)) target--;
    if (target < this.gear) {
      // straight after an upshift only a downshift that has to happen is quick: the engine would
      // labour, or the driver is hard on the brakes
      const urgent = rpm < this.downshiftRpm(this.gear, 0) || input.brake > BRAKE_FIRM;
      if (this.sinceShift > this.gap(this.lastAutoDirection === 1, urgent)) this.begin(target, pedal, true);
    }
  }

  /** Seconds to wait after the last shift: short for one in the same direction, longer for one back. */
  private gap(opposite: boolean, urgent: boolean): number {
    if (!opposite) return MIN_GAP;
    return urgent ? this.mode.shift.dwell : this.mode.shift.settle;
  }

  /** Highest revs a kickdown may land on in `gear`; first gear is only taken at low speed. */
  private kickdownLimit(gear: number, up: number): number {
    const limit = this.mode.shift.kickdown * up;
    return gear === 1 ? Math.min(limit, this.setup.engine.redlineRpm * FIRST_GEAR_LIMIT) : limit;
  }

  /** True when `gear` could at least hold the present speed with the present pedal. */
  private canPull(gear: number, input: GearboxInput): boolean {
    if (input.demand < 0.12 || !(input.load > 0)) return true;
    const ratio = this.ratioOf(gear);
    const rpm = this.rpmIn(gear, input.wheelSpeed);
    const force = (netEngineTorque(this.setup.engine, rpm, input.demand) * ratio * this.setup.gearbox.efficiency) / this.setup.tyreRadius;
    return force >= input.load * PULL_MARGIN;
  }

  private begin(target: number, throttle: number, automatic: boolean): void {
    const s = this.mode.shift;
    const direction: -1 | 1 = target > this.gear ? 1 : -1;
    this.fromRatio = this.ratioOf(this.gear);
    this.gear = target;
    this.shiftDuration = this.setup.gearbox.shiftTime * lerp(s.timeLight, s.timeFull, smoothstep(0.15, 0.85, throttle));
    this.shiftLeft = this.shiftDuration;
    this.shiftDirection = direction;
    this.sinceShift = 0;
    if (automatic) this.lastAutoDirection = direction;
    this.event = direction;
  }
}

/** Revs after a downshift stay at least this factor below the upshift point of the same pedal. */
export const HYSTERESIS = 1.12;
/** A braking downshift may take the lower gear at most this close to the redline. */
const OVERREV_GUARD = 0.9;
/** Shortest time between two automatic shifts in the same direction, seconds. */
const MIN_GAP = 0.3;
/** An upshift needs the next gear to pull at least this much more than the car needs to hold its speed. */
const PULL_MARGIN = 1.06;
/** Most manual requests remembered while a shift is under way. */
const MAX_PENDING = 3;
/** Brake pedal at which braking downshifts begin, and at which they are fully in. */
const BRAKE_LIGHT = 0.12;
const BRAKE_FIRM = 0.5;
/** An upshift at or above this share of the redline never waits for the box to settle. */
const URGENT_UPSHIFT = 0.8;
/** The automatic returns to first gear only while first would turn the engine below this share of the redline. */
const FIRST_GEAR_LIMIT = 0.55;
/** Seconds an upshift that is not urgent has to stay wanted before it is taken. */
const UPSHIFT_CONFIRM = 0.35;
/** Pedal (as the schedule sees it) from which part-throttle downshifts begin. */
const POWER_FROM = 0.3;
/** Seconds off the pedal before a calm box changes up (the averaged pedal does most of the waiting). */
const COAST_SETTLE = 0.5;
/** A box that holds its gear off the pedal lets it go once the averaged pedal is below this. */
const COAST_RELEASE = 0.3;
