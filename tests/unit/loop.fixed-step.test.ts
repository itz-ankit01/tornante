import { describe, expect, it, vi } from 'vitest';
import {
  copyVehicleState,
  createFixedStepLoop,
  createFrameTimer,
  createVehicleState,
  createVehicleStateInterpolator,
  interpolateVehicleState,
} from '../../src/app/loop';
import { MAX_FRAME_DT, MAX_SUBSTEPS, PHYSICS_DT } from '../../src/app/types';
import type { VehicleState } from '../../src/app/types';

function countingLoop() {
  const loop = createFixedStepLoop();
  const steps: number[] = [];
  loop.onStep((dt, index) => {
    expect(dt).toBe(PHYSICS_DT);
    steps.push(index);
  });
  return { loop, steps };
}

describe('createFixedStepLoop', () => {
  it('uses the shared timing constants by default', () => {
    const loop = createFixedStepLoop();
    expect(loop.dt).toBe(PHYSICS_DT);
    expect(PHYSICS_DT).toBeCloseTo(1 / 120, 12);
    expect(MAX_SUBSTEPS).toBe(4);
    expect(MAX_FRAME_DT).toBe(0.1);
  });

  it('runs exactly two steps per frame on a perfectly regular 60 Hz display', () => {
    const { loop } = countingLoop();
    const counts: number[] = [];
    for (let i = 0; i < 600; i++) {
      loop.advance(1 / 60);
      counts.push(loop.lastSteps);
    }
    expect(new Set(counts)).toEqual(new Set([2]));
    expect(loop.totalSteps).toBe(1200);
  });

  it('runs one step per frame at 120 Hz', () => {
    const { loop } = countingLoop();
    for (let i = 0; i < 240; i++) {
      loop.advance(1 / 120);
      expect(loop.lastSteps).toBe(1);
    }
  });

  it('keeps the long-run step rate at 120 Hz on a 144 Hz display (0 or 1 steps per frame)', () => {
    const { loop } = countingLoop();
    const seen = new Set<number>();
    for (let i = 0; i < 1440; i++) {
      loop.advance(1 / 144);
      seen.add(loop.lastSteps);
    }
    expect([...seen].sort()).toEqual([0, 1]);
    // 10 s of real time = 1200 steps (± one step of phase).
    expect(Math.abs(loop.totalSteps - 1200)).toBeLessThanOrEqual(1);
  });

  it('caps a frame at MAX_SUBSTEPS and drops whole steps beyond it', () => {
    const { loop } = countingLoop();
    loop.advance(1 / 30); // exactly 4 steps
    expect(loop.lastSteps).toBe(4);
    expect(loop.droppedSeconds).toBe(0);

    loop.advance(0.05); // 6 steps due, only 4 allowed
    expect(loop.lastSteps).toBe(MAX_SUBSTEPS);
    expect(loop.droppedSeconds).toBeCloseTo(2 * PHYSICS_DT, 9);
    expect(loop.alpha).toBeGreaterThanOrEqual(0);
    expect(loop.alpha).toBeLessThan(1);
  });

  it('clamps a huge delta after a tab switch to MAX_FRAME_DT and never bursts', () => {
    const { loop, steps } = countingLoop();
    loop.advance(1 / 60);
    const before = steps.length;
    const alpha = loop.advance(37.5); // the tab was hidden for 37.5 s
    expect(steps.length - before).toBe(MAX_SUBSTEPS);
    expect(alpha).toBeGreaterThanOrEqual(0);
    expect(alpha).toBeLessThan(1);
    // Only MAX_FRAME_DT of the gap was considered: 12 steps due, 4 run, 8 dropped.
    expect(loop.droppedSeconds).toBeCloseTo(MAX_FRAME_DT - MAX_SUBSTEPS * PHYSICS_DT, 9);
    // The next ordinary frame is back to normal.
    loop.advance(1 / 60);
    expect(loop.lastSteps).toBe(2);
  });

  it('returns an alpha in [0, 1) that tracks the unsimulated remainder', () => {
    const { loop } = countingLoop();
    let seed = 12345;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    let realTime = 0;
    for (let i = 0; i < 5000; i++) {
      const frameDt = 0.002 + random() * 0.03; // 2–32 ms, never over the substep cap
      realTime += frameDt;
      const alpha = loop.advance(frameDt);
      expect(alpha).toBeGreaterThanOrEqual(0);
      expect(alpha).toBeLessThan(1);
      expect(alpha).toBe(loop.alpha);
      // simulated time + alpha·dt reconstructs real time exactly
      expect(loop.totalSteps * PHYSICS_DT + alpha * PHYSICS_DT).toBeCloseTo(realTime, 6);
    }
    expect(loop.droppedSeconds).toBe(0);
  });

  it('treats zero, negative and non-finite deltas as no time passing', () => {
    const { loop } = countingLoop();
    loop.advance(0.004);
    const alpha = loop.alpha;
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(loop.advance(bad)).toBe(alpha);
      expect(loop.lastSteps).toBe(0);
    }
  });

  it('calls step callbacks in registration order with increasing step indices', () => {
    const loop = createFixedStepLoop();
    const calls: string[] = [];
    loop.onStep((_, i) => calls.push(`a${i}`));
    loop.onStep((_, i) => calls.push(`b${i}`));
    loop.advance(1 / 60);
    expect(calls).toEqual(['a0', 'b0', 'a1', 'b1']);
  });

  it('supports unsubscribing, including from inside a step', () => {
    const loop = createFixedStepLoop();
    let a = 0;
    let b = 0;
    const offA = loop.onStep(() => {
      a += 1;
      offA();
    });
    loop.onStep(() => {
      b += 1;
    });
    loop.advance(1 / 30);
    expect(a).toBe(1);
    expect(b).toBe(4);
  });

  it('stays consistent when a step callback throws', () => {
    const loop = createFixedStepLoop();
    let calls = 0;
    loop.onStep(() => {
      calls += 1;
      if (calls === 2) throw new Error('physics exploded');
    });
    expect(() => loop.advance(1 / 30)).toThrow('physics exploded');
    expect(loop.lastSteps).toBe(2);
    expect(loop.alpha).toBeGreaterThanOrEqual(0);
    expect(loop.alpha).toBeLessThan(1);
    // the loop keeps working afterwards
    loop.advance(1 / 60);
    expect(loop.lastSteps).toBeGreaterThan(0);
  });

  it('reset() clears the accumulator and counters', () => {
    const { loop } = countingLoop();
    loop.advance(0.0123);
    loop.reset();
    expect(loop.alpha).toBe(0);
    expect(loop.totalSteps).toBe(0);
    expect(loop.advance(PHYSICS_DT / 2)).toBeCloseTo(0.5, 9);
  });

  it('honours custom options and rejects invalid ones', () => {
    const loop = createFixedStepLoop({ dt: 0.01, maxSubsteps: 2, maxFrameDt: 0.05 });
    const fn = vi.fn();
    loop.onStep(fn);
    loop.advance(1);
    expect(fn).toHaveBeenCalledTimes(2);
    expect(() => createFixedStepLoop({ dt: 0 })).toThrow(RangeError);
    expect(() => createFixedStepLoop({ maxSubsteps: 0 })).toThrow(RangeError);
    expect(() => createFixedStepLoop({ maxSubsteps: 1.5 })).toThrow(RangeError);
    expect(() => createFixedStepLoop({ maxFrameDt: -1 })).toThrow(RangeError);
  });
});

