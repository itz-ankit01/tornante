/**
 * Where the car's body touches something after the latest world step, how hard, and how fast it
 * slides along it: what scrapes the paint and throws sparks. Read-only: it asks the physics world
 * about the car's own colliders and changes nothing (the impacts themselves come from impact.ts).
 */
import type RAPIER from '@dimforge/rapier3d-compat';
import type { PhysicsContext, Vec3 } from '../app/types';
import { rotate } from './math';

export interface BodyContact {
  /** world point on the car's body */
  readonly point: Vec3;
  /** unit, world: the push the contact gives the car (away from what it touches) */
  readonly normal: Vec3;
  /** normal impulse in the step, N s */
  readonly impulse: number;
  /** speed at which the body slides over the other thing along the surface, m/s */
  readonly slideSpeed: number;
  /** unit, world: the direction the car's surface slides */
  readonly slideDir: Vec3;
  /** the car's own velocity at the point, world, m/s */
  readonly velocity: Vec3;
  /** rails, rock faces, walls, posts and other cars (sparks); not the ground or a tree */
  readonly hard: boolean;
}

interface MutableContact {
  point: Vec3;
  normal: Vec3;
  impulse: number;
  slideSpeed: number;
  slideDir: Vec3;
  velocity: Vec3;
  hard: boolean;
}

export interface ContactProbe {
  /** the strongest contacts of the latest world step, strongest first; valid until the next call */
  readonly contacts: readonly BodyContact[];
  /** looks at the latest world step; returns how many of `contacts` are filled */
  sample(): number;
}

const fresh = (): MutableContact => ({
  point: { x: 0, y: 0, z: 0 },
  normal: { x: 0, y: 0, z: 0 },
  impulse: 0,
  slideSpeed: 0,
  slideDir: { x: 1, y: 0, z: 0 },
  velocity: { x: 0, y: 0, z: 0 },
  hard: false,
});

export function createContactProbe(physics: PhysicsContext, body: RAPIER.RigidBody, max = 4): ContactProbe {
  const { RAPIER: R, world } = physics;
  const S = R.ShapeType;
  const hardShapes = new Set<number>([S.Cuboid, S.RoundCuboid, S.ConvexPolyhedron, S.RoundConvexPolyhedron, S.Triangle, S.RoundTriangle]);
  const hardCache = new Map<number, boolean>();
  const isHard = (c: RAPIER.Collider): boolean => {
    let h = hardCache.get(c.handle);
    if (h === undefined) {
      h = hardShapes.has(c.shapeType()) && !c.isSensor();
      hardCache.set(c.handle, h);
    }
    return h;
  };
  const slots: MutableContact[] = Array.from({ length: max }, fresh);
  let filled = 0;

  const consider = (impulse: number, px: number, py: number, pz: number, nx: number, ny: number, nz: number, other: RAPIER.Collider): void => {
    // the weakest kept contact gives way to a stronger one
    if (filled === max && impulse <= (slots[max - 1] as MutableContact).impulse) return;
    let at = filled < max ? filled : max - 1;
    while (at > 0 && (slots[at - 1] as MutableContact).impulse < impulse) at--;
    const slot = filled < max ? (slots[filled] as MutableContact) : (slots[max - 1] as MutableContact);
    if (filled < max) filled++;
    // shift down to make room at `at`
    for (let k = filled - 1; k > at; k--) slots[k] = slots[k - 1] as MutableContact;
    slots[at] = slot;

    const v = body.linvel();
    const w = body.angvel();
    const c = body.worldCom();
    const rx = px - c.x;
    const ry = py - c.y;
    const rz = pz - c.z;
    // velocity of the car's surface at the point
    let vx = v.x + (w.y * rz - w.z * ry);
    let vy = v.y + (w.z * rx - w.x * rz);
    let vz = v.z + (w.x * ry - w.y * rx);
    slot.velocity = { x: vx, y: vy, z: vz };
    const parent = other.parent();
    if (parent !== null && !parent.isFixed()) {
      const o = parent.linvel();
      vx -= o.x;
      vy -= o.y;
      vz -= o.z;
    }
    const vn = vx * nx + vy * ny + vz * nz;
    const sx = vx - vn * nx;
    const sy = vy - vn * ny;
    const sz = vz - vn * nz;
    const s = Math.hypot(sx, sy, sz);
    slot.point = { x: px, y: py, z: pz };
    slot.normal = { x: nx, y: ny, z: nz };
    slot.impulse = impulse;
    slot.slideSpeed = s;
    slot.slideDir = s > 1e-6 ? { x: sx / s, y: sy / s, z: sz / s } : { x: 1, y: 0, z: 0 };
    slot.hard = isHard(other);
  };

  return {
    contacts: slots,
    sample(): number {
      filled = 0;
      const t = body.translation();
      const q = body.rotation();
      const n = body.numColliders();
      for (let i = 0; i < n; i++) {
        const collider = body.collider(i);
        world.contactPairsWith(collider, (other) => {
          if (other.parent()?.handle === body.handle) return;
          world.contactPair(collider, other, (manifold, flipped) => {
            const count = manifold.numContacts();
            if (count === 0) return;
            const normal = manifold.normal();
            // the manifold's normal points from its first collider to its second: the push on the car is away from the other
            const sign = flipped ? 1 : -1;
            const nx = sign * normal.x;
            const ny = sign * normal.y;
            const nz = sign * normal.z;
            const offset = collider.translationWrtParent();
            for (let k = 0; k < count; k++) {
              const impulse = manifold.contactImpulse(k);
              if (!(impulse > 0)) continue;
              const local = flipped ? manifold.localContactPoint2(k) : manifold.localContactPoint1(k);
              if (!local) continue;
              const p = rotate(q, { x: local.x + (offset?.x ?? 0), y: local.y + (offset?.y ?? 0), z: local.z + (offset?.z ?? 0) });
              consider(impulse, p.x + t.x, p.y + t.y, p.z + t.z, nx, ny, nz, other);
            }
          });
        });
      }
      return filled;
    },
  };
}
