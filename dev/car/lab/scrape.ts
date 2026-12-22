// Shared by scrape.lab.ts and scrape1.lab.ts: a shallow-angle meeting with a barrier on the right,
// as when the car brushes a wall or a guard rail.
import RAPIER from '@dimforge/rapier3d-compat';
import { NEUTRAL_CONTROLS, PHYSICS_DT, type PhysicsContext } from '../../../src/app/types';
import type { ImpactEvent } from '../../../src/car/impact';
import { rotate, rotateInv } from '../../../src/car/math';
import { COLLIDER_TUNING, type ColliderSetup, type ColliderTuning, deriveCollider, deriveSetup } from '../../../src/car/setup';
import type { CarSpec } from '../../../src/car/spec';
import { createVehicle } from '../../../src/car/vehicle';
import { createFlatPhysics, createStraightRoad } from '../fixtures';
import { guardFromEnv } from './lowhit';
import { coupeSpec, HYPERCAR_SPEC, m4Spec, seconds } from './rig';

export const deg = (r: number): number => (r * 180) / Math.PI;
export const env = (name: string): string | undefined => (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process?.env?.[name];

/** Builds a barrier whose face is at z = `z` beside a car at x = `x`; returns its colliders. */
const wrap = (a: number): number => Math.atan2(Math.sin(a), Math.cos(a));

export interface Barrier {
  colliders: RAPIER.Collider[];
  /** heading of the barrier nearest a point (rad, positive = turned toward -Z, like the car's heading) */
  headingAt(x: number, z: number): number;
}
export type BarrierMaker = (physics: PhysicsContext, x: number, z: number) => Barrier;

/** One box 1.2 km long (what the unit tests use). */
export const longBox = (bottom: number, height: number, thickness: number, friction = 0.5, restitution = 0.1): BarrierMaker => (physics, x, z) => ({
  colliders: [
    physics.world.createCollider(
      RAPIER.ColliderDesc.cuboid(600, height / 2, thickness / 2).setTranslation(x + 500, bottom + height / 2, z + thickness / 2).setFriction(friction).setRestitution(restitution),
    ),
  ],
  headingAt: () => 0,
});

/**
 * A run of boxes one bay long, as the game builds its guard rails and walls: each box overlaps the
 * next by 3 cm, and the run bends toward the road with radius `bend` (0 = straight; positive = it
 * closes in on a car that goes straight on, as on the outside of a curve).
 */
export const bays = (height: number, thickness: number, friction: number, restitution: number, bay = 4, bend = 0): BarrierMaker => (physics, x, z) => {
  const made: RAPIER.Collider[] = [];
  const starts: [number, number, number][] = [];
  let px = x - 40;
  let pz = z;
  let yaw = 0; // heading of the run about Y: positive turns it toward -Z (toward the car)
  for (let i = 0; i < 120; i++) {
    if (bend !== 0 && px > x + 30) yaw += bay / bend;
    const dx = Math.cos(yaw) * bay;
    const dz = -Math.sin(yaw) * bay;
    starts.push([px + dx / 2, pz + dz / 2, yaw]);
    // the box's face toward the road passes through the two post positions
    const cx = px + dx / 2 + Math.sin(yaw) * (thickness / 2);
    const cz = pz + dz / 2 + Math.cos(yaw) * (thickness / 2);
    made.push(
      physics.world.createCollider(
        RAPIER.ColliderDesc.cuboid(bay / 2 + 0.03, height / 2, thickness / 2)
          .setTranslation(cx, height / 2, cz)
          .setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) })
          .setFriction(friction)
          .setRestitution(restitution),
      ),
    );
    px += dx;
    pz += dz;
  }
  return {
    colliders: made,
    headingAt(ax: number, az: number): number {
      let h = 0;
      let best = Infinity;
      for (const [sx, sz, yawAt] of starts) {
        const d = (sx - ax) ** 2 + (sz - az) ** 2;
        if (d < best) { best = d; h = yawAt; }
      }
      return h;
    },
  };
};

export interface Scrape {
  /** heading at the end relative to the barrier beside the car, rad (positive = pointing away from it) */
  heading: number;
  /** largest heading away from the barrier (relative to it) after the first touch, rad */
  maxAway: number;
  maxHeading: number;
  yawRate: number;
  maxYawRate: number;
  rise: number;
  tilt: number;
  endSpeed: number;
  /** least speed during the run, and the largest speed lost in one physics step, m/s */
  minSpeed: number;
  worstStepLoss: number;
  endGap: number;
  events: ImpactEvent[];
  wheels: number;
  log: string[];
}

export interface ScrapeOptions {
  trace?: boolean;
  steer?: number;
  steerTime?: number;
  gap?: number;
  collider?: (spec: CarSpec) => ColliderSetup;
  /** what the driver does after turning in: nothing (default), or steers away from the barrier */
  after?: number;
}

