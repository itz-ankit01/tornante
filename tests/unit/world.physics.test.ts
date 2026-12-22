import { beforeAll, describe, expect, it } from 'vitest';
import RAPIER from '@dimforge/rapier3d-compat';
import { SCENE_AUTUMN } from '../../src/config/scene-autumn';
import { createRoadPath } from '../../src/world/road-path';
import { heightfieldData, TerrainModel } from '../../src/world/terrain-model';
import { buildRoadChunks, mergeArrays, roadSurfaceAt } from '../../src/world/road-mesh';

const road = createRoadPath(SCENE_AUTUMN.road);
const terrain = new TerrainModel(road, SCENE_AUTUMN);

beforeAll(async () => {
  await RAPIER.init();
});

const castDown = (world: RAPIER.World, x: number, z: number): number | null => {
  const ray = new RAPIER.Ray({ x, y: 200, z }, { x: 0, y: -1, z: 0 });
  const hit = world.castRay(ray, 400, true);
  return hit ? 200 - hit.timeOfImpact : null;
};

describe('world colliders (Rapier)', () => {
  it('heightfield layout matches the far grid heights', () => {
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const hf = heightfieldData(terrain);
    world.createCollider(RAPIER.ColliderDesc.heightfield(hf.nrows, hf.ncols, hf.heights, hf.scale).setTranslation(hf.center.x, hf.center.y, hf.center.z));
    world.step();
    const { df } = terrain;
    for (const [i, k] of [[3, 5], [df.nx - 4, 7], [11, df.nz - 3], [df.nx >> 1, df.nz >> 1]] as const) {
      const x = terrain.bounds.minX + i * terrain.cell, z = terrain.bounds.minZ + k * terrain.cell;
      const y = castDown(world, x + 0.01, z + 0.01);
      expect(y).not.toBeNull();
      expect(y!).toBeCloseTo(terrain.farGridHeight(i, k), 1);
    }
    world.free();
  }, 30000);

  it('road trimesh carries the asphalt surface above the sunk heightfield', () => {
    const world = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    const hf = heightfieldData(terrain);
    world.createCollider(RAPIER.ColliderDesc.heightfield(hf.nrows, hf.ncols, hf.heights, hf.scale).setTranslation(hf.center.x, hf.center.y, hf.center.z));
    const chunks = buildRoadChunks(road, terrain);
    const all = mergeArrays(chunks.flatMap((c) => [c.asphalt, c.ground]));
    world.createCollider(RAPIER.ColliderDesc.trimesh(all.positions, all.indices));
    world.step();
    for (let d = 3; d < road.length; d += 111) {
      for (const lat of [-2.5, 0.3, 1.6, 3.0]) {
        const p = roadSurfaceAt(road, d, lat);
        const y = castDown(world, p.x, p.z);
        expect(y).not.toBeNull();
        expect(Math.abs(y! - p.y)).toBeLessThan(0.02);
      }
    }
    world.free();
  }, 30000);
});
