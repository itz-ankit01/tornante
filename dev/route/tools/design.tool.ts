/**
 * Lays the lake road out from LAKE_LANDFORM_BASE and LAKE_ROUTE_DESIGN (src/config/scene-lake.ts),
 * checks it, writes the generated block of that file and draws maps into work/route/.
 *
 *   npx vitest run --config dev/route/tools/vitest.config.ts design
 *   ROUTE_WRITE=0 … design     # check and draw only, leave scene-lake.ts alone
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { expect, test } from 'vitest';
import { LAKE_LANDFORM_BASE, LAKE_LEVEL, LAKE_ROUTE_DESIGN, LAKE_SECTION_PLAN, SCENE_LAKE } from '../../../src/config/scene-lake';
import { createLandform, type Pad } from '../../../src/route/landform';
import { pickControlPoints, planRadius, smoothTrace, traceRoute, type TracePoint } from '../../../src/route/design';
import { CatmullRomRoadPath } from '../../../src/world/road-path';
import { drawMap } from './map';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SCENE_FILE = path.join(ROOT, 'src/config/scene-lake.ts');
const OUT = path.join(ROOT, 'work/route');
const DEG = Math.PI / 180;
const r1 = (v: number): number => Math.round(v * 10) / 10;
const r2 = (v: number): number => Math.round(v * 100) / 100;

test('design the lake road', () => {
  mkdirSync(OUT, { recursive: true });
  const bare = createLandform({ ...LAKE_LANDFORM_BASE, pads: [] });
  const legs = LAKE_ROUTE_DESIGN.legs;
  const raw = traceRoute(bare, LAKE_ROUTE_DESIGN);
  const trace = smoothTrace(raw, 6, 0.5);

  // ---- ledges under the hairpins and at the overlook
  const pads: Pad[] = [];
  legs.forEach((leg, i) => {
    if (leg.kind !== 'hairpin') return;
    const pts = trace.filter((p) => p.leg === i);
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length, cz = pts.reduce((s, p) => s + p.z, 0) / pts.length;
    const y = pts.reduce((s, p) => s + p.y, 0) / pts.length;
    pads.push({ x: r1(cx), z: r1(cz), y: r1(y - 0.35), radius: leg.radius * 2.5, inner: 0.5 });
  });
  const overlookLeg = legs.findIndex((l) => l.name === 'descent');
  const overlookPoint = trace.find((p) => p.leg === overlookLeg)!;

  // ---- the road
  const picked = pickControlPoints(trace);
  const controlPoints = picked.map((p) => [r2(p.x), r2(p.y), r2(p.z)] as [number, number, number]);
  const road = new CatmullRomRoadPath({ controlPoints, closed: true, halfWidth: SCENE_LAKE.road.laneWidth });
  const length = road.length;
  // the lay-by: on the lake side (the right) of the last of the climb, a little short of the crest
  // where the road is still on an even grade. It is a ledge tilted with the road, so a car rolls
  // off the pavement onto it without a step.
  let crest = road.closest({ x: overlookPoint.x, y: overlookPoint.y, z: overlookPoint.z }).distance;
  for (let d = crest - 60; d <= crest + 60; d += 1) if (road.sample(d).position.y > road.sample(crest).position.y) crest = d;
  const layby = crest - 32;
  {
    const s = road.sample(layby);
    const tl = Math.hypot(s.tangent.x, s.tangent.z);
    const tx = s.tangent.x / tl, tz = s.tangent.z / tl;
    const grade = (road.sample(layby + 16).position.y - road.sample(layby - 16).position.y) / 32;
    const r4 = (v: number): number => Math.round(v * 10000) / 10000;
    pads.push({ x: r1(s.position.x - tz * 11), z: r1(s.position.z + tx * 11), y: r2(s.position.y - 0.1), radius: 46, inner: 0.42, tilt: [r4(grade * tx), r4(grade * tz)] });
  }
  const land = createLandform({ ...LAKE_LANDFORM_BASE, pads });

  // ---- checks: radius, grade, spacing between legs
  let minRadius = Infinity, minRadiusAt = 0, maxGrade = 0, maxGradeAt = 0;
  let minSmooth = Infinity, minSmoothAt = 0;
  const headingAt = (d: number): number => { const t = road.sample(d).tangent; return Math.atan2(t.z, t.x); };
  for (let d = 0; d < length; d += 2) {
    const s = road.sample(d);
    const r = Math.abs(s.curvature) > 1e-9 ? 1 / Math.abs(s.curvature) : Infinity;
    if (r < minRadius) { minRadius = r; minRadiusAt = d; }
    // the radius a car feels: the change of heading over 10 m of road
    let dh = headingAt(d + 5) - headingAt(d - 5);
    dh -= Math.PI * 2 * Math.round(dh / (Math.PI * 2));
    const rs = Math.abs(dh) > 1e-9 ? 10 / Math.abs(dh) : Infinity;
    if (rs < minSmooth) { minSmooth = rs; minSmoothAt = d; }
    const g = Math.abs(s.tangent.y / Math.hypot(s.tangent.x, s.tangent.z));
    if (g > maxGrade) { maxGrade = g; maxGradeAt = d; }
  }
  // closest approach of two stretches of road that are far apart along it
  let nearest = Infinity, nearestAt = [0, 0];
  const samples: { d: number; x: number; z: number }[] = [];
  for (let d = 0; d < length; d += 6) { const p = road.sample(d).position; samples.push({ d, x: p.x, z: p.z }); }
  for (let i = 0; i < samples.length; i++) {
    for (let j = i + 1; j < samples.length; j++) {
      const a = samples[i]!, b = samples[j]!;
      const along = Math.min(b.d - a.d, length - (b.d - a.d));
      if (along < 150) continue;
      const dist = Math.hypot(a.x - b.x, a.z - b.z);
      if (dist < nearest) { nearest = dist; nearestAt = [a.d, b.d]; }
    }
  }

  // ---- where things lie along the road
  const distanceOf = (p: TracePoint | { x: number; z: number }): number => road.closest({ x: p.x, y: 0, z: p.z }).distance;
  const sections = LAKE_SECTION_PLAN.map((plan) => {
    const leg = legs.findIndex((l) => l.name === plan.leg);
    const pts = trace.filter((p) => p.leg === leg);
    const rising = pts[pts.length - 1]!.thetaDeg >= pts[0]!.thetaDeg;
    const hit = pts.find((p) => (rising ? p.thetaDeg >= plan.fromDeg : p.thetaDeg <= plan.fromDeg)) ?? pts[0]!;
    return { id: plan.id, name: plan.name, from: r1(distanceOf(hit)) };
  });
  sections[0]!.from = 0;
  const sectionSpan = (id: string): [number, number] => {
    const i = sections.findIndex((s) => s.id === id);
    return [sections[i]!.from, i + 1 < sections.length ? sections[i + 1]!.from : length];
  };
  const spanWhere = (range: [number, number], test: (d: number) => boolean): { from: number; to: number } => {
    let best = { from: 0, to: 0 };
    let start = -1;
    for (let d = range[0]; d <= range[1]; d += 0.5) {
      const on = test(d);
      if (on && start < 0) start = d;
      if ((!on || d + 0.5 > range[1]) && start >= 0) {
        if (d - start > best.to - best.from) best = { from: start, to: d };
        start = -1;
      }
    }
    return best;
  };
  const over = (d: number): number => { const p = road.sample(d).position; return land.heightAt(p.x, p.z) - p.y; };
  // the tunnel: from where the spur begins to stand over the road. The portals are in shallow
  // ground (the terrain is raised over the bore there, as a cut-and-cover mouth is), so the step
  // in the hill at each mouth is no higher than the roadside kit's headwall.
  const tunnelRaw = spanWhere(sectionSpan('gola-del-corvo'), (d) => over(d) > 4.5);
  const tunnel = { from: Math.round(tunnelRaw.from), to: Math.round(tunnelRaw.to) };
  // the viaduct: where the ground falls more than 5 m away under the road, plus its abutments
  const viaductRaw = spanWhere(sectionSpan('valmora'), (d) => over(d) < -5);
  const viaduct = { from: Math.round(viaductRaw.from - 5), to: Math.round(viaductRaw.to + 5) };
  const overlook = r1(layby);

  // ---- report
  const report: string[] = [];
  report.push(`road: ${length.toFixed(1)} m, ${controlPoints.length} control points (${trace.length} traced)`);
  report.push(`tightest over 10 m: radius ${minSmooth.toFixed(1)} m at ${minSmoothAt.toFixed(0)} m`);
  report.push(`tightest: radius ${minRadius.toFixed(1)} m at ${minRadiusAt.toFixed(0)} m; steepest: ${(maxGrade * 100).toFixed(1)} % at ${maxGradeAt.toFixed(0)} m`);
  report.push(`closest approach of two stretches: ${nearest.toFixed(1)} m (at ${nearestAt[0]!.toFixed(0)} and ${nearestAt[1]!.toFixed(0)} m)`);
  for (const s of sections) report.push(`  section ${s.name.padEnd(22)} from ${s.from.toFixed(0).padStart(5)} m`);
  report.push(`tunnel ${tunnel.from}–${tunnel.to} m (${tunnel.to - tunnel.from} m), cover up to ${Math.max(...Array.from({ length: Math.max(1, tunnel.to - tunnel.from) }, (_, k) => over(tunnel.from + k))).toFixed(1)} m`);
  report.push(`viaduct ${viaduct.from}–${viaduct.to} m (${viaduct.to - viaduct.from} m), deepest ${Math.min(...Array.from({ length: Math.max(1, viaduct.to - viaduct.from) }, (_, k) => over(viaduct.from + k))).toFixed(1)} m`);
  report.push(`overlook at ${overlook} m, y ${overlookPoint.y.toFixed(1)}`);
  // how the road sits on the ground: centre line above (+) or below (−) the natural ground
  const fit: number[] = [];
  for (let d = 0; d < length; d += 10) fit.push(over(d));
  const profile: string[] = [];
  for (let d = 0; d < length; d += 100) {
    const s = road.sample(d);
    const q = land.polar(s.position.x, s.position.z);
    const r = Math.abs(s.curvature) > 1e-9 ? 1 / Math.abs(s.curvature) : Infinity;
    profile.push(`${String(d).padStart(5)} m  y ${s.position.y.toFixed(1).padStart(5)}  ground ${(over(d) >= 0 ? '+' : '') + over(d).toFixed(1).padStart(5)}  shore ${q.s.toFixed(0).padStart(4)} m  θ ${(((q.theta / DEG) % 360 + 360) % 360).toFixed(0).padStart(3)}°  R ${Number.isFinite(r) ? r.toFixed(0).padStart(5) : '    ∞'}  grade ${((s.tangent.y / Math.hypot(s.tangent.x, s.tangent.z)) * 100).toFixed(1).padStart(5)} %`);
  }
  report.push(...profile);
  const text = report.join('\n');
  console.log(text);
  writeFileSync(path.join(OUT, 'design-report.txt'), `${text}\n`);

  // ---- maps
  const spans = [
    { from: tunnel.from, to: tunnel.to, color: [60, 60, 70] as [number, number, number] },
    { from: viaduct.from, to: viaduct.to, color: [230, 150, 60] as [number, number, number] },
  ];
  const marks = [
    ...sections.map((s) => { const p = road.sample(s.from).position; return { x: p.x, z: p.z, color: [220, 40, 40] as [number, number, number], radius: 5 }; }),
    ...pads.map((p) => ({ x: p.x, z: p.z, color: [250, 220, 60] as [number, number, number], radius: 3 })),
  ];
  // ROUTE_MAPS=lake,wide,hairpins picks the maps to draw (default: lake at 3 m per pixel)
  const maps = (process.env.ROUTE_MAPS ?? 'lake').split(',');
  const height = (x: number, z: number): number => land.heightAt(x, z);
  if (maps.includes('lake')) drawMap(path.join(OUT, 'map-lake.png'), { bounds: { minX: -1100, maxX: 1000, minZ: -1300, maxZ: 1200 }, scale: 3, level: LAKE_LEVEL, height, road, spans, marks, contours: 10 });
  if (maps.includes('wide')) drawMap(path.join(OUT, 'map-wide.png'), { bounds: { minX: -9000, maxX: 9000, minZ: -9000, maxZ: 9000 }, scale: 24, level: LAKE_LEVEL, height, road, contours: 200 });
  if (maps.includes('hairpins')) drawMap(path.join(OUT, 'map-hairpins.png'), { bounds: { minX: -700, maxX: 250, minZ: -1250, maxZ: -500 }, scale: 1, level: LAKE_LEVEL, height, road, spans, marks, contours: 5 });
  if (maps.includes('west')) drawMap(path.join(OUT, 'map-west.png'), { bounds: { minX: -900, maxX: -200, minZ: -500, maxZ: 700 }, scale: 1.25, level: LAKE_LEVEL, height, road, spans, marks, contours: 5 });

  // ---- write the generated block
  if (process.env.ROUTE_WRITE !== '0') {
    const src = readFileSync(SCENE_FILE, 'utf8');
    const begin = src.indexOf('// <generated:begin>'), end = src.indexOf('// <generated:end>');
    if (begin < 0 || end < 0) throw new Error('scene-lake.ts: generated markers not found');
    const rows: string[] = [];
    for (let i = 0; i < controlPoints.length; i += 5) rows.push(`    ${controlPoints.slice(i, i + 5).map((p) => `[${p[0]}, ${p[1]}, ${p[2]}]`).join(', ')},`);
    const block = [
      '// <generated:begin>',
      'export const LAKE_GENERATED: LakeGenerated = {',
      '  controlPoints: [',
      ...rows,
      '  ],',
      `  length: ${r1(length)},`,
      '  sections: [',
      ...sections.map((s) => `    { id: '${s.id}', name: ${JSON.stringify(s.name)}, from: ${s.from} },`),
      '  ],',
      `  tunnel: { from: ${tunnel.from}, to: ${tunnel.to} },`,
      `  viaduct: { from: ${viaduct.from}, to: ${viaduct.to} },`,
      `  overlook: ${overlook},`,
      '  pads: [',
      ...pads.map((p) => `    { x: ${p.x}, z: ${p.z}, y: ${p.y}, radius: ${p.radius}, inner: ${p.inner}${p.tilt ? `, tilt: [${p.tilt[0]}, ${p.tilt[1]}]` : ''} },`),
      '  ],',
      '};',
    ].join('\n');
    writeFileSync(SCENE_FILE, src.slice(0, begin) + block + '\n' + src.slice(end));
  }

  expect(length).toBeGreaterThan(4000);
  expect(length).toBeLessThan(6000);
  expect(minSmooth).toBeGreaterThan(16);
  expect(minRadius).toBeGreaterThan(13);
  expect(planRadius({ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 2, z: 0 })).toBe(Infinity);
});
