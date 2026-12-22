import { describe, expect, it } from 'vitest';
import {
  createSpring1,
  createSpring3,
  snapSpring1,
  snapSpring3,
  steadyStateLag,
  stepAngleSpring,
  stepSpring1,
  stepSpring3,
  wrapPi,
} from '../../src/camera/spring';
import type { SpringParams } from '../../src/camera/spring';
import { REFERENCE_ASPECT, horizontalFov, verticalFovForAspect } from '../../src/camera/fov';

const TIGHT: SpringParams = { omega: 6.5, feedForward: 0.9 };

/** Drive a spring toward a target moving at `v` from `x0`, in `frames` equal steps over `seconds`. */
function track(p: SpringParams, seconds: number, frames: number, v: number, x0 = 0) {
  const s = createSpring1();
  const dt = seconds / frames;
  for (let i = 1; i <= frames; i++) stepSpring1(s, x0 + v * dt * i, v, p, dt);
  return s;
}

describe('stepSpring1', () => {
  it('is exact: one long step equals many short ones (frame-rate independence)', () => {
    for (const p of [TIGHT, { omega: 4, feedForward: 0.6 }, { omega: 16, feedForward: 1 }, { omega: 3, feedForward: 0 }]) {
      const coarse = track(p, 0.5, 15, 22, 3); // 30 fps
      const fine = track(p, 0.5, 72, 22, 3); // 144 fps
      expect(coarse.value).toBeCloseTo(fine.value, 9);
      expect(coarse.velocity).toBeCloseTo(fine.velocity, 9);
    }
  });

  it('never overshoots a static target (critically damped)', () => {
    const s = createSpring1(0);
    let previous = 0;
    for (let i = 0; i < 400; i++) {
      stepSpring1(s, 1, 0, TIGHT, 1 / 60);
      expect(s.value).toBeLessThanOrEqual(1 + 1e-12);
      expect(s.value).toBeGreaterThanOrEqual(previous - 1e-12);
      previous = s.value;
    }
    expect(s.value).toBeCloseTo(1, 6);
  });

  it('settles to within 1% of a step after ~6.6/ω seconds', () => {
    const s = createSpring1(0);
    const settle = 6.64 / TIGHT.omega;
    stepSpring1(s, 1, 0, TIGHT, settle);
    expect(1 - s.value).toBeLessThan(0.01);
    expect(1 - s.value).toBeGreaterThan(0.009);
  });

  it('trails a constant-velocity target by 2(1−k)v/ω and matches its speed', () => {
    const v = 30;
    const s = track(TIGHT, 5, 300, v);
    const target = v * 5;
    expect(s.value - target).toBeCloseTo(steadyStateLag(v, TIGHT), 6);
    expect(steadyStateLag(v, TIGHT)).toBeCloseTo((-2 * 0.1 * 30) / 6.5, 12);
    expect(s.velocity).toBeCloseTo(v, 6);
  });

  it('with full feed-forward tracks a moving target with no lag', () => {
    const s = track({ omega: 5, feedForward: 1 }, 5, 300, 40);
    expect(s.value).toBeCloseTo(200, 6);
  });

  it('snaps into the steady state so a cut starts settled', () => {
    const s = createSpring1();
    snapSpring1(s, 10, 30, TIGHT);
    expect(s.value).toBeCloseTo(10 + steadyStateLag(30, TIGHT), 12);
    expect(s.velocity).toBe(30);
    // Continuing at the same speed keeps it there.
    stepSpring1(s, 10 + 30 * 0.25, 30, TIGHT, 0.25);
    expect(s.value).toBeCloseTo(10 + 7.5 + steadyStateLag(30, TIGHT), 9);
  });

  it('ignores zero and negative steps and treats ω ≤ 0 as rigid', () => {
    const s = createSpring1(2);
    stepSpring1(s, 5, 0, TIGHT, 0);
    stepSpring1(s, 5, 0, TIGHT, -1);
    expect(s.value).toBe(2);
    stepSpring1(s, 5, 1, { omega: 0, feedForward: 1 }, 0.1);
    expect(s.value).toBe(5);
    expect(s.velocity).toBe(1);
    expect(steadyStateLag(10, { omega: 0, feedForward: 0 })).toBe(0);
  });
});

