import { describe, expect, it } from 'vitest';
import { CatmullRomRoadPath, createRoadFrame, createRoadPath } from '../../src/world/road-path';
import { SCENE_AUTUMN } from '../../src/config/scene-autumn';

const circlePoints = (r: number, n: number, y = 0): [number, number, number][] =>
  Array.from({ length: n }, (_, i) => {
    const a = (i / n) * Math.PI * 2;
    return [r * Math.cos(a), y, r * Math.sin(a)];
  });

describe('CatmullRomRoadPath: straight open road', () => {
  const road = new CatmullRomRoadPath({ controlPoints: [[0, 0, 0], [50, 0, 0], [100, 0, 0]], closed: false, halfWidth: 3.2 });

  it('has the chord length and clamps out-of-range distances', () => {
    expect(road.length).toBeCloseTo(100, 6);
    expect(road.closed).toBe(false);
    expect(road.sample(-10).position.x).toBeCloseTo(0, 6);
    expect(road.sample(250).position.x).toBeCloseTo(100, 6);
  });

  it('frames are +X forward, +Z right, +Y up with zero curvature', () => {
    const s = road.sample(37.5);
    expect(s.position.x).toBeCloseTo(37.5, 6);
    expect(s.tangent.x).toBeCloseTo(1, 9);
    expect(s.right.z).toBeCloseTo(1, 9);
    expect(s.up.y).toBeCloseTo(1, 9);
    expect(s.curvature).toBeCloseTo(0, 9);
    expect(s.halfWidth).toBe(3.2);
    expect(s.distance).toBeCloseTo(37.5, 9);
  });

  it('closest returns distance and signed lateral (positive = right)', () => {
    expect(road.closest({ x: 20, y: 5, z: 2.5 })).toEqual({ distance: expect.closeTo(20, 6), lateral: expect.closeTo(2.5, 6) });
    expect(road.closest({ x: 70, y: 0, z: -1.25 }, 65).lateral).toBeCloseTo(-1.25, 6);
  });
});

describe('CatmullRomRoadPath: closed circle', () => {
  const R = 80;
  const road = new CatmullRomRoadPath({ controlPoints: circlePoints(R, 24), closed: true, halfWidth: 3 });

  it('approximates the circumference and curvature', () => {
    expect(road.length / (2 * Math.PI * R)).toBeCloseTo(1, 2);
    for (let d = 0; d < road.length; d += 37) {
      const s = road.sample(d);
      // counter-clockwise in X→Z turns toward the centre, which is to the right: negative curvature
      expect(Math.abs(s.curvature * R + 1)).toBeLessThan(0.08);
      expect(Math.hypot(s.position.x, s.position.z)).toBeCloseTo(R, 0);
    }
  });

  it('wraps distances on closed roads', () => {
    const a = road.sample(5), b = road.sample(road.length + 5), c = road.sample(-road.length + 5);
    expect(b.position.x).toBeCloseTo(a.position.x, 6);
    expect(c.position.z).toBeCloseTo(a.position.z, 6);
    const end = road.sample(road.length - 1e-9), start = road.sample(0);
    expect(end.position.x).toBeCloseTo(start.position.x, 4);
    expect(end.tangent.z).toBeCloseTo(start.tangent.z, 3);
  });

  it('arc length is consistent with positions', () => {
    for (const d of [0, 100, 250, road.length - 2]) {
      const a = road.sample(d).position, b = road.sample(d + 1).position;
      expect(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z)).toBeCloseTo(1, 3);
    }
  });

  it('closest finds offsets with and without hints, across the seam', () => {
    for (const [d, lat] of [[10, 2], [road.length - 0.5, -1.5], [200, 0.25], [0.1, 4]] as const) {
      const s = road.sample(d);
      const p = { x: s.position.x + s.right.x * lat, y: 0, z: s.position.z + s.right.z * lat };
      const free = road.closest(p);
      const hinted = road.closest(p, d + 3);
      for (const r of [free, hinted]) {
        const wrapped = ((r.distance - d + road.length * 1.5) % road.length) - road.length / 2;
        expect(Math.abs(wrapped)).toBeLessThan(0.01);
        expect(r.lateral).toBeCloseTo(lat, 2);
      }
    }
  });

  it('a stale hint falls back to a full search', () => {
    const s = road.sample(300);
    const r = road.closest({ x: s.position.x, y: 0, z: s.position.z }, 20);
    expect(Math.abs(r.distance - 300)).toBeLessThan(0.01);
  });

  it('frameAt matches sample()', () => {
    const f = road.frameAt(123.4, createRoadFrame());
    const s = road.sample(123.4);
    expect(f.px).toBeCloseTo(s.position.x, 9);
    expect(f.curvature).toBeCloseTo(s.curvature, 9);
  });
});

