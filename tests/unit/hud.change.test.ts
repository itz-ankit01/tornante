import { describe, expect, it } from 'vitest';
import { Memo, RateGate, damp, quantizeIndex, quantizeSteps, steadyRound } from '../../src/hud/change';

describe('hud/change — Memo', () => {
  it('reports a change only when the value differs from the last one', () => {
    const memo = new Memo<string>();
    expect(memo.set('106')).toBe(true);
    expect(memo.set('106')).toBe(false);
    expect(memo.set('107')).toBe(true);
    expect(memo.get()).toBe('107');
  });

  it('treats the first value as a change, even undefined', () => {
    const memo = new Memo<number | undefined>();
    expect(memo.set(undefined)).toBe(true);
    expect(memo.set(undefined)).toBe(false);
  });

  it('compares with Object.is, so NaN does not churn', () => {
    const memo = new Memo<number>();
    expect(memo.set(Number.NaN)).toBe(true);
    expect(memo.set(Number.NaN)).toBe(false);
    expect(memo.set(0)).toBe(true);
    expect(memo.set(-0)).toBe(true);
  });

  it('forgets on reset', () => {
    const memo = new Memo<number>();
    memo.set(4);
    memo.reset();
    expect(memo.get()).toBeUndefined();
    expect(memo.set(4)).toBe(true);
  });
});

describe('hud/change — quantising', () => {
  it('maps 0..1 onto integer steps and clamps', () => {
    expect(quantizeSteps(0, 1000)).toBe(0);
    expect(quantizeSteps(0.5004, 1000)).toBe(500);
    expect(quantizeSteps(1, 1000)).toBe(1000);
    expect(quantizeSteps(1.7, 1000)).toBe(1000);
    expect(quantizeSteps(-0.2, 1000)).toBe(0);
    expect(quantizeSteps(Number.NaN, 1000)).toBe(0);
    expect(quantizeSteps(0.5, 0)).toBe(0);
  });

  it('gives the same step for values that display the same', () => {
    expect(quantizeSteps(0.30001, 1080)).toBe(quantizeSteps(0.30004, 1080));
    expect(quantizeSteps(0.3, 1080)).not.toBe(quantizeSteps(0.302, 1080));
  });

  it('buckets distances by a step in metres', () => {
    expect(quantizeIndex(0, 2.5)).toBe(0);
    expect(quantizeIndex(238.6, 2.5)).toBe(95);
    expect(quantizeIndex(239.9, 2.5)).toBe(96);
    expect(quantizeIndex(Number.NaN, 2.5)).toBe(0);
    expect(quantizeIndex(10, 0)).toBe(0);
  });
});

describe('hud/change — steadyRound', () => {
  it('rounds normally when the value moves well away', () => {
    expect(steadyRound(100, 103.2)).toBe(103);
    expect(steadyRound(100, 96.6)).toBe(97);
  });

  it('holds the shown integer while the value hovers around a half', () => {
    let shown = steadyRound(0, 87.4);
    expect(shown).toBe(87);
    const sequence = [87.49, 87.52, 87.48, 87.55, 87.6, 87.45, 87.7];
    for (const value of sequence) {
      shown = steadyRound(shown, value);
      expect(shown).toBe(87);
    }
    shown = steadyRound(shown, 87.8);
    expect(shown).toBe(88);
  });

  it('settles on zero at a standstill', () => {
    expect(steadyRound(1, 0.2)).toBe(0);
    expect(steadyRound(3, 0)).toBe(0);
    expect(steadyRound(0, 0.6)).toBe(0);
    expect(steadyRound(0, 0.8)).toBe(1);
  });

  it('keeps the previous value for non-finite input', () => {
    expect(steadyRound(42, Number.NaN)).toBe(42);
    expect(steadyRound(Number.NaN, Number.NaN)).toBe(0);
    expect(steadyRound(Number.NaN, 12.3)).toBe(12);
  });
});

describe('hud/change — RateGate', () => {
  it('lets the first call through', () => {
    const gate = new RateGate(1000 / 30);
    expect(gate.ready(1234.5)).toBe(true);
    expect(gate.ready(1235)).toBe(false);
  });

  it('passes every other frame of a 60 Hz caller, even with timing jitter', () => {
    const gate = new RateGate(1000 / 30);
    const jitter = [0, 1.1, -0.9, 0.6, -1.3, 0.2, 1.4, -0.4];
    const passes: number[] = [];
    for (let frame = 0; frame < 600; frame++) {
      const now = 5000 + frame * (1000 / 60) + (jitter[frame % jitter.length] ?? 0);
      if (gate.ready(now)) passes.push(frame);
    }
    expect(passes.length).toBe(300);
    for (let i = 1; i < passes.length; i++) expect(passes[i]! - passes[i - 1]!).toBe(2);
  });

  it('never exceeds the rate, whatever the caller does', () => {
    const gate = new RateGate(1000 / 30);
    let passes = 0;
    // a 240 Hz caller for ten seconds
    for (let i = 0; i < 2400; i++) if (gate.ready(i * (1000 / 240))) passes++;
    expect(passes).toBeLessThanOrEqual(301);
    expect(passes).toBeGreaterThanOrEqual(290);
  });

  it('restarts the cadence after a stall instead of bursting', () => {
    const gate = new RateGate(100, 0);
    expect(gate.ready(0)).toBe(true);
    expect(gate.ready(5000)).toBe(true);
    expect(gate.ready(5010)).toBe(false);
    expect(gate.ready(5099)).toBe(false);
    expect(gate.ready(5100)).toBe(true);
  });

  it('passes immediately again after a reset', () => {
    const gate = new RateGate(250);
    expect(gate.ready(10)).toBe(true);
    expect(gate.ready(20)).toBe(false);
    gate.reset();
    expect(gate.ready(21)).toBe(true);
  });
});

describe('hud/change — damp', () => {
  it('moves towards the target without overshooting', () => {
    let value = 0;
    for (let i = 0; i < 20; i++) {
      const next = damp(value, 1, 1 / 60, 0.05);
      expect(next).toBeGreaterThan(value);
      expect(next).toBeLessThanOrEqual(1);
      value = next;
    }
    expect(value).toBeGreaterThan(0.99);
  });

  it('is frame-rate independent: two half steps equal one full step', () => {
    const one = damp(0, 1, 1 / 30, 0.1);
    const two = damp(damp(0, 1, 1 / 60, 0.1), 1, 1 / 60, 0.1);
    expect(two).toBeCloseTo(one, 12);
  });

  it('covers 63% of the gap in one time constant', () => {
    expect(damp(0, 1, 0.2, 0.2)).toBeCloseTo(1 - Math.exp(-1), 12);
  });

  it('handles degenerate inputs', () => {
    expect(damp(Number.NaN, 0.7, 0.016, 0.1)).toBe(0.7);
    expect(damp(0.2, 0.7, 0, 0.1)).toBe(0.2);
    expect(damp(0.2, 0.7, 0.016, 0)).toBe(0.7);
  });
});
