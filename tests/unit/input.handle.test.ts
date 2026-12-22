import { afterEach, describe, expect, it, vi } from 'vitest';
import { createInput, DEFAULT_INPUT_TUNING } from '../../src/input';
import type { GamepadLike } from '../../src/input';
import type { Action, InputHandle } from '../../src/app/types';

// Quick tests, but the default limit is easy to miss on a machine that is busy with other work.
vi.setConfig({ testTimeout: 120_000 });

/** A window stand-in built on Node's EventTarget: enough for keyboard, focus and visibility. */
class FakeDocument extends EventTarget {
  visibilityState: 'visible' | 'hidden' = 'visible';
}
class FakeWindow extends EventTarget {
  readonly document = new FakeDocument();
}

interface KeyInit {
  code?: string;
  key?: string;
  repeat?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
  target?: unknown;
}

function keyEvent(type: 'keydown' | 'keyup', init: KeyInit): Event {
  const event = new Event(type, { cancelable: true });
  Object.assign(event, {
    code: init.code ?? '',
    key: init.key ?? '',
    repeat: init.repeat ?? false,
    metaKey: init.metaKey ?? false,
    ctrlKey: init.ctrlKey ?? false,
    altKey: init.altKey ?? false,
    isComposing: false,
  });
  if (init.target !== undefined) Object.defineProperty(event, 'target', { value: init.target });
  return event;
}

function standardPad(index: number, axes: number[], pressed: Record<number, number | boolean> = {}): GamepadLike {
  return {
    index,
    connected: true,
    mapping: 'standard',
    axes,
    buttons: Array.from({ length: 17 }, (_, i) => {
      const v = pressed[i];
      if (v === undefined || v === false) return { pressed: false, value: 0 };
      if (v === true) return { pressed: true, value: 1 };
      return { pressed: v > 0.5, value: v };
    }),
  };
}

function setup() {
  const win = new FakeWindow();
  let nowMs = 1000;
  let pads: (GamepadLike | null)[] = [];
  const input = createInput(win as unknown as Window, {
    now: () => nowMs,
    getGamepads: () => pads,
  });
  const actions: Action[] = [];
  input.onAction((a) => actions.push(a));
  const press = (code: string, extra: KeyInit = {}) => {
    const e = keyEvent('keydown', { code, ...extra });
    win.dispatchEvent(e);
    return e;
  };
  const release = (code: string, extra: KeyInit = {}) => win.dispatchEvent(keyEvent('keyup', { code, ...extra }));
  /** advance the fake clock and read */
  const readAfter = (ms: number) => {
    nowMs += ms;
    return input.read();
  };
  /** read every 1000/hz ms for `seconds` and return the last value */
  const hold = (seconds: number, hz = 120) => {
    let last = input.read();
    for (let i = 0; i < Math.round(seconds * hz); i++) last = readAfter(1000 / hz);
    return last;
  };
  return {
    win,
    input,
    actions,
    press,
    release,
    readAfter,
    hold,
    setPads: (p: (GamepadLike | null)[]) => {
      pads = p;
    },
  };
}

let current: InputHandle | null = null;
afterEach(() => {
  current?.dispose();
  current = null;
});

