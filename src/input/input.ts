/**
 * Player input: keyboard plus the Gamepad API, merged into one normalised `Controls`.
 *
 * - `read()` polls the gamepads and advances the time-based filters (keyboard steering ramp and
 *   self-centring, throttle and brake ramps, stick smoothing) by the real time since the
 *   previous read, so it may be called once per frame or once per physics step.
 * - Keyboard actions fire synchronously from the key-down event. Gamepad actions are detected
 *   while polling inside `read()` and delivered in a microtask, so listeners never run in the
 *   middle of a physics step even when `read()` is called from a step callback.
 * - Held keys are released when the window loses focus or the tab is hidden, and when Cmd is
 *   pressed (macOS swallows the key-ups of keys released while Cmd is down), so the car never
 *   keeps accelerating on a stuck key.
 * - `setEnabled(false)` is for menus and the title screen: `read()` returns neutral controls and
 *   no action fires (a gamepad button cannot be held back from the game the way the HUD holds a
 *   key back, so the app switches the game's input off instead). Keys held at that moment are
 *   forgotten; pedals and steering ramp up from rest again afterwards.
 */
import { NEUTRAL_CONTROLS } from '../app/types';
import type { Action, Controls, InputHandle } from '../app/types';
import { clamp, dominant, keyboardSteer, ramp, smooth } from './filters';
import type { SteerRampRates } from './filters';
import {
  DEFAULT_GAMEPAD_TUNING,
  actionEdges,
  isUsablePad,
  mergePad,
  neutralPad,
  pressedButtons,
  readPad,
} from './gamepad';
import type { GamepadLike, GamepadTuning, PadControls } from './gamepad';
import { classifyKeyDown, heldControls, isEditableTarget, isMetaCode, normaliseCode } from './keyboard';
import { DEFAULT_STEERING_SETTINGS, normaliseSteeringSettings, type SteeringSettings, steeringRamp } from './steering';

export interface InputTuning {
  /** keyboard / d-pad steering ramp, units of steer per second */
  readonly keyboardSteer: SteerRampRates;
  /** keyboard throttle ramp up and release, per second */
  readonly throttleRise: number;
  readonly throttleFall: number;
  /** keyboard brake ramp up and release, per second */
  readonly brakeRise: number;
  readonly brakeFall: number;
  /** time constant of the gamepad steering low-pass, seconds (kills stick noise, adds ~1 frame) */
  readonly stickSmoothing: number;
  readonly gamepad: GamepadTuning;
}

export const DEFAULT_INPUT_TUNING: InputTuning = Object.freeze({
  // At the default steering settings (sensitivity 5, return speed 5): full lock in ~0.33 s, back
  // to centre in 0.25 s, through centre in ~0.13 s. `setSteering` scales these (steering.ts).
  keyboardSteer: Object.freeze({ steerIn: 3, centre: 4, counter: 8 }),
  throttleRise: 4,
  throttleFall: 8,
  brakeRise: 5,
  brakeFall: 10,
  stickSmoothing: 0.03,
  gamepad: DEFAULT_GAMEPAD_TUNING,
});

export interface InputTuningOverrides {
  readonly keyboardSteer?: Partial<SteerRampRates>;
  readonly throttleRise?: number;
  readonly throttleFall?: number;
  readonly brakeRise?: number;
  readonly brakeFall?: number;
  readonly stickSmoothing?: number;
  readonly gamepad?: Partial<GamepadTuning>;
}

export interface InputOptions {
  /** millisecond clock (default `performance.now`) */
  readonly now?: () => number;
  /** gamepad source (default `navigator.getGamepads`) */
  readonly getGamepads?: () => ReadonlyArray<GamepadLike | null>;
  readonly tuning?: InputTuningOverrides;
}

