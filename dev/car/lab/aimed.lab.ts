// Aimed at the roadside on the lake's real colliders: the car pointed at the rock face (and at the
// kerb in front of it) at 30, 60 and 90° to the road, driven in at 30, 60 and 90 km/h with no hands.
// It must be stopped by the rock (never through it) and its wheels must still climb the kerb.
//   AIM_AT=76,268 AIM_SIDE=-1 dev/car/lab/run.sh aimed
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { rotate } from '../../../src/car/math';
import { deriveSetup } from '../../../src/car/setup';
import { createVehicle } from '../../../src/car/vehicle';
import { lakePhysics } from './lakeworld';
import { init, m4Spec } from './rig';
import { env } from './scrape';

beforeAll(init);

it('aimed', () => {
  const spec = m4Spec();
  const nose = deriveSetup(spec).front.x + spec.frontOverhangM;
  const { physics, lake, kindOf } = lakePhysics();
  const road = lake.road;
  const car = createVehicle(physics, road, lake.spawnDistance, { spec });
  const side = Number(env('AIM_SIDE') ?? -1);
  const rows: string[] = [];
  let through = 0, runs = 0, noKerb = 0;
  for (const at of (env('AIM_AT') ?? '76,112,268').split(',').map(Number)) {
    // the rock's nearest face here, from its boxes
    let face = Infinity;
    for (const b of lake.boxes) {
      if (b.kind !== 'rock') continue;
      const c = road.closest({ x: b.center[0], y: 0, z: b.center[2] }, at);
      if (Math.abs(c.distance - at) < 3 && Math.sign(c.lateral) === side) face = Math.min(face, Math.abs(c.lateral) - b.half[2]);
    }
    for (const angle of [30, 60, 90]) {
      for (const kmh of [30, 60, 90]) {
        runs++;
        const s = road.sample(at - 30);
        // start in the far lane, pointing `angle` toward the rock side
        void s;
        // place it so that, going straight, it meets the rock near `at`, starting 1 m inside the far lane
        const startLat = -side * 1.7;
        const run = (face - startLat * side) / Math.sin((angle * Math.PI) / 180);
        const back = run * Math.cos((angle * Math.PI) / 180);
        const p = road.sample(at - back);
        car.resetTo(at - back);
        const yaw = Math.atan2(-p.tangent.z, p.tangent.x) + (side < 0 ? 1 : -1) * ((angle * Math.PI) / 180);
        const fwd = { x: Math.cos(yaw), z: -Math.sin(yaw) };
        // already moving at speed in the far lane (the wheels spin up within a few steps)
        car.body.setTranslation({ x: p.position.x + p.right.x * startLat, y: p.position.y + 0.05, z: p.position.z + p.right.z * startLat }, true);
        car.body.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }, true);
        car.body.setLinvel({ x: fwd.x * (kmh / 3.6), y: 0, z: fwd.z * (kmh / 3.6) }, true);
        let deepest = -Infinity, wheelOnKerb = false, hitRock = false, hint: number | undefined = at;
        for (let i = 0; i < Math.round(5 / PHYSICS_DT); i++) {
          const v = car.state().speedMps;
          car.step({ ...NEUTRAL_CONTROLS, throttle: hitRock ? 0 : Math.max(0, Math.min(1, 0.2 + 0.5 * (kmh / 3.6 - v))) }, PHYSICS_DT);
          physics.step();
          const st = car.state();
          const f = rotate(st.quaternion, { x: 1, y: 0, z: 0 });
          const tip = { x: st.position.x + f.x * nose, y: st.position.y, z: st.position.z + f.z * nose };
          const c = road.closest(tip, hint);
          hint = c.distance;
          if (Math.sign(c.lateral) === side) deepest = Math.max(deepest, Math.abs(c.lateral) - face);
          for (let w = 0; w < 4; w++) {
            const g = car.controller.wheelGroundObject(w);
            if (g && kindOf(g.handle) === 'kerb') wheelOnKerb = true;
          }
          for (let k = 0; k < car.body.numColliders() && !hitRock; k++) {
            physics.world.contactPairsWith(car.body.collider(k), (o) => { if (kindOf(o.handle) === 'rock') hitRock = true; });
          }
        }
        if (deepest > 0.1) through++;
        if (!wheelOnKerb) noKerb++;
        rows.push(`at ${at} m (rock face ${face.toFixed(2)} m out), ${angle}°, ${kmh} km/h: nose at most ${deepest.toFixed(2)} m past the face, ${hitRock ? 'stopped by the rock' : 'did not reach the rock'}, wheels ${wheelOnKerb ? 'climbed the kerb' : 'never on the kerb'}, end ${(car.state().speedMps * 3.6).toFixed(0)} km/h`);
      }
    }
  }
  rows.push(`${runs} runs: nose more than 0.1 m into the rock ${through}; wheels never on the kerb ${noKerb}`);
  console.log(rows.join('\n'));
});
