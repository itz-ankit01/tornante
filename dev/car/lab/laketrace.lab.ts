// Step-by-step trace of the lake replay's first kerb strike (see lakereplay.lab.ts): for each
// physics step, the yaw-rate change from the car's own step (suspension + tyres) and from the world
// step (body contacts), and each wheel's ray hit, suspension force and contact normal.
//   LT_FROM=3.7 LT_TO=4.3 dev/car/lab/run.sh laketrace
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { rotate, rotateInv } from '../../../src/car/math';
import type { DriveModeId } from '../../../src/car/modes';
import { createVehicle } from '../../../src/car/vehicle';
import { DEFAULT_INPUT_TUNING } from '../../../src/input';
import { ramp } from '../../../src/input/filters';
import { lakePhysics } from './lakeworld';
import { guardFromEnv } from './lowhit';
import { coupeSpec, HYPERCAR_SPEC, init, m4Spec } from './rig';
import { deg, env } from './scrape';

beforeAll(init);

it('laketrace', () => {
  const spec = env('LR_CAR') === 'coupe' ? coupeSpec() : env('LR_CAR') === 'hypercar' ? HYPERCAR_SPEC : m4Spec();
  const mode = (env('LR_MODE') ?? 'comfort') as DriveModeId;
  const from = Number(env('LT_FROM') ?? 3.7);
  const to = Number(env('LT_TO') ?? 4.3);
  const { physics, lake, kindOf } = lakePhysics();
  const road = lake.road;
  const car = createVehicle(physics, road, lake.spawnDistance, { spec, mode, contactGuard: guardFromEnv() });
  const T = DEFAULT_INPUT_TUNING;
  let throttle = 0;
  let t = 0;
  let hint: number | undefined;
  const rows: string[] = [];
  const heading = (): number => {
    const f = rotate(car.state().quaternion, { x: 1, y: 0, z: 0 });
    return Math.atan2(-f.z, f.x);
  };
  const yawOf = (): number => rotateInv(car.body.rotation(), car.body.angvel()).y;
  const steps = Math.round(to / PHYSICS_DT);
  for (let i = 0; i < steps; i++) {
    throttle = ramp(throttle, t < 9 || t >= 10.5 ? 1 : 0, T.throttleRise, T.throttleFall, PHYSICS_DT);
    const y0 = yawOf();
    car.step({ ...NEUTRAL_CONTROLS, throttle }, PHYSICS_DT);
    const y1 = yawOf();
    const q = car.body.rotation();
    const lvA = rotateInv(q, car.body.linvel());
    physics.step();
    const y2 = yawOf();
    const lvB = rotateInv(q, car.body.linvel());
    t += PHYSICS_DT;
    if (t < from) continue;
    const s = car.state();
    const fix = road.closest(s.position, hint);
    hint = fix.distance;
    const tel = car.telemetry();
    const wheels: string[] = [];
    const vc = car.controller;
    for (let w = 0; w < 4; w++) {
      const g = vc.wheelGroundObject(w);
      const n = vc.wheelContactNormal(w);
      const nl = n ? rotateInv(q, n) : { x: 0, y: 0, z: 0 };
      wheels.push(`${['FL', 'FR', 'RL', 'RR'][w]} ${g ? (kindOf(g.handle) ?? '?') : 'air'} F ${((vc.wheelSuspensionForce(w) ?? 0) / 1000).toFixed(1)}k L ${(vc.wheelSuspensionLength(w) ?? 0).toFixed(3)} n(${nl.x.toFixed(2)},${nl.y.toFixed(2)},${nl.z.toFixed(2)}) slip ${tel.wheelSlip[w as 0].toFixed(2)}`);
    }
    const contacts: string[] = [];
    for (let c = 0; c < car.body.numColliders(); c++) {
      physics.world.contactPairsWith(car.body.collider(c), (other) => {
        physics.world.contactPair(car.body.collider(c), other, (m, flipped) => {
          const n = m.normal();
          const sign = flipped ? 1 : -1;
          const nl = rotateInv(q, { x: sign * n.x, y: sign * n.y, z: sign * n.z });
          for (let k = 0; k < m.numContacts(); k++) {
            const lp = flipped ? m.localContactPoint2(k) : m.localContactPoint1(k);
            const J = m.contactImpulse(k);
            if (!lp || J < 1) continue;
            contacts.push(`c${c}-${kindOf(other.handle) ?? '?'} p(${lp.x.toFixed(2)},${lp.y.toFixed(2)},${lp.z.toFixed(2)}) n(${nl.x.toFixed(2)},${nl.y.toFixed(2)},${nl.z.toFixed(2)}) J ${J.toFixed(0)}`);
          }
        });
      });
    }
    if (contacts.length) rows.push(`      CONTACT ${contacts.join(' ; ')}`);
    rows.push(`${t.toFixed(3)} ${(s.speedMps * 3.6).toFixed(1)} km/h lat ${fix.lateral.toFixed(2)} hdg ${deg(heading()).toFixed(1)} yaw ${y2.toFixed(2)} (car ${(y1 - y0).toFixed(3)} world ${(y2 - y1).toFixed(3)}) vside car ${lvA.z.toFixed(2)} world Δ ${(lvB.z - lvA.z).toFixed(2)} vy ${lvB.y.toFixed(2)} steer ${tel.steerAngle.toFixed(3)} esc ${tel.esc ? 1 : 0} | ${wheels.join(' | ')}`);
  }
  console.log(rows.join('\n'));
});
