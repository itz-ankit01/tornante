// How steep a slope the M4 climbs from rest on leaf litter (the surface everywhere off the paved
// road), forwards with W held and backwards with S held, in each drive mode. A plane at the given
// grade; the road path is a strip 0.1 m wide, so every wheel is on leaves. For each grade: speed
// after 6 s, how far it got, the share of engine torque delivered, the driven wheels' slip and
// whether traction control was cutting.
//   dev/car/lab/run.sh climb      CL_GRADES=0.1,0.2,0.3,0.35,0.4 CL_MODES=comfort,sport,track CL_SURFACE=leaves|asphalt
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import type { DriveModeId } from '../../../src/car/modes';
import { createVehicle } from '../../../src/car/vehicle';
import { createSlopePhysics, createStraightRoad } from '../fixtures';
import { init, m4Spec } from './rig';
import { env } from './scrape';

beforeAll(init);

it('climb', () => {
  const grades = (env('CL_GRADES') ?? '0.1,0.15,0.2,0.25,0.3,0.35,0.4,0.5').split(',').map(Number);
  const modes = (env('CL_MODES') ?? 'comfort,sport,track').split(',') as DriveModeId[];
  const asphalt = env('CL_SURFACE') === 'asphalt';
  const spec = m4Spec();
  const rows: string[] = [];
  for (const mode of modes) {
    for (const dir of [1, -1] as const) {
      for (const grade of grades) {
        // forwards: the plane rises along +X; backwards: it falls along +X, so reversing climbs
        const physics = createSlopePhysics(RAPIER, dir * grade, 0, 3000);
        const road = createStraightRoad(4000, asphalt ? 2000 : 0.1, 0, dir * grade);
        const car = createVehicle(physics, road, 200, { spec, mode });
        const step = (c: Partial<typeof NEUTRAL_CONTROLS>): void => { car.step({ ...NEUTRAL_CONTROLS, ...c }, PHYSICS_DT); physics.step(); };
        for (let i = 0; i < Math.round(1.5 / PHYSICS_DT); i++) step({});
        const x0 = car.state().position.x;
        let load = 0, slip = 0, tc = 0, n = 0, gearMax = -9;
        const pedal = dir > 0 ? { throttle: 1 } : { brake: 1 };
        for (let i = 0; i < Math.round(6 / PHYSICS_DT); i++) {
          step(pedal);
          const t = car.telemetry();
          if (i * PHYSICS_DT > 1) {
            load += t.engineLoad;
            slip += Math.max(Math.abs(t.wheelSlipRatio[2]), Math.abs(t.wheelSlipRatio[3]));
            tc += t.tc ? 1 : 0;
            n++;
          }
          gearMax = Math.max(gearMax, t.gear);
        }
        const t = car.telemetry();
        const moved = (car.state().position.x - x0) * dir; // + = up the slope
        rows.push(`${mode.padEnd(7)} ${dir > 0 ? 'forward ' : 'reverse '} ${(grade * 100).toFixed(0).padStart(3)} % (${((Math.atan(grade) * 180) / Math.PI).toFixed(1).padStart(4)}°): ${moved >= 0 ? 'up' : 'DOWN'} ${Math.abs(moved).toFixed(1).padStart(5)} m in 6 s, ${Math.abs(t.speedKmh).toFixed(1).padStart(5)} km/h, gear ${t.gear}, engine load ${(load / n).toFixed(2)}, rear slip ${(slip / n).toFixed(2)}, tc ${((tc / n) * 100).toFixed(0)} %, surface ${t.wheelSurface.join('/')}`);
      }
    }
  }
  console.log(rows.join('\n'));
});
