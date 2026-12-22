import { describe, expect, it } from 'vitest';
import { SCENE_AUTUMN } from '../../src/config/scene-autumn';
import { createRoadPath } from '../../src/world/road-path';
import { TerrainModel } from '../../src/world/terrain-model';
import { placeRoadsideSigns, scatterAlongRoad } from '../../src/world/groundcover-placement';
import { asphaltHeight } from '../../src/world/road-mesh';

const road = createRoadPath(SCENE_AUTUMN.road);
const terrain = new TerrainModel(road, SCENE_AUTUMN);

describe('ground cover scatter', () => {
  const hw = road.halfWidth;
  const litter = scatterAlongRoad(road, terrain, {
    bands: [{ from: hw + 0.2, to: hw + 2.2, density: 3 }, { from: 0.5, to: hw - 0.5, density: 0.2 }],
    kinds: 6, scale: [0.1, 0.15], maxTilt: 0.3, onAsphalt: true, seed: 11,
  });

  it('chunks the loop and keeps items within their bands', () => {
    expect(litter.chunks.length).toBe(Math.round(road.length / 100));
    let n = 0;
    for (const c of litter.chunks) {
      for (const it of c.items.slice(0, 50)) {
        const r = road.closest({ x: it.x, y: 0, z: it.z });
        const d = Math.abs(r.lateral);
        expect(d).toBeGreaterThan(0.45);
        expect(d).toBeLessThan(hw + 2.25);
        expect(it.kind).toBeGreaterThanOrEqual(0);
        expect(it.kind).toBeLessThan(6);
        // leaves on the asphalt lie on its crowned surface
        if (d < hw - 0.6) expect(it.y).toBeCloseTo(asphaltHeight(road.sample(r.distance).position.y, r.lateral, hw) + 0.004, 2);
        n++;
      }
    }
    expect(n).toBeGreaterThan(500);
    expect(litter.total).toBe(litter.chunks.reduce((s, c) => s + c.items.length, 0));
  }, 30000);
});

describe('roadside signs', () => {
  const signs = placeRoadsideSigns(road, terrain, 1977);

  it('places chevrons for both directions and delineator posts', () => {
    const chevrons = signs.filter((s) => s.type === 'chevron');
    const posts = signs.filter((s) => s.type === 'post');
    expect(chevrons.length).toBeGreaterThan(2);
    expect(chevrons.length % 2).toBe(0);
    expect(posts.length).toBeGreaterThan(20);
    for (const s of signs) {
      const d = Math.abs(road.closest({ x: s.x, y: 0, z: s.z }).lateral);
      expect(d).toBeGreaterThan(road.halfWidth + 0.8);
      expect(d).toBeLessThan(road.halfWidth + 2);
    }
  });

  it('turns chevron faces toward approaching traffic', () => {
    for (const s of signs.filter((x) => x.type === 'chevron')) {
      const c = road.closest({ x: s.x, y: 0, z: s.z });
      const t = road.sample(c.distance).tangent;
      const face = { x: Math.sin(s.yaw), z: Math.cos(s.yaw) };
      // a right-side sign (lateral > 0) serves forward traffic: it faces against the tangent
      const along = face.x * t.x + face.z * t.z;
      expect(c.lateral > 0 ? along < -0.9 : along > 0.9).toBe(true);
    }
  });
});
