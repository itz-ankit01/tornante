// The lead's in-game control check (work/round2/notes.md, 2026-12-22 21:20) replayed on the lake's
// real colliders: the M4 in Comfort from the spawn point, W held through the input ramp and no
// steering for 9 s, coast 1.5 s, W again 2.5 s. In the game it ran off the left edge at 87 km/h,
// touched the kerb and spun ~165°, then hit the rail at 67 km/h and stopped dead.
//   dev/car/lab/run.sh lakereplay            (LR_MODE=sport, LR_CAR=coupe, LR_TRACE=1 for every step of a hit)
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { rotate } from '../../../src/car/math';
import type { DriveModeId } from '../../../src/car/modes';
import { createVehicle } from '../../../src/car/vehicle';
import { DEFAULT_INPUT_TUNING } from '../../../src/input';
import { ramp } from '../../../src/input/filters';
import { lakePhysics } from './lakeworld';
import { guardFromEnv } from './lowhit';
import { coupeSpec, HYPERCAR_SPEC, init, m4Spec } from './rig';
import { deg, env, shaped } from './scrape';

beforeAll(init);

it('lakereplay', () => {
  const spec = env('LR_CAR') === 'coupe' ? coupeSpec() : env('LR_CAR') === 'hypercar' ? HYPERCAR_SPEC : m4Spec();
  const mode = (env('LR_MODE') ?? 'comfort') as DriveModeId;
  const { physics, lake, kindOf } = lakePhysics();
  const road = lake.road;
  const shape = env('LR_SHAPE');
  const car = createVehicle(physics, road, lake.spawnDistance, { spec, mode, contactGuard: guardFromEnv(), collider: shape ? shaped(JSON.parse(shape))(spec) : undefined });
  const T = DEFAULT_INPUT_TUNING;
  let throttle = 0;
  let t = 0;
  let hint: number | undefined;
  const rows: string[] = [];
  const heading = (): number => {
    const f = rotate(car.state().quaternion, { x: 1, y: 0, z: 0 });
    return Math.atan2(-f.z, f.x);
  };
  const touching = (): string => {
    const seen = new Map<string, number>();
    for (let c = 0; c < car.body.numColliders(); c++) {
      physics.world.contactPairsWith(car.body.collider(c), (other) => {
        physics.world.contactPair(car.body.collider(c), other, (m) => {
          let J = 0;
          for (let k = 0; k < m.numContacts(); k++) J += m.contactImpulse(k);
          if (m.numContacts() > 0) {
            const k = kindOf(other.handle) ?? 'other';
            seen.set(k, (seen.get(k) ?? 0) + J);
          }
        });
      });
    }
    const wheels: string[] = [];
    for (let i = 0; i < 4; i++) {
      const g = car.controller.wheelGroundObject(i);
      wheels.push(g ? (kindOf(g.handle) ?? '?')[0]! : '-');
    }
    return `body ${[...seen].map(([k, J]) => `${k} ${J.toFixed(0)}`).join(', ') || '-'} wheels ${wheels.join('')}`;
  };
  const sample = (label: string): void => {
    const s = car.state();
    const fix = road.closest(s.position, hint);
    hint = fix.distance;
    const tel = car.telemetry();
    rows.push(`${t.toFixed(2).padStart(6)} ${label.padEnd(8)} ${(s.speedMps * 3.6).toFixed(1).padStart(6)} km/h lat ${fix.lateral.toFixed(2).padStart(6)} d ${fix.distance.toFixed(1).padStart(6)} hdg ${deg(heading()).toFixed(1).padStart(7)} steer ${tel.steerAngle.toFixed(3)} assist ${tel.steerAssist.toFixed(3)} yaw ${tel.yawRate.toFixed(2).padStart(6)} esc ${tel.esc ? 1 : 0} g${tel.gear} n${tel.wheelsInContact} | ${touching()}`);
  };
  const run = (label: string, seconds: number, w: boolean): void => {
    const steps = Math.round(seconds / PHYSICS_DT);
    let prevYaw = car.telemetry().yawRate;
    for (let i = 0; i < steps; i++) {
      throttle = ramp(throttle, w ? 1 : 0, T.throttleRise, T.throttleFall, PHYSICS_DT);
      car.step({ ...NEUTRAL_CONTROLS, throttle }, PHYSICS_DT);
      physics.step();
      t += PHYSICS_DT;
      const yaw = car.telemetry().yawRate;
      const kick = Math.abs(yaw - prevYaw) > 0.05;
      prevYaw = yaw;
      if (i % 30 === 0 || (env('LR_TRACE') && kick)) sample(label + (kick ? '*' : ''));
    }
  };
  sample('start');
  run('W only', 9, true);
  run('coast', 1.5, false);
  run('W again', 2.5, true);
  console.log(`${spec.id} ${mode}, lake colliders: ${lake.boxes.length} boxes`);
  console.log(rows.join('\n'));
});
