/**
 * Gamepad mapping for the W3C "standard" layout (Xbox, PlayStation and MFi pads in Chrome and
 * Safari). Pads that report a non-standard mapping are ignored: their axis and button indices
 * are device specific, and guessing could make the car drive itself.
 *
 *   RT                 throttle (analogue)
 *   LT                 brake, then reverse once stopped (analogue)
 *   left stick X       steer
 *   d-pad left/right   steer (digital, same ramp as the keyboard)
 *   A / Cross          handbrake (hold)
 *   RB / R1            shift up
 *   LB / L1            shift down
 *   Y / Triangle       cycle camera
 *   X / Square         toggle autopilot
 *   B / Circle         toggle HUD
 *   d-pad up           next drive mode
 *   d-pad down         headlights
 *   View / Share       reset car
 *   R3 (stick click)   cycle quality
 *
 * Menu / Options is left free for the HUD's pause menu.
 */
import type { Action } from '../app/types';
import { clamp, deadZone, responseCurve } from './filters';

/** Button indices of the standard layout. */
export const PAD_BUTTON = Object.freeze({
  A: 0,
  B: 1,
  X: 2,
  Y: 3,
  LB: 4,
  RB: 5,
  LT: 6,
  RT: 7,
  VIEW: 8,
  MENU: 9,
  L3: 10,
  R3: 11,
  DPAD_UP: 12,
  DPAD_DOWN: 13,
  DPAD_LEFT: 14,
  DPAD_RIGHT: 15,
  HOME: 16,
} as const);

/** Axis indices of the standard layout. */
export const PAD_AXIS = Object.freeze({ LEFT_X: 0, LEFT_Y: 1, RIGHT_X: 2, RIGHT_Y: 3 } as const);

/** Buttons that fire one-shot actions on press. Several buttons may share an action. */
export const GAMEPAD_BUTTON_ACTIONS: ReadonlyArray<readonly [button: number, action: Action]> = Object.freeze([
  [PAD_BUTTON.RB, 'shiftUp'],
  [PAD_BUTTON.LB, 'shiftDown'],
  [PAD_BUTTON.Y, 'cycleCamera'],
  [PAD_BUTTON.X, 'toggleAutopilot'],
  [PAD_BUTTON.B, 'toggleHud'],
  [PAD_BUTTON.DPAD_UP, 'cycleDriveMode'],
  [PAD_BUTTON.DPAD_DOWN, 'toggleHeadlights'],
  [PAD_BUTTON.VIEW, 'resetCar'],
  [PAD_BUTTON.R3, 'cycleQuality'],
] as const);

/** The subset of the DOM `Gamepad` the mapper reads (lets tests pass plain objects). */
export interface GamepadButtonLike {
  readonly pressed: boolean;
  readonly value: number;
}
export interface GamepadLike {
  readonly index: number;
  readonly connected: boolean;
  readonly mapping: string;
  readonly axes: readonly number[];
  readonly buttons: readonly GamepadButtonLike[];
}

export interface GamepadTuning {
  /** left-stick dead zone around centre (drifting sticks rest at up to ~0.1) */
  readonly stickInner: number;
  /** left-stick outer dead zone, so full lock is reachable */
  readonly stickOuter: number;
  /** steering response exponent; > 1 gives finer control near centre */
  readonly steerExponent: number;
  readonly triggerInner: number;
  readonly triggerOuter: number;
}

export const DEFAULT_GAMEPAD_TUNING: GamepadTuning = Object.freeze({
  stickInner: 0.1,
  stickOuter: 0.04,
  steerExponent: 1.4,
  triggerInner: 0.04,
  triggerOuter: 0.03,
});

/** Analogue and held state read from one pad (or merged from several). */
export interface PadControls {
  throttle: number;
  brake: number;
  /** -1..1, positive = LEFT (already inverted from the stick's +X = right) */
  steer: number;
  handbrake: boolean;
  dpadLeft: boolean;
  dpadRight: boolean;
}

export function neutralPad(): PadControls {
  return { throttle: 0, brake: 0, steer: 0, handbrake: false, dpadLeft: false, dpadRight: false };
}

export function isUsablePad(pad: GamepadLike | null | undefined): pad is GamepadLike {
  return pad != null && pad.connected && pad.mapping === 'standard';
}

/** Analogue value of a button in 0..1 (digital-only triggers report `pressed` with value 0). */
export function buttonValue(pad: GamepadLike, index: number): number {
  const button = pad.buttons[index];
  if (button === undefined) return 0;
  const value = Number.isFinite(button.value) ? clamp(button.value, 0, 1) : 0;
  return value > 0 ? value : button.pressed ? 1 : 0;
}

export function buttonPressed(pad: GamepadLike, index: number): boolean {
  const button = pad.buttons[index];
  return button !== undefined && (button.pressed || button.value > 0.5);
}

/** Reads one standard-mapped pad into normalised controls. */
export function readPad(pad: GamepadLike, tuning: GamepadTuning = DEFAULT_GAMEPAD_TUNING): PadControls {
  const stickX = pad.axes[PAD_AXIS.LEFT_X] ?? 0;
  const shaped = responseCurve(deadZone(stickX, tuning.stickInner, tuning.stickOuter), tuning.steerExponent);
  return {
    throttle: deadZone(buttonValue(pad, PAD_BUTTON.RT), tuning.triggerInner, tuning.triggerOuter),
    brake: deadZone(buttonValue(pad, PAD_BUTTON.LT), tuning.triggerInner, tuning.triggerOuter),
    // Stick +X is right and Controls.steer is positive LEFT; the guard avoids returning -0.
    steer: shaped === 0 ? 0 : -shaped,
    handbrake: buttonPressed(pad, PAD_BUTTON.A),
    dpadLeft: buttonPressed(pad, PAD_BUTTON.DPAD_LEFT),
    dpadRight: buttonPressed(pad, PAD_BUTTON.DPAD_RIGHT),
  };
}

/** Merges `pad` into `into`: strongest trigger and steering win, held buttons OR together. */
export function mergePad(into: PadControls, pad: PadControls): PadControls {
  into.throttle = Math.max(into.throttle, pad.throttle);
  into.brake = Math.max(into.brake, pad.brake);
  if (Math.abs(pad.steer) > Math.abs(into.steer)) into.steer = pad.steer;
  into.handbrake ||= pad.handbrake;
  into.dpadLeft ||= pad.dpadLeft;
  into.dpadRight ||= pad.dpadRight;
  return into;
}

/** Pressed state of every button, for edge detection. */
export function pressedButtons(pad: GamepadLike): boolean[] {
  const out: boolean[] = [];
  for (let i = 0; i < pad.buttons.length; i++) out.push(buttonPressed(pad, i));
  return out;
}

/**
 * Actions for buttons that went from released to pressed between two polls. Each action is
 * reported once even if two of its buttons were pressed together.
 */
export function actionEdges(previous: readonly boolean[], current: readonly boolean[]): Action[] {
  const out: Action[] = [];
  for (const [button, action] of GAMEPAD_BUTTON_ACTIONS) {
    if (current[button] === true && previous[button] !== true && !out.includes(action)) out.push(action);
  }
  return out;
}
