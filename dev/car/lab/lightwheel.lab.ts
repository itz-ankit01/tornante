// One rear wheel light, as in the lake's gutters (dev/car/lab/offwood.lab.ts): the M4 on leaf
// litter on a gentle climb with its right sill resting on a low ridge (a kerb, the lip of a ditch),
// so the right rear tyre carries little. From rest, W held for 8 s: how far it gets, the engine
// load, each rear wheel's slip. LW_OLD=1 runs the traction control and differential as they were
// before the crawl rule (always the wheel that slips most, the mild limited slip).
//   dev/car/lab/run.sh lightwheel      LW_TOPS=0.22,0.26,0.3,0.34 LW_GRADE=0.08 LW_Z=1.25 LW_OLD=1
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { ASSISTS } from '../../../src/car/tuning';
import { createVehicle } from '../../../src/car/vehicle';
import { createSlopePhysics, createStraightRoad } from '../fixtures';
import { init, m4Spec } from './rig';
import { env } from './scrape';

beforeAll(init);

it('lightwheel', () => {
  if (env('LW_OLD') === '1') {
    // crawl = 1 − smoothstep(−2, −1, |v|) = 0 at every speed: the rule never applies
    const a = ASSISTS as unknown as { tractionCrawlFrom: number; tractionCrawlTo: number };
    a.tractionCrawlFrom = -2;
    a.tractionCrawlTo = -1;
  }
  const grade = Number(env('LW_GRADE') ?? 0.08);
  const tops = (env('LW_TOPS') ?? '0.22,0.26,0.3,0.34').split(',').map(Number);
  const zs = (env('LW_Z') ?? '1.1,1.25').split(',').map(Number);
  const spec = m4Spec();
  const rows: string[] = [];
  for (const zc of zs) {
    for (const top of tops) {
      const physics = createSlopePhysics(RAPIER, grade, 0, 3000);
      const road = createStraightRoad(4000, 0.1, 0, grade);
      // the ridge: 60 m long along the climb, 0.6 m wide, its top `top` above the slope
      const ang = Math.atan(grade);
      const hy = 0.25;
      const cx = 80;
      const ny = Math.cos(ang), nx = -Math.sin(ang);
      const surfaceY = grade * cx;
      physics.world.createCollider(
        physics.RAPIER.ColliderDesc.cuboid(30, hy, 0.3)
          .setTranslation(cx + nx * (top - hy), surfaceY + ny * (top - hy), zc)
          .setRotation({ x: 0, y: 0, z: Math.sin(ang / 2), w: Math.cos(ang / 2) })
          .setFriction(1),
      );
      const car = createVehicle(physics, road, 60, { spec, mode: 'comfort' });
      const step = (c: Partial<typeof NEUTRAL_CONTROLS>): void => { car.step({ ...NEUTRAL_CONTROLS, ...c }, PHYSICS_DT); physics.step(); };
      for (let i = 0; i < Math.round(2 / PHYSICS_DT); i++) step({});
      const x0 = car.state().position.x;
      const t0 = car.telemetry();
      const loads0 = t0.wheelLoad.map((l) => (l / (spec.massKg * 9.81 / 4)).toFixed(2)).join('/');
      let load = 0, sRL = 0, sRR = 0, n = 0;
      for (let i = 0; i < Math.round(8 / PHYSICS_DT); i++) {
        step({ throttle: 1 });
        const t = car.telemetry();
        if (i * PHYSICS_DT > 1) { load += t.engineLoad; sRL = Math.max(sRL, Math.abs(t.wheelSlipRatio[2])); sRR = Math.max(sRR, Math.abs(t.wheelSlipRatio[3])); n++; }
      }
      const t = car.telemetry();
      rows.push(`${env('LW_OLD') === '1' ? 'old' : 'new'} ridge z ${zc} top ${top.toFixed(2)} m, grade ${(grade * 100).toFixed(0)} %: wheel loads at rest ${loads0} (of a quarter of the weight); moved ${(car.state().position.x - x0).toFixed(1)} m in 8 s, ${t.speedKmh.toFixed(1)} km/h, engine load ${(load / n).toFixed(2)}, worst slip RL ${sRL.toFixed(2)} RR ${sRR.toFixed(2)}, ${t.wheelsInContact} wheels down`);
    }
  }
  console.log(rows.join('\n'));
});
