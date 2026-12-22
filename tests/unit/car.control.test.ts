/**
 * The player steers, contact never spins the car, low obstacles never launch it, and the
 * player's steering settings are felt (work/round2/notes.md, 2026-12-22 21:20).
 *
 * Rigs sit near the world origin, where Rapier's 32-bit positions resolve sideways motion finely.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { type Controls, NEUTRAL_CONTROLS, PHYSICS_DT, type PhysicsContext } from '../../src/app/types';
import type { ImpactEvent } from '../../src/car/impact';
import { rotate } from '../../src/car/math';
import type { DriveModeId } from '../../src/car/modes';
import { type CarSpec, HYPERCAR_SPEC } from '../../src/car/spec';
import { sensitivityLockScale } from '../../src/car/steering';
import { createVehicle, type Vehicle } from '../../src/car/vehicle';
import { DEFAULT_INPUT_TUNING, type SteeringSettings, steeringRamp } from '../../src/input';
import { keyboardSteer } from '../../src/input/filters';
import { createFlatPhysics, createStraightRoad } from '../../dev/car/fixtures';
import { readCoupeSpec, readM4Spec } from '../../dev/car/node';

vi.setConfig({ testTimeout: 600_000 });

beforeAll(async () => {
  await RAPIER.init();
});

const M4 = readM4Spec();
const COUPE = readCoupeSpec();
const CARS = [
  ['M4', M4],
  ['coupe', COUPE],
  ['built-in hypercar', HYPERCAR_SPEC],
] as const;
const deg = (rad: number): number => (rad * 180) / Math.PI;
const seconds = (s: number): number => Math.round(s / PHYSICS_DT);
const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));

interface Rig {
  physics: PhysicsContext;
  car: Vehicle;
  tick(c?: Partial<Controls>): void;
  speed(): number;
  /** heading in rad, positive = turned left of +X */
  heading(): number;
  /** a gentle pedal that holds `kmh` */
  hold(kmh: number): number;
}

/** A car on a wide flat sheet of asphalt, driving along +X from near the origin. */
function rig(spec: CarSpec, mode: DriveModeId = 'comfort'): Rig {
  const physics = createFlatPhysics(RAPIER, 3000);
  const road = createStraightRoad(5000, 300, 0, 0);
  const car = createVehicle(physics, road, 20, { spec, mode });
  const p = car.body.translation();
  car.body.setTranslation({ x: -2400, y: p.y, z: 0 }, true);
  const r: Rig = {
    physics,
    car,
    tick(c: Partial<Controls> = {}): void {
      car.step({ ...NEUTRAL_CONTROLS, ...c }, PHYSICS_DT);
      physics.step();
    },
    speed: () => car.state().speedMps,
    heading(): number {
      const f = rotate(car.state().quaternion, { x: 1, y: 0, z: 0 });
      return Math.atan2(-f.z, f.x);
    },
    hold: (kmh) => Math.max(0, Math.min(1, 0.2 + 0.5 * (kmh / 3.6 - car.state().speedMps))),
  };
  for (let i = 0; i < seconds(0.5); i++) r.tick();
  return r;
}

function upTo(r: Rig, kmh: number): void {
  for (let i = 0; i < seconds(40) && r.speed() < kmh / 3.6; i++) r.tick({ throttle: 1 });
  for (let i = 0; i < seconds(1); i++) r.tick({ throttle: r.hold(kmh) });
}

const touching = (r: Rig): boolean => {
  let hit = false;
  for (let c = 0; c < r.car.body.numColliders() && !hit; c++) {
    r.physics.world.contactPairsWith(r.car.body.collider(c), (other) => {
      if (other.shape.type !== RAPIER.ShapeType.TriMesh) {
        r.physics.world.contactPair(r.car.body.collider(c), other, (m) => {
          if (m.numContacts() > 0) hit = true;
        });
      }
    });
  }
  return hit;
};

// ---------------------------------------------------------------------------------------------
// The player steers: nothing else turns the wheels
// ---------------------------------------------------------------------------------------------

