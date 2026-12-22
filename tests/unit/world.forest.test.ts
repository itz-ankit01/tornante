import { describe, expect, it } from 'vitest';
import { SCENE_AUTUMN } from '../../src/config/scene-autumn';
import { createRoadPath } from '../../src/world/road-path';
import { TerrainModel } from '../../src/world/terrain-model';
import { beechVariantParams, generateBeech, triangleCount } from '../../src/world/forest/beech';
import { placeForest } from '../../src/world/forest/placement';
import { bucketOrder, lodCoverage, lodStateCpu } from '../../src/world/forest/lod';
import { noiseChannels, periodicNoise } from '../../src/world/materials/noise-texture';

const road = createRoadPath(SCENE_AUTUMN.road);
const terrain = new TerrainModel(road, SCENE_AUTUMN);

describe('procedural beech', () => {
  const canopy = generateBeech(beechVariantParams(0, 1977, 2));
  const young = generateBeech(beechVariantParams(0, 1977, 2, true));

  it('is deterministic for a seed', () => {
    const again = generateBeech(beechVariantParams(0, 1977, 2));
    expect(again.lod0.positions.length).toBe(canopy.lod0.positions.length);
    expect(again.lod0.positions.every((v, i) => v === canopy.lod0.positions[i])).toBe(true);
  });

  it('is a tall forest beech with a high crown, and a short young understory tree', () => {
    let maxY = -Infinity, minY = Infinity;
    for (let i = 1; i < canopy.lod0.positions.length; i += 3) { maxY = Math.max(maxY, canopy.lod0.positions[i]!); minY = Math.min(minY, canopy.lod0.positions[i]!); }
    expect(maxY).toBeGreaterThan(22);
    expect(maxY).toBeLessThan(40);
    expect(minY).toBeLessThan(0); // trunk sunk into the ground
    expect(canopy.crownCenter[1]).toBeGreaterThan(canopy.height * 0.5);
    expect(young.height).toBeLessThan(13);
  });

  it('keeps triangle budgets per level and splits bark from leaf cards', () => {
    for (const v of [canopy, young]) {
      expect(triangleCount(v.lod0)).toBeLessThan(7000);
      expect(triangleCount(v.lod1)).toBeLessThan(triangleCount(v.lod0) * 0.3);
      for (const lod of [v.lod0, v.lod1]) {
        expect(lod.barkIndexCount % 3).toBe(0);
        expect(lod.barkIndexCount).toBeGreaterThan(0);
        expect(lod.indices.length).toBeGreaterThan(lod.barkIndexCount);
        // bark triangles use bark vertices (kind 0), leaf triangles leaf vertices (kind 1)
        for (let i = 0; i < lod.indices.length; i += 97) {
          const kind = lod.treeA[lod.indices[i]! * 4]!;
          expect(kind).toBe(i < lod.barkIndexCount ? 0 : 1);
        }
      }
    }
    console.info(`[beech] canopy LOD0 ${triangleCount(canopy.lod0)} / LOD1 ${triangleCount(canopy.lod1)} tris; young LOD0 ${triangleCount(young.lod0)} / LOD1 ${triangleCount(young.lod1)}`);
  });

  it('has unit normals and finite attributes', () => {
    const { normals, treeA, treeB } = canopy.lod0;
    for (let i = 0; i < normals.length; i += 3 * 31) expect(Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!)).toBeCloseTo(1, 3);
    for (const a of [treeA, treeB]) for (let i = 0; i < a.length; i += 13) expect(Number.isFinite(a[i])).toBe(true);
  });
});

