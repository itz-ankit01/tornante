/**
 * The autopilot's obstacle-ahead input (src/car/autopilot.ts `setObstacleSource`), with the real
 * vehicle model of the player's car (the BMW M4's spec) on a flat straight: it follows a slower
 * car at a time gap, stops behind a stopped one, and does not hit one that brakes in front of it.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { PHYSICS_DT } from '../../src/app/types';
import { createAutopilot, type ObstacleAhead } from '../../src/car/autopilot';
import { deriveSetup } from '../../src/car/setup';
import { createVehicle } from '../../src/car/vehicle';
import { createFlatPhysics, createStraightRoad } from '../../dev/car/fixtures';
import { readM4Spec } from '../../dev/car/node';

vi.setConfig({ testTimeout: 600_000 });
beforeAll(async () => {
  await RAPIER.init();
});

const spec = readM4Spec();
const nose = deriveSetup(spec).front.x + spec.frontOverhangM;

interface Run {
  minGap: number;
  finalGap: number;
  finalSpeed: number;
  leadSpeed: number;
}

/**
 * Drives `seconds` behind a car whose tail is at `leadStart` m and whose speed over time is
 * `leadSpeed(t)` (it never reverses). The autopilot car starts from rest at 20 m (cruise 70 km/h).
 */
function follow(leadStart: number, leadSpeed: (t: number) => number, seconds: number): Run {
  const road = createStraightRoad(6000, 3.4);
  const physics = createFlatPhysics(RAPIER);
  const car = createVehicle(physics, road, 20, { spec });
  const ap = createAutopilot(road, { vehicle: car });
  let tail = leadStart;
  let vLead = leadSpeed(0);
  ap.setObstacleSource((state, distance): ObstacleAhead | null => {
    void state;
    return { gap: tail - (distance + nose), speed: vLead };
  });
  ap.engaged = true;
  let minGap = Infinity;
  let gap = 0;
  for (let t = 0; t < seconds; t += PHYSICS_DT) {
    vLead = Math.max(0, leadSpeed(t));
    tail += vLead * PHYSICS_DT;
    const state = car.state();
    car.step(ap.compute(state), PHYSICS_DT);
    physics.step();
    gap = tail - (car.state().position.x + nose);
    minGap = Math.min(minGap, gap);
  }
  return { minGap, finalGap: gap, finalSpeed: car.state().speedMps, leadSpeed: vLead };
}

describe('autopilot: a slower car ahead', () => {
  it('slows to the speed of a car ahead and follows it at a time gap, never closer than its standstill gap', () => {
    const r = follow(140, () => 12, 70);
    expect(Math.abs(r.finalSpeed - 12)).toBeLessThan(0.8);
    // 6 m standstill + 1.6 s at 12 m/s = 25 m: the gap settles near it
    expect(r.finalGap).toBeGreaterThan(17);
    expect(r.finalGap).toBeLessThan(40);
    expect(r.minGap).toBeGreaterThan(12);
  });

  it('stops behind a stopped car with room to spare, and stays stopped', () => {
    const r = follow(260, () => 0, 60);
    expect(Math.abs(r.finalSpeed)).toBeLessThan(0.2);
    expect(r.finalGap).toBeGreaterThan(3.5);
    expect(r.finalGap).toBeLessThan(12);
    expect(r.minGap).toBeGreaterThan(3);
  });

  it('does not hit a car that brakes hard in front of it', () => {
    // the lead cruises at 16 m/s, then at 30 s brakes at 4 m/s² to a stop
    const lead = (t: number): number => (t < 30 ? 16 : 16 - 4 * (t - 30));
    const r = follow(90, lead, 50);
    expect(r.minGap).toBeGreaterThan(1);
    expect(Math.abs(r.finalSpeed)).toBeLessThan(0.3);
  });

  it('drives off again when the car ahead does', () => {
    const lead = (t: number): number => (t < 25 ? 0 : Math.min(15, (t - 25) * 2));
    const r = follow(150, lead, 60);
    expect(r.finalSpeed).toBeGreaterThan(12);
    expect(r.minGap).toBeGreaterThan(3);
  });
});
