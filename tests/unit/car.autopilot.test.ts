import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { type Controls, NEUTRAL_CONTROLS, PHYSICS_DT, type PhysicsContext, type RoadPath } from '../../src/app/types';
import { type RoadAutopilot, canEngage, createAutopilot, takeoverRequested } from '../../src/car/autopilot';
import { rotate } from '../../src/car/math';
import type { DriveModeId } from '../../src/car/modes';
import { deriveSetup } from '../../src/car/setup';
import { type CarSpec, HYPERCAR_SPEC } from '../../src/car/spec';
import { AUTOPILOT } from '../../src/car/tuning';
import { createVehicle, type Vehicle } from '../../src/car/vehicle';
import { SCENE_AUTUMN } from '../../src/config/scene-autumn';
import { SCENE_LAKE } from '../../src/config/scene-lake';
import { createRoadPath } from '../../src/world/road-path';
import { createFlatPhysics, createLoopRoad, createRibbonPhysics, createStraightRoad, type LoopRoad } from '../../dev/car/fixtures';
import { readCoupeSpec } from '../../dev/car/node';

// These tests simulate minutes of driving. They take seconds on a quiet machine, but far longer when
// it is busy with other work, so no test here sets a tighter limit of its own.
vi.setConfig({ testTimeout: 600_000 });

beforeAll(async () => {
  await RAPIER.init();
});

const COUPE = readCoupeSpec();
const deg = (rad: number): number => (rad * 180) / Math.PI;
const seconds = (s: number): number => Math.round(s / PHYSICS_DT);
/** distance from the car's origin to the tip of its nose, m */
const deriveNose = (spec: CarSpec): number => deriveSetup(spec).front.x + spec.frontOverhangM;

interface LapResult {
  travelled: number;
  maxLaneError: number;
  meanLaneError: number;
  minSpeed: number;
  maxSpeed: number;
  maxLatAccel: number;
  maxSteerRate: number;
  seconds: number;
  /** gear changes once under way, and how many of them undid the one before within 3 s */
  gearChanges: number;
  gearReversals: number;
  /** times the car went from one pedal to the other less than 1.5 s after pressing the first */
  pedalFlips: number;
  /** shortest time between the brake coming off and the throttle going on, s */
  shortestPause: number;
  /** largest sideways acceleration the car itself reported, m/s² */
  maxCarLatAccel: number;
}

/** Drive `laps` laps under autopilot and record tracking quality. */
function driveLap(road: RoadPath, physics: PhysicsContext, spec: CarSpec | undefined, spawn = 20, mode?: DriveModeId, laps = 1.05, maxSeconds = 400): LapResult {
  const car = createVehicle(physics, road, spawn, { spec, mode });
  const ap = createAutopilot(road);
  ap.engaged = true;
  let travelled = 0;
  let last = spawn;
  let maxErr = 0;
  let sumErr = 0;
  let n = 0;
  let minV = Infinity;
  let maxV = 0;
  let maxLat = 0;
  let maxSteerRate = 0;
  let prevSteer = 0;
  let t = 0;
  let gearChanges = 0;
  let gearReversals = 0;
  let lastGear = 1;
  let lastDirection = 0;
  let lastChange = -100;
  let maxCarLat = 0;
  let pedalFlips = 0;
  let lastPedal = 0;
  let pedalSince = 0;
  let brakeOff = -100;
  let shortestPause = Infinity;
  let previous: Controls = { ...NEUTRAL_CONTROLS };
  while (travelled < road.length * laps && t < maxSeconds) {
    const state = car.state();
    const c = ap.compute(state);
    car.step(c, PHYSICS_DT);
    physics.step();
    t += PHYSICS_DT;
    const pedal = c.brake > 0.02 ? -1 : c.throttle > 0.02 ? 1 : 0;
    if (pedal !== 0 && pedal !== lastPedal) {
      if (lastPedal !== 0 && t - pedalSince < 1.5) pedalFlips++;
      pedalSince = t;
      lastPedal = pedal;
    }
    // (a pedal counts as on above 2 %: less than that moves nothing)
    if (c.brake > 0.02) brakeOff = t;
    if (previous.throttle <= 0.02 && c.throttle > 0.02 && state.speedMps > 1) shortestPause = Math.min(shortestPause, t - brakeOff);
    previous = c;
    const gear = car.telemetry().gear;
    if (gear !== lastGear) {
      const direction = Math.sign(gear - lastGear);
      // once under way: the pull-away through the gears is not what is being counted
      if (t > 15) {
        gearChanges++;
        if (direction !== lastDirection && t - lastChange < 3) gearReversals++;
      }
      lastDirection = direction;
      lastChange = t;
      lastGear = gear;
    }
    const info = ap.telemetry();
    let dd = info.distance - last;
    if (dd < -road.length / 2) dd += road.length;
    if (dd > road.length / 2) dd -= road.length;
    travelled += dd;
    last = info.distance;
    if (t > 2) {
      maxErr = Math.max(maxErr, Math.abs(info.laneError));
      sumErr += Math.abs(info.laneError);
      n++;
      maxSteerRate = Math.max(maxSteerRate, Math.abs(c.steer - prevSteer) / PHYSICS_DT);
    }
    prevSteer = c.steer;
    if (t > 10) {
      const v = state.speedMps;
      minV = Math.min(minV, v);
      maxV = Math.max(maxV, v);
      const k = Math.abs(road.sample(info.distance).curvature);
      maxLat = Math.max(maxLat, v * v * k);
      maxCarLat = Math.max(maxCarLat, Math.abs(car.telemetry().lateralAccel));
    }
  }
  car.dispose();
  return { travelled, maxLaneError: maxErr, meanLaneError: sumErr / n, minSpeed: minV, maxSpeed: maxV, maxLatAccel: maxLat, maxSteerRate, seconds: t, gearChanges, gearReversals, pedalFlips, shortestPause, maxCarLatAccel: maxCarLat };
}

