import { beforeAll, describe, expect, it, vi } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, SCENE_LAKE } from '../../src/config/scene-lake';
import { LakeGround } from '../../src/route/ground';
import { createLandform } from '../../src/route/landform';
import { buildRibbon, groundOffsets, pavementOffsets, type RibbonResult } from '../../src/route/road-ribbon';
import { buildGridTile, GridLevel, insideRect } from '../../src/route/terrain-grid';
import { depthMapData, waveNormalData } from '../../src/route/water';
import { placeLamps } from '../../src/route/lights';
import { createRoadPath, type CatmullRomRoadPath } from '../../src/world/road-path';

// These tests build the whole 5 km route: generous limits, so a busy machine does not fail them.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 });

describe('terrain grids', () => {
  const hill = (x: number, z: number): number => 30 * Math.sin(x / 90) + 0.05 * z + 12 * Math.cos(z / 60);

  it('interpolates its own triangles: exact at vertices, planar inside a triangle', () => {
    const g = new GridLevel({ minX: -40, minZ: 10, cell: 8, nx: 12, nz: 9 });
    g.fill(hill);
    for (let k = 0; k < g.nz; k++) for (let i = 0; i < g.nx; i++) expect(g.interp(g.x(i), g.z(k))).toBeCloseTo(hill(g.x(i), g.z(k)), 3);
    // the cell's diagonal runs from (i+1, k) to (i, k+1): its midpoint is the mean of those two corners
    const b = g.heights[1]!, c = g.heights[g.nx]!;
    expect(g.interp(g.x(0) + 4, g.z(0) + 4)).toBeCloseTo((b + c) / 2, 4);
    // clamped outside
    expect(g.interp(-1e4, -1e4)).toBeCloseTo(g.heights[0]!, 4);
  });

  it('joins a finer level to a coarser one: on its surface at the edge, untouched inside the band', () => {
    const coarse = new GridLevel({ minX: -320, minZ: -320, cell: 32, nx: 21, nz: 21 });
    coarse.fill(hill);
    const fine = new GridLevel({ minX: -96, minZ: -96, cell: 8, nx: 25, nz: 25 });
    fine.fill(hill);
    fine.joinTo(coarse, 40);
    const r = fine.rect;
    for (let k = 0; k < fine.nz; k++) {
      for (let i = 0; i < fine.nx; i++) {
        const x = fine.x(i), z = fine.z(k), h = fine.heights[k * fine.nx + i]!;
        const inside = insideRect(r, x, z);
        if (inside === 0) expect(h).toBeCloseTo(coarse.interp(x, z), 3);
        if (inside >= 40) expect(h).toBeCloseTo(hill(x, z), 3);
      }
    }
    coarse.sinkUnder(r, 64, 5);
    expect(coarse.sink[0]).toBe(0);
    expect(Math.max(...coarse.sink)).toBeCloseTo(5, 3);
  });

  it('builds tiles with valid triangles, leaves hidden cells out and hangs a skirt on the outer edge', () => {
    const g = new GridLevel({ minX: 0, minZ: 0, cell: 10, nx: 9, nz: 9 });
    g.fill(hill);
    const all = buildGridTile(g, 0, 8, 0, 8)!;
    expect(all.indices.length).toBe(8 * 8 * 6);
    const some = buildGridTile(g, 0, 8, 0, 8, { hidden: (i, k) => i < 4 && k < 4, skirt: 3 })!;
    expect(some.indices.length).toBeGreaterThan((64 - 16) * 6);
    const count = some.positions.length / 3;
    for (const idx of some.indices) expect(idx).toBeLessThan(count);
    for (let v = 0; v < count; v++) {
      expect(Number.isFinite(some.positions[v * 3 + 1]!)).toBe(true);
      expect(Math.hypot(some.normals[v * 3]!, some.normals[v * 3 + 1]!, some.normals[v * 3 + 2]!)).toBeCloseTo(1, 3);
    }
    // top faces look up
    const p = all.positions, ix = all.indices;
    for (let t = 0; t < ix.length; t += 3) {
      const a = ix[t]! * 3, b = ix[t + 1]! * 3, c = ix[t + 2]! * 3;
      const ny = (p[b + 2]! - p[a + 2]!) * (p[c]! - p[a]!) - (p[b]! - p[a]!) * (p[c + 2]! - p[a + 2]!);
      expect(ny).toBeGreaterThan(0);
    }
    expect(buildGridTile(g, 0, 8, 0, 8, { hidden: () => true })).toBeNull();
  });
});

