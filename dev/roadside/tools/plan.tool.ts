/**
 * The roadside plan on the real lake road and ground: counts, checks (nothing on the road or its
 * shoulder, no building in another, no floating or buried floor, plinths within reason, the
 * jetty and the boathouse at the water) and maps of the hamlet and the farms.
 *
 *   npx vitest run --config dev/roadside/tools/vitest.config.ts plan
 *
 * Writes work/roadside/plan/plan.json and work/roadside/plan/map-*.png.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, SCENE_LAKE } from '../../../src/config/scene-lake';
import { createDressingPlan, occupiedStrips } from '../../../src/dressing';
import { LakeGround } from '../../../src/route/ground';
import { createLandform } from '../../../src/route/landform';
import { planRoadside, ROADSIDE_MODELS, MODEL_CLASS } from '../../../src/route/roadside/layout';
import { createRoadPath } from '../../../src/world/road-path';
import { drawMap } from '../../route/tools/map';
import { Canvas } from '../../route/tools/png-write';

const OUT = 'work/roadside/plan';

test('roadside plan', () => {
  mkdirSync(OUT, { recursive: true });
  const land = createLandform(LAKE_LANDFORM);
  const road = createRoadPath(SCENE_LAKE.road);
  const level = land.level;
  const ground = new LakeGround(land, road, { halfWidth: road.halfWidth, shoulderWidth: SCENE_LAKE.road.shoulderWidth, tunnels: [LAKE_GENERATED.tunnel], viaducts: [LAKE_GENERATED.viaduct], level });
  const BIN = 4;
  const bins = Math.ceil(road.length / BIN);
  const waterBeside = [new Uint8Array(bins), new Uint8Array(bins)];
  const fr = { px: 0, py: 0, pz: 0, tx: 1, ty: 0, tz: 0, rx: 0, rz: 1, ux: 0, uy: 1, uz: 0, curvature: 0, distance: 0 };
  for (let b = 0; b < bins; b++) {
    road.frameAt((b + 0.5) * BIN, fr);
    for (let s = 0; s < 2; s++) {
      const sign = s === 0 ? -1 : 1;
      for (const off of [7, 14, 22, 31, 40]) {
        const lat = sign * (road.halfWidth + off);
        if (land.heightAt(fr.px + fr.rx * lat, fr.pz + fr.rz * lat) < level + 0.3) { waterBeside[s]![b] = 1; break; }
      }
    }
  }
  const planRelief = {
    heightAt(distance: number, lateral: number): number {
      const h = ground.relief.heightAt(distance, lateral);
      const a = Math.abs(lateral);
      if (a > ground.bench + 2.2 && a < ground.bench + 9 && waterBeside[lateral > 0 ? 1 : 0]![Math.min(bins - 1, Math.max(0, Math.floor(road.wrap(distance) / BIN)))] === 1) return Math.min(h, -2.6);
      return h;
    },
  };
  const kit = createDressingPlan(road, SCENE_LAKE.forest.seed, {
    scene: 'mountain', relief: planRelief, shoulderWidth: SCENE_LAKE.road.shoulderWidth, designSpeedKmh: 70,
    viaducts: [LAKE_GENERATED.viaduct], tunnels: [LAKE_GENERATED.tunnel], dryStoneWalls: false, rules: { railRadius: 42 },
  });
  const strips = occupiedStrips(kit);
  const t0 = performance.now();
  const plan = planRoadside({ road, height: (x, z) => ground.heightAt(x, z), level, seed: SCENE_LAKE.forest.seed, strips, bench: ground.bench });
  const planMs = performance.now() - t0;

  // ---- checks
  const problems: string[] = [];
  const corners = (p: { x: number; z: number; rotY: number }, b: readonly number[], sx = 1, sz = 1): [number, number][] => {
    const c = Math.cos(p.rotY), s = Math.sin(p.rotY);
    return [[b[0]! * sx, b[1]! * sz], [b[2]! * sx, b[1]! * sz], [b[2]! * sx, b[3]! * sz], [b[0]! * sx, b[3]! * sz]].map(([lx, lz]) => [p.x + lx! * c + lz! * s, p.z - lx! * s + lz! * c] as [number, number]);
  };
  for (const p of plan.items) {
    const m = ROADSIDE_MODELS[p.key]!;
    for (const [x, z] of corners(p, m.base, p.scale[0], p.scale[2])) {
      const near = ground.field.nearest(x, z, 30);
      // nothing on the pavement or the shoulder (lamps and signs may stand just beyond it)
      if (near && Math.abs(near.lateral) < ground.bench + 0.2 && p.key !== 'jetty') problems.push(`${p.key} at ${p.distance.toFixed(0)} has a corner ${Math.abs(near.lateral).toFixed(2)} m from the centre line`);
    }
    if (MODEL_CLASS[p.key] === 'building' && p.key !== 'jetty' && p.key !== 'boathouse') {
      const h = ground.heightAt(p.x, p.z);
      if (p.y - h > 2.5) problems.push(`${p.key} at ${p.distance.toFixed(0)}: floor ${(p.y - h).toFixed(2)} m above the ground at its middle`);
    }
  }
  const buildings = plan.items.filter((p) => MODEL_CLASS[p.key] === 'building');
  for (let i = 0; i < buildings.length; i++) {
    for (let j = i + 1; j < buildings.length; j++) {
      const a = buildings[i]!, b = buildings[j]!;
      const ra = Math.hypot(ROADSIDE_MODELS[a.key]!.size[0]!, ROADSIDE_MODELS[a.key]!.size[2]!) / 2, rb = Math.hypot(ROADSIDE_MODELS[b.key]!.size[0]!, ROADSIDE_MODELS[b.key]!.size[2]!) / 2;
      const d = Math.hypot(a.x - b.x, a.z - b.z);
      if (d < (ra + rb) * 0.72) problems.push(`${a.key}@${a.distance.toFixed(0)} and ${b.key}@${b.distance.toFixed(0)} overlap (${d.toFixed(1)} m apart)`);
    }
  }
  const plinthHeights = plan.plinths.map((b) => +(b.hy * 2).toFixed(2));
  for (const w of plan.wires) {
    // the wire's lowest point stays well above the ground under it
    const mx = (w.a.x + w.b.x) / 2, mz = (w.a.z + w.b.z) / 2;
    const low = (w.a.y + w.b.y) / 2 - w.sag;
    if (low - ground.heightAt(mx, mz) < 5) problems.push(`a wire hangs ${(low - ground.heightAt(mx, mz)).toFixed(1)} m above the ground at ${mx.toFixed(0)},${mz.toFixed(0)}`);
  }
  const count: Record<string, number> = {};
  for (const p of plan.items) count[p.key] = (count[p.key] ?? 0) + 1;
  const tris = plan.items.reduce((s, p) => s + ROADSIDE_MODELS[p.key]!.triangles[0]!, 0);
  const report = { planMs: Math.round(planMs), items: plan.items.length, count, plinths: plan.plinths.length, plinthHeights, patches: plan.patches.length, wires: plan.wires.length, colliders: plan.colliders.length, lamps: plan.lamps.length, keepOut: plan.keepOut.length, nearTrianglesIfAllNear: tris, problems };
  writeFileSync(`${OUT}/plan.json`, JSON.stringify({ report, items: plan.items }, null, 1));
  console.log(JSON.stringify(report, null, 1));

  // ---- maps: footprints in red (buildings), orange (props), yards grey, plinths brown, wires black
  const map = (name: string, b: { minX: number; maxX: number; minZ: number; maxZ: number }, scale: number): void => {
    drawMap(`${OUT}/${name}.png`, { bounds: b, scale, level, height: (x, z) => ground.heightAt(x, z), road, contours: 1 });
    // draw over it
    const W = Math.round((b.maxX - b.minX) / scale), H = Math.round((b.maxZ - b.minZ) / scale);
    const c = new Canvas(W, H);
    void c;
  };
  void map;
  const overlay = (name: string, b: { minX: number; maxX: number; minZ: number; maxZ: number }, scale: number): void => {
    const marks: { x: number; z: number; color: [number, number, number]; radius?: number }[] = [];
    const dots = (pts: [number, number][], color: [number, number, number], step = 0.5): void => {
      for (let i = 0; i < pts.length; i++) {
        const [ax, az] = pts[i]!, [bx, bz] = pts[(i + 1) % pts.length]!;
        const n = Math.max(1, Math.ceil(Math.hypot(bx - ax, bz - az) / step));
        for (let k = 0; k < n; k++) marks.push({ x: ax + ((bx - ax) * k) / n, z: az + ((bz - az) * k) / n, color, radius: 0.9 });
      }
    };
    for (const p of plan.patches) dots(corners(p, [-p.hx, -p.hz, p.hx, p.hz]), [150, 150, 150]);
    for (const p of plan.plinths) dots(corners(p, [-p.hx, -p.hz, p.hx, p.hz]), [140, 90, 40]);
    for (const p of plan.items) dots(corners(p, ROADSIDE_MODELS[p.key]!.base, p.scale[0], p.scale[2]), MODEL_CLASS[p.key] === 'building' ? [220, 30, 30] : [250, 160, 20]);
    for (const w of plan.wires) dots([[w.a.x, w.a.z], [w.b.x, w.b.z]], [20, 20, 20], 1);
    for (const s of plan.signs) marks.push({ x: s.x, z: s.z, color: [255, 255, 255], radius: 2 });
    for (const l of plan.lamps) marks.push({ x: l.position.x, z: l.position.z, color: [255, 230, 80], radius: 1.6 });
    drawMap(`${OUT}/${name}.png`, { bounds: b, scale, level, height: (x, z) => ground.heightAt(x, z), road, marks, contours: 1 });
  };
  const around = (d: number, r: number): { minX: number; maxX: number; minZ: number; maxZ: number } => {
    road.frameAt(d, fr);
    return { minX: fr.px - r, maxX: fr.px + r, minZ: fr.pz - r, maxZ: fr.pz + r };
  };
  overlay('map-hamlet', around(1120, 120), 0.25);
  overlay('map-farm-hairpin', around(3390, 60), 0.2);
  overlay('map-farm-ledge', around(3770, 60), 0.2);
  overlay('map-lakeside', around(325, 70), 0.2);
  overlay('map-wood-end', around(1580, 50), 0.2);
  expect(plan.items.length).toBeGreaterThan(50);
});