describe.each([
  ['built-in hypercar', HYPERCAR_SPEC],
  ['coupe', COUPE],
] as const)('autopilot (%s)', (_name, spec) => {
  it('completes a closed S-bend loop staying within 0.6 m of the right-lane centre', () => {
    const road = createLoopRoad();
    expect(road.minCurvature).toBeLessThan(0); // has right-hand bends
    expect(road.maxCurvature).toBeGreaterThan(0.008);
    const lap = driveLap(road, createFlatPhysics(RAPIER), spec);
    expect(lap.travelled).toBeGreaterThanOrEqual(road.length);
    expect(lap.maxLaneError).toBeLessThan(0.6);
    expect(lap.meanLaneError).toBeLessThan(0.25);
    expect(lap.maxSpeed).toBeLessThan(AUTOPILOT.cruiseSpeed + 1.5); // cruise ~70 km/h
    expect(lap.minSpeed).toBeGreaterThan(8);
  });

  it('slows for tight bends so lateral acceleration stays near 3 m/s^2', () => {
    const road = createLoopRoad({ radius: 170, harmonics: [[3, 0.2, 0.4], [5, 0.035, 1.3]] });
    expect(1 / road.maxCurvature).toBeLessThan(60);
    const lap = driveLap(road, createFlatPhysics(RAPIER), spec, 50);
    expect(lap.travelled).toBeGreaterThanOrEqual(road.length);
    expect(lap.maxLaneError).toBeLessThan(0.8);
    expect(lap.minSpeed).toBeLessThan(AUTOPILOT.cruiseSpeed - 3); // it did slow down
    expect(lap.maxLatAccel).toBeLessThan(AUTOPILOT.maxLatAccel * 1.35);
  });

  it('keeps its lane on the real road, with its real bends and gradients, in every drive mode', () => {
    const road = createRoadPath(SCENE_AUTUMN.road);
    expect(road.length).toBeGreaterThan(1000);
    for (const mode of ['comfort', 'sport', 'track'] as DriveModeId[]) {
      const lap = driveLap(road, createRibbonPhysics(RAPIER, road), spec, SCENE_AUTUMN.road.spawnDistance, mode, 1.02);
      expect(lap.travelled, mode).toBeGreaterThanOrEqual(road.length);
      // the lane is 3.2 m wide and the car about 1.9 m: half a metre either way keeps it inside its lane
      expect(lap.maxLaneError, mode).toBeLessThan(0.5);
      expect(lap.meanLaneError, mode).toBeLessThan(0.15);
      expect(lap.maxSpeed, mode).toBeLessThan(AUTOPILOT.cruiseSpeed + 1.5);
      expect(lap.minSpeed, mode).toBeGreaterThan(12);
      expect(lap.maxLatAccel, mode).toBeLessThan(AUTOPILOT.maxLatAccel * 1.3);
      expect(lap.maxSteerRate, mode).toBeLessThan(2.5); // no sawing at the wheel
      // a lap of two kilometres at about 70 km/h
      expect(lap.seconds, mode).toBeGreaterThan(95);
      expect(lap.seconds, mode).toBeLessThan(125);
      // a calm chauffeur: the gearbox is left alone (a handful of changes a lap, never there and straight back)
      expect(lap.gearChanges, mode).toBeLessThanOrEqual(12);
      expect(lap.gearReversals, mode).toBe(0);
      // and so are the pedals: it does not dither between brake and throttle, and it pauses between them
      expect(lap.pedalFlips, mode).toBeLessThanOrEqual(14);
      expect(lap.shortestPause, mode).toBeGreaterThan(AUTOPILOT.pedalPause);
    }
  });

  it('keeps its lane round the lake route too: hairpins, S-bends and gradients', () => {
    // The second road of the game (src/config/scene-lake.ts): tighter and hillier than the forest road.
    const road = createRoadPath(SCENE_LAKE.road);
    const half = road.sample(0).halfWidth;
    const lap = driveLap(road, createRibbonPhysics(RAPIER, road), spec, SCENE_LAKE.road.spawnDistance, 'comfort', 1.01, 900);
    expect(lap.travelled).toBeGreaterThanOrEqual(road.length);
    // inside its own lane all the way round: the lane is half the road, the car about 1.9 m wide
    const widest = Math.max(spec.widthM, 1.9);
    expect(lap.maxLaneError).toBeLessThan(half / 2 - widest / 2 - 0.1);
    expect(lap.meanLaneError).toBeLessThan(0.15);
    // (measured on the car: this road's centre line has local kinks that the car rounds off)
    expect(lap.maxCarLatAccel).toBeLessThan(AUTOPILOT.maxLatAccel * 1.25);
    expect(lap.maxSpeed).toBeLessThan(AUTOPILOT.cruiseSpeed + 1.5);
    expect(lap.minSpeed).toBeGreaterThan(5);
    expect(lap.gearReversals).toBe(0);
    expect(lap.gearChanges / (lap.seconds / 60)).toBeLessThan(6); // a few a minute on a road that is all bends
    expect(lap.pedalFlips / (lap.seconds / 60)).toBeLessThan(6);
  });

  it('drives smoothly: rate-limited pedals, never both at once', () => {
    const road = createLoopRoad();
    const physics = createFlatPhysics(RAPIER);
    const car = createVehicle(physics, road, 0, { spec });
    const ap = createAutopilot(road);
    ap.engaged = true;
    let prev: Controls = { ...NEUTRAL_CONTROLS };
    let maxJump = 0;
    let maxThrottle = 0;
    let overlap = false;
    for (let i = 0; i < 6000; i++) {
      const c = ap.compute(car.state());
      maxJump = Math.max(maxJump, Math.abs(c.throttle - prev.throttle), Math.abs(c.brake - prev.brake));
      maxThrottle = Math.max(maxThrottle, c.throttle);
      overlap = overlap || (c.throttle > 0.005 && c.brake > 0.005);
      prev = c;
      car.step(c, PHYSICS_DT);
      physics.step();
    }
    expect(car.state().speedMps).toBeGreaterThan(10);
    expect(overlap).toBe(false); // never on both pedals
    const maxRate = Math.max(AUTOPILOT.throttleRate, AUTOPILOT.throttleReleaseRate, AUTOPILOT.brakeRate);
    expect(maxJump).toBeLessThanOrEqual(maxRate * PHYSICS_DT + 1e-9);
    expect(maxThrottle).toBeLessThanOrEqual(AUTOPILOT.maxThrottle + 1e-9); // a chauffeur, not a racer
  });

  it('cruises on an open road, then stops gently before its end and stays stopped', () => {
    const road = createStraightRoad(400);
    const physics = createFlatPhysics(RAPIER);
    const car = createVehicle(physics, road, 5, { spec });
    const ap = createAutopilot(road);
    ap.engaged = true;
    let vmax = 0;
    let hardest = 0;
    for (let i = 0; i < 120 * 70; i++) {
      car.step(ap.compute(car.state()), PHYSICS_DT);
      physics.step();
      vmax = Math.max(vmax, car.state().speedMps);
      hardest = Math.min(hardest, car.telemetry().longitudinalAccel);
    }
    const s = car.state();
    expect(vmax).toBeGreaterThan(AUTOPILOT.cruiseSpeed - 1.5);
    expect(Math.abs(s.speedMps)).toBeLessThan(0.05);
    expect(s.position.x).toBeLessThan(road.length - 2);
    expect(s.position.x).toBeGreaterThan(road.length - 40);
    expect(Math.abs(s.position.z - 1.6)).toBeLessThan(0.3); // stayed in the right-hand lane
    expect(hardest).toBeGreaterThan(-4); // a comfortable stop
    expect(car.telemetry().hold).toBe(true);
    expect(car.telemetry().reversing).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------
// Engaging away from the lane
// ---------------------------------------------------------------------------------------------

interface Scene {
  road: RoadPath;
  physics: PhysicsContext;
  car: Vehicle;
  ap: RoadAutopilot;
}

/** The real road with the car placed `lateral` m right of the centre line, turned `headingDeg` left of the road. */
function place(spec: CarSpec, lateral: number, headingDeg: number, speed = 0): Scene {
  const road = createRoadPath(SCENE_AUTUMN.road);
  const physics = createRibbonPhysics(RAPIER, road, 18);
  const at = 400;
  const car = createVehicle(physics, road, at, { spec });
  const idle = (): void => {
    car.step({ ...NEUTRAL_CONTROLS }, PHYSICS_DT);
    physics.step();
  };
  for (let i = 0; i < 30; i++) idle();
  const s = road.sample(at);
  const yaw = Math.atan2(-s.tangent.z, s.tangent.x) + (headingDeg * Math.PI) / 180;
  car.body.setTranslation({ x: s.position.x + s.right.x * lateral, y: s.position.y + 0.03, z: s.position.z + s.right.z * lateral }, true);
  car.body.setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }, true);
  const f = rotate(car.body.rotation(), { x: 1, y: 0, z: 0 });
  car.body.setLinvel({ x: f.x * speed, y: 0, z: f.z * speed }, true);
  car.body.setAngvel({ x: 0, y: 0, z: 0 }, true);
  for (let i = 0; i < 30; i++) idle();
  return { road, physics, car, ap: createAutopilot(road) };
}

interface Recovery {
  /** seconds until the car is in its lane, pointing along it, and moving */
  settledAfter: number;
  /** extremes of the car's position across the road (metres right of the centre line) */
  minLateral: number;
  maxLateral: number;
  maxLatAccel: number;
  maxLongAccel: number;
  maxSteerRate: number;
  maxSpeedWhileAway: number;
  phases: string[];
  endLaneError: number;
  endSpeed: number;
  endHeading: number;
}

function recover(scene: Scene, secs = 45): Recovery {
  const { road, physics, car, ap } = scene;
  const halfWidth = road.sample(0).halfWidth;
  ap.engaged = true;
  expect(ap.engaged).toBe(true);
  const out: Recovery = { settledAfter: -1, minLateral: Infinity, maxLateral: -Infinity, maxLatAccel: 0, maxLongAccel: 0, maxSteerRate: 0, maxSpeedWhileAway: 0, phases: [], endLaneError: 0, endSpeed: 0, endHeading: 0 };
  let prevSteer = 0;
  let calm = 0;
  for (let i = 0; i < seconds(secs); i++) {
    const state = car.state();
    const c = ap.compute(state);
    car.step(c, PHYSICS_DT);
    physics.step();
    const info = ap.telemetry();
    const tel = car.telemetry();
    const lateral = info.laneError + halfWidth / 2;
    out.minLateral = Math.min(out.minLateral, lateral);
    out.maxLateral = Math.max(out.maxLateral, lateral);
    out.maxLatAccel = Math.max(out.maxLatAccel, Math.abs(tel.lateralAccel));
    out.maxLongAccel = Math.max(out.maxLongAccel, Math.abs(tel.longitudinalAccel));
    out.maxSteerRate = Math.max(out.maxSteerRate, Math.abs(c.steer - prevSteer) / PHYSICS_DT);
    prevSteer = c.steer;
    if (Math.abs(info.laneError) > 1.2) out.maxSpeedWhileAway = Math.max(out.maxSpeedWhileAway, Math.abs(state.speedMps));
    if (out.phases[out.phases.length - 1] !== info.phase) out.phases.push(info.phase);
    const inLane = Math.abs(info.laneError) < 0.35 && Math.abs(info.headingError) < 0.06 && state.speedMps > 4;
    calm = inLane ? calm + 1 : 0;
    if (out.settledAfter < 0 && calm > seconds(1.5)) out.settledAfter = i * PHYSICS_DT - 1.5;
  }
  out.endLaneError = ap.telemetry().laneError;
  out.endHeading = ap.telemetry().headingError;
  out.endSpeed = car.state().speedMps;
  return out;
}

describe.each([
  ['coupe', COUPE],
  ['built-in hypercar', HYPERCAR_SPEC],
] as const)('autopilot rejoining the road (%s)', (_name, spec) => {
  it('brings the car back smoothly from 6 m off the road, on either side', () => {
    for (const lateral of [6, -6]) {
      const r = recover(place(spec, lateral, 0));
      const label = `from ${lateral} m`;
      expect(r.settledAfter, label).toBeGreaterThan(0);
      expect(r.settledAfter, label).toBeLessThan(20);
      // it ends in the right-hand lane, pointing along it, back up to its cruising speed
      expect(Math.abs(r.endLaneError), label).toBeLessThan(0.3);
      expect(deg(Math.abs(r.endHeading)), label).toBeLessThan(2);
      expect(r.endSpeed, label).toBeGreaterThan(12);
      // smoothly: slowly while away from the lane, gentle forces, no sawing at the wheel
      expect(r.maxSpeedWhileAway, label).toBeLessThan(AUTOPILOT.rejoinSpeed + 2);
      expect(r.maxLatAccel, label).toBeLessThan(4.5);
      expect(r.maxLongAccel, label).toBeLessThan(4.5);
      expect(r.maxSteerRate, label).toBeLessThanOrEqual(AUTOPILOT.steerRate * 1.5 + 1e-6);
      expect(r.phases[0], label).toBe('rejoin');
      expect(r.phases[r.phases.length - 1], label).toBe('follow');
      // it does not swing out the other side: from the right it never crosses the centre line,
      // from the left it never runs past the right-hand edge of the asphalt
      if (lateral > 0) expect(r.minLateral, label).toBeGreaterThan(0.3);
      else expect(r.maxLateral, label).toBeLessThan(3.2);
    }
  });

  it('comes back from the wrong lane and from the verge at speed', () => {
    const wrongLane = recover(place(spec, -1.6, 0, 12));
    expect(wrongLane.settledAfter).toBeGreaterThan(0);
    expect(wrongLane.settledAfter).toBeLessThan(12);
    expect(wrongLane.maxLateral).toBeLessThan(2.8);
    expect(wrongLane.maxLatAccel).toBeLessThan(4.5);
    const verge = recover(place(spec, 5, -6, 14)); // running wide to the right, still heading outward
    expect(verge.settledAfter).toBeGreaterThan(0);
    expect(verge.settledAfter).toBeLessThan(20);
    expect(verge.maxLateral).toBeLessThan(8);
    expect(Math.abs(verge.endLaneError)).toBeLessThan(0.3);
  });

  it('turns the car round when it is facing the wrong way, within the road and its verges', () => {
    for (const [lateral, heading] of [[1.6, 180], [-1.6, 172], [0.4, 135], [1.6, -150]] as const) {
      const scene = place(spec, lateral, heading);
      const halfWidth = scene.road.sample(0).halfWidth;
      const r = recover(scene, 60);
      const label = `at ${lateral} m facing ${heading}°`;
      expect(r.phases[0], label).toBe('turn-forward');
      expect(r.phases, label).toContain('turn-reverse'); // a three-point turn: the road is too narrow for a U-turn
      expect(r.phases[r.phases.length - 1], label).toBe('follow');
      expect(r.settledAfter, label).toBeGreaterThan(0);
      expect(r.settledAfter, label).toBeLessThan(40);
      expect(Math.abs(r.endLaneError), label).toBeLessThan(0.3);
      expect(deg(Math.abs(r.endHeading)), label).toBeLessThan(2); // facing the right way
      expect(r.endSpeed, label).toBeGreaterThan(12);
      // the car's centre stays on or just beside the asphalt throughout
      expect(r.maxLateral, label).toBeLessThan(halfWidth + 2.2);
      expect(r.minLateral, label).toBeGreaterThan(-(halfWidth + 2.2));
      expect(r.maxLatAccel, label).toBeLessThan(4.5);
    }
  });
});

/** A fixed box beside the road at road distance `at`, along the road, its face `face` m right of the centre line. */
function barrierAt(scene: Scene, at: number, face: number, length = 16, height = 0.8, thickness = 0.3): void {
  const s = scene.road.sample(at);
  const side = Math.sign(face);
  const yaw = Math.atan2(-s.tangent.z, s.tangent.x);
  const c = { x: s.position.x + s.right.x * (face + side * thickness / 2), z: s.position.z + s.right.z * (face + side * thickness / 2) };
  scene.physics.world.createCollider(
    RAPIER.ColliderDesc.cuboid(length / 2, height / 2, thickness / 2)
      .setTranslation(c.x, s.position.y + height / 2 - 0.05, c.z)
      .setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) })
      .setFriction(0.35)
      .setRestitution(0.18),
  );
}

