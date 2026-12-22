// One low-obstacle hit, traced step by step (contact normals and what they do to the car):
//   L_CAR=m4 L_OBSTACLE=1 L_ABOVE=0.004 L_SPEED=80 L_SHAPE='{...}' dev/car/lab/run.sh lowtrace
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { rotate, rotateInv } from '../../../src/car/math';
import { CHASSIS_DEFAULTS } from '../../../src/car/tuning';
import { createVehicle } from '../../../src/car/vehicle';
import { createFlatPhysics, createStraightRoad } from '../fixtures';
import { guardFromEnv, OBSTACLES } from './lowhit';
import { init, seconds } from './rig';
import { CARS, deg, env, shaped } from './scrape';

beforeAll(init);

it('lowtrace', () => {
  const [name, make] = CARS.find((c) => c[0] === (env('L_CAR') ?? 'm4'))!;
  const spec = make();
  const shape = env('L_SHAPE');
  const obstacle = OBSTACLES[Number(env('L_OBSTACLE') ?? 0)]!;
  const above = Number(env('L_ABOVE') ?? 0.004);
  const speed = Number(env('L_SPEED') ?? 80);
  const physics = createFlatPhysics(RAPIER, 30000);
  const road = createStraightRoad(58000);
  const car = createVehicle(physics, road, 50, { spec, collider: shape ? shaped(JSON.parse(shape))(spec) : undefined, contactGuard: guardFromEnv() });
  const tick = (throttle: number): void => {
    car.step({ ...NEUTRAL_CONTROLS, throttle }, PHYSICS_DT);
    physics.step();
  };
  for (let i = 0; i < seconds(0.5); i++) tick(0);
  for (let i = 0; i < seconds(60) && car.state().speedMps < speed / 3.6; i++) tick(1);
  const s0 = car.state();
  const before = physics.world.colliders.len();
  const floor = spec.groundClearanceM + CHASSIS_DEFAULTS.colliderClearance;
  obstacle[1](floor + above)(physics, s0.position.x + 25 + speed / 4, s0.position.z);
  const others: RAPIER.Collider[] = [];
  physics.world.colliders.forEach((c) => { if (c.handle !== undefined && others.length + before < physics.world.colliders.len() && !c.parent()?.isDynamic() && c.shape.type !== RAPIER.ShapeType.TriMesh) others.push(c); });
  const rows: string[] = [`${name} ${shape ?? 'as built'}: ${obstacle[0]}, top ${(above * 1000).toFixed(0)} mm above the floor (${floor.toFixed(3)} m), ${speed} km/h`];
  let touched = -1;
  for (let i = 0; i < seconds(4); i++) {
    const v = car.state().speedMps;
    car.step({ ...NEUTRAL_CONTROLS, throttle: Math.max(0, Math.min(1, 0.15 + 0.4 * (speed / 3.6 - v))) }, PHYSICS_DT);
    const q0 = car.body.rotation();
    const lv0 = car.body.linvel();
    const av0 = rotateInv(q0, car.body.angvel());
    const v0 = { x: lv0.x, y: lv0.y, z: lv0.z };
    physics.step();
    const lv1 = car.body.linvel();
    const av1 = rotateInv(q0, car.body.angvel());
    const s = car.state();
    const parts: string[] = [];
    for (let c = 0; c < car.body.numColliders(); c++) {
      for (const other of others) {
        physics.world.contactPair(car.body.collider(c), other, (m, flipped) => {
          const n = m.normal();
          const sign = flipped ? 1 : -1; // push on the car
          for (let j = 0; j < m.numContacts(); j++) {
            const lp = flipped ? m.localContactPoint2(j) : m.localContactPoint1(j);
            if (!lp) continue;
            parts.push(`c${c} p(${lp.x.toFixed(2)},${lp.y.toFixed(2)},${lp.z.toFixed(2)}) n(${(sign * n.x).toFixed(2)},${(sign * n.y).toFixed(2)},${(sign * n.z).toFixed(2)}) J ${m.contactImpulse(j).toFixed(0)} d ${m.contactDist(j).toFixed(4)}`);
          }
        });
      }
    }
    const dvx = lv1.x - v0.x;
    const dvy = lv1.y - (v0.y - 9.81 * PHYSICS_DT);
    if ((parts.length > 0 || Math.abs(dvx) > 0.3) && touched < 0) touched = i;
    if (touched >= 0 && i - touched < 120 && (parts.length > 0 || (i - touched) % 12 === 0)) {
      const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
      rows.push(`t ${((i - touched) * PHYSICS_DT * 1000).toFixed(0).padStart(4)} ms y ${s.position.y.toFixed(3)} tilt ${deg(Math.acos(Math.min(1, up.y))).toFixed(1)}° v(${lv1.x.toFixed(1)},${lv1.y.toFixed(2)}) step Δv(${dvx.toFixed(2)},${dvy.toFixed(2)}) Δpitch ${(av1.z - av0.z).toFixed(2)} Δroll ${(av1.x - av0.x).toFixed(2)} wheels ${car.telemetry().wheelsInContact} | ${parts.slice(0, 4).join(' ; ')}`);
    }
  }
  console.log(rows.join('\n'));
});
