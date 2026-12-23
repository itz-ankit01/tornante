/**
 * Where buildings can stand beside the lake road: every 5 m of road and each side, how high and how
 * steep the ground is 8 to 56 m out, what the roadside kit already put there (rails, walls, rock
 * faces, signs) and whether the lake is in the way. Lists the longest stretches with buildable ground
 * on both sides (for a hamlet the road runs through) and on one side (farms, chalets), and draws a map.
 *
 *   npx vitest run --config dev/roadside/tools/vitest.config.ts site
 *
 * Writes work/roadside/site/site.json and work/roadside/site/site-map.png.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { test } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, SCENE_LAKE } from '../../../src/config/scene-lake';
import { createDressingPlan, occupiedStrips } from '../../../src/dressing';
import { LakeGround } from '../../../src/route/ground';
import { createLandform } from '../../../src/route/landform';
import { createRoadPath } from '../../../src/world/road-path';
import { drawMap } from '../../route/tools/map';

const OUT = 'work/roadside/site';

test('roadside site survey', () => {
  mkdirSync(OUT, { recursive: true });
  const land = createLandform(LAKE_LANDFORM);
  const road = createRoadPath(SCENE_LAKE.road);
  const level = land.level;
  const tunnels = [LAKE_GENERATED.tunnel], viaducts = [LAKE_GENERATED.viaduct];
  const ground = new LakeGround(land, road, { halfWidth: road.halfWidth, shoulderWidth: SCENE_LAKE.road.shoulderWidth, tunnels, viaducts, level });
  // the kit's plan, exactly as src/route/world.ts asks for it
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
  const plan = createDressingPlan(road, SCENE_LAKE.forest.seed, {
    scene: 'mountain', relief: planRelief, shoulderWidth: SCENE_LAKE.road.shoulderWidth, designSpeedKmh: 70,
    viaducts: [LAKE_GENERATED.viaduct], tunnels: [LAKE_GENERATED.tunnel], dryStoneWalls: false, rules: { railRadius: 42 },
  });
  const strips = occupiedStrips(plan);
  const signs = plan.signs.map((p) => ({ d: p.distance, side: p.side }));
  const sectionAt = (d: number): string => { let n = LAKE_GENERATED.sections[0]!.name; for (const s of LAKE_GENERATED.sections) if (d >= s.from) n = s.name; return n; };

  const STEP = 5;
  const LATS = [8, 10, 12, 14, 16, 18, 20, 22, 24, 26, 28, 30, 33, 36, 40, 44, 48, 52, 56];
  interface Cell { lat: number; dy: number; slope: number; water: boolean; otherRoad: boolean }
  const rows: { d: number; section: string; side: number; occupied: string[]; occOuter: number; cells: Cell[]; buildFrom: number; buildTo: number }[] = [];
  const slopeAt = (x: number, z: number): number => {
    const e = 2;
    const gx = (ground.heightAt(x + e, z) - ground.heightAt(x - e, z)) / (2 * e);
    const gz = (ground.heightAt(x, z + e) - ground.heightAt(x, z - e)) / (2 * e);
    return Math.hypot(gx, gz);
  };
  for (let d = 0; d < road.length; d += STEP) {
    road.frameAt(d, fr);
    const kind = ground.kindAt(d);
    for (const side of [-1, 1]) {
      const occ = strips.filter((s) => s.side === side && road.wrap(d - s.from) <= road.wrap(s.to - s.from) && d >= 0);
      const occOuter = occ.reduce((m, s) => Math.max(m, s.outer), 0);
      const cells: Cell[] = LATS.map((lat) => {
        const x = fr.px + fr.rx * lat * side, z = fr.pz + fr.rz * lat * side;
        const near = ground.field.nearest(x, z, 200);
        return { lat, dy: ground.heightAt(x, z) - fr.py, slope: slopeAt(x, z), water: land.heightAt(x, z) < level + 0.6, otherRoad: near !== null && Math.abs(road.wrap(near.distance - d + road.length / 2) - road.length / 2) > 80 && near.gap < lat + 4 };
      });
      // buildable band: contiguous lateral range, beyond the kit, dry, gentle (< 0.2), not near another leg of the road
      let from = -1, to = -1;
      for (const c of cells) {
        const ok = kind === 'open' && c.lat >= Math.max(9, occOuter + 2) && !c.water && c.slope < 0.2 && !c.otherRoad && Math.abs(c.dy) < 6;
        if (ok) { if (from < 0) from = c.lat; to = c.lat; } else if (from >= 0) break;
      }
      rows.push({ d, section: sectionAt(d), side, occupied: occ.map((s) => `${s.kind}@${s.inner.toFixed(1)}-${s.outer.toFixed(1)}`), occOuter, cells, buildFrom: from, buildTo: to });
    }
  }
  // stretches with buildable ground at least 12 m deep
  const deep = (r: (typeof rows)[number]): boolean => r.buildFrom > 0 && r.buildTo - r.buildFrom >= 12;
  const runs = (pred: (d: number) => boolean): { from: number; to: number }[] => {
    const out: { from: number; to: number }[] = [];
    let start = -1;
    for (let d = 0; d <= road.length; d += STEP) {
      if (pred(d)) { if (start < 0) start = d; } else if (start >= 0) { out.push({ from: start, to: d - STEP }); start = -1; }
    }
    if (start >= 0) out.push({ from: start, to: road.length });
    return out.filter((r) => r.to - r.from >= 30).sort((a, b) => b.to - b.from - (a.to - a.from));
  };
  const rowAt = (d: number, side: number) => rows.find((r) => r.d === d && r.side === side);
  const both = runs((d) => { const l = rowAt(d, -1), r = rowAt(d, 1); return !!l && !!r && deep(l) && deep(r); });
  const left = runs((d) => { const l = rowAt(d, -1); return !!l && deep(l); });
  const right = runs((d) => { const r = rowAt(d, 1); return !!r && deep(r); });
  const label = (r: { from: number; to: number }) => ({ ...r, length: r.to - r.from, section: sectionAt(r.from) });
  const summary = { both: both.slice(0, 12).map(label), left: left.slice(0, 16).map(label), right: right.slice(0, 16).map(label) };
  writeFileSync(`${OUT}/site.json`, JSON.stringify({ summary, signs, rows }, null, 0));
  console.log(JSON.stringify(summary, null, 1));

  // map: buildable bands in green (left of the driver) and blue (right)
  const marks: { x: number; z: number; color: [number, number, number]; radius?: number }[] = [];
  for (const r of rows) {
    if (!deep(r)) continue;
    road.frameAt(r.d, fr);
    const lat = (r.buildFrom + r.buildTo) / 2;
    marks.push({ x: fr.px + fr.rx * lat * r.side, z: fr.pz + fr.rz * lat * r.side, color: r.side < 0 ? [40, 200, 60] : [40, 120, 240], radius: 2.2 });
  }
  for (const s of signs) { road.frameAt(s.d, fr); marks.push({ x: fr.px + fr.rx * 6 * s.side, z: fr.pz + fr.rz * 6 * s.side, color: [230, 30, 30], radius: 1.6 }); }
  drawMap(`${OUT}/site-map.png`, { bounds: { minX: -620, maxX: 620, minZ: -1040, maxZ: 960 }, scale: 1.25, level, height: (x, z) => ground.heightAt(x, z), road, marks, contours: 5 });
});
