import { beforeAll, describe, expect, it, vi } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, SCENE_LAKE } from '../../src/config/scene-lake';
import { CoverMap } from '../../src/route/cover';
import { layoutFarTrees, type FarTreeLayout } from '../../src/route/far-trees';
import { LakeGround } from '../../src/route/ground';
import { createLandform, type Landform } from '../../src/route/landform';
import { GridLevel } from '../../src/route/terrain-grid';
import { createRoadPath } from '../../src/world/road-path';

// These tests build the whole 5 km route: generous limits, so a busy machine does not fail them.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 });

const TREE_LINE = 640;

describe('the far woods of the lake route', () => {
  let land: Landform;
  let inner: GridLevel;
  let outer: GridLevel;
  let cover: CoverMap;
  let layout: FarTreeLayout;
  const run = (cellIn: number): FarTreeLayout => layoutFarTrees({ inner, outer, cover, level: 0, treeLine: TREE_LINE, seed: 2611, cellIn, cellOut: cellIn * 1.8 });

  beforeAll(() => {
    const { tunnel, viaduct } = LAKE_GENERATED;
    const road = createRoadPath(SCENE_LAKE.road);
    land = createLandform(LAKE_LANDFORM);
    const ground = new LakeGround(land, road, { halfWidth: road.halfWidth, shoulderWidth: SCENE_LAKE.road.shoulderWidth, tunnels: [tunnel], viaducts: [viaduct], level: 0 });
    const b = ground.field.bounds;
    inner = new GridLevel({ minX: b.minX - 256, minZ: b.minZ - 256, cell: 16, nx: Math.ceil((b.maxX - b.minX + 512) / 16) + 1, nz: Math.ceil((b.maxZ - b.minZ + 512) / 16) + 1 });
    inner.fill((x, z) => ground.heightAt(x, z));
    outer = new GridLevel({ minX: -2688, minZ: -2688, cell: 64, nx: 85, nz: 85 });
    outer.fill((x, z) => land.heightAt(x, z));
    const roadGap = (x: number, z: number): number => ground.field.nearest(x, z, 240)?.gap ?? 1e9;
    cover = new CoverMap({ land, grid: inner, roadGap, roadShore: () => 30, seed: 2611, treeLine: TREE_LINE, texel: 16, treeReach: 220, clearings: [] });
    layout = run(14);
  }, 240_000);

  it('covers the slopes inside the cover map and beyond it', () => {
    expect(layout.trees).toBeGreaterThan(8000);
    expect(layout.inside).toBeGreaterThan(2500);
    expect(layout.trees - layout.inside).toBeGreaterThan(4000);
    expect(layout.chunks.reduce((n, c) => n + c.count, 0)).toBe(layout.trees);
    expect(layout.chunks.length).toBeGreaterThan(8);
    expect(layout.chunks.length).toBeLessThan(49);
  });

  it('stands every card on dry ground under the tree line, inside its chunk', () => {
    const cov = { broadleaf: 0, conifer: 0, bare: 0, planted: 0 };
    let bad = 0, inMap = 0, hidden = 0, broadleaf = 0;
    const r = cover.rect;
    for (const c of layout.chunks) {
      expect(c.a.length).toBe(c.count * 4);
      expect(c.b.length).toBe(c.count * 4);
      for (let i = 0; i < c.count; i++) {
        const x = c.a[i * 4]!, y = c.a[i * 4 + 1]!, z = c.a[i * 4 + 2]!, height = c.a[i * 4 + 3]!;
        const half = c.b[i * 4]!, kind = c.b[i * 4 + 1]!, tint = c.b[i * 4 + 2]!, planted = c.b[i * 4 + 3]!;
        if (!(height > 6 && height < 30) || !(half > 1 && half < 9) || !(tint >= 0 && tint <= 1)) bad++;
        if (kind !== 0 && kind !== 1) bad++;
        if (planted !== 0 && planted !== 1) bad++;
        if (y < 0.3 || y > TREE_LINE + 120) bad++;
        if (Math.hypot(x - c.cx, y - c.cy, z - c.cz) > c.radius) bad++;
        const inside = x > r.minX && x < r.maxX && z > r.minZ && z < r.maxZ;
        if (inside) {
          inMap++;
          cover.sample(x, z, cov);
          if (cov.broadleaf + cov.conifer < 0.05) bad++;
          if (Math.abs(inner.interp(x, z) - 0.4 - y) > 1e-3) bad++;
        } else {
          // outside the map: firs only, shown at any distance, on the middle grid's surface
          if (kind !== 0 || planted !== 0) bad++;
          if (Math.abs(outer.interp(x, z) - 0.5 - y) > 1e-3) bad++;
        }
        hidden += planted;
        broadleaf += kind;
      }
    }
    expect(bad).toBe(0);
    expect(inMap).toBe(layout.inside);
    // some cards stand where real trees are planted (shown only from afar), some where none are
    expect(hidden).toBeGreaterThan(300);
    expect(hidden).toBeLessThan(layout.inside);
    // both kinds of wood are there
    expect(broadleaf).toBeGreaterThan(200);
    expect(broadleaf).toBeLessThan(layout.inside);
  });

  it('is deterministic and thins with a wider lattice', () => {
    const again = run(14);
    expect(again.trees).toBe(layout.trees);
    expect(again.chunks.length).toBe(layout.chunks.length);
    expect(Array.from(again.chunks[0]!.a.subarray(0, 64))).toEqual(Array.from(layout.chunks[0]!.a.subarray(0, 64)));
    const sparse = run(22);
    expect(sparse.trees).toBeLessThan(layout.trees * 0.6);
    expect(sparse.trees).toBeGreaterThan(layout.trees * 0.25);
  });
});
