/**
 * Fixed-step simulation clock (spec: "Physics timing").
 *
 * The render loop feeds real frame deltas into `advance()`. Step callbacks run at exactly
 * `PHYSICS_DT`, at most `MAX_SUBSTEPS` times per frame, and each frame delta is clamped to
 * `MAX_FRAME_DT`, so a long pause (tab switch, debugger, GC) never turns into a burst of
 * catch-up steps. `advance()` returns the interpolation alpha: how far the render time sits
 * between the previous and the latest physics state, for `CarHandle.syncVisual(alpha)` and
 * `VehicleStateInterpolator.sample(alpha)`.
 *
 * Typical frame:
 *   const alpha = loop.advance(timer.tick(nowMs));
 *   car.syncVisual(alpha);
 *   const camera = cameras.update(interpolator.sample(alpha), car.cockpitAnchor, frameDt);
 */
import { MAX_FRAME_DT, MAX_SUBSTEPS, PHYSICS_DT } from './types';
import type { Quat, Vec3, VehicleState, WheelState } from './types';

// ---------------------------------------------------------------------------------------------
// Fixed-step accumulator
// ---------------------------------------------------------------------------------------------

/** Runs once per fixed step. `stepIndex` counts steps since creation or `reset()`. */
export type StepCallback = (dt: number, stepIndex: number) => void;

export interface FixedStepOptions {
  /** fixed step, seconds (default `PHYSICS_DT`) */
  readonly dt?: number;
  /** most steps one `advance()` may run (default `MAX_SUBSTEPS`) */
  readonly maxSubsteps?: number;
  /** frame deltas are clamped to this many seconds (default `MAX_FRAME_DT`) */
  readonly maxFrameDt?: number;
}

export interface FixedStepLoop {
  /** the fixed step, seconds */
  readonly dt: number;
  /** interpolation alpha from the last `advance()`, in [0, 1) */
  readonly alpha: number;
  /** steps run by the last `advance()` */
  readonly lastSteps: number;
  /** steps run since creation or `reset()` */
  readonly totalSteps: number;
  /** simulated seconds discarded because frames were too slow for the substep cap */
  readonly droppedSeconds: number;
  /** register a step callback; callbacks run in registration order. Returns an unsubscribe. */
  onStep(cb: StepCallback): () => void;
  /**
   * Advance by one real frame delta (seconds). Runs 0..maxSubsteps fixed steps and returns
   * the interpolation alpha in [0, 1). Negative, NaN or infinite deltas count as 0.
   */
  advance(frameDt: number): number;
  /** zero the accumulator and counters (e.g. after loading or a device-loss resume) */
  reset(): void;
}

