/**
 * The player's steering settings, as the pause menu sends them (src/game/steering.ts has the
 * same shape and keeps them in the browser):
 *
 *   sensitivity  1..10, default 5: how fast a tap or a held key turns the wheels (here, in the
 *                keyboard ramp) and how far full lock goes at speed (in the car, `car.setSteering`)
 *   returnSpeed  1..10, default 5: how quickly the wheels come back to centre when the key is let go
 *   assist       default false: counter-steer help in a slide (in the car). Off, nothing but the
 *                player turns the wheels.
 *
 * The same object goes to `input.setSteering` and `car.setSteering`; each takes the part it uses.
 */
import { clamp } from './filters';
import type { SteerRampRates } from './filters';

export interface SteeringSettings {
  readonly sensitivity: number;
  readonly returnSpeed: number;
  readonly assist: boolean;
}

export const STEERING_SETTING_MIN = 1;
export const STEERING_SETTING_MAX = 10;
export const DEFAULT_STEERING_SETTINGS: SteeringSettings = Object.freeze({ sensitivity: 5, returnSpeed: 5, assist: false });

/** A 1..10 setting, rounded and clamped; anything that is not a finite number gives `fallback`. */
export function steeringStep(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return clamp(Math.round(n), STEERING_SETTING_MIN, STEERING_SETTING_MAX);
}

/** Settings from any partial or untrusted object (missing or bad fields keep the defaults). */
export function normaliseSteeringSettings(input: unknown, base: SteeringSettings = DEFAULT_STEERING_SETTINGS): SteeringSettings {
  const o = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  return Object.freeze({
    sensitivity: steeringStep(o.sensitivity, base.sensitivity),
    returnSpeed: steeringStep(o.returnSpeed, base.returnSpeed),
    assist: typeof o.assist === 'boolean' ? o.assist : base.assist,
  });
}

/**
 * A setting as a rate factor: 1 at the default 5, (step / 5)^0.8 either side, so 1 is about a
 * quarter as quick as the default (0.28) and 10 about three quarters quicker (1.74).
 */
export function settingRate(step: number): number {
  return Math.pow(steeringStep(step, 5) / 5, 0.8);
}

/**
 * The keyboard ramp for these settings, from the rates that the default settings give (`base`):
 * sensitivity scales steering in and swinging through centre, return speed the self-centring.
 * Pressing the other key never brings the wheel back more slowly than letting go would.
 */
export function steeringRamp(base: SteerRampRates, settings: SteeringSettings): SteerRampRates {
  const sens = settingRate(settings.sensitivity);
  const centre = base.centre * settingRate(settings.returnSpeed);
  return Object.freeze({ steerIn: base.steerIn * sens, centre, counter: Math.max(base.counter * sens, 1.5 * centre) });
}
