/**
 * Impact detection for the chassis.
 *
 * The vehicle applies every force it knows about (suspension, tyres, aero) as impulses before
 * the world steps, so between two of its steps the only things that can change the chassis
 * velocity are gravity and contacts. The detector therefore compares the velocity after the
 * world step with the velocity the vehicle left plus gravity; the difference is the push the
 * chassis took from whatever it hit. A hit usually takes a few steps to resolve, so the pushes of
 * consecutive steps are summed and reported once, as one event.
 *
 * This file is pure (numbers in, events out). The vehicle supplies the contact point from the
 * physics engine's contact manifolds.
 */
import type { Vec3 } from '../app/types';

export type ImpactZone = 'front' | 'rear' | 'left' | 'right' | 'top' | 'bottom';

export interface ImpactEvent {
  /** physics time of the first contact, seconds since the car was created or last reset */
  readonly time: number;
  /** change of the chassis velocity caused by the hit, m/s, world space */
  readonly deltaV: Vec3;
  /** |deltaV|, m/s */
  readonly speedChange: number;
  /** linear impulse the chassis received, N s (mass × speedChange) */
  readonly impulse: number;
  /** unit vector, world space: the direction the car was pushed */
  readonly normal: Vec3;
  /** the same direction in the chassis frame (+X forward, +Y up, +Z right) */
  readonly localNormal: Vec3;
  /** where the car was hit, world space and chassis frame */
  readonly point: Vec3;
  readonly localPoint: Vec3;
  /** which side of the car took the hit */
  readonly zone: ImpactZone;
  /** where across the car it was hit: -1 = the left flank, 0 = the centre line, +1 = the right flank */
  readonly pan: number;
  /** speed of the car just before the hit, m/s */
  readonly speedBefore: number;
  /** closing speed along the hit direction just before the hit, m/s */
  readonly approachSpeed: number;
  /** 0 = a touch, 1 = a wreck: ready for `audio.impact()` and for damage */
  readonly strength01: number;
  /** physics-engine handle of the collider that was hit, when known */
  readonly otherCollider: number | null;
  /** true when the thing that was hit cannot move (terrain, a tree) */
  readonly otherFixed: boolean;
}

export interface ImpactTuning {
  /** velocity change in one step that starts an impact, m/s */
  readonly startDeltaV: number;
  /** velocity change in one step that keeps it going, m/s */
  readonly continueDeltaV: number;
  /** an impact is closed after this many steps at the latest */
  readonly maxSteps: number;
  /** total velocity change below this is not reported, m/s */
  readonly minSpeedChange: number;
  /** velocity change that counts as a wreck (strength 1), m/s */
  readonly wreckDeltaV: number;
}

export const IMPACT_TUNING: ImpactTuning = Object.freeze({
  startDeltaV: 0.32,
  continueDeltaV: 0.07,
  maxSteps: 14,
  minSpeedChange: 0.5,
  // (72 km/h into something that does not move: at 14 a knock at town speed was a total wreck, with a fire)
  wreckDeltaV: 20,
});

/** The contact the vehicle found for the present step (the one carrying the largest impulse). */
export interface ContactSample {
  readonly point: Vec3;
  readonly impulse: number;
  readonly otherCollider: number | null;
  readonly otherFixed: boolean;
}

/** What the detector needs to turn a world-space push into an event in the chassis frame. */
export interface ChassisPose {
  /** world → chassis rotation of a direction */
  toLocal(v: Vec3): Vec3;
  /** world → chassis transform of a point */
  pointToLocal(p: Vec3): Vec3;
  /** chassis-frame centre of mass in world space */
  readonly worldCom: Vec3;
  /** half the car's width, m */
  readonly halfWidth: number;
}

export function impactZone(localNormal: Vec3): ImpactZone {
  // the push points away from the side that was hit
  const ax = Math.abs(localNormal.x);
  const ay = Math.abs(localNormal.y);
  const az = Math.abs(localNormal.z);
  if (ay > ax && ay > az) return localNormal.y > 0 ? 'bottom' : 'top';
  if (ax >= az) return localNormal.x < 0 ? 'front' : 'rear';
  return localNormal.z > 0 ? 'left' : 'right';
}

