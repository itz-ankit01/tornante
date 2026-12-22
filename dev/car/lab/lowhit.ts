// Shared by lowhit.lab.ts and shapes.lab.ts: low obstacles at bumper-lip height (stones, logs and
// stumps whose top is a little below or a little above the floor of the chassis collider).
import RAPIER from '@dimforge/rapier3d-compat';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import type { ImpactEvent } from '../../../src/car/impact';
import { rotate } from '../../../src/car/math';
import type { ColliderSetup } from '../../../src/car/setup';
import type { CarSpec } from '../../../src/car/spec';
import { CHASSIS_CONTACT, CHASSIS_DEFAULTS, type ChassisContactTuning } from '../../../src/car/tuning';
import { createVehicle } from '../../../src/car/vehicle';
import { createFlatPhysics, createStraightRoad } from '../fixtures';
import { seconds } from './rig';

const deg = (r: number): number => (r * 180) / Math.PI;

/**
 * GUARD=lift,roll,pitch,yawGripShare,minYaw (or GUARD=off, GUARD=noyaw) overrides the car's
 * contact guard for an experiment; missing fields keep CHASSIS_CONTACT's values.
 */
export function guardFromEnv(): ChassisContactTuning | undefined {
  const g = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process?.env?.GUARD;
  if (!g) return undefined;
  if (g === 'off') return { ...CHASSIS_CONTACT, enabled: false };
  if (g === 'noyaw') return { ...CHASSIS_CONTACT, yawGripShare: Infinity, minYaw: Infinity };
  const [maxLift, maxRoll, maxPitch, yawGripShare, minYaw] = g.split(',').map((s) => (s === '' ? undefined : Number(s)));
  const C = CHASSIS_CONTACT;
  return { enabled: true, maxLift: maxLift ?? C.maxLift, maxRoll: maxRoll ?? C.maxRoll, maxPitch: maxPitch ?? C.maxPitch, yawGripShare: yawGripShare ?? C.yawGripShare, minYaw: minYaw ?? C.minYaw };
}

export interface Hit {
  rise: number;
  tilt: number;
  air: number;
  events: ImpactEvent[];
  end: number;
  finite: boolean;
}

type World = ReturnType<typeof createFlatPhysics>;
export type Obstacle = (physics: World, x: number, z: number) => void;

export function hit(spec: CarSpec, speedKmh: number, place: Obstacle, collider?: ColliderSetup): Hit {
  const physics = createFlatPhysics(RAPIER, 30000);
  const road = createStraightRoad(58000);
  const car = createVehicle(physics, road, 50, { spec, collider, contactGuard: guardFromEnv() });
  const tick = (throttle: number): void => {
    car.step({ ...NEUTRAL_CONTROLS, throttle }, PHYSICS_DT);
    physics.step();
  };
  const events: ImpactEvent[] = [];
  car.onImpact((e) => events.push(e));
  for (let i = 0; i < seconds(0.5); i++) tick(0);
  for (let i = 0; i < seconds(60) && car.state().speedMps < speedKmh / 3.6; i++) tick(1);
  const s0 = car.state();
  place(physics, s0.position.x + 25 + speedKmh / 4, s0.position.z);
  let rise = 0;
  let tilt = 0;
  let air = 0;
  let finite = true;
  for (let i = 0; i < seconds(5); i++) {
    const v = car.state().speedMps;
    tick(Math.max(0, Math.min(1, 0.15 + 0.4 * (speedKmh / 3.6 - v))));
    const s = car.state();
    finite = finite && Number.isFinite(s.position.x + s.position.y + s.position.z);
    rise = Math.max(rise, s.position.y);
    const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
    tilt = Math.max(tilt, Math.acos(Math.max(-1, Math.min(1, up.y))));
    if (car.telemetry().wheelsInContact === 0) air += PHYSICS_DT;
  }
  car.pollImpacts();
  return { rise, tilt, air, events, end: car.state().speedMps, finite };
}

export const cylinder = (top: number, radius: number, dz = 0): Obstacle => (physics, x, z) => {
  physics.world.createCollider(RAPIER.ColliderDesc.cylinder(top / 2, radius).setTranslation(x, top / 2, z + dz).setFriction(0.8).setRestitution(0.05));
};
export const box = (top: number, hx: number, hz: number, dz = 0, yaw = 0): Obstacle => (physics, x, z) => {
  physics.world.createCollider(
    RAPIER.ColliderDesc.cuboid(hx, top / 2, hz)
      .setRotation({ x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) })
      .setTranslation(x, top / 2, z + dz)
      .setFriction(0.8)
      .setRestitution(0.05),
  );
};

export const OBSTACLES: readonly (readonly [string, (top: number) => Obstacle])[] = [
  ['stone r 0.45 centred', (top) => cylinder(top, 0.45)],
  ['stone r 0.3 under the right side', (top) => cylinder(top, 0.3, 0.7)],
  ['log across the road', (top) => box(top, 0.15, 3)],
  ['log under the right side, skewed', (top) => box(top, 0.15, 0.7, 0.9, 0.5)],
];

/** Heights of the obstacle's top relative to the floor of the collision body, m. */
export const ABOVE_FLOOR = [-0.06, -0.015, -0.004, 0.004, 0.012, 0.025, 0.045, 0.07, 0.11, 0.16] as const;
export const SPEEDS = [30, 50, 80, 110, 150] as const;

export interface LowHits {
  launched: number;
  total: number;
  worstRise: number;
  worstTilt: number;
  rows: string[];
}

/** Every obstacle at every height and speed; a launch is a rise over 0.8 m or a tilt over 25°. */
export function lowHits(name: string, spec: CarSpec, collider?: ColliderSetup, detail = true): LowHits {
  const floor = spec.groundClearanceM + CHASSIS_DEFAULTS.colliderClearance;
  const rows: string[] = detail ? [`${name}: floor of the collision body at ${floor.toFixed(3)} m`] : [];
  let worstRise = 0;
  let worstTilt = 0;
  let launched = 0;
  let total = 0;
  for (const [label, make] of OBSTACLES) {
    for (const above of ABOVE_FLOOR) {
      const top = floor + above;
      const parts: string[] = [];
      let any = false;
      for (const speed of SPEEDS) {
        const h = hit(spec, speed, make(top), collider);
        total++;
        const bad = h.rise > 0.8 || h.tilt > (25 * Math.PI) / 180 || !h.finite;
        if (bad) { launched++; any = true; }
        worstRise = Math.max(worstRise, h.rise);
        worstTilt = Math.max(worstTilt, h.tilt);
        const first = h.events[0];
        parts.push(`${speed}: ${h.rise.toFixed(2)} m/${deg(h.tilt).toFixed(0)}°${bad ? '!' : ''} air ${h.air.toFixed(1)} ${first ? `Δv ${first.speedChange.toFixed(0)}${first.zone[0]}` : 'no event'}${h.events.length > 1 ? `+${h.events.length - 1}` : ''} → ${(h.end * 3.6).toFixed(0)}`);
      }
      if (detail || any) rows.push(`  ${label}, top ${top.toFixed(3)} (${above >= 0 ? '+' : ''}${(above * 1000).toFixed(0)} mm): ${parts.join(' | ')}`);
    }
  }
  rows.push(`${name}: ${launched} of ${total} launched (rise > 0.8 m or tilt > 25°); worst rise ${worstRise.toFixed(2)} m, worst tilt ${deg(worstTilt).toFixed(0)}°`);
  return { launched, total, worstRise, worstTilt, rows };
}