describe('CatmullRomRoadPath: validation', () => {
  it('rejects too few or non-finite points', () => {
    expect(() => new CatmullRomRoadPath({ controlPoints: [[0, 0, 0]], closed: false, halfWidth: 3 })).toThrow();
    expect(() => new CatmullRomRoadPath({ controlPoints: [[0, 0, 0], [1, 0, 0]], closed: true, halfWidth: 3 })).toThrow();
    expect(() => new CatmullRomRoadPath({ controlPoints: [[0, 0, 0], [Number.NaN, 0, 0]], closed: false, halfWidth: 3 })).toThrow();
  });

  it('tolerates coincident control points', () => {
    const road = new CatmullRomRoadPath({ controlPoints: [[0, 0, 0], [0, 0, 0], [10, 0, 0], [20, 0, 5]], closed: false, halfWidth: 3 });
    expect(Number.isFinite(road.length)).toBe(true);
    expect(Number.isFinite(road.sample(road.length / 2).curvature)).toBe(true);
  });
});

describe('scene-autumn road', () => {
  const road = createRoadPath(SCENE_AUTUMN.road);

  it('is a ~2 km closed loop with gentle curves, mild grades and room between its parts', () => {
    let maxK = 0, maxGrade = 0, minY = Infinity, maxY = -Infinity;
    const pts: { d: number; x: number; z: number }[] = [];
    for (let d = 0; d < road.length; d += 2) {
      const s = road.sample(d);
      maxK = Math.max(maxK, Math.abs(s.curvature));
      maxGrade = Math.max(maxGrade, Math.abs(s.tangent.y) / Math.hypot(s.tangent.x, s.tangent.z));
      minY = Math.min(minY, s.position.y);
      maxY = Math.max(maxY, s.position.y);
      pts.push({ d, x: s.position.x, z: s.position.z });
    }
    // separation between parts of the loop that are far apart along the road
    let minSep = Infinity;
    for (let i = 0; i < pts.length; i += 3) {
      for (let j = i + 3; j < pts.length; j += 3) {
        const along = Math.min(Math.abs(pts[i]!.d - pts[j]!.d), road.length - Math.abs(pts[i]!.d - pts[j]!.d));
        if (along < 400) continue;
        minSep = Math.min(minSep, Math.hypot(pts[i]!.x - pts[j]!.x, pts[i]!.z - pts[j]!.z));
      }
    }
    console.info(`[scene-autumn] length ${road.length.toFixed(1)} m, min radius ${(1 / maxK).toFixed(1)} m, max grade ${(maxGrade * 100).toFixed(2)} %, elevation ${minY.toFixed(2)}..${maxY.toFixed(2)} m, min separation ${minSep.toFixed(1)} m`);
    expect(road.closed).toBe(true);
    expect(road.length).toBeGreaterThan(1800);
    expect(road.length).toBeLessThan(2300);
    expect(1 / maxK).toBeGreaterThan(45);
    expect(maxGrade).toBeLessThan(0.06);
    expect(minSep).toBeGreaterThan(150);
    expect(road.sample(SCENE_AUTUMN.road.spawnDistance).halfWidth).toBe(SCENE_AUTUMN.road.laneWidth);
  });
});
