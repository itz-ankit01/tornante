// The car on the game's real colliders (road trimesh with crown, shoulder, swale and bank, plus
// the terrain heightfield), built the way src/world builds them. Needs no GPU.
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT, type PhysicsContext } from '../../../src/app/types';
import { createAutopilot } from '../../../src/car/autopilot';
import type { ImpactEvent } from '../../../src/car/impact';
import { rotate } from '../../../src/car/math';
import type { CarSpec } from '../../../src/car/spec';
import { createVehicle } from '../../../src/car/vehicle';
import { SCENE_AUTUMN } from '../../../src/config/scene-autumn';
import { buildRoadChunks, mergeArrays } from '../../../src/world/road-mesh';
import { createRoadPath } from '../../../src/world/road-path';
import { heightfieldData, TerrainModel } from '../../../src/world/terrain-model';
import { coupeSpec, HYPERCAR_SPEC, init, kmh } from './rig';

beforeAll(init);
const deg = (r: number): number => (r * 180) / Math.PI;

const road = createRoadPath(SCENE_AUTUMN.road);
const terrain = new TerrainModel(road, SCENE_AUTUMN);
const chunks = buildRoadChunks(road, terrain, { spacing: 1.5, chunkLength: 100 });
const merged = mergeArrays(chunks.flatMap((c) => [c.asphalt, c.ground]));
const hf = heightfieldData(terrain);

function worldPhysics(): PhysicsContext {
  const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
  world.timestep = PHYSICS_DT;
  const flags = RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES | RAPIER.TriMeshFlags.MERGE_DUPLICATE_VERTICES;
  world.createCollider(RAPIER.ColliderDesc.trimesh(merged.positions, merged.indices, flags).setFriction(1.0).setRestitution(0));
  world.createCollider(RAPIER.ColliderDesc.heightfield(hf.nrows, hf.ncols, hf.heights, new RAPIER.Vector3(hf.scale.x, hf.scale.y, hf.scale.z), RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES).setTranslation(hf.center.x, hf.center.y, hf.center.z).setFriction(0.8));
  return { RAPIER, world, step: () => world.step() };
}

function lap(spec: CarSpec): void {
  const physics = worldPhysics();
  const car = createVehicle(physics, road, SCENE_AUTUMN.road.spawnDistance, { spec });
  const impacts: ImpactEvent[] = [];
  car.onImpact((e) => impacts.push(e));
  const ap = createAutopilot(road);
  ap.engaged = true;
  let t = 0, travelled = 0, last = SCENE_AUTUMN.road.spawnDistance, maxErr = 0, minH = 1e9, maxH = -1e9, maxPitch = 0, maxRoll = 0, minContacts = 4;
  const t0 = performance.now();
  while (travelled < road.length * 1.02 && t < 300) {
    car.step(ap.compute(car.state()), PHYSICS_DT);
    physics.step();
    t += PHYSICS_DT;
    const info = ap.telemetry();
    let dd = info.distance - last;
    if (dd < -road.length / 2) dd += road.length;
    travelled += dd;
    last = info.distance;
    if (t > 3) {
      maxErr = Math.max(maxErr, Math.abs(info.laneError));
      const s = car.state();
      const h = s.position.y - road.sample(info.distance).position.y;
      minH = Math.min(minH, h); maxH = Math.max(maxH, h);
      const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
      const f = rotate(s.quaternion, { x: 1, y: 0, z: 0 });
      maxPitch = Math.max(maxPitch, Math.abs(Math.asin(f.y) - Math.asin(road.sample(info.distance).tangent.y)));
      maxRoll = Math.max(maxRoll, Math.abs(Math.asin(rotate(s.quaternion, { x: 0, y: 0, z: 1 }).y)));
      minContacts = Math.min(minContacts, car.telemetry().wheelsInContact);
      void up;
    }
  }
  const ms = performance.now() - t0;
  console.log(`${spec.id} lap on the real colliders: ${travelled.toFixed(0)} m in ${t.toFixed(1)} s, lane err max ${maxErr.toFixed(3)}, origin height above centre line ${minH.toFixed(3)}..${maxH.toFixed(3)} m, pitch vs road max ${deg(maxPitch).toFixed(2)}°, roll max ${deg(maxRoll).toFixed(2)}°, min wheels down ${minContacts}, impacts ${impacts.length}${impacts.length ? ' ' + impacts.slice(0, 4).map((e) => `${e.speedChange.toFixed(2)}${e.zone}`).join(',') : ''}, ${((ms / (t / PHYSICS_DT)) * 1000).toFixed(0)} µs/step, triangles ${merged.indices.length / 3}`);
}