describe('forest placement', () => {
  const trees = placeForest(road, terrain, SCENE_AUTUMN.forest, { variants: 4, understoryVariants: 2, understoryDensity: 160 });

  it('keeps the road corridor clear and sits trees on the ground', () => {
    for (let i = 0; i < trees.count; i += 7) {
      const d = Math.abs(road.closest({ x: trees.x[i]!, y: 0, z: trees.z[i]! }).lateral);
      expect(d).toBeGreaterThan(SCENE_AUTUMN.forest.corridor - 0.35);
      expect(Math.abs(trees.y[i]! - (terrain.heightAt(trees.x[i]!, trees.z[i]!) - 0.12))).toBeLessThan(1e-4);
    }
  }, 30000);

  it('lines the road more densely than the open forest, with canopy and understory variants', () => {
    // band areas from the distance-field grid (each node stands for cell² m²)
    const { df, cell } = terrain;
    const area = (lo: number, hi: number): number => {
      let n = 0;
      for (let i = 0; i < df.distance.length; i++) if (df.distance[i]! >= lo && df.distance[i]! < hi) n++;
      return n * cell * cell;
    };
    const count = (lo: number, hi: number, canopyOnly: boolean): number => {
      let n = 0;
      for (let i = 0; i < trees.count; i++) if (trees.roadDistance[i]! >= lo && trees.roadDistance[i]! < hi && (!canopyOnly || trees.variant[i]! < 4)) n++;
      return n;
    };
    const lining = count(SCENE_AUTUMN.forest.corridor, 9, true) / area(SCENE_AUTUMN.forest.corridor, 9);
    const open = count(40, 80, true) / area(40, 80);
    let understory = 0;
    for (let i = 0; i < trees.count; i++) if (trees.variant[i]! >= 4) understory++;
    console.info(`[forest] ${trees.count} trees (${understory} understory); canopy density lining ${(lining * 1e4).toFixed(0)}/ha vs open ${(open * 1e4).toFixed(0)}/ha`);
    expect(lining).toBeGreaterThan(open * 1.2);
    expect(understory).toBeGreaterThan(trees.count * 0.1);
    expect(trees.count).toBeGreaterThan(10000);
  }, 30000);

  it('turns the lining trees toward the road (local +X)', () => {
    let checked = 0, facing = 0;
    for (let i = 0; i < trees.count && checked < 400; i++) {
      if (trees.roadDistance[i]! > 8.5) continue;
      const c = road.closest({ x: trees.x[i]!, y: 0, z: trees.z[i]! });
      const s = road.sample(c.distance);
      const toRoad = { x: s.position.x - trees.x[i]!, z: s.position.z - trees.z[i]! };
      const yaw = trees.yaw[i]!;
      const localX = { x: Math.cos(yaw), z: -Math.sin(yaw) };
      if (localX.x * toRoad.x + localX.z * toRoad.z > 0) facing++;
      checked++;
    }
    expect(facing / checked).toBeGreaterThan(0.95);
  });

  it('is deterministic', () => {
    const again = placeForest(road, terrain, SCENE_AUTUMN.forest, { variants: 4, understoryVariants: 2, understoryDensity: 160 });
    expect(again.count).toBe(trees.count);
    expect(again.x[123]).toBe(trees.x[123]);
  });
});

describe('forest LOD', () => {
  const t = { lod0: 42, lod1: 125, band: 10 };

  it('cross-fades levels with complementary coverage and no gaps', () => {
    for (let d = 0; d < 400; d += 0.5) {
      const cutoff = 300;
      const cov = lodCoverage(lodStateCpu(t, 0, d, cutoff)) + lodCoverage(lodStateCpu(t, 1, d, cutoff)) + lodCoverage(lodStateCpu(t, 2, d, cutoff));
      if (d < cutoff - t.band) expect(cov).toBeCloseTo(1, 6);
    }
    expect(lodStateCpu(t, 0, 10, 300)).toBe(1);
    expect(lodStateCpu(t, 1, 10, 300)).toBe(-2);
    expect(lodStateCpu(t, 2, 500, 300)).toBe(-2);
  });

  it('orders instances front to back', () => {
    const dist = Float32Array.from([50, 3, 120, 7, 80, 1]);
    const order = Array.from(bucketOrder(dist, dist.length, 130, 26).subarray(0, dist.length));
    const sorted = order.map((i) => dist[i]!);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i]!).toBeGreaterThanOrEqual(sorted[i - 1]! - 5);
    expect(new Set(order).size).toBe(dist.length);
  });
});

describe('material noise texture', () => {
  it('tiles seamlessly and spans the value range', () => {
    for (const [u, v] of [[0.13, 0.71], [0.5, 0.02], [0.99, 0.37]] as const) {
      expect(periodicNoise(u, v, 8, 3)).toBeCloseTo(periodicNoise(u + 1, v, 8, 3), 6);
      expect(periodicNoise(u, v, 8, 3)).toBeCloseTo(periodicNoise(u, v + 1, 8, 3), 6);
    }
    const data = noiseChannels(64, 5);
    let min = 255, max = 0;
    for (let i = 0; i < data.length; i += 4) { min = Math.min(min, data[i]!); max = Math.max(max, data[i]!); }
    expect(max - min).toBeGreaterThan(120);
  });
});