describe('angle springs', () => {
  it('wrapPi maps into [-π, π)', () => {
    expect(wrapPi(0)).toBe(0);
    expect(wrapPi(Math.PI)).toBeCloseTo(-Math.PI, 12);
    expect(wrapPi(3 * Math.PI + 0.1)).toBeCloseTo(-Math.PI + 0.1, 12);
    expect(wrapPi(-0.5)).toBeCloseTo(-0.5, 12);
  });

  it('takes the short way across ±π', () => {
    const s = createSpring1(Math.PI - 0.1);
    stepAngleSpring(s, -Math.PI + 0.1, 0, { omega: 8, feedForward: 1 }, 2);
    expect(Math.abs(wrapPi(s.value - (-Math.PI + 0.1)))).toBeLessThan(1e-4);
    // the path never swung through 0
    const t = createSpring1(Math.PI - 0.1);
    for (let i = 0; i < 60; i++) {
      stepAngleSpring(t, -Math.PI + 0.1, 0, { omega: 8, feedForward: 1 }, 1 / 60);
      expect(Math.abs(t.value)).toBeGreaterThan(Math.PI - 0.11);
    }
  });
});

describe('vector springs', () => {
  it('solves each axis like the scalar spring', () => {
    const s3 = createSpring3();
    const s1 = createSpring1();
    for (let i = 1; i <= 50; i++) {
      const t = i / 60;
      stepSpring3(s3, { x: 3 * t, y: -t, z: 10 }, { x: 3, y: -1, z: 0 }, TIGHT, 1 / 60);
      stepSpring1(s1, 3 * t, 3, TIGHT, 1 / 60);
    }
    expect(s3.value.x).toBeCloseTo(s1.value, 12);
    expect(s3.value.z).toBeGreaterThan(9);
    expect(s3.value.y).toBeLessThan(0);
  });

  it('snapSpring3 places the steady state per axis', () => {
    const s = createSpring3();
    snapSpring3(s, { x: 1, y: 2, z: 3 }, { x: 20, y: 0, z: -20 }, TIGHT);
    expect(s.value.x).toBeCloseTo(1 + steadyStateLag(20, TIGHT), 12);
    expect(s.value.y).toBe(2);
    expect(s.value.z).toBeCloseTo(3 + steadyStateLag(-20, TIGHT), 12);
    expect(s.velocity).toEqual({ x: 20, y: 0, z: -20 });
  });
});

describe('FOV policy', () => {
  it('keeps the design vertical FOV at and above the reference aspect (Hor+)', () => {
    expect(verticalFovForAspect(60, REFERENCE_ASPECT)).toBe(60);
    expect(verticalFovForAspect(60, 21 / 9)).toBe(60);
    expect(horizontalFov(60, 21 / 9)).toBeGreaterThan(horizontalFov(60, REFERENCE_ASPECT));
  });

  it('keeps the reference horizontal FOV on narrower screens, up to a cap', () => {
    const designHorizontal = horizontalFov(60, REFERENCE_ASPECT);
    const fourThree = verticalFovForAspect(60, 4 / 3);
    expect(fourThree).toBeGreaterThan(60);
    expect(horizontalFov(fourThree, 4 / 3)).toBeCloseTo(designHorizontal, 9);
    expect(verticalFovForAspect(60, 9 / 19.5)).toBe(100); // portrait phone hits the cap
    expect(verticalFovForAspect(110, 0.5)).toBe(110); // the cap never shrinks a design FOV
  });

  it('ignores invalid aspects', () => {
    expect(verticalFovForAspect(70, 0)).toBe(70);
    expect(verticalFovForAspect(70, Number.NaN)).toBe(70);
  });
});
