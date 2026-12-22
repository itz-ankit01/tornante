import { describe, expect, it, vi } from 'vitest';
import {
  createInput,
  DEFAULT_INPUT_TUNING,
  DEFAULT_STEERING_SETTINGS,
  normaliseSteeringSettings,
  settingRate,
  type SteeringSettings,
  steeringRamp,
} from '../../src/input';

vi.setConfig({ testTimeout: 120_000 });

class FakeDocument extends EventTarget {
  visibilityState: 'visible' | 'hidden' = 'visible';
}
class FakeWindow extends EventTarget {
  readonly document = new FakeDocument();
}

function key(type: 'keydown' | 'keyup', code: string): Event {
  const event = new Event(type, { cancelable: true });
  Object.assign(event, { code, key: '', repeat: false, metaKey: false, ctrlKey: false, altKey: false, isComposing: false });
  return event;
}

/** An input on a fake window and clock; `hold(s)` reads at 120 Hz for `s` seconds. */
function setup() {
  const win = new FakeWindow();
  let nowMs = 1000;
  const input = createInput(win as unknown as Window, { now: () => nowMs, getGamepads: () => [] });
  input.read();
  return {
    input,
    press: (code: string) => win.dispatchEvent(key('keydown', code)),
    release: (code: string) => win.dispatchEvent(key('keyup', code)),
    hold(seconds: number): number {
      let steer = 0;
      for (let i = 0; i < Math.round(seconds * 120); i++) {
        nowMs += 1000 / 120;
        steer = input.read().steer;
      }
      return steer;
    },
  };
}

const base = DEFAULT_INPUT_TUNING.keyboardSteer;

describe('steering settings: the shape the pause menu sends', () => {
  it('defaults to sensitivity 5, return speed 5 and no assist', () => {
    expect(DEFAULT_STEERING_SETTINGS).toEqual({ sensitivity: 5, returnSpeed: 5, assist: false });
    expect(setup().input.steering).toEqual(DEFAULT_STEERING_SETTINGS);
  });

  it('normalises partial, out-of-range and wrong-typed settings', () => {
    expect(normaliseSteeringSettings({ sensitivity: 12, returnSpeed: -3, assist: 'yes' })).toEqual({ sensitivity: 10, returnSpeed: 1, assist: false });
    expect(normaliseSteeringSettings({ sensitivity: 6.6 })).toEqual({ sensitivity: 7, returnSpeed: 5, assist: false });
    expect(normaliseSteeringSettings(null)).toEqual(DEFAULT_STEERING_SETTINGS);
    expect(normaliseSteeringSettings({ sensitivity: Number.NaN, assist: true }, { sensitivity: 3, returnSpeed: 8, assist: false })).toEqual({ sensitivity: 3, returnSpeed: 8, assist: true });
  });

  it('turns 1..10 into a rate that is 1 at 5 and spreads about a factor six from end to end', () => {
    expect(settingRate(5)).toBeCloseTo(1, 12);
    expect(settingRate(1)).toBeCloseTo(0.2759, 3);
    expect(settingRate(10)).toBeCloseTo(1.7411, 3);
    for (let s = 1; s < 10; s++) expect(settingRate(s + 1)).toBeGreaterThan(settingRate(s));
  });

  it('sensitivity sets how fast a key steers in, return speed how fast it comes back', () => {
    const at = (s: Partial<SteeringSettings>) => steeringRamp(base, normaliseSteeringSettings(s));
    expect(at({})).toEqual(base);
    expect(at({ sensitivity: 10 }).steerIn).toBeGreaterThan(1.7 * base.steerIn);
    expect(at({ sensitivity: 1 }).steerIn).toBeLessThan(0.3 * base.steerIn);
    expect(at({ sensitivity: 1 }).centre).toBe(base.centre); // return speed is its own setting
    expect(at({ returnSpeed: 10 }).centre).toBeGreaterThan(1.7 * base.centre);
    expect(at({ returnSpeed: 1 }).centre).toBeLessThan(0.3 * base.centre);
    expect(at({ returnSpeed: 1 }).steerIn).toBe(base.steerIn);
    // pressing the other key never brings the wheel back more slowly than letting go would
    for (const s of [1, 5, 10]) for (const r of [1, 5, 10]) {
      const ramp = at({ sensitivity: s, returnSpeed: r });
      expect(ramp.counter).toBeGreaterThanOrEqual(ramp.centre);
    }
  });
});

describe('input.setSteering', () => {
  it('a 150 ms tap reaches much further at sensitivity 10 than at 1', () => {
    const tapAt = (sensitivity: number): number => {
      const t = setup();
      t.input.setSteering({ sensitivity });
      t.press('KeyA');
      const peak = t.hold(0.15);
      t.release('KeyA');
      return peak;
    };
    const one = tapAt(1), five = tapAt(5), ten = tapAt(10);
    expect(five).toBeCloseTo(Math.min(1, 0.15 * base.steerIn), 2);
    expect(one).toBeLessThan(0.5 * five);
    expect(ten).toBeGreaterThan(1.5 * five);
    expect(ten).toBeLessThanOrEqual(1);
  });

  it('return speed sets how quickly the wheel comes back to centre when the key is let go', () => {
    const backAfter = (returnSpeed: number): number => {
      const t = setup();
      t.input.setSteering({ returnSpeed });
      t.press('KeyD');
      expect(t.hold(1)).toBe(-1);
      t.release('KeyD');
      return t.hold(0.1);
    };
    // 100 ms after letting go: at 10 already near centre, at 1 still most of the way out
    expect(backAfter(10)).toBeGreaterThan(-0.4);
    expect(backAfter(5)).toBeCloseTo(-(1 - 0.1 * base.centre), 2);
    expect(backAfter(1)).toBeLessThan(-0.85);
  });

  it('keeps fields it was not given, and the defaults give the ramp the tuning names', () => {
    const t = setup();
    t.input.setSteering({ sensitivity: 8 });
    t.input.setSteering({ returnSpeed: 2 });
    expect(t.input.steering).toEqual({ sensitivity: 8, returnSpeed: 2, assist: false });
    t.input.setSteering({ assist: true });
    expect(t.input.steering.assist).toBe(true);
    // full lock in a third of a second at the defaults
    const d = setup();
    d.press('KeyA');
    expect(d.hold(1 / base.steerIn + 0.01)).toBe(1);
  });
});
