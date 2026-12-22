// The unit test's stepped rock face (car.control.test.ts), traced: 4.2 m boxes beside the road,
// every third standing RF_STEP m further out, met at RF_ANGLE° at RF_SPEED km/h with no hands.
//   RF_CAR=m4 RF_SPEED=110 RF_ANGLE=12 RF_STEP=0.1 dev/car/lab/run.sh rockface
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

it('rockface', () => {
  const name = env('RF_CAR') ?? 'm4';
  const spec = name === 'coupe' ? coupeSpec() : name === 'hypercar' ? HYPERCAR_SPEC : m4Spec();
  const kmh = Number(env('RF_SPEED') ?? 110);
  const angle = Number(env('RF_ANGLE') ?? 12);
  const step = Number(env('RF_STEP') ?? 0.1);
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
  const a = (angle * Math.PI) / 180;
  const dx = Math.cos(a), dz = -Math.sin(a), nx = Math.sin(a), nz = Math.cos(a);
  const x0 = s0.position.x + 15 - 40 * dx, z0 = s0.position.z + 2.6 + spec.widthM / 2 - 40 * dz;
  const walls = new Set<number>();
  for (let k = 0; k < 40; k++) {
    const out = k % 3 === 2 ? -step : 0;
    const c = physics.world.createCollider(RAPIER.ColliderDesc.cuboid(2.1, 1.5, 0.9).setTranslation(x0 + dx * (k * 4.15 + 2.1) + nx * (0.9 + out), 1.5, z0 + dz * (k * 4.15 + 2.1) + nz * (0.9 + out)).setRotation({ x: 0, y: Math.sin(a / 2), z: 0, w: Math.cos(a / 2) }).setFriction(0.7).setRestitution(0.05));
    walls.add(c.handle);
  }
  const heading = (): number => { const f = rotate(car.state().quaternion, { x: 1, y: 0, z: 0 }); return Math.atan2(-f.z, f.x); };
  const rows: string[] = [];
  let touched = -1;
  for (let i = 0; i < Math.round(5 / PHYSICS_DT); i++) {
    const q = car.body.rotation();
    tick(touched >= 0 ? 0 : hold());
    const parts: string[] = [];
    for (let c = 0; c < car.body.numColliders(); c++) {
      physics.world.contactPairsWith(car.body.collider(c), (other) => {
        if (!walls.has(other.handle)) return;
        physics.world.contactPair(car.body.collider(c), other, (m, flipped) => {
          const n = m.normal();
          const sg = flipped ? 1 : -1;
          const nl = rotateInv(q, { x: sg * n.x, y: sg * n.y, z: sg * n.z });
          for (let k = 0; k < m.numContacts(); k++) {
            const lp = flipped ? m.localContactPoint2(k) : m.localContactPoint1(k);
            const J = m.contactImpulse(k);
            if (lp && J > 50) parts.push(`c${c} p(${lp.x.toFixed(2)},${lp.y.toFixed(2)},${lp.z.toFixed(2)}) n(${nl.x.toFixed(2)},${nl.z.toFixed(2)}) J ${J.toFixed(0)}`);
          }
        });
      });
    }
    if (touched < 0 && parts.length) touched = i;
    if (touched >= 0 && (parts.length || (i - touched) % 15 === 0)) {
      const t = car.telemetry();
      rows.push(`t ${((i - touched) * PHYSICS_DT).toFixed(3)} v ${(car.state().speedMps * 3.6).toFixed(0)} hdg ${deg(heading()).toFixed(1)} yaw ${t.yawRate.toFixed(2)} n${t.wheelsInContact} esc ${t.esc ? 1 : 0} slip ${t.wheelSlip.map((x) => x.toFixed(1)).join('/')} | ${parts.join(' ; ')}`);
    }
    if (touched >= 0 && i - touched > Math.round(3 / PHYSICS_DT)) break;
  }
  console.log(rows.join('\n'));
});
