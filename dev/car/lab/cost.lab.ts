import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { coupeSpec, HYPERCAR_SPEC, init, rig } from './rig';

beforeAll(init);

it('cost per step', () => {
  for (const spec of [coupeSpec(), HYPERCAR_SPEC]) {
    const r = rig(spec, { halfSize: 3000 });
    r.tick({ throttle: 1 }, 600);
    const c = { ...NEUTRAL_CONTROLS, throttle: 0.6, steer: 0.2 };
    let best = { car: Infinity, world: Infinity, state: Infinity, interp: Infinity, tel: Infinity };
    for (let b = 0; b < 30; b++) {
      let car = 0, world = 0, state = 0, interp = 0;
      for (let i = 0; i < 240; i++) {
        const t0 = performance.now();
        r.car.step(c, PHYSICS_DT);
        const t1 = performance.now();
        r.physics.step();
        const t2 = performance.now();
        r.car.state();
        const t3 = performance.now();
        r.car.interpolatedState(0.5);
        const t4 = performance.now();
        car += t1 - t0; world += t2 - t1; state += t3 - t2; interp += t4 - t3;
      }
      best = { car: Math.min(best.car, car / 240), world: Math.min(best.world, world / 240), state: Math.min(best.state, state / 240), interp: Math.min(best.interp, interp / 240), tel: 0 };
    }
    console.log(`${spec.id}: vehicle.step ${(best.car * 1000).toFixed(1)} µs, world.step ${(best.world * 1000).toFixed(1)} µs, state() ${(best.state * 1000).toFixed(1)} µs, interpolatedState() ${(best.interp * 1000).toFixed(1)} µs (best of 30 batches of 240)`);
  }
});
