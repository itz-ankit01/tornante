// A wall square across the road, hit at HO_SPEED km/h with no hands (car.control.test.ts), traced.
//   HO_CAR=coupe HO_SPEED=60 dev/car/lab/run.sh headon
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { rotate, rotateInv } from '../../../src/car/math';
import { createVehicle } from '../../../src/car/vehicle';
import { createFlatPhysics, createStraightRoad } from '../fixtures';
import { guardFromEnv } from './lowhit';
import { coupeSpec, HYPERCAR_SPEC, init, m4Spec } from './rig';
import { deg, env } from './scrape';

beforeAll(init);

it('headon', () => {
  const name = env('HO_CAR') ?? 'coupe';
  const spec = name === 'coupe' ? coupeSpec() : name === 'hypercar' ? HYPERCAR_SPEC : m4Spec();
  const kmh = Number(env('HO_SPEED') ?? 60);
  const physics = createFlatPhysics(RAPIER, 3000);
  const road = createStraightRoad(5000, 300, 0, 0);
  const car = createVehicle(physics, road, 20, { spec, mode: 'comfort', contactGuard: guardFromEnv() });
  const p = car.body.translation();
  car.body.setTranslation({ x: -2400, y: p.y, z: 0 }, true);
  const tick = (throttle: number): void => { car.step({ ...NEUTRAL_CONTROLS, throttle }, PHYSICS_DT); physics.step(); };
  for (let i = 0; i < 60; i++) tick(0);
  while (car.state().speedMps < kmh / 3.6) tick(1);
  const hold = (): number => Math.max(0, Math.min(1, 0.2 + 0.5 * (kmh / 3.6 - car.state().speedMps)));
  for (let i = 0; i < 120; i++) tick(hold());
  const s0 = car.state();
  const wall = physics.world.createCollider(RAPIER.ColliderDesc.cuboid(0.5, 1, 6).setTranslation(s0.position.x + 25, 1, s0.position.z + 0.4).setFriction(0.7));
  const heading = (): number => { const f = rotate(car.state().quaternion, { x: 1, y: 0, z: 0 }); return Math.atan2(-f.z, f.x); };
  const rows: string[] = [];
  let hit = -1;
  for (let i = 0; i < Math.round(4 / PHYSICS_DT); i++) {
    const q = car.body.rotation();
    const y0 = rotateInv(q, car.body.angvel()).y;
    car.step({ ...NEUTRAL_CONTROLS, throttle: hit >= 0 ? 0 : hold() }, PHYSICS_DT);
    const y1 = rotateInv(q, car.body.angvel()).y;
    physics.step();
    const y2 = rotateInv(q, car.body.angvel()).y;
    const parts: string[] = [];
    for (let c = 0; c < car.body.numColliders(); c++) {
      physics.world.contactPair(car.body.collider(c), wall, (m, flipped) => {
        const n = m.normal();
        const sg = flipped ? 1 : -1;
        const nl = rotateInv(q, { x: sg * n.x, y: sg * n.y, z: sg * n.z });
        for (let k = 0; k < m.numContacts(); k++) {
          const lp = flipped ? m.localContactPoint2(k) : m.localContactPoint1(k);
          const J = m.contactImpulse(k);
          if (lp && J > 20) parts.push(`c${c} p(${lp.x.toFixed(2)},${lp.y.toFixed(2)},${lp.z.toFixed(2)}) n(${nl.x.toFixed(2)},${nl.y.toFixed(2)},${nl.z.toFixed(2)}) J ${J.toFixed(0)}`);
        }
      });
    }
    if (hit < 0 && parts.length) hit = i;
    if (hit >= 0 && (i - hit < 12 || Math.abs(y2 - y0) > 0.03 || (i - hit) % 24 === 0)) {
      const t = car.telemetry();
      rows.push(`t ${((i - hit) * PHYSICS_DT).toFixed(3)} v ${(car.state().speedMps * 3.6).toFixed(1)} hdg ${deg(heading()).toFixed(2)} yaw ${y2.toFixed(2)} (car ${(y1 - y0).toFixed(3)} world ${(y2 - y1).toFixed(3)}) n${t.wheelsInContact} g${t.gear} rev ${t.reversing ? 1 : 0} brake ${t.brake.toFixed(2)} slip ${t.wheelSlip.map((x) => x.toFixed(1)).join('/')} | ${parts.join(' ; ')}`);
    }
  }
  console.log(rows.join('\n'));
});
