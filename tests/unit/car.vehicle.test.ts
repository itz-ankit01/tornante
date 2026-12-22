import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { type Controls, NEUTRAL_CONTROLS, PHYSICS_DT, type PhysicsContext, type RoadPath } from '../../src/app/types';
import type { ImpactEvent } from '../../src/car/impact';
import { rotate } from '../../src/car/math';
import { DRIVE_MODES, type DriveModeId } from '../../src/car/modes';
import { deriveSetup } from '../../src/car/setup';
import { type CarSpec, HYPERCAR_SPEC } from '../../src/car/spec';
import { DRIVELINE } from '../../src/car/tuning';
import { DEFAULT_INPUT_TUNING } from '../../src/input';
import { ramp } from '../../src/input/filters';
import { createVehicle, type Vehicle, yawRate } from '../../src/car/vehicle';
import { addPost, createFlatPhysics, createSlopePhysics, createStraightRoad } from '../../dev/car/fixtures';
import { readCoupeSpec } from '../../dev/car/node';

// These tests simulate minutes of driving. They take seconds on a quiet machine, but far longer when
// it is busy with other work, so no test here sets a tighter limit of its own.
vi.setConfig({ testTimeout: 600_000 });

beforeAll(async () => {
  await RAPIER.init();
});

const COUPE = readCoupeSpec();
const MODES: DriveModeId[] = ['comfort', 'sport', 'track'];
const deg = (rad: number): number => (rad * 180) / Math.PI;
const kmh = (mps: number): number => mps * 3.6;
const seconds = (s: number): number => Math.round(s / PHYSICS_DT);

interface RigOptions {
  mode?: DriveModeId;
  spawn?: number;
  /** half width of the paved road, m (beyond it the surface is leaf litter); `Infinity` paves everything */
  halfWidth?: number;
  /** rise per metre along the road and fall per metre to its right */
  grade?: number;
  crossfall?: number;
}

interface Rig {
  physics: PhysicsContext;
  road: RoadPath;
  car: Vehicle;
  /** simulated seconds since the rig was made */
  t: number;
  tick(c?: Partial<Controls>, steps?: number): void;
  /** drives with `c` until `done()` or `maxSeconds`; returns the seconds it took */
  until(done: () => boolean, c: Partial<Controls>, maxSeconds: number): number;
  speed(): number;
  /** heading in rad, positive = turned left of the road direction (+X) */
  heading(): number;
  /** body slip angle in rad, positive = the velocity points left of the nose */
  slip(): number;
}

function rig(spec: CarSpec, options: RigOptions = {}): Rig {
  const grade = options.grade ?? 0;
  const physics = grade !== 0 || options.crossfall ? createSlopePhysics(RAPIER, grade, options.crossfall ?? 0, 30000) : createFlatPhysics(RAPIER, 30000);
  // an all-asphalt sheet is a road so wide that its lane centre is still far from any edge
  const wide = options.halfWidth === Infinity;
  const road = createStraightRoad(58000, wide ? 20000 : (options.halfWidth ?? 3.2), 0, grade);
  const car = createVehicle(physics, road, options.spawn ?? 50, { spec, mode: options.mode });
  const r: Rig = {
    physics,
    road,
    car,
    t: 0,
    tick(c: Partial<Controls> = {}, steps = 1): void {
      const controls = { ...NEUTRAL_CONTROLS, ...c };
      for (let i = 0; i < steps; i++) {
        car.step(controls, PHYSICS_DT);
        physics.step();
        r.t += PHYSICS_DT;
      }
    },
    until(done, c, maxSeconds): number {
      const t0 = r.t;
      while (!done() && r.t - t0 < maxSeconds) r.tick(c);
      return r.t - t0;
    },
    speed: () => car.state().speedMps,
    heading(): number {
      const f = rotate(car.state().quaternion, { x: 1, y: 0, z: 0 });
      return Math.atan2(-f.z, f.x);
    },
    slip(): number {
      const s = car.state();
      const right = rotate(s.quaternion, { x: 0, y: 0, z: 1 });
      const vRight = s.linearVelocity.x * right.x + s.linearVelocity.y * right.y + s.linearVelocity.z * right.z;
      return Math.atan2(-vRight, Math.abs(s.speedMps) + 1e-6);
    },
  };
  return r;
}

/** Accelerates flat out to `speed` (m/s), then holds it with a gentle pedal while `steer(t)` runs. */
function cruise(r: Rig, speed: number, secs: number, steer: (t: number) => number = () => 0, each?: () => void): void {
  if (r.speed() < speed - 1) r.until(() => r.speed() >= speed, { throttle: 1 }, 90);
  let integral = 0.2;
  const t0 = r.t;
  for (let i = 0; i < seconds(secs); i++) {
    const err = speed - r.speed();
    integral = Math.max(0, Math.min(1, integral + err * 0.4 * PHYSICS_DT));
    r.tick({ throttle: Math.max(0, Math.min(1, integral + err * 0.5)), brake: err < -1.5 ? Math.min(1, (-err - 1.5) * 0.3) : 0, steer: steer(r.t - t0) });
    each?.();
  }
}

/** Seconds from rest to `target` km/h at full throttle. */
function sprint(r: Rig, target: number): number {
  r.tick({}, seconds(1));
  return r.until(() => r.speed() >= target / 3.6, { throttle: 1 }, 30);
}

interface Stop {
  distance: number;
  seconds: number;
  /** share of the stop during which the anti-lock reported itself active */
  absShare: number;
  /** mean deceleration over the middle of the stop, m/s² */
  decel: number;
  /** deceleration swing over the middle of the stop (standard deviation), m/s² */
  ripple: number;
  pulses: number;
}

/** Full-pedal stop from `from` km/h. */
function emergencyStop(r: Rig, from: number): Stop {
  r.tick({}, seconds(1));
  r.until(() => r.speed() >= from / 3.6, { throttle: 1 }, 40);
  const x0 = r.car.state().position.x;
  const t0 = r.t;
  let absSteps = 0;
  let steps = 0;
  let pulses = 0;
  let wasPulse = false;
  let prev = r.speed();
  const decels: number[] = [];
  while (r.speed() > 0.05 && r.t - t0 < 10) {
    r.tick({ brake: 1 });
    const tel = r.car.telemetry();
    steps++;
    if (tel.abs) absSteps++;
    if (tel.absPulse && !wasPulse) pulses++;
    wasPulse = tel.absPulse;
    const v = r.speed();
    if (v > 6) decels.push((prev - v) / PHYSICS_DT);
    prev = v;
  }
  const mid = decels.slice(20);
  const mean = mid.reduce((a, b) => a + b, 0) / Math.max(1, mid.length);
  const ripple = Math.sqrt(mid.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, mid.length));
  return { distance: r.car.state().position.x - x0, seconds: r.t - t0, absShare: absSteps / steps, decel: mean, ripple, pulses };
}

// ---------------------------------------------------------------------------------------------
// Both cars: the behaviour every spec must give
// ---------------------------------------------------------------------------------------------

