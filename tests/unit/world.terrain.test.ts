import { describe, expect, it } from 'vitest';
import { SCENE_AUTUMN } from '../../src/config/scene-autumn';
import { createRoadPath } from '../../src/world/road-path';
import { CORRIDOR_WIDTH, FAR_GRID_SINK, TerrainModel } from '../../src/world/terrain-model';
import { asphaltHeight, asphaltOffsets, buildFarTile, buildRoadChunks, CROWN_DROP, groundOffsets, roadSurfaceAt } from '../../src/world/road-mesh';
import { createRng, fbm2, gradientNoise2, hash2 } from '../../src/world/noise';

const road = createRoadPath(SCENE_AUTUMN.road);
const terrain = new TerrainModel(road, SCENE_AUTUMN);

describe('noise', () => {
  it('is deterministic and bounded', () => {
    const a = createRng(42), b = createRng(42);
    for (let i = 0; i < 100; i++) expect(a()).toBe(b());
    for (let i = 0; i < 1000; i++) {
      const v = gradientNoise2(i * 0.37, i * 0.11, 3);
      expect(Math.abs(v)).toBeLessThanOrEqual(1.0001);
      expect(Math.abs(fbm2(i * 0.1, -i * 0.2, 9))).toBeLessThanOrEqual(1.0001);
      const h = hash2(i, -i, 1);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(1);
    }
  });
});

describe('TerrainModel', () => {
  it('bounds contain the road with a margin', () => {
    road.forEachPoint(10, (f) => {
      expect(f.px).toBeGreaterThan(terrain.bounds.minX + 200);
      expect(f.px).toBeLessThan(terrain.bounds.maxX - 200);
      expect(f.pz).toBeGreaterThan(terrain.bounds.minZ + 200);
      expect(f.pz).toBeLessThan(terrain.bounds.maxZ - 200);
    });
  });

  it('distance field matches RoadPath.closest', () => {
    for (let d = 0; d < road.length; d += 97) {
      const s = road.sample(d);
      for (const lat of [-17, 9]) {
        const x = s.position.x + s.right.x * lat, z = s.position.z + s.right.z * lat;
        expect(terrain.df.distanceAt(x, z)).toBeCloseTo(Math.abs(road.closest({ x, y: 0, z }).lateral), 0);
      }
    }
  });

  it('keeps the ground below the asphalt and continuous at the paved edge', () => {
    const hw = road.halfWidth;
    for (let d = 0; d < road.length; d += 53) {
      const s = road.sample(d);
      for (const lat of [-3, -1, 0, 2, 3.1]) {
        const x = s.position.x + s.right.x * lat, z = s.position.z + s.right.z * lat;
        expect(terrain.profileHeight(x, z, Math.abs(lat), s.position.y)).toBeLessThan(asphaltHeight(s.position.y, lat, hw) - 0.2);
      }
      const ex = s.position.x + s.right.x * hw, ez = s.position.z + s.right.z * hw;
      expect(terrain.profileHeight(ex, ez, hw, s.position.y)).toBeCloseTo(s.position.y - CROWN_DROP, 6);
    }
  });

  it('profile is finite and banks are walkable', () => {
    for (let d = 0; d < road.length; d += 31) {
      const s = road.sample(d);
      let prev = NaN;
      for (let o = road.halfWidth; o <= 60; o += 0.5) {
        const x = s.position.x + s.right.x * o, z = s.position.z + s.right.z * o;
        const h = terrain.profileHeight(x, z, o, s.position.y);
        expect(Number.isFinite(h)).toBe(true);
        if (!Number.isNaN(prev)) expect(Math.abs(h - prev) / 0.5).toBeLessThan(0.75);
        prev = h;
      }
    }
  }, 30000);

  it('far grid sinks under the corridor and matches the ground outside it', () => {
    const { df } = terrain;
    let sunk = 0, open = 0;
    for (let k = 0; k < df.nz; k += 7) {
      for (let i = 0; i < df.nx; i += 7) {
        const d = df.distance[k * df.nx + i]!;
        const x = terrain.bounds.minX + i * terrain.cell, z = terrain.bounds.minZ + k * terrain.cell;
        const h = terrain.farGridHeight(i, k);
        if (d < CORRIDOR_WIDTH - 10) { expect(h).toBeLessThan(terrain.heightAt(x, z) - FAR_GRID_SINK + 0.5); sunk++; }
        else if (!Number.isFinite(d) || d > CORRIDOR_WIDTH + 5) { expect(h).toBeCloseTo(terrain.heightAt(x, z), 3); open++; }
      }
    }
    expect(sunk).toBeGreaterThan(10);
    expect(open).toBeGreaterThan(100);
  });
});

