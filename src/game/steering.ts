/**
 * The player's steering settings: how far and how fast a key turns the wheels, how quickly they
 * come back to centre, and whether the counter-steer assist may help. Pure data, no DOM.
 *
 * The pause menu edits them, localStorage keeps them, and the app hands them to whatever object
 * steers the car (`input.setSteering` and / or `car.setSteering`, owned by the physics lane; see
 * work/round2/notes.md). Until one of those exists the settings are kept and shown, and take
 * effect the moment the API appears.
 */
import type { GameStore } from './types';

export interface SteeringSettings {
  /** how far and how fast a tap or a held key turns the wheels, 1..10 (default 5) */
  readonly sensitivity: number;
  /** how quickly the wheels return to centre when the key is let go, 1..10 (default 5) */
  readonly returnSpeed: number;
  /** counter-steer help in a slide; off by default: the player steers, nothing else does */
  readonly assist: boolean;
}

/** Anything that can take the settings (the input domain, the car). */
export interface SteeringTarget {
  setSteering(settings: Readonly<SteeringSettings>): void;
}

export const STEERING_MIN = 1;
export const STEERING_MAX = 10;
export const DEFAULT_STEERING: Readonly<SteeringSettings> = Object.freeze({ sensitivity: 5, returnSpeed: 5, assist: false });
export const STEERING_STORAGE_KEY = 'game.steering';

/** A whole number in 1..10, or the fallback for anything that is not a finite number. */
export function steeringStep(value: unknown, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(STEERING_MAX, Math.max(STEERING_MIN, Math.round(n)));
}

/** Settings from any partial or untrusted object, every field checked and clamped. */
export function normaliseSteering(input: unknown, base: Readonly<SteeringSettings> = DEFAULT_STEERING): SteeringSettings {
  const o = typeof input === 'object' && input !== null ? (input as Record<string, unknown>) : {};
  return Object.freeze({
    sensitivity: steeringStep(o.sensitivity, base.sensitivity),
    returnSpeed: steeringStep(o.returnSpeed, base.returnSpeed),
    assist: typeof o.assist === 'boolean' ? o.assist : base.assist,
  });
}

export function sameSteering(a: Readonly<SteeringSettings>, b: Readonly<SteeringSettings>): boolean {
  return a.sensitivity === b.sensitivity && a.returnSpeed === b.returnSpeed && a.assist === b.assist;
}

export function loadSteering(store: GameStore | null): SteeringSettings {
  if (store === null) return normaliseSteering(null);
  try {
    const raw = store.getItem(STEERING_STORAGE_KEY);
    if (raw === null || raw === '') return normaliseSteering(null);
    return normaliseSteering(JSON.parse(raw));
  } catch {
    return normaliseSteering(null); // blocked storage or a corrupt record: the defaults
  }
}

/** Best effort: false when storage is unavailable. */
export function saveSteering(store: GameStore | null, settings: Readonly<SteeringSettings>): boolean {
  if (store === null) return false;
  try {
    const s = normaliseSteering(settings);
    store.setItem(STEERING_STORAGE_KEY, JSON.stringify({ sensitivity: s.sensitivity, returnSpeed: s.returnSpeed, assist: s.assist }));
    return true;
  } catch {
    return false;
  }
}

/**
 * Hands the settings to every target that has a `setSteering` method; returns how many took them.
 * Targets are typed loosely on purpose: the method is looked up at run time, so the game connects
 * to the physics lane's API as soon as it exists without a change here.
 */
export function applySteering(settings: Readonly<SteeringSettings>, targets: readonly unknown[]): number {
  let applied = 0;
  for (const target of targets) {
    const fn = (target as Partial<SteeringTarget> | null | undefined)?.setSteering;
    if (typeof fn !== 'function') continue;
    try {
      fn.call(target, settings);
      applied += 1;
    } catch (error) {
      console.warn('[game] steering settings were refused', error);
    }
  }
  return applied;
}
