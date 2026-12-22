import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { PHYSICS_DT, type RoadPath } from '../../../src/app/types';
import { createAutopilot } from '../../../src/car/autopilot';
import { rotate } from '../../../src/car/math';
import type { DriveModeId } from '../../../src/car/modes';
import type { CarSpec } from '../../../src/car/spec';
import { createVehicle } from '../../../src/car/vehicle';
import { SCENE_AUTUMN } from '../../../src/config/scene-autumn';
import { createRoadPath } from '../../../src/world/road-path';
import { createLoopRoad, createRibbonPhysics } from '../fixtures';
import { coupeSpec, HYPERCAR_SPEC, init, kmh } from './rig';

beforeAll(init);
const deg = (r: number): number => (r * 180) / Math.PI;

function lap(name: string, road: RoadPath, spec: CarSpec, mode: DriveModeId, spawn: number, laps = 1.02): void {
  const physics = createRibbonPhysics(RAPIER, road, 16, 2);
  const car = createVehicle(physics, road, spawn, { spec, mode });
  const ap = createAutopilot(road);
  ap.engaged = true;
  let travelled = 0, last = spawn, maxErr = 0, sumErr = 0, n = 0, minV = Infinity, maxV = 0, maxLat = 0, t = 0, maxSteerRate = 0, prevSteer = 0;
  const t0 = performance.now();
  let maxY = -1e9, minY = 1e9;
  while (travelled < road.length * laps && t < 600) {
    const state = car.state();
    const c = ap.compute(state);
    car.step(c, PHYSICS_DT);
    physics.step();
    t += PHYSICS_DT;
    const info = ap.telemetry();
    let dd = info.distance - last;
    if (dd < -road.length / 2) dd += road.length;
    if (dd > road.length / 2) dd -= road.length;
    travelled += dd;
    last = info.distance;
    maxSteerRate = Math.max(maxSteerRate, Math.abs(c.steer - prevSteer) / PHYSICS_DT);
    prevSteer = c.steer;
    if (t > 3) { maxErr = Math.max(maxErr, Math.abs(info.laneError)); sumErr += Math.abs(info.laneError); n++; }
    if (t > 12) {
      const v = state.speedMps;
      minV = Math.min(minV, v); maxV = Math.max(maxV, v);
      maxLat = Math.max(maxLat, Math.abs(car.telemetry().lateralAccel));
      const sy = state.position.y - road.sample(info.distance).position.y;
      maxY = Math.max(maxY, sy); minY = Math.min(minY, sy);
    }
  }
  const ms = performance.now() - t0;
  console.log(`${name} ${spec.id} ${mode}: lap ${travelled.toFixed(0)} m in ${t.toFixed(1)} s, lane err max ${maxErr.toFixed(3)} mean ${(sumErr / n).toFixed(3)} m, v ${kmh(minV).toFixed(0)}..${kmh(maxV).toFixed(0)} km/h, max lat ${maxLat.toFixed(2)} m/s², ride height ${minY.toFixed(3)}..${maxY.toFixed(3)}, steer rate max ${maxSteerRate.toFixed(2)}/s, gear ${car.telemetry().gear}, ${(ms / (t / PHYSICS_DT) * 1000).toFixed(0)} µs/step`);
}

it('laps', () => {
  const real = createRoadPath(SCENE_AUTUMN.road);
  for (const spec of [coupeSpec(), HYPERCAR_SPEC]) {
    for (const mode of ['comfort', 'sport', 'track'] as DriveModeId[]) lap('real road', real, spec, mode, SCENE_AUTUMN.road.spawnDistance);
    lap('loop', createLoopRoad(), spec, 'comfort', 20);
    lap('tight loop', createLoopRoad({ radius: 170, harmonics: [[3, 0.2, 0.4], [5, 0.035, 1.3]] }), spec, 'comfort', 50);
  }
});