describe.each(CARS)('the player steers (%s)', (_name, spec) => {
  it('with no steering input the road wheels stay straight, through a slide and a hit', () => {
    for (const mode of ['comfort', 'sport', 'track'] as DriveModeId[]) {
      const r = rig(spec, mode);
      upTo(r, 90);
      // provoke a slide: full lock for a second, then hands off while the car is still sliding
      for (let i = 0; i < seconds(1); i++) r.tick({ throttle: 0.6, steer: 1 });
      let maxSlipHandsOff = 0;
      let moved = 0;
      let last = Math.abs(r.car.telemetry().steerAngle);
      for (let i = 0; i < seconds(3); i++) {
        r.tick({ throttle: 0.3 });
        const t = r.car.telemetry();
        // the wheel only ever winds back toward centre (the rack, then the steering's weight), is
        // there within a second and stays there: nothing turns it while the car slides
        expect(Math.abs(t.steerAngle), mode).toBeLessThanOrEqual(last + 1e-12);
        last = Math.abs(t.steerAngle);
        if (i >= seconds(1)) moved = Math.max(moved, Math.abs(t.steerAngle));
        expect(t.steerAssist, mode).toBe(0);
        const s = r.car.state();
        const right = rotate(s.quaternion, { x: 0, y: 0, z: 1 });
        const vr = s.linearVelocity.x * right.x + s.linearVelocity.z * right.z;
        maxSlipHandsOff = Math.max(maxSlipHandsOff, Math.abs(Math.atan2(vr, Math.max(1, Math.abs(s.speedMps)))));
      }
      expect(moved, mode).toBe(0);
      // the slide was real: past the assist's dead band, so an assist would have had something to do
      expect(deg(maxSlipHandsOff), mode).toBeGreaterThan(2);

      // a glancing hit on a wall, no hands: the wheels never move
      const w = rig(spec, mode);
      upTo(w, 80);
      const z = w.car.state().position.z;
      const x = w.car.state().position.x;
      const a = (10 * Math.PI) / 180;
      w.physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(300, 0.5, 0.25).setTranslation(x + 20 + 300 * Math.cos(a), 0.5, z + 1.6 - 300 * Math.sin(a) + 0.25).setRotation({ x: 0, y: Math.sin(a / 2), z: 0, w: Math.cos(a / 2) }).setFriction(0.6),
      );
      let hit = false;
      for (let i = 0; i < seconds(5); i++) {
        w.tick({ throttle: hit ? 0 : w.hold(80) });
        hit = hit || touching(w);
        expect(w.car.telemetry().steerAngle, mode).toBe(0);
      }
      expect(hit, mode).toBe(true);
    }
  });

  it('turns the wheels into a slide only when the player switches the assist on', () => {
    const r = rig(spec, 'comfort');
    r.car.setSteering({ assist: true });
    expect(r.car.steering.assist).toBe(true);
    upTo(r, 90);
    for (let i = 0; i < seconds(1); i++) r.tick({ throttle: 0.6, steer: 1 });
    let assisted = 0;
    for (let i = 0; i < seconds(2); i++) {
      r.tick({ throttle: 0.3 });
      assisted = Math.max(assisted, Math.abs(r.car.telemetry().steerAssist));
    }
    expect(assisted).toBeGreaterThan(0);
    // and back off again: the wheels follow the player only
    r.car.setSteering({ assist: false });
    for (let i = 0; i < seconds(0.6); i++) r.tick({ throttle: 0.3, steer: 1 });
    for (let i = 0; i < seconds(2); i++) {
      r.tick({ throttle: 0.3 });
      if (i >= seconds(1)) expect(r.car.telemetry().steerAngle).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// The steering settings
// ---------------------------------------------------------------------------------------------

/** Heading change (rad) 3 s after a key tap of `tapSeconds` at 80 km/h, through the input's own ramp. */
function tap(spec: CarSpec, settings: SteeringSettings, tapSeconds: number, mode: DriveModeId = 'comfort'): { heading: number; peakAngle: number } {
  const r = rig(spec, mode);
  r.car.setSteering(settings);
  upTo(r, 80);
  const rates = steeringRamp(DEFAULT_INPUT_TUNING.keyboardSteer, settings);
  const h0 = r.heading();
  let steer = 0;
  let peakAngle = 0;
  for (let i = 0; i < seconds(3); i++) {
    steer = keyboardSteer(steer, i * PHYSICS_DT < tapSeconds ? 1 : 0, PHYSICS_DT, rates);
    r.tick({ throttle: r.hold(80), steer });
    peakAngle = Math.max(peakAngle, r.car.telemetry().steerAngle);
  }
  return { heading: wrap(r.heading() - h0), peakAngle };
}

describe('steering settings', () => {
  it('a 150 ms tap at 80 km/h turns the car noticeably more at sensitivity 10 than at 5, and at 5 than at 1', () => {
    for (const mode of ['comfort', 'sport'] as DriveModeId[]) {
      const one = tap(M4, { sensitivity: 1, returnSpeed: 5, assist: false }, 0.15, mode);
      const five = tap(M4, { sensitivity: 5, returnSpeed: 5, assist: false }, 0.15, mode);
      const ten = tap(M4, { sensitivity: 10, returnSpeed: 5, assist: false }, 0.15, mode);
      // all turn left, by a measured nudge rather than a swerve
      expect(one.heading, mode).toBeGreaterThan(0);
      expect(deg(ten.heading), mode).toBeLessThan(25);
      expect(five.heading / one.heading, mode).toBeGreaterThan(2);
      expect(ten.heading / five.heading, mode).toBeGreaterThan(1.5);
      expect(ten.peakAngle, mode).toBeGreaterThan(five.peakAngle);
      expect(five.peakAngle, mode).toBeGreaterThan(one.peakAngle);
    }
  });

  it('sensitivity sets how far full lock goes at speed; the defaults are 5, 5 and assist off', () => {
    expect(sensitivityLockScale(1)).toBeCloseTo(0.8, 6);
    expect(sensitivityLockScale(5)).toBeCloseTo(1, 6);
    expect(sensitivityLockScale(10)).toBeCloseTo(1.25, 6);
    const r = rig(M4);
    expect(r.car.steering).toEqual({ sensitivity: 5, returnSpeed: 5, assist: false });
    upTo(r, 100);
    r.tick({ throttle: r.hold(100) });
    const lock5 = r.car.telemetry().steerLock;
    r.car.setSteering({ sensitivity: 10 });
    r.tick({ throttle: r.hold(100) });
    const lock10 = r.car.telemetry().steerLock;
    r.car.setSteering({ sensitivity: 1 });
    r.tick({ throttle: r.hold(100) });
    const lock1 = r.car.telemetry().steerLock;
    expect(lock10 / lock5).toBeGreaterThan(1.15);
    expect(lock1 / lock5).toBeLessThan(0.87);
    // normalised: out of range, fractional and missing fields
    expect(r.car.setSteering({ sensitivity: 42, returnSpeed: 0.2 })).toEqual({ sensitivity: 10, returnSpeed: 1, assist: false });
    expect(r.car.setSteering({ sensitivity: Number.NaN, assist: true })).toEqual({ sensitivity: 10, returnSpeed: 1, assist: true });
    // kept across a reset and a change of drive mode
    r.car.resetTo(40);
    r.car.cycleDriveMode();
    expect(r.car.steering).toEqual({ sensitivity: 10, returnSpeed: 1, assist: true });
  });

  it('full lock held at 140 km/h, at the most sensitive setting and on a wet grip, does not spin the car', () => {
    for (const [label, spec] of [['road', M4], ['wet', { ...M4, physics: { ...(M4.physics ?? {}), tyreGrip: (M4.physics?.tyreGrip ?? 1.2) * 0.8 } }]] as const) {
      for (const mode of ['comfort', 'sport'] as DriveModeId[]) {
        const settings: SteeringSettings = { sensitivity: 10, returnSpeed: 5, assist: false };
        const r = rig(spec, mode);
        r.car.setSteering(settings);
        upTo(r, 140);
        const rates = steeringRamp(DEFAULT_INPUT_TUNING.keyboardSteer, settings);
        let steer = 0;
        let maxSlip = 0;
        for (let i = 0; i < seconds(2.5); i++) {
          steer = keyboardSteer(steer, i * PHYSICS_DT < 1.5 ? 1 : 0, PHYSICS_DT, rates);
          r.tick({ throttle: r.hold(140), steer });
          const s = r.car.state();
          const right = rotate(s.quaternion, { x: 0, y: 0, z: 1 });
          const vr = s.linearVelocity.x * right.x + s.linearVelocity.z * right.z;
          maxSlip = Math.max(maxSlip, Math.abs(Math.atan2(vr, Math.max(1, Math.abs(s.speedMps)))));
        }
        expect(deg(maxSlip), `${label} ${mode}`).toBeLessThan(12);
        expect(r.speed() * 3.6, `${label} ${mode}`).toBeGreaterThan(90);
      }
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Contact never spins the car
// ---------------------------------------------------------------------------------------------

/**
 * A rock face beside the road, met at `angleDeg` while driving straight on at `kmh` with no hands:
 * 4.2 m boxes, every third one standing `step` m further out toward the road (as the lake's do).
 */
function rockFace(spec: CarSpec, kmh: number, angleDeg: number, step: number): { yawMax: number; headingVsWall: number; minSpeed: number; vTouch: number; touched: boolean; spun: boolean; events: ImpactEvent[] } {
  const r = rig(spec, 'comfort');
  const events: ImpactEvent[] = [];
  r.car.onImpact((e) => events.push(e));
  upTo(r, kmh);
  const s0 = r.car.state();
  const a = (angleDeg * Math.PI) / 180;
  // the face's line: 2.6 m to the right of the car's path 15 m ahead, closing in at `angle`
  const dx = Math.cos(a), dz = -Math.sin(a);
  const nx = Math.sin(a), nz = Math.cos(a); // away from the road
  const x0 = s0.position.x + 15 - 40 * dx, z0 = s0.position.z + 2.6 + spec.widthM / 2 - 40 * dz;
  for (let k = 0; k < 40; k++) {
    const out = k % 3 === 2 ? -step : 0;
    const cx = x0 + dx * (k * 4.15 + 2.1) + nx * (0.9 + out), cz = z0 + dz * (k * 4.15 + 2.1) + nz * (0.9 + out);
    r.physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(2.1, 1.5, 0.9).setTranslation(cx, 1.5, cz).setRotation({ x: 0, y: Math.sin(a / 2), z: 0, w: Math.cos(a / 2) }).setFriction(0.7).setRestitution(0.05),
    );
  }
  let touchedAt = -1;
  let yawMax = 0;
  let minSpeed = Infinity;
  let vTouch = 0;
  let spun = false;
  for (let i = 0; i < seconds(10); i++) {
    r.tick({ throttle: touchedAt >= 0 ? 0 : r.hold(kmh) });
    if (touchedAt < 0) {
      if (touching(r)) {
        touchedAt = i;
        vTouch = r.speed();
      }
      continue;
    }
    yawMax = Math.max(yawMax, Math.abs(r.car.telemetry().yawRate));
    const s = r.car.state();
    minSpeed = Math.min(minSpeed, Math.hypot(s.linearVelocity.x, s.linearVelocity.z));
    if (Math.abs(r.heading()) > Math.PI / 2) spun = true;
    if (i - touchedAt >= seconds(3)) break;
  }
  r.car.pollImpacts();
  // the face runs at +a (it closes in from the right as the car drives along +X)
  return { yawMax, headingVsWall: wrap(r.heading() - a), minSpeed, vTouch, touched: touchedAt >= 0, spun, events };
}

describe.each(CARS)('contact never spins the car (%s)', (_name, spec) => {
  it('a brush against a stepped rock face at 60 to 110 km/h turns it aside and keeps some speed', () => {
    for (const kmh of [60, 90, 110]) {
      for (const angle of [6, 12]) {
        const label = `${kmh} km/h at ${angle}°`;
        const h = rockFace(spec, kmh, angle, 0.1);
        expect(h.touched, label).toBe(true);
        expect(h.spun, label).toBe(false);
        // the contact itself never sets the car rotating faster than its tyres could follow
        expect(h.yawMax, label).toBeLessThan(1.6);
        // three seconds later it runs along the face or is turned a little away from it, never round:
        // the lead's "about 15°" (measured up to 16.7° away, the coupe at 110 km/h bouncing off a step)
        expect(Math.abs(deg(h.headingVsWall)), label).toBeLessThan(20);
        expect(h.minSpeed, label).toBeGreaterThan(0.25 * h.vTouch);
      }
    }
  });

  it('a head-on hit stops the car without a spin', () => {
    for (const kmh of [30, 60]) {
      const r = rig(spec, 'comfort');
      upTo(r, kmh);
      const s0 = r.car.state();
      // a wall square across the road, its middle a little off the car's centre line
      r.physics.world.createCollider(RAPIER.ColliderDesc.cuboid(0.5, 1, 6).setTranslation(s0.position.x + 25, 1, s0.position.z + 0.4).setFriction(0.7));
      const h0 = r.heading();
      let yawMax = 0;
      let hit = false;
      for (let i = 0; i < seconds(5); i++) {
        r.tick({ throttle: hit ? 0 : r.hold(kmh) });
        hit = hit || touching(r);
        if (hit) yawMax = Math.max(yawMax, Math.abs(r.car.telemetry().yawRate));
      }
      expect(hit, `${kmh}`).toBe(true);
      expect(Math.abs(r.speed()), `${kmh}`).toBeLessThan(1);
      // no spin: a wall square across the road stops the car and leaves it pointing about where it
      // was. (Not exactly: the contact solver shares a flat face's hit unevenly between its points,
      // so the car bounces back turned by up to about 17° after 60 km/h; measured 2026-12-22.)
      expect(yawMax, `${kmh}`).toBeLessThan(1.1);
      expect(Math.abs(deg(wrap(r.heading() - h0))), `${kmh}`).toBeLessThan(20);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Low obstacles never launch it (the drivetrain review's test)
// ---------------------------------------------------------------------------------------------

describe.each(CARS)('low obstacles (%s)', (_name, spec) => {
  it('stones and logs 0.10 to 0.35 m tall, hit at 50, 80 and 110 km/h: no launch, no flip', () => {
    for (const shape of ['cylinder', 'box'] as const) {
      for (const top of [0.1, 0.18, 0.22, 0.26, 0.3, 0.35]) {
        for (const kmh of [50, 80, 110]) {
          const r = rig(spec, 'comfort');
          upTo(r, kmh);
          const s0 = r.car.state();
          const x = s0.position.x + 25 + kmh / 4;
          const desc = shape === 'cylinder' ? RAPIER.ColliderDesc.cylinder(top / 2, 0.35) : RAPIER.ColliderDesc.cuboid(0.15, top / 2, 2.5);
          r.physics.world.createCollider(desc.setTranslation(x, top / 2, s0.position.z + 0.3).setFriction(0.8).setRestitution(0.05));
          let rise = 0;
          let tilt = 0;
          let finite = true;
          for (let i = 0; i < seconds(5); i++) {
            r.tick({ throttle: r.hold(kmh) });
            const s = r.car.state();
            finite = finite && Number.isFinite(s.position.x + s.position.y + s.position.z);
            rise = Math.max(rise, s.position.y);
            const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
            tilt = Math.max(tilt, Math.acos(Math.max(-1, Math.min(1, up.y))));
          }
          const label = `${shape} ${top} m at ${kmh} km/h`;
          expect(finite, label).toBe(true);
          expect(rise, label).toBeLessThan(0.8);
          expect(deg(tilt), label).toBeLessThan(25);
        }
      }
    }
  });
});