describe('createInput — keyboard', () => {
  it('reads neutral controls with nothing pressed', () => {
    const t = setup();
    current = t.input;
    expect(t.input.read()).toEqual({ throttle: 0, brake: 0, steer: 0, handbrake: false });
  });

  it('ramps the throttle up while W is held and releases quickly', () => {
    const t = setup();
    current = t.input;
    t.input.read();
    t.press('KeyW');
    const quarter = t.hold(0.1);
    expect(quarter.throttle).toBeCloseTo(0.1 * DEFAULT_INPUT_TUNING.throttleRise, 6);
    expect(t.hold(0.3).throttle).toBe(1);
    t.release('KeyW');
    expect(t.hold(0.13).throttle).toBe(0);
  });

  it('brakes with S or ↓ and handbrakes with Space', () => {
    const t = setup();
    current = t.input;
    t.input.read();
    t.press('ArrowDown');
    t.press('Space');
    const c = t.hold(0.5);
    expect(c.brake).toBe(1);
    expect(c.handbrake).toBe(true);
    t.release('Space');
    expect(t.readAfter(8).handbrake).toBe(false);
  });

  it('steers left positive with A/←, right negative with D/→, and self-centres', () => {
    const t = setup();
    current = t.input;
    t.input.read();
    t.press('KeyA');
    expect(t.hold(0.5).steer).toBe(1);
    t.release('KeyA');
    expect(t.hold(0.3).steer).toBe(0);
    t.press('ArrowRight');
    expect(t.hold(0.5).steer).toBe(-1);
    t.press('ArrowLeft'); // both held: back to centre
    expect(t.hold(0.5).steer).toBe(0);
  });

  it('keeps a control held while another bound key for it is still down', () => {
    const t = setup();
    current = t.input;
    t.input.read();
    t.press('KeyW');
    t.press('ArrowUp');
    t.release('KeyW');
    expect(t.hold(0.5).throttle).toBe(1);
  });

  it('prevents the default for game keys (no page scroll) but not for others', () => {
    const t = setup();
    current = t.input;
    expect(t.press('ArrowDown').defaultPrevented).toBe(true);
    expect(t.press('Space').defaultPrevented).toBe(true);
    expect(t.press('KeyC').defaultPrevented).toBe(true);
    expect(t.press('KeyX').defaultPrevented).toBe(true);
    expect(t.press('KeyB').defaultPrevented).toBe(false);
    expect(t.press('KeyR', { metaKey: true }).defaultPrevented).toBe(false); // Cmd+R still reloads
  });

  it('fires actions once per press, ignoring auto-repeat and chords', () => {
    const t = setup();
    current = t.input;
    t.press('KeyC');
    t.press('KeyC', { repeat: true });
    t.press('KeyC', { repeat: true });
    t.press('KeyP');
    t.press('KeyQ');
    t.press('KeyH');
    t.press('KeyR');
    t.press('KeyR', { ctrlKey: true });
    expect(t.actions).toEqual(['cycleCamera', 'toggleAutopilot', 'cycleQuality', 'toggleHud', 'resetCar']);
  });

  it('fires the gear, drive-mode and headlight actions from the keyboard', () => {
    const t = setup();
    current = t.input;
    t.press('KeyX');
    t.press('KeyX', { repeat: true }); // held: one request only
    t.press('KeyZ');
    t.press('Period');
    t.press('Comma');
    t.press('KeyG');
    t.press('KeyL');
    t.press('KeyG', { metaKey: true }); // Cmd+G (find next) is the browser's
    expect(t.actions).toEqual(['shiftUp', 'shiftDown', 'shiftUp', 'shiftDown', 'cycleDriveMode', 'toggleHeadlights']);
    // gear keys never touch the driving controls
    expect(t.hold(0.3)).toEqual({ throttle: 0, brake: 0, steer: 0, handbrake: false });
  });

  it('ignores keys typed into text fields', () => {
    const t = setup();
    current = t.input;
    t.input.read();
    t.press('KeyW', { target: { tagName: 'INPUT' } });
    t.press('KeyC', { target: { tagName: 'TEXTAREA' } });
    expect(t.hold(0.5).throttle).toBe(0);
    expect(t.actions).toEqual([]);
  });

  it('releases held keys on blur, when the tab is hidden, and when Cmd is pressed', () => {
    const t = setup();
    current = t.input;
    t.input.read();

    t.press('KeyW');
    t.win.dispatchEvent(new Event('blur'));
    expect(t.hold(0.3).throttle).toBe(0);

    t.press('KeyW');
    t.win.document.visibilityState = 'hidden';
    t.win.document.dispatchEvent(new Event('visibilitychange'));
    t.win.document.visibilityState = 'visible';
    expect(t.hold(0.3).throttle).toBe(0);

    // macOS: hold W, press Cmd, release W → no keyup for W arrives.
    t.press('KeyW');
    t.press('MetaLeft', { metaKey: true });
    expect(t.hold(0.3).throttle).toBe(0);
  });

  it('isolates a throwing action listener from the others', () => {
    const t = setup();
    current = t.input;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    t.input.onAction(() => {
      throw new Error('boom');
    });
    const late: Action[] = [];
    t.input.onAction((a) => late.push(a));
    t.press('KeyC');
    expect(t.actions).toEqual(['cycleCamera']);
    expect(late).toEqual(['cycleCamera']);
    expect(errors).toHaveBeenCalledTimes(1);
    errors.mockRestore();
  });

  it('dispose() detaches listeners and neutralises reads', () => {
    const t = setup();
    t.input.read();
    t.press('KeyW');
    t.input.dispose();
    t.input.dispose(); // idempotent
    t.press('KeyC');
    expect(t.actions).toEqual([]);
    expect(t.readAfter(100)).toEqual({ throttle: 0, brake: 0, steer: 0, handbrake: false });
  });
});

