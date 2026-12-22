// Gear changes under the autopilot: how many, and how many are reversals (an upshift soon after a
// downshift or the other way round), on the forest road and on the lake road.
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { PHYSICS_DT } from '../../../src/app/types';
import { createAutopilot } from '../../../src/car/autopilot';
import type { DriveModeId } from '../../../src/car/modes';
import { createVehicle } from '../../../src/car/vehicle';
import { SCENE_AUTUMN } from '../../../src/config/scene-autumn';
import { SCENE_LAKE } from '../../../src/config/scene-lake';
import { createRoadPath } from '../../../src/world/road-path';
import { createRibbonPhysics } from '../fixtures';
import { coupeSpec, HYPERCAR_SPEC, init, kmh } from './rig';

beforeAll(init);

it('gear changes under the autopilot', () => {
  for (const [name, scene] of [['forest', SCENE_AUTUMN], ['lake', SCENE_LAKE]] as const) {
    const road = createRoadPath(scene.road);
    for (const spec of [coupeSpec(), HYPERCAR_SPEC]) {
      for (const mode of ['comfort', 'sport'] as DriveModeId[]) {
        const physics = createRibbonPhysics(RAPIER, road, 16, 2);
        const car = createVehicle(physics, road, scene.road.spawnDistance, { spec, mode });
        const ap = createAutopilot(road);
        ap.engaged = true;
        let t = 0, travelled = 0, last = scene.road.spawnDistance, lastGear = 1, lastT = -10, lastDir = 0, shifts = 0;
        const reversals: string[] = [];
        let quick = 0, pedalFlips = 0, lastPedal = 0, lastPedalT = 0, maxThrottle = 0, sumThrottle = 0, n = 0, brakeTime = 0;
        while (travelled < road.length && t < 1500) {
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
          const pedal = c.brake > 0.02 ? -1 : c.throttle > 0.02 ? 1 : 0;
          if (pedal !== 0 && lastPedal !== 0 && pedal !== lastPedal && t - lastPedalT < 1.5) pedalFlips++;
          if (pedal !== 0) { if (pedal !== lastPedal) lastPedalT = t; lastPedal = pedal; }
          if (c.brake > 0.02) brakeTime += PHYSICS_DT;
          maxThrottle = Math.max(maxThrottle, c.throttle); sumThrottle += c.throttle; n++;
          if (tel.gear !== lastGear && tel.gear > 0 && lastGear > 0) {
            const dir = Math.sign(tel.gear - lastGear);
            shifts++;
            if (t > 15 && lastDir !== 0 && dir !== lastDir && t - lastT < 3) {
              quick++;
              if (reversals.length < 6) reversals.push(`${lastGear}${dir > 0 ? '↑' : '↓'}${tel.gear} ${(t - lastT).toFixed(1)} s after the last, at ${kmh(car.state().speedMps).toFixed(0)} km/h, pedal ${c.throttle.toFixed(2)}/${c.brake.toFixed(2)}, d ${info.distance.toFixed(0)} m`);
            }
            lastDir = dir; lastT = t; lastGear = tel.gear;
          }
        }
        console.log(`${name} ${spec.id.padEnd(15)} ${mode.padEnd(7)}: ${t.toFixed(0)} s, ${shifts} gear changes (${(shifts / (t / 60)).toFixed(1)}/min), ${quick} reversals within 3 s, pedal flips within 1.5 s ${pedalFlips}, braking ${(100 * brakeTime / t).toFixed(0)} % of the time, throttle mean ${(sumThrottle / n).toFixed(2)} max ${maxThrottle.toFixed(2)}${reversals.length ? '\n     ' + reversals.join('\n     ') : ''}`);
      }
    }
  }
});
