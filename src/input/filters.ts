/**
 * Pure signal shaping for driver input. Every function is frame-rate independent: rates are
 * per second and `dt` is the time since the previous read.
 */

/** Clamp to [min, max]; NaN gives `min`. */
export function clamp(value: number, min: number, max: number): number {
  if (Number.isNaN(value)) return min;
  return value < min ? min : value > max ? max : value;
}

/**
 * Axial dead zone with rescaling. |value| <= inner gives 0, |value| >= 1 - outer gives ±1 and
 * the range in between is stretched linearly, so the output has no jump at the dead-zone edge
 * and full lock is reachable even on sticks that saturate early. NaN gives 0.
 */
export function deadZone(value: number, inner: number, outer = 0): number {
  if (!Number.isFinite(value)) return 0;
  const magnitude = Math.abs(value);
  if (magnitude <= inner) return 0;
  const span = 1 - inner - outer;
  if (span <= 0) return Math.sign(value);
  return Math.sign(value) * Math.min((magnitude - inner) / span, 1);
}

/** Sign-preserving power curve. Exponents above 1 give finer control near the centre. */
export function responseCurve(value: number, exponent: number): number {
  if (value === 0 || !Number.isFinite(value)) return 0;
  return Math.sign(value) * Math.pow(Math.min(Math.abs(value), 1), exponent);
}

/** Move `current` toward `target` at `rate` units per second without overshooting. */
export function approach(current: number, target: number, rate: number, dt: number): number {
  if (!(dt > 0) || !(rate > 0)) return current;
  const maxDelta = rate * dt;
  const delta = target - current;
  if (Math.abs(delta) <= maxDelta) return target;
  return current + Math.sign(delta) * maxDelta;
}

/** Digital-to-analogue ramp with separate rise and fall rates (throttle and brake keys). */
export function ramp(current: number, target: number, riseRate: number, fallRate: number, dt: number): number {
  return approach(current, target, target > current ? riseRate : fallRate, dt);
}

export interface SteerRampRates {
  /** steering away from centre toward the held key's full lock, units per second */
  readonly steerIn: number;
  /** self-centring when no steering key is held, units per second */
  readonly centre: number;
  /** swinging back through centre when the opposite key is pressed, units per second */
  readonly counter: number;
}

/**
 * Keyboard steering. While a key is held the value ramps toward full lock; released, it
 * self-centres; pressing the opposite key swings back through centre at the faster counter
 * rate and spends the rest of the frame steering in. `target` is -1, 0 or 1.
 */
export function keyboardSteer(current: number, target: number, dt: number, rates: SteerRampRates): number {
  if (!(dt > 0)) return current;
  if (target === 0) return approach(current, 0, rates.centre, dt);
  const direction = Math.sign(target);
  if (current * direction < 0) {
    const timeToCentre = Math.abs(current) / rates.counter;
    if (dt <= timeToCentre) return current + direction * rates.counter * dt;
    return approach(0, target, rates.steerIn, dt - timeToCentre);
  }
  return approach(current, target, rates.steerIn, dt);
}

/** Exponential smoothing toward `target` with time constant `tau` seconds (0 = no smoothing). */
export function smooth(current: number, target: number, tau: number, dt: number): number {
  if (!(dt > 0)) return current;
  if (!(tau > 0)) return target;
  return target + (current - target) * Math.exp(-dt / tau);
}

/** Of two signed values, the one with the larger magnitude (ties go to `a`). */
export function dominant(a: number, b: number): number {
  return Math.abs(b) > Math.abs(a) ? b : a;
}
