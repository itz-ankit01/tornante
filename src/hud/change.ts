/**
 * Change detection and rate limiting — what keeps the HUD cheap per frame.
 * Every DOM write goes through a memo of the last value written, so a frame in which no displayed
 * value changed performs no DOM work at all. Pure logic, unit-tested in Node.
 */

/** Remembers the last value; `set` returns true only when the new value differs (Object.is). */
export class Memo<T> {
  private value: T | undefined = undefined;
  private primed = false;

  set(next: T): boolean {
    if (this.primed && Object.is(this.value, next)) return false;
    this.value = next;
    this.primed = true;
    return true;
  }

  get(): T | undefined {
    return this.value;
  }

  /** Forget the last value so the next `set` always reports a change. */
  reset(): void {
    this.primed = false;
    this.value = undefined;
  }
}

/** Maps a 0..1 value onto an integer step in [0, steps] — compare steps, not floats. */
export function quantizeSteps(value01: number, steps: number): number {
  if (!Number.isFinite(value01) || !(steps > 0)) return 0;
  const v = value01 < 0 ? 0 : value01 > 1 ? 1 : value01;
  return Math.round(v * steps);
}

/** Rounds to a multiple of `step`, returned as the integer multiple (so 0.30000000000000004 never appears). */
export function quantizeIndex(value: number, step: number): number {
  if (!Number.isFinite(value) || !(step > 0)) return 0;
  return Math.round(value / step);
}

/**
 * Integer rounding with hysteresis: a value hovering around x.5 keeps showing the same integer
 * instead of flickering between two. The shown value only moves once the input is more than
 * `0.5 + deadband` away from it.
 */
export function steadyRound(previous: number, value: number, deadband = 0.25): number {
  if (!Number.isFinite(value)) return Number.isFinite(previous) ? previous : 0;
  if (value < 0.25) return 0;
  if (Number.isFinite(previous) && Math.abs(value - previous) < 0.5 + deadband) return previous;
  return Math.round(value);
}

/**
 * Lets an action through at a steady cadence of at most once per interval.
 * Deadlines advance by whole intervals (not from "now"), so a 60 Hz caller with a little timing
 * jitter still lands on an even every-other-frame rhythm, and the long-run rate never exceeds
 * `1000 / intervalMs`.
 */
export class RateGate {
  private next = Number.NEGATIVE_INFINITY;
  private readonly intervalMs: number;
  private readonly toleranceMs: number;

  constructor(intervalMs: number, toleranceMs = 3) {
    this.intervalMs = intervalMs;
    this.toleranceMs = Math.min(toleranceMs, intervalMs / 4);
  }

  ready(nowMs: number): boolean {
    if (nowMs < this.next - this.toleranceMs) return false;
    const scheduled = this.next + this.intervalMs;
    // after a stall (or on the first call) restart the cadence from now instead of bursting to catch up
    this.next = scheduled < nowMs ? nowMs + this.intervalMs : scheduled;
    return true;
  }

  reset(): void {
    this.next = Number.NEGATIVE_INFINITY;
  }
}

/** First-order low-pass towards `target` with time constant `tau` seconds; exact for any `dt`. */
export function damp(current: number, target: number, dt: number, tau: number): number {
  if (!Number.isFinite(current)) return target;
  if (!(tau > 0) || !(dt > 0)) return dt > 0 ? target : current;
  return target + (current - target) * Math.exp(-dt / tau);
}
