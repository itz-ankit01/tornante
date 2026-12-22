// Low obstacles against one collision-body shape, in full:
//   L_CAR=m4 L_SHAPE='{"radius":0.05,"tuck":0.06}' dev/car/lab/run.sh lowshape
import { beforeAll, it } from 'vitest';
import { lowHits } from './lowhit';
import { init } from './rig';
import { CARS, env, shaped } from './scrape';

beforeAll(init);

it('lowshape', () => {
  const car = CARS.find((c) => c[0] === (env('L_CAR') ?? 'm4'))!;
  const shape = env('L_SHAPE');
  const spec = car[1]();
  console.log(lowHits(`${car[0]} ${shape ?? 'as built'}`, spec, shape ? shaped(JSON.parse(shape))(spec) : undefined).rows.join('\n'));
});
