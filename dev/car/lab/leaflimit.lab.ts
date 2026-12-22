// The leaf-litter cornering limit (car.vehicle.test.ts "has much less grip on leaf litter"): a slow
// ramp to full lock at 70 km/h on leaves, per mode, with the steering assist off and on.
//   dev/car/lab/run.sh leaflimit
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { rotate } from '../../../src/car/math';
import type { DriveModeId } from '../../../src/car/modes';
import { createVehicle } from '../../../src/car/vehicle';
import { createFlatPhysics, createStraightRoad } from '../fixtures';
import { coupeSpec, init, m4Spec } from './rig';
import { deg } from './scrape';

beforeAll(init);

it('leaflimit', () => {
  const rows: string[] = [];
  for (const [name, spec] of [['coupe', coupeSpec()], ['m4', m4Spec()]] as const) {
    for (const mode of ['comfort', 'sport', 'track'] as DriveModeId[]) {
      for (const halfWidth of [Infinity, 0.1]) {
        for (const assist of [false, true]) {
          const physics = createFlatPhysics(RAPIER, 30000);
          const road = createStraightRoad(58000, halfWidth === Infinity ? 20000 : halfWidth, 0, 0);
          const car = createVehicle(physics, road, 50, { spec, mode });
          car.setSteering({ assist });
          const tick = (throttle: number, steer: number): void => { car.step({ ...NEUTRAL_CONTROLS, throttle, steer }, PHYSICS_DT); physics.step(); };
          for (let i = 0; i < 120; i++) tick(0, 0);
          while (car.state().speedMps < 70 / 3.6) tick(1, 0);
          let integral = 0.2, lateral = 0, slip = 0, esc = 0, steps = 0;
          for (let i = 0; i < Math.round(8 / PHYSICS_DT); i++) {
            const t = i * PHYSICS_DT;
            const err = 70 / 3.6 - car.state().speedMps;
            integral = Math.max(0, Math.min(1, integral + err * 0.4 * PHYSICS_DT));
            tick(Math.max(0, Math.min(1, integral + err * 0.5)), Math.min(1, t / 4));
            const s = car.state();
            const r = rotate(s.quaternion, { x: 0, y: 0, z: 1 });
            const vr = s.linearVelocity.x * r.x + s.linearVelocity.z * r.z;
            lateral = Math.max(lateral, Math.abs(car.telemetry().yawRate * s.speedMps) / 9.81);
            slip = Math.max(slip, Math.abs(Math.atan2(vr, Math.abs(s.speedMps) + 1e-6)));
            if (car.telemetry().esc) esc++;
            steps++;
          }
          rows.push(`${name.padEnd(6)} ${mode.padEnd(7)} ${halfWidth === Infinity ? 'road  ' : 'leaves'} assist ${assist ? 'on ' : 'off'}: lateral max ${lateral.toFixed(2)} g, body slip max ${deg(slip).toFixed(1)}°, esc ${(100 * esc / steps).toFixed(0)} %`);
        }
      }
    }
  }
  console.log(rows.join('\n'));
});
