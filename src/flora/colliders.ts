/**
 * Fixed colliders for the solid parts of the flora: trunks as upright cylinders, boulders as
 * squat cylinders, cliff pieces and logs as oriented boxes. One list per chunk, so a chunk can be
 * removed with everything it added.
 */
import type { PhysicsContext } from '../app/types';
import type { SpeciesRecord } from './catalog';
import type { PackedBatch } from './chunks';

type Collider = ReturnType<PhysicsContext['world']['createCollider']>;

export interface ColliderShape {
  readonly type: 'cylinder' | 'box';
  /** centre, world */
  readonly x: number;
  readonly y: number;
  readonly z: number;
  /** cylinder: radius, half height; box: half extents x, y, z */
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly yaw: number;
}

/** Trunk colliders stop a little above bonnet height: branches overhead never block the road. */
const TRUNK_HALF_HEIGHT = 2.2;

/** Pure: the collider of one placement, or null when the species has nothing to hit. */
export function colliderShape(record: SpeciesRecord, x: number, y: number, z: number, scale: number, yaw: number): ColliderShape | null {
  if (!(record.colliderRadius > 0)) return null;
  const k = record.kind;
  if (k === 'tree' || k === 'sapling') {
    const r = record.colliderRadius * scale;
    if (r < 0.04) return null;
    const hh = Math.min(TRUNK_HALF_HEIGHT, (record.height * scale) / 2);
    return { type: 'cylinder', x, y: y + hh, z, a: Math.max(r, 0.06), b: hh, c: 0, yaw: 0 };
  }
  if (k === 'rock') {
    const hh = Math.max(0.05, record.height * scale * 0.42);
    return { type: 'cylinder', x, y: y + hh, z, a: record.colliderRadius * scale * 0.85, b: hh, c: 0, yaw: 0 };
  }
  if (k === 'cliff' || k === 'log') {
    const [x0, y0, z0] = record.bounds.min, [x1, y1, z1] = record.bounds.max;
    const shrink = k === 'cliff' ? 0.86 : 0.8;
    const hx = ((x1 - x0) / 2) * scale * shrink, hy = (Math.max(y1, 0.1) / 2) * scale * 0.9, hz = ((z1 - z0) / 2) * scale * shrink;
    const cx = ((x0 + x1) / 2) * scale, cz = ((z0 + z1) / 2) * scale;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    return { type: 'box', x: x + cx * c + cz * s, y: y + hy, z: z - cx * s + cz * c, a: hx, b: hy, c: hz, yaw };
  }
  return null;
}

export class FloraColliders {
  private readonly byChunk = new Map<string, Collider[]>();

  constructor(private readonly physics: PhysicsContext) {}

  add(chunkId: string, batches: readonly PackedBatch[], records: readonly SpeciesRecord[]): number {
    this.remove(chunkId);
    const { RAPIER, world } = this.physics;
    const made: Collider[] = [];
    for (const batch of batches) {
      const record = records[batch.species];
      if (!record || !(record.colliderRadius > 0)) continue;
      for (let i = 0; i < batch.count; i++) {
        const o = i * 4;
        const shape = colliderShape(record, batch.a[o]!, batch.a[o + 1]!, batch.a[o + 2]!, batch.a[o + 3]!, batch.b[o]!);
        if (!shape) continue;
        const desc = shape.type === 'cylinder'
          ? RAPIER.ColliderDesc.cylinder(shape.b, shape.a)
          : RAPIER.ColliderDesc.cuboid(shape.a, shape.b, shape.c).setRotation({ x: 0, y: Math.sin(shape.yaw / 2), z: 0, w: Math.cos(shape.yaw / 2) });
        desc.setTranslation(shape.x, shape.y, shape.z).setFriction(0.8).setRestitution(0.05);
        made.push(world.createCollider(desc));
      }
    }
    if (made.length) this.byChunk.set(chunkId, made);
    return made.length;
  }

  remove(chunkId: string): void {
    const list = this.byChunk.get(chunkId);
    if (!list) return;
    for (const c of list) this.physics.world.removeCollider(c, false);
    this.byChunk.delete(chunkId);
  }

  get count(): number {
    let n = 0;
    for (const l of this.byChunk.values()) n += l.length;
    return n;
  }

  dispose(): void {
    for (const id of [...this.byChunk.keys()]) this.remove(id);
  }
}