describe('the road ribbon', () => {
  let road: CatmullRomRoadPath;
  let ground: LakeGround;
  let ribbon: RibbonResult;
  const { tunnel, viaduct } = LAKE_GENERATED;

  beforeAll(() => {
    road = createRoadPath(SCENE_LAKE.road);
    const land = createLandform(LAKE_LANDFORM);
    ground = new LakeGround(land, road, { halfWidth: road.halfWidth, shoulderWidth: SCENE_LAKE.road.shoulderWidth, tunnels: [tunnel], viaducts: [viaduct], level: 0 });
    // a coarse stand-in for the terrain grid the ribbon joins
    const b = ground.field.bounds;
    const grid = new GridLevel({ minX: b.minX - 96, minZ: b.minZ - 96, cell: 32, nx: Math.ceil((b.maxX - b.minX + 192) / 32) + 1, nz: Math.ceil((b.maxZ - b.minZ + 192) / 32) + 1 });
    grid.fill((x, z) => land.heightAt(x, z));
    ribbon = buildRibbon(road, ground, { rowStep: 4, chunkLength: 200, grid, tunnels: [tunnel], viaducts: [viaduct], enclosure: (d) => (d > tunnel.from && d < tunnel.to ? 1 : 0), solidCentre: () => false });
  }, 120_000);

  it('has columns that start at the paved edge and widen outward', () => {
    const p = pavementOffsets(3.4);
    expect(p[0]).toBe(-3.4);
    expect(p[p.length - 1]).toBe(3.4);
    expect(p).toContain(0);
    const g = groundOffsets(1.2);
    expect(g[0]).toBe(0);
    for (let i = 1; i < g.length; i++) expect(g[i]!).toBeGreaterThan(g[i - 1]!);
  });

  it('covers the whole road in chunks of finite, well-formed geometry', () => {
    expect(ribbon.chunks.length).toBeGreaterThan(10);
    expect(ribbon.chunks[0]!.from).toBe(0);
    expect(ribbon.chunks[ribbon.chunks.length - 1]!.to).toBeCloseTo(road.length, 3);
    let bad = 0;
    for (const c of ribbon.chunks) {
      for (const arrays of [c.asphalt, c.ground]) {
        if (!arrays) continue;
        const count = arrays.positions.length / 3;
        for (let i = 0; i < arrays.positions.length; i++) if (!Number.isFinite(arrays.positions[i]!)) bad++;
        for (let i = 0; i < arrays.normals.length; i += 3) if (!(Math.abs(Math.hypot(arrays.normals[i]!, arrays.normals[i + 1]!, arrays.normals[i + 2]!) - 1) < 1e-3)) bad++;
        for (const idx of arrays.indices) if (!(idx < count)) bad++;
      }
      expect(c.asphalt.road.length).toBe((c.asphalt.positions.length / 3) * 2);
      expect(c.ground!.surf.length).toBe((c.ground!.positions.length / 3) * 4);
    }
    expect(bad).toBe(0);
  }, 60_000);

  it('lays the pavement to the road: its width, its crown, facing up', () => {
    const c = ribbon.chunks[1]!;
    const cols = pavementOffsets(road.halfWidth).length;
    const p = c.asphalt.positions;
    const width = Math.hypot(p[(cols - 1) * 3]! - p[0]!, p[(cols - 1) * 3 + 2]! - p[2]!);
    expect(width).toBeCloseTo(road.halfWidth * 2, 2);
    const mid = Math.floor(cols / 2);
    expect(p[mid * 3 + 1]! - p[1]!).toBeCloseTo(0.065, 3);
    const ix = c.asphalt.indices;
    for (let t = 0; t < ix.length; t += 3) {
      const a = ix[t]! * 3, b = ix[t + 1]! * 3, d = ix[t + 2]! * 3;
      const ny = (p[b + 2]! - p[a + 2]!) * (p[d]! - p[a]!) - (p[b]! - p[a]!) * (p[d + 2]! - p[a + 2]!);
      expect(ny).toBeGreaterThan(0);
    }
  });

  it('gives the physics one mesh: the pavement everywhere, the ground beside it, triangles facing up', () => {
    const { positions, indices } = ribbon.collider;
    expect(indices.length / 3).toBeGreaterThan(20_000);
    let up = 0;
    for (let t = 0; t < indices.length; t += 3) {
      const a = indices[t]! * 3, b = indices[t + 1]! * 3, c = indices[t + 2]! * 3;
      if (!(c < positions.length && b < positions.length && a < positions.length)) throw new Error('collider index out of range');
      const ny = (positions[b + 2]! - positions[a + 2]!) * (positions[c]! - positions[a]!) - (positions[b]! - positions[a]!) * (positions[c + 2]! - positions[a + 2]!);
      if (ny > 0) up++;
    }
    expect(up / (indices.length / 3)).toBeGreaterThan(0.995);
    // the deck of the viaduct is in it: pavement vertices at the road's height mid-span
    const mid = road.sample((viaduct.from + viaduct.to) / 2).position;
    let nearest = Infinity;
    for (let i = 0; i < positions.length; i += 3) {
      const d = Math.hypot(positions[i]! - mid.x, positions[i + 2]! - mid.z);
      if (d < nearest && Math.abs(positions[i + 1]! - mid.y) < 0.2) nearest = d;
    }
    expect(nearest).toBeLessThan(4);
  }, 60_000);
});

