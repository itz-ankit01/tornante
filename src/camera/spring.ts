/**
 * Exact critically damped springs.
 *
 * Each step solves x'' = ω²(T − x) + 2ω(k·v_T − x') in closed form, assuming the target T
 * moved linearly during the step with velocity v_T. Because the update is exact rather than
 * integrated, one 33 ms step and four 8.3 ms steps land on the same value, so camera motion
 * does not change with the render rate, and a static target is approached without overshoot.
 *
 * `feedForward` (k) sets how much of the target's own velocity the spring anticipates:
 * 1 tracks a constant-velocity target with no lag; 0 trails it by 2·v/ω, which a chase camera
 * uses for a natural pull-back at speed. Under acceleration a, the extra lag is a/ω².
 */

export interface SpringParams {
  /** natural frequency, rad/s; a static target is within 1% after ≈ 6.6 / omega seconds */
  readonly omega: number;
  /** 0..1: share of the target's velocity the spring anticipates */
  readonly feedForward: number;
}

export interface Spring1 {
  value: number;
  velocity: number;
}

export interface MutableVec3 {
  x: number;
  y: number;
  z: number;
}

export interface Spring3 {
  readonly value: MutableVec3;
  readonly velocity: MutableVec3;
}

export function createSpring1(value = 0): Spring1 {
  return { value, velocity: 0 };
}

export function createSpring3(): Spring3 {
  return { value: { x: 0, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 } };
}

/** Signed distance by which the spring trails a target moving steadily at `targetVelocity`. */
export function steadyStateLag(targetVelocity: number, params: SpringParams): number {
  if (!(params.omega > 0)) return 0;
  return (-2 * (1 - params.feedForward) * targetVelocity) / params.omega;
}

let outValue = 0;
let outVelocity = 0;

function solve(x: number, v: number, target: number, targetVelocity: number, p: SpringParams, dt: number): void {
  const w = p.omega;
  if (!(w > 0) || !Number.isFinite(w)) {
    outValue = target;
    outVelocity = targetVelocity;
    return;
  }
  const lag = (-2 * (1 - p.feedForward) * targetVelocity) / w;
  const e0 = x - (target - targetVelocity * dt);
  const ed0 = v - targetVelocity;
  const a = e0 - lag;
  const b = ed0 + w * a;
  const decay = Math.exp(-w * dt);
  outValue = target + lag + (a + b * dt) * decay;
  outVelocity = targetVelocity + (ed0 - w * b * dt) * decay;
}

/** Advance a scalar spring by `dt` seconds toward `target` (its value at the end of the step). */
export function stepSpring1(s: Spring1, target: number, targetVelocity: number, p: SpringParams, dt: number): void {
  if (!(dt > 0)) return;
  solve(s.value, s.velocity, target, targetVelocity, p, dt);
  s.value = outValue;
  s.velocity = outVelocity;
}

/** Place a spring in its steady state for a target moving at `targetVelocity` (a cut). */
export function snapSpring1(s: Spring1, target: number, targetVelocity: number, p: SpringParams): void {
  s.value = target + steadyStateLag(targetVelocity, p);
  s.velocity = targetVelocity;
}

/** Wrap an angle to [-π, π). */
export function wrapPi(angle: number): number {
  const twoPi = Math.PI * 2;
  return angle - twoPi * Math.floor((angle + Math.PI) / twoPi);
}

/** Angle spring: takes the shortest way round and keeps its value in [-π, π). */
export function stepAngleSpring(s: Spring1, target: number, targetRate: number, p: SpringParams, dt: number): void {
  if (!(dt > 0)) return;
  stepSpring1(s, s.value + wrapPi(target - s.value), targetRate, p, dt);
  s.value = wrapPi(s.value);
}

/** Vector spring; the dynamics are isotropic, so each axis is solved independently. */
export function stepSpring3(
  s: Spring3,
  target: Readonly<MutableVec3>,
  targetVelocity: Readonly<MutableVec3>,
  p: SpringParams,
  dt: number,
): void {
  if (!(dt > 0)) return;
  solve(s.value.x, s.velocity.x, target.x, targetVelocity.x, p, dt);
  s.value.x = outValue;
  s.velocity.x = outVelocity;
  solve(s.value.y, s.velocity.y, target.y, targetVelocity.y, p, dt);
  s.value.y = outValue;
  s.velocity.y = outVelocity;
  solve(s.value.z, s.velocity.z, target.z, targetVelocity.z, p, dt);
  s.value.z = outValue;
  s.velocity.z = outVelocity;
}

/** Steady-state placement of a vector spring (see `snapSpring1`). */
export function snapSpring3(
  s: Spring3,
  target: Readonly<MutableVec3>,
  targetVelocity: Readonly<MutableVec3>,
  p: SpringParams,
): void {
  s.value.x = target.x + steadyStateLag(targetVelocity.x, p);
  s.value.y = target.y + steadyStateLag(targetVelocity.y, p);
  s.value.z = target.z + steadyStateLag(targetVelocity.z, p);
  s.velocity.x = targetVelocity.x;
  s.velocity.y = targetVelocity.y;
  s.velocity.z = targetVelocity.z;
}
