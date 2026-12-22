// The autopilot on the lake route's road path (src/config/scene-lake.ts), on a ribbon of ground
// laid along it: lane error, speed range and sideways acceleration over a lap, for both cars.
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { PHYSICS_DT } from '../../../src/app/types';
import { createAutopilot } from '../../../src/car/autopilot';
import type { DriveModeId } from '../../../src/car/modes';
import type { CarSpec } from '../../../src/car/spec';
import { createVehicle } from '../../../src/car/vehicle';
import { SCENE_LAKE } from '../../../src/config/scene-lake';
import { createRoadPath } from '../../../src/world/road-path';
import { createRibbonPhysics } from '../fixtures';
import { coupeSpec, HYPERCAR_SPEC, init, kmh } from './rig';

beforeAll(init);

it('lake road', () => {
  const road = createRoadPath(SCENE_LAKE.road);
  let kMax = 0, gMax = -1, gMin = 1, at = 0;
  for (let d = 0; d < road.length; d += 2) {
    const s = road.sample(d);
    if (Math.abs(s.curvature) > kMax) { kMax = Math.abs(s.curvature); at = d; }
    gMax = Math.max(gMax, s.tangent.y); gMin = Math.min(gMin, s.tangent.y);
  }
  console.log(`lake road: length ${road.length.toFixed(0)} m, half width ${road.sample(0).halfWidth.toFixed(2)} m, tightest bend R ${(1 / kMax).toFixed(0)} m at ${at} m, gradients ${(gMin * 100).toFixed(1)} % .. ${(gMax * 100).toFixed(1)} %`);
  for (const spec of [coupeSpec(), HYPERCAR_SPEC] as CarSpec[]) {
    for (const mode of ['comfort', 'track'] as DriveModeId[]) {
      const physics = createRibbonPhysics(RAPIER, road, 16, 2);
      const spawn = SCENE_LAKE.road.spawnDistance;
      const car = createVehicle(physics, road, spawn, { spec, mode });
      const ap = createAutopilot(road);
      ap.engaged = true;
      let travelled = 0, last = spawn, maxErr = 0, sumErr = 0, n = 0, minV = Infinity, maxV = 0, maxLat = 0, t = 0, worstAt = 0, minWheels = 4, hunts = 0, lastGear = 1, lastShiftT = -10, shifts = 0;
      while (travelled < road.length * 1.02 && t < 1500) {
        const c = ap.compute(car.state());
        car.step(c, PHYSICS_DT);
        physics.step();
        t += PHYSICS_DT;
        const info = ap.telemetry();
        let dd = info.distance - last;
        if (dd < -road.length / 2) dd += road.length;
        if (dd > road.length / 2) dd -= road.length;
        travelled += dd;
        last = info.distance;
        const tel = car.telemetry();
        if (tel.gear !== lastGear) {
          shifts++;
          if (t - lastShiftT < 1.2) hunts++;
          lastShiftT = t;
          lastGear = tel.gear;
        }
        if (t > 3) {
          if (Math.abs(info.laneError) > maxErr) { maxErr = Math.abs(info.laneError); worstAt = info.distance; }
          sumErr += Math.abs(info.laneError); n++;
        }
        if (t > 12) {
          const v = car.state().speedMps;
          minV = Math.min(minV, v); maxV = Math.max(maxV, v);
          maxLat = Math.max(maxLat, Math.abs(tel.lateralAccel));
          minWheels = Math.min(minWheels, tel.wheelsInContact);
        }
      }
      console.log(`  ${spec.id.padEnd(15)} ${mode.padEnd(7)}: ${travelled.toFixed(0)} m in ${t.toFixed(0)} s, engaged ${ap.engaged}, lane err max ${maxErr.toFixed(3)} (at ${worstAt.toFixed(0)} m) mean ${(sumErr / n).toFixed(3)} m, v ${kmh(minV).toFixed(0)}..${kmh(maxV).toFixed(0)} km/h, max lat ${maxLat.toFixed(2)} m/s², min wheels ${minWheels}, gear changes ${shifts} (${hunts} within 1.2 s of the last)`);
    }
  }
});
