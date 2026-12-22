// Drift-offs on the lake's real colliders: from many places round the loop the car holds a speed
// with no steering until the road bends away and it meets whatever stands at the side (kerbs,
// rock faces, guard rails, posts, walls). For each run: speed at the first touch, the least speed
// in the next 3 s, the largest yaw rate, the heading against the road 3 s after the touch, and
// whether it spun (heading more than 90° off the road) or was launched.
//   dev/car/lab/run.sh lakedrift        LD_SPEEDS=60,90,120 LD_STEP=300 LD_CAR=m4|coupe|hypercar LD_MODE=comfort
//   LD_SHAPE='{"apron":0.2,...}' tries another collision body; GUARD=... another contact guard (lowhit.ts)
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { rotate } from '../../../src/car/math';
import type { DriveModeId } from '../../../src/car/modes';
import { createVehicle, lanePose } from '../../../src/car/vehicle';
import { lakePhysics } from './lakeworld';
import { guardFromEnv } from './lowhit';
import { coupeSpec, HYPERCAR_SPEC, init, m4Spec } from './rig';
import { deg, env, shaped } from './scrape';

beforeAll(init);

const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));

it('lakedrift', () => {
  const carName = env('LD_CAR') ?? 'm4';
  const spec = carName === 'coupe' ? coupeSpec() : carName === 'hypercar' ? HYPERCAR_SPEC : m4Spec();
  const mode = (env('LD_MODE') ?? 'comfort') as DriveModeId;
  const speeds = (env('LD_SPEEDS') ?? '60,90,120').split(',').map(Number);
  const stepM = Number(env('LD_STEP') ?? 300);
  const shape = env('LD_SHAPE');
  const collider = shape ? shaped(JSON.parse(shape))(spec) : undefined;
  const { physics, lake, kindOf } = lakePhysics();
  const road = lake.road;
  const car = createVehicle(physics, road, lake.spawnDistance, { spec, mode, collider, contactGuard: guardFromEnv() });
  const rows: string[] = [];
  let runs = 0, spins = 0, launches = 0, stops = 0, touched = 0;
  let worstYaw = 0, worstHeading = 0;
  // height of the car's origin above whatever is under it (ignoring the car itself)
  const ray = new physics.RAPIER.Ray({ x: 0, y: 0, z: 0 }, { x: 0, y: -1, z: 0 });
  let groundUp = { x: 0, y: 1, z: 0 };
  const above = (p: { x: number; y: number; z: number }): number => {
    ray.origin = { x: p.x, y: p.y + 2, z: p.z };
    const hit = physics.world.castRayAndGetNormal(ray, 40, true, undefined, undefined, undefined, car.body);
    if (!hit) return 0;
    groundUp = { x: hit.normal.x, y: hit.normal.y, z: hit.normal.z };
    return hit.timeOfImpact - 2;
  };
  const tangentAngle = (fx: number, fz: number, d: number): number => {
    const s = road.sample(d);
    return wrap(Math.atan2(-fz, fx) - Math.atan2(-s.tangent.z, s.tangent.x));
  };
  for (const speed of speeds) {
    const only = env('LD_START');
    for (let start = only ? Number(only) : 30; only ? start === Number(only) : start < road.length - 200; start += stepM) {
      // skip the tunnel and the viaduct: nothing to drift into, or a deck edge
      car.resetTo(start);
      const pose = lanePose(road, start);
      car.body.setTranslation(pose.position, true);
      let hint: number | undefined = start;
      let firstTouch = -1;
      let what = '';
      let vTouch = 0, vMin = Infinity, yawMax = 0, headingAfter = 0, rise = 0, tilt = 0;
      let spun = false;
      const steps = Math.round(20 / PHYSICS_DT);
      for (let i = 0; i < steps; i++) {
        const s = car.state();
        const v = s.speedMps;
        // hold the speed, no steering; the driver lifts once something has been hit
        const throttle = firstTouch >= 0 ? 0 : Math.max(0, Math.min(1, 0.15 + 0.4 * (speed / 3.6 - v)));
        car.step({ ...NEUTRAL_CONTROLS, throttle }, PHYSICS_DT);
        physics.step();
        const fix = road.closest(s.position, hint);
        hint = fix.distance;
        if (firstTouch < 0) {
          // a touch: the body against anything, or a wheel on a kerb or off the ground ribbon
          let hit = '';
          for (let c = 0; c < car.body.numColliders() && !hit; c++) {
            physics.world.contactPairsWith(car.body.collider(c), (other) => {
              if (hit) return;
              physics.world.contactPair(car.body.collider(c), other, (m) => {
                if (!hit && m.numContacts() > 0) hit = kindOf(other.handle) ?? 'other';
              });
            });
          }
          for (let w = 0; w < 4 && !hit; w++) {
            const g = car.controller.wheelGroundObject(w);
            const k = g ? kindOf(g.handle) : undefined;
            if (k && k !== 'ground') hit = `wheel on ${k}`;
          }
          if (hit) {
            firstTouch = i;
            what = hit;
            vTouch = v;
          }
          if (i * PHYSICS_DT > 14) break; // it never left the road
          continue;
        }
        const t = (i - firstTouch) * PHYSICS_DT;
        if (only) {
          const q = car.body.rotation();
          for (let c = 0; c < car.body.numColliders(); c++) {
            physics.world.contactPairsWith(car.body.collider(c), (other) => {
              physics.world.contactPair(car.body.collider(c), other, (m, flipped) => {
                const n = m.normal();
                const sg = flipped ? 1 : -1;
                const inv = { x: -q.x, y: -q.y, z: -q.z, w: q.w };
                const nl = rotate(inv, { x: sg * n.x, y: sg * n.y, z: sg * n.z });
                for (let k = 0; k < m.numContacts(); k++) {
                  const lp = flipped ? m.localContactPoint2(k) : m.localContactPoint1(k);
                  const J = m.contactImpulse(k);
                  if (lp && J > 300) rows.push(`    t ${t.toFixed(3)} v ${(car.state().speedMps * 3.6).toFixed(0)} km/h c${c} ${kindOf(other.handle) ?? '?'} p(${lp.x.toFixed(2)},${lp.y.toFixed(2)},${lp.z.toFixed(2)}) n(${nl.x.toFixed(2)},${nl.y.toFixed(2)},${nl.z.toFixed(2)}) J ${J.toFixed(0)}`);
                }
              });
            });
          }
        }
        const s1 = car.state();
        const f = rotate(s1.quaternion, { x: 1, y: 0, z: 0 });
        const up = rotate(s1.quaternion, { x: 0, y: 1, z: 0 });
        const h = tangentAngle(f.x, f.z, fix.distance);
        vMin = Math.min(vMin, Math.hypot(s1.linearVelocity.x, s1.linearVelocity.z));
        yawMax = Math.max(yawMax, Math.abs(car.telemetry().yawRate));
        rise = Math.max(rise, above(s1.position));
        tilt = Math.max(tilt, Math.acos(Math.min(1, up.y)));
        void groundUp;
        if (Math.abs(h) > Math.PI / 2) spun = true;
        if (t >= 3) {
          headingAfter = h;
          break;
        }
      }
      if (firstTouch < 0) continue;
      runs++;
      touched++;
      const launched = rise > 0.8 || tilt > Math.PI / 4;
      const stopped = vMin < 0.3 * vTouch;
      if (spun) spins++;
      if (launched) launches++;
      if (stopped) stops++;
      worstYaw = Math.max(worstYaw, yawMax);
      worstHeading = Math.max(worstHeading, Math.abs(headingAfter));
      rows.push(`${String(speed).padStart(3)} km/h from ${String(start).padStart(4)} m: ${what.padEnd(16)} at ${(vTouch * 3.6).toFixed(0).padStart(3)} km/h, least ${(vMin * 3.6).toFixed(0).padStart(3)} km/h, yaw max ${yawMax.toFixed(2)} rad/s, heading after 3 s ${deg(headingAfter).toFixed(0).padStart(4)}°, rise ${rise.toFixed(2)} m, tilt ${deg(tilt).toFixed(0)}°${spun ? '  SPUN' : ''}${launched ? '  LAUNCHED' : ''}${stopped ? '  STOPPED' : ''}`);
    }
  }
  rows.push(`${carName} ${mode}${shape ? ` shape ${shape}` : ''}${env('GUARD') ? ` guard ${env('GUARD')}` : ''}: ${runs} touches; spun ${spins}, launched ${launches}, nearly stopped (under 30 % of the speed) ${stops}; worst yaw ${worstYaw.toFixed(2)} rad/s, worst heading after 3 s ${deg(worstHeading).toFixed(0)}°`);
  console.log(rows.join('\n'));
});
