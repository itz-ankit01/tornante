import { beforeAll, describe, expect, it, vi } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, SCENE_LAKE } from '../../src/config/scene-lake';
import { CORRIDOR, LakeGround } from '../../src/route/ground';
import { createLandform } from '../../src/route/landform';
import { RoadField } from '../../src/route/road-field';
import { createRoadPath, type CatmullRomRoadPath } from '../../src/world/road-path';

// These tests build the whole 5 km route: generous limits, so a busy machine does not fail them.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 });

let road: CatmullRomRoadPath;
let ground: LakeGround;
const { tunnel, viaduct } = LAKE_GENERATED;
const hw = SCENE_LAKE.road.laneWidth;

beforeAll(() => {
  road = createRoadPath(SCENE_LAKE.road);
  ground = new LakeGround(createLandform(LAKE_LANDFORM), road, { halfWidth: hw, shoulderWidth: SCENE_LAKE.road.shoulderWidth, tunnels: [tunnel], viaducts: [viaduct], level: SCENE_LAKE.water!.level });
});

const open = (d: number): boolean => ground.kindAt(d) === 'open' && !(d > viaduct.from - 3 && d < viaduct.to + 3) && !(d > tunnel.from - 3 && d < tunnel.to + 3);
const at = (d: number, lateral: number): { x: number; z: number; y: number } => {
  const s = road.sample(d);
  return { x: s.position.x + s.right.x * lateral, z: s.position.z + s.right.z * lateral, y: s.position.y };
};

describe('road field', () => {
  it('finds the road from beside it, with the side and the distance right', () => {
    const field = new RoadField(road);
    for (let d = 20; d < road.length; d += 137) {
      for (const lateral of [-22, -6, 0.5, 9, 30]) {
        const s = road.sample(d);
        // (not across the centre of a bend)
        if (Math.abs(s.curvature) * Math.abs(lateral) > 0.5) continue;
        const p = at(d, lateral);
        const b = field.nearest(p.x, p.z, 60);
        expect(b).not.toBeNull();
        if (Math.abs(b!.distance - d) > 3) continue; // a hairpin's other leg is nearer
        expect(b!.lateral).toBeCloseTo(lateral, 0);
        expect(b!.gap).toBeCloseTo(Math.abs(lateral), 0);
        expect(b!.y).toBeCloseTo(s.position.y, 0);
      }
    }
    expect(field.nearest(road.sample(0).position.x + 900, road.sample(0).position.z, 60)).toBeNull();
  });

  it('reports both legs between the legs of a hairpin', () => {
    const field = new RoadField(road);
    let two = 0;
    for (let d = 0; d < road.length; d += 10) {
      const p = road.sample(d).position;
      if (field.query(p.x, p.z, 60).length > 1) two++;
    }
    expect(two).toBeGreaterThan(10); // the climb's legs
    expect(two).toBeLessThan(road.length / 10 / 2); // and nowhere else
  });
});

