// Autopilot recovery after a crash (work/round2/briefs/physics.md, item 4):
//   barrier  the car stopped across the road with its nose 10 cm from a guard rail or a rock face
//            (left or right side, 60 to 120° to the road); the autopilot is switched on
//   lake     drift-offs round the lake's real colliders: no steering until the car has hit
//            something and stopped (or 4 s after the hit), then the autopilot takes over
// For each: seconds until the car is back in its lane, pointing along it and moving (lane error
// under 0.5 m, heading under 9°, faster than 3 m/s, held 1 s), the phases it went through, and
// whether it said it was stuck.
//   dev/car/lab/run.sh recover          RECOVER=barrier,lake  RC_CAR=m4|coupe|hypercar
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT, type PhysicsContext, type RoadPath } from '../../../src/app/types';
import { createAutopilot } from '../../../src/car/autopilot';
import { createAutopilot as createAutopilotBefore } from './autopilot-before';
import { rotate } from '../../../src/car/math';
import { deriveSetup } from '../../../src/car/setup';
import type { CarSpec } from '../../../src/car/spec';
import { createVehicle, lanePose, type Vehicle } from '../../../src/car/vehicle';
import { createFlatPhysics, createStraightRoad } from '../fixtures';
import { lakePhysics } from './lakeworld';
import { coupeSpec, HYPERCAR_SPEC, init, m4Spec } from './rig';
import { deg, env } from './scrape';

beforeAll(init);

const want = (env('RECOVER') ?? 'barrier,lake').split(',');
const carName = env('RC_CAR') ?? 'm4';
const specOf = (): CarSpec => (carName === 'coupe' ? coupeSpec() : carName === 'hypercar' ? HYPERCAR_SPEC : m4Spec());

interface Outcome {
  settled: number;
  phases: string[];
  stuck: boolean;
  stuckAt: number;
  endLane: number;
  endHeading: number;
  endSpeed: number;
  minLat: number;
  maxLat: number;
}

/** Hands the car to the autopilot for `secs` seconds; returns when it settled (-1: never). */
function autopilotFrom(physics: PhysicsContext, road: RoadPath, car: Vehicle, secs: number): Outcome {
  const ap = env('RC_OLD') === '1' ? createAutopilotBefore(road, { vehicle: car }) : createAutopilot(road, { vehicle: car });
  ap.engaged = true;
  const out: Outcome = { settled: -1, phases: [], stuck: false, stuckAt: -1, endLane: 0, endHeading: 0, endSpeed: 0, minLat: Infinity, maxLat: -Infinity };
  let calm = 0;
  for (let i = 0; i < Math.round(secs / PHYSICS_DT); i++) {
    const s = car.state();
    car.step(ap.compute(s), PHYSICS_DT);
    physics.step();
    const info = ap.telemetry() as ReturnType<typeof ap.telemetry> & { stuck?: boolean };
    if (out.phases[out.phases.length - 1] !== info.phase) out.phases.push(info.phase);
    if (info.stuck === true && !out.stuck) {
      out.stuck = true;
      out.stuckAt = i * PHYSICS_DT;
    }
    const lat = info.laneError + road.sample(info.distance).halfWidth / 2;
    out.minLat = Math.min(out.minLat, lat);
    out.maxLat = Math.max(out.maxLat, lat);
    const ok = Math.abs(info.laneError) < 0.5 && Math.abs(info.headingError) < 0.15 && s.speedMps > 3;
    calm = ok ? calm + 1 : 0;
    if (out.settled < 0 && calm * PHYSICS_DT >= 1) {
      out.settled = i * PHYSICS_DT - 1;
      break;
    }
  }
  out.endLane = ap.telemetry().laneError;
  out.endHeading = ap.telemetry().headingError;
  out.endSpeed = car.state().speedMps;
  return out;
}

const row = (label: string, o: Outcome): string =>
  `${label}: ${o.settled >= 0 ? `back in lane and moving after ${o.settled.toFixed(1)} s` : `NOT RECOVERED (lane ${o.endLane.toFixed(1)} m, heading ${deg(o.endHeading).toFixed(0)}°, ${(o.endSpeed * 3.6).toFixed(0)} km/h)`}${o.settled > 15 ? ' (over 15 s)' : ''}; across ${o.minLat.toFixed(1)}..${o.maxLat.toFixed(1)} m; ${o.phases.join(' > ')}${o.stuck ? `; reported stuck at ${o.stuckAt.toFixed(1)} s` : ''}`;

