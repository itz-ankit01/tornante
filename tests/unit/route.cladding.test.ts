import { beforeAll, describe, expect, it, vi } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, SCENE_LAKE } from '../../src/config/scene-lake';
import { createDressingPlan, cutProfile } from '../../src/dressing';
import { CLADDING_CHUNK, claddingChunks, CLIFF_FRONTS, layoutCladding, type CladFace, type CladPiece } from '../../src/route/cladding';
import { LakeGround } from '../../src/route/ground';
import { createLandform } from '../../src/route/landform';
import { createRoadPath } from '../../src/world/road-path';

// builds the whole route: generous limits, so a busy machine does not fail it
vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 });

describe('scanned cliffs along the cut faces', () => {
  const road = createRoadPath(SCENE_LAKE.road);
  let faces: CladFace[];
  let pieces: CladPiece[];
  const front = (id: string) => CLIFF_FRONTS.find((f) => f.id === id)!;
  const halfOf = (p: CladPiece): number => ((front(p.species).x1 - front(p.species).x0) / 2) * p.scale;
  let layout: (has?: (id: string) => boolean) => CladPiece[];

  beforeAll(() => {
    const land = createLandform(LAKE_LANDFORM);
    const { tunnel, viaduct } = LAKE_GENERATED;
    const ground = new LakeGround(land, road, { halfWidth: road.halfWidth, shoulderWidth: SCENE_LAKE.road.shoulderWidth, tunnels: [tunnel], viaducts: [viaduct], level: land.level });
    const plan = createDressingPlan(road, 2611, { scene: 'mountain', relief: ground.relief, shoulderWidth: SCENE_LAKE.road.shoulderWidth, designSpeedKmh: 70, viaducts: [viaduct], tunnels: [tunnel], dryStoneWalls: false, rules: { railRadius: 42 } });
    faces = plan.rockFaces.map((r) => ({ ...r, heightAt: (d: number) => cutProfile(ground.relief, road.wrap(d), r.side, r.offset).height }));
    layout = (has = () => true) => layoutCladding({ faces, frameAt: (d, out) => road.frameAt(road.wrap(d), out as never), surface: (x, z) => ground.heightAt(x, z), has, seed: 2611 });
    pieces = layout();
  });

  it('covers most of every face that is high enough to read as rock', () => {
    let high = 0, covered = 0;
    faces.forEach((f, i) => {
      let h = 0, c = 0;
      for (let d = f.from + 1; d < f.to - 1; d += 1) {
        if (f.heightAt(d) < 2) continue;
        h++;
        if (pieces.some((p) => p.face === i && d > p.seenFrom && d < p.seenTo)) c++;
      }
      high += h; covered += c;
    });
    expect(covered / high).toBeGreaterThan(0.85);
  });

  it('keeps every scan inside its face, off the road and out of the tunnel', () => {
    expect(pieces.length).toBeGreaterThan(40);
    const { tunnel } = LAKE_GENERATED;
    for (const p of pieces) {
      const f = faces[p.face]!;
      expect(p.distance - halfOf(p)).toBeGreaterThan(f.from - 1.6);
      expect(p.distance + halfOf(p)).toBeLessThan(f.to + 1.6);
      const d = road.wrap(p.distance);
      expect(d > tunnel.from && d < tunnel.to).toBe(false);
      expect(p.scale).toBeGreaterThan(0.3);
    }
  });

  it('is the same for the same seed, has no pieces without its scans, and goes in chunks of its own', () => {
    expect(layout()).toEqual(pieces);
    expect(layout(() => false)).toEqual([]);
    const chunks = claddingChunks(pieces, 2611);
    let n = 0;
    for (const [id, batches] of chunks) {
      expect(id.startsWith(CLADDING_CHUNK)).toBe(true);
      for (const b of batches) n += b.transforms.length / 5;
    }
    expect(n).toBe(pieces.length);
  });
});