describe.each([
  ['coupe', COUPE],
  ['built-in hypercar', HYPERCAR_SPEC],
] as const)('autopilot backing off what it ran into (%s)', (_name, spec) => {
  it('stopped across the road with its nose against a rail: backs off, turns, and is in its lane and moving within 15 s', () => {
    const nose = deriveNose(spec);
    for (const side of [-1, 1] as const) {
      // the rail 0.5 m beyond the paved edge, the car square to it with 10 cm to spare
      const probe = place(spec, 0, 0);
      const halfWidth = probe.road.sample(400).halfWidth;
      const face = side * (halfWidth + 0.5);
      const scene = place(spec, face - side * (nose + 0.1), side < 0 ? 90 : -90);
      barrierAt(scene, 400, face);
      const r = recover(scene, 30);
      const label = `rail on the ${side < 0 ? 'left' : 'right'}`;
      expect(r.settledAfter, label).toBeGreaterThan(0);
      expect(r.settledAfter, label).toBeLessThan(15);
      expect(r.phases, label).toContain('turn-reverse'); // it backed off first
      expect(r.phases[r.phases.length - 1], label).toBe('follow');
      expect(scene.ap.telemetry().stuck, label).toBe(false);
      expect(r.maxLatAccel, label).toBeLessThan(4.5);
    }
  });

  it('boxed in front and behind, says it is stuck so the game can put it back on the road', () => {
    const scene = place(spec, 1.6, 0);
    const s = scene.road.sample(400);
    const yaw = Math.atan2(-s.tangent.z, s.tangent.x);
    for (const ahead of [4, -4]) {
      const p = scene.road.sample(400 + ahead);
      scene.physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(0.3, 1, 8).setTranslation(p.position.x, p.position.y + 1, p.position.z).setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) }),
      );
    }
    scene.ap.engaged = true;
    let stuckAt = -1;
    for (let i = 0; i < seconds(40) && stuckAt < 0; i++) {
      scene.car.step(scene.ap.compute(scene.car.state()), PHYSICS_DT);
      scene.physics.step();
      if (scene.ap.telemetry().stuck) stuckAt = i * PHYSICS_DT;
    }
    expect(stuckAt).toBeGreaterThan(0);
    expect(stuckAt).toBeLessThan(20);
    expect(scene.ap.telemetry().recoveries).toBeGreaterThan(AUTOPILOT.maxRecoveries);
    // re-engaging starts afresh
    scene.ap.engaged = false;
    scene.ap.engaged = true;
    expect(scene.ap.telemetry().stuck).toBe(false);
  });
});