describe('road mesh', () => {
  const chunks = buildRoadChunks(road, terrain, { spacing: 1.5, chunkLength: 100 });

  it('covers the whole loop in chunks that close seamlessly', () => {
    expect(chunks[0]!.from).toBe(0);
    expect(chunks.at(-1)!.to).toBeCloseTo(road.length, 6);
    for (let i = 1; i < chunks.length; i++) expect(chunks[i]!.from).toBeCloseTo(chunks[i - 1]!.to, 9);
    const first = chunks[0]!.asphalt.positions, last = chunks.at(-1)!.asphalt;
    const cols = asphaltOffsets(road.halfWidth).length;
    const lastRow = last.positions.length / 3 - cols;
    for (let c = 0; c < cols; c++) {
      for (let k = 0; k < 3; k++) expect(last.positions[(lastRow + c) * 3 + k]).toBeCloseTo(first[c * 3 + k]!, 3);
    }
  });

  it('asphalt follows RoadPath with an up-facing crowned surface', () => {
    for (const ch of chunks) {
      const { positions, normals, uvs } = ch.asphalt;
      for (let v = 0; v < uvs.length / 2; v += 17) {
        const p = roadSurfaceAt(road, uvs[v * 2 + 1]!, uvs[v * 2]!);
        expect(positions[v * 3]).toBeCloseTo(p.x, 3);
        expect(positions[v * 3 + 1]).toBeCloseTo(p.y, 3);
        expect(positions[v * 3 + 2]).toBeCloseTo(p.z, 3);
        expect(normals[v * 3 + 1]).toBeGreaterThan(0.98);
      }
    }
  }, 30000);

  it('ground ribbons face up, carry road distance and have no NaNs', () => {
    let tris = 0;
    for (const ch of chunks) {
      const { positions, normals, roadDistance, indices } = ch.ground;
      tris += indices.length / 3;
      let finite = true;
      for (let i = 0; i < positions.length; i++) finite &&= Number.isFinite(positions[i]);
      expect(finite).toBe(true);
      let minD = Infinity, minNy = Infinity;
      for (let v = 0; v < roadDistance.length; v++) {
        minD = Math.min(minD, roadDistance[v]!);
        if (roadDistance[v]! < CORRIDOR_WIDTH - 1) minNy = Math.min(minNy, normals[v * 3 + 1]!);
      }
      expect(minD).toBeGreaterThanOrEqual(road.halfWidth - 1e-6);
      expect(minNy).toBeGreaterThan(0.5);
    }
    console.info(`[road mesh] ${chunks.length} chunks, ground triangles ${tris}, asphalt triangles ${chunks.reduce((s, c) => s + c.asphalt.indices.length / 3, 0)}`);
    expect(groundOffsets(road.halfWidth, SCENE_AUTUMN.road.shoulderWidth)[0]).toBe(road.halfWidth);
  }, 30000);

  it('far tiles skip cells hidden under the corridor', () => {
    const { df } = terrain;
    const tile = buildFarTile(terrain, 0, Math.min(32, df.nx - 1), 0, Math.min(32, df.nz - 1));
    expect(tile).not.toBeNull();
    for (let v = 0; v < tile!.normals.length / 3; v++) expect(tile!.normals[v * 3 + 1]).toBeGreaterThan(0.3);
  });
});
