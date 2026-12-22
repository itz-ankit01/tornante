import { describe, expect, it } from 'vitest';
import { PAD_BUTTON, PAD_REPEAT_DELAY_MS, PAD_REPEAT_EVERY_MS, PadTracker, STICK_OFF, STICK_ON, type PadLike, type PadSignal } from '../../src/hud/pad';

/** A standard-layout pad whose buttons and stick the test moves by hand. */
function makePad(mapping = 'standard'): { pad: PadLike; buttons: { pressed: boolean; value?: number }[]; axes: number[] } {
  const buttons = Array.from({ length: 17 }, () => ({ pressed: false }) as { pressed: boolean; value?: number });
  const axes = [0, 0, 0, 0];
  return { pad: { connected: true, mapping, buttons, axes }, buttons, axes };
}

/** Drives a tracker poll by poll, 50 ms apart, collecting what it emits. */
function harness(pads: (PadLike | null)[]): { tracker: PadTracker; poll(times?: number): PadSignal[]; signals: PadSignal[]; now(): number } {
  const tracker = new PadTracker();
  const signals: PadSignal[] = [];
  let now = 1000;
  return {
    tracker,
    signals,
    now: () => now,
    poll(times = 1): PadSignal[] {
      const before = signals.length;
      for (let i = 0; i < times; i++) {
        now += 50;
        tracker.poll(pads, now, (signal) => signals.push(signal));
      }
      return signals.slice(before);
    },
  };
}

describe('hud/pad — clicks', () => {
  it('fires accept, back and menu on the release, not on the press', () => {
    const { pad, buttons } = makePad();
    const h = harness([pad]);
    h.poll(); // at rest: armed
    for (const [index, signal] of [[PAD_BUTTON.ACCEPT, 'accept'], [PAD_BUTTON.BACK, 'back'], [PAD_BUTTON.MENU, 'menu']] as const) {
      buttons[index]!.pressed = true;
      expect(h.poll(3)).toEqual([]);
      buttons[index]!.pressed = false;
      expect(h.poll()).toEqual([signal, 'any']);
      expect(h.poll(3)).toEqual([]);
    }
  });

  it('ignores whatever was held when listening began, until it has been let go', () => {
    const { pad, buttons } = makePad();
    buttons[PAD_BUTTON.ACCEPT]!.pressed = true; // say, the handbrake
    const h = harness([pad]);
    expect(h.poll(4)).toEqual([]);
    buttons[PAD_BUTTON.ACCEPT]!.pressed = false;
    expect(h.poll(2)).toEqual([]); // that release is not a click
    buttons[PAD_BUTTON.ACCEPT]!.pressed = true;
    h.poll();
    buttons[PAD_BUTTON.ACCEPT]!.pressed = false;
    expect(h.poll()).toEqual(['accept', 'any']);
  });

  it('forgets held buttons again after a re-arm (a change of screen)', () => {
    const { pad, buttons } = makePad();
    const h = harness([pad]);
    h.poll();
    buttons[PAD_BUTTON.MENU]!.pressed = true;
    h.poll();
    h.tracker.rearm();
    buttons[PAD_BUTTON.MENU]!.pressed = false;
    expect(h.poll(3)).toEqual([]);
  });

  it('reads analogue buttons by value as well as by the pressed flag', () => {
    const { pad, buttons } = makePad();
    const h = harness([pad]);
    h.poll();
    buttons[PAD_BUTTON.ACCEPT]!.value = 0.9;
    h.poll();
    buttons[PAD_BUTTON.ACCEPT]!.value = 0.1;
    expect(h.poll()).toEqual(['accept', 'any']);
  });

  it('answers "press any button" once everything is released, for any pad at all', () => {
    const odd = makePad(''); // a pad with no standard mapping: its button numbers mean nothing
    const h = harness([null, odd.pad]);
    h.poll();
    odd.buttons[0]!.pressed = true;
    odd.buttons[9]!.pressed = true;
    expect(h.poll(2)).toEqual([]);
    odd.buttons[0]!.pressed = false;
    expect(h.poll()).toEqual([]); // one is still down
    odd.buttons[9]!.pressed = false;
    expect(h.poll()).toEqual(['any']); // and never accept or menu: the numbering is unknown
  });

  it('stops reading a poll when a handler re-arms it (the screen changed under the button)', () => {
    const { pad, buttons } = makePad();
    const tracker = new PadTracker();
    const seen: PadSignal[] = [];
    tracker.poll([pad], 0, () => undefined);
    buttons[PAD_BUTTON.MENU]!.pressed = true;
    buttons[PAD_BUTTON.ACCEPT]!.pressed = true;
    tracker.poll([pad], 50, () => undefined);
    buttons[PAD_BUTTON.MENU]!.pressed = false;
    buttons[PAD_BUTTON.ACCEPT]!.pressed = false;
    tracker.poll([pad], 100, (signal) => {
      seen.push(signal);
      tracker.rearm(); // as the HUD does when the menu opens
    });
    expect(seen).toEqual(['menu']);
  });
});

