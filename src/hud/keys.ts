/**
 * The HUD's keyboard handling as pure functions: which key does what on which screen, and which
 * key-downs are kept from the game.
 *
 * The HUD listens in the capture phase, ahead of the input domain. While one of its own screens is
 * up (title, pause menu, graphics-reset overlay) every key-down stops there, so the key that
 * dismisses the title or works the menu can never also fire the game's action for that key. While
 * driving, only the keys the HUD acts on (Esc, M and — unless the app keeps it — H) stop there;
 * the driving keys (W/A/S/D, arrows, Space, C, P, R, Q) pass straight through.
 */

export type HudScreen = 'title-loading' | 'title-ready' | 'title-error' | 'drive' | 'paused' | 'lost';

export type KeyIntent =
  /** dismiss the title screen and begin */
  | 'start'
  | 'pause'
  | 'resume'
  | 'toggleMute'
  /** H: HUD → HUD with the performance line → hidden */
  | 'cycleDisplay'
  /** pause menu: move between rows, change the value of a row */
  | 'navUp'
  | 'navDown'
  | 'navLeft'
  | 'navRight'
  /** pause menu: Tab and Shift+Tab, kept inside the dialog */
  | 'navNext'
  | 'navPrev'
  /** Enter or Space where there is exactly one thing to do: Retry, Continue */
  | 'confirm';

/** The subset of `KeyboardEvent` the router reads (tests pass plain objects). */
export interface KeyLike {
  readonly code: string;
  readonly key: string;
  readonly repeat: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey?: boolean;
  readonly isComposing?: boolean;
}

export interface KeyOptions {
  /** false leaves H to the app (see `HudOptions.displayKey`) */
  readonly displayKey?: boolean;
}

const KEY_TO_CODE: Readonly<Record<string, string>> = Object.freeze({
  m: 'KeyM',
  h: 'KeyH',
  w: 'KeyW',
  a: 'KeyA',
  s: 'KeyS',
  d: 'KeyD',
  escape: 'Escape',
  esc: 'Escape',
  enter: 'Enter',
  tab: 'Tab',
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

/** Keys that must never start the drive from the title screen (Esc means "pause" everywhere else). */
const NOT_A_START_KEY: ReadonlySet<string> = new Set([
  'Escape', 'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight',
  'OSLeft', 'OSRight', 'CapsLock', 'NumLock', 'ScrollLock', 'Fn', 'FnLock', 'ContextMenu', 'Tab', 'PrintScreen',
  'Pause', 'AudioVolumeUp', 'AudioVolumeDown', 'AudioVolumeMute', 'MediaPlayPause', 'MediaTrackNext',
  'MediaTrackPrevious', 'MediaStop', 'BrightnessUp', 'BrightnessDown', 'Power', 'Sleep', 'WakeUp', 'Eject',
  'F1', 'F2', 'F3', 'F4', 'F5', 'F6', 'F7', 'F8', 'F9', 'F10', 'F11', 'F12',
]);

const MODIFIER_KEYS: ReadonlySet<string> = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn', 'Dead', 'Unidentified', 'Process']);

/** Pause-menu navigation: arrows, and W/A/S/D for a hand that never left the driving keys. */
const NAV_KEYS: Readonly<Record<string, KeyIntent>> = Object.freeze({
  ArrowUp: 'navUp',
  KeyW: 'navUp',
  ArrowDown: 'navDown',
  KeyS: 'navDown',
  ArrowLeft: 'navLeft',
  KeyA: 'navLeft',
  ArrowRight: 'navRight',
  KeyD: 'navRight',
});

/** Physical key code, falling back to `key` for events without a usable `code`. */
export function keyCode(event: Pick<KeyLike, 'code' | 'key'>): string {
  if (event.code && event.code !== 'Unidentified') return event.code;
  return KEY_TO_CODE[(event.key ?? '').toLowerCase()] ?? '';
}

const isConfirm = (code: string): boolean => code === 'Enter' || code === 'NumpadEnter' || code === 'Space';

/**
 * What a key-down means to the HUD on the given screen, or null when the HUD has no use for it.
 * Chords with Ctrl, Alt/Option or Cmd are left to the browser, as is IME composition.
 */
export function keyIntent(screen: HudScreen, event: KeyLike, options: KeyOptions = {}): KeyIntent | null {
  if (event.isComposing === true) return null;
  if (event.ctrlKey || event.altKey || event.metaKey) return null;
  const code = keyCode(event);

  if (screen === 'lost') return !event.repeat && isConfirm(code) ? 'confirm' : null;

  if (screen === 'title-ready') {
    if (event.repeat) return null;
    if (NOT_A_START_KEY.has(code) || MODIFIER_KEYS.has(event.key)) return null;
    if (code === '' && (event.key ?? '') === '') return null;
    return 'start';
  }

  if (screen === 'paused') {
    // held arrows keep moving (a volume slider is tedious otherwise); toggles act once per press
    const nav = NAV_KEYS[code];
    if (nav !== undefined) return nav;
    if (code === 'Tab') return event.shiftKey === true ? 'navPrev' : 'navNext';
  }

  if (event.repeat) return null;
  if (code === 'KeyM') return 'toggleMute';
  if (screen === 'title-error') return isConfirm(code) ? 'confirm' : null;
  if (screen === 'title-loading') return null;
  if (code === 'Escape') return screen === 'paused' ? 'resume' : 'pause';
  if (screen === 'drive' && code === 'KeyH' && options.displayKey !== false) return 'cycleDisplay';
  return null;
}

/**
 * True when a key-down must not travel on to the game's own key handling: always while one of the
 * HUD's screens is up, and while driving only for the HUD's own keys (Esc, M, and H unless the app
 * keeps it) — held or not, so an auto-repeating key never reaches the game either.
 */
export function keyHeldBack(screen: HudScreen, event: KeyLike, options: KeyOptions = {}): boolean {
  if (screen !== 'drive') return true;
  if (event.isComposing === true || event.ctrlKey || event.altKey || event.metaKey) return false;
  const code = keyCode(event);
  return code === 'Escape' || code === 'KeyM' || (code === 'KeyH' && options.displayKey !== false);
}

/** Keys that mean "the player has started driving" — they dismiss the first-run controls hint. */
export const DRIVING_KEY_CODES: ReadonlySet<string> = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
]);
