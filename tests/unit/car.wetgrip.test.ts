/**
 * The rain's wet road: one grip factor for the asphalt (src/car/tuning.ts ROAD_WEATHER), set from the
 * scene's wetness before the drive. A wet road stops the car later and lets it slide sooner; the
 * leaf litter beyond the edge is not changed, and a dry road is exactly as before.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { type Controls, NEUTRAL_CONTROLS, PHYSICS_DT } from '../../src/app/types';
import { ROAD_WEATHER, setRoadGrip, wetAsphaltGrip } from '../../src/car/tuning';
import { createVehicle } from '../../src/car/vehicle';
import { LAKE_SCENES } from '../../src/config/scene-lake';
import { createSlopePhysics, createStraightRoad } from '../../dev/car/fixtures';
import { readM4Spec } from '../../dev/car/node';

vi.setConfig({ testTimeout: 600_000 });

beforeAll(async () => {
  await RAPIER.init();
});

afterEach(() => setRoadGrip(1));

const M4 = readM4Spec();
const steps = (s: number): number => Math.round(s / PHYSICS_DT);

/** Full throttle to 90 km/h on a flat asphalt straight, then full brakes: metres to a standstill. */
function brakingDistance(): number {
  const physics = createSlopePhysics(RAPIER, 0, 0, 3000);
  const road = createStraightRoad(4000, 30, 0, 0);
  const car = createVehicle(physics, road, 60, { spec: M4, mode: 'comfort' });
  const drive = (c: Partial<Controls>, n: number, until?: () => boolean): void => {
    for (let i = 0; i < n; i++) {
      if (until?.() === true) return;
      car.step({ ...NEUTRAL_CONTROLS, ...c }, PHYSICS_DT);
      physics.step();
    }
  };
  drive({}, steps(1.5));
  drive({ throttle: 1 }, steps(20), () => car.state().speedMps >= 25);
  expect(car.state().speedMps).toBeGreaterThanOrEqual(25);
  const from = car.state().position.x;
  drive({ brake: 1 }, steps(12), () => car.state().speedMps < 0.3);
  return car.state().position.x - from;
}

describe('wet asphalt', () => {
  it('keeps about three quarters of its grip when soaked, all of it when dry', () => {
    expect(wetAsphaltGrip(0)).toBe(1);
    expect(wetAsphaltGrip(1)).toBeCloseTo(0.74, 6);
    expect(wetAsphaltGrip(LAKE_SCENES.rain.wetness ?? 0)).toBeGreaterThan(0.7);
    expect(wetAsphaltGrip(LAKE_SCENES.rain.wetness ?? 0)).toBeLessThan(0.85);
    expect(wetAsphaltGrip(LAKE_SCENES.dusk.wetness ?? 0)).toBe(1);
    setRoadGrip(0.05);
    expect(ROAD_WEATHER.asphaltGrip).toBe(0.3);
    setRoadGrip(Number.NaN);
    expect(ROAD_WEATHER.asphaltGrip).toBe(1);
  });

  it('stops the M4 from 90 km/h later in the rain than on a dry road', () => {
    setRoadGrip(1);
    const dry = brakingDistance();
    setRoadGrip(wetAsphaltGrip(LAKE_SCENES.rain.wetness ?? 0));
    const wet = brakingDistance();
    console.info(`braking from 90 km/h: dry ${dry.toFixed(1)} m, wet ${wet.toFixed(1)} m`);
    // dry: about 1 g of braking; wet: the grip factor's worth longer (ABS keeps it near the peak)
    expect(dry).toBeGreaterThan(25);
    expect(dry).toBeLessThan(45);
    expect(wet / dry).toBeGreaterThan(1.12);
    expect(wet / dry).toBeLessThan(1.6);
  });
});
