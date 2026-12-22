import { describe, expect, it } from 'vitest';
import { DRIVING_KEY_CODES, keyCode, keyHeldBack, keyIntent, type HudScreen, type KeyLike } from '../../src/hud/keys';

function key(code: string, extra: Partial<KeyLike> = {}): KeyLike {
  return { code, key: '', repeat: false, altKey: false, ctrlKey: false, metaKey: false, ...extra };
}

const SCREENS: readonly HudScreen[] = ['title-loading', 'title-ready', 'title-error', 'drive', 'paused', 'lost'];
const GAME_KEYS = ['KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space', 'KeyC', 'KeyP', 'KeyR', 'KeyQ'];

describe('hud/keys — the HUD\'s own keys', () => {
  it('pauses and resumes with Esc', () => {
    expect(keyIntent('drive', key('Escape'))).toBe('pause');
    expect(keyIntent('paused', key('Escape'))).toBe('resume');
  });

  it('toggles sound with M while driving, paused or loading', () => {
    expect(keyIntent('drive', key('KeyM'))).toBe('toggleMute');
    expect(keyIntent('paused', key('KeyM'))).toBe('toggleMute');
    expect(keyIntent('title-loading', key('KeyM'))).toBe('toggleMute');
    expect(keyIntent('title-error', key('KeyM'))).toBe('toggleMute');
  });

  it('cycles the display with H while driving only', () => {
    expect(keyIntent('drive', key('KeyH'))).toBe('cycleDisplay');
    expect(keyIntent('paused', key('KeyH'))).toBeNull();
    expect(keyIntent('title-loading', key('KeyH'))).toBeNull();
    expect(keyIntent('lost', key('KeyH'))).toBeNull();
  });

  it('gives H back when the app wants the key', () => {
    expect(keyIntent('drive', key('KeyH'), { displayKey: false })).toBeNull();
    expect(keyIntent('drive', key('KeyH'), { displayKey: true })).toBe('cycleDisplay');
    // the other keys are unaffected
    expect(keyIntent('drive', key('KeyM'), { displayKey: false })).toBe('toggleMute');
    expect(keyIntent('drive', key('Escape'), { displayKey: false })).toBe('pause');
  });

  it('has no use for the driving keys while driving', () => {
    for (const code of GAME_KEYS) expect(keyIntent('drive', key(code))).toBeNull();
  });

  it('ignores auto-repeat, so a held key toggles once', () => {
    for (const code of ['Escape', 'KeyM', 'KeyH']) {
      expect(keyIntent('drive', key(code, { repeat: true }))).toBeNull();
    }
    expect(keyIntent('paused', key('Escape', { repeat: true }))).toBeNull();
    expect(keyIntent('title-ready', key('KeyW', { repeat: true }))).toBeNull();
  });

  it('leaves browser and system chords alone on every screen', () => {
    for (const screen of SCREENS) {
      expect(keyIntent(screen, key('KeyM', { metaKey: true }))).toBeNull();
      expect(keyIntent(screen, key('KeyH', { ctrlKey: true }))).toBeNull();
      expect(keyIntent(screen, key('Escape', { altKey: true }))).toBeNull();
      expect(keyIntent(screen, key('KeyR', { metaKey: true }))).toBeNull(); // Cmd+R reloads
      expect(keyIntent(screen, key('ArrowLeft', { altKey: true }))).toBeNull(); // Alt+Left goes back
      expect(keyIntent(screen, key('KeyA', { isComposing: true }))).toBeNull();
    }
  });
});

describe('hud/keys — the pause menu', () => {
  it('moves with the arrows, and with W, A, S and D', () => {
    expect(keyIntent('paused', key('ArrowUp'))).toBe('navUp');
    expect(keyIntent('paused', key('KeyW'))).toBe('navUp');
    expect(keyIntent('paused', key('ArrowDown'))).toBe('navDown');
    expect(keyIntent('paused', key('KeyS'))).toBe('navDown');
    expect(keyIntent('paused', key('ArrowLeft'))).toBe('navLeft');
    expect(keyIntent('paused', key('KeyA'))).toBe('navLeft');
    expect(keyIntent('paused', key('ArrowRight'))).toBe('navRight');
    expect(keyIntent('paused', key('KeyD'))).toBe('navRight');
  });

  it('keeps moving while an arrow is held', () => {
    expect(keyIntent('paused', key('ArrowRight', { repeat: true }))).toBe('navRight');
    expect(keyIntent('paused', key('ArrowDown', { repeat: true }))).toBe('navDown');
  });

  it('walks the controls with Tab and Shift+Tab', () => {
    expect(keyIntent('paused', key('Tab'))).toBe('navNext');
    expect(keyIntent('paused', key('Tab', { shiftKey: true }))).toBe('navPrev');
    expect(keyIntent('drive', key('Tab'))).toBeNull();
  });

  it('leaves Enter and Space to the focused control, and has no use for the game\'s action keys', () => {
    for (const code of ['Enter', 'Space', 'KeyC', 'KeyP', 'KeyR', 'KeyQ']) expect(keyIntent('paused', key(code))).toBeNull();
  });

  it('uses the arrows for nothing outside the menu', () => {
    for (const screen of ['drive', 'title-loading', 'title-error', 'lost'] as const) {
      expect(keyIntent(screen, key('ArrowUp'))).toBeNull();
      expect(keyIntent(screen, key('ArrowLeft'))).toBeNull();
    }
  });
});