describe('hud/pad — directions', () => {
  it('fires on the press of the D-pad and repeats while it is held', () => {
    const { pad, buttons } = makePad();
    const h = harness([pad]);
    h.poll();
    buttons[PAD_BUTTON.DOWN]!.pressed = true;
    expect(h.poll()).toEqual(['down']);
    // nothing more until the repeat delay has passed, then at the repeat rate
    const quiet = Math.floor(PAD_REPEAT_DELAY_MS / 50) - 1;
    expect(h.poll(quiet)).toEqual([]);
    const repeats = h.poll(Math.ceil((PAD_REPEAT_EVERY_MS * 4) / 50) + 1);
    expect(repeats.length).toBeGreaterThanOrEqual(3);
    expect(repeats.length).toBeLessThanOrEqual(5);
    expect(new Set(repeats)).toEqual(new Set(['down']));
    buttons[PAD_BUTTON.DOWN]!.pressed = false;
    expect(h.poll(3)).toEqual(['any']); // the D-pad is a button too
  });

  it('reads all four directions', () => {
    const { pad, buttons } = makePad();
    const h = harness([pad]);
    h.poll();
    for (const [index, signal] of [[PAD_BUTTON.UP, 'up'], [PAD_BUTTON.DOWN, 'down'], [PAD_BUTTON.LEFT, 'left'], [PAD_BUTTON.RIGHT, 'right']] as const) {
      buttons[index]!.pressed = true;
      expect(h.poll()).toEqual([signal]);
      buttons[index]!.pressed = false;
      h.poll();
    }
  });

  it('takes the left stick pushed most of the way, with hysteresis', () => {
    const { pad, axes } = makePad();
    const h = harness([pad]);
    h.poll();
    axes[1] = STICK_ON - 0.05;
    expect(h.poll()).toEqual([]);
    axes[1] = STICK_ON + 0.05;
    expect(h.poll()).toEqual(['down']);
    // wobbling between the two thresholds neither releases nor fires again
    axes[1] = (STICK_ON + STICK_OFF) / 2;
    expect(h.poll()).toEqual([]);
    axes[1] = STICK_OFF - 0.05;
    h.poll();
    axes[1] = (STICK_ON + STICK_OFF) / 2;
    expect(h.poll()).toEqual([]); // released: half way is not enough to engage
    axes[0] = -1;
    axes[1] = 0.2;
    expect(h.poll()).toEqual(['left']);
    axes[0] = 0;
    axes[1] = -1;
    expect(h.poll()).toEqual(['up']);
    // a stick is not a button: letting go of it is not "any button"
    axes[1] = 0;
    expect(h.poll(2)).toEqual([]);
  });

  it('does not navigate with a stick that was already deflected when listening began', () => {
    const { pad, axes } = makePad();
    axes[0] = 1; // steering hard right as the menu opens
    const h = harness([pad]);
    expect(h.poll(5)).toEqual([]);
    axes[0] = 0;
    h.poll();
    axes[0] = 1;
    expect(h.poll()).toEqual(['right']);
  });
});

describe('hud/pad — pads', () => {
  it('reports whether a pad is present', () => {
    const { pad } = makePad();
    const h = harness([null]);
    h.poll();
    expect(h.tracker.present).toBe(false);
    const g = harness([null, pad]);
    g.poll();
    expect(g.tracker.present).toBe(true);
    const gone = harness([{ ...pad, connected: false }]);
    gone.poll();
    expect(gone.tracker.present).toBe(false);
  });

  it('copes with no pads, sparse buttons and odd values', () => {
    const tracker = new PadTracker();
    expect(() => {
      tracker.poll(null, 0, () => undefined);
      tracker.poll(undefined, 0, () => undefined);
      tracker.poll([], 0, () => undefined);
      tracker.poll([{ buttons: [null, undefined, { pressed: false }], axes: [Number.NaN, Number.POSITIVE_INFINITY] } as PadLike], 0, () => undefined);
    }).not.toThrow();
  });

  it('merges several pads: either one can work the menu', () => {
    const a = makePad();
    const b = makePad();
    const h = harness([a.pad, b.pad]);
    h.poll();
    b.buttons[PAD_BUTTON.DOWN]!.pressed = true;
    expect(h.poll()).toEqual(['down']);
    b.buttons[PAD_BUTTON.DOWN]!.pressed = false;
    h.poll();
    a.buttons[PAD_BUTTON.ACCEPT]!.pressed = true;
    h.poll();
    a.buttons[PAD_BUTTON.ACCEPT]!.pressed = false;
    expect(h.poll()).toEqual(['accept', 'any']);
  });
});
