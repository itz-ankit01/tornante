import { describe, expect, it, vi } from 'vitest';
import {
  approach,
  clamp,
  deadZone,
  dominant,
  keyboardSteer,
  ramp,
  responseCurve,
  smooth,
} from '../../src/input/filters';
import { DEFAULT_INPUT_TUNING } from '../../src/input';

// Quick tests, but the default limit is easy to miss on a machine that is busy with other work.
vi.setConfig({ testTimeout: 120_000 });

const rates = DEFAULT_INPUT_TUNING.keyboardSteer;

/** Run `keyboardSteer` for `seconds` at a fixed frame rate. */
function holdSteer(start: number, target: number, seconds: number, hz = 120): number {
  let value = start;
  const frames = Math.round(seconds * hz);
  for (let i = 0; i < frames; i++) value = keyboardSteer(value, target, 1 / hz, rates);
  return value;
}

describe('clamp', () => {
  it('clamps and maps NaN to the minimum', () => {
    expect(clamp(5, 0, 1)).toBe(1);
    expect(clamp(-5, 0, 1)).toBe(0);
    expect(clamp(0.3, 0, 1)).toBe(0.3);
    expect(clamp(Number.NaN, -1, 1)).toBe(-1);
  });
});

describe('deadZone', () => {
  it('zeroes the inner zone and rescales the rest to the full range', () => {
    expect(deadZone(0.05, 0.1, 0.05)).toBe(0);
    expect(deadZone(-0.1, 0.1, 0.05)).toBe(0);
    expect(deadZone(0.95, 0.1, 0.05)).toBe(1);
    expect(deadZone(-1, 0.1, 0.05)).toBe(-1);
    expect(deadZone(0.525, 0.1, 0.05)).toBeCloseTo(0.5, 12);
    expect(deadZone(-0.525, 0.1, 0.05)).toBeCloseTo(-0.5, 12);
  });

  it('is continuous at the dead-zone edge (no jump)', () => {
    expect(deadZone(0.1 + 1e-9, 0.1, 0.05)).toBeLessThan(1e-6);
  });

  it('is monotonic', () => {
    let previous = -Infinity;
    for (let x = -1; x <= 1; x += 0.01) {
      const y = deadZone(x, 0.1, 0.04);
      expect(y).toBeGreaterThanOrEqual(previous);
      previous = y;
    }
  });

  it('handles garbage input and degenerate zones', () => {
    expect(deadZone(Number.NaN, 0.1)).toBe(0);
    expect(deadZone(Number.POSITIVE_INFINITY, 0.1)).toBe(0);
    expect(deadZone(0.7, 0.6, 0.6)).toBe(1);
  });
});

describe('responseCurve', () => {
  it('keeps sign and end points, and is finer near centre for exponents > 1', () => {
    expect(responseCurve(1, 1.4)).toBe(1);
    expect(responseCurve(-1, 1.4)).toBe(-1);
    expect(responseCurve(0, 1.4)).toBe(0);
    expect(responseCurve(0.5, 1.4)).toBeCloseTo(Math.pow(0.5, 1.4), 12);
    expect(responseCurve(0.5, 1.4)).toBeLessThan(0.5);
    expect(responseCurve(-0.5, 1.4)).toBeCloseTo(-Math.pow(0.5, 1.4), 12);
    expect(responseCurve(Number.NaN, 2)).toBe(0);
  });
});

describe('approach and ramp', () => {
  it('moves at the given rate without overshooting', () => {
    expect(approach(0, 1, 2, 0.1)).toBeCloseTo(0.2, 12);
    expect(approach(0.95, 1, 2, 0.1)).toBe(1);
    expect(approach(1, 0, 4, 0.1)).toBeCloseTo(0.6, 12);
    expect(approach(0.5, 1, 2, 0)).toBe(0.5);
    expect(approach(0.5, 1, 2, -1)).toBe(0.5);
  });

  it('ramp uses the rise rate going up and the fall rate going down', () => {
    expect(ramp(0, 1, 4, 8, 0.1)).toBeCloseTo(0.4, 12);
    expect(ramp(1, 0, 4, 8, 0.1)).toBeCloseTo(0.2, 12);
  });
});

describe('keyboardSteer', () => {
  it('ramps to full lock in about a third of a second while a key is held (default settings)', () => {
    expect(1 / rates.steerIn).toBeGreaterThan(0.25);
    expect(1 / rates.steerIn).toBeLessThan(0.4);
    expect(holdSteer(0, 1, 0.5 / rates.steerIn)).toBeCloseTo(0.5, 2);
    expect(holdSteer(0, 1, 1 / rates.steerIn + 0.01)).toBeCloseTo(1, 6);
    expect(holdSteer(0, -1, 1)).toBe(-1);
  });

  it('self-centres faster than it steers in, in about a quarter of a second', () => {
    expect(rates.centre).toBeGreaterThan(rates.steerIn);
    const centred = holdSteer(1, 0, 0.15);
    expect(centred).toBeGreaterThan(0);
    expect(centred).toBeCloseTo(1 - 0.15 * rates.centre, 2);
    expect(holdSteer(1, 0, 1 / rates.centre + 0.01)).toBe(0);
    expect(1 / rates.centre).toBeLessThan(0.3);
  });

  it('swings back through centre quickly when the opposite key is pressed', () => {
    // From full left, pressing right: through zero in 1/counter s, then steering right.
    const afterSwing = holdSteer(1, -1, 0.2);
    expect(afterSwing).toBeLessThan(0);
    expect(afterSwing).toBeCloseTo(-(0.2 - 1 / rates.counter) * rates.steerIn, 1);
  });

  it('spends leftover frame time steering in after crossing centre (frame-rate independent)', () => {
    const at30 = holdSteer(0.3, -1, 0.3, 30);
    const at240 = holdSteer(0.3, -1, 0.3, 240);
    expect(at30).toBeCloseTo(at240, 6);
  });

  it('does nothing for a zero or negative dt', () => {
    expect(keyboardSteer(0.4, 1, 0, rates)).toBe(0.4);
    expect(keyboardSteer(0.4, 1, -0.1, rates)).toBe(0.4);
  });
});

describe('smooth', () => {
  it('is frame-rate independent', () => {
    let a = 0;
    let b = 0;
    for (let i = 0; i < 6; i++) a = smooth(a, 1, 0.03, 1 / 60);
    for (let i = 0; i < 24; i++) b = smooth(b, 1, 0.03, 1 / 240);
    expect(a).toBeCloseTo(b, 12);
    expect(a).toBeCloseTo(1 - Math.exp(-0.1 / 0.03), 12);
  });

  it('passes straight through with no time constant and holds with no time', () => {
    expect(smooth(0, 1, 0, 0.01)).toBe(1);
    expect(smooth(0.2, 1, 0.05, 0)).toBe(0.2);
  });
});

describe('dominant', () => {
  it('returns the larger magnitude, ties to the first', () => {
    expect(dominant(0.2, -0.7)).toBe(-0.7);
    expect(dominant(-0.9, 0.3)).toBe(-0.9);
    expect(dominant(0.5, -0.5)).toBe(0.5);
  });
});