/** Turns into a barrier 6 m to the right (about 12° at 50 km/h, 7° at 100) and lets go of the wheel. */
export function scrape(spec: CarSpec, speedKmh: number, barrier: BarrierMaker, opts: ScrapeOptions = {}): Scrape {
  const physics = createFlatPhysics(RAPIER, 30000);
  const road = createStraightRoad(58000, 20000, 0, 0);
  const car = createVehicle(physics, road, 50, { spec, mode: 'sport', collider: opts.collider?.(spec), contactGuard: guardFromEnv() });
  const events: ImpactEvent[] = [];
  car.onImpact((e) => events.push(e));
  const tick = (c: { throttle?: number; steer?: number }): void => {
    car.step({ ...NEUTRAL_CONTROLS, ...c }, PHYSICS_DT);
    physics.step();
  };
  for (let i = 0; i < seconds(0.5); i++) tick({});
  for (let i = 0; i < seconds(40) && car.state().speedMps < speedKmh / 3.6; i++) tick({ throttle: 1 });
  const s0 = car.state();
  const wallZ = s0.position.z + (opts.gap ?? 6);
  const made = barrier(physics, s0.position.x, wallZ);
  const walls = made.colliders;
  const log: string[] = [];
  let rise = 0;
  let tilt = 0;
  let maxHeading = 0;
  let maxAway = 0;
  let hitYet = false;
  let maxYawRate = 0;
  let minSpeed = Infinity;
  let worstStepLoss = 0;
  const heading = (): number => {
    const f = rotate(car.state().quaternion, { x: 1, y: 0, z: 0 });
    return Math.atan2(-f.z, f.x);
  };
  let touched = -1;
  for (let i = 0; i < seconds(6); i++) {
    const v = car.state().speedMps;
    car.step({ ...NEUTRAL_CONTROLS, throttle: Math.max(0, Math.min(1, 0.15 + 0.4 * (speedKmh / 3.6 - v))), steer: i < seconds(opts.steerTime ?? 0.5) ? (opts.steer ?? -0.6) : (opts.after ?? 0) }, PHYSICS_DT);
    // velocity the car's own forces left, in the chassis frame: the world step adds the contacts
    const q0 = car.body.rotation();
    const lv0 = rotateInv(q0, car.body.linvel());
    const av0 = rotateInv(q0, car.body.angvel());
    physics.step();
    const lv1 = rotateInv(q0, car.body.linvel());
    const av1 = rotateInv(q0, car.body.angvel());
    const s = car.state();
    rise = Math.max(rise, s.position.y);
    const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
    tilt = Math.max(tilt, Math.acos(Math.min(1, up.y)));
    const h = heading();
    if (Math.abs(h) > Math.abs(maxHeading)) maxHeading = h;
    if (events.length > 0) hitYet = true;
    if (hitYet) maxAway = Math.max(maxAway, wrap(h - made.headingAt(s.position.x, s.position.z)));
    const yr = car.telemetry().yawRate;
    if (Math.abs(yr) > Math.abs(maxYawRate)) maxYawRate = yr;
    const planar = Math.hypot(s.linearVelocity.x, s.linearVelocity.z);
    minSpeed = Math.min(minSpeed, planar);
    worstStepLoss = Math.max(worstStepLoss, Math.hypot(lv0.x, lv0.z) - Math.hypot(lv1.x, lv1.z));
    if (opts.trace) {
      const setup = car.setup;
      // linear impulse (N s) and yaw impulse (N m s) of the world step, chassis frame
      const px = setup.mass * (lv1.x - lv0.x);
      const pz = setup.mass * (lv1.z - lv0.z);
      const ly = setup.inertia.y * (av1.y - av0.y);
      const hitNow = Math.hypot(px, pz) > 40 || Math.abs(ly) > 40;
      const parts: string[] = [];
      const body = car.body;
      for (let c = 0; c < body.numColliders(); c++) {
        const col = body.collider(c);
        for (const wall of walls) {
          physics.world.contactPair(col, wall, (m, flipped) => {
            const n = m.normal();
            for (let j = 0; j < m.numContacts(); j++) {
              const lp = flipped ? m.localContactPoint2(j) : m.localContactPoint1(j);
              if (!lp || m.contactImpulse(j) < 1) continue;
              parts.push(`c${c} x ${lp.x.toFixed(2)} y ${lp.y.toFixed(2)} n(${n.x.toFixed(2)},${n.y.toFixed(2)},${n.z.toFixed(2)}) J ${m.contactImpulse(j).toFixed(0)} d ${m.contactDist(j).toFixed(4)}`);
            }
          });
        }
      }
      if ((parts.length > 0 || hitNow) && touched < 0) touched = i;
      if (touched >= 0 && i - touched < 360 && (hitNow ? Math.hypot(px, pz) > 150 || (i - touched) % 6 === 0 : (i - touched) % 12 === 0)) {
        const tel = car.telemetry();
        log.push(`t ${((i - touched) * PHYSICS_DT * 1000).toFixed(0).padStart(4)} ms gap ${(wallZ - spec.widthM / 2 - s.position.z).toFixed(3)} head ${deg(h).toFixed(1)}° yaw ${deg(yr).toFixed(0)}°/s v ${(s.speedMps * 3.6).toFixed(0)} vside ${lv1.z.toFixed(2)} steer ${deg(tel.steerAngle).toFixed(1)}° esc ${tel.esc ? 1 : 0} slip ${tel.wheelSlip.map((x) => x.toFixed(1)).join('/')}${hitNow ? ` | HIT P(${px.toFixed(0)},${pz.toFixed(0)}) Ly ${ly.toFixed(0)}` : ''} | ${parts.join(' ; ')}`);
      }
    }
  }
  car.pollImpacts();
  const s = car.state();
  return { heading: wrap(heading() - made.headingAt(s.position.x, s.position.z)), maxAway, maxHeading, yawRate: car.telemetry().yawRate, maxYawRate, rise, tilt, endSpeed: s.speedMps, minSpeed, worstStepLoss, endGap: wallZ - spec.widthM / 2 - s.position.z, events, wheels: car.telemetry().wheelsInContact, log };
}

