/**
 * Keyboard bindings and pure key-event classification.
 *
 * Bindings use `KeyboardEvent.code` (the physical key), so WASD keeps its shape on AZERTY and
 * other layouts. `key` is only a fallback for events without a usable `code`.
 */
import type { Action } from '../app/types';

/** Driving controls that stay active while their key is held. */
export type HeldControl = 'throttle' | 'brake' | 'left' | 'right' | 'handbrake';

export const KEY_CONTROLS: Readonly<Record<string, HeldControl>> = Object.freeze({
  KeyW: 'throttle',
  ArrowUp: 'throttle',
  KeyS: 'brake',
  ArrowDown: 'brake',
  KeyA: 'left',
  ArrowLeft: 'left',
  KeyD: 'right',
  ArrowRight: 'right',
  Space: 'handbrake',
});

/**
 * One-shot actions, fired on the initial key press (auto-repeat is ignored).
 *
 * Gears sit under the left hand for arrow-key drivers (X up, Z down) and under the right hand
 * for WASD drivers (. up, , down). None of these keys is used by the HUD (M, Esc, H).
 */
export const KEY_ACTIONS: Readonly<Record<string, Action>> = Object.freeze({
  KeyC: 'cycleCamera',
  KeyP: 'toggleAutopilot',
  KeyQ: 'cycleQuality',
  KeyH: 'toggleHud',
  KeyR: 'resetCar',
  KeyX: 'shiftUp',
  Period: 'shiftUp',
  KeyZ: 'shiftDown',
  Comma: 'shiftDown',
  KeyG: 'cycleDriveMode',
  KeyL: 'toggleHeadlights',
});

/** `KeyboardEvent.key` (lower-cased) → `code`, for virtual keyboards that leave `code` empty. */
const KEY_TO_CODE: Readonly<Record<string, string>> = Object.freeze({
  w: 'KeyW',
  a: 'KeyA',
  s: 'KeyS',
  d: 'KeyD',
  c: 'KeyC',
  p: 'KeyP',
  q: 'KeyQ',
  h: 'KeyH',
  r: 'KeyR',
  x: 'KeyX',
  z: 'KeyZ',
  g: 'KeyG',
  l: 'KeyL',
  '.': 'Period',
  ',': 'Comma',
  ' ': 'Space',
  spacebar: 'Space',
  arrowup: 'ArrowUp',
  arrowdown: 'ArrowDown',
  arrowleft: 'ArrowLeft',
  arrowright: 'ArrowRight',
  up: 'ArrowUp',
  down: 'ArrowDown',
  left: 'ArrowLeft',
  right: 'ArrowRight',
});

/** The subset of `KeyboardEvent` the classifier reads (lets tests pass plain objects). */
export interface KeyEventLike {
  readonly code: string;
  readonly key: string;
  readonly repeat: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly isComposing?: boolean;
}

export type KeyDecision =
  | { readonly kind: 'ignore' }
  | { readonly kind: 'control'; readonly code: string; readonly control: HeldControl }
  | { readonly kind: 'action'; readonly code: string; readonly action: Action; readonly repeat: boolean };

const IGNORE: KeyDecision = Object.freeze({ kind: 'ignore' });

/** The physical key code of an event, falling back to `key` when `code` is missing. */
export function normaliseCode(event: Pick<KeyEventLike, 'code' | 'key'>): string {
  if (event.code && event.code !== 'Unidentified') return event.code;
  return KEY_TO_CODE[(event.key ?? '').toLowerCase()] ?? '';
}

/** True for the Command / Windows keys (macOS drops key-ups of other keys while they are held). */
export function isMetaCode(code: string): boolean {
  return code === 'MetaLeft' || code === 'MetaRight' || code === 'OSLeft' || code === 'OSRight';
}

/**
 * Classifies a key-down. Chords with Ctrl, Alt/Option or Cmd are left to the browser and OS
 * (Cmd+R reloads, Ctrl+W closes, Cmd+Q quits) and IME composition is ignored. Shift is allowed.
 */
export function classifyKeyDown(event: KeyEventLike): KeyDecision {
  if (event.isComposing === true) return IGNORE;
  if (event.ctrlKey || event.altKey || event.metaKey) return IGNORE;
  const code = normaliseCode(event);
  const control = KEY_CONTROLS[code];
  if (control !== undefined) return { kind: 'control', code, control };
  const action = KEY_ACTIONS[code];
  if (action !== undefined) return { kind: 'action', code, action, repeat: event.repeat };
  return IGNORE;
}

export interface HeldControls {
  throttle: boolean;
  brake: boolean;
  left: boolean;
  right: boolean;
  handbrake: boolean;
}

/** Which controls are active given the set of held key codes (W and ↑ both count, etc.). */
export function heldControls(held: ReadonlySet<string>): HeldControls {
  const out: HeldControls = { throttle: false, brake: false, left: false, right: false, handbrake: false };
  for (const code of held) {
    const control = KEY_CONTROLS[code];
    if (control !== undefined) out[control] = true;
  }
  return out;
}

/** True when keys typed into this event target belong to a text field, not the game. */
export function isEditableTarget(target: unknown): boolean {
  if (target === null || typeof target !== 'object') return false;
  const element = target as { tagName?: unknown; isContentEditable?: unknown };
  if (element.isContentEditable === true) return true;
  const tag = typeof element.tagName === 'string' ? element.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}
