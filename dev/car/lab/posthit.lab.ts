// car.handle.test.ts "onImpact() reports one crash": a post in front of the right-hand headlight
// (0.6 m right of the centre line, 45 m ahead), throttle 0.7 for 6 s. Prints every impact event.
//   dev/car/lab/run.sh posthit
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import type { ImpactEvent } from '../../../src/car/impact';
import { rotate } from '../../../src/car/math';
import { createVehicle } from '../../../src/car/vehicle';
import { addPost, createFlatPhysics, createStraightRoad } from '../fixtures';
import { coupeSpec, HYPERCAR_SPEC, init, m4Spec } from './rig';
import { deg, env, shaped } from './scrape';

beforeAll(init);

it('posthit', () => {
  for (const [name, spec] of [['coupe', coupeSpec()], ['m4', m4Spec()], ['hypercar', HYPERCAR_SPEC]] as const) {
    for (const offset of [0.6, 0.3, 0.8]) {
      const physics = createFlatPhysics(RAPIER, 30000);
      const road = createStraightRoad(58000, 3.2);
      const shape = env('PH_SHAPE');
      const car = createVehicle(physics, road, 50, { spec, collider: shape ? shaped(JSON.parse(shape))(spec) : undefined });
      const hits: ImpactEvent[] = [];
      car.onImpact((h) => hits.push(h));
      const tick = (c: Partial<typeof NEUTRAL_CONTROLS>): void => { car.step({ ...NEUTRAL_CONTROLS, ...c }, PHYSICS_DT); physics.step(); };
      for (let i = 0; i < Math.round(1 / PHYSICS_DT); i++) tick({});
      const start = car.state().position;
      addPost(physics, start.x + 45, start.z + offset, 0.2, 6);
      for (let i = 0; i < Math.round(6 / PHYSICS_DT); i++) tick({ throttle: 0.7 });
      car.pollImpacts();
      const f = rotate(car.state().quaternion, { x: 1, y: 0, z: 0 });
      console.log(`${name} post ${offset} m right: ${hits.length} events; end ${(car.state().speedMps * 3.6).toFixed(0)} km/h heading ${deg(Math.atan2(-f.z, f.x)).toFixed(1)}° | ${hits.map((h) => `t ${h.time.toFixed(2)} Δv ${h.speedChange.toFixed(2)} ${h.zone} pan ${h.pan.toFixed(2)} p(${h.localPoint.x.toFixed(2)},${h.localPoint.z.toFixed(2)}) n(${h.localNormal.x.toFixed(2)},${h.localNormal.z.toFixed(2)}) v ${(h.speedBefore * 3.6).toFixed(0)}`).join(' ; ')}`);
    }
  }
});
