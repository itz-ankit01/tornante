/**
 * The physics context (spec: "Integration"): one Rapier world shared by the road and terrain
 * colliders (world/) and the ray-cast vehicle (car/).
 *
 * - `initPhysics()` loads Rapier's WebAssembly once (the compat build inlines it, so there is no
 *   extra request) and is safe to call from several places in parallel.
 * - `createPhysics()` creates a world with Earth gravity whose `timestep` is exactly
 *   `PHYSICS_DT`; `step()` advances it by one fixed step. The fixed-step accumulator that
 *   decides how many steps run per frame lives in app/loop.ts.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { PHYSICS_DT, type PhysicsContext } from './types';

/** m/s², along −Y (the world is Y-up) */
export const GRAVITY = -9.81;

/**
 * Contact solver iterations per step (Rapier's default is 4). With 4, a hard hit on a flat face
 * lands all on one contact point and spins the car (a square hit on a wall at 60 km/h left it
 * turned 23°); 8 shares it out (9°). One dynamic body, so the cost is small. The car's tyre model
 * reads the world's value (vehicle.ts, gravity bias), so every world the car drives in uses this.
 */
export const SOLVER_ITERATIONS = 8;

/** PhysicsContext plus the teardown the integrator needs (device-loss reload, tests). */
export interface StradaPhysics extends PhysicsContext {
  /** fixed steps taken since creation */
  readonly steps: number;
  /** frees the Rapier world; the context must not be used afterwards */
  dispose(): void;
}

let ready: Promise<typeof RAPIER> | null = null;

/** Loads Rapier's WebAssembly module once; later calls share the same promise. */
export function initPhysics(): Promise<typeof RAPIER> {
  ready ??= RAPIER.init().then(
    () => RAPIER,
    (error: unknown) => {
      ready = null; // allow a retry after a failed load
      throw error instanceof Error ? error : new Error(String(error));
    },
  );
  return ready;
}

/** Creates the game's physics world. Awaits `initPhysics()` itself. */
export async function createPhysics(): Promise<StradaPhysics> {
  const R = await initPhysics();
  const world = new R.World({ x: 0, y: GRAVITY, z: 0 });
  world.timestep = PHYSICS_DT;
  world.numSolverIterations = SOLVER_ITERATIONS;
  let steps = 0;
  let disposed = false;
  return {
    RAPIER: R,
    world,
    get steps() {
      return steps;
    },
    step(): void {
      if (disposed) return;
      world.step();
      steps += 1;
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      world.free();
    },
  };
}