function excursion(spec: CarSpec, speedKmh: number, side: 1 | -1, reach: number): void {
  const physics = worldPhysics();
  const start = 380;
  const car = createVehicle(physics, road, start, { spec });
  const impacts: ImpactEvent[] = [];
  car.onImpact((e) => impacts.push(e));
  const ap = createAutopilot(road, { cruiseSpeed: speedKmh / 3.6 });
  ap.engaged = true;
  let t = 0;
  const run = (secs: number, fn: () => { throttle?: number; brake?: number; steer?: number } | null): void => {
    for (let i = 0; i < Math.round(secs / PHYSICS_DT); i++) {
      const c = fn();
      car.step(c ? { ...NEUTRAL_CONTROLS, ...c } : ap.compute(car.state()), PHYSICS_DT);
      physics.step();
      t += PHYSICS_DT;
    }
  };
  run(14, () => null); // autopilot up to speed
  const v0 = car.state().speedMps;
  let maxLat = 0, maxY = -1e9, minContacts = 4, maxTilt = 0, maxSlip = 0, minV = v0;
  const rows: string[] = [];
  // a simple driver: aim for a lateral offset, hold it, come back
  const drive = (target: number, secs: number): void => {
    let n = 0;
    run(secs, () => {
      const s = car.state();
      const near = road.closest(s.position);
      const here = road.sample(near.distance);
      const f = rotate(s.quaternion, { x: 1, y: 0, z: 0 });
      const heading = Math.atan2(-(f.x * here.right.x + f.z * here.right.z), f.x * here.tangent.x + f.z * here.tangent.z);
      const steer = Math.max(-0.6, Math.min(0.6, 0.1 * (near.lateral - target) - 3.2 * heading - 2.2 * here.curvature * -1 * 0));
      const right = rotate(s.quaternion, { x: 0, y: 0, z: 1 });
      const vR = s.linearVelocity.x * right.x + s.linearVelocity.y * right.y + s.linearVelocity.z * right.z;
      maxSlip = Math.max(maxSlip, Math.abs(Math.atan2(-vR, Math.abs(s.speedMps) + 1e-6)));
      maxLat = Math.max(maxLat, side * near.lateral);
      const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
      maxTilt = Math.max(maxTilt, Math.acos(Math.min(1, up.y)));
      maxY = Math.max(maxY, s.position.y - terrain.heightAt(s.position.x, s.position.z));
      minContacts = Math.min(minContacts, car.telemetry().wheelsInContact);
      minV = Math.min(minV, s.speedMps);
      if (n++ % 60 === 0) rows.push(`  t=${t.toFixed(1)} lat=${near.lateral.toFixed(2)} v=${kmh(s.speedMps).toFixed(0)} tilt=${deg(Math.acos(Math.min(1, up.y))).toFixed(1)}° above ground=${(s.position.y - terrain.heightAt(s.position.x, s.position.z)).toFixed(3)} wheels=${car.telemetry().wheelsInContact} surf=${car.telemetry().wheelSurface.map((x) => x[0]).join('')} susp=${s.wheels.map((w) => w.suspensionLength.toFixed(3)).join(',')}`);
      return { throttle: 0.18, steer };
    });
  };
  drive(side * reach, 5);
  drive(1.6, 6);
  const end = road.closest(car.state().position);
  console.log(`${spec.id} excursion at ${speedKmh} km/h to ${side * reach} m: reached ${(side * maxLat).toFixed(2)} m, speed ${kmh(v0).toFixed(0)} → min ${kmh(minV).toFixed(0)} → ${kmh(car.state().speedMps).toFixed(0)} km/h, max tilt ${deg(maxTilt).toFixed(1)}°, max slip ${deg(maxSlip).toFixed(1)}°, max height above ground ${maxY.toFixed(3)}, min wheels down ${minContacts}, impacts ${impacts.length}${impacts.length ? ' ' + impacts.slice(0, 5).map((e) => `${e.speedChange.toFixed(2)}${e.zone}`).join(',') : ''}, end lateral ${end.lateral.toFixed(2)}\n` + rows.join('\n'));
}

it('laps on the real colliders', () => {
  lap(coupeSpec());
  lap(HYPERCAR_SPEC);
});

it('excursions onto the verge', () => {
  for (const spec of [coupeSpec(), HYPERCAR_SPEC]) {
    excursion(spec, 60, 1, 4.6);
    excursion(spec, 90, 1, 6.0);
    excursion(spec, 90, -1, 6.5);
    excursion(spec, 120, 1, 8.0);
  }
});