describe('water and lights', () => {
  it('makes a wave map that tiles and holds unit normals', () => {
    const size = 64;
    const data = waveNormalData(size, 7);
    expect(data.length).toBe(size * size * 4);
    let rough = 0;
    for (let i = 0; i < size * size; i++) {
      const nx = data[i * 4]! / 127.5 - 1, ny = data[i * 4 + 1]! / 127.5 - 1;
      expect(nx * nx + ny * ny).toBeLessThan(1);
      rough += Math.abs(nx) + Math.abs(ny);
    }
    expect(rough / (size * size)).toBeGreaterThan(0.02);
    // the left and right columns continue each other as smoothly as neighbours inside do
    let seam = 0, inner = 0;
    for (let y = 0; y < size; y++) {
      seam += Math.abs(data[(y * size + size - 1) * 4]! - data[y * size * 4]!);
      inner += Math.abs(data[(y * size + 31) * 4]! - data[(y * size + 32) * 4]!);
    }
    expect(seam).toBeLessThan(inner * 3 + size * 4);
  });

  it('maps the depth of the lake', () => {
    const d = depthMapData({ minX: 0, maxX: 100, minZ: 0, maxZ: 100 }, 10, 10, 8, (x) => (x - 50) / 5);
    expect(d[0]).toBe(0);
    expect(d[9]).toBe(255);
    expect(d[6]!).toBeGreaterThan(0);
  });

  it('puts the far-shore lights above the ground and off the road', () => {
    const land = createLandform(LAKE_LANDFORM);
    const lamps = placeLamps({ land, height: (x, z) => land.heightAt(x, z), roadGap: () => 100, seed: 3 });
    expect(lamps.length).toBeGreaterThan(60);
    for (const l of lamps) {
      expect(l.position.y).toBeGreaterThan(land.heightAt(l.position.x, l.position.z) + 1);
      expect(l.radiance).toBeGreaterThan(1);
      expect(l.radius).toBeGreaterThan(0.1);
      expect(l.color).toMatch(/^#[0-9a-f]{6}$/);
    }
    expect(placeLamps({ land, height: (x, z) => land.heightAt(x, z), roadGap: () => 5, seed: 3 }).length).toBe(0);
    expect(placeLamps({ land, height: (x, z) => land.heightAt(x, z), roadGap: () => 100, seed: 3 })).toEqual(lamps);
  });
});
