/**
 * World / terrain: the far forest-floor grid around the road corridor (tiled for frustum culling)
 * and its Rapier heightfield. The road is carved in by the terrain model; inside the corridor the
 * grid sinks below the finer corridor mesh, which carries the shoulders and banks.
 */
import { Group, Mesh, type Material } from 'three/webgpu';
import type { PhysicsContext } from '../app/types';
import { buildFarTile } from './road-mesh';
import { geometryFromArrays } from './road';
import { heightfieldData, type TerrainModel } from './terrain-model';

/** Tiles of `tileCells` × `tileCells` grid cells. */
export function buildFarTerrain(terrain: TerrainModel, material: Material, tileCells = 32): Group {
  const group = new Group();
  group.name = 'world/terrain';
  const { nx, nz } = terrain.df;
  for (let k0 = 0; k0 < nz - 1; k0 += tileCells) {
    for (let i0 = 0; i0 < nx - 1; i0 += tileCells) {
      const arrays = buildFarTile(terrain, i0, Math.min(nx - 1, i0 + tileCells), k0, Math.min(nz - 1, k0 + tileCells));
      if (!arrays) continue;
      const mesh = new Mesh(geometryFromArrays(arrays), material);
      mesh.name = `terrain/tile-${i0}-${k0}`;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      group.add(mesh);
    }
  }
  return group;
}

export function createTerrainCollider(physics: PhysicsContext, terrain: TerrainModel): void {
  const { RAPIER, world } = physics;
  const hf = heightfieldData(terrain);
  const desc = RAPIER.ColliderDesc.heightfield(hf.nrows, hf.ncols, hf.heights, new RAPIER.Vector3(hf.scale.x, hf.scale.y, hf.scale.z), RAPIER.HeightFieldFlags.FIX_INTERNAL_EDGES)
    .setTranslation(hf.center.x, hf.center.y, hf.center.z)
    .setFriction(0.8);
  world.createCollider(desc);
}
