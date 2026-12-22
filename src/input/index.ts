/**
 * input/ — keyboard and gamepad driving input (spec: "Interaction → Input").
 *
 * Keyboard: W/↑ throttle, S/↓ brake and reverse, A/D/←/→ steer, Space handbrake,
 *           X or . shift up, Z or , shift down, G drive mode, L headlights,
 *           C camera, P autopilot, Q quality, H HUD, R reset car.
 * Gamepad (standard mapping): RT throttle, LT brake/reverse, left stick or d-pad left/right steer,
 *           A handbrake, RB shift up, LB shift down, d-pad up drive mode, d-pad down headlights,
 *           Y camera, X autopilot, B HUD, View reset, R3 (right stick click) quality.
 *
 * The HUD owns M (sound), Esc (pause) and "any key" on the title screen, and the gamepad's
 * Menu / Options button is left free for its pause menu; nothing here uses them.
 *
 * `createInput` returns a `StradaInput`: the shared `InputHandle` plus `setEnabled(false)`, which
 * silences the controls and the gamepad's actions while a menu or the title screen is up.
 */
export { createInput, DEFAULT_INPUT_TUNING } from './input';
export type { InputOptions, InputTuning, InputTuningOverrides, StradaInput } from './input';
export {
  DEFAULT_STEERING_SETTINGS,
  normaliseSteeringSettings,
  settingRate,
  STEERING_SETTING_MAX,
  STEERING_SETTING_MIN,
  steeringRamp,
  steeringStep,
} from './steering';
export type { SteeringSettings } from './steering';
export type { GamepadLike, GamepadButtonLike, GamepadTuning } from './gamepad';
export type { SteerRampRates } from './filters';

/** One row per control for the first-run hint and a help overlay. */
export interface ControlHelp {
  readonly label: string;
  readonly keys: readonly string[];
  readonly gamepad: readonly string[];
}

export const CONTROLS_HELP: readonly ControlHelp[] = Object.freeze([
  { label: 'Accelerate', keys: ['W', '↑'], gamepad: ['RT'] },
  { label: 'Brake / reverse', keys: ['S', '↓'], gamepad: ['LT'] },
  { label: 'Steer', keys: ['A', 'D', '←', '→'], gamepad: ['Left stick', 'D-pad'] },
  { label: 'Handbrake', keys: ['Space'], gamepad: ['A'] },
  { label: 'Shift up', keys: ['X', '.'], gamepad: ['RB'] },
  { label: 'Shift down', keys: ['Z', ','], gamepad: ['LB'] },
  { label: 'Drive mode', keys: ['G'], gamepad: ['D-pad up'] },
  { label: 'Headlights', keys: ['L'], gamepad: ['D-pad down'] },
  { label: 'Camera', keys: ['C'], gamepad: ['Y'] },
  { label: 'Autopilot', keys: ['P'], gamepad: ['X'] },
  { label: 'Quality', keys: ['Q'], gamepad: ['R3'] },
  { label: 'HUD', keys: ['H'], gamepad: ['B'] },
  { label: 'Reset car', keys: ['R'], gamepad: ['View'] },
]);
