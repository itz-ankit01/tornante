import { beforeAll, describe, expect, it, vi } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, SCENE_LAKE } from '../../src/config/scene-lake';
import { CoverMap, type GroundFieldRaster } from '../../src/route/cover';
import { LakeGround } from '../../src/route/ground';
import { createLandform } from '../../src/route/landform';
import { GridLevel } from '../../src/route/terrain-grid';
import { createRoadPath } from '../../src/world/road-path';

// The whole 5 km route is built: generous limits, so a busy machine does not fail them.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 });

describe('the raster the ground cover grows on (CoverMap.groundField)', () => {
  let ground: LakeGround;
  let cover: CoverMap;
  let raster: GroundFieldRaster;
  const { tunnel, viaduct } = LAKE_GENERATED;
  const keepOut = [{ from: 300, to: 420, side: -1 as const, inner: 4.6, outer: 8 }];
  const gapAt = (x: number, z: number): number => ground.field.nearest(x, z, 240)?.gap ?? 1e9;
  const build = (): GroundFieldRaster => cover.groundField({
    cell: 4, surface: (x, z) => ground.heightAt(x, z), roadGap: gapAt, level: 0, bench: ground.bench, insertCore: (x, z) => ground.land.insertCore(x, z),
    road: ground.road, keepOut,
    spans: [{ from: tunnel.from, to: tunnel.to, margin: 5, halfWidth: 16 }, { from: viaduct.from, to: viaduct.to, margin: 3, halfWidth: ground.road.halfWidth + 7 }],
  });
  const at = (x: number, z: number): { o: number; i: number; k: number } => {
    const i = Math.round((x - raster.minX) / raster.cell), k = Math.round((z - raster.minZ) / raster.cell);
    return { o: k * raster.nx + i, i, k };
  };

  beforeAll(() => {
    const road = createRoadPath(SCENE_LAKE.road);
    const land = createLandform(LAKE_LANDFORM);
    ground = new LakeGround(land, road, { halfWidth: road.halfWidth, shoulderWidth: SCENE_LAKE.road.shoulderWidth, tunnels: [tunnel], viaducts: [viaduct], level: 0 });
    const b = ground.field.bounds;
    const grid = new GridLevel({ minX: b.minX - 256, minZ: b.minZ - 256, cell: 16, nx: Math.ceil((b.maxX - b.minX + 512) / 16) + 1, nz: Math.ceil((b.maxZ - b.minZ + 512) / 16) + 1 });
    grid.fill((x, z) => ground.heightAt(x, z));
    cover = new CoverMap({ land, grid, roadGap: gapAt, roadShore: () => 30, seed: 2611, treeLine: 640, texel: 16, treeReach: 220, clearings: [] });
    raster = build();
  }, 300_000);

  it('covers the cover map with heights of the drawn ground and four bytes a point', () => {
    expect(raster.cell).toBe(4);
    expect(raster.heights.length).toBe(raster.nx * raster.nz);
    expect(raster.mask.length).toBe(raster.nx * raster.nz * 4);
    const p = ground.road.sample(1000).position;
    const { o } = at(p.x + 30, p.z + 30);
    const x = raster.minX + (o % raster.nx) * raster.cell, z = raster.minZ + Math.floor(o / raster.nx) * raster.cell;
    expect(raster.heights[o]).toBeCloseTo(ground.heightAt(x, z), 4);
  });

  it('grows nothing on the road, in the water, on its border, in the kit\'s strips or in the tunnel\'s mouths', () => {
    let road = 0, water = 0, grows = 0;
    for (let k = 0; k < raster.nz; k++) {
      for (let i = 0; i < raster.nx; i++) {
        const o = k * raster.nx + i;
        const allowed = raster.mask[o * 4]!;
        if (i === 0 || k === 0 || i === raster.nx - 1 || k === raster.nz - 1) expect(allowed).toBe(0);
        if (raster.heights[o]! < 0) { expect(allowed).toBe(0); water++; }
        if (allowed > 0) grows++;
      }
    }
    for (let d = 0; d < ground.road.length; d += 7) {
      const f = ground.road.sample(d);
      for (const lat of [0, 2, ground.road.halfWidth]) {
        const p = { x: f.position.x + f.right.x * lat, z: f.position.z + f.right.z * lat };
        // (a raster point lies up to 0.71 of a cell from the road point)
        if (gapAt(p.x, p.z) > ground.bench - raster.cell * 0.75) continue;
        expect(raster.mask[at(p.x, p.z).o * 4]).toBe(0);
        road++;
      }
    }
    // the strip on the left from 300 to 420 m, 4.6 to 8 m out
    const strip = ground.road.sample(360);
    const sp = { x: strip.position.x - strip.right.x * 6.3, z: strip.position.z - strip.right.z * 6.3 };
    expect(raster.mask[at(sp.x, sp.z).o * 4]).toBe(0);
    // the middle of the tunnel, 10 m to the side
    const t = ground.road.sample((tunnel.from + tunnel.to) / 2);
    expect(raster.mask[at(t.position.x + t.right.x * 10, t.position.z + t.right.z * 10).o * 4]).toBe(0);
    expect(road).toBeGreaterThan(500);
    expect(water).toBeGreaterThan(1000);
    expect(grows / (raster.nx * raster.nz)).toBeGreaterThan(0.3);
  });

  it('marks the verge: full at the road\'s edge, none fourteen metres beyond it', () => {
    const f = ground.road.sample(1200);
    const near = at(f.position.x + f.right.x * (ground.bench + 1), f.position.z + f.right.z * (ground.bench + 1)).o;
    const far = at(f.position.x + f.right.x * (ground.bench + 22), f.position.z + f.right.z * (ground.bench + 22)).o;
    expect(raster.mask[near * 4 + 3]).toBeGreaterThan(180);
    expect(raster.mask[far * 4 + 3]).toBe(0);
  });

  it('is the same every time', () => {
    const again = build();
    expect(again.nx).toBe(raster.nx);
    let differ = 0;
    for (let i = 0; i < raster.mask.length; i++) if (again.mask[i] !== raster.mask[i]) differ++;
    expect(differ).toBe(0);
  }, 240_000);
});