export function createFixedStepLoop(options: FixedStepOptions = {}): FixedStepLoop {
  const dt = options.dt ?? PHYSICS_DT;
  const maxSubsteps = options.maxSubsteps ?? MAX_SUBSTEPS;
  const maxFrameDt = options.maxFrameDt ?? MAX_FRAME_DT;
  if (!(dt > 0) || !Number.isFinite(dt)) throw new RangeError(`fixed step must be > 0, got ${dt}`);
  if (!Number.isInteger(maxSubsteps) || maxSubsteps < 1) {
    throw new RangeError(`maxSubsteps must be an integer >= 1, got ${maxSubsteps}`);
  }
  if (!(maxFrameDt > 0)) throw new RangeError(`maxFrameDt must be > 0, got ${maxFrameDt}`);

  // Rounding guard: 1/60 - 1/120 is not exactly 1/120 in binary floating point. Without the
  // tolerance a perfectly regular 60 Hz display would alternate 1 and 3 steps per frame.
  const epsilon = dt * 1e-6;

  let callbacks: StepCallback[] = [];
  let accumulator = 0;
  let alpha = 0;
  let lastSteps = 0;
  let totalSteps = 0;
  let droppedSeconds = 0;

  return {
    dt,
    get alpha() {
      return alpha;
    },
    get lastSteps() {
      return lastSteps;
    },
    get totalSteps() {
      return totalSteps;
    },
    get droppedSeconds() {
      return droppedSeconds;
    },

    onStep(cb) {
      callbacks = [...callbacks, cb];
      return () => {
        callbacks = callbacks.filter((c) => c !== cb);
      };
    },

    advance(frameDt) {
      const clamped = Number.isFinite(frameDt) && frameDt > 0 ? Math.min(frameDt, maxFrameDt) : 0;
      accumulator += clamped;
      let steps = 0;
      try {
        while (steps < maxSubsteps && accumulator + epsilon >= dt) {
          accumulator -= dt;
          const index = totalSteps;
          totalSteps += 1;
          steps += 1;
          // Iterate a snapshot: callbacks may unsubscribe themselves mid-step.
          const snapshot = callbacks;
          for (const cb of snapshot) cb(dt, index);
        }
      } finally {
        if (accumulator < 0) accumulator = 0;
        if (accumulator + epsilon >= dt) {
          // Over the substep cap: drop whole steps (slow motion instead of a spiral of death)
          // but keep the fractional phase so interpolation stays continuous.
          const whole = Math.floor((accumulator + epsilon) / dt) * dt;
          droppedSeconds += whole;
          accumulator = Math.max(0, accumulator - whole);
        }
        lastSteps = steps;
        alpha = Math.min(Math.max(accumulator / dt, 0), 1);
        if (alpha >= 1) alpha = 1 - Number.EPSILON;
      }
      return alpha;
    },

    reset() {
      accumulator = 0;
      alpha = 0;
      lastSteps = 0;
      totalSteps = 0;
      droppedSeconds = 0;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Frame timer
// ---------------------------------------------------------------------------------------------

export interface FrameTimer {
  /**
   * Feed a rAF / `setAnimationLoop` timestamp in milliseconds; returns seconds since the
   * previous tick. Returns 0 on the first tick, after `reset()`, and if time runs backwards.
   * Large gaps are returned as-is: `FixedStepLoop.advance` clamps them.
   */
  tick(nowMs: number): number;
  reset(): void;
}

export function createFrameTimer(): FrameTimer {
  let last: number | null = null;
  return {
    tick(nowMs) {
      if (!Number.isFinite(nowMs)) return 0;
      if (last === null || nowMs < last) {
        last = nowMs;
        return 0;
      }
      const dt = (nowMs - last) / 1000;
      last = nowMs;
      return dt;
    },
    reset() {
      last = null;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Vehicle state interpolation (render-time state for cameras, HUD, audio)
// ---------------------------------------------------------------------------------------------

export interface VehicleStateInterpolator {
  /** record the state after a fixed step (the data is copied; call after `physics.step()`) */
  push(state: VehicleState): void;
  /** forget the history so both slots hold `state` (after `car.resetTo`, a teleport or boot) */
  reset(state: VehicleState): void;
  /**
   * The state between the previous and the latest push at `alpha` (the value returned by
   * `FixedStepLoop.advance`). The returned object is reused by the next call: copy it to keep it.
   */
  sample(alpha: number): VehicleState;
}

export interface InterpolatorOptions {
  /** a jump longer than this between two pushes is a teleport and is not interpolated, metres */
  readonly snapDistance?: number;
}

export function createVehicleStateInterpolator(options: InterpolatorOptions = {}): VehicleStateInterpolator {
  const snapDistance = options.snapDistance ?? 5;
  let previous = createVehicleState();
  let current = createVehicleState();
  const out = createVehicleState();
  let hasState = false;

  return {
    push(state) {
      if (!hasState) {
        copyVehicleState(state, previous);
        copyVehicleState(state, current);
        hasState = true;
        return;
      }
      // Reuse the older buffer for the new state instead of allocating.
      const recycled = previous;
      previous = current;
      current = recycled;
      copyVehicleState(state, current);
      if (distance(previous.position, current.position) > snapDistance) copyVehicleState(current, previous);
    },
    reset(state) {
      copyVehicleState(state, previous);
      copyVehicleState(state, current);
      hasState = true;
    },
    sample(alpha) {
      return interpolateVehicleState(previous, current, alpha, out);
    },
  };
}

/** A fresh, mutable vehicle state at the origin with identity orientations. */
export function createVehicleState(): VehicleState {
  const wheel = (): WheelState => ({
    position: { x: 0, y: 0, z: 0 },
    quaternion: { x: 0, y: 0, z: 0, w: 1 },
    inContact: false,
    suspensionLength: 0,
    steering: 0,
    spin: 0,
  });
  return {
    position: { x: 0, y: 0, z: 0 },
    quaternion: { x: 0, y: 0, z: 0, w: 1 },
    linearVelocity: { x: 0, y: 0, z: 0 },
    speedMps: 0,
    wheels: [wheel(), wheel(), wheel(), wheel()],
  };
}

/** Deep-copies `src` into `dst` (which must come from `createVehicleState` or be equally shaped). */
export function copyVehicleState(src: VehicleState, dst: VehicleState): VehicleState {
  copyVec(src.position, dst.position);
  copyQuat(src.quaternion, dst.quaternion);
  copyVec(src.linearVelocity, dst.linearVelocity);
  dst.speedMps = src.speedMps;
  for (let i = 0; i < 4; i++) {
    const s = src.wheels[i as 0 | 1 | 2 | 3];
    const d = dst.wheels[i as 0 | 1 | 2 | 3];
    copyVec(s.position, d.position);
    copyQuat(s.quaternion, d.quaternion);
    d.inContact = s.inContact;
    d.suspensionLength = s.suspensionLength;
    d.steering = s.steering;
    d.spin = s.spin;
  }
  return dst;
}

/**
 * Writes the state between `a` (t = 0) and `b` (t = 1) into `out`: positions and velocities
 * lerp, orientations slerp along the shortest arc, wheel spin interpolates the shortest way
 * around the circle and stays in [0, 2π). Discrete fields (`inContact`) come from `b`.
 */
export function interpolateVehicleState(a: VehicleState, b: VehicleState, alpha: number, out: VehicleState): VehicleState {
  const t = Number.isFinite(alpha) ? Math.min(Math.max(alpha, 0), 1) : 1;
  lerpVec(a.position, b.position, t, out.position);
  slerpQuat(a.quaternion, b.quaternion, t, out.quaternion);
  lerpVec(a.linearVelocity, b.linearVelocity, t, out.linearVelocity);
  out.speedMps = a.speedMps + (b.speedMps - a.speedMps) * t;
  for (let i = 0; i < 4; i++) {
    const wa = a.wheels[i as 0 | 1 | 2 | 3];
    const wb = b.wheels[i as 0 | 1 | 2 | 3];
    const wo = out.wheels[i as 0 | 1 | 2 | 3];
    lerpVec(wa.position, wb.position, t, wo.position);
    slerpQuat(wa.quaternion, wb.quaternion, t, wo.quaternion);
    wo.inContact = wb.inContact;
    wo.suspensionLength = wa.suspensionLength + (wb.suspensionLength - wa.suspensionLength) * t;
    wo.steering = wa.steering + (wb.steering - wa.steering) * t;
    wo.spin = wrapTwoPi(wa.spin + wrapPi(wb.spin - wa.spin) * t);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Small math helpers (kept local: app/ must not depend on other domains for this)
// ---------------------------------------------------------------------------------------------

const TWO_PI = Math.PI * 2;

function copyVec(s: Vec3, d: Vec3): void {
  d.x = s.x;
  d.y = s.y;
  d.z = s.z;
}

function copyQuat(s: Quat, d: Quat): void {
  d.x = s.x;
  d.y = s.y;
  d.z = s.z;
  d.w = s.w;
}

function lerpVec(a: Vec3, b: Vec3, t: number, out: Vec3): void {
  out.x = a.x + (b.x - a.x) * t;
  out.y = a.y + (b.y - a.y) * t;
  out.z = a.z + (b.z - a.z) * t;
}

function distance(a: Vec3, b: Vec3): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function wrapPi(angle: number): number {
  const wrapped = angle - TWO_PI * Math.floor((angle + Math.PI) / TWO_PI);
  return wrapped;
}

function wrapTwoPi(angle: number): number {
  const wrapped = angle - TWO_PI * Math.floor(angle / TWO_PI);
  return wrapped >= TWO_PI ? 0 : wrapped;
}

/** Shortest-arc slerp; falls back to normalised lerp for nearly identical rotations. */
function slerpQuat(a: Quat, b: Quat, t: number, out: Quat): void {
  let bx = b.x;
  let by = b.y;
  let bz = b.z;
  let bw = b.w;
  let cos = a.x * bx + a.y * by + a.z * bz + a.w * bw;
  if (cos < 0) {
    cos = -cos;
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
  }
  let wa: number;
  let wb: number;
  if (cos > 0.9995) {
    wa = 1 - t;
    wb = t;
  } else {
    const theta = Math.acos(Math.min(cos, 1));
    const sin = Math.sin(theta);
    wa = Math.sin((1 - t) * theta) / sin;
    wb = Math.sin(t * theta) / sin;
  }
  const x = a.x * wa + bx * wb;
  const y = a.y * wa + by * wb;
  const z = a.z * wa + bz * wb;
  const w = a.w * wa + bw * wb;
  const len = Math.hypot(x, y, z, w) || 1;
  out.x = x / len;
  out.y = y / len;
  out.z = z / len;
  out.w = w / len;
}