describe('createInput — gamepad', () => {
  it('reads triggers and the stick from a standard pad', () => {
    const t = setup();
    current = t.input;
    t.setPads([standardPad(0, [-1, 0, 0, 0], { 7: 1, 6: 0.3 })]);
    const c = t.hold(0.3);
    expect(c.throttle).toBe(1);
    expect(c.brake).toBeGreaterThan(0.2);
    expect(c.steer).toBeCloseTo(1, 3); // smoothed, settles within a few time constants
  });

  it('smooths the stick lightly (one short time constant) and returns to an exact zero', () => {
    const t = setup();
    current = t.input;
    t.input.read();
    t.setPads([standardPad(0, [-1, 0, 0, 0])]);
    const first = t.readAfter(1000 / 120);
    expect(first.steer).toBeGreaterThan(0.2);
    expect(first.steer).toBeLessThan(0.4);
    t.setPads([standardPad(0, [0, 0, 0, 0])]);
    expect(t.hold(0.5).steer).toBe(0);
  });

  it('fires pad actions on the rising edge, after the current task (microtask)', async () => {
    const t = setup();
    current = t.input;
    t.setPads([standardPad(0, [0, 0, 0, 0])]);
    t.input.read(); // baseline
    t.setPads([standardPad(0, [0, 0, 0, 0], { 3: true })]);
    t.readAfter(8);
    expect(t.actions).toEqual([]); // not inside read()
    await Promise.resolve();
    expect(t.actions).toEqual(['cycleCamera']);
    t.readAfter(8); // still held
    await Promise.resolve();
    expect(t.actions).toEqual(['cycleCamera']);
  });

  it('fires gear requests from the bumpers and modes from the d-pad, without steering', async () => {
    const t = setup();
    current = t.input;
    t.setPads([standardPad(0, [0, 0, 0, 0])]);
    t.input.read(); // baseline
    t.setPads([standardPad(0, [0, 0, 0, 0], { 5: true })]); // RB
    t.readAfter(8);
    await Promise.resolve();
    t.setPads([standardPad(0, [0, 0, 0, 0], { 4: true })]); // LB
    t.readAfter(8);
    await Promise.resolve();
    t.setPads([standardPad(0, [0, 0, 0, 0], { 12: true })]); // d-pad up
    const up = t.readAfter(8);
    await Promise.resolve();
    t.setPads([standardPad(0, [0, 0, 0, 0], { 13: true })]); // d-pad down
    const down = t.readAfter(8);
    await Promise.resolve();
    expect(t.actions).toEqual(['shiftUp', 'shiftDown', 'cycleDriveMode', 'toggleHeadlights']);
    expect(up.steer).toBe(0);
    expect(down.steer).toBe(0);
  });

  it('can be switched off for menus: neutral controls, no actions, and a clean start afterwards', async () => {
    const t = setup();
    current = t.input;
    t.input.read();
    t.press('KeyW');
    t.press('ArrowLeft');
    expect(t.hold(0.5)).toMatchObject({ throttle: 1, steer: 1 });
    expect(t.input.enabled).toBe(true);
    t.input.setEnabled(false);
    expect(t.input.enabled).toBe(false);
    expect(t.readAfter(8)).toEqual({ throttle: 0, brake: 0, steer: 0, handbrake: false });
    // keys and pad buttons pressed while off do nothing, and are not scroll-blocked either
    expect(t.press('KeyC').defaultPrevented).toBe(false);
    t.press('KeyS');
    t.setPads([standardPad(0, [-1, 0, 0, 0], { 7: 1 })]);
    t.readAfter(8);
    t.setPads([standardPad(0, [-1, 0, 0, 0], { 7: 1, 3: true, 5: true })]);
    expect(t.readAfter(8)).toEqual({ throttle: 0, brake: 0, steer: 0, handbrake: false });
    await Promise.resolve();
    expect(t.actions).toEqual([]);
    // back on: W was held when the menu opened, but the car does not lurch — keys start afresh,
    // and the pad buttons still held from the menu do not fire
    t.input.setEnabled(true);
    t.setPads([standardPad(0, [0, 0, 0, 0], { 3: true, 5: true })]);
    const first = t.readAfter(8);
    expect(first).toEqual({ throttle: 0, brake: 0, steer: 0, handbrake: false });
    await Promise.resolve();
    expect(t.actions).toEqual([]);
    t.setPads([standardPad(0, [0, 0, 0, 0])]);
    t.readAfter(8);
    t.setPads([standardPad(0, [0, 0, 0, 0], { 3: true })]);
    t.readAfter(8);
    await Promise.resolve();
    expect(t.actions).toEqual(['cycleCamera']);
    t.press('KeyW');
    expect(t.hold(0.5).throttle).toBe(1);
  });

  it('does not fire for a button already held when the pad first appears', async () => {
    const t = setup();
    current = t.input;
    t.input.read();
    t.setPads([standardPad(0, [0, 0, 0, 0], { 2: true })]);
    t.readAfter(8);
    await Promise.resolve();
    expect(t.actions).toEqual([]);
  });

  it('ignores non-standard pads and survives a throwing gamepad source', () => {
    const win = new FakeWindow();
    let calls = 0;
    const input = createInput(win as unknown as Window, {
      now: () => 0,
      getGamepads: () => {
        calls += 1;
        throw new Error('SecurityError');
      },
    });
    current = input;
    expect(input.read()).toEqual({ throttle: 0, brake: 0, steer: 0, handbrake: false });
    input.read();
    expect(calls).toBe(1); // stopped asking after the first failure

    const t = setup();
    const odd = { ...standardPad(0, [-1, 0, 0, 0], { 7: 1 }), mapping: '' };
    t.setPads([odd]);
    expect(t.hold(0.2)).toEqual({ throttle: 0, brake: 0, steer: 0, handbrake: false });
    t.input.dispose();
  });

  it('merges keyboard and pad: max of pedals, dominant steering, OR of handbrake', () => {
    const t = setup();
    current = t.input;
    t.input.read();
    t.setPads([standardPad(0, [0.6, 0, 0, 0], { 7: 0.5, 0: true })]); // stick right
    t.press('KeyW');
    t.press('KeyA'); // keyboard left
    const c = t.hold(0.6);
    expect(c.throttle).toBe(1);
    expect(c.handbrake).toBe(true);
    expect(c.steer).toBe(1); // full keyboard left outweighs a partial right stick
  });

  it('steers with the d-pad through the keyboard ramp', () => {
    const t = setup();
    current = t.input;
    t.input.read();
    t.setPads([standardPad(0, [0, 0, 0, 0], { 15: true })]);
    expect(t.hold(0.2).steer).toBeCloseTo(-0.2 * DEFAULT_INPUT_TUNING.keyboardSteer.steerIn, 1);
    expect(t.hold(0.3).steer).toBe(-1);
  });
});