describe('hud/keys — "press any key to drive"', () => {
  it('starts on any ordinary key', () => {
    for (const code of ['KeyW', 'Space', 'Enter', 'ArrowUp', 'KeyM', 'KeyH', 'KeyP', 'Digit1', 'KeyZ', 'Backspace']) {
      expect(keyIntent('title-ready', key(code))).toBe('start');
    }
  });

  it('does not start on modifiers, lock keys, Tab, function keys or media keys', () => {
    for (const code of ['ShiftLeft', 'ControlRight', 'AltLeft', 'MetaLeft', 'CapsLock', 'Tab', 'F5', 'F11', 'AudioVolumeUp', 'PrintScreen']) {
      expect(keyIntent('title-ready', key(code))).toBeNull();
    }
    expect(keyIntent('title-ready', key('', { key: 'Shift' }))).toBeNull();
    expect(keyIntent('title-ready', key('', { key: '' }))).toBeNull();
  });

  it('does not start on Esc — that key means pause everywhere else', () => {
    expect(keyIntent('title-ready', key('Escape'))).toBeNull();
  });

  it('does not start while loading or after a loading error', () => {
    expect(keyIntent('title-loading', key('KeyW'))).toBeNull();
    expect(keyIntent('title-loading', key('Enter'))).toBeNull();
    expect(keyIntent('title-error', key('KeyW'))).not.toBe('start');
    expect(keyIntent('title-error', key('Space'))).not.toBe('start');
  });
});

describe('hud/keys — screens with one thing to do', () => {
  it('confirms with Enter or Space: Retry after a loading error, Continue after a graphics reset', () => {
    for (const code of ['Enter', 'NumpadEnter', 'Space']) {
      expect(keyIntent('title-error', key(code))).toBe('confirm');
      expect(keyIntent('lost', key(code))).toBe('confirm');
    }
    expect(keyIntent('lost', key('Enter', { repeat: true }))).toBeNull();
    expect(keyIntent('title-error', key('Enter', { repeat: true }))).toBeNull();
  });

  it('does nothing else while the graphics-reset overlay is up', () => {
    for (const code of ['Escape', 'KeyM', 'KeyH', 'KeyW', 'Tab']) expect(keyIntent('lost', key(code))).toBeNull();
  });
});

describe('hud/keys — what is held back from the game', () => {
  it('holds back every key-down on every screen of the HUD\'s own, whatever the key', () => {
    for (const screen of SCREENS) {
      if (screen === 'drive') continue;
      for (const code of [...GAME_KEYS, 'KeyM', 'KeyH', 'Escape', 'Enter', 'ShiftLeft', 'F5', 'KeyZ']) {
        expect(keyHeldBack(screen, key(code))).toBe(true);
        expect(keyHeldBack(screen, key(code, { repeat: true }))).toBe(true);
        expect(keyHeldBack(screen, key(code, { metaKey: true }))).toBe(true);
      }
    }
  });

  it('while driving holds back only the HUD\'s own keys', () => {
    for (const code of GAME_KEYS) {
      expect(keyHeldBack('drive', key(code))).toBe(false);
      expect(keyHeldBack('drive', key(code, { repeat: true }))).toBe(false);
    }
    for (const code of ['KeyM', 'KeyH', 'Escape']) {
      expect(keyHeldBack('drive', key(code))).toBe(true);
      // a held key is acted on once, but its repeats are not the game's either
      expect(keyIntent('drive', key(code, { repeat: true }))).toBeNull();
      expect(keyHeldBack('drive', key(code, { repeat: true }))).toBe(true);
    }
    // with H left to the app, H travels on
    expect(keyHeldBack('drive', key('KeyH'), { displayKey: false })).toBe(false);
    expect(keyHeldBack('drive', key('KeyM'), { displayKey: false })).toBe(true);
    // browser and system chords are nobody's business
    expect(keyHeldBack('drive', key('KeyM', { metaKey: true }))).toBe(false);
    expect(keyHeldBack('drive', key('KeyH', { ctrlKey: true }))).toBe(false);
    expect(keyHeldBack('drive', key('Escape', { isComposing: true }))).toBe(false);
  });

  it('the key that dismisses the title is held back like any other', () => {
    expect(keyIntent('title-ready', key('KeyP'))).toBe('start');
    expect(keyHeldBack('title-ready', key('KeyP'))).toBe(true);
  });
});

describe('hud/keys — key codes', () => {
  it('prefers the physical code', () => {
    expect(keyCode({ code: 'KeyM', key: 'm' })).toBe('KeyM');
    // on a Dvorak layout the M key types something else; the physical key still counts
    expect(keyCode({ code: 'KeyM', key: 'q' })).toBe('KeyM');
  });

  it('falls back to the typed key when the code is missing', () => {
    expect(keyCode({ code: '', key: 'm' })).toBe('KeyM');
    expect(keyCode({ code: 'Unidentified', key: 'H' })).toBe('KeyH');
    expect(keyCode({ code: '', key: 'Escape' })).toBe('Escape');
    expect(keyCode({ code: '', key: 'Esc' })).toBe('Escape');
    expect(keyCode({ code: '', key: 'ArrowDown' })).toBe('ArrowDown');
    expect(keyCode({ code: '', key: 'Down' })).toBe('ArrowDown');
    expect(keyCode({ code: '', key: ' ' })).toBe('Space');
    expect(keyCode({ code: '', key: 'Enter' })).toBe('Enter');
    expect(keyCode({ code: '', key: 'x' })).toBe('');
    expect(keyIntent('drive', key('', { key: 'Escape' }))).toBe('pause');
    expect(keyIntent('paused', key('', { key: 'ArrowDown' }))).toBe('navDown');
  });

  it('knows which keys mean the player is driving', () => {
    expect(DRIVING_KEY_CODES.has('KeyW')).toBe(true);
    expect(DRIVING_KEY_CODES.has('ArrowLeft')).toBe(true);
    expect(DRIVING_KEY_CODES.has('KeyM')).toBe(false);
    expect(DRIVING_KEY_CODES.has('Escape')).toBe(false);
  });
});