describe('ground with the road built in', () => {
  it('never pokes through the pavement and never leaves the road floating', () => {
    for (let d = 0; d < road.length; d += 7) {
      if (!open(d)) continue;
      const s = road.sample(d);
      if (Math.abs(s.curvature) > 1 / 40) continue; // hairpins: checked through the mesh
      for (const lateral of [-hw, -hw * 0.5, 0, hw * 0.4, hw]) {
        const p = at(d, lateral);
        const g = ground.heightAt(p.x, p.z);
        const paved = ground.pavedHeight(s.position.y, lateral);
        expect(g).toBeLessThanOrEqual(paved + 0.03);
        expect(g).toBeGreaterThan(paved - 0.4);
      }
    }
  });

  it('carries a shoulder, then cuts or fills within its slopes', () => {
    const bench = ground.bench;
    let cuts = 0, fills = 0;
    for (let d = 3; d < road.length; d += 11) {
      if (!open(d)) continue;
      const s = road.sample(d);
      if (Math.abs(s.curvature) > 1 / 60) continue;
      for (const side of [-1, 1]) {
        const edge = s.position.y - CORRIDOR.crownDrop - CORRIDOR.shoulderFall;
        const shoulder = at(d, side * (bench - 0.05));
        expect(ground.heightAt(shoulder.x, shoulder.z)).toBeCloseTo(edge, 1);
        // beyond the shoulder the ground is inside the envelope of a cut face and an embankment
        for (const t of [2.5, 6]) {
          const p = at(d, side * (bench + t));
          const g = ground.heightAt(p.x, p.z);
          expect(g).toBeLessThan(edge + Math.max(0, t - CORRIDOR.cutSetback) * CORRIDOR.cutSlope + 0.5);
          expect(g).toBeGreaterThan(edge - t * CORRIDOR.fillSlope - 1);
          const natural = ground.land.heightAt(p.x, p.z);
          // just past the toe a cut face has not yet climbed to the land it was cut from
          if (t < 3 && natural - g > 1) cuts++;
          if (t > 3 && g - natural > 1) fills++;
        }
      }
    }
    // the road is benched into slopes: it both cuts and fills
    expect(cuts).toBeGreaterThan(20);
    expect(fills).toBeGreaterThan(20);
  });

  it('leaves the land alone beyond its reach', () => {
    for (let d = 0; d < road.length; d += 61) {
      const s = road.sample(d);
      if (Math.abs(s.curvature) > 1 / 200) continue;
      for (const side of [-1, 1]) {
        const p = at(d, side * (CORRIDOR.reach + 30));
        if (new RoadField(road).nearest(p.x, p.z, CORRIDOR.reach)) continue;
        expect(ground.heightAt(p.x, p.z)).toBe(ground.land.heightAt(p.x, p.z));
      }
    }
  });

  it('keeps the hill over the tunnel and the valley open under the viaduct', () => {
    for (let d = tunnel.from + 2; d < tunnel.to - 2; d += 4) {
      const s = road.sample(d);
      for (const lateral of [-4, 0, 4]) {
        const p = at(d, lateral);
        expect(ground.heightAt(p.x, p.z)).toBeGreaterThanOrEqual(s.position.y + CORRIDOR.boreTop);
      }
    }
    const mid = (viaduct.from + viaduct.to) / 2;
    for (let d = viaduct.from + 12; d < viaduct.to - 12; d += 6) {
      const s = road.sample(d);
      const p = at(d, 0);
      expect(ground.heightAt(p.x, p.z)).toBeLessThan(s.position.y - CORRIDOR.deckClearance);
    }
    const p = at(mid, 0);
    expect(ground.heightAt(p.x, p.z)).toBeLessThan(SCENE_LAKE.water!.level);
  });

  it('gives the car the pavement to stand on, also in the tunnel and on the viaduct, and never less than the water', () => {
    for (const d of [100, (tunnel.from + tunnel.to) / 2, (viaduct.from + viaduct.to) / 2, 3400, 4300]) {
      const s = road.sample(d);
      const p = at(d, 1.7);
      expect(ground.surfaceAt(p.x, p.z)).toBeCloseTo(ground.pavedHeight(s.position.y, 1.7), 1);
    }
    const { cx, cz } = LAKE_LANDFORM.lake;
    expect(ground.surfaceAt(cx, cz)).toBe(SCENE_LAKE.water!.level);
  });

  it('reads the same through road coordinates and through the roadside kit\'s probe', () => {
    for (let d = 5; d < road.length; d += 97) {
      const s = road.sample(d);
      for (const lateral of [-14, -5.5, 6.5, 20]) {
        if (Math.abs(s.curvature) * Math.abs(lateral) > 0.5) continue;
        const p = at(d, lateral);
        const direct = ground.heightAt(p.x, p.z);
        expect(ground.heightAtRoad(d, lateral)).toBeCloseTo(direct, 1);
        expect(ground.relief.heightAt(d, lateral)).toBeCloseTo(direct - s.position.y, 1);
      }
    }
  });
});
