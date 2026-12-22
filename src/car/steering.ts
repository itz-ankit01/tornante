/**
 * Steering: speed-sensitive lock, rate limiting, weight (smoothing), Ackermann split and an
 * optional counter-steer assist. Positive = steer LEFT.
 *
 * The driver is the only one who steers: with no steering input the road wheels go back to
 * centre and stay there. The counter-steer assist (which turns the wheels into a slide by itself)
 * acts only when the player has switched it on (`SteeringSettings.assist`, off by default).
 *
 * The drive mode sets how much of the tyres' grip full lock asks for at speed, how quickly the
 * rack can follow and how strongly the assist helps when it is on; the player's sensitivity
 * scales the lock at speed (`sensitivityLockScale`).
 */
import type { SteeringSettings } from '../input';
import { approach, clamp } from './math';
import type { SteeringTuning } from './modes';

/** The settings the car starts with (the same defaults as the input's). */
export const CAR_STEERING_DEFAULTS: SteeringSettings = Object.freeze({ sensitivity: 5, returnSpeed: 5, assist: false });

/**
 * How far full lock goes at speed, as a share of the drive mode's: 0.8 at sensitivity 1, 1 at
 * the default 5 and 1.25 at 10. (At walking pace full lock is the rack's own limit whatever the
 * setting.)
 */
export function sensitivityLockScale(sensitivity: number): number {
  const s = Number.isFinite(sensitivity) ? clamp(Math.round(sensitivity), 1, 10) : 5;
  return 0.75 + 0.05 * s;
}

/** Settings from a partial or untrusted object: whole numbers 1..10 and a boolean, else `base`'s. */
export function carSteeringSettings(input: unknown, base: SteeringSettings = CAR_STEERING_DEFAULTS): SteeringSettings {
  const o = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  const step = (v: unknown, fallback: number): number => (typeof v === 'number' && Number.isFinite(v) ? clamp(Math.round(v), 1, 10) : fallback);
  return Object.freeze({
    sensitivity: step(o.sensitivity, base.sensitivity),
    returnSpeed: step(o.returnSpeed, base.returnSpeed),
    assist: typeof o.assist === 'boolean' ? o.assist : base.assist,
  });
}

/** The speed-sensitive limit never closes below this, rad. */
export const MIN_STEER_ANGLE = 0.012;

/**
 * Largest average road-wheel angle (rad) at this speed: the angle that produces `latAccel`,
 * never more than the static lock and never less than MIN_STEER_ANGLE. A car needs a little more
 * steering than geometry says as it goes faster (its understeer); `characteristicSpeed` is the
 * speed at which it needs twice as much.
 */
export function steerLimit(speedMps: number, wheelbase: number, maxAngle: number, latAccel: number, characteristicSpeed = Infinity): number {
  const v = Math.abs(speedMps);
  if (v < 0.5) return maxAngle;
  const understeer = 1 + (v * v) / (characteristicSpeed * characteristicSpeed);
  const angle = Math.atan((wheelbase * latAccel) / (v * v)) * understeer;
  return clamp(angle, Math.min(MIN_STEER_ANGLE, maxAngle), maxAngle);
}

/** Split an average angle into [left, right] road-wheel angles with partial Ackermann. */
export function ackermann(delta: number, wheelbase: number, track: number, amount: number): [number, number] {
  if (Math.abs(delta) < 1e-5) return [delta, delta];
  const halfT = track / 2;
  const R = wheelbase / Math.tan(Math.abs(delta));
  const inner = Math.atan(wheelbase / Math.max(R - halfT, 0.5));
  const outer = Math.atan(wheelbase / (R + halfT));
  const a = Math.abs(delta);
  const innerA = a + (inner - a) * amount;
  const outerA = a + (outer - a) * amount;
  // steering left: the left wheel is on the inside
  return delta > 0 ? [innerA, outerA] : [-outerA, -innerA];
}

/** Body slip angle (rad), positive when the velocity points LEFT of the heading. */
export function bodySlip(vForward: number, vRight: number): number {
  if (Math.abs(vForward) < 0.5) return 0;
  return Math.atan2(-vRight, Math.abs(vForward));
}