export class ImpactDetector {
  private expected: Vec3 | null = null;
  private active = false;
  private steps = 0;
  private sum: Vec3 = { x: 0, y: 0, z: 0 };
  private before: Vec3 = { x: 0, y: 0, z: 0 };
  private startTime = 0;
  private best: ContactSample | null = null;
  private time = 0;

  constructor(
    private readonly mass: number,
    private readonly tuning: ImpactTuning = IMPACT_TUNING,
  ) {}

  /** Forget everything (after a teleport or reset). */
  reset(): void {
    this.expected = null;
    this.active = false;
    this.steps = 0;
    this.best = null;
    this.time = 0;
  }

  /** True while a hit is being summed up. */
  get busy(): boolean {
    return this.active;
  }

  /**
   * Record the velocity the vehicle has just given the chassis; the world step that follows adds
   * `gravity × dt` and whatever contacts do.
   */
  expect(velocity: Vec3, gravityY: number, dt: number): void {
    this.expected = { x: velocity.x, y: velocity.y + gravityY * dt, z: velocity.z };
  }

  /**
   * Compare with the velocity after the world step.
   * @param contact called only when a contact point is needed
   * @returns an event on the step an impact is complete, else null
   */
  observe(velocity: Vec3, dt: number, pose: ChassisPose, contact: () => ContactSample | null): ImpactEvent | null {
    this.time += dt;
    const expected = this.expected;
    this.expected = null;
    if (expected === null) return null;
    const dx = velocity.x - expected.x;
    const dy = velocity.y - expected.y;
    const dz = velocity.z - expected.z;
    if (!Number.isFinite(dx + dy + dz)) return null;
    const step = Math.hypot(dx, dy, dz);
    const T = this.tuning;

    if (!this.active) {
      if (step < T.startDeltaV) return null;
      this.active = true;
      this.steps = 0;
      this.sum = { x: 0, y: 0, z: 0 };
      // the gravity added to `expected` is not part of the speed before the hit, but it is tiny
      this.before = expected;
      this.startTime = this.time - dt;
      this.best = null;
    }
    if (step >= T.continueDeltaV) {
      this.sum.x += dx;
      this.sum.y += dy;
      this.sum.z += dz;
      const sample = contact();
      if (sample && (this.best === null || sample.impulse > this.best.impulse)) this.best = sample;
    }
    this.steps += 1;
    if (step >= T.continueDeltaV && this.steps < T.maxSteps) return null;

    // the hit is over: report it once
    this.active = false;
    const speedChange = Math.hypot(this.sum.x, this.sum.y, this.sum.z);
    if (speedChange < T.minSpeedChange) return null;
    const normal = { x: this.sum.x / speedChange, y: this.sum.y / speedChange, z: this.sum.z / speedChange };
    const localNormal = pose.toLocal(normal);
    const before = this.before;
    const speedBefore = Math.hypot(before.x, before.y, before.z);
    // without a manifold, place the hit on the far side of the centre of mass from the push
    const point = this.best?.point ?? { x: pose.worldCom.x - normal.x, y: pose.worldCom.y - normal.y, z: pose.worldCom.z - normal.z };
    const localPoint = pose.pointToLocal(point);
    return {
      time: this.startTime,
      deltaV: { ...this.sum },
      speedChange,
      impulse: this.mass * speedChange,
      normal,
      localNormal,
      point,
      localPoint,
      zone: impactZone(localNormal),
      pan: Math.max(-1, Math.min(1, localPoint.z / pose.halfWidth)),
      speedBefore,
      approachSpeed: Math.max(0, -(before.x * normal.x + before.y * normal.y + before.z * normal.z)),
      strength01: Math.min(1, speedChange / T.wreckDeltaV),
      otherCollider: this.best?.otherCollider ?? null,
      otherFixed: this.best?.otherFixed ?? true,
    };
  }
}
