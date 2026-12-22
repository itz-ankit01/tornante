import { beforeAll, it } from 'vitest';
import type { ImpactEvent } from '../../../src/car/impact';
import { rotate } from '../../../src/car/math';
import { addPost } from '../fixtures';
import { coupeSpec, HYPERCAR_SPEC, init, kmh, rig, seconds } from './rig';

beforeAll(init);
const deg = (r: number): number => (r * 180) / Math.PI;

for (const [name, spec] of [['coupe', coupeSpec()], ['hypercar', HYPERCAR_SPEC]] as const) {
  it(`${name}: hits a post`, () => {
    for (const [speedKmh, offset, radius] of [[30, 0, 0.2], [50, 0, 0.2], [50, 0.6, 0.2], [50, 0.95, 0.2], [100, 0, 0.12], [100, 0.5, 0.2], [200, 0, 0.1], [250, 0.3, 0.08]] as const) {
      const r = rig(spec);
      const events: ImpactEvent[] = [];
      r.car.onImpact((e) => events.push(e));
      r.tick({}, seconds(0.5));
      r.until(() => r.car.state().speedMps >= speedKmh / 3.6, { throttle: 1 }, 60);
      const s0 = r.car.state();
      // put a post 25 m ahead, `offset` metres to the right of the car's centre line
      const postX = s0.position.x + 25;
      addPost(r.physics, postX, s0.position.z + offset, radius, 6);
      let maxY = 0, maxPen = -1e9, maxUpV = 0, maxTilt = 0, hitV = 0;
      let throttle = 0.3;
      const nose = r.car.setup.front.x + spec.frontOverhangM;
      for (let i = 0; i < seconds(5); i++) {
        if (events.length > 0) throttle = 0;
        else hitV = r.car.state().speedMps;
        r.tick({ throttle });
        const s = r.car.state();
        maxY = Math.max(maxY, s.position.y);
        maxUpV = Math.max(maxUpV, s.linearVelocity.y);
        const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
        maxTilt = Math.max(maxTilt, Math.acos(Math.min(1, up.y)));
        if (Math.abs(s.position.z - (s0.position.z)) < 1.2 && offset === 0) maxPen = Math.max(maxPen, s.position.x + nose - (postX - radius));
      }
      r.car.pollImpacts();
      const end = r.car.state();
      const first = events[0];
      console.log(`${name} ${speedKmh} km/h offset ${offset} r ${radius}: events ${events.length}` + (first ? ` first Δv ${first.speedChange.toFixed(1)} m/s (${(first.speedChange * 3.6).toFixed(0)} km/h) impulse ${(first.impulse / 1000).toFixed(1)} kN·s zone ${first.zone} n=(${first.localNormal.x.toFixed(2)},${first.localNormal.y.toFixed(2)},${first.localNormal.z.toFixed(2)}) p=(${first.localPoint.x.toFixed(2)},${first.localPoint.y.toFixed(2)},${first.localPoint.z.toFixed(2)}) approach ${first.approachSpeed.toFixed(1)} strength ${first.strength01.toFixed(2)} fixed ${first.otherFixed}` : '') + ` | others ${events.slice(1).map((e) => `${e.speedChange.toFixed(1)}${e.zone[0]}`).join(',')} | hit at ${kmh(hitV).toFixed(0)} | max rise ${maxY.toFixed(3)} m, max up v ${maxUpV.toFixed(2)}, max tilt ${deg(maxTilt).toFixed(1)}°, deepest ${maxPen.toFixed(3)} m | end x-post ${(end.position.x - postX).toFixed(2)} z ${(end.position.z - s0.position.z).toFixed(2)} v ${end.speedMps.toFixed(2)} y ${end.position.y.toFixed(3)}`);
    }
  });
}
