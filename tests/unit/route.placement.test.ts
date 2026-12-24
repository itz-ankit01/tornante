import { beforeAll, describe, expect, it, vi } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, SCENE_LAKE } from '../../src/config/scene-lake';
import type { FloraSpecies } from '../../src/flora/types';
import { CoverMap } from '../../src/route/cover';
import { LakeGround } from '../../src/route/ground';
import { createLandform } from '../../src/route/landform';
import { placeFlora, speciesGroups, type PlacementInput, type PlacementResult } from '../../src/route/placement';
import { GridLevel } from '../../src/route/terrain-grid';
import { createRoadPath } from '../../src/world/road-path';

// These tests build the whole 5 km route: generous limits, so a busy machine does not fail them.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 });

const sp = (id: string, kind: FloraSpecies['kind'], tags: string[], radius = 1): FloraSpecies => ({ id, kind, tags, height: kind === 'tree' ? 14 : 0.5, radius, colliderRadius: kind === 'tree' ? 0.3 : 0, triangles: 1000 });
const LIBRARY: FloraSpecies[] = [
  sp('fir', 'tree', ['conifer', 'tall'], 2.5), sp('fir-young', 'tree', ['conifer', 'young'], 2), sp('birch', 'tree', ['broadleaf', 'birch'], 3), sp('oak', 'tree', ['broadleaf', 'oak'], 5),
  sp('birch-young', 'sapling', ['broadleaf', 'birch', 'young']), sp('bush', 'shrub', ['shrub']), sp('ivy', 'shrub', ['ivy', 'hanging']),
  sp('fern', 'plant', ['fern']), sp('grass', 'grass', ['grass']), sp('flower', 'plant', ['flower']), sp('nettle', 'plant', ['undergrowth']),
  sp('boulder', 'rock', ['rock', 'boulder'], 1.6), sp('stone', 'rock', ['rock', 'stone'], 0.5),
];

describe('species groups', () => {
  it('sorts a library into the groups of the planting', () => {
    const { groups, borrowed } = speciesGroups(LIBRARY);
    expect(groups.conifer.map((s) => s.id)).toEqual(['fir']);
    expect(groups.coniferYoung.map((s) => s.id)).toEqual(['fir-young']);
    expect(groups.birch.map((s) => s.id)).toEqual(['birch']);
    expect(groups.broadleaf.map((s) => s.id)).toEqual(['oak']);
    expect(groups.shrub.map((s) => s.id)).toEqual(['bush']); // ivy hangs on rock: it is not scattered
    expect(groups.herb.map((s) => s.id)).toEqual(['nettle']);
    expect(groups.boulder.map((s) => s.id)).toEqual(['boulder']);
    expect(groups.stone.map((s) => s.id)).toEqual(['stone']);
    expect(borrowed).toEqual({});
  });

  it('borrows from the nearest relative when a group is empty', () => {
    const { groups, borrowed } = speciesGroups([sp('fir-young', 'tree', ['conifer', 'young']), sp('fern', 'plant', ['fern']), sp('rock', 'rock', ['rock', 'boulder'], 1.5)]);
    expect(groups.conifer[0]!.id).toBe('fir-young');
    expect(groups.broadleaf[0]!.id).toBe('fir-young');
    expect(groups.grass[0]!.id).toBe('fern');
    expect(groups.stone[0]!.id).toBe('rock');
    expect(borrowed.broadleaf).toBeDefined();
    expect(groups.shrub).toEqual([]);
  });
});