function recover(name: string, spec: CarSpec, lateral: number, headingDeg: number, mode: DriveModeId = 'comfort', speed = 0): void {
  const road = createRoadPath(SCENE_AUTUMN.road);
  const physics = createRibbonPhysics(RAPIER, road, 16, 2);
  const spawn = 400;
  const car = createVehicle(physics, road, spawn, { spec, mode });
  for (let i = 0; i < 60; i++) { car.step({ throttle: 0, brake: 0, steer: 0, handbrake: false }, PHYSICS_DT); physics.step(); }
  // place the car at `lateral` metres right of the centre line, turned `headingDeg` left of the road direction
  const s = road.sample(spawn);
  const right = { x: s.right.x, y: 0, z: s.right.z };
  const yaw = Math.atan2(-s.tangent.z, s.tangent.x) + (headingDeg * Math.PI) / 180;
  car.body.setTranslation({ x: s.position.x + right.x * lateral, y: s.position.y + 0.03, z: s.position.z + right.z * lateral }, true);
  car.body.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }, true);
  const f = rotate(car.body.rotation(), { x: 1, y: 0, z: 0 });
  car.body.setLinvel({ x: f.x * speed, y: 0, z: f.z * speed }, true);
  for (let i = 0; i < 30; i++) { car.step({ throttle: 0, brake: 0, steer: 0, handbrake: false }, PHYSICS_DT); physics.step(); }
  const ap = createAutopilot(road);
  ap.engaged = true;
  const rows: string[] = [];
  let t = 0, tDone = -1, maxAbsLat = 0, minLat = 1e9, maxLatAcc = 0, phases = '', lastPhase = '';
  let maxSteerJump = 0, prevSteer = 0;
  while (t < 60) {
    const st = car.state();
    const c = ap.compute(st);
    car.step(c, PHYSICS_DT);
    physics.step();
    t += PHYSICS_DT;
    const info = ap.telemetry();
    const lat = info.laneError + road.sample(info.distance).halfWidth / 2;
    maxAbsLat = Math.max(maxAbsLat, Math.abs(lat)); minLat = Math.min(minLat, lat);
    maxLatAcc = Math.max(maxLatAcc, Math.abs(car.telemetry().lateralAccel));
    maxSteerJump = Math.max(maxSteerJump, Math.abs(c.steer - prevSteer) / PHYSICS_DT); prevSteer = c.steer;
    if (info.phase !== lastPhase) { phases += ` ${info.phase}@${t.toFixed(1)}`; lastPhase = info.phase; }
    if (Math.round(t / PHYSICS_DT) % 120 === 0 && t < 26) rows.push(`   t=${t.toFixed(0)} lat=${lat.toFixed(2)} err=${info.laneError.toFixed(2)} head=${deg(info.headingError).toFixed(0)}° v=${kmh(st.speedMps).toFixed(0)} ${info.phase} steer=${c.steer.toFixed(2)} thr=${c.throttle.toFixed(2)} brk=${c.brake.toFixed(2)} gear=${car.telemetry().gear}`);
    if (tDone < 0 && Math.abs(info.laneError) < 0.3 && Math.abs(info.headingError) < 0.05 && st.speedMps > 5) tDone = t;
  }
  const info = ap.telemetry();
  console.log(`${name} ${spec.id}: start lateral ${lateral} m heading ${headingDeg}° v ${speed} → settled in lane after ${tDone.toFixed(1)} s; lateral range ${minLat.toFixed(2)}..${maxAbsLat.toFixed(2)} m, max lat acc ${maxLatAcc.toFixed(2)}, max steer rate ${maxSteerJump.toFixed(1)}/s, end err ${info.laneError.toFixed(2)} v ${kmh(car.state().speedMps).toFixed(0)}; phases${phases}\n` + rows.join('\n'));
}

it('recoveries', () => {
  for (const spec of [coupeSpec(), HYPERCAR_SPEC]) {
    recover('off right', spec, 6, 0);
    recover('off left', spec, -6, 0);
    recover('off right moving', spec, 6, -8, 'comfort', 15);
    recover('wrong lane', spec, -1.6, 0);
    recover('across the road', spec, 1.6, 90);
    recover('wrong way', spec, 1.6, 180);
    recover('wrong way left lane', spec, -1.6, 175);
    recover('wrong way diagonal', spec, 0.5, 140);
  }
});
