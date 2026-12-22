import { describe, expect, it, vi } from 'vitest';
import {
  KEY_ACTIONS,
  KEY_CONTROLS,
  classifyKeyDown,
  heldControls,
  isEditableTarget,
  isMetaCode,
  normaliseCode,
} from '../../src/input/keyboard';
import type { KeyEventLike } from '../../src/input/keyboard';
import {
  DEFAULT_GAMEPAD_TUNING,
  GAMEPAD_BUTTON_ACTIONS,
  PAD_BUTTON,
  actionEdges,
  buttonValue,
  isUsablePad,
  mergePad,
  neutralPad,
  pressedButtons,
  readPad,
} from '../../src/input/gamepad';
import type { GamepadLike } from '../../src/input/gamepad';
import { CONTROLS_HELP } from '../../src/input';

// Quick tests, but the default limit is easy to miss on a machine that is busy with other work.
vi.setConfig({ testTimeout: 120_000 });

function key(code: string, extra: Partial<KeyEventLike> = {}): KeyEventLike {
  return { code, key: '', repeat: false, altKey: false, ctrlKey: false, metaKey: false, ...extra };
}

function pad(overrides: { axes?: number[]; buttons?: Record<number, number | boolean>; mapping?: string } = {}): GamepadLike {
  const buttons = Array.from({ length: 17 }, (_, i) => {
    const v = overrides.buttons?.[i];
    if (typeof v === 'boolean') return { pressed: v, value: v ? 1 : 0 };
    if (typeof v === 'number') return { pressed: v > 0.5, value: v };
    return { pressed: false, value: 0 };
  });
  return {
    index: 0,
    connected: true,
    mapping: overrides.mapping ?? 'standard',
    axes: overrides.axes ?? [0, 0, 0, 0],
    buttons,
  };
}

