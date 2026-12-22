/**
 * World / road: RoadPath (re-exported from road-path.ts), the road and corridor meshes and their
 * fixed trimesh collider in the shared Rapier world.
 */
import { BufferAttribute, BufferGeometry, Group, Mesh, type Material } from 'three/webgpu';
import type { PhysicsContext } from '../app/types';
import type { MeshArrays, RoadChunk } from './road-mesh';
import { mergeArrays } from './road-mesh';

export { CatmullRomRoadPath, createRoadPath, type RoadPathSpec } from './road-path';

export function geometryFromArrays(a: MeshArrays): BufferGeometry {
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(a.positions, 3));
  g.setAttribute('normal', new BufferAttribute(a.normals, 3));
  g.setAttribute('uv', new BufferAttribute(a.uvs, 2));
  g.setAttribute('roadDistance', new BufferAttribute(a.roadDistance, 1));
  g.setIndex(new BufferAttribute(a.indices, 1));
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

/** One asphalt mesh and one ground mesh per road chunk (frustum-culled independently). */
export function buildRoadMeshes(chunks: readonly RoadChunk[], asphalt: Material, ground: Material): Group {
  const group = new Group();
  group.name = 'world/road';
  chunks.forEach((c, i) => {
    const a = new Mesh(geometryFromArrays(c.asphalt), asphalt);
    a.name = `road/asphalt-${i}`;
    a.receiveShadow = true;
    a.castShadow = false;
    const g = new Mesh(geometryFromArrays(c.ground), ground);
    g.name = `road/corridor-${i}`;
    g.receiveShadow = true;
    g.castShadow = false;
    a.matrixAutoUpdate = g.matrixAutoUpdate = false;
    group.add(a, g);
  });
  return group;
}

/**
 * The asphalt and corridor ground as one fixed trimesh (one shape, so internal edges between
 * chunks are handled too). Friction: asphalt and litter share one collider; tyre grip is tuned by
 * the vehicle.
 */
export function createRoadCollider(physics: PhysicsContext, chunks: readonly RoadChunk[]): void {
  const { RAPIER, world } = physics;
  const all = mergeArrays(chunks.flatMap((c) => [c.asphalt, c.ground]));
  const flags = RAPIER.TriMeshFlags.FIX_INTERNAL_EDGES | RAPIER.TriMeshFlags.MERGE_DUPLICATE_VERTICES;
  const desc = RAPIER.ColliderDesc.trimesh(all.positions, all.indices, flags).setFriction(1.0).setRestitution(0);
  world.createCollider(desc);
}