export const CARS: readonly (readonly [string, () => CarSpec])[] = [['m4', m4Spec], ['coupe', coupeSpec], ['hypercar', () => HYPERCAR_SPEC]];

export const BARRIERS: readonly (readonly [string, BarrierMaker])[] = [
  ['wall 1 m, one box', longBox(0, 1, 0.5)],
  ['rail beam .45-.75, one box', longBox(0.45, 0.3, 0.1)],
  ['guard rail, 4 m bays', bays(0.75, 0.18, 0.35, 0.18)],
  ['guard rail bays, bend 200 m', bays(0.75, 0.18, 0.35, 0.18, 4, 200)],
  ['stone wall, 4 m boxes', bays(1.1, 0.5, 0.6, 0.05)],
  ['stone wall boxes, bend 120 m', bays(1.1, 0.5, 0.6, 0.05, 4, 120)],
];

/** The unit test's limits (tests/unit/car.vehicle.test.ts, "scrapes along a wall or a guard rail"). */
export function failed(r: Scrape, speedKmh: number): boolean {
  // on a bend the car ends up turning with the barrier: its yaw rate is then speed / radius
  return Math.abs(deg(r.heading)) > 12 || Math.abs(r.yawRate) > 0.3 + Math.abs(r.endSpeed) / 110 || r.rise > 0.1 || deg(r.tilt) > 6 || r.wheels !== 4 || r.endSpeed * 3.6 < 0.5 * speedKmh;
}

export const shaped = (tuning: Partial<ColliderTuning>) => (spec: CarSpec): ColliderSetup => {
  const setup = deriveSetup(spec);
  return deriveCollider(spec, setup.front.x, setup.rear.x, { ...COLLIDER_TUNING, ...tuning });
};


/** The unit test's post hits (car.vehicle.test.ts "impacts"): speed change over approach, push direction, end position. */
export function postHit(spec: CarSpec, speedKmh: number, offset: number, radius: number, collider?: (spec: CarSpec) => ColliderSetup): { ratio: number; nx: number; nz: number; endZ: number; upY: number; events: number; deepest: number } {
  const physics = createFlatPhysics(RAPIER, 3000);
  const road = createStraightRoad(5000);
  const car = createVehicle(physics, road, 50, { spec, collider: collider?.(spec), contactGuard: guardFromEnv() });
  const events: ImpactEvent[] = [];
  car.onImpact((e) => events.push(e));
  const tick = (throttle: number): void => {
    car.step({ ...NEUTRAL_CONTROLS, throttle }, PHYSICS_DT);
    physics.step();
  };
  for (let i = 0; i < seconds(0.5); i++) tick(0);
  for (let i = 0; i < seconds(60) && car.state().speedMps < speedKmh / 3.6; i++) tick(1);
  const s0 = car.state();
  const postX = s0.position.x + 30 + speedKmh / 4;
  physics.world.createCollider(RAPIER.ColliderDesc.cylinder(3, radius).setTranslation(postX, 3, s0.position.z + offset).setFriction(0.6).setRestitution(0));
  const nose = deriveSetup(spec).front.x + spec.frontOverhangM;
  let approach = 0;
  let hit = false;
  let deepest = -Infinity;
  for (let i = 0; i < seconds(6); i++) {
    const v = car.state().speedMps;
    if (!hit && v < approach - 1) hit = true;
    if (!hit) approach = v;
    tick(hit ? 0 : Math.max(0, Math.min(1, 0.15 + 0.4 * (speedKmh / 3.6 - v))));
    if (offset === 0) deepest = Math.max(deepest, car.state().position.x + nose - (postX - radius));
  }
  car.pollImpacts();
  const e = events[0];
  const up = rotate(car.state().quaternion, { x: 0, y: 1, z: 0 });
  return { ratio: e ? e.speedChange / approach : 0, nx: e?.localNormal.x ?? 0, nz: e?.localNormal.z ?? 0, endZ: car.state().position.z - s0.position.z, upY: up.y, events: events.length, deepest };
}