/** The shared `InputHandle` plus a switch for menus and the player's steering settings. */
export interface StradaInput extends InputHandle {
  /** false while the input is switched off with `setEnabled(false)` */
  readonly enabled: boolean;
  /** Off: neutral controls and no actions (title screen, pause menu). On: driving again. */
  setEnabled(enabled: boolean): void;
  /** the steering settings in use (normalised) */
  readonly steering: SteeringSettings;
  /**
   * The player's steering settings: sensitivity sets how fast a key (or the d-pad) turns the
   * wheel, return speed how fast it comes back when let go. Takes effect on the next read; any
   * partial or out-of-range object is normalised. Send the same object to `car.setSteering`.
   */
  setSteering(settings: Partial<SteeringSettings>): void;
}

/** Longest gap between reads that the filters integrate over, seconds. */
const MAX_READ_DT = 0.1;

export function createInput(target: Window, options: InputOptions = {}): StradaInput {
  const tuning = resolveTuning(options.tuning);
  const now = options.now ?? defaultClock(target);
  const getGamepads = options.getGamepads ?? defaultGamepadSource(target);

  const held = new Set<string>();
  const listeners = new Set<(action: Action) => void>();
  const padHistory = new Map<number, boolean[]>();
  const seenPads = new Set<number>();
  const queued: Action[] = [];
  let flushScheduled = false;
  let gamepadsAvailable = true;
  let disposed = false;
  let enabled = true;
  let lastReadMs: number | null = null;

  let keySteer = 0;
  let keyThrottle = 0;
  let keyBrake = 0;
  let padSteer = 0;
  let steering: SteeringSettings = DEFAULT_STEERING_SETTINGS;
  let keyRates = steeringRamp(tuning.keyboardSteer, steering);

  const dispatch = (action: Action): void => {
    for (const listener of [...listeners]) {
      try {
        listener(action);
      } catch (error) {
        console.error(`[input] '${action}' listener failed:`, error);
      }
    }
  };

  const flush = (): void => {
    flushScheduled = false;
    const batch = queued.splice(0, queued.length);
    if (disposed) return;
    for (const action of batch) dispatch(action);
  };

  const enqueue = (action: Action): void => {
    queued.push(action);
    if (!flushScheduled) {
      flushScheduled = true;
      queueMicrotask(flush);
    }
  };

  const releaseAll = (): void => held.clear();

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!enabled) return;
    if (isEditableTarget(event.target)) return;
    if (isMetaCode(normaliseCode(event))) {
      releaseAll();
      return;
    }
    const decision = classifyKeyDown(event);
    if (decision.kind === 'ignore') return;
    // Arrows and Space would otherwise scroll the page.
    event.preventDefault();
    if (decision.kind === 'control') held.add(decision.code);
    else if (!decision.repeat) dispatch(decision.action);
  };

  const onKeyUp = (event: KeyboardEvent): void => {
    const code = normaliseCode(event);
    if (isMetaCode(code)) {
      releaseAll();
      return;
    }
    held.delete(code);
  };

  const onBlur = (): void => releaseAll();

  const onVisibilityChange = (): void => {
    if (target.document?.visibilityState === 'hidden') releaseAll();
  };

  target.addEventListener('keydown', onKeyDown);
  target.addEventListener('keyup', onKeyUp);
  target.addEventListener('blur', onBlur);
  target.document?.addEventListener('visibilitychange', onVisibilityChange);

  const pollGamepads = (): PadControls => {
    const merged = neutralPad();
    if (!gamepadsAvailable) return merged;
    let pads: ReadonlyArray<GamepadLike | null>;
    try {
      pads = getGamepads();
    } catch {
      // e.g. blocked by a permissions policy: stop asking instead of throwing every frame.
      gamepadsAvailable = false;
      return merged;
    }
    seenPads.clear();
    for (const pad of pads) {
      if (!isUsablePad(pad)) continue;
      seenPads.add(pad.index);
      mergePad(merged, readPad(pad, tuning.gamepad));
      const pressed = pressedButtons(pad);
      const previous = padHistory.get(pad.index);
      // A pad seen for the first time only records a baseline: a button already held while it
      // connects must not fire. While the input is switched off the baseline keeps up to date, so
      // a button held as a menu closes does not fire either.
      if (previous !== undefined && enabled) for (const action of actionEdges(previous, pressed)) enqueue(action);
      padHistory.set(pad.index, pressed);
    }
    for (const index of padHistory.keys()) if (!seenPads.has(index)) padHistory.delete(index);
    return merged;
  };

  return {
    read(): Controls {
      if (disposed) return { ...NEUTRAL_CONTROLS };
      const nowMs = now();
      const dt = lastReadMs === null ? 0 : clamp((nowMs - lastReadMs) / 1000, 0, MAX_READ_DT);
      lastReadMs = nowMs;

      const keys = heldControls(held);
      const pad = pollGamepads();
      if (!enabled) return { ...NEUTRAL_CONTROLS };

      const left = keys.left || pad.dpadLeft;
      const right = keys.right || pad.dpadRight;
      const steerTarget = (left ? 1 : 0) - (right ? 1 : 0);
      keySteer = keyboardSteer(keySteer, steerTarget, dt, keyRates);
      keyThrottle = ramp(keyThrottle, keys.throttle ? 1 : 0, tuning.throttleRise, tuning.throttleFall, dt);
      keyBrake = ramp(keyBrake, keys.brake ? 1 : 0, tuning.brakeRise, tuning.brakeFall, dt);
      padSteer = smooth(padSteer, pad.steer, tuning.stickSmoothing, dt);
      // Let the smoothed stick settle on an exact zero so "hands off" reads as neutral.
      if (pad.steer === 0 && Math.abs(padSteer) < 1e-4) padSteer = 0;

      return {
        throttle: clamp(Math.max(keyThrottle, pad.throttle), 0, 1),
        brake: clamp(Math.max(keyBrake, pad.brake), 0, 1),
        steer: clamp(dominant(keySteer, padSteer), -1, 1),
        handbrake: keys.handbrake || pad.handbrake,
      };
    },

    onAction(cb) {
      if (!disposed) listeners.add(cb);
    },

    get enabled() {
      return enabled;
    },

    get steering() {
      return steering;
    },

    setSteering(settings: Partial<SteeringSettings>) {
      steering = normaliseSteeringSettings(settings, steering);
      keyRates = steeringRamp(tuning.keyboardSteer, steering);
    },

    setEnabled(next: boolean) {
      if (disposed || next === enabled) return;
      enabled = next;
      // either way the car starts from rest: nothing held, no half-pressed pedal, wheel centred
      held.clear();
      queued.length = 0;
      keySteer = 0;
      keyThrottle = 0;
      keyBrake = 0;
      padSteer = 0;
    },

    dispose() {
      if (disposed) return;
      disposed = true;
      target.removeEventListener('keydown', onKeyDown);
      target.removeEventListener('keyup', onKeyUp);
      target.removeEventListener('blur', onBlur);
      target.document?.removeEventListener('visibilitychange', onVisibilityChange);
      held.clear();
      listeners.clear();
      padHistory.clear();
      queued.length = 0;
    },
  };
}

function resolveTuning(overrides: InputTuningOverrides | undefined): InputTuning {
  if (overrides === undefined) return DEFAULT_INPUT_TUNING;
  const d = DEFAULT_INPUT_TUNING;
  return {
    keyboardSteer: { ...d.keyboardSteer, ...overrides.keyboardSteer },
    throttleRise: overrides.throttleRise ?? d.throttleRise,
    throttleFall: overrides.throttleFall ?? d.throttleFall,
    brakeRise: overrides.brakeRise ?? d.brakeRise,
    brakeFall: overrides.brakeFall ?? d.brakeFall,
    stickSmoothing: overrides.stickSmoothing ?? d.stickSmoothing,
    gamepad: { ...d.gamepad, ...overrides.gamepad },
  };
}

function defaultClock(target: Window): () => number {
  const performance = (target as Partial<Window>).performance;
  if (performance !== undefined && typeof performance.now === 'function') return () => performance.now();
  return () => Date.now();
}

function defaultGamepadSource(target: Window): () => ReadonlyArray<GamepadLike | null> {
  return () => {
    const navigator = (target as Partial<Window>).navigator;
    if (navigator === undefined || typeof navigator.getGamepads !== 'function') return [];
    return navigator.getGamepads();
  };
}
