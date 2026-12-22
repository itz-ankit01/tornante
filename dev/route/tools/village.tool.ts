/**
 * The far-shore village's site: where the ground laid in for it changes the landform, how close
 * that comes to the road (the road's own ground reaches 58 m from its centre line and must not be
 * touched), and a map of the south end with the change outlined.
 *
 *   npx vitest run --config dev/route/tools/vitest.config.ts village
 *
 * Writes work/route/village/site.json and work/route/village/site-map.png.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, LAKE_VILLAGES, SCENE_LAKE } from '../../../src/config/scene-lake';
import { CORRIDOR } from '../../../src/route/ground';
import { createLandform } from '../../../src/route/landform';
import { createRoadPath } from '../../../src/world/road-path';
import { drawMap } from './map';

const OUT = 'work/route/village';

test('village site', () => {
  mkdirSync(OUT, { recursive: true });
  const land = createLandform(LAKE_LANDFORM);
  const plain = createLandform({ ...LAKE_LANDFORM, inserts: [] });
  const road = createRoadPath(SCENE_LAKE.road);
  const pts: { x: number; z: number; d: number }[] = [];
  for (let d = 0; d < road.length; d += 1.5) {
    const p = road.sample(d).position;
    pts.push({ x: p.x, z: p.z, d });
  }
  const nearest = (x: number, z: number): { gap: number; d: number } => {
    let best = 1e9, bd = 0;
    for (const p of pts) {
      const g = (p.x - x) ** 2 + (p.z - z) ** 2;
      if (g < best) { best = g; bd = p.d; }
    }
    return { gap: Math.sqrt(best), d: bd };
  };
  const reports: unknown[] = [];
  let worst = 1e9;
  for (const v of LAKE_VILLAGES) {
    const marks: { x: number; z: number; color: [number, number, number]; radius?: number }[] = [];
    let closest = { gap: 1e9, d: 0, x: 0, z: 0, change: 0 };
    let changed = 0, core = 0, raised = 0, maxRise = 0;
    for (let z = v.z - 260; z <= v.z + 260; z += 4) {
      for (let x = v.x - 260; x <= v.x + 260; x += 4) {
        const a = land.heightAt(x, z), b = plain.heightAt(x, z);
        if (Math.abs(a - b) < 0.05) continue;
        changed++;
        if (land.insertCore(x, z) > 0.5) core++;
        if (a > b + 0.5 && a > land.level) { raised++; maxRise = Math.max(maxRise, a - b); }
        const n = nearest(x, z);
        if (n.gap < closest.gap) closest = { gap: n.gap, d: n.d, x, z, change: a - b };
        if ((x + z) % 8 === 0) marks.push({ x, z, color: land.insertCore(x, z) > 0.5 ? [255, 210, 60] : [230, 80, 230], radius: 0.6 });
      }
    }
    worst = Math.min(worst, closest.gap);
    reports.push({
      placement: v,
      changedCells4m: changed, coreCells4m: core, raisedAboveWater: raised, maxRiseM: +maxRise.toFixed(1),
      closestChangeToRoad: { gapM: +closest.gap.toFixed(1), roadDistance: closest.d, at: [closest.x, closest.z], changeM: +closest.change.toFixed(2) },
    });
    drawMap(`${OUT}/site-map-${v.id}.png`, {
      bounds: { minX: v.x - 380, maxX: v.x + 380, minZ: v.z - 330, maxZ: v.z + 330 },
      scale: 1,
      level: land.level,
      height: (x, z) => land.heightAt(x, z),
      road,
      contours: 5,
      marks,
    });
  }
  const report = { villages: reports, corridorReach: CORRIDOR.reach, overlook: road.sample(LAKE_GENERATED.overlook).position };
  console.log(JSON.stringify(report, null, 1));
  writeFileSync(`${OUT}/site.json`, JSON.stringify(report, null, 1));
  // the road's own ground must not be touched
  expect(worst).toBeGreaterThan(CORRIDOR.reach);
});
