import { afterEach, describe, expect, it } from 'vitest';
import { createPhysics, type StradaPhysics } from '../../src/app/physics';
import type { FloraIndex, SpeciesRecord } from '../../src/flora/catalog';
import { packBatch } from '../../src/flora/chunks';
import { colliderShape, FloraColliders, SOLID_TRUNK_RADIUS } from '../../src/flora/colliders';
import { readPublicText } from '../../dev/car/node';

const record = (id: string, kind: SpeciesRecord['kind'], colliderRadius: number): SpeciesRecord => ({
  id, kind, tags: [], height: kind === 'tree' ? 14 : 1.2, radius: 1.5, colliderRadius, triangles: 1,
  mesh: { id, url: `${id}.glb`, bytes: 1 },
  levels: { near: { triangles: 1, vertices: 3, groups: [] }, mid: { triangles: 1, vertices: 3, groups: [] } },
  bounds: { min: [-1.5, 0, -1], max: [1.5, 1.2, 1] }, crown: { centerY: 7, radiusY: 5, radiusXZ: 3 },
  slots: [{ name: 'wood0', cutout: false, color: { id: 'c', small: 'c.webp' }, roughness: 0.8 }],
});

/** starting Rapier's WASM can take seconds on a busy machine: these tests wait for it, not for a clock */
const SLOW = 60_000;

describe('flora colliders in a Rapier world', () => {
  let physics: StradaPhysics | null = null;
  afterEach(() => {
    physics?.dispose();
    physics = null;
  });

  it('adds one fixed collider per solid placement and removes them with the chunk', async () => {
    physics = await createPhysics();
    const records = [record('tree', 'tree', 0.3), record('fern', 'plant', 0), record('rock', 'rock', 1.1)];
    const extent = { radius: 1.5, height: 14, keep: 1 };
    const trees = packBatch({ species: 'tree', transforms: Float32Array.from([0, 0, 10, 0, 1, 5, 0, 10, 1, 1.2]) }, 0, extent)!;
    const ferns = packBatch({ species: 'fern', transforms: Float32Array.from([1, 0, 1, 0, 1]) }, 1, extent)!;
    const rocks = packBatch({ species: 'rock', transforms: Float32Array.from([-4, 0, 3, 0.4, 1]) }, 2, extent)!;
    const colliders = new FloraColliders(physics);
    const before = physics.world.colliders.len();
    expect(colliders.add('a', [trees, ferns, rocks], records)).toBe(3);
    expect(colliders.count).toBe(3);
    expect(physics.world.colliders.len()).toBe(before + 3);
    // replacing a chunk does not leak its old colliders
    expect(colliders.add('a', [trees], records)).toBe(2);
    expect(physics.world.colliders.len()).toBe(before + 2);
    colliders.remove('a');
    expect(physics.world.colliders.len()).toBe(before);
    colliders.dispose();
  }, SLOW);

  it('a body dropped on a trunk comes to rest on it', async () => {
    physics = await createPhysics();
    const { RAPIER, world } = physics;
    const records = [record('tree', 'tree', 0.4)];
    const colliders = new FloraColliders(physics);
    colliders.add('a', [packBatch({ species: 'tree', transforms: Float32Array.from([0, 0, 0, 0, 1]) }, 0, { radius: 1.5, height: 14, keep: 1 })!], records);
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 6, 0));
    world.createCollider(RAPIER.ColliderDesc.ball(0.2), body);
    for (let i = 0; i < 360; i++) physics.step();
    // the trunk cylinder is 4.4 m tall (2 × 2.2 m half height): the ball rests on its top
    expect(body.translation().y).toBeGreaterThan(4.4);
    expect(body.translation().y).toBeLessThan(4.8);
  }, SLOW);
});

describe('flora trunks', () => {
  it('the shipped catalogue gives trees and saplings their trunk, not the spread of their low branches', () => {
    // prepare.py once measured every woody vertex 0.6-1.5 m up, low branches included: a young fir
    // 8.8 m tall got a 0.94 m trunk, an invisible pillar nearly 2 m across that stopped the car dead
    const index = JSON.parse(readPublicText('assets/flora/index.json')) as FloraIndex;
    const woody = index.species.filter((s) => s.kind === 'tree' || s.kind === 'sapling');
    expect(woody.length).toBeGreaterThan(5);
    for (const s of woody) {
      expect(s.colliderRadius, s.id).toBeGreaterThan(0.02);
      expect(s.colliderRadius, s.id).toBeLessThanOrEqual(Math.min(0.3, 0.025 * s.height));
    }
  });

  it('a stem thinner than an arm has no collider, and a trunk is never made fatter than it is', () => {
    const sapling = record('sapling', 'sapling', 0.045);
    // 0.045 × 1.25 = 5.6 cm: a sapling a car bends over (before: inflated to a 6 cm pole)
    expect(colliderShape(sapling, 0, 0, 0, 1.25, 0)).toBeNull();
    const young = record('young', 'tree', 0.07);
    expect(colliderShape(young, 0, 0, 0, 0.8, 0)).toBeNull(); // 5.6 cm
    const shape = colliderShape(young, 3, 1, 4, 1, 0)!;
    expect(shape.type).toBe('cylinder');
    expect(shape.a).toBeCloseTo(0.07, 9);
    expect(shape.a).toBeGreaterThanOrEqual(SOLID_TRUNK_RADIUS);
    expect([shape.x, shape.z]).toEqual([3, 4]);
    expect(shape.y - shape.b).toBeCloseTo(1, 9); // standing on its base
  });
});
