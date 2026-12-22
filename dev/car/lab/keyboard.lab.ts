// A keyboard driver on the real road: three keys' worth of steering (left, none, right) through the
// input lane's own ramp, chosen by a simple preview of where the car will be. It measures how
// much work it is to keep the car in its lane at a brisk pace in each drive mode.
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { PHYSICS_DT } from '../../../src/app/types';
import { rotate } from '../../../src/car/math';
import type { DriveModeId } from '../../../src/car/modes';
import type { CarSpec } from '../../../src/car/spec';
import { createVehicle } from '../../../src/car/vehicle';
import { SCENE_AUTUMN } from '../../../src/config/scene-autumn';
import { keyboardSteer, ramp } from '../../../src/input/filters';
import { DEFAULT_INPUT_TUNING } from '../../../src/input';
import { createRoadPath } from '../../../src/world/road-path';
import { createRibbonPhysics } from '../fixtures';
import { coupeSpec, HYPERCAR_SPEC, init, kmh } from './rig';

beforeAll(init);
const deg = (r: number): number => (r * 180) / Math.PI;

function drive(spec: CarSpec, mode: DriveModeId, cruiseKmh: number, latAccel: number, preview = 0.75, deadband = 0.25): string {
  const road = createRoadPath(SCENE_AUTUMN.road);
  const physics = createRibbonPhysics(RAPIER, road, 16, 2);
  const car = createVehicle(physics, road, SCENE_AUTUMN.road.spawnDistance, { spec, mode });
  const T = DEFAULT_INPUT_TUNING;
  let steer = 0, throttle = 0, brake = 0, key = 0, hint: number | undefined;
  let t = 0, travelled = 0, last = SCENE_AUTUMN.road.spawnDistance;
  let maxErr = 0, sumErr = 0, n = 0, presses = 0, heldSteps = 0, maxLat = 0, maxSlip = 0, offRoad = 0, maxV = 0, minV = 1e9, sumJerk = 0, prevLat = 0, pedalSwitches = 0, prevPedal = 0;
  let escSteps = 0, tcSteps = 0, absSteps = 0;
  while (travelled < road.length * 1.0 && t < 400) {
    const s = car.state();
    const near = road.closest(s.position, hint);
    hint = near.distance;
    const here = road.sample(near.distance);
    const f = rotate(s.quaternion, { x: 1, y: 0, z: 0 });
    const v = Math.max(0, s.speedMps);
    const tel = car.telemetry();
    const laneError = near.lateral - here.halfWidth / 2;
    const heading = Math.atan2(-(f.x * here.right.x + f.z * here.right.z), f.x * here.tangent.x + f.z * here.tangent.z);
    // where the car will be, relative to its lane, in `preview` seconds
    const ahead = road.sample(near.distance + v * preview);
    const kAhead = (here.curvature + ahead.curvature) / 2;
    const predicted = laneError - v * Math.sin(heading) * preview - 0.5 * (tel.yawRate - v * kAhead) * v * preview * preview;
    const want = predicted > deadband ? 1 : predicted < -deadband ? -1 : 0;
    if (want !== key) { if (want !== 0) presses++; key = want; }
    if (key !== 0) heldSteps++;
    steer = keyboardSteer(steer, key, PHYSICS_DT, T.keyboardSteer);
    // speed: slow for the bends ahead like a brisk human would, otherwise hold the cruise
    let vTarget = cruiseKmh / 3.6;
    for (let ds = 0; ds < v * 3 + 20; ds += 5) {
      const k = Math.abs(road.sample(near.distance + ds).curvature);
      if (k > 1e-4) vTarget = Math.min(vTarget, Math.sqrt(Math.sqrt(latAccel / k) ** 2 + 2 * 3.5 * Math.max(0, ds - 5)));
    }
    const pedal = v < vTarget - 1 ? 1 : v > vTarget + 2.5 ? -1 : v > vTarget ? 0 : prevPedal === 1 && v < vTarget ? 1 : 0;
    if (pedal !== prevPedal) pedalSwitches++;
    prevPedal = pedal;
    throttle = ramp(throttle, pedal === 1 ? 1 : 0, T.throttleRise, T.throttleFall, PHYSICS_DT);
    brake = ramp(brake, pedal === -1 ? 1 : 0, T.brakeRise, T.brakeFall, PHYSICS_DT);
    car.step({ throttle, brake, steer, handbrake: false }, PHYSICS_DT);
    physics.step();
    t += PHYSICS_DT;
    let dd = near.distance - last;
    if (dd < -road.length / 2) dd += road.length;
    travelled += dd;
    last = near.distance;
    if (t > 8) {
      maxErr = Math.max(maxErr, Math.abs(laneError)); sumErr += Math.abs(laneError); n++;
      maxLat = Math.max(maxLat, Math.abs(tel.lateralAccel));
      const right = rotate(s.quaternion, { x: 0, y: 0, z: 1 });
      const vR = s.linearVelocity.x * right.x + s.linearVelocity.y * right.y + s.linearVelocity.z * right.z;
      maxSlip = Math.max(maxSlip, Math.abs(Math.atan2(-vR, v + 1e-6)));
      if (Math.abs(near.lateral) + 0.95 > here.halfWidth) offRoad++;
      maxV = Math.max(maxV, v); minV = Math.min(minV, v);
      sumJerk += Math.abs(tel.lateralAccel - prevLat) / PHYSICS_DT;
      if (tel.esc) escSteps++;
      if (tel.tc) tcSteps++;
      if (tel.abs) absSteps++;
    }
    prevLat = tel.lateralAccel;
  }
  const secs = t - 8;
  return `${spec.id.padEnd(15)} ${mode.padEnd(7)} cruise ${cruiseKmh}: lap ${t.toFixed(0)} s, speed ${kmh(minV).toFixed(0)}..${kmh(maxV).toFixed(0)} km/h, lane err max ${maxErr.toFixed(2)} mean ${(sumErr / n).toFixed(2)} m, steering presses ${(presses / secs).toFixed(2)}/s (key held ${(100 * heldSteps / (t / PHYSICS_DT)).toFixed(0)} %), pedal changes ${(pedalSwitches / secs).toFixed(2)}/s, max lat ${maxLat.toFixed(1)} m/s², mean lat jerk ${(sumJerk / n).toFixed(1)} m/s³, max slip ${deg(maxSlip).toFixed(1)}°, wheel over the edge ${(offRoad * PHYSICS_DT).toFixed(1)} s, esc ${(100 * escSteps / n).toFixed(0)} % tc ${(100 * tcSteps / n).toFixed(0)} % abs ${(100 * absSteps / n).toFixed(0)} %`;
}

it('keyboard laps', () => {
  const rows: string[] = [];
  for (const spec of [coupeSpec(), HYPERCAR_SPEC]) {
    for (const mode of ['comfort', 'sport', 'track'] as DriveModeId[]) {
      rows.push(drive(spec, mode, 70, 4));
      rows.push(drive(spec, mode, 100, 5.5));
      rows.push(drive(spec, mode, 130, 7));
    }
  }
  console.log(rows.join('\n'));
});
