/**
 * The car's public handle (`createCar` in src/car/index.ts): what src/main.ts wires to the input
 * actions, the HUD, the sound engine and the damage model. The physics behind it is covered in
 * car.vehicle.test.ts; this file checks the surface and its contracts with the other domains.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { Scene } from 'three/webgpu';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { type Action, type Controls, NEUTRAL_CONTROLS, PHYSICS_DT, type PhysicsContext } from '../../src/app/types';
import type { AudioFrame } from '../../src/audio/types';
import { createAutopilot, createCar, HYPERCAR_SPEC, type ImpactEvent, type StradaCar } from '../../src/car';
import type { HudDriveState } from '../../src/hud/types';
import { addPost, createFlatPhysics, createStraightRoad } from '../../dev/car/fixtures';
import { readCoupeSpec } from '../../dev/car/node';

// These tests simulate minutes of driving. They take seconds on a quiet machine, but far longer when
// it is busy with other work, so no test here sets a tighter limit of its own.
vi.setConfig({ testTimeout: 600_000 });

beforeAll(async () => {
  await RAPIER.init();
});

const COUPE = readCoupeSpec();
const seconds = (s: number): number => Math.round(s / PHYSICS_DT);

interface Bench {
  physics: PhysicsContext;
  car: StradaCar;
  drive(controls: Partial<Controls>, steps: number): void;
}

async function bench(spec?: typeof COUPE, halfWidth = 20000): Promise<Bench> {
  const physics = createFlatPhysics(RAPIER, 30000);
  const road = createStraightRoad(58000, halfWidth);
  const car = await createCar({ scene: new Scene(), physics, road, spawnDistance: 50, proxyModel: true, spec });
  return {
    physics,
    car,
    drive(controls, steps): void {
      const c = { ...NEUTRAL_CONTROLS, ...controls };
      for (let i = 0; i < steps; i++) {
        car.step(c, PHYSICS_DT);
        physics.step();
      }
      car.syncVisual(1);
    },
  };
}

describe('createCar', () => {
  it('builds the built-in hypercar when no spec is passed, exactly as before', async () => {
    const { car, drive } = await bench();
    expect(car.spec).toBe(HYPERCAR_SPEC);
    expect(car.setup.mass).toBe(HYPERCAR_SPEC.massKg);
    expect(car.driveMode).toBe('Comfort');
    drive({}, seconds(1));
    expect(car.telemetry().gearCount).toBe(HYPERCAR_SPEC.gearRatios.length);
    expect(car.telemetry().redlineRpm).toBe(HYPERCAR_SPEC.redlineRpm);
    car.dispose();
  });

  it('takes every physical quantity from the spec it is given', async () => {
    const { car, drive, physics } = await bench(COUPE);
    expect(car.spec).toBe(COUPE);
    drive({}, seconds(1));
    const t = car.telemetry();
    expect(t.gearCount).toBe(COUPE.gearRatios.length);
    expect(t.idleRpm).toBe(COUPE.idleRpm);
    expect(t.redlineRpm).toBe(COUPE.redlineRpm);
    expect(car.setup.mass).toBe(COUPE.massKg);
    expect(car.setup.wheelbase).toBeCloseTo(COUPE.wheelbaseM, 6);
    expect(car.setup.tyreRadius).toBeCloseTo(COUPE.tyreRadiusM, 6);
    // the rigid body weighs what the spec says, and its wheels stand where the spec puts them
    const body = physics.world.bodies.getAll().find((b) => b.isDynamic());
    expect(body?.mass()).toBeCloseTo(COUPE.massKg, 3);
    const fl = car.model.getObjectByName('wheel_FL')!;
    expect(fl.position.x).toBeCloseTo(COUPE.wheelCentres.FL[0], 3);
    expect(fl.position.z).toBeCloseTo(COUPE.wheelCentres.FL[2], 3);
    expect(Math.abs(fl.position.y - COUPE.tyreRadiusM)).toBeLessThan(0.03);
    car.dispose();
  });

  it('starts in the drive mode it is asked for', async () => {
    const physics = createFlatPhysics(RAPIER);
    const car = await createCar({ scene: new Scene(), physics, road: createStraightRoad(), spawnDistance: 30, proxyModel: true, driveMode: 'track' });
    expect(car.driveMode).toBe('Track');
    car.dispose();
  });
});

describe('input actions', () => {
  it('handles its own actions and leaves the others to the app', async () => {
    const { car } = await bench(COUPE);
    expect(car.handleAction('cycleDriveMode')).toBe('Sport mode');
    expect(car.driveMode).toBe('Sport');
    expect(car.handleAction('cycleDriveMode')).toBe('Track mode');
    expect(car.handleAction('cycleDriveMode')).toBe('Comfort mode');
    expect(car.driveMode).toBe('Comfort');
    // headlights: the state lives in the model's materials, which light the lamps
    const lit = car.headlights;
    expect(car.materials.headlights).toBe(lit);
    expect(car.handleAction('toggleHeadlights')).toBe(lit ? 'Headlights off' : 'Headlights on');
    expect(car.headlights).toBe(!lit);
    expect(car.materials.headlights).toBe(!lit);
    expect(car.handleAction('toggleHeadlights')).toBe(lit ? 'Headlights on' : 'Headlights off');
    expect(car.toggleHeadlights()).toBe(!lit);
    expect(car.setHeadlights(true)).toBe(true);
    expect(car.setHeadlights(false)).toBe(false);
    expect(car.headlights).toBe(false);
    for (const other of ['cycleCamera', 'toggleAutopilot', 'cycleQuality', 'toggleHud', 'resetCar'] as Action[]) {
      expect(car.handleAction(other), other).toBeNull();
    }
    expect(car.driveMode).toBe('Comfort');
    car.dispose();
  });

  it("'shiftUp' and 'shiftDown' change gear by hand, and the automatic takes over again by itself", async () => {
    const { car, drive } = await bench(COUPE);
    drive({}, seconds(1));
    drive({ throttle: 0.45 }, seconds(6));
    const cruising = car.telemetry().gear;
    expect(cruising).toBeGreaterThan(2);
    expect(car.telemetry().manualShift).toBe(false);
    expect(car.handleAction('shiftDown')).toBe('');
    drive({ throttle: 0.2 }, seconds(1));
    expect(car.telemetry().gear).toBe(cruising - 1);
    expect(car.telemetry().manualShift).toBe(true);
    expect(car.handleAction('shiftUp')).toBe('');
    drive({ throttle: 0.2 }, seconds(1));
    expect(car.telemetry().gear).toBe(cruising);
    // a request the gearbox cannot honour is refused: first gear at this speed would over-rev
    for (let i = 0; i < 8; i++) car.shiftDown();
    drive({ throttle: 0.2 }, seconds(1.5));
    const lowest = car.telemetry().gear;
    expect(car.telemetry().rpm).toBeLessThan(COUPE.redlineRpm);
    expect(car.shiftDown()).toBe(false);
    expect(car.telemetry().gear).toBe(lowest);
    // left alone, the gearbox goes back to choosing for itself
    drive({ throttle: 0.2 }, seconds(12));
    expect(car.telemetry().manualShift).toBe(false);
    expect(car.telemetry().gear).toBeGreaterThan(lowest);
    car.dispose();
  });
});

describe('telemetry for the HUD and the sound engine', () => {
  it('hudDrive() supplies the driving fields of HudDriveState', async () => {
    const { car, drive } = await bench(COUPE);
    drive({}, seconds(1));
    drive({ throttle: 1, steer: 0.3 }, seconds(3));
    const drive01 = car.hudDrive();
    // compiles only while the car's fields fit the HUD's contract
    const state: HudDriveState = { ...drive01, autopilot: false, damage01: 0, routeDistance: 0 };
    const visual = car.visualState();
    expect(state.position).toBe(visual.position);
    expect(state.speedMps).toBe(visual.speedMps);
    expect(state.speedMps).toBeGreaterThan(8);
    expect(state.gear).toBe(car.telemetry().gear);
    expect(state.mode).toBe('Comfort');
    expect(state.abs).toBe(false);
    expect(state.rpm01).toBeGreaterThan(0.1);
    expect(state.rpm01).toBeLessThanOrEqual(1);
    // heading is atan2(forward.z, forward.x): the car turned left of +X, towards -Z
    expect(state.headingRad).toBeLessThan(-0.05);
    expect(state.headingRad).toBeGreaterThan(-Math.PI / 2);
    // the anti-lock light follows a hard stop, and reverse reads -1
    drive({ throttle: 1 }, seconds(4));
    expect(car.materials.brakeLevel.value).toBe(0);
    let abs = false;
    for (let i = 0; i < seconds(1.2); i++) {
      drive({ brake: 1 }, 1);
      abs = abs || car.hudDrive().abs;
    }
    expect(abs).toBe(true);
    expect(car.materials.brakeLevel.value).toBeGreaterThan(0.5); // the brake lamps follow the pedal
    drive({ brake: 1 }, seconds(6));
    expect(car.hudDrive().gear).toBe(-1);
    expect(car.hudDrive().speedMps).toBeLessThan(-0.5);
    // refilling a kept HudDriveState allocates nothing new (this, too, must compile against the HUD)
    const kept: HudDriveState = { position: { x: 0, y: 0, z: 0 }, headingRad: 0, speedMps: 0, gear: 'D', rpm01: 0, mode: '', abs: false, autopilot: true, damage01: 0.25, routeDistance: 12 };
    const filled: HudDriveState = car.hudDrive(kept);
    expect(filled).toBe(kept);
    expect(kept.mode).toBe('Comfort');
    expect(kept.gear).toBe(-1);
    expect(kept.autopilot).toBe(true); // the app's fields are left alone
    expect(kept.damage01).toBe(0.25);
    expect(kept.routeDistance).toBe(12);
    car.dispose();
  });

  it('audioFrame() fills the sound engine frame: revs from idle to redline, pedal, slip, surface', async () => {
    const { car, drive } = await bench(COUPE);
    const frame: AudioFrame = { rpm01: 0, throttle: 0, speedMps: 0, slip01: 0, gear: 0, onGround: true, cameraMode: 'tpv', surface: 'asphalt' };
    drive({}, seconds(1.5));
    const same: AudioFrame = car.audioFrame(frame); // what audio.update() is handed
    expect(same).toBe(frame);
    expect(frame.cameraMode).toBe('tpv'); // the app's field is left alone
    expect(frame.rpm01).toBeLessThan(0.03); // idling
    expect(frame.throttle).toBe(0);
    expect(frame.onGround).toBe(true);
    expect(frame.surface).toBe('asphalt');
    expect(frame.limiter).toBe(false);
    expect(frame.gear).toBe(1);
    expect(frame.slip01).toBeLessThan(0.2);
    let peak = 0;
    for (let i = 0; i < seconds(3); i++) {
      drive({ throttle: 1 }, 1);
      car.audioFrame(frame);
      peak = Math.max(peak, frame.rpm01);
      expect(frame.rpm01).toBeGreaterThanOrEqual(0);
      expect(frame.rpm01).toBeLessThanOrEqual(1);
      expect(frame.slip01).toBeGreaterThanOrEqual(0);
      expect(frame.slip01).toBeLessThanOrEqual(1);
    }
    expect(peak).toBeGreaterThan(0.85); // it revs out before each upshift
    expect(frame.throttle).toBeGreaterThan(0.9);
    expect(frame.speedMps).toBeGreaterThan(15);
    car.dispose();
  });

  it('reports leaf litter under the wheels once the car is off the paved road', async () => {
    const { car, drive } = await bench(COUPE, 3.2);
    drive({}, seconds(1));
    expect(car.audioFrame().surface).toBe('asphalt');
    // steer off to the right at a gentle pace until all four wheels are past the edge
    drive({ throttle: 0.3 }, seconds(3));
    drive({ throttle: 0.2, steer: -0.5 }, seconds(1.6));
    drive({ throttle: 0.2, steer: 0.5 }, seconds(1.2));
    drive({ throttle: 0.2 }, seconds(1));
    expect(car.state().position.z).toBeGreaterThan(4.5);
    expect(car.audioFrame().surface).toBe('leaves');
    expect(car.telemetry().wheelSurface).toEqual(['leaves', 'leaves', 'leaves', 'leaves']);
    car.dispose();
  });
});

describe('impacts and the autopilot through the handle', () => {
  it('onImpact() reports one crash with a strength and a side for the sound engine, and can be unsubscribed', async () => {
    const { car, drive, physics } = await bench(COUPE);
    const hits: ImpactEvent[] = [];
    const off = car.onImpact((hit) => hits.push(hit));
    drive({}, seconds(1));
    const start = car.state().position;
    // a post in front of the right-hand headlight; the driver lifts off once it has been hit (held
    // on the throttle the car would drive into it a second time a second later, a second hit)
    addPost(physics, start.x + 45, start.z + 0.6, 0.2, 6);
    for (let i = 0; i < seconds(6); i++) drive({ throttle: hits.length > 0 ? 0 : 0.7 }, 1);
    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    expect(hit.strength01).toBeGreaterThan(0.2);
    expect(hit.strength01).toBeLessThanOrEqual(1);
    expect(hit.pan).toBeGreaterThan(0.2); // on the right
    expect(hit.zone).toBe('front');
    expect(hit.speedChange).toBeGreaterThan(2);
    expect(hit.otherFixed).toBe(true);
    // resetting the car is not a crash, and an unsubscribed listener hears nothing more
    car.resetTo(300);
    drive({}, seconds(1));
    expect(hits).toHaveLength(1);
    off();
    const again = car.state().position;
    addPost(physics, again.x + 40, again.z, 0.2, 6);
    drive({ throttle: 0.7 }, seconds(6));
    expect(hits).toHaveLength(1);
    car.dispose();
  });

  it('createAutopilot(road) drives the car made on that road without being handed it', async () => {
    const physics = createFlatPhysics(RAPIER, 30000);
    const road = createStraightRoad(58000, 3.2);
    const car = await createCar({ scene: new Scene(), physics, road, spawnDistance: 50, proxyModel: true, spec: COUPE });
    const autopilot = createAutopilot(road);
    autopilot.engaged = true; // accepted at once: the car stands on its wheels at the spawn point
    expect(autopilot.engaged).toBe(true);
    for (let i = 0; i < seconds(20); i++) {
      car.step(autopilot.compute(car.state()), PHYSICS_DT);
      physics.step();
    }
    const t = autopilot.telemetry();
    expect(Math.abs(t.laneError)).toBeLessThan(0.15);
    expect(car.state().speedMps * 3.6).toBeGreaterThan(55);
    expect(car.state().speedMps * 3.6).toBeLessThan(75);
    car.dispose();
  });
});