if (want.includes('barrier')) {
  it('recover: stopped across the road against a barrier', () => {
    const rows: string[] = [];
    const spec = specOf();
    const setup = deriveSetup(spec);
    const nose = setup.front.x + spec.frontOverhangM;
    const halfWidth = 3.4;
    const barriers = [
      // [name, distance of the face beyond the paved edge, height, thickness, friction, restitution]
      ['guard rail', 0.5, 0.75, 0.18, 0.35, 0.18],
      ['rock face', 1.8, 2.5, 1.8, 0.7, 0.05],
    ] as const;
    for (const [name, beyond, height, thick, friction, restitution] of barriers) {
      for (const side of [-1, 1] as const) {
        for (const angle of [60, 90, 120]) {
          const physics = createFlatPhysics(RAPIER, 3000);
          const road = createStraightRoad(3000, halfWidth, 0, 0);
          const face = side * (halfWidth + beyond);
          physics.world.createCollider(RAPIER.ColliderDesc.cuboid(1400, height / 2, thick / 2).setTranslation(1500, height / 2, face + side * (thick / 2)).setFriction(friction).setRestitution(restitution));
          const car = createVehicle(physics, road, 400, { spec });
          for (let i = 0; i < 30; i++) { car.step({ ...NEUTRAL_CONTROLS }, PHYSICS_DT); physics.step(); }
          // heading `angle` degrees off the road, the nose toward the barrier on `side`
          const a = (angle * Math.PI) / 180;
          const yaw = side < 0 ? a : -a; // positive yaw turns the nose left, toward -Z
          const fx = Math.cos(yaw), fz = -Math.sin(yaw);
          // nose 10 cm from the face (the body's corner may be closer at 60° and 120°)
          const z = face - side * (0.1 + nose * Math.abs(fz) + (spec.widthM / 2) * Math.abs(fx));
          const p = car.body.translation();
          car.body.setTranslation({ x: 400, y: p.y + 0.02, z }, true);
          car.body.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }, true);
          car.body.setLinvel({ x: 0, y: 0, z: 0 }, true);
          car.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
          for (let i = 0; i < 30; i++) { car.step({ ...NEUTRAL_CONTROLS }, PHYSICS_DT); physics.step(); }
          void fx;
          rows.push(row(`${carName} ${name.padEnd(10)} on the ${side < 0 ? 'left ' : 'right'} at ${String(angle).padStart(3)}°`, autopilotFrom(physics, road, car, 40)));
        }
      }
    }
    console.log(rows.join('\n'));
  });
}

if (want.includes('lake')) {
  it('recover: drift off round the lake, then the autopilot', () => {
    const rows: string[] = [];
    const spec = specOf();
    const { physics, lake } = lakePhysics();
    const road = lake.road;
    const car = createVehicle(physics, road, lake.spawnDistance, { spec });
    let recovered = 0, within15 = 0, runs = 0, stuck = 0;
    const step = Number(env('RC_STEP') ?? 450);
    for (const speed of [70, 110]) {
      for (let start = 30; start < road.length - 200; start += step) {
        car.resetTo(start);
        car.body.setTranslation(lanePose(road, start).position, true);
        let hitAt = -1;
        let stillFor = 0;
        for (let i = 0; i < Math.round(20 / PHYSICS_DT); i++) {
          const s = car.state();
          const throttle = hitAt >= 0 ? 0 : Math.max(0, Math.min(1, 0.15 + 0.4 * (speed / 3.6 - s.speedMps)));
          car.step({ ...NEUTRAL_CONTROLS, throttle }, PHYSICS_DT);
          physics.step();
          if (hitAt < 0) {
            const f = rotate(s.quaternion, { x: 1, y: 0, z: 0 });
            const near = road.closest(s.position);
            const t = road.sample(near.distance).tangent;
            // off the road or turned well away from it counts as the start of the trouble
            if (Math.abs(near.lateral) > road.sample(near.distance).halfWidth + 0.5 || Math.abs(Math.atan2(f.x * t.z - f.z * t.x, f.x * t.x + f.z * t.z)) > 0.5) hitAt = i;
            continue;
          }
          stillFor = Math.abs(s.speedMps) < 0.3 ? stillFor + PHYSICS_DT : 0;
          if (stillFor > 1 || (i - hitAt) * PHYSICS_DT > 4) break;
        }
        if (hitAt < 0) continue;
        runs++;
        const near = road.closest(car.state().position);
        const o = autopilotFrom(physics, road, car, 40);
        if (o.settled >= 0) recovered++;
        if (o.settled >= 0 && o.settled <= 15) within15++;
        if (o.stuck) stuck++;
        rows.push(row(`${carName} ${speed} km/h from ${String(start).padStart(4)} m (left the road at ${near.distance.toFixed(0)} m, ${near.lateral.toFixed(1)} m across, ${(car.state().speedMps * 3.6).toFixed(0)} km/h)`, o));
      }
    }
    rows.push(`${carName}: ${runs} crashes; recovered ${recovered}, within 15 s ${within15}, reported stuck ${stuck}`);
    console.log(rows.join('\n'));
  });
}
