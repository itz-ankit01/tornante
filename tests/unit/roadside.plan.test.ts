import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, SCENE_LAKE } from '../../src/config/scene-lake';
import { LakeGround } from '../../src/route/ground';
import { createLandform } from '../../src/route/landform';
import { HAMLET_SPAN, MODEL_CLASS, planRoadside, ROADSIDE_MODELS, type RoadsidePlan } from '../../src/route/roadside/layout';
import { createRoadPath } from '../../src/world/road-path';

describe('the roadside plan on the lake road', () => {
  const land = createLandform(LAKE_LANDFORM);
  const road = createRoadPath(SCENE_LAKE.road);
  const level = land.level;
  const ground = new LakeGround(land, road, { halfWidth: road.halfWidth, shoulderWidth: SCENE_LAKE.road.shoulderWidth, tunnels: [LAKE_GENERATED.tunnel], viaducts: [LAKE_GENERATED.viaduct], level });
  const input = { road, height: (x: number, z: number) => ground.heightAt(x, z), level, seed: SCENE_LAKE.forest.seed, bench: ground.bench };
  let plan: RoadsidePlan;
  beforeAll(() => { plan = planRoadside(input); });

  const corners = (p: { x: number; z: number; rotY: number }, b: readonly number[], sx = 1, sz = 1): [number, number][] => {
    const c = Math.cos(p.rotY), s = Math.sin(p.rotY);
    return [[b[0]! * sx, b[1]! * sz], [b[2]! * sx, b[1]! * sz], [b[2]! * sx, b[3]! * sz], [b[0]! * sx, b[3]! * sz]].map(([lx, lz]) => [p.x + lx! * c + lz! * s, p.z - lx! * s + lz! * c] as [number, number]);
  };

  it('is the same every time', () => {
    const again = planRoadside(input);
    expect(again.items.length).toBe(plan.items.length);
    expect(again.items.map((p) => [p.key, p.x.toFixed(3), p.z.toFixed(3), p.y.toFixed(3)])).toEqual(plan.items.map((p) => [p.key, p.x.toFixed(3), p.z.toFixed(3), p.y.toFixed(3)]));
  });

  it('has a hamlet the road runs through, with houses on both sides', () => {
    const inHamlet = plan.items.filter((p) => MODEL_CLASS[p.key] === 'building' && p.distance > HAMLET_SPAN.from && p.distance < HAMLET_SPAN.to);
    const sides = new Set(inHamlet.map((p) => Math.sign(ground.field.nearest(p.x, p.z, 80)!.lateral)));
    expect(inHamlet.length).toBeGreaterThanOrEqual(10);
    expect(sides.size).toBe(2);
    expect(new Set(inHamlet.map((p) => p.key)).size).toBeGreaterThanOrEqual(6);
    expect(plan.signs.length).toBe(2);
    expect(plan.lamps.length).toBeGreaterThanOrEqual(6);
  });

  it('leaves the open birch wood before the hamlet alone', () => {
    // the owner's favourite stretch: no buildings, poles, lamps or parked cars from 860 to 1210 m
    expect(plan.items.filter((p) => p.distance > 860 && p.distance < 1210).map((p) => `${p.key}@${p.distance}`)).toEqual([]);
    for (const d of [900, 1000, 1060, 1130, 1190]) {
      const p = road.sample(d).position;
      expect(plan.treeMask(p.x, p.z), `${d} m`).toBe(0);
    }
  });

  it('keeps everything off the pavement and the shoulder', () => {
    for (const p of plan.items) {
      if (p.key === 'jetty') continue;
      for (const [x, z] of corners(p, ROADSIDE_MODELS[p.key]!.base, p.scale[0], p.scale[2])) {
        const near = ground.field.nearest(x, z, 30);
        if (near) expect(Math.abs(near.lateral), `${p.key} at ${p.distance.toFixed(0)}`).toBeGreaterThan(ground.bench + 0.2);
      }
    }
  });

  it('does not stand one building in another', () => {
    const b = plan.items.filter((p) => MODEL_CLASS[p.key] === 'building');
    for (let i = 0; i < b.length; i++) {
      for (let j = i + 1; j < b.length; j++) {
        const r = (k: string): number => Math.hypot(ROADSIDE_MODELS[k]!.base[2]! - ROADSIDE_MODELS[k]!.base[0]!, ROADSIDE_MODELS[k]!.base[3]! - ROADSIDE_MODELS[k]!.base[1]!) / 2;
        expect(Math.hypot(b[i]!.x - b[j]!.x, b[i]!.z - b[j]!.z), `${b[i]!.key}@${b[i]!.distance} / ${b[j]!.key}@${b[j]!.distance}`).toBeGreaterThan((r(b[i]!.key) + r(b[j]!.key)) * 0.7);
      }
    }
  });

  it('stands buildings on the ground: the floor at the door, a plinth where the ground falls away', () => {
    for (const p of plan.items) {
      if (MODEL_CLASS[p.key] !== 'building' || p.key === 'jetty' || p.key === 'boathouse') continue;
      const lo = Math.min(...corners(p, ROADSIDE_MODELS[p.key]!.base).map(([x, z]) => ground.heightAt(x, z)));
      // never floating more than its plinth reaches
      expect(p.y - lo).toBeLessThan(2.6);
      if (p.y - lo > 0.1) expect(plan.plinths.some((b) => Math.hypot(b.x - p.x, b.z - p.z) < 6 && b.y - b.hy <= lo - 0.3)).toBe(true);
    }
  });

  it('puts the jetty and the boathouse at the water', () => {
    for (const key of ['jetty', 'boathouse'] as const) {
      const p = plan.items.find((q) => q.key === key)!;
      expect(p).toBeTruthy();
      expect(land.heightAt(p.x, p.z)).toBeLessThan(level + 0.5);
    }
  });

  it('hangs the wires well clear of the road', () => {
    expect(plan.wires.length).toBeGreaterThanOrEqual(15); // five spans of three wires
    for (const w of plan.wires) {
      const mx = (w.a.x + w.b.x) / 2, mz = (w.a.z + w.b.z) / 2;
      expect((w.a.y + w.b.y) / 2 - w.sag - ground.heightAt(mx, mz)).toBeGreaterThan(4);
    }
  });

  it('masks trees off the plots and the hamlet, and nothing far away', () => {
    const house = plan.items.find((p) => p.key === 'chapel')!;
    expect(plan.treeMask(house.x, house.z)).toBeGreaterThan(0.99);
    expect(plan.groundMask(house.x, house.z)).toBeGreaterThan(0.99);
    expect(plan.treeMask(0, 0)).toBe(0);
    expect(plan.groundMask(-2000, 3000)).toBe(0);
    expect(plan.keepOut.some((k) => k.from <= 1300 && k.to >= 1300 && k.outer >= 20)).toBe(true);
    expect(plan.treeMask(1e9, 0)).toBe(0);
  });

  it('asks only for models that are prepared and shipped', () => {
    for (const key of new Set(plan.items.map((p) => p.key))) {
      const info = ROADSIDE_MODELS[key]!;
      expect(info, key).toBeTruthy();
      expect(existsSync(resolve('public/assets/roadside', info.file)), info.file).toBe(true);
      expect(info.triangles[1]!).toBeLessThanOrEqual(info.triangles[0]!);
    }
    expect(existsSync(resolve('public/assets/roadside/tex/cobble_diff.webp'))).toBe(true);
  });

  it('gives every solid thing a collider', () => {
    const solid = plan.items.filter((p) => !['chair', 'table', 'parasol', 'planter', 'potplant', 'jetty', 'boathouse', 'bench', 'bin'].includes(p.key)).length;
    expect(plan.colliders.length).toBeGreaterThanOrEqual(solid);
    for (const c of plan.colliders) for (const v of [c.x, c.y, c.z, c.hx, c.hy, c.hz, c.rotY]) expect(Number.isFinite(v)).toBe(true);
  });
});
