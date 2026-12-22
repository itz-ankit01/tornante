// Shared helpers for the car lab experiments.
import RAPIER from '@dimforge/rapier3d-compat';
import { type Controls, NEUTRAL_CONTROLS, PHYSICS_DT, type PhysicsContext, type RoadPath } from '../../../src/app/types';
import { type CarSpec, HYPERCAR_SPEC } from '../../../src/car/spec';
import { readCoupeSpec, readM4Spec } from '../node';
import type { DriveModeId } from '../../../src/car/modes';
import { createVehicle, type Vehicle } from '../../../src/car/vehicle';
import { createFlatPhysics, createStraightRoad } from '../fixtures';

export const coupeSpec = (): CarSpec => readCoupeSpec();
/** The car the player drives (public/assets/car/m4/spec.json). */
export const m4Spec = (): CarSpec => readM4Spec();
export { HYPERCAR_SPEC };

export interface Rig {
  physics: PhysicsContext;
  car: Vehicle;
  road: RoadPath;
  t: number;
  tick(c?: Partial<Controls>, steps?: number): void;
  until(pred: () => boolean, c: Partial<Controls>, maxSeconds: number): number;
}

export async function init(): Promise<void> { await RAPIER.init(); }

export function rig(spec: CarSpec, opts: { mode?: DriveModeId; spawn?: number; road?: RoadPath; physics?: PhysicsContext; halfSize?: number } = {}): Rig {
  const physics = opts.physics ?? createFlatPhysics(RAPIER, opts.halfSize ?? 40000);
  const road = opts.road ?? createStraightRoad(79000);
  const car = createVehicle(physics, road, opts.spawn ?? 50, { spec, mode: opts.mode });
  const r: Rig = {
    physics, car, road, t: 0,
    tick(c: Partial<Controls> = {}, steps = 1): void {
      const controls = { ...NEUTRAL_CONTROLS, ...c };
      for (let i = 0; i < steps; i++) { car.step(controls, PHYSICS_DT); physics.step(); r.t += PHYSICS_DT; }
    },
    until(pred, c, maxSeconds): number {
      const t0 = r.t;
      while (!pred() && r.t - t0 < maxSeconds) r.tick(c);
      return r.t - t0;
    },
  };
  return r;
}
export const seconds = (s: number): number => Math.round(s / PHYSICS_DT);
export const kmh = (v: number): number => v * 3.6;