describe('the planting of the lake route', () => {
  let ground: LakeGround;
  let cover: CoverMap;
  let placed: PlacementResult;
  const { tunnel, viaduct } = LAKE_GENERATED;
  const keepOut = [{ from: 300, to: 420, side: -1 as const, inner: 4.6, outer: 8 }];

  const run = (extra: Partial<PlacementInput> = {}): PlacementResult =>
    placeFlora({
      ground, cover, species: LIBRARY, keepOut, tunnels: [tunnel], viaducts: [viaduct], seed: 2611, density: 0.5, treeReach: 220,
      surface: (x, z) => ground.heightAt(x, z),
      roadGap: (x, z) => ground.field.nearest(x, z, 240)?.gap ?? 1e9,
      ...extra,
    });

  beforeAll(() => {
    const road = createRoadPath(SCENE_LAKE.road);
    const land = createLandform(LAKE_LANDFORM);
    ground = new LakeGround(land, road, { halfWidth: road.halfWidth, shoulderWidth: SCENE_LAKE.road.shoulderWidth, tunnels: [tunnel], viaducts: [viaduct], level: 0 });
    const b = ground.field.bounds;
    const grid = new GridLevel({ minX: b.minX - 256, minZ: b.minZ - 256, cell: 16, nx: Math.ceil((b.maxX - b.minX + 512) / 16) + 1, nz: Math.ceil((b.maxZ - b.minZ + 512) / 16) + 1 });
    grid.fill((x, z) => ground.heightAt(x, z));
    cover = new CoverMap({ land, grid, roadGap: (x, z) => ground.field.nearest(x, z, 240)?.gap ?? 1e9, roadShore: () => 30, seed: 2611, treeLine: 640, texel: 16, treeReach: 220, clearings: [] });
    placed = run();
  }, 240_000);

  it('maps broadleaf wood low at the south end and conifers on the north-east descent', () => {
    const [bx, bz] = ground.land.pointAt((95 * Math.PI) / 180, 260);
    const south = cover.sample(bx, bz);
    const [cxn, czn] = ground.land.pointAt((300 * Math.PI) / 180, 260);
    const north = cover.sample(cxn, czn);
    expect(south.broadleaf).toBeGreaterThan(south.conifer);
    expect(north.conifer).toBeGreaterThan(north.broadleaf);
    // nothing in the lake, nothing outside the map
    expect(cover.sample(LAKE_LANDFORM.lake.cx, LAKE_LANDFORM.lake.cz)).toMatchObject({ broadleaf: 0, conifer: 0 });
    expect(cover.sample(1e5, 1e5)).toMatchObject({ broadleaf: 0, conifer: 0, planted: 0 });
  });

  it('plants every layer, in chunks, the same way every time', () => {
    const { stats, chunks } = placed;
    expect(stats.trees).toBeGreaterThan(2000);
    expect(stats.understorey).toBeGreaterThan(500);
    expect(stats.plants).toBeGreaterThan(3000);
    expect(stats.rocks).toBeGreaterThan(50);
    expect(chunks.size).toBe(stats.chunks);
    expect(chunks.size).toBeGreaterThan(100);
    const again = run();
    expect(again.stats).toEqual(stats);
    const key = [...chunks.keys()][7]!;
    expect(again.chunks.get(key)![0]!.transforms).toEqual(chunks.get(key)![0]!.transforms);
    for (const id of ['fir', 'birch', 'oak', 'fern', 'grass', 'flower', 'boulder']) expect(stats.bySpecies[id]).toBeGreaterThan(0);
    expect(stats.bySpecies.ivy).toBeUndefined();
  }, 240_000);

  it('keeps everything off the road, out of the water, the tunnel and the kit\'s strips', () => {
    const road = ground.road;
    const hw = road.halfWidth;
    let checked = 0;
    for (const batches of placed.chunks.values()) {
      for (const batch of batches) {
        const tree = batch.species === 'fir' || batch.species === 'fir-young' || batch.species === 'birch' || batch.species === 'oak';
        expect(batch.transforms.length % 5).toBe(0);
        expect(batch.normals!.length).toBe((batch.transforms.length / 5) * 3);
        for (let i = 0; i < batch.transforms.length; i += 5 * 7) {
          const x = batch.transforms[i]!, y = batch.transforms[i + 1]!, z = batch.transforms[i + 2]!, scale = batch.transforms[i + 4]!;
          expect(Number.isFinite(x + y + z)).toBe(true);
          expect(scale).toBeGreaterThan(0.2);
          expect(scale).toBeLessThan(2.5);
          // not in the lake (stones at the water's edge lie half in it)
          expect(ground.heightAt(x, z)).toBeGreaterThan(/^(rock|boulder|stone)/.test(batch.species) ? -0.7 : 0.4);
          const b = ground.field.nearest(x, z, 60);
          if (b) {
            // (on the hill over the tunnel, above the bore's roof: 7.3 m)
            const above = b.distance > tunnel.from && b.distance < tunnel.to && y > b.y + 7.3;
            if (!above) expect(b.gap).toBeGreaterThan(tree ? hw + 2.8 : ground.bench + 0.15);
            if (b.distance > tunnel.from && b.distance < tunnel.to && !above) expect(b.gap).toBeGreaterThan(10);
            if (b.distance > 301 && b.distance < 419 && b.lateral < 0) expect(b.gap < 4.5 || b.gap > 8.1).toBe(true);
          }
          checked++;
        }
      }
    }
    expect(checked).toBeGreaterThan(1000);
  }, 240_000);

  it('plants the autumn evening as the open wood it was: no extra trees, the verge plants, bushes added under the firs', () => {
    const autumn = run({ surroundings: 'autumn' });
    expect(autumn.stats.understorey).toBeGreaterThan(1500);
    expect(autumn.stats.bySpecies['fir-young']!).toBeGreaterThan(100);
    expect(autumn.stats.trees).toBeLessThan(placed.stats.trees); // no extra wood edge over the road
    expect(autumn.stats.trees).toBeGreaterThan(2000);
    expect(autumn.stats.plants).toBe(placed.stats.plants);
  }, 240_000);

  it('lets small plants grow in gardens, but no trees there and nothing on paved ground', () => {
    const plot = { from: 1240, to: 1300, side: -1 as const, inner: 0, outer: 30 };
    const inPlot = (r: PlacementResult): { trees: number; small: number } => {
      const n = { trees: 0, small: 0 };
      for (const batches of r.chunks.values()) for (const b of batches) for (let i = 0; i < b.transforms.length; i += 5) {
        const near = ground.field.nearest(b.transforms[i]!, b.transforms[i + 2]!, 60);
        if (!near || near.lateral > 0 || near.gap > 29 || near.distance < 1245 || near.distance > 1295) continue;
        if (['fern', 'grass', 'flower', 'nettle'].includes(b.species)) n.small++; else n.trees++;
      }
      return n;
    };
    const garden = inPlot(run({ plots: [plot] }));
    expect(garden.trees).toBe(0);
    expect(garden.small).toBeGreaterThan(10);
    expect(inPlot(run({ plots: [plot], paved: () => 1 })).small).toBe(0);
  }, 240_000);
});
