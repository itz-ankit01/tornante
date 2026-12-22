import { describe, expect, it, vi } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, LAKE_MOOD_NAMES, LAKE_ROUTE_DESIGN, LAKE_SCENES, LAKE_SECTIONS, lakeMoodOf, lakeSky, SCENE_LAKE } from '../../src/config/scene-lake';
import { createLandform } from '../../src/route/landform';
import { pickControlPoints, planRadius, smoothTrace, traceRoute } from '../../src/route/design';
import { createRoadPath } from '../../src/world/road-path';
import { rotatedAzimuth } from '../../src/render/sky-analysis';
import { skyInfo, sunForSky } from '../../src/render/sky-library';

// These tests build the whole 5 km route: generous limits, so a busy machine does not fail them.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 });

const road = createRoadPath(SCENE_LAKE.road);

describe('lake scene data', () => {
  it('is a closed loop of 4 to 6 km', () => {
    expect(SCENE_LAKE.road.closed).toBe(true);
    expect(road.length).toBeGreaterThan(4000);
    expect(road.length).toBeLessThan(6000);
    expect(road.length).toBeCloseTo(LAKE_GENERATED.length, 0);
    expect(SCENE_LAKE.road.spawnDistance).toBeLessThan(road.length);
  });

  it('is driven clockwise with the lake on the right', () => {
    const { cx, cz } = LAKE_LANDFORM.lake;
    let right = 0, n = 0;
    for (let d = 0; d < road.length; d += 25) {
      const s = road.sample(d);
      if ((cx - s.position.x) * s.right.x + (cz - s.position.z) * s.right.z > 0) right++;
      n++;
    }
    // (the middle leg of the hairpins runs the other way)
    expect(right / n).toBeGreaterThan(0.9);
  });

  it('has no kink: the tightest turn is a hairpin a car can take, and the grades are a mountain road\'s', () => {
    const heading = (d: number): number => { const t = road.sample(d).tangent; return Math.atan2(t.z, t.x); };
    let tightest = Infinity, steepest = 0;
    for (let d = 0; d < road.length; d += 2) {
      let dh = heading(d + 5) - heading(d - 5);
      dh -= Math.PI * 2 * Math.round(dh / (Math.PI * 2));
      if (Math.abs(dh) > 1e-9) tightest = Math.min(tightest, 10 / Math.abs(dh));
      const t = road.sample(d).tangent;
      steepest = Math.max(steepest, Math.abs(t.y) / Math.hypot(t.x, t.z));
    }
    expect(tightest).toBeGreaterThan(16);
    expect(tightest).toBeLessThan(30); // there are hairpins
    expect(steepest).toBeLessThan(0.1);
    // real elevation change: the shore, the climb to the overlook
    let lo = Infinity, hi = -Infinity;
    for (let d = 0; d < road.length; d += 10) { const y = road.sample(d).position.y; lo = Math.min(lo, y); hi = Math.max(hi, y); }
    expect(hi - lo).toBeGreaterThan(60);
    expect(lo).toBeGreaterThan(SCENE_LAKE.water!.level + 3);
  });

  it('names its sections in driving order and puts the structures in theirs', () => {
    expect(LAKE_SECTIONS.length).toBeGreaterThanOrEqual(6);
    expect(LAKE_SECTIONS[0]!.from).toBe(0);
    for (let i = 1; i < LAKE_SECTIONS.length; i++) expect(LAKE_SECTIONS[i]!.from).toBeGreaterThan(LAKE_SECTIONS[i - 1]!.from + 100);
    expect(LAKE_SECTIONS[LAKE_SECTIONS.length - 1]!.from).toBeLessThan(road.length - 100);
    expect(new Set(LAKE_SECTIONS.map((s) => s.name)).size).toBe(LAKE_SECTIONS.length);
    const span = (id: string): [number, number] => {
      const i = LAKE_SECTIONS.findIndex((s) => s.id === id);
      return [LAKE_SECTIONS[i]!.from, LAKE_SECTIONS[i + 1]?.from ?? road.length];
    };
    const { tunnel, viaduct, overlook } = LAKE_GENERATED;
    expect(tunnel.from).toBeGreaterThan(span('gola-del-corvo')[0]);
    expect(tunnel.to).toBeLessThan(span('gola-del-corvo')[1]);
    expect(tunnel.to - tunnel.from).toBeGreaterThan(40);
    expect(tunnel.to - tunnel.from).toBeLessThan(250);
    expect(viaduct.from).toBeGreaterThan(span('valmora')[0]);
    expect(viaduct.to).toBeLessThan(span('valmora')[1]);
    expect(viaduct.to - viaduct.from).toBeGreaterThan(60);
    expect(overlook).toBeGreaterThan(span('belvedere')[0] - 80);
    expect(overlook).toBeLessThan(span('abetaia')[0] + 80);
  });

  it('carries no name of the game that set the bar', () => {
    const text = JSON.stringify([LAKE_SECTIONS, SCENE_LAKE.id]).toLowerCase();
    for (const word of ['strada', 'passo sera', 'lago di sera', 'bosco verde', 'verona']) expect(text).not.toContain(word);
  });

  it('agrees with the sky it names, in every mood: the sun stands where the turned dome has its glow', () => {
    for (const mood of LAKE_MOOD_NAMES) {
      const scene = LAKE_SCENES[mood];
      expect(lakeMoodOf(scene), mood).toBe(mood);
      const info = skyInfo(scene.skyDome!.image);
      expect(info, mood).not.toBeNull();
      expect(info!.hdr, mood).toBe(scene.environment.hdri);
      expect(info!.sunAzimuthDeg, mood).toBeCloseTo(lakeSky(mood).imageAzimuthDeg, 1);
      const glow = rotatedAzimuth(info!.sunAzimuthDeg, scene.skyDome!.rotationDeg);
      const diff = Math.abs(((glow - scene.sun.azimuthDeg + 540) % 360) - 180);
      expect(diff, mood).toBeLessThan(1);
      const suggested = sunForSky(scene.skyDome!.image, scene.skyDome!.rotationDeg);
      expect(suggested, mood).not.toBeNull();
      expect(Math.abs(suggested!.sun.elevationDeg - scene.sun.elevationDeg), mood).toBeLessThan(3);
    }
  });

  it('is what the design tool makes of the design (the generated block is up to date)', () => {
    const land = createLandform({ ...LAKE_LANDFORM, pads: [] });
    const picked = pickControlPoints(smoothTrace(traceRoute(land, LAKE_ROUTE_DESIGN), 6, 0.5));
    expect(picked.length).toBe(LAKE_GENERATED.controlPoints.length);
    for (let i = 0; i < picked.length; i += 7) {
      const p = picked[i]!, q = LAKE_GENERATED.controlPoints[i]!;
      expect(Math.hypot(p.x - q[0], p.y - q[1], p.z - q[2])).toBeLessThan(0.02);
    }
  });
});

describe('road design', () => {
  it('spaces control points by the bend and never jumps the spacing', () => {
    const land = createLandform({ ...LAKE_LANDFORM, pads: [] });
    const picked = pickControlPoints(smoothTrace(traceRoute(land, LAKE_ROUTE_DESIGN), 6, 0.5));
    const gaps = picked.map((p, i) => { const q = picked[(i + 1) % picked.length]!; return Math.hypot(q.x - p.x, q.z - p.z); });
    expect(Math.min(...gaps)).toBeGreaterThan(5);
    expect(Math.max(...gaps)).toBeLessThan(48);
    for (let i = 0; i < gaps.length; i++) {
      const a = gaps[i]!, b = gaps[(i + 1) % gaps.length]!;
      expect(Math.max(a, b) / Math.min(a, b)).toBeLessThan(2.6);
    }
  });

  it('measures the radius through three points', () => {
    expect(planRadius({ x: 0, z: 0 }, { x: 1, z: 0 }, { x: 2, z: 0 })).toBe(Infinity);
    expect(planRadius({ x: 10, z: 0 }, { x: 0, z: 10 }, { x: -10, z: 0 })).toBeCloseTo(10, 6);
  });
});
