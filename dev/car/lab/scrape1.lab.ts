// One traced scrape, chosen by environment variables (scrape.lab.ts has the summary runs):
//   S_CAR=m4 S_BARRIER=2 S_SPEED=100 S_STEER=-0.3 S_SHAPE='{"radius":0.07}' dev/car/lab/run.sh scrape1
import { beforeAll, it } from 'vitest';
import { init } from './rig';
import { BARRIERS, CARS, env, failed, scrape, shaped } from './scrape';

beforeAll(init);

it('scrape1: one traced run', () => {
  const car = CARS.find((c) => c[0] === (env('S_CAR') ?? 'm4'))!;
  const barrier = BARRIERS[Number(env('S_BARRIER') ?? 0)]!;
  const speed = Number(env('S_SPEED') ?? 100);
  const shape = env('S_SHAPE');
  const r = scrape(car[1](), speed, barrier[1], { trace: true, steer: Number(env('S_STEER') ?? -0.6), collider: shape ? shaped(JSON.parse(shape)) : undefined });
  console.log([`${car[0]} on "${barrier[0]}" at ${speed} km/h: end heading ${((r.heading * 180) / Math.PI).toFixed(1)}°, end ${(r.endSpeed * 3.6).toFixed(0)} km/h${failed(r, speed) ? ' FAIL' : ''}`, ...r.log].join('\n'));
});