export interface SteeringGeometry {
  readonly wheelbase: number;
  readonly maxAngle: number;
  readonly characteristicSpeed: number;
}

/** Counter-steer help is only given above this forward speed, m/s. */
export const ASSIST_MIN_SPEED = 4;
/**
 * Body slip a car shows in ordinary cornering, rad. The assist ignores this much, so it only
 * acts once the car is really sliding and does not fight normal steering.
 */
export const ASSIST_DEADBAND = 0.035;

/** Counter-steer (rad) the assist adds for a body slip angle: towards the direction of travel. */
export function counterSteer(slip: number, gain: number, max: number): number {
  const beyond = slip > ASSIST_DEADBAND ? slip - ASSIST_DEADBAND : slip < -ASSIST_DEADBAND ? slip + ASSIST_DEADBAND : 0;
  return clamp(gain * beyond, -max, max);
}

export class SteeringController {
  /** rate-limited normalised steering, -1..1 */
  value = 0;
  /** current average road-wheel angle, rad */
  angle = 0;
  /** road-wheel angle that |input| = 1 asks for at the present speed, rad */
  lock: number;
  /** counter-steer the assist is adding, rad (always 0 while the assist is off) */
  assist = 0;
  private settings: SteeringSettings = CAR_STEERING_DEFAULTS;
  private lockScale = 1;

  constructor(
    private readonly geometry: SteeringGeometry,
    private tuning: SteeringTuning,
  ) {
    this.lock = geometry.maxAngle;
  }

  setTuning(tuning: SteeringTuning): void {
    this.tuning = tuning;
  }

  /** the player's settings in use */
  get preferences(): SteeringSettings {
    return this.settings;
  }

  /** The player's steering settings (sensitivity scales the lock at speed; assist on or off). */
  setPreferences(settings: SteeringSettings): void {
    this.settings = settings;
    this.lockScale = sensitivityLockScale(settings.sensitivity);
  }

  reset(): void {
    this.value = 0;
    this.angle = 0;
    this.assist = 0;
    this.lock = this.geometry.maxAngle;
  }

  /**
   * @param input normalised request -1..1 (positive = left)
   * @param vForward signed forward speed, m/s
   * @param vRight sideways speed at the centre of mass, m/s (+ = right)
   * @param gripAccel sideways acceleration the tyres can give on dry asphalt at this speed, m/s²
   */
  update(input: number, vForward: number, vRight: number, gripAccel: number, dt: number): number {
    const T = this.tuning;
    const target = clamp(input, -1, 1);
    const returning = Math.abs(target) < Math.abs(this.value) || (this.value !== 0 && Math.sign(target) !== Math.sign(this.value));
    // The rack moves a little more slowly the faster the car goes, so a flick of a stick at speed
    // comes out as a measured nudge. It is quicker than the keyboard ramp at every speed and
    // setting, so on the keys the player's settings decide the feel. Steering back across centre
    // (catching a slide) is never slowed.
    const opposing = target !== 0 && this.value !== 0 && Math.sign(target) !== Math.sign(this.value);
    const calm = opposing ? 1 : T.calmSpeed / (T.calmSpeed + Math.abs(vForward));
    this.value = approach(this.value, target, (returning ? T.rateOut : T.rateIn) * calm * dt);
    this.lock = steerLimit(vForward, this.geometry.wheelbase, this.geometry.maxAngle, T.gripShare * this.lockScale * gripAccel, this.geometry.characteristicSpeed);
    let assist = 0;
    if (this.settings.assist && vForward > ASSIST_MIN_SPEED) assist = counterSteer(bodySlip(vForward, vRight), T.assistGain, T.assistMax);
    this.assist = assist;
    const wanted = clamp(this.value * this.lock + assist, -this.geometry.maxAngle, this.geometry.maxAngle);
    // weight: the road wheels follow through a short first-order lag
    const blend = T.weight > 1e-4 ? 1 - Math.exp(-dt / T.weight) : 1;
    this.angle += (wanted - this.angle) * blend;
    if (Math.abs(wanted - this.angle) < 1e-6) this.angle = wanted;
    return this.angle;
  }
}