describe('autopilot: when it may engage', () => {
  const upright = { x: 0, y: 0, z: 0, w: 1 };

  it('refuses while the car is in the air and takes it once it has landed', () => {
    const road = createStraightRoad(2000);
    const physics = createFlatPhysics(RAPIER);
    const car = createVehicle(physics, road, 50, { spec: COUPE });
    const ap = createAutopilot(road);
    for (let i = 0; i < 60; i++) {
      car.step({ ...NEUTRAL_CONTROLS }, PHYSICS_DT);
      physics.step();
    }
    car.body.setTranslation({ x: 60, y: 4, z: 1.6 }, true);
    for (let i = 0; i < 12; i++) {
      car.step({ ...NEUTRAL_CONTROLS }, PHYSICS_DT);
      physics.step();
    }
    expect(canEngage(car.state())).toEqual({ ok: false, reason: 'airborne' });
    ap.engaged = true; // what the P key does
    expect(ap.engaged).toBe(false);
    expect(ap.lastRefusal).toBe('airborne');
    expect(ap.tryEngage(car.state())).toEqual({ ok: false, reason: 'airborne' });
    for (let i = 0; i < seconds(2.5); i++) {
      car.step({ ...NEUTRAL_CONTROLS }, PHYSICS_DT);
      physics.step();
    }
    expect(canEngage(car.state())).toEqual({ ok: true });
    ap.engaged = true;
    expect(ap.engaged).toBe(true);
    expect(ap.lastRefusal).toBeNull();
  });

  it('refuses while the car is on its roof or its side', () => {
    const road = createStraightRoad(2000);
    const physics = createFlatPhysics(RAPIER);
    const car = createVehicle(physics, road, 50, { spec: COUPE });
    const ap = createAutopilot(road);
    // upside down, resting on its roof
    car.body.setTranslation({ x: 60, y: 1.6, z: 1.6 }, true);
    car.body.setRotation({ x: 1, y: 0, z: 0, w: 0 }, true);
    for (let i = 0; i < seconds(3); i++) {
      car.step({ ...NEUTRAL_CONTROLS }, PHYSICS_DT);
      physics.step();
    }
    const up = rotate(car.state().quaternion, { x: 0, y: 1, z: 0 });
    expect(up.y).toBeLessThan(-0.9);
    expect(car.state().position.y).toBeGreaterThan(0.9); // lying on its roof, not sunk through it
    expect(canEngage(car.state())).toEqual({ ok: false, reason: 'overturned' });
    ap.engaged = true;
    expect(ap.engaged).toBe(false);
    expect(ap.lastRefusal).toBe('overturned');
    // on its side
    const side = Math.SQRT1_2;
    car.body.setRotation({ x: side, y: 0, z: 0, w: side }, true);
    car.body.setTranslation({ x: 60, y: 1.2, z: 1.6 }, true);
    expect(canEngage(car.state()).ok).toBe(false);
    // the check itself: four wheels down and upright is fine, two wheels down is still fine
    const state = car.state();
    const wheels = state.wheels.map((w, i) => ({ ...w, inContact: i < 2 })) as unknown as typeof state.wheels;
    expect(canEngage({ ...state, quaternion: upright, wheels })).toEqual({ ok: true });
    const one = state.wheels.map((w, i) => ({ ...w, inContact: i < 1 })) as unknown as typeof state.wheels;
    expect(canEngage({ ...state, quaternion: upright, wheels: one })).toEqual({ ok: false, reason: 'airborne' });
  });

  it('lets go of the controls if the car leaves the ground while engaged, and resumes when it lands', () => {
    const road = createStraightRoad(2000);
    const physics = createFlatPhysics(RAPIER);
    const car = createVehicle(physics, road, 50, { spec: COUPE });
    const ap = createAutopilot(road);
    ap.engaged = true;
    for (let i = 0; i < seconds(6); i++) {
      car.step(ap.compute(car.state()), PHYSICS_DT);
      physics.step();
    }
    expect(car.state().speedMps).toBeGreaterThan(8);
    const p = car.state().position;
    car.body.setTranslation({ x: p.x, y: 2.5, z: p.z }, true);
    let c: Controls = { ...NEUTRAL_CONTROLS };
    for (let i = 0; i < seconds(0.5); i++) {
      c = ap.compute(car.state());
      car.step(c, PHYSICS_DT);
      physics.step();
    }
    expect(ap.telemetry().phase).toBe('passive');
    expect(ap.engaged).toBe(true); // it has not given up, it is waiting
    expect(c.throttle).toBeLessThan(0.05);
    expect(c.brake).toBe(0);
    expect(Math.abs(c.steer)).toBeLessThan(0.05);
    for (let i = 0; i < seconds(8); i++) {
      car.step(ap.compute(car.state()), PHYSICS_DT);
      physics.step();
    }
    expect(ap.telemetry().phase).toBe('follow');
    expect(Math.abs(ap.telemetry().laneError)).toBeLessThan(0.3);
    expect(car.state().speedMps).toBeGreaterThan(12);
  });

  it('without a state to check, engages and makes the check on its first step', () => {
    const road = createStraightRoad(500);
    const ap = createAutopilot(road); // no vehicle on this road object
    ap.engaged = true;
    expect(ap.engaged).toBe(true);
    expect(ap.tryEngage().ok).toBe(true);
  });
});

