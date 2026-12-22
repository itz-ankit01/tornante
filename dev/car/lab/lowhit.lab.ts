// Low obstacles at bumper-lip height: stones, logs and stumps whose top is a little below or a
// little above the floor of the chassis collider. A rounded lower edge used to work as a ramp and
// throw the car into the air; the car must be stopped (or let over) without a launch.
//   dev/car/lab/run.sh lowhit.lab
import { beforeAll, it } from 'vitest';
import { lowHits } from './lowhit';
import { coupeSpec, HYPERCAR_SPEC, init, m4Spec } from './rig';

beforeAll(init);

for (const [name, spec] of [['m4', m4Spec()], ['coupe', coupeSpec()], ['hypercar', HYPERCAR_SPEC]] as const) {
  it(`${name}: low obstacles round the floor of the hull`, () => {
    console.log(lowHits(name, spec).rows.join('\n'));
  });
}
