/**
 * The traffic in the physics world: one kinematic body per car, moved to the car's pose every
 * fixed step, with a rounded convex hull the size of its body. The player's car (dynamic) collides
 * with it; the player's wheel rays pass through it (the car's ray filter ignores convex shapes), so
 * the player cannot drive up onto a car. Kinematic bodies do not touch the road, the terrain or
 * each other.
 *
 * After each world step the contacts of the cars near the player are read: a contact carrying an
 * impulse becomes a hit for the simulation (sim.ts `hit`).
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import type { PhysicsContext } from '../app/types';
import type { TrafficVehicleInfo } from './config';
import type { Pose } from './pose';

export interface TrafficBodies {
  /** moves car `i` to a pose for the next world step (`teleport`: put it there at once) */
  move(i: number, pose: Pose, teleport: boolean): void;
  /**
   * The contact impulse the player's car got from car `i` in the last world step: total
   * impulse (world X, Z), the point it acted at, and its size; null when there was none.
   */
  contact(i: number, out: TrafficContact): TrafficContact | null;
  readonly handles: ReadonlySet<number>;
  dispose(): void;
}

export interface TrafficContact {
  impulseX: number;
  impulseZ: number;
  pointX: number;
  pointY: number;
  pointZ: number;
  size: number;
}

export function createTrafficBodies(physics: PhysicsContext, vehicles: readonly TrafficVehicleInfo[], vehicleOf: readonly number[]): TrafficBodies {
  const { RAPIER: R, world } = physics;
  const bodies: RAPIER.RigidBody[] = [];
  const colliders: RAPIER.Collider[] = [];
  const handles = new Set<number>();
  for (let i = 0; i < vehicleOf.length; i++) {
    const v = vehicles[vehicleOf[i]!]!;
    const body = world.createRigidBody(R.RigidBodyDesc.kinematicPositionBased().setTranslation(0, -1000 - i * 10, 0));
    // the body's box: from just above the ground to near the roof, without the mirrors; corners rounded
    const r = 0.12;
    const x0 = -v.rearM + 0.12 + r, x1 = v.frontM - 0.1 - r;
    const hw = Math.min(v.widthM, 2.1) * 0.46 - r;
    const y0 = 0.22 + r, y1 = Math.max(y0 + 0.4, v.heightM * 0.82 - r);
    // a little narrower at the roof, like a glasshouse
    const top = hw * 0.82;
    const pts = new Float32Array([
      x0, y0, -hw, x0, y0, hw, x1, y0, -hw, x1, y0, hw,
      x0 + 0.25, y1, -top, x0 + 0.25, y1, top, x1 - 0.5, y1, -top, x1 - 0.5, y1, top,
      x1, y0 + 0.45, -hw, x1, y0 + 0.45, hw, x0, y0 + 0.5, -hw, x0, y0 + 0.5, hw,
    ]);
    const desc = R.ColliderDesc.roundConvexHull(pts, r) ?? R.ColliderDesc.roundCuboid((x1 - x0) / 2, (y1 - y0) / 2, hw, r).setTranslation((x0 + x1) / 2, (y0 + y1) / 2, 0);
    desc.setFriction(0.5).setRestitution(0.05);
    const collider = world.createCollider(desc, body);
    bodies.push(body);
    colliders.push(collider);
    handles.add(collider.handle);
  }

  const vec = { x: 0, y: 0, z: 0 };
  const rot = { x: 0, y: 0, z: 0, w: 1 };
  return {
    handles,
    move(i, pose, teleport) {
      const body = bodies[i];
      if (body === undefined) return;
      vec.x = pose.x;
      vec.y = pose.y;
      vec.z = pose.z;
      rot.x = pose.qx;
      rot.y = pose.qy;
      rot.z = pose.qz;
      rot.w = pose.qw;
      if (teleport) {
        body.setTranslation(vec, false);
        body.setRotation(rot, false);
      }
      body.setNextKinematicTranslation(vec);
      body.setNextKinematicRotation(rot);
    },
    contact(i, out) {
      const collider = colliders[i];
      if (collider === undefined) return null;
      let size = 0;
      let ix = 0, iz = 0, px = 0, py = 0, pz = 0, wsum = 0;
      world.contactPairsWith(collider, (other) => {
        const parent = other.parent();
        if (parent === null || !parent.isDynamic()) return;
        world.contactPair(collider, other, (manifold, flipped) => {
          const n = manifold.numContacts();
          if (n === 0) return;
          // the manifold normal points from its first collider to its second: the push on the
          // player's car is away from the traffic car
          const normal = manifold.normal();
          const sign = flipped ? -1 : 1;
          let total = 0;
          for (let k = 0; k < n; k++) {
            const imp = manifold.contactImpulse(k);
            if (!(imp > 0)) continue;
            total += imp;
            const lp = flipped ? manifold.localContactPoint2(k) : manifold.localContactPoint1(k);
            if (lp) {
              const t = collider.translation();
              const q = collider.rotation();
              // rotate the collider-local point into the world
              const wx = rotX(q, lp), wy = rotY(q, lp), wz = rotZ(q, lp);
              px += (t.x + wx) * imp;
              py += (t.y + wy) * imp;
              pz += (t.z + wz) * imp;
              wsum += imp;
            }
          }
          if (total <= 0) return;
          size += total;
          ix += normal.x * sign * total;
          iz += normal.z * sign * total;
        });
      });
      if (size <= 0) return null;
      out.impulseX = ix;
      out.impulseZ = iz;
      out.size = size;
      out.pointX = wsum > 0 ? px / wsum : 0;
      out.pointY = wsum > 0 ? py / wsum : 0;
      out.pointZ = wsum > 0 ? pz / wsum : 0;
      return out;
    },
    dispose() {
      for (const b of bodies) world.removeRigidBody(b);
      bodies.length = 0;
      colliders.length = 0;
      handles.clear();
    },
  };
}

type Q = { x: number; y: number; z: number; w: number };
type P = { x: number; y: number; z: number };
// v' = v + 2w (q × v) + 2 q × (q × v)
function rotX(q: Q, v: P): number {
  const cx = q.y * v.z - q.z * v.y, cy = q.z * v.x - q.x * v.z, cz = q.x * v.y - q.y * v.x;
  return v.x + 2 * (q.w * cx + (q.y * cz - q.z * cy));
}
function rotY(q: Q, v: P): number {
  const cx = q.y * v.z - q.z * v.y, cy = q.z * v.x - q.x * v.z, cz = q.x * v.y - q.y * v.x;
  return v.y + 2 * (q.w * cy + (q.z * cx - q.x * cz));
}
function rotZ(q: Q, v: P): number {
  const cx = q.y * v.z - q.z * v.y, cy = q.z * v.x - q.x * v.z, cz = q.x * v.y - q.y * v.x;
  return v.z + 2 * (q.w * cz + (q.x * cy - q.y * cx));
}