describe('autopilot and the car it drives', () => {
  it('reads the car\'s steering through the link, so it tracks as well in Track mode as in Comfort', () => {
    const road = createLoopRoad();
    const comfort = driveLap(road, createFlatPhysics(RAPIER), COUPE, 20, 'comfort', 0.6);
    const track = driveLap(road, createFlatPhysics(RAPIER), COUPE, 20, 'track', 0.6);
    expect(track.maxLaneError).toBeLessThan(0.6);
    expect(Math.abs(track.meanLaneError - comfort.meanLaneError)).toBeLessThan(0.08);
  });

  it('can be told which vehicle it drives when several share a road', () => {
    const road: LoopRoad = createLoopRoad();
    const physics = createFlatPhysics(RAPIER);
    const first = createVehicle(physics, road, 20, { spec: COUPE, mode: 'track' });
    const second = createVehicle(physics, road, 1000, { spec: HYPERCAR_SPEC }); // the road's link now points here
    const ap = createAutopilot(road, { vehicle: first });
    ap.engaged = true;
    let maxErr = 0;
    for (let i = 0; i < seconds(25); i++) {
      first.step(ap.compute(first.state()), PHYSICS_DT);
      second.step({ ...NEUTRAL_CONTROLS }, PHYSICS_DT);
      physics.step();
      if (i > seconds(3)) maxErr = Math.max(maxErr, Math.abs(ap.telemetry().laneError));
    }
    expect(first.state().speedMps).toBeGreaterThan(12);
    expect(maxErr).toBeLessThan(0.5);
    expect(Math.abs(second.state().speedMps)).toBeLessThan(0.01);
  });
});