describe('createFrameTimer', () => {
  it('returns 0 on the first tick, then seconds between ticks', () => {
    const timer = createFrameTimer();
    expect(timer.tick(1000)).toBe(0);
    expect(timer.tick(1016.5)).toBeCloseTo(0.0165, 9);
    expect(timer.tick(1050)).toBeCloseTo(0.0335, 9);
  });

  it('returns 0 when time runs backwards, after reset, and for non-finite input', () => {
    const timer = createFrameTimer();
    timer.tick(500);
    expect(timer.tick(400)).toBe(0);
    expect(timer.tick(410)).toBeCloseTo(0.01, 9);
    timer.reset();
    expect(timer.tick(9000)).toBe(0);
    expect(timer.tick(Number.NaN)).toBe(0);
  });
});

function stateAt(x: number, yawRadians: number, spin = 0): VehicleState {
  const s = createVehicleState();
  s.position.x = x;
  s.position.y = 0.5;
  s.quaternion.y = Math.sin(yawRadians / 2);
  s.quaternion.w = Math.cos(yawRadians / 2);
  s.linearVelocity.x = 10 + x;
  s.speedMps = 10 + x;
  for (const w of s.wheels) {
    w.spin = spin;
    w.inContact = x > 0;
    w.suspensionLength = 0.1 + x * 0.01;
  }
  return s;
}

