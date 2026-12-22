// Cost of a physics step on the lake's real colliders: the car on the autopilot for 20 s, then
// held against the rock face (contacts every step), with 4 and with 8 solver iterations.
// Timings on a shared machine are indicative only: best of several batches.
//   dev/car/lab/run.sh lakecost
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { createAutopilot } from '../../../src/car/autopilot';
import { createVehicle } from '../../../src/car/vehicle';
import { lakePhysics } from './lakeworld';
import { init, m4Spec } from './rig';

beforeAll(init);

it('lakecost', () => {
  for (const iterations of [4, 8]) {
    const { physics, lake } = lakePhysics();
    physics.world.numSolverIterations = iterations;
    const car = createVehicle(physics, lake.road, lake.spawnDistance, { spec: m4Spec() });
    const ap = createAutopilot(lake.road, { vehicle: car });
    ap.engaged = true;
    const batch = (n: number, controls: () => typeof NEUTRAL_CONTROLS): { car: number; world: number } => {
      let best = { car: Infinity, world: Infinity };
      for (let b = 0; b < 8; b++) {
        let c = 0, w = 0;
        for (let i = 0; i < n; i++) {
          const t0 = performance.now();
          car.step(controls(), PHYSICS_DT);
          const t1 = performance.now();
          physics.step();
          const t2 = performance.now();
          c += t1 - t0;
          w += t2 - t1;
        }
        best = { car: Math.min(best.car, c / n), world: Math.min(best.world, w / n) };
      }
      return best;
    };
    const driving = batch(300, () => ap.compute(car.state()));
    // against the rock on the left at 76 m: nose in, a little throttle
    car.resetTo(76);
    const p = car.body.translation();
    const s = lake.road.sample(76);
    const yaw = Math.atan2(-s.tangent.z, s.tangent.x) + Math.PI / 2;
    car.body.setTranslation({ x: s.position.x - s.right.x * 2.6, y: p.y, z: s.position.z - s.right.z * 2.6 }, true);
    car.body.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }, true);
    const pushing = batch(300, () => ({ ...NEUTRAL_CONTROLS, throttle: 0.3 }));
    console.log(`${iterations} solver iterations: driving vehicle.step ${(driving.car * 1000).toFixed(0)} µs + world.step ${(driving.world * 1000).toFixed(0)} µs; pushing against the rock ${(pushing.car * 1000).toFixed(0)} µs + ${(pushing.world * 1000).toFixed(0)} µs (best of 8 batches of 300 steps)`);
  }
});
