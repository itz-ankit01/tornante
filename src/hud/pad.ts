/**
 * Gamepad reading for the HUD's own screens, as a pure state machine (the HUD feeds it
 * `navigator.getGamepads()` from a slow timer; tests feed it plain objects).
 *
 * - Directions (D-pad, or the left stick pushed most of the way) fire on the press and then repeat
 *   while held, like a held arrow key.
 * - Accept (A / Cross), back (B / Circle) and menu (Menu / Options) fire on *release*. By the time
 *   the HUD hands control back to the game the button is up again, so the game's own reading of
 *   the pad never sees it as a fresh press — the gamepad's version of holding a key back.
 * - "Any" fires once every button has been let go after a press: "press any button to drive".
 * - Whatever is already held when listening starts does not count until it has been released.
 *
 * Only pads with the W3C "standard" mapping navigate (their button numbers are known); any pad at
 * all can answer "press any button".
 */

export type PadSignal = 'up' | 'down' | 'left' | 'right' | 'accept' | 'back' | 'menu' | 'any';

export interface PadButtonLike {
  readonly pressed: boolean;
  readonly value?: number;
}

/** The subset of the DOM `Gamepad` the tracker reads. */
export interface PadLike {
  readonly connected?: boolean;
  readonly mapping?: string;
  readonly buttons: ArrayLike<PadButtonLike | null | undefined>;
  readonly axes?: ArrayLike<number>;
}

/** Button numbers of the standard layout that the HUD uses. */
export const PAD_BUTTON = Object.freeze({ ACCEPT: 0, BACK: 1, MENU: 9, UP: 12, DOWN: 13, LEFT: 14, RIGHT: 15 } as const);

/** stick deflection that engages a direction, and the lower one that releases it (hysteresis) */
export const STICK_ON = 0.6;
export const STICK_OFF = 0.4;
export const PAD_REPEAT_DELAY_MS = 380;
export const PAD_REPEAT_EVERY_MS = 130;

const BIT_ACCEPT = 1 << PAD_BUTTON.ACCEPT;
const BIT_BACK = 1 << PAD_BUTTON.BACK;
const BIT_MENU = 1 << PAD_BUTTON.MENU;
const BIT_UP = 1 << PAD_BUTTON.UP;
const BIT_DOWN = 1 << PAD_BUTTON.DOWN;
const BIT_LEFT = 1 << PAD_BUTTON.LEFT;
const BIT_RIGHT = 1 << PAD_BUTTON.RIGHT;
const CLICK_BITS = BIT_ACCEPT | BIT_BACK | BIT_MENU;
/** standard pads have 17 buttons; anything beyond is vendor specific */
const STANDARD_BUTTONS = 17;

const DIRECTIONS: readonly (PadSignal | null)[] = [null, 'up', 'down', 'left', 'right'];

function stickDirection(x: number, y: number, threshold: number): number {
  if (Math.abs(y) >= Math.abs(x)) return y <= -threshold ? 1 : y >= threshold ? 2 : 0;
  return x <= -threshold ? 3 : x >= threshold ? 4 : 0;
}

export class PadTracker {
  /** true when the last poll found at least one connected pad */
  present = false;
  private armed = false;
  /** standard-layout buttons that were down at the last poll */
  private previous = 0;
  /** accept / back / menu buttons that went down while armed and are still down */
  private pending = 0;
  private anyPressed = false;
  /** 0 none, 1 up, 2 down, 3 left, 4 right */
  private direction = 0;
  private nextRepeat = 0;

  /** Forget everything held: nothing counts again until every button and the stick are at rest. */
  rearm(): void {
    this.armed = false;
    this.pending = 0;
    this.anyPressed = false;
    this.direction = 0;
  }

  /** Reads the pads once. `emit` is called synchronously for each signal, in a stable order. */
  poll(pads: ArrayLike<PadLike | null | undefined> | null | undefined, nowMs: number, emit: (signal: PadSignal) => void): void {
    let mask = 0;
    let anyDown = false;
    let stickX = 0;
    let stickY = 0;
    let present = false;
    const count = pads?.length ?? 0;
    for (let p = 0; p < count; p++) {
      const pad = pads![p];
      if (pad === null || pad === undefined || pad.connected === false) continue;
      present = true;
      const standard = pad.mapping === 'standard';
      const buttons = pad.buttons;
      for (let i = 0; i < buttons.length; i++) {
        const button = buttons[i];
        if (button === null || button === undefined) continue;
        if (button.pressed || (button.value ?? 0) > 0.5) {
          anyDown = true;
          if (standard && i < STANDARD_BUTTONS) mask |= 1 << i;
        }
      }
      if (standard && pad.axes !== undefined) {
        const x = pad.axes[0] ?? 0;
        const y = pad.axes[1] ?? 0;
        if (Number.isFinite(x) && Math.abs(x) > Math.abs(stickX)) stickX = x;
        if (Number.isFinite(y) && Math.abs(y) > Math.abs(stickY)) stickY = y;
      }
    }
    this.present = present;

    // D-pad first; then the stick, which holds an engaged direction until it falls well back
    let direction = (mask & BIT_UP) !== 0 ? 1 : (mask & BIT_DOWN) !== 0 ? 2 : (mask & BIT_LEFT) !== 0 ? 3 : (mask & BIT_RIGHT) !== 0 ? 4 : 0;
    if (direction === 0) {
      direction = stickDirection(stickX, stickY, STICK_ON);
      if (direction === 0 && this.direction !== 0 && stickDirection(stickX, stickY, STICK_OFF) === this.direction) direction = this.direction;
    }

    if (!this.armed) {
      if (!anyDown && direction === 0) this.armed = true;
      this.previous = mask;
      return;
    }

    if (direction !== this.direction) {
      this.direction = direction;
      const signal = DIRECTIONS[direction];
      if (signal !== null && signal !== undefined) {
        this.nextRepeat = nowMs + PAD_REPEAT_DELAY_MS;
        emit(signal);
      }
    } else if (direction !== 0 && nowMs >= this.nextRepeat) {
      this.nextRepeat = nowMs + PAD_REPEAT_EVERY_MS;
      emit(DIRECTIONS[direction] as PadSignal);
    }
    // a handler may have changed screens and re-armed the tracker: stop reading this poll
    if (!this.armed) {
      this.previous = mask;
      return;
    }

    this.pending |= mask & ~this.previous & CLICK_BITS;
    const released = this.pending & ~mask;
    this.pending &= mask;
    this.previous = mask;
    if (anyDown) this.anyPressed = true;
    const allUp = !anyDown && this.anyPressed;
    if (allUp) this.anyPressed = false;

    if ((released & BIT_MENU) !== 0) emit('menu');
    if (this.armed && (released & BIT_BACK) !== 0) emit('back');
    if (this.armed && (released & BIT_ACCEPT) !== 0) emit('accept');
    if (this.armed && allUp) emit('any');
  }
}
