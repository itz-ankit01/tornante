import { describe, expect, it } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, LAKE_LEVEL, LAKE_MOODS, LAKE_VILLAGES, SCENE_LAKE } from '../../src/config/scene-lake';
import { START_LINE_AHEAD_OF_SPAWN } from '../../src/game';
import { layoutBoats } from '../../src/route/boats';
import { CORRIDOR } from '../../src/route/ground';
import { createLandform } from '../../src/route/landform';
import { startLineDistance } from '../../src/route/start-line';
import { villageLamps, villageToWorld } from '../../src/route/village';
import VILLAGE_DATA from '../../src/route/village-data.json' with { type: 'json' };
import { createRoadPath } from '../../src/world/road-path';

const land = createLandform(LAKE_LANDFORM);
const plain = createLandform({ ...LAKE_LANDFORM, inserts: [] });
const road = createRoadPath(SCENE_LAKE.road);
const roadPoints: { x: number; z: number }[] = [];
for (let d = 0; d < road.length; d += 2) roadPoints.push(road.sample(d).position);
const roadGap = (x: number, z: number): number => Math.min(...roadPoints.map((p) => Math.hypot(p.x - x, p.z - z)));

describe('the villages laid into the landform', () => {
  it('raises their ground out of the lake and keeps their own sea under the water', () => {
    for (const v of LAKE_VILLAGES) {
      let core = 0, dry = 0;
      for (let dz = -150; dz <= 150; dz += 6) {
        for (let dx = -150; dx <= 150; dx += 6) {
          const x = v.x + dx, z = v.z + dz;
          if (land.insertCore(x, z) < 0.99) continue;
          core++;
          if (land.heightAt(x, z) > LAKE_LEVEL) dry++;
        }
      }
      expect(core, v.id).toBeGreaterThan(600);
      // part land (the town, its rock), part the harbour and the scan's sea
      expect(dry / core, v.id).toBeGreaterThan(0.25);
      expect(dry / core, v.id).toBeLessThan(0.9);
    }
  });

  it('never touches the ground the road itself cuts and fills (its corridor)', () => {
    for (const v of LAKE_VILLAGES) {
      for (let dz = -240; dz <= 240; dz += 8) {
        for (let dx = -240; dx <= 240; dx += 8) {
          const x = v.x + dx, z = v.z + dz;
          if (Math.abs(land.heightAt(x, z) - plain.heightAt(x, z)) < 0.05) continue;
          expect(roadGap(x, z), `${v.id} at ${x}, ${z}`).toBeGreaterThan(CORRIDOR.reach);
        }
      }
    }
  });

  it('leaves the land unchanged away from the villages', () => {
    for (const [x, z] of [[500, 0], [-480, 100], [0, -900], [300, 500]] as const) expect(land.heightAt(x, z)).toBe(plain.heightAt(x, z));
  });
});

describe('the village windows', () => {
  it('turn with the village and stand on its walls, above the water', () => {
    const p = { x: 10, z: 20, y: -1, rotationDeg: -90 };
    // a quarter turn clockwise seen from above: the frame's +x points to world +z
    const w = villageToWorld(p, 5, 2, 0);
    expect(w.x).toBeCloseTo(10, 6);
    expect(w.z).toBeCloseTo(25, 6);
    expect(w.y).toBeCloseTo(1, 6);
    const lamps = villageLamps(p, VILLAGE_DATA, 2611);
    expect(lamps.length).toBeGreaterThan(VILLAGE_DATA.lamps.length * 0.6);
    expect(lamps.length).toBeLessThanOrEqual(VILLAGE_DATA.lamps.length);
    for (const l of lamps) {
      expect(l.position.y).toBeGreaterThan(p.y + 2);
      expect(l.radiance).toBeGreaterThan(0);
    }
  });

  it('glow at dusk, a few at the golden hour, none by day; the village has light of its own by day', () => {
    expect(LAKE_MOODS.dusk.lights).toBe(1);
    expect(LAKE_MOODS.day.lights).toBe(0);
    expect(LAKE_MOODS.golden.lights).toBeGreaterThan(0);
    expect(LAKE_MOODS.day.villageFill).toBeGreaterThan(LAKE_MOODS.dusk.villageFill);
  });
});

describe('the boats', () => {
  const stops = [205, 340, 455, 575].map((d) => {
    const s = road.sample(d);
    return { x: s.position.x + s.right.x * 9, z: s.position.z + s.right.z * 9, outX: s.right.x, outZ: s.right.z };
  });
  const v = LAKE_VILLAGES[0];
  const specs = layoutBoats({ level: LAKE_LEVEL, heightAt: (x, z) => land.heightAt(x, z), villageCore: (x, z) => land.insertCore(x, z), village: { x: v.x, z: v.z }, shoreStops: stops, seed: 2611 });

  it('float: every moored boat and every sailing course is on water deep enough', () => {
    expect(specs.length).toBeGreaterThan(6);
    for (const s of specs) {
      if (s.course) {
        for (let k = 0; k < 64; k++) {
          const u = (k / 64) * Math.PI * 2;
          const x = s.x + Math.cos(u) * s.course.a, z = s.z + Math.sin(u) * s.course.b;
          expect(LAKE_LEVEL - land.heightAt(x, z), `sailing at ${x.toFixed(0)}, ${z.toFixed(0)}`).toBeGreaterThan(2);
        }
      } else {
        expect(LAKE_LEVEL - land.heightAt(s.x, s.z), `${s.kind} at ${s.x.toFixed(0)}, ${s.z.toFixed(0)}`).toBeGreaterThan(0.5);
      }
    }
  });

  it('moor some in the village harbour and lie some off the east shore, apart from each other', () => {
    const moored = specs.filter((s) => !s.course);
    expect(moored.filter((s) => Math.hypot(s.x - v.x, s.z - v.z) < 220).length).toBeGreaterThan(2);
    expect(moored.filter((s) => s.x > 300).length).toBeGreaterThan(2);
    for (let i = 0; i < moored.length; i++) for (let j = i + 1; j < moored.length; j++) expect(Math.hypot(moored[i]!.x - moored[j]!.x, moored[i]!.z - moored[j]!.z)).toBeGreaterThan(5);
  });
});

describe('the start/finish line', () => {
  it('lies where the game modes time the lap: 4 m past the spawn point', () => {
    expect(startLineDistance(road, SCENE_LAKE.road.spawnDistance)).toBeCloseTo(SCENE_LAKE.road.spawnDistance + START_LINE_AHEAD_OF_SPAWN, 6);
    expect(startLineDistance(road, road.length - 1)).toBeCloseTo(START_LINE_AHEAD_OF_SPAWN - 1, 6);
    expect(LAKE_GENERATED.length).toBeGreaterThan(64);
  });
});