describe.each([
  ['built-in hypercar', HYPERCAR_SPEC, { sprint: [2.3, 4.0], stop: [24, 45] }],
  ['coupe', COUPE, { sprint: [3.6, 4.4], stop: [28, 38] }],
] as const)('vehicle (%s)', (_name, spec, expected) => {
  const setup = deriveSetup(spec);

  it('settles at its rest height, level, with wheels on the ground', () => {
    const r = rig(spec);
    r.tick({}, seconds(3));
    const s = r.car.state();
    // chassis origin is the ground contact plane at static ride height
    expect(Math.abs(s.position.y)).toBeLessThan(0.01);
    expect(Math.abs(s.speedMps)).toBeLessThan(0.01);
    const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
    expect(up.y).toBeGreaterThan(Math.cos((0.5 * Math.PI) / 180)); // pitch/roll < 0.5 degrees
    s.wheels.forEach((w, i) => {
      const axle = setup.wheels[i]!.axle;
      expect(w.inContact).toBe(true);
      expect(Math.abs(w.position.y - spec.tyreRadiusM)).toBeLessThan(0.01);
      expect(w.suspensionLength).toBeGreaterThan(axle.restLength - axle.maxTravel);
      expect(w.suspensionLength).toBeLessThan(axle.restLength);
    });
    // FL is on the car's left (-Z when facing +X)
    expect(s.wheels[0].position.z).toBeLessThan(s.position.z);
    expect(s.wheels[0].position.x).toBeGreaterThan(s.wheels[2].position.x);
    // each wheel carries its share of the weight
    const loads = r.car.telemetry().wheelLoad;
    loads.forEach((load, i) => expect(load / setup.wheels[i]!.staticLoad).toBeCloseTo(1, 1));
    // and it stays exactly where it is: no creep, no jitter
    const before = { ...s.position };
    r.tick({}, seconds(5));
    const after = r.car.state().position;
    expect(Math.hypot(after.x - before.x, after.y - before.y, after.z - before.z)).toBeLessThan(2e-4);
    expect(r.car.telemetry().hold).toBe(true);
  });

  it('reaches 100 km/h in the time its class should take, tracking straight', () => {
    const r = rig(spec);
    const t = sprint(r, 100);
    expect(t).toBeGreaterThan(expected.sprint[0]);
    expect(t).toBeLessThan(expected.sprint[1]);
    const s = r.car.state();
    expect(Math.abs(s.position.z - 3.2 / 2)).toBeLessThan(0.1); // straight down its lane, hands off
    expect(Math.abs(r.heading())).toBeLessThan(0.005);
    expect(r.car.telemetry().gear).toBeGreaterThanOrEqual(2);
  });

  it('brakes to a stop in a realistic distance without reversing, then holds', () => {
    const r = rig(spec);
    const stop = emergencyStop(r, 100);
    expect(r.speed()).toBeLessThan(0.1);
    expect(stop.distance).toBeGreaterThan(expected.stop[0]);
    expect(stop.distance).toBeLessThan(expected.stop[1]);
    expect(Math.abs(r.car.state().position.z - 1.6)).toBeLessThan(0.1);
    r.tick({}, seconds(1.5)); // released at rest: the hold keeps it there
    expect(Math.abs(r.speed())).toBeLessThan(0.01);
    expect(r.car.telemetry().hold).toBe(true);
    expect(r.car.telemetry().reversing).toBe(false);
  });

  it('steering left turns the car left (positive yaw about +Y)', () => {
    const r = rig(spec);
    r.tick({}, seconds(1));
    r.until(() => r.speed() >= 15, { throttle: 0.6 }, 20);
    const h0 = r.heading();
    r.tick({ throttle: 0.2, steer: 1 }, seconds(1.5));
    const s = r.car.state();
    expect(r.heading() - h0).toBeGreaterThan(0.3);
    expect(yawRate(r.car.body)).toBeGreaterThan(0);
    expect(r.car.telemetry().yawRate).toBeCloseTo(yawRate(r.car.body), 1);
    expect(s.position.z).toBeLessThan(0.5); // moved toward -Z = the car's original left
    expect(s.wheels[0].steering).toBeGreaterThan(0);
    expect(s.wheels[0].steering).toBeGreaterThan(s.wheels[1].steering); // Ackermann: inner wheel more
    expect(s.wheels[2].steering).toBe(0);
    expect(r.car.telemetry().steer).toBeGreaterThan(0.9);
  });

  it('reaches its top speed, within 3 % of the spec, and is steady there', () => {
    const r = rig(spec);
    let vmax = 0;
    let settled = 0;
    for (let i = 0; i < seconds(75) && settled < seconds(4); i++) {
      r.tick({ throttle: 1 });
      const v = r.speed();
      if (v > vmax + 1e-3) {
        vmax = v;
        settled = 0;
      } else settled++;
    }
    expect(kmh(vmax) / spec.topSpeedKmh).toBeGreaterThan(0.97);
    expect(kmh(vmax) / spec.topSpeedKmh).toBeLessThan(1.007);
    // still on four wheels and on line at top speed
    expect(r.car.telemetry().wheelsInContact).toBe(4);
    expect(Math.abs(r.car.state().position.y)).toBeLessThan(0.06);
    expect(Math.abs(r.car.state().position.z - 1.6)).toBeLessThan(0.3);
    expect(r.car.telemetry().rpm).toBeLessThan(spec.redlineRpm);
  });

  it('reverses when the brake is held at rest, and drives forward again with the throttle', () => {
    const r = rig(spec);
    r.tick({}, seconds(1));
    r.tick({ brake: 1 }, seconds(3));
    expect(r.car.telemetry().reversing).toBe(true);
    expect(r.car.telemetry().gear).toBe(-1);
    expect(r.speed()).toBeLessThan(-1);
    expect(r.speed()).toBeGreaterThan(-DRIVELINE.maxReverseSpeed - 0.5);
    r.tick({ throttle: 1 }, seconds(3));
    expect(r.car.telemetry().reversing).toBe(false);
    expect(r.speed()).toBeGreaterThan(3);
  });

  it('turns a smooth full-lock circle at walking pace, and steers the right way in reverse', () => {
    const r = rig(spec, { halfWidth: Infinity });
    r.tick({}, seconds(1));
    r.tick({ throttle: 0.12, steer: 1 }, seconds(5));
    let minX = Infinity;
    let maxX = -Infinity;
    let roughest = 0;
    let previous = r.car.telemetry().yawRate;
    for (let i = 0; i < seconds(25); i++) {
      r.tick({ throttle: 0.12, steer: 1 });
      const x = r.car.state().position.x;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      const rate = r.car.telemetry().yawRate;
      roughest = Math.max(roughest, Math.abs(rate - previous) / PHYSICS_DT);
      previous = rate;
    }
    expect(r.car.telemetry().yawRate).toBeGreaterThan(0.1); // positive steering turns left
    // turning circle of a road car: the centre of the car describes 8 to 14 m
    expect(maxX - minX).toBeGreaterThan(8);
    expect(maxX - minX).toBeLessThan(14);
    expect(roughest).toBeLessThan(0.5); // rad/s²: no shudder from the tyres at full lock
    expect(r.speed()).toBeLessThan(6);

    // reversing with the same lock swings the nose the other way
    const back = rig(spec, { halfWidth: Infinity });
    back.tick({}, seconds(1));
    back.tick({ brake: 0.4, steer: 1 }, seconds(2.5));
    expect(back.speed()).toBeLessThan(-1);
    expect(back.car.telemetry().yawRate).toBeLessThan(-0.1);
    expect(back.heading()).toBeLessThan(-0.2);
  });

  it('resets onto the right-hand lane, at rest, with everything back to its starting state', () => {
    const r = rig(spec, { mode: 'sport' });
    r.tick({ throttle: 1, steer: 0.4 }, seconds(2));
    r.car.resetTo(500);
    const s = r.car.state();
    expect(s.position.x).toBeCloseTo(500, 3);
    expect(s.position.z).toBeCloseTo(3.2 / 2, 3); // straight road: right of travel is +Z
    expect(Math.hypot(s.linearVelocity.x, s.linearVelocity.y, s.linearVelocity.z)).toBe(0);
    expect(r.car.telemetry().gear).toBe(1);
    expect(r.car.telemetry().speedMps).toBe(0);
    expect(r.car.driveMode.id).toBe('sport'); // the driver's mode is kept
    r.tick({}, seconds(1));
    expect(Math.abs(r.car.state().position.y)).toBeLessThan(0.01);
    expect(Math.abs(r.speed())).toBeLessThan(0.01);
    for (const w of r.car.telemetry().wheelSpeed) expect(w).toBe(0);
  });

  it('interpolates the visual pose between the previous and current physics states', () => {
    const r = rig(spec);
    r.tick({}, seconds(0.5));
    r.until(() => r.speed() >= 20, { throttle: 1 }, 20);
    r.car.step({ ...NEUTRAL_CONTROLS, throttle: 1 }, PHYSICS_DT);
    const before = r.car.state().position.x;
    r.physics.step();
    const after = r.car.state().position.x;
    expect(after - before).toBeGreaterThan(0.1);
    expect(r.car.interpolatedState(0).position.x).toBeCloseTo(before, 9);
    expect(r.car.interpolatedState(1).position.x).toBeCloseTo(after, 9);
    expect(r.car.interpolatedState(0.5).position.x).toBeCloseTo((before + after) / 2, 6);
    // wheels roll forward: the spin angle advances and stays wrapped
    const spin0 = r.car.interpolatedState(0).wheels[0].spin;
    const spin1 = r.car.interpolatedState(1).wheels[0].spin;
    expect(spin0).toBeGreaterThanOrEqual(0);
    expect(spin1).toBeLessThan(2 * Math.PI);
    const advance = (spin1 - spin0 + 2 * Math.PI) % (2 * Math.PI);
    expect(advance).toBeCloseTo((r.speed() * PHYSICS_DT) / spec.tyreRadiusM, 1);
  });

  it('keeps a physics step far below the frame budget (best of 10 batches)', () => {
    const r = rig(spec);
    r.tick({ throttle: 1 }, 120);
    let best = Infinity;
    for (let b = 0; b < 10; b++) {
      const t0 = performance.now();
      r.tick({ throttle: 1, steer: 0.3 }, 120);
      best = Math.min(best, (performance.now() - t0) / 120);
    }
    // ~0.05 ms on an idle M4; the guard is loose because test machines can be heavily shared
    expect(best).toBeLessThan(2);
    expect(r.speed()).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------------------------
// The coupe: the numbers its spec promises
// ---------------------------------------------------------------------------------------------

describe('coupe performance', () => {
  it('0 to 100 km/h between 3.6 and 4.4 s in every drive mode', () => {
    const times = MODES.map((mode) => sprint(rig(COUPE, { mode }), 100));
    for (const t of times) {
      expect(t).toBeGreaterThan(3.6);
      expect(t).toBeLessThan(4.4);
    }
    // Comfort is the gentlest launch
    expect(times[0]!).toBeGreaterThan(times[1]!);
  });

  it('100 to 0 km/h in 38 m or less with the anti-lock working', () => {
    for (const mode of MODES) {
      const stop = emergencyStop(rig(COUPE, { mode }), 100);
      expect(stop.distance, mode).toBeLessThanOrEqual(38);
      expect(stop.distance, mode).toBeGreaterThan(30); // road tyres, not slicks
      expect(stop.absShare, mode).toBeGreaterThan(0.8);
      expect(stop.decel, mode).toBeGreaterThan(10);
      expect(stop.decel, mode).toBeLessThan(13.5);
    }
  });

  it('the anti-lock pulses: several release cycles a second, felt as a ripple in the deceleration', () => {
    const r = rig(COUPE);
    const stop = emergencyStop(r, 130);
    const rate = stop.pulses / stop.seconds;
    expect(stop.pulses).toBeGreaterThanOrEqual(8);
    expect(rate).toBeGreaterThan(2.5);
    expect(rate).toBeLessThan(25);
    expect(stop.ripple).toBeGreaterThan(0.25);
    expect(stop.ripple).toBeLessThan(2.5);
    // no wheel stays locked while the car is still moving fast
    const s = rig(COUPE);
    s.tick({}, seconds(1));
    s.until(() => s.speed() >= 100 / 3.6, { throttle: 1 }, 30);
    let lockedSteps = 0;
    while (s.speed() > 8) {
      s.tick({ brake: 1 });
      if (s.car.telemetry().wheelSpeed.some((w) => Math.abs(w) < 0.5)) lockedSteps++;
    }
    expect(lockedSteps).toBeLessThan(6);
    // a gentle stop does not wake it
    const g = rig(COUPE);
    g.tick({}, seconds(1));
    g.until(() => g.speed() >= 60 / 3.6, { throttle: 1 }, 30);
    let woke = false;
    while (g.speed() > 0.1) {
      g.tick({ brake: 0.3 });
      woke = woke || g.car.telemetry().abs;
    }
    expect(woke).toBe(false);
  });

  it('accelerates through the gears, each upshift near the redline, without wheel-spinning its time away', () => {
    const r = rig(COUPE, { mode: 'sport' });
    r.tick({}, seconds(1));
    const shifts: { from: number; rpm: number }[] = [];
    let gear = 1;
    let lastRpm = 0;
    let maxSlip = 0;
    let t200 = 0;
    const t0 = r.t;
    while (r.t - t0 < 30 && t200 === 0) {
      r.tick({ throttle: 1 });
      const tel = r.car.telemetry();
      if (tel.gear !== gear) {
        shifts.push({ from: gear, rpm: lastRpm });
        gear = tel.gear;
      }
      lastRpm = tel.rpm;
      if (r.t - t0 > 0.6) maxSlip = Math.max(maxSlip, tel.wheelSlipRatio[2], tel.wheelSlipRatio[3]);
      if (r.speed() >= 200 / 3.6) t200 = r.t - t0;
    }
    expect(shifts.map((s) => s.from)).toEqual([1, 2, 3, 4]);
    for (const s of shifts) {
      expect(s.rpm / COUPE.redlineRpm).toBeGreaterThan(0.93);
      expect(s.rpm / COUPE.redlineRpm).toBeLessThan(1.0);
    }
    expect(maxSlip).toBeLessThan(0.3); // traction control keeps the rear tyres near their peak
    expect(t200).toBeGreaterThan(10);
    expect(t200).toBeLessThan(14.5);
  });
});

describe('coupe feel', () => {
  it('is stable in a straight line at 200 km/h, hands off and after a jab at the wheel', () => {
    const r = rig(COUPE, { halfWidth: Infinity });
    cruise(r, 200 / 3.6, 3);
    const z0 = r.car.state().position.z;
    let maxYaw = 0;
    cruise(r, 200 / 3.6, 5, () => 0, () => (maxYaw = Math.max(maxYaw, Math.abs(r.car.telemetry().yawRate))));
    expect(Math.abs(r.car.state().position.z - z0)).toBeLessThan(0.05);
    expect(deg(maxYaw)).toBeLessThan(0.1);
    // a quarter-second jab of half lock, then hands off: it turns, then settles without weaving
    cruise(r, 200 / 3.6, 0.25, () => 0.5);
    const yawSeries: number[] = [];
    let maxSlip = 0;
    cruise(r, 200 / 3.6, 4, () => 0, () => {
      yawSeries.push(r.car.telemetry().yawRate);
      maxSlip = Math.max(maxSlip, Math.abs(r.slip()));
    });
    expect(deg(maxSlip)).toBeLessThan(2);
    const late = yawSeries.slice(seconds(1.5));
    expect(deg(Math.max(...late.map(Math.abs)))).toBeLessThan(0.15);
    // it does not oscillate: after the wheel is released the yaw rate changes sign at most twice
    let signChanges = 0;
    for (let i = 1; i < yawSeries.length; i++) {
      if (Math.abs(yawSeries[i]!) > 2e-4 && Math.abs(yawSeries[i - 1]!) > 2e-4 && Math.sign(yawSeries[i]!) !== Math.sign(yawSeries[i - 1]!)) signChanges++;
    }
    expect(signChanges).toBeLessThanOrEqual(2);
    expect(r.car.telemetry().wheelsInContact).toBe(4);
    expect(r.speed() * 3.6).toBeGreaterThan(195);
  });

  it('changes lane at 100 km/h on the keyboard without spinning, in every mode', () => {
    for (const mode of MODES) {
      const r = rig(COUPE, { mode, halfWidth: Infinity });
      cruise(r, 100 / 3.6, 2);
      const z0 = r.car.state().position.z;
      // keys: left 0.5 s, right 1.0 s, left 0.5 s, through the input lane's ramp (2.5/s in, 4.5/s centre, 7/s counter)
      const keys = (t: number): number => (t < 0.5 ? 1 : t < 1.5 ? -1 : t < 2.0 ? 1 : 0);
      let steer = 0;
      let maxSlip = 0;
      let maxYaw = 0;
      let minZ = z0;
      cruise(
        r,
        100 / 3.6,
        6,
        (t) => {
          const key = keys(t);
          const rate = key === 0 ? 4.5 : steer !== 0 && Math.sign(key) !== Math.sign(steer) ? 7 : 2.5;
          steer += Math.max(-rate * PHYSICS_DT, Math.min(rate * PHYSICS_DT, key - steer));
          return steer;
        },
        () => {
          maxSlip = Math.max(maxSlip, Math.abs(r.slip()));
          maxYaw = Math.max(maxYaw, Math.abs(r.car.telemetry().yawRate));
          minZ = Math.min(minZ, r.car.state().position.z);
        },
      );
      expect(deg(maxSlip), mode).toBeLessThan(6); // nowhere near a spin
      expect(deg(maxYaw), mode).toBeLessThan(35);
      expect(z0 - minZ, mode).toBeGreaterThan(1); // it did move over
      // and it is settled and pointing down the road again afterwards
      expect(deg(Math.abs(r.car.telemetry().yawRate)), mode).toBeLessThan(0.2);
      expect(deg(Math.abs(r.slip())), mode).toBeLessThan(0.2);
      expect(deg(Math.abs(r.heading())), mode).toBeLessThan(4);
      expect(r.speed() * 3.6, mode).toBeGreaterThan(95);
    }
  });

  it('answers the wheel promptly and without overshoot at 100 km/h', () => {
    const r = rig(COUPE, { halfWidth: Infinity });
    cruise(r, 100 / 3.6, 2);
    const yaw: number[] = [];
    cruise(r, 100 / 3.6, 3, (t) => Math.min(0.35, t * 2.5), () => yaw.push(r.car.telemetry().yawRate));
    const final = yaw[yaw.length - 1]!;
    const peak = Math.max(...yaw);
    const t90 = yaw.findIndex((y) => y >= 0.9 * final) * PHYSICS_DT;
    expect(final).toBeGreaterThan(0.05);
    expect(t90).toBeGreaterThan(0.15);
    expect(t90).toBeLessThan(0.6); // calm, not lazy
    expect(peak / final).toBeLessThan(1.15);
  });

  it('is progressive up to the limit: more lock always gives more cornering, never a snap', () => {
    for (const mode of MODES) {
      const r = rig(COUPE, { mode, halfWidth: Infinity });
      const v = 90 / 3.6;
      cruise(r, v, 2);
      // a slow ramp to full lock over 12 s: sample the lateral acceleration at every tenth of the travel
      const samples: number[] = [];
      let maxSlip = 0;
      let next = 0.1;
      const t0 = r.t;
      cruise(r, v, 14, (t) => Math.min(1, t / 12), () => {
        const steer = Math.min(1, (r.t - t0) / 12);
        maxSlip = Math.max(maxSlip, Math.abs(r.slip()));
        if (steer >= next - 1e-9 && samples.length < 10) {
          samples.push(Math.abs(r.car.telemetry().yawRate * r.speed()) / 9.81);
          next += 0.1;
        }
      });
      expect(samples).toHaveLength(10);
      for (let i = 1; i < samples.length; i++) expect(samples[i]!, `${mode} step ${i}`).toBeGreaterThan(samples[i - 1]! - 0.01);
      // Full lock in Comfort asks for most of the tyres' grip but not more (the lead's decision of
      // 2026-12-22 21:20: the player, not a low cap, decides how hard the car corners); Track
      // takes them to it
      const full = samples[9]!;
      if (mode === 'comfort') {
        expect(full).toBeGreaterThan(0.8);
        expect(full).toBeLessThan(1.05);
      }
      if (mode === 'track') expect(full).toBeGreaterThan(0.95);
      expect(full, mode).toBeLessThan(1.25);
      expect(deg(maxSlip), mode).toBeLessThan(7); // the nose pushes wide before the tail goes
    }
  });

  it('keeps the tail in line under full throttle in a bend in Comfort and Sport', () => {
    for (const mode of ['comfort', 'sport'] as DriveModeId[]) {
      const r = rig(COUPE, { mode, halfWidth: Infinity });
      cruise(r, 70 / 3.6, 4, (t) => Math.min(0.6, t * 1.5));
      let maxSlip = 0;
      for (let i = 0; i < seconds(5); i++) {
        r.tick({ throttle: 1, steer: 0.6 });
        maxSlip = Math.max(maxSlip, Math.abs(r.slip()));
      }
      expect(deg(maxSlip), mode).toBeLessThan(mode === 'comfort' ? 4 : 8);
      expect(r.speed() * 3.6, mode).toBeGreaterThan(110); // and it still accelerates out
    }
  });

  it('lets the tail step out in Track, and the slide can be caught', () => {
    // steering held, throttle pinned: the systems alone must not let it spin
    const pinned = rig(COUPE, { mode: 'track', halfWidth: Infinity });
    cruise(pinned, 70 / 3.6, 4, (t) => Math.min(0.6, t * 1.5));
    let peak = 0;
    for (let i = 0; i < seconds(6); i++) {
      pinned.tick({ throttle: 1, steer: 0.6 });
      if (pinned.speed() > 8) peak = Math.max(peak, Math.abs(pinned.slip()));
    }
    expect(deg(peak)).toBeGreaterThan(8); // a real slide, more than Sport allows
    expect(deg(peak)).toBeLessThan(40); // but never a spin
    expect(pinned.speed()).toBeGreaterThan(8);

    // the driver catches it: lift and steer into the slide once the tail is 10 degrees out
    const caught = rig(COUPE, { mode: 'track', halfWidth: Infinity });
    cruise(caught, 70 / 3.6, 4, (t) => Math.min(0.6, t * 1.5));
    let catching = false;
    let caughtAt = -1;
    let peakCaught = 0;
    let steer = 0.6;
    const t0 = caught.t;
    for (let i = 0; i < seconds(6); i++) {
      const slip = caught.slip();
      if (!catching && Math.abs(slip) > (10 * Math.PI) / 180) catching = true;
      let key = 0.6;
      let throttle = 1;
      if (catching) {
        // keyboard driver: steer toward where the car is going while it slides, then straight
        key = Math.abs(slip) > 0.05 ? Math.sign(slip) : 0;
        throttle = Math.abs(slip) > 0.05 ? 0 : 0.3;
      }
      const rate = key === 0 ? 4.5 : steer !== 0 && Math.sign(key) !== Math.sign(steer) ? 7 : 2.5;
      steer += Math.max(-rate * PHYSICS_DT, Math.min(rate * PHYSICS_DT, key - steer));
      caught.tick({ throttle, steer });
      peakCaught = Math.max(peakCaught, Math.abs(slip));
      if (catching && caughtAt < 0 && Math.abs(slip) < 0.05 && Math.abs(caught.car.telemetry().yawRate) < 0.15) caughtAt = caught.t - t0;
    }
    expect(catching).toBe(true);
    expect(deg(peakCaught)).toBeLessThan(deg(peak) + 1);
    expect(caughtAt).toBeGreaterThan(0); // back in line…
    expect(caughtAt).toBeLessThan(4); // …within a few seconds of the throttle going down
    expect(deg(Math.abs(caught.slip()))).toBeLessThan(5);
  });

  it('stays calm when the throttle is lifted or the brakes are hit in a bend', () => {
    for (const mode of MODES) {
      for (const action of ['lift', 'brake'] as const) {
        const r = rig(COUPE, { mode, halfWidth: Infinity });
        cruise(r, 110 / 3.6, 4, (t) => Math.min(0.8, t * 1.5));
        const before = Math.abs(r.slip());
        let maxSlip = 0;
        for (let i = 0; i < seconds(4); i++) {
          r.tick({ steer: 0.8, brake: action === 'brake' && i < seconds(1.5) ? 1 : 0 });
          if (r.speed() > 12) maxSlip = Math.max(maxSlip, Math.abs(r.slip()));
        }
        expect(deg(maxSlip), `${mode} ${action}`).toBeLessThan(Math.max(6, deg(before) + 4));
      }
    }
  });
});

describe('coupe off the asphalt', () => {
  it('reports what each wheel is rolling on', () => {
    const r = rig(COUPE);
    r.tick({}, seconds(1));
    expect(r.car.telemetry().wheelSurface).toEqual(['asphalt', 'asphalt', 'asphalt', 'asphalt']);
    expect(r.car.telemetry().surface).toBe('asphalt');
    // straddling the paved edge (3.2 m from the centre line): right wheels on the leaves
    r.car.body.setTranslation({ x: 60, y: 0.02, z: 3.0 }, true);
    r.tick({}, seconds(1));
    expect(r.car.telemetry().wheelSurface).toEqual(['asphalt', 'leaves', 'asphalt', 'leaves']);
    // well off the road
    r.car.body.setTranslation({ x: 70, y: 0.02, z: 6 }, true);
    r.tick({}, seconds(1));
    expect(r.car.telemetry().wheelSurface).toEqual(['leaves', 'leaves', 'leaves', 'leaves']);
    expect(r.car.telemetry().surface).toBe('leaves');
  });

  it('loses speed on leaf litter: coasting slows much faster than on the road', () => {
    const r = rig(COUPE, { mode: 'sport' }); // Sport holds its gear off the throttle
    r.tick({}, seconds(1));
    r.until(() => r.speed() >= 90 / 3.6, { throttle: 1 }, 30);
    r.tick({}, seconds(1));
    const gear = r.car.telemetry().gear;
    const coast = (): number => {
      const v0 = r.speed();
      r.tick({}, seconds(1.5));
      return (v0 - r.speed()) / 1.5; // mean deceleration, m/s²
    };
    const onRoad = coast();
    // the same car at the same moment, moved sideways onto the verge
    const p = r.car.state().position;
    r.car.body.setTranslation({ x: p.x, y: p.y, z: 8 }, true);
    r.tick({}, seconds(0.3));
    expect(r.car.telemetry().surface).toBe('leaves');
    const onLeaves = coast();
    expect(r.car.telemetry().gear).toBe(gear);
    expect(onLeaves - onRoad).toBeGreaterThan(0.6);
    expect(onLeaves).toBeLessThan(4); // drag, not a wall
  });

  it('has much less grip on leaf litter: a longer stop and a lower cornering limit', () => {
    const onRoad = emergencyStop(rig(COUPE), 80);
    const onLeaves = emergencyStop(rig(COUPE, { halfWidth: 0.1 }), 80);
    expect(onLeaves.distance / onRoad.distance).toBeGreaterThan(1.4);
    expect(onLeaves.distance / onRoad.distance).toBeLessThan(2.6);
    expect(onLeaves.absShare).toBeGreaterThan(0.8); // the anti-lock adapts to the surface

    const limit = (halfWidth: number): { lateral: number; slip: number } => {
      const r = rig(COUPE, { mode: 'track', halfWidth });
      let lateral = 0;
      let slip = 0;
      cruise(r, 70 / 3.6, 8, (t) => Math.min(1, t / 4), () => {
        lateral = Math.max(lateral, Math.abs(r.car.telemetry().yawRate * r.speed()) / 9.81);
        slip = Math.max(slip, Math.abs(r.slip()));
      });
      return { lateral, slip };
    };
    const road = limit(Infinity);
    const leaves = limit(0.1);
    expect(leaves.lateral).toBeLessThan(0.72);
    expect(leaves.lateral).toBeGreaterThan(0.35);
    expect(road.lateral).toBeGreaterThan(0.95);
    // at the limit on leaves the car pushes wide; it does not swap ends
    expect(deg(leaves.slip)).toBeLessThan(12);
  });

  it('running wide onto the leaves at 100 km/h does not spin the car, and it comes back', () => {
    for (const mode of MODES) {
      const r = rig(COUPE, { mode }); // asphalt is |z| < 3.2
      r.tick({}, seconds(1));
      r.until(() => r.speed() >= 100 / 3.6, { throttle: 1 }, 30);
      let maxSlip = 0;
      let maxYaw = 0;
      let widest = 0;
      let onLeaves = 0;
      // a simple driver: drift right until every wheel is off, run along the verge, steer back to the lane
      const target = (t: number): number => (t < 5 ? 5.4 : 1.6);
      for (let i = 0; i < seconds(11); i++) {
        const z = r.car.state().position.z;
        const steer = Math.max(-0.5, Math.min(0.5, 0.12 * (z - target(i * PHYSICS_DT)) - 3.5 * r.heading()));
        r.tick({ throttle: 0.15, steer });
        maxSlip = Math.max(maxSlip, Math.abs(r.slip()));
        maxYaw = Math.max(maxYaw, Math.abs(r.car.telemetry().yawRate));
        widest = Math.max(widest, z);
        if (r.car.telemetry().surface === 'leaves') onLeaves++;
      }
      expect(widest, mode).toBeGreaterThan(4.6); // all four wheels left the road
      expect(onLeaves * PHYSICS_DT, mode).toBeGreaterThan(1.5);
      expect(deg(maxSlip), mode).toBeLessThan(6);
      expect(deg(maxYaw), mode).toBeLessThan(20);
      expect(Math.abs(r.car.state().position.z - 1.6), mode).toBeLessThan(0.6); // back in its lane
      expect(r.speed() * 3.6, mode).toBeGreaterThan(50);
    }
  });

  it('braking hard with one side on the leaves keeps the car pointing down the road', () => {
    const r = rig(COUPE);
    r.tick({}, seconds(1));
    r.until(() => r.speed() >= 100 / 3.6, { throttle: 1 }, 30);
    // move over until the right wheels are on the verge, and settle there
    for (let i = 0; i < seconds(6); i++) {
      // hold 100 km/h while moving over
      const pedal = Math.max(0, Math.min(1, 0.15 + 0.4 * (100 / 3.6 - r.speed())));
      r.tick({ throttle: pedal, steer: Math.max(-0.4, Math.min(0.4, 0.3 * (r.car.state().position.z - 2.8) - 5 * r.heading())) });
    }
    expect(r.car.telemetry().wheelSurface).toEqual(['asphalt', 'leaves', 'asphalt', 'leaves']);
    expect(Math.abs(r.speed() * 3.6 - 100)).toBeLessThan(4);
    const x0 = r.car.state().position.x;
    const z0 = r.car.state().position.z;
    let maxHeading = 0;
    while (r.speed() > 1) {
      r.tick({ brake: 1 }); // hands off the wheel
      maxHeading = Math.max(maxHeading, Math.abs(r.heading()));
    }
    expect(deg(maxHeading)).toBeLessThan(10);
    expect(Math.abs(r.car.state().position.z - z0)).toBeLessThan(2.6);
    const distance = r.car.state().position.x - x0;
    expect(distance).toBeGreaterThan(32);
    expect(distance).toBeLessThan(60);
  });
});

describe('coupe gearbox and engine in the car', () => {
  it('does not hunt between gears on a steady climb', () => {
    for (const mode of ['comfort', 'sport'] as DriveModeId[]) {
      for (const grade of [0.06, 0.1, 0.15]) {
        for (const throttle of [0.25, 0.45, 0.7]) {
          const r = rig(COUPE, { mode, grade });
          r.tick({}, seconds(1));
          const gears: number[] = [1];
          const times: number[] = [0];
          for (let i = 0; i < seconds(50); i++) {
            r.tick({ throttle });
            const g = r.car.telemetry().gear;
            if (g !== gears[gears.length - 1]) {
              gears.push(g);
              times.push(i * PHYSICS_DT);
            }
          }
          const label = `${mode} ${grade * 100} % at ${throttle}: ${gears.join('→')}`;
          // on the way up to its cruising gear it only ever shifts up…
          for (let i = 1; i < gears.length; i++) expect(gears[i]!, label).toBeGreaterThan(gears[i - 1]!);
          // …and it climbs: the car is going forward at a steady or rising speed
          expect(r.speed(), label).toBeGreaterThan(1.5);
          expect(r.car.telemetry().longitudinalAccel, label).toBeGreaterThan(-0.05);
          // no burst of shifts: at least a second and a half between any two
          for (let i = 2; i < times.length; i++) expect(times[i]! - times[i - 1]!, label).toBeGreaterThan(1.5);
        }
      }
    }
  });

  it('kicks down when the pedal goes to the floor and shifts back up as speed builds', () => {
    const r = rig(COUPE);
    r.tick({}, seconds(1));
    r.tick({ throttle: 0.3 }, seconds(20));
    const cruising = r.car.telemetry().gear;
    const v0 = r.speed();
    expect(cruising).toBeGreaterThanOrEqual(4);
    // Comfort wants the pedal held down for a moment before it believes a kickdown is meant
    const hold = DRIVE_MODES.comfort.shift.kickdownHold;
    r.tick({ throttle: 1 }, seconds(0.5 * hold));
    expect(r.car.telemetry().gear).toBe(cruising);
    r.tick({ throttle: 1 }, seconds(0.5 * hold + 0.5));
    const kicked = r.car.telemetry().gear;
    expect(kicked).toBeLessThanOrEqual(cruising - 2);
    expect(r.car.telemetry().rpm).toBeGreaterThan(0.5 * COUPE.redlineRpm);
    r.tick({ throttle: 1 }, seconds(4));
    expect(r.speed() - v0).toBeGreaterThan(15); // strong acceleration
    expect(r.car.telemetry().gear).toBeGreaterThan(kicked);
  });

  it('holds a speed on the W key alone without the gearbox hunting, in every mode', () => {
    // A key is on or off; the input lane ramps it. Holding a speed is a press every few seconds.
    const T = DEFAULT_INPUT_TUNING;
    for (const mode of MODES) {
      for (const target of [60, 90]) {
        const r = rig(COUPE, { mode, halfWidth: Infinity });
        r.tick({}, seconds(0.5));
        let key = 0;
        let throttle = 0;
        let changes = 0;
        let presses = 0;
        let lastGear = 0;
        let minSpeed = Infinity;
        let maxSpeed = 0;
        let maxRpm = 0;
        for (let i = 0; i < seconds(50); i++) {
          const v = r.speed();
          const want = v < target / 3.6 - 0.6 ? 1 : v > target / 3.6 + 0.4 ? 0 : key;
          if (want === 1 && key === 0 && i > seconds(20)) presses++;
          key = want;
          throttle = ramp(throttle, key, T.throttleRise, T.throttleFall, PHYSICS_DT);
          r.tick({ throttle });
          const tel = r.car.telemetry();
          // once the speed is reached and the box has found its gear
          if (i > seconds(20)) {
            if (tel.gear !== lastGear) changes++;
            minSpeed = Math.min(minSpeed, v);
            maxSpeed = Math.max(maxSpeed, v);
            maxRpm = Math.max(maxRpm, tel.rpm);
          }
          lastGear = tel.gear;
        }
        const label = `${mode} at ${target} km/h`;
        expect(presses, label).toBeGreaterThan(4); // it really was driven on and off the key
        expect(changes, label).toBeLessThanOrEqual(1);
        expect(minSpeed * 3.6, label).toBeGreaterThan(target - 5);
        expect(maxSpeed * 3.6, label).toBeLessThan(target + 5);
        // and Comfort does it at a murmur
        if (mode === 'comfort') expect(maxRpm, label).toBeLessThan(0.45 * COUPE.redlineRpm);
      }
    }
  });

  it('opens the driveline under the handbrake: the rear wheels lock at once in any gear, and the engine keeps running', () => {
    const r = rig(COUPE, { mode: 'track', halfWidth: Infinity });
    r.tick({}, seconds(0.5));
    r.until(() => r.speed() >= 80 / 3.6, { throttle: 1 }, 20);
    r.tick({ throttle: 0.4 }, seconds(1));
    const before = r.car.telemetry();
    expect(before.gear).toBeLessThanOrEqual(3); // Track is holding a low gear: a lot of engine to drag down
    expect(before.rpm).toBeGreaterThan(0.5 * COUPE.redlineRpm);
    const v0 = r.speed();
    r.tick({ throttle: 1, handbrake: true }, seconds(0.3)); // foot still down
    const locked = r.car.telemetry();
    expect(locked.wheelSpeed[2]).toBe(0);
    expect(locked.wheelSpeed[3]).toBe(0);
    expect(locked.wheelSpeed[0]).toBeGreaterThan(30); // the fronts roll on
    expect(locked.rpm).toBeGreaterThan(COUPE.idleRpm * 0.95); // not stalled
    expect(r.speed()).toBeLessThan(v0); // and nothing drives the car
    // let go: the drive comes back
    r.tick({ throttle: 1 }, seconds(1.5));
    expect(r.car.telemetry().wheelSpeed[2]).toBeGreaterThan(20);
    const v1 = r.speed();
    r.tick({ throttle: 1 }, seconds(1));
    expect(r.speed()).toBeGreaterThan(v1 + 1);
  });

  it('obeys manual gear requests, then returns to automatic by itself', () => {
    const r = rig(COUPE);
    r.tick({}, seconds(1));
    r.tick({ throttle: 0.35 }, seconds(18));
    const auto = r.car.telemetry().gear;
    expect(r.car.telemetry().manualShift).toBe(false);
    expect(r.car.shiftDown()).toBe(true);
    r.tick({ throttle: 0.35 }, seconds(0.6));
    expect(r.car.telemetry().gear).toBe(auto - 1);
    expect(r.car.telemetry().manualShift).toBe(true);
    // it stays in the chosen gear for the manual period, although the automatic would shift up
    const hold = DRIVE_MODES.comfort.shift.manualHold;
    r.tick({ throttle: 0.35 }, seconds(hold - 1.2));
    expect(r.car.telemetry().gear).toBe(auto - 1);
    expect(r.car.telemetry().manualShift).toBe(true);
    // then the automatic takes over again
    r.tick({ throttle: 0.35 }, seconds(3));
    expect(r.car.telemetry().manualShift).toBe(false);
    expect(r.car.telemetry().gear).toBeGreaterThanOrEqual(auto);
    // a request that would over-rev the engine is refused and changes nothing
    const fast = rig(COUPE, { mode: 'sport' });
    fast.tick({}, seconds(1));
    fast.until(() => fast.car.telemetry().gear === 2 && !fast.car.telemetry().shifting && fast.car.telemetry().rpm > 0.8 * COUPE.redlineRpm, { throttle: 1 }, 10);
    expect(fast.car.shiftDown()).toBe(false); // first gear at this speed is far past the redline
    expect(fast.car.telemetry().manualShift).toBe(false);
    // and none at rest
    const still = rig(COUPE);
    still.tick({}, seconds(1));
    expect(still.car.shiftUp()).toBe(false);
    expect(still.car.shiftDown()).toBe(false);
  });

  it('holds the gear in manual up to the rev limiter in Track, where the limiter cuts in', () => {
    const r = rig(COUPE, { mode: 'track' });
    r.tick({}, seconds(1));
    r.until(() => r.car.telemetry().gear === 3, { throttle: 1 }, 10);
    r.until(() => r.speed() < 70 / 3.6, {}, 20); // Track holds third off the throttle
    expect(r.car.telemetry().gear).toBe(3);
    expect(r.car.shiftDown()).toBe(true); // second, by hand
    r.tick({ throttle: 1 }, seconds(0.3));
    let limited = false;
    let maxRpm = 0;
    for (let i = 0; i < seconds(4); i++) {
      r.tick({ throttle: 1 });
      const tel = r.car.telemetry();
      limited = limited || tel.limiter;
      maxRpm = Math.max(maxRpm, tel.rpm);
      expect(tel.gear).toBe(2);
      expect(tel.manualShift).toBe(true);
    }
    expect(limited).toBe(true);
    expect(maxRpm / COUPE.redlineRpm).toBeGreaterThan(0.99);
    expect(maxRpm / COUPE.redlineRpm).toBeLessThan(1.03); // the limiter holds the revs
    expect(r.car.telemetry().rpmLimit01).toBeGreaterThan(0.95);
  });

  it('engine-brakes off the throttle and creeps at idle, then holds once braked to a stop', () => {
    const r = rig(COUPE, { mode: 'sport' });
    r.tick({}, seconds(1));
    r.until(() => r.speed() >= 90 / 3.6, { throttle: 1 }, 20);
    r.tick({}, seconds(0.5));
    const v0 = r.speed();
    r.tick({}, seconds(2));
    const decel = (v0 - r.speed()) / 2;
    expect(decel).toBeGreaterThan(0.5); // more than drag and rolling resistance alone (about 0.35 m/s²)
    expect(decel).toBeLessThan(2.5);
    expect(r.car.telemetry().engineLoad).toBe(0);
    // left alone it settles to a walking-pace creep in first, engine at idle
    const c = rig(COUPE);
    c.tick({}, seconds(1));
    c.tick({ throttle: 0.3 }, seconds(0.7));
    c.tick({}, seconds(14));
    expect(c.car.telemetry().gear).toBe(1);
    expect(c.speed() * 3.6).toBeGreaterThan(3);
    expect(c.speed() * 3.6).toBeLessThan(9);
    expect(c.car.telemetry().rpm).toBeCloseTo(COUPE.idleRpm, -2);
    expect(c.car.telemetry().hold).toBe(false);
    // brake to a stop and let go: it stays put
    c.until(() => c.speed() < 0.05, { brake: 0.5 }, 5);
    c.tick({}, seconds(3));
    expect(Math.abs(c.speed())).toBeLessThan(0.005);
    expect(c.car.telemetry().hold).toBe(true);
  });

  it('stays put when parked on a slope, across it or along it', () => {
    for (const [grade, crossfall] of [[0.12, 0], [-0.1, 0], [0.04, 0.07]] as const) {
      const r = rig(COUPE, { grade, crossfall });
      r.tick({}, seconds(3));
      const p0 = { ...r.car.state().position };
      r.tick({}, seconds(10));
      const p1 = r.car.state().position;
      expect(Math.hypot(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z), `grade ${grade} crossfall ${crossfall}`).toBeLessThan(0.002);
    }
  });

  it('pulls away up a steep hill without rolling back more than a hand\'s width', () => {
    const r = rig(COUPE, { grade: 0.18 });
    r.tick({}, seconds(2));
    const x0 = r.car.state().position.x;
    let lowest = x0;
    for (let i = 0; i < seconds(4); i++) {
      r.tick({ throttle: 0.5 });
      lowest = Math.min(lowest, r.car.state().position.x);
    }
    expect(x0 - lowest).toBeLessThan(0.1);
    expect(r.speed()).toBeGreaterThan(5);
  });
});

describe('drive modes in the car', () => {
  it('cycle Comfort → Sport → Track and change how the car responds', () => {
    const r = rig(COUPE);
    expect(r.car.driveMode.name).toBe('Comfort');
    expect(r.car.telemetry().driveMode).toBe('Comfort');
    expect(r.car.cycleDriveMode().name).toBe('Sport');
    expect(r.car.telemetry().driveMode).toBe('Sport');
    expect(r.car.telemetry().driveModeId).toBe('sport');
    expect(r.car.cycleDriveMode().name).toBe('Track');
    expect(r.car.cycleDriveMode().name).toBe('Comfort');
    expect(r.car.setDriveMode('track').id).toBe('track');
    expect(r.car.telemetry().driveMode).toBe('Track');

    // the same 40 % pedal for three seconds: more speed in Sport, more again in Track
    const gained = MODES.map((mode) => {
      const m = rig(COUPE, { mode });
      m.tick({}, seconds(1));
      m.tick({ throttle: 0.4 }, seconds(3));
      return m.speed();
    });
    expect(gained[0]!).toBeLessThan(gained[1]!);
    expect(gained[1]!).toBeLessThan(gained[2]!);

    // the same full lock at 100 km/h: more steering angle in Sport, more again in Track
    const locks = MODES.map((mode) => {
      const m = rig(COUPE, { mode, halfWidth: Infinity });
      cruise(m, 100 / 3.6, 1);
      return m.car.telemetry().steerLock;
    });
    expect(locks[0]!).toBeLessThan(locks[1]!);
    expect(locks[1]!).toBeLessThan(locks[2]!);

    // at a light pedal Comfort is already in a higher gear than Sport, and Sport than Track
    const gears = MODES.map((mode) => {
      const m = rig(COUPE, { mode });
      m.tick({}, seconds(1));
      m.until(() => m.speed() >= 60 / 3.6, { throttle: 0.3 }, 60);
      m.tick({ throttle: 0.15 }, seconds(4));
      return m.car.telemetry().gear;
    });
    expect(gears[0]!).toBeGreaterThan(gears[2]!);
    expect(gears[0]!).toBeGreaterThanOrEqual(gears[1]!);
    expect(gears[1]!).toBeGreaterThanOrEqual(gears[2]!);
  });

  it('let the driven wheels slip more, and later, from Comfort to Track', () => {
    const launch = MODES.map((mode) => {
      const r = rig(COUPE, { mode });
      r.tick({}, seconds(1));
      let maxSlip = 0;
      let tc = false;
      for (let i = 0; i < seconds(2.5); i++) {
        r.tick({ throttle: 1 });
        const tel = r.car.telemetry();
        if (i > seconds(0.5)) maxSlip = Math.max(maxSlip, tel.wheelSlipRatio[2], tel.wheelSlipRatio[3]);
        tc = tc || tel.tc;
      }
      return { maxSlip, tc };
    });
    // 650 Nm through two tyres from rest: traction control has work to do in every mode
    for (const l of launch) expect(l.tc).toBe(true);
    expect(launch[0]!.maxSlip).toBeLessThan(launch[1]!.maxSlip);
    expect(launch[1]!.maxSlip).toBeLessThan(launch[2]!.maxSlip);
    expect(launch[0]!.maxSlip).toBeLessThan(0.14); // Comfort never lets the tyres spin up
    expect(launch[2]!.maxSlip).toBeLessThan(0.8); // and even Track keeps it usable
  });
});

describe('telemetry for the instrument panel and the sound engine', () => {
  it('reports gear, revs, pedal, load and speed through a run', () => {
    const r = rig(COUPE, { mode: 'sport' });
    r.tick({}, seconds(1));
    const idle = r.car.telemetry();
    expect(idle.gear).toBe(1);
    expect(idle.gearCount).toBe(COUPE.gearRatios.length);
    expect(idle.idleRpm).toBe(COUPE.idleRpm);
    expect(idle.redlineRpm).toBe(COUPE.redlineRpm);
    expect(idle.rpm).toBeCloseTo(COUPE.idleRpm, -1);
    expect(idle.rpmLimit01).toBeCloseTo(COUPE.idleRpm / COUPE.redlineRpm, 2); // the HUD's fraction of the limit
    expect(idle.rpmBand01).toBeCloseTo(0, 2); // the sound engine's idle-to-redline scale
    expect(idle.throttle).toBe(0);
    expect(idle.engineLoad).toBe(0);
    expect(idle.speedMps).toBeCloseTo(0, 2);
    expect(idle.onGround).toBe(true);
    expect(idle.wheelsInContact).toBe(4);
    expect(idle.slip01).toBe(0);
    expect(idle.abs).toBe(false);
    expect(idle.tc).toBe(false);
    expect(idle.esc).toBe(false);
    expect(idle.shifting).toBe(false);

    let sawShift = false;
    let maxBand = 0;
    for (let i = 0; i < seconds(6); i++) {
      r.tick({ throttle: 1 });
      const t = r.car.telemetry();
      sawShift = sawShift || t.shifting;
      maxBand = Math.max(maxBand, t.rpmBand01);
      expect(t.rpmLimit01).toBeGreaterThan(0);
      expect(t.rpmLimit01).toBeLessThanOrEqual(1);
      expect(t.rpmBand01).toBeGreaterThanOrEqual(0);
      expect(t.rpmBand01).toBeLessThanOrEqual(1);
      expect(t.rpmLimit01).toBeCloseTo(Math.min(1, t.rpm / COUPE.redlineRpm), 9);
      expect(t.engineLoad).toBeGreaterThanOrEqual(0);
      expect(t.engineLoad).toBeLessThanOrEqual(1);
      expect(t.throttle).toBe(1);
      expect(Math.abs(t.speedMps - r.speed())).toBeLessThan(0.2); // one step behind the body at most
      expect(t.speedKmh).toBeCloseTo(t.speedMps * 3.6, 9);
    }
    expect(sawShift).toBe(true);
    expect(maxBand).toBeGreaterThan(0.9);
    expect(r.car.telemetry().gear).toBeGreaterThanOrEqual(3);
    expect(r.car.telemetry().longitudinalAccel).toBeGreaterThan(2);
    // braking: the pedal, the lamps
    r.tick({ brake: 1 }, seconds(0.6));
    const braking = r.car.telemetry();
    expect(braking.brake).toBe(1);
    expect(braking.brakeLight).toBe(1);
    expect(braking.abs).toBe(true);
    expect(braking.longitudinalAccel).toBeLessThan(-5);
    r.tick({ handbrake: true }, 2);
    expect(r.car.telemetry().brakeLight).toBeGreaterThan(0.5);
  });

  it('reports per-wheel slip, and one figure for tyre noise that rises as the tyres work', () => {
    const r = rig(COUPE, { mode: 'track', halfWidth: Infinity });
    cruise(r, 60 / 3.6, 2);
    const calm = r.car.telemetry();
    for (const s of calm.wheelSlip) expect(s).toBeLessThan(0.3);
    expect(calm.slip01).toBe(0);
    // hard cornering: the outer tyres work harder than the inner ones, and the figure rises
    cruise(r, 80 / 3.6, 4, (t) => Math.min(1, t));
    const cornering = r.car.telemetry();
    expect(Math.max(...cornering.wheelSlip)).toBeGreaterThan(0.6);
    expect(cornering.slip01).toBeGreaterThan(0.1);
    expect(cornering.slip01).toBeLessThanOrEqual(1);
    expect(cornering.wheelLoad[1]).toBeGreaterThan(cornering.wheelLoad[0]); // left turn: the right side is loaded
    expect(cornering.wheelLoad[3]).toBeGreaterThan(cornering.wheelLoad[2]);
    expect(cornering.lateralAccel).toBeGreaterThan(5); // to the left
    expect(Math.abs(cornering.wheelSlipAngle[0])).toBeGreaterThan(0.03);
    // a handbrake turn: the rear wheels lock and slide
    r.tick({ steer: 1, handbrake: true }, seconds(0.5));
    const sliding = r.car.telemetry();
    expect(sliding.wheelSpeed[2]).toBe(0);
    expect(sliding.wheelSlipRatio[2]).toBeLessThan(-0.8);
    expect(sliding.wheelSlip[2]).toBeGreaterThan(3);
    expect(sliding.slip01).toBe(1);
  });

  it('reports when the car is in the air', () => {
    const r = rig(COUPE);
    r.tick({}, seconds(1));
    r.car.body.setTranslation({ x: 50, y: 3, z: 1.6 }, true);
    r.tick({ throttle: 1 }, seconds(0.3));
    const t = r.car.telemetry();
    expect(t.onGround).toBe(false);
    expect(t.wheelsInContact).toBe(0);
    expect(t.wheelLoad).toEqual([0, 0, 0, 0]);
    expect(t.slip01).toBe(0);
    // with nothing to push against, traction control keeps the driven wheels from racing away
    expect(t.wheelSpeed[2]).toBeGreaterThan(0);
    expect(t.tc).toBe(true);
    r.tick({ throttle: 1 }, seconds(0.4));
    expect(r.car.telemetry().wheelSpeed[2] * COUPE.tyreRadiusM).toBeLessThan(25);
    expect(r.car.telemetry().rpm / COUPE.redlineRpm).toBeLessThan(1.05);
    // it lands on its wheels and carries on
    r.tick({}, seconds(2));
    expect(r.car.telemetry().onGround).toBe(true);
    expect(Math.abs(r.car.state().position.y)).toBeLessThan(0.03);
  });
});

// ---------------------------------------------------------------------------------------------
// Collisions
// ---------------------------------------------------------------------------------------------

describe.each([
  ['coupe', COUPE],
  ['built-in hypercar', HYPERCAR_SPEC],
] as const)('impacts (%s)', (_name, spec) => {
  /** Drives into a post `offset` metres right of the car's centre line at `speed` km/h. */
  function crash(speed: number, offset: number, radius: number): { events: ImpactEvent[]; r: Rig; postX: number; approach: number; maxRise: number; maxTilt: number; deepest: number } {
    const r = rig(spec);
    const events: ImpactEvent[] = [];
    r.car.onImpact((e) => events.push(e));
    r.tick({}, seconds(0.5));
    r.until(() => r.speed() >= speed / 3.6, { throttle: 1 }, 60);
    const s0 = r.car.state();
    const postX = s0.position.x + 30 + speed / 4;
    addPost(r.physics, postX, s0.position.z + offset, radius, 6);
    const nose = deriveSetup(spec).front.x + spec.frontOverhangM;
    let approach = 0;
    let hit = false;
    let maxRise = 0;
    let maxTilt = 0;
    let deepest = -Infinity;
    for (let i = 0; i < seconds(6); i++) {
      // hold the speed up to the post; the moment the car slows sharply it has hit, and the driver lifts
      const v = r.speed();
      if (!hit && v < approach - 1) hit = true;
      if (!hit) approach = v;
      r.tick({ throttle: hit ? 0 : Math.max(0, Math.min(1, 0.15 + 0.4 * (speed / 3.6 - v))) });
      const s = r.car.state();
      maxRise = Math.max(maxRise, s.position.y);
      const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
      maxTilt = Math.max(maxTilt, Math.acos(Math.min(1, up.y)));
      if (offset === 0) deepest = Math.max(deepest, s.position.x + nose - (postX - radius));
    }
    r.car.pollImpacts();
    return { events, r, postX, approach, maxRise, maxTilt, deepest };
  }

  it('reports nothing while just driving, braking and cornering', () => {
    const r = rig(spec, { mode: 'track', halfWidth: Infinity });
    const events: ImpactEvent[] = [];
    r.car.onImpact((e) => events.push(e));
    r.tick({}, seconds(1));
    r.tick({ throttle: 1 }, seconds(4));
    r.tick({ throttle: 0.5, steer: 1 }, seconds(2));
    r.tick({ brake: 1, steer: -1 }, seconds(2));
    r.tick({ throttle: 1, handbrake: true, steer: 1 }, seconds(1.5));
    expect(events).toEqual([]);
  });

  it('a hit against a fixed post reports one event with a plausible magnitude, point and direction', () => {
    const { events, r, approach, maxRise, maxTilt, deepest } = crash(50, 0, 0.2);
    expect(events).toHaveLength(1);
    const e = events[0]!;
    // the car stops and bounces back a little: a speed change of 1.0 to 1.25 times the approach speed
    expect(approach * 3.6).toBeGreaterThan(48);
    expect(e.speedChange / approach).toBeGreaterThan(0.95);
    expect(e.speedChange / approach).toBeLessThan(1.25);
    expect(e.impulse).toBeCloseTo(spec.massKg * e.speedChange, 3);
    expect(e.approachSpeed).toBeCloseTo(approach, 0);
    expect(e.speedBefore).toBeCloseTo(approach, 0);
    expect(e.strength01).toBeGreaterThan(0.9);
    // pushed straight back, hit on the nose, by something that does not move
    expect(e.zone).toBe('front');
    expect(e.localNormal.x).toBeLessThan(-0.97);
    expect(Math.hypot(e.normal.x, e.normal.y, e.normal.z)).toBeCloseTo(1, 6);
    expect(e.normal.x).toBeLessThan(-0.97);
    expect(e.deltaV.x).toBeLessThan(-0.9 * approach);
    const nose = deriveSetup(spec).front.x + spec.frontOverhangM;
    expect(e.localPoint.x).toBeGreaterThan(nose - 0.25);
    expect(e.localPoint.x).toBeLessThan(nose + 0.1);
    expect(Math.abs(e.localPoint.z)).toBeLessThan(0.15);
    expect(e.localPoint.y).toBeGreaterThan(0.1);
    expect(e.localPoint.y).toBeLessThan(spec.heightM);
    expect(e.otherFixed).toBe(true);
    expect(e.otherCollider).not.toBeNull();
    // firm: no tunnelling, no launch, and at rest afterwards
    expect(deepest).toBeLessThan(0.03);
    expect(maxRise).toBeLessThan(0.2);
    expect(deg(maxTilt)).toBeLessThan(8);
    expect(Math.abs(r.speed())).toBeLessThan(0.05);
    expect(Math.abs(r.car.state().position.y)).toBeLessThan(0.02);
    expect(r.car.telemetry().wheelsInContact).toBe(4);
  });

  it('scales with speed, and a thin post cannot be driven through even at 200 km/h', () => {
    const slow = crash(20, 0, 0.2);
    expect(slow.events).toHaveLength(1);
    expect(slow.events[0]!.strength01).toBeLessThan(0.6);
    expect(slow.events[0]!.speedChange).toBeGreaterThan(4);
    const fast = crash(200, 0, 0.1);
    expect(fast.events.length).toBeGreaterThanOrEqual(1);
    const first = fast.events[0]!;
    expect(first.zone).toBe('front');
    expect(first.speedChange).toBeGreaterThan(50);
    expect(first.strength01).toBe(1);
    expect(first.impulse).toBeGreaterThan(slow.events[0]!.impulse * 6);
    // whatever follows the main hit (the car settling) is small beside it
    for (const e of fast.events.slice(1)) expect(e.speedChange).toBeLessThan(0.15 * first.speedChange);
    expect(fast.deepest).toBeLessThan(0.05);
    expect(fast.maxRise).toBeLessThan(0.6);
    expect(fast.r.car.state().position.x).toBeLessThan(fast.postX); // it never got past the post
    expect(Number.isFinite(fast.r.car.state().position.x)).toBe(true);
  });

  it('a glancing hit on a front corner deflects the car and names the side', () => {
    const half = spec.widthM / 2;
    const { events, r, approach } = crash(60, half - 0.1, 0.2);
    expect(events.length).toBeGreaterThanOrEqual(1);
    const e = events[0]!;
    expect(e.localPoint.z).toBeGreaterThan(half - 0.45); // on the right-hand side of the nose
    expect(e.localNormal.z).toBeLessThan(-0.2); // pushed to the left…
    expect(e.localNormal.x).toBeLessThan(-0.2); // …and back
    expect(e.speedChange).toBeLessThan(0.95 * approach); // less than a square hit
    expect(e.speedChange).toBeGreaterThan(1);
    // the car was turned aside, not stopped dead and not flipped
    expect(r.car.state().position.z).toBeLessThan(1.4);
    const up = rotate(r.car.state().quaternion, { x: 0, y: 1, z: 0 });
    expect(up.y).toBeGreaterThan(0.98);
  });

  /**
   * Steers the car at about 12 degrees into a long barrier on its right: a box `height` tall whose
   * underside is `bottom` above the road (a kerb, a wall, or a guard-rail beam on its posts).
   */
  function meetBarrier(speed: number, bottom: number, height: number, thickness: number): { r: Rig; events: ImpactEvent[]; wallZ: number; maxRise: number; maxTilt: number; finite: boolean } {
    const r = rig(spec, { halfWidth: Infinity, mode: 'sport' });
    const events: ImpactEvent[] = [];
    r.car.onImpact((e) => events.push(e));
    r.tick({}, seconds(0.5));
    r.until(() => r.speed() >= speed / 3.6, { throttle: 1 }, 40);
    const s0 = r.car.state();
    const wallZ = s0.position.z + 6;
    r.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(600, height / 2, thickness / 2)
        .setTranslation(s0.position.x + 500, bottom + height / 2, wallZ + thickness / 2)
        .setFriction(0.5)
        .setRestitution(0.1),
    );
    let maxRise = 0;
    let maxTilt = 0;
    let finite = true;
    for (let i = 0; i < seconds(6); i++) {
      // hold the speed, turn in for half a second, then let go of the wheel
      const pedal = Math.max(0, Math.min(1, 0.15 + 0.4 * (speed / 3.6 - r.speed())));
      r.tick({ throttle: pedal, steer: i < seconds(0.5) ? -0.6 : 0 });
      const s = r.car.state();
      finite = finite && Number.isFinite(s.position.x + s.position.y + s.position.z + s.speedMps);
      maxRise = Math.max(maxRise, s.position.y);
      const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
      maxTilt = Math.max(maxTilt, Math.acos(Math.min(1, up.y)));
    }
    r.car.pollImpacts();
    return { r, events, wallZ, maxRise, maxTilt, finite };
  }

  it('scrapes along a wall or a guard rail it meets at a shallow angle: turned aside, not launched or spun', () => {
    for (const [bottom, height, thickness] of [[0, 1, 0.5], [0.45, 0.3, 0.1]] as const) {
      for (const speed of [50, 100]) {
        const { r, events, wallZ, maxRise, maxTilt, finite } = meetBarrier(speed, bottom, height, thickness);
        const label = `${height} m barrier at ${speed} km/h`;
        expect(finite, label).toBe(true);
        expect(events.length, label).toBeGreaterThanOrEqual(1);
        const first = events[0]!;
        expect(first.localNormal.z, label).toBeLessThan(-0.5); // pushed to the left, away from the barrier
        expect(first.pan, label).toBeGreaterThan(0.3); // heard on the right
        expect(first.speedChange, label).toBeLessThan(0.5 * (speed / 3.6)); // a glancing blow, not a dead stop
        // it stays on its side of the barrier, on its wheels, and ends up running along it
        const s = r.car.state();
        expect(s.position.z, label).toBeLessThan(wallZ - 0.5 * spec.widthM + 0.06);
        expect(maxRise, label).toBeLessThan(0.1);
        expect(deg(maxTilt), label).toBeLessThan(6);
        expect(Math.abs(deg(r.heading())), label).toBeLessThan(12);
        expect(Math.abs(r.car.telemetry().yawRate), label).toBeLessThan(0.3);
        expect(r.car.telemetry().wheelsInContact, label).toBe(4);
        expect(r.speed() * 3.6, label).toBeGreaterThan(0.5 * speed);
      }
    }
  });

  it('rides over a kerb without being thrown, and reports no crash', () => {
    for (const speed of [40, 90]) {
      const { r, events, wallZ, maxRise, maxTilt, finite } = meetBarrier(speed, 0, 0.12, 0.3);
      expect(finite).toBe(true);
      expect(r.car.state().position.z).toBeGreaterThan(wallZ + 1); // it went over
      expect(maxRise).toBeLessThan(0.15);
      expect(deg(maxTilt)).toBeLessThan(8);
      for (const e of events) expect(e.strength01).toBeLessThan(0.2);
      expect(r.car.telemetry().wheelsInContact).toBe(4);
      const up = rotate(r.car.state().quaternion, { x: 0, y: 1, z: 0 });
      expect(up.y).toBeGreaterThan(0.99);
    }
  });

  it('lets a listener unsubscribe, and survives one that throws', () => {
    const r = rig(spec);
    const seen: number[] = [];
    const stop = r.car.onImpact(() => seen.push(1));
    r.car.onImpact(() => {
      throw new Error('listener bug');
    });
    r.car.onImpact(() => seen.push(2));
    const quiet = console.error;
    console.error = () => undefined;
    try {
      r.tick({}, seconds(0.5));
      r.until(() => r.speed() >= 8, { throttle: 0.6 }, 20);
      addPost(r.physics, r.car.state().position.x + 12, r.car.state().position.z, 0.2, 6);
      r.until(() => seen.length > 0, { throttle: 0.1 }, 6);
      r.tick({}, seconds(1.5));
      expect(seen).toEqual([1, 2]);
      stop();
      r.tick({ brake: 1 }, seconds(3)); // back away
      r.tick({ throttle: 1 }, seconds(4)); // and hit it again
      expect(seen.filter((x) => x === 1)).toHaveLength(1);
      expect(seen.filter((x) => x === 2).length).toBeGreaterThanOrEqual(2);
    } finally {
      console.error = quiet;
    }
  });
});