describe('R5 takeover', () => {
  const base: Controls = { ...NEUTRAL_CONTROLS };
  it('disengages on steering beyond the dead zone, either direction', () => {
    expect(takeoverRequested({ ...base, steer: AUTOPILOT.steerDeadzone + 0.01 })).toBe(true);
    expect(takeoverRequested({ ...base, steer: -(AUTOPILOT.steerDeadzone + 0.01) })).toBe(true);
    expect(takeoverRequested({ ...base, steer: AUTOPILOT.steerDeadzone * 0.5 })).toBe(false);
  });

  it('disengages on any braking, including the handbrake', () => {
    expect(takeoverRequested({ ...base, brake: 0.1 })).toBe(true);
    expect(takeoverRequested({ ...base, handbrake: true })).toBe(true);
    expect(takeoverRequested({ ...base, brake: 0.01 })).toBe(false); // sensor noise
  });

  it('does not disengage on throttle alone', () => {
    expect(takeoverRequested({ ...base, throttle: 1 })).toBe(false);
    expect(takeoverRequested({ ...base, throttle: 1, steer: 0.05 })).toBe(false);
  });

  it('exposes the same rule on the Autopilot instance and resets state on re-engage', () => {
    const road = createLoopRoad();
    const ap = createAutopilot(road);
    expect(ap.engaged).toBe(false);
    expect(ap.shouldDisengage({ ...base, brake: 0.5 })).toBe(true);
    expect(ap.shouldDisengage({ ...base, throttle: 0.7 })).toBe(false);
    const physics = createFlatPhysics(RAPIER);
    const car = createVehicle(physics, road, 100);
    for (let i = 0; i < 30; i++) {
      car.step({ ...NEUTRAL_CONTROLS }, PHYSICS_DT);
      physics.step();
    }
    ap.engaged = true;
    expect(ap.engaged).toBe(true);
    for (let i = 0; i < 240; i++) {
      car.step(ap.compute(car.state()), PHYSICS_DT);
      physics.step();
    }
    ap.engaged = false;
    expect(ap.engaged).toBe(false);
    car.resetTo(600);
    for (let i = 0; i < 30; i++) {
      car.step({ ...NEUTRAL_CONTROLS }, PHYSICS_DT);
      physics.step();
    }
    ap.engaged = true; // re-acquires the road globally (no stale search hint)
    const c = ap.compute(car.state());
    expect(ap.telemetry().distance).toBeGreaterThan(590);
    expect(ap.telemetry().distance).toBeLessThan(610);
    expect(c.throttle).toBeLessThanOrEqual(AUTOPILOT.throttleRate * PHYSICS_DT + 1e-9); // smooth restart
  });
});
