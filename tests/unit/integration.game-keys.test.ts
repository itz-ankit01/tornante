/**
 * The game's own keys (src/app/game-keys.ts): 1–8 views, B held to look back, T, N, Enter.
 */
import { describe, expect, it, vi } from 'vitest';
import { bindGameKeys, gameKeyFor, type GameKeyEvent, type GameKeyHandlers } from '../../src/app/game-keys';

const key = (code: string, extra: Partial<GameKeyEvent> = {}): GameKeyEvent => ({ code, key: '', repeat: false, altKey: false, ctrlKey: false, metaKey: false, ...extra });

describe('game keys', () => {
  it('map 1 to 8 on the number row and the keypad to the eight views', () => {
    const views = ['chase', 'cockpit', 'bonnet', 'left', 'right', 'front', 'top', 'roadside'];
    views.forEach((view, i) => {
      expect(gameKeyFor(key(`Digit${i + 1}`))).toEqual({ kind: 'view', view });
      expect(gameKeyFor(key(`Numpad${i + 1}`))).toEqual({ kind: 'view', view });
    });
    expect(gameKeyFor(key('Digit9'))).toBeNull();
    expect(gameKeyFor(key('Digit0'))).toBeNull();
  });

  it('know B, T, N and Enter, and fall back to the key name without a code', () => {
    expect(gameKeyFor(key('KeyB'))).toEqual({ kind: 'lookBack' });
    expect(gameKeyFor(key('KeyT'))).toEqual({ kind: 'trial' });
    expect(gameKeyFor(key('KeyN'))).toEqual({ kind: 'map' });
    expect(gameKeyFor(key('Enter'))).toEqual({ kind: 'confirm' });
    expect(gameKeyFor(key('NumpadEnter'))).toEqual({ kind: 'confirm' });
    expect(gameKeyFor(key('', { key: '3' }))).toEqual({ kind: 'view', view: 'bonnet' });
    expect(gameKeyFor(key('Unidentified', { key: 'T' }))).toEqual({ kind: 'trial' });
  });

  it('leave chords, IME composition and the driving keys alone', () => {
    expect(gameKeyFor(key('Digit1', { metaKey: true }))).toBeNull();
    expect(gameKeyFor(key('KeyT', { ctrlKey: true }))).toBeNull();
    expect(gameKeyFor(key('KeyN', { altKey: true }))).toBeNull();
    expect(gameKeyFor(key('KeyB', { isComposing: true }))).toBeNull();
    for (const code of ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyC', 'KeyP', 'KeyQ', 'KeyH', 'KeyR', 'KeyX', 'KeyZ', 'KeyG', 'KeyL', 'KeyM', 'Escape', 'Space']) {
      expect(gameKeyFor(key(code)), code).toBeNull();
    }
  });
});

/** A window enough for bindGameKeys: listeners for key events, blur, and a document with visibility. */
function fakeTarget() {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  return {
    addEventListener(type: string, cb: (event: unknown) => void) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    removeEventListener(type: string, cb: (event: unknown) => void) {
      listeners.get(type)?.delete(cb);
    },
    emit(type: string, event: unknown = {}) {
      for (const cb of [...(listeners.get(type) ?? [])]) cb(event);
    },
  };
}

function fakeWindow() {
  const doc = Object.assign(fakeTarget(), { visibilityState: 'visible' as 'visible' | 'hidden' });
  const win = Object.assign(fakeTarget(), { document: doc });
  const press = (type: 'keydown' | 'keyup', code: string, extra: Record<string, unknown> = {}) => {
    const event = {
      code,
      key: '',
      repeat: false,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      target: null,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...extra,
    };
    win.emit(type, event);
    return event;
  };
  return { win: win as unknown as Window, raw: win, doc, press };
}

function handlers(confirmResult = false) {
  return {
    view: vi.fn(),
    lookBack: vi.fn(),
    trial: vi.fn(),
    map: vi.fn(),
    photo: vi.fn(),
    garage: vi.fn(),
    confirm: vi.fn(() => confirmResult),
  } satisfies GameKeyHandlers;
}

describe('bindGameKeys', () => {
  it('selects views and starts the trial and the map once per press', () => {
    const { win, press } = fakeWindow();
    const h = handlers();
    const stop = bindGameKeys(win, h);
    press('keydown', 'Digit4');
    press('keydown', 'Digit4', { repeat: true });
    press('keydown', 'KeyT');
    press('keydown', 'KeyN');
    expect(h.view).toHaveBeenCalledTimes(1);
    expect(h.view).toHaveBeenCalledWith('left');
    expect(h.trial).toHaveBeenCalledTimes(1);
    expect(h.map).toHaveBeenCalledTimes(1);
    stop();
    press('keydown', 'Digit5');
    expect(h.view).toHaveBeenCalledTimes(1);
  });

  it('looks back while B is held, through auto-repeat, and lets go on key-up, blur or a hidden tab', () => {
    const { win, raw, doc, press } = fakeWindow();
    const h = handlers();
    bindGameKeys(win, h);
    press('keydown', 'KeyB');
    press('keydown', 'KeyB', { repeat: true });
    expect(h.lookBack.mock.calls).toEqual([[true]]);
    press('keyup', 'KeyB');
    expect(h.lookBack.mock.calls).toEqual([[true], [false]]);
    press('keydown', 'KeyB');
    raw.emit('blur');
    expect(h.lookBack.mock.calls.at(-1)).toEqual([false]);
    press('keydown', 'KeyB');
    doc.visibilityState = 'hidden';
    doc.emit('visibilitychange');
    expect(h.lookBack.mock.calls.at(-1)).toEqual([false]);
    expect(h.lookBack).toHaveBeenCalledTimes(6);
  });

  it('cancels the browser\'s Enter only when the game used it', () => {
    const idle = fakeWindow();
    bindGameKeys(idle.win, handlers(false));
    expect(idle.press('keydown', 'Enter').defaultPrevented).toBe(false);
    const open = fakeWindow();
    bindGameKeys(open.win, handlers(true));
    expect(open.press('keydown', 'Enter').defaultPrevented).toBe(true);
  });

  it('ignores keys typed into a text field', () => {
    const { win, press } = fakeWindow();
    const h = handlers();
    bindGameKeys(win, h);
    press('keydown', 'Digit2', { target: { tagName: 'INPUT', type: 'text' } });
    expect(h.view).not.toHaveBeenCalled();
  });
});
