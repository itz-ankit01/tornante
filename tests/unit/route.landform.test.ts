import { describe, expect, it, vi } from 'vitest';
import { LAKE_GENERATED, LAKE_LANDFORM, LAKE_LEVEL, SCENE_LAKE } from '../../src/config/scene-lake';
import { createLandform } from '../../src/route/landform';
import { fbm, hash01, noise2, ridged } from '../../src/route/noise';
import { createRoadPath } from '../../src/world/road-path';

// These tests build the whole 5 km route: generous limits, so a busy machine does not fail them.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 300_000 });

const DEG = Math.PI / 180;
const land = createLandform(LAKE_LANDFORM);

describe('route noise', () => {
  it('is deterministic, bounded and continuous', () => {
    let max = 0;
    for (let i = 0; i < 4000; i++) {
      const x = i * 0.137 - 200, y = i * 0.071 + 31;
      const n = noise2(x, y, 5);
      expect(n).toBe(noise2(x, y, 5));
      max = Math.max(max, Math.abs(n));
      // a small step moves the value a little
      expect(Math.abs(noise2(x + 0.001, y, 5) - n)).toBeLessThan(0.01);
    }
    expect(max).toBeGreaterThan(0.5);
    expect(max).toBeLessThan(1.05);
    expect(noise2(3.3, 4.4, 1)).not.toBe(noise2(3.3, 4.4, 2));
  });

  it('keeps fractal and ridged noise in their ranges', () => {
    for (let i = 0; i < 2000; i++) {
      const f = fbm(i * 0.31, i * 0.17, 9, 4), r = ridged(i * 0.31, i * 0.17, 9, 4);
      expect(Math.abs(f)).toBeLessThan(1.05);
      expect(r).toBeGreaterThanOrEqual(0);
      expect(r).toBeLessThanOrEqual(1);
    }
    for (let i = 0; i < 100; i++) {
      const h = hash01(i, i * 7, 3, 11);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(1);
    }
  });
});

describe('lake landform', () => {
  it('has a lake in the middle and land round it', () => {
    const { cx, cz } = LAKE_LANDFORM.lake;
    expect(land.heightAt(cx, cz)).toBeLessThan(LAKE_LEVEL - 10);
    expect(land.shoreDistance(cx, cz)).toBeLessThan(0);
    for (let deg = 0; deg < 360; deg += 15) {
      const [x0, z0] = land.pointAt(deg * DEG, 0);
      expect(Math.abs(land.shoreDistance(x0, z0))).toBeLessThan(0.01);
      const [x1, z1] = land.pointAt(deg * DEG, 40);
      expect(land.shoreDistance(x1, z1)).toBeCloseTo(40, 1);
      // (the villages stand out into the lake on their own ground, and bring their harbours with them)
      if (land.insertCore(x1, z1) === 0) expect(land.heightAt(x1, z1)).toBeGreaterThan(LAKE_LEVEL);
      const [x2, z2] = land.pointAt(deg * DEG, -40);
      if (land.insertCore(x2, z2) === 0) expect(land.heightAt(x2, z2)).toBeLessThan(LAKE_LEVEL);
    }
  });

  it('rises steadily from the water on the plain profile, and the contour finds a height again', () => {
    for (let deg = 0; deg < 360; deg += 20) {
      let prev = -Infinity;
      for (let s = 0; s <= 600; s += 5) {
        const h = land.profileHeight(deg * DEG, s);
        expect(h).toBeGreaterThanOrEqual(prev - 1e-9);
        prev = h;
      }
      for (const y of [6, 20, 60]) {
        const s = land.profileContour(deg * DEG, y);
        expect(land.profileHeight(deg * DEG, s)).toBeCloseTo(y, 2);
      }
    }
  });

  it('is continuous: no cliffs between points half a metre apart', () => {
    let worst = 0;
    for (let i = 0; i < 6000; i++) {
      const a = hash01(i, 1) * Math.PI * 2, r = 200 + hash01(i, 2) * 5000;
      const x = Math.cos(a) * r, z = Math.sin(a) * r;
      worst = Math.max(worst, Math.abs(land.heightAt(x + 0.5, z) - land.heightAt(x, z)), Math.abs(land.heightAt(x, z + 0.5) - land.heightAt(x, z)));
    }
    // steeper than 6 in 1 nowhere
    expect(worst).toBeLessThan(3);
  });

  it('has the inlet, the valley behind it and peaks that carry snow', () => {
    // the inlet: water where the smooth oval would have land
    const inlet = LAKE_LANDFORM.lake.features.reduce((a, b) => (b.amp > a.amp ? b : a));
    const th = inlet.thetaDeg * DEG;
    const [bx, bz] = land.pointAt(th, 60, true);
    expect(land.heightAt(bx, bz)).toBeLessThan(LAKE_LEVEL);
    // the valley floor behind the inlet's head stays low for kilometres, its flanks stand over it
    const [hx, hz] = land.pointAt(th, 0);
    const dx = LAKE_LANDFORM.lake.a * Math.cos(th), dz = LAKE_LANDFORM.lake.b * Math.sin(th), l = Math.hypot(dx, dz);
    for (const along of [400, 1500, 3000]) {
      const fx = hx + (dx / l) * along, fz = hz + (dz / l) * along;
      const floor = land.heightAt(fx, fz);
      expect(floor).toBeLessThan(LAKE_LEVEL + 12 + along * 0.03);
      const side = 300 + along * 0.6;
      expect(Math.max(land.heightAt(fx - (dz / l) * side, fz + (dx / l) * side), land.heightAt(fx + (dz / l) * side, fz - (dx / l) * side))).toBeGreaterThan(floor + 30);
    }
    const highest = Math.max(...LAKE_LANDFORM.peaks.map((p) => land.heightAt(p.x, p.z)));
    expect(highest).toBeGreaterThan(LAKE_LEVEL + 1000);
    expect(highest).toBeLessThan(LAKE_LEVEL + 2200);
  });

  it('flattens the ledges', () => {
    for (const pad of LAKE_LANDFORM.pads) {
      expect(land.heightAt(pad.x, pad.z)).toBeCloseTo(pad.y, 3);
      // a tilted ledge (the lay-by, which follows its road's grade) is a plane, not a level
      const off = pad.radius * 0.3;
      expect(land.heightAt(pad.x + off, pad.z)).toBeCloseTo(pad.y + (pad.tilt?.[0] ?? 0) * off, 3);
      expect(land.heightAt(pad.x, pad.z - off)).toBeCloseTo(pad.y - (pad.tilt?.[1] ?? 0) * off, 3);
    }
  });

  it('lays the overlook lay-by level with the road beside it', () => {
    const road = createRoadPath(SCENE_LAKE.road);
    const worst = { step: 0 };
    for (let d = LAKE_GENERATED.overlook - 14; d <= LAKE_GENERATED.overlook + 14; d += 2) {
      const s = road.sample(d);
      const l = Math.hypot(s.tangent.x, s.tangent.z);
      // 12 m out on the lake side (the right of the direction of travel)
      const x = s.position.x - (s.tangent.z / l) * 12, z = s.position.z + (s.tangent.x / l) * 12;
      worst.step = Math.max(worst.step, Math.abs(land.heightAt(x, z) - s.position.y));
    }
    expect(worst.step).toBeLessThan(0.3);
  });
});