describe('vehicle state interpolation', () => {
  it('interpolates position, velocity, speed and orientation', () => {
    const a = stateAt(0, 0);
    const b = stateAt(1, Math.PI / 2);
    const out = interpolateVehicleState(a, b, 0.5, createVehicleState());
    expect(out.position.x).toBeCloseTo(0.5, 12);
    expect(out.linearVelocity.x).toBeCloseTo(10.5, 12);
    expect(out.speedMps).toBeCloseTo(10.5, 12);
    // halfway between 0 and 90° about Y is 45°
    expect(out.quaternion.y).toBeCloseTo(Math.sin(Math.PI / 8), 9);
    expect(out.quaternion.w).toBeCloseTo(Math.cos(Math.PI / 8), 9);
    expect(out.wheels[0].suspensionLength).toBeCloseTo(0.105, 12);
    expect(out.wheels[0].inContact).toBe(true); // discrete fields come from the newer state
  });

  it('slerps along the shortest arc when the quaternions have opposite signs', () => {
    const a = stateAt(0, 0);
    const b = stateAt(0, 0.2);
    b.quaternion.y = -b.quaternion.y;
    b.quaternion.w = -b.quaternion.w; // same rotation, other hemisphere
    const out = interpolateVehicleState(a, b, 0.5, createVehicleState());
    const angle = 2 * Math.atan2(out.quaternion.y, out.quaternion.w);
    expect(Math.abs(angle)).toBeCloseTo(0.1, 9);
  });

  it('interpolates wheel spin the short way round and keeps it in [0, 2π)', () => {
    const a = stateAt(0, 0, 6.2);
    const b = stateAt(1, 0, 0.1);
    const out = interpolateVehicleState(a, b, 0.5, createVehicleState());
    const expected = (6.2 + (0.1 + 2 * Math.PI - 6.2) / 2) % (2 * Math.PI);
    expect(out.wheels[3].spin).toBeCloseTo(expected, 9);
    expect(out.wheels[3].spin).toBeGreaterThanOrEqual(0);
    expect(out.wheels[3].spin).toBeLessThan(2 * Math.PI);
  });

  it('clamps alpha to [0, 1]', () => {
    const a = stateAt(0, 0);
    const b = stateAt(1, 0);
    expect(interpolateVehicleState(a, b, -3, createVehicleState()).position.x).toBe(0);
    expect(interpolateVehicleState(a, b, 7, createVehicleState()).position.x).toBe(1);
  });

  it('copyVehicleState deep-copies', () => {
    const src = stateAt(3, 0.3, 1);
    const dst = copyVehicleState(src, createVehicleState());
    expect(dst).toEqual(src);
    src.position.x = 99;
    src.wheels[1].position.z = 42;
    expect(dst.position.x).toBe(3);
    expect(dst.wheels[1].position.z).toBe(0);
  });

  it('interpolator: samples between the last two pushes and copies its inputs', () => {
    const interpolator = createVehicleStateInterpolator();
    const s = stateAt(0, 0);
    interpolator.push(s);
    s.position.x = 0.25; // mutate the caller's object: must not leak into the history
    interpolator.push(stateAt(0.5, 0));
    expect(interpolator.sample(0).position.x).toBe(0);
    expect(interpolator.sample(1).position.x).toBe(0.5);
    expect(interpolator.sample(0.5).position.x).toBeCloseTo(0.25, 12);
    interpolator.push(stateAt(1, 0));
    expect(interpolator.sample(0).position.x).toBe(0.5);
  });

  it('interpolator: does not smear a teleport and reset() forgets history', () => {
    const interpolator = createVehicleStateInterpolator({ snapDistance: 5 });
    interpolator.push(stateAt(0, 0));
    interpolator.push(stateAt(100, 0));
    expect(interpolator.sample(0).position.x).toBe(100);
    interpolator.reset(stateAt(7, 0));
    expect(interpolator.sample(0.3).position.x).toBe(7);
  });

  it('interpolator: is usable before the first push (origin state)', () => {
    const interpolator = createVehicleStateInterpolator();
    const s = interpolator.sample(0.5);
    expect(s.position).toEqual({ x: 0, y: 0, z: 0 });
    expect(s.quaternion.w).toBe(1);
  });
});
