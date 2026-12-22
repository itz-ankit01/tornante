/**
 * Scratch tool: prints figures about the finished road and the land beside it into
 * work/route/debug.txt (run with `npx vitest run --config dev/route/tools/vitest.config.ts debug`).
 */
import { test } from 'vitest';
import { writeFileSync } from 'node:fs';
import { LAKE_GENERATED, LAKE_LANDFORM, SCENE_LAKE } from '../../../src/config/scene-lake';
import { createLandform } from '../../../src/route/landform';
import { CatmullRomRoadPath } from '../../../src/world/road-path';

test('debug: the road at the overlook', () => {
  const land = createLandform(LAKE_LANDFORM);
  const road = new CatmullRomRoadPath({ controlPoints: LAKE_GENERATED.controlPoints.map((p) => [p[0], p[1], p[2]] as [number, number, number]), closed: true, halfWidth: SCENE_LAKE.road.laneWidth });
  const lines: string[] = [];
  for (let d = LAKE_GENERATED.overlook - 70; d <= LAKE_GENERATED.overlook + 60; d += 5) {
    const s = road.sample(d);
    const right = { x: -s.tangent.z, z: s.tangent.x };
    const l = Math.hypot(right.x, right.z);
    const at = (lat: number): string => land.heightAt(s.position.x + (right.x / l) * lat, s.position.z + (right.z / l) * lat).toFixed(2);
    lines.push(`${d.toFixed(0)} m  y ${s.position.y.toFixed(2)}  grade ${((s.tangent.y / Math.hypot(s.tangent.x, s.tangent.z)) * 100).toFixed(1)} %  land at -12 ${at(-12)}, 0 ${at(0)}, +8 ${at(8)}, +16 ${at(16)}, +30 ${at(30)}, +60 ${at(60)}`);
  }
  writeFileSync('work/route/debug.txt', lines.join('\n'));
});