describe('keyboard bindings', () => {
  it('maps the spec keys', () => {
    expect(KEY_CONTROLS).toMatchObject({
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
    expect(KEY_ACTIONS).toEqual({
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
  });

  it('binds every shared action to at least one key, and no key twice', () => {
    const bound = new Set(Object.values(KEY_ACTIONS));
    for (const action of ['cycleCamera', 'toggleAutopilot', 'cycleQuality', 'toggleHud', 'resetCar', 'shiftUp', 'shiftDown', 'cycleDriveMode', 'toggleHeadlights']) {
      expect(bound.has(action as never), action).toBe(true);
    }
    // a key is either a held control or a one-shot action, never both
    for (const code of Object.keys(KEY_ACTIONS)) expect(KEY_CONTROLS[code], code).toBeUndefined();
  });

  it('keeps clear of the keys the HUD owns (M, Esc) and of browser shortcuts', () => {
    for (const code of ['KeyM', 'Escape', 'Tab', 'Enter', 'F5', 'F11', 'F12', 'Backspace']) {
      expect(KEY_ACTIONS[code], code).toBeUndefined();
      expect(KEY_CONTROLS[code], code).toBeUndefined();
      expect(classifyKeyDown(key(code)).kind, code).toBe('ignore');
    }
  });

  it('classifies held controls and one-shot actions', () => {
    expect(classifyKeyDown(key('KeyW'))).toEqual({ kind: 'control', code: 'KeyW', control: 'throttle' });
    expect(classifyKeyDown(key('Space'))).toEqual({ kind: 'control', code: 'Space', control: 'handbrake' });
    expect(classifyKeyDown(key('KeyC'))).toEqual({ kind: 'action', code: 'KeyC', action: 'cycleCamera', repeat: false });
    expect(classifyKeyDown(key('KeyP', { repeat: true }))).toMatchObject({ kind: 'action', repeat: true });
    expect(classifyKeyDown(key('KeyB'))).toEqual({ kind: 'ignore' });
    expect(classifyKeyDown(key('KeyX'))).toEqual({ kind: 'action', code: 'KeyX', action: 'shiftUp', repeat: false });
    expect(classifyKeyDown(key('KeyZ'))).toEqual({ kind: 'action', code: 'KeyZ', action: 'shiftDown', repeat: false });
    expect(classifyKeyDown(key('Period'))).toMatchObject({ kind: 'action', action: 'shiftUp' });
    expect(classifyKeyDown(key('Comma'))).toMatchObject({ kind: 'action', action: 'shiftDown' });
    expect(classifyKeyDown(key('KeyG'))).toMatchObject({ kind: 'action', action: 'cycleDriveMode' });
    expect(classifyKeyDown(key('KeyL'))).toMatchObject({ kind: 'action', action: 'toggleHeadlights' });
    // a held gear key must not rattle through the gearbox
    expect(classifyKeyDown(key('KeyX', { repeat: true }))).toMatchObject({ kind: 'action', repeat: true });
  });

  it('leaves Ctrl, Alt and Cmd chords to the browser but allows Shift', () => {
    expect(classifyKeyDown(key('KeyR', { metaKey: true })).kind).toBe('ignore'); // Cmd+R reload
    expect(classifyKeyDown(key('KeyW', { ctrlKey: true })).kind).toBe('ignore'); // Ctrl+W close
    expect(classifyKeyDown(key('KeyQ', { altKey: true })).kind).toBe('ignore');
    expect(classifyKeyDown(key('KeyW', { shiftKey: true } as Partial<KeyEventLike>)).kind).toBe('control');
  });

  it('ignores IME composition', () => {
    expect(classifyKeyDown(key('KeyA', { isComposing: true })).kind).toBe('ignore');
  });

  it('falls back to `key` when `code` is missing', () => {
    expect(normaliseCode({ code: '', key: 'W' })).toBe('KeyW');
    expect(normaliseCode({ code: 'Unidentified', key: 'ArrowLeft' })).toBe('ArrowLeft');
    expect(normaliseCode({ code: '', key: ' ' })).toBe('Space');
    expect(normaliseCode({ code: '', key: 'é' })).toBe('');
    expect(classifyKeyDown(key('', { key: 'p' }))).toMatchObject({ kind: 'action', action: 'toggleAutopilot' });
    expect(classifyKeyDown(key('', { key: 'X' }))).toMatchObject({ kind: 'action', action: 'shiftUp' });
    expect(classifyKeyDown(key('', { key: 'z' }))).toMatchObject({ kind: 'action', action: 'shiftDown' });
    expect(classifyKeyDown(key('', { key: 'g' }))).toMatchObject({ kind: 'action', action: 'cycleDriveMode' });
    expect(classifyKeyDown(key('', { key: 'L' }))).toMatchObject({ kind: 'action', action: 'toggleHeadlights' });
    expect(classifyKeyDown(key('', { key: '.' }))).toMatchObject({ kind: 'action', action: 'shiftUp' });
    expect(classifyKeyDown(key('', { key: ',' }))).toMatchObject({ kind: 'action', action: 'shiftDown' });
  });

  it('derives held controls from any bound key', () => {
    expect(heldControls(new Set(['KeyW', 'ArrowLeft']))).toEqual({
      throttle: true,
      brake: false,
      left: true,
      right: false,
      handbrake: false,
    });
    expect(heldControls(new Set(['ArrowUp', 'KeyS', 'KeyD', 'Space', 'KeyX']))).toEqual({
      throttle: true,
      brake: true,
      left: false,
      right: true,
      handbrake: true,
    });
  });

  it('recognises Meta keys and editable targets', () => {
    expect(isMetaCode('MetaLeft')).toBe(true);
    expect(isMetaCode('OSRight')).toBe(true);
    expect(isMetaCode('KeyM')).toBe(false);
    expect(isEditableTarget({ tagName: 'INPUT' })).toBe(true);
    expect(isEditableTarget({ tagName: 'textarea' })).toBe(true);
    expect(isEditableTarget({ tagName: 'DIV', isContentEditable: true })).toBe(true);
    expect(isEditableTarget({ tagName: 'CANVAS' })).toBe(false);
    expect(isEditableTarget(null)).toBe(false);
    expect(isEditableTarget('INPUT')).toBe(false);
  });
});

describe('gamepad mapping', () => {
  it('only uses connected pads with the standard mapping', () => {
    expect(isUsablePad(pad())).toBe(true);
    expect(isUsablePad(pad({ mapping: '' }))).toBe(false);
    expect(isUsablePad({ ...pad(), connected: false })).toBe(false);
    expect(isUsablePad(null)).toBe(false);
  });

  it('is neutral at rest, even with a drifting stick', () => {
    expect(readPad(pad({ axes: [0.07, -0.05, 0, 0] }))).toEqual(neutralPad());
    expect(Object.is(readPad(pad()).steer, 0)).toBe(true); // +0, not -0
  });

  it('maps RT to throttle, LT to brake, A to handbrake', () => {
    const p = readPad(pad({ buttons: { [PAD_BUTTON.RT]: 1, [PAD_BUTTON.LT]: 0.5, [PAD_BUTTON.A]: true } }));
    expect(p.throttle).toBe(1);
    expect(p.brake).toBeCloseTo((0.5 - 0.04) / (1 - 0.04 - 0.03), 9);
    expect(p.handbrake).toBe(true);
  });

  it('treats a digital-only trigger as fully pressed', () => {
    const p = pad();
    const digital: GamepadLike = { ...p, buttons: p.buttons.map((b, i) => (i === PAD_BUTTON.RT ? { pressed: true, value: 0 } : b)) };
    expect(buttonValue(digital, PAD_BUTTON.RT)).toBe(1);
    expect(readPad(digital).throttle).toBe(1);
  });

  it('inverts the stick: pushing left steers left (positive)', () => {
    expect(readPad(pad({ axes: [-1, 0, 0, 0] })).steer).toBe(1);
    expect(readPad(pad({ axes: [1, 0, 0, 0] })).steer).toBe(-1);
    const half = readPad(pad({ axes: [-0.55, 0, 0, 0] })).steer;
    const { stickInner, stickOuter, steerExponent } = DEFAULT_GAMEPAD_TUNING;
    expect(half).toBeCloseTo(Math.pow((0.55 - stickInner) / (1 - stickInner - stickOuter), steerExponent), 9);
  });

  it('reads the d-pad as digital steering and tolerates short button arrays', () => {
    const p = readPad(pad({ buttons: { [PAD_BUTTON.DPAD_LEFT]: true } }));
    expect(p.dpadLeft).toBe(true);
    expect(p.dpadRight).toBe(false);
    const stub: GamepadLike = { index: 1, connected: true, mapping: 'standard', axes: [], buttons: [] };
    expect(readPad(stub)).toEqual(neutralPad());
  });

  it('merges pads: strongest trigger and steering win, buttons OR together', () => {
    const merged = mergePad(neutralPad(), { throttle: 0.4, brake: 0, steer: 0.2, handbrake: false, dpadLeft: true, dpadRight: false });
    mergePad(merged, { throttle: 0.1, brake: 0.6, steer: -0.5, handbrake: true, dpadLeft: false, dpadRight: false });
    expect(merged).toEqual({ throttle: 0.4, brake: 0.6, steer: -0.5, handbrake: true, dpadLeft: true, dpadRight: false });
  });

  it('maps face, shoulder and d-pad buttons to actions on the rising edge only', () => {
    const table = new Map(GAMEPAD_BUTTON_ACTIONS.map(([b, a]) => [b, a]));
    expect(table.size).toBe(GAMEPAD_BUTTON_ACTIONS.length); // one action per button
    expect(table.get(PAD_BUTTON.RB)).toBe('shiftUp');
    expect(table.get(PAD_BUTTON.LB)).toBe('shiftDown');
    expect(table.get(PAD_BUTTON.Y)).toBe('cycleCamera');
    expect(table.get(PAD_BUTTON.X)).toBe('toggleAutopilot');
    expect(table.get(PAD_BUTTON.B)).toBe('toggleHud');
    expect(table.get(PAD_BUTTON.DPAD_UP)).toBe('cycleDriveMode');
    expect(table.get(PAD_BUTTON.DPAD_DOWN)).toBe('toggleHeadlights');
    expect(table.get(PAD_BUTTON.VIEW)).toBe('resetCar');
    expect(table.get(PAD_BUTTON.R3)).toBe('cycleQuality');
    // Menu / Options belongs to the HUD's pause menu, Home to the system
    expect(table.has(PAD_BUTTON.MENU)).toBe(false);
    expect(table.has(PAD_BUTTON.HOME)).toBe(false);
    // buttons that drive the car while held are never also actions
    for (const held of [PAD_BUTTON.A, PAD_BUTTON.LT, PAD_BUTTON.RT, PAD_BUTTON.DPAD_LEFT, PAD_BUTTON.DPAD_RIGHT]) expect(table.has(held)).toBe(false);
    const actions = new Set(table.values());
    for (const action of ['shiftUp', 'shiftDown', 'cycleDriveMode', 'toggleHeadlights', 'cycleCamera', 'toggleAutopilot', 'toggleHud', 'resetCar', 'cycleQuality']) {
      expect(actions.has(action as never), action).toBe(true);
    }

    const up = pressedButtons(pad());
    const yDown = pressedButtons(pad({ buttons: { [PAD_BUTTON.Y]: true } }));
    expect(actionEdges(up, yDown)).toEqual(['cycleCamera']);
    expect(actionEdges(yDown, yDown)).toEqual([]); // held: no repeat
    expect(actionEdges(yDown, up)).toEqual([]); // release: nothing
    const several = pressedButtons(pad({ buttons: { [PAD_BUTTON.Y]: true, [PAD_BUTTON.RB]: true, [PAD_BUTTON.X]: true } }));
    expect(actionEdges(up, several)).toEqual(['shiftUp', 'cycleCamera', 'toggleAutopilot']);
    // both bumpers in the same poll: one request each way
    const bumpers = pressedButtons(pad({ buttons: { [PAD_BUTTON.RB]: true, [PAD_BUTTON.LB]: true } }));
    expect(actionEdges(up, bumpers)).toEqual(['shiftUp', 'shiftDown']);
    // the d-pad's up and down are actions; left and right stay steering
    const dpad = pressedButtons(pad({ buttons: { [PAD_BUTTON.DPAD_UP]: true, [PAD_BUTTON.DPAD_LEFT]: true } }));
    expect(actionEdges(up, dpad)).toEqual(['cycleDriveMode']);
    expect(readPad(pad({ buttons: { [PAD_BUTTON.DPAD_UP]: true, [PAD_BUTTON.DPAD_LEFT]: true } })).dpadLeft).toBe(true);
  });
});

describe('CONTROLS_HELP', () => {
  it('documents every keyboard binding', () => {
    const keys = CONTROLS_HELP.flatMap((row) => row.keys);
    for (const label of ['W', 'S', 'A', 'D', '↑', '↓', '←', '→', 'Space', 'C', 'P', 'Q', 'H', 'R', 'X', 'Z', '.', ',', 'G', 'L']) {
      expect(keys).toContain(label);
    }
  });

  it('documents every gamepad action button', () => {
    const buttons = CONTROLS_HELP.flatMap((row) => row.gamepad);
    for (const label of ['RT', 'LT', 'A', 'RB', 'LB', 'Y', 'X', 'B', 'D-pad up', 'D-pad down', 'View', 'R3']) {
      expect(buttons).toContain(label);
    }
    expect(CONTROLS_HELP.map((row) => row.label)).toEqual(expect.arrayContaining(['Shift up', 'Shift down', 'Drive mode', 'Headlights']));
  });
});
