import { describe, expect, it } from 'vitest';
import {
  distanceAhead,
  findNextLandmark,
  landmarksWithin,
  nextLandmark,
  normaliseLandmarks,
  passedLandmark,
  routeProgress,
  type RouteInfo,
} from '../../src/hud/landmarks';

const LOOP: RouteInfo = { length: 3000, closed: true };
const OPEN: RouteInfo = { length: 3000, closed: false };

const PLACES = normaliseLandmarks(
  [
    { name: 'Stone Viaduct', distance: 905 },
    { name: 'Beech Hollow', distance: 420 },
    { name: 'Summit Gap', distance: 2860 },
    { name: 'Lake Overlook', distance: 2180 },
  ],
  LOOP,
);

describe('hud/landmarks — normalising', () => {
  it('sorts by distance', () => {
    expect(PLACES.map((p) => p.name)).toEqual(['Beech Hollow', 'Stone Viaduct', 'Lake Overlook', 'Summit Gap']);
  });

  it('drops unnamed and non-finite entries and trims names', () => {
    const cleaned = normaliseLandmarks(
      [
        { name: '  Old Mill  ', distance: 100 },
        { name: '', distance: 200 },
        { name: '   ', distance: 300 },
        { name: 'Nowhere', distance: Number.NaN },
        { name: 'Infinity Point', distance: Number.POSITIVE_INFINITY },
        null as unknown as { name: string; distance: number },
        { name: 42 as unknown as string, distance: 10 },
      ],
      LOOP,
    );
    expect(cleaned).toEqual([{ name: 'Old Mill', distance: 100 }]);
  });

  it('wraps distances on a loop and clamps them on an open road', () => {
    const raw = [
      { name: 'Before', distance: -100 },
      { name: 'Beyond', distance: 3400 },
    ];
    expect(normaliseLandmarks(raw, LOOP)).toEqual([
      { name: 'Beyond', distance: 400 },
      { name: 'Before', distance: 2900 },
    ]);
    expect(normaliseLandmarks(raw, OPEN)).toEqual([
      { name: 'Before', distance: 0 },
      { name: 'Beyond', distance: 3000 },
    ]);
  });

  it('removes exact duplicates but keeps two places at the same spot', () => {
    const cleaned = normaliseLandmarks(
      [
        { name: 'Gate', distance: 50 },
        { name: 'Gate', distance: 50 },
        { name: 'Arch', distance: 50 },
      ],
      LOOP,
    );
    expect(cleaned).toEqual([
      { name: 'Arch', distance: 50 },
      { name: 'Gate', distance: 50 },
    ]);
  });

  it('does not mutate its input', () => {
    const input = [
      { name: 'B', distance: 2 },
      { name: 'A', distance: 1 },
    ];
    normaliseLandmarks(input, LOOP);
    expect(input.map((p) => p.name)).toEqual(['B', 'A']);
  });
});

describe('hud/landmarks — distance ahead', () => {
  it('wraps forwards on a loop', () => {
    expect(distanceAhead(100, 400, LOOP)).toBe(300);
    expect(distanceAhead(2900, 100, LOOP)).toBe(200);
    expect(distanceAhead(400, 100, LOOP)).toBe(2700);
    expect(distanceAhead(250, 250, LOOP)).toBe(0);
    expect(distanceAhead(3250, 400, LOOP)).toBe(150);
  });

  it('is signed on an open road', () => {
    expect(distanceAhead(100, 400, OPEN)).toBe(300);
    expect(distanceAhead(400, 100, OPEN)).toBe(-300);
    expect(distanceAhead(-50, 4000, OPEN)).toBe(3000);
  });

  it('is safe on an empty route', () => {
    expect(distanceAhead(10, 20, { length: 0, closed: true })).toBe(0);
  });
});

describe('hud/landmarks — the next landmark', () => {
  it('picks the first landmark ahead', () => {
    const next = nextLandmark(PLACES, 500, LOOP);
    expect(next?.landmark.name).toBe('Stone Viaduct');
    expect(next?.index).toBe(1);
    expect(next?.ahead).toBe(405);
  });

  it('moves on the moment a landmark is behind', () => {
    expect(nextLandmark(PLACES, 904.9, LOOP)?.landmark.name).toBe('Stone Viaduct');
    expect(nextLandmark(PLACES, 905, LOOP)?.landmark.name).toBe('Stone Viaduct');
    expect(nextLandmark(PLACES, 905, LOOP)?.ahead).toBe(0);
    expect(nextLandmark(PLACES, 905.1, LOOP)?.landmark.name).toBe('Lake Overlook');
  });

  it('wraps to the first landmark after the last one on a loop', () => {
    const next = nextLandmark(PLACES, 2900, LOOP);
    expect(next?.landmark.name).toBe('Beech Hollow');
    expect(next?.index).toBe(0);
    expect(next?.ahead).toBe(520);
  });

  it('wraps the car\'s own distance too', () => {
    expect(nextLandmark(PLACES, 3000 + 500, LOOP)?.landmark.name).toBe('Stone Viaduct');
    expect(nextLandmark(PLACES, -100, LOOP)?.landmark.name).toBe('Beech Hollow');
    expect(nextLandmark(PLACES, -100, LOOP)?.ahead).toBe(520);
  });

  it('returns nothing past the last landmark of an open road', () => {
    const open = normaliseLandmarks(PLACES, OPEN);
    expect(nextLandmark(open, 2900, OPEN)).toBeNull();
    expect(nextLandmark(open, 100, OPEN)?.landmark.name).toBe('Beech Hollow');
  });

  it('can keep a just-passed landmark for a few metres', () => {
    expect(nextLandmark(PLACES, 915, LOOP, 20)?.landmark.name).toBe('Stone Viaduct');
    expect(nextLandmark(PLACES, 915, LOOP, 20)?.ahead).toBe(0);
    expect(nextLandmark(PLACES, 930, LOOP, 20)?.landmark.name).toBe('Lake Overlook');
  });

  it('handles an empty list', () => {
    expect(nextLandmark([], 100, LOOP)).toBeNull();
  });

  it('has an allocation-free form that writes into a scratch object', () => {
    const out = { index: 99, ahead: 99 };
    for (const route of [LOOP, OPEN]) {
      const places = normaliseLandmarks(PLACES, route);
      for (let d = -200; d < 3400; d += 37) {
        for (const tolerance of [0, 20]) {
          const expected = nextLandmark(places, d, route, tolerance);
          const found = findNextLandmark(places, d, route, out, tolerance);
          expect(found).toBe(expected !== null);
          expect(out.index).toBe(expected?.index ?? -1);
          expect(out.ahead).toBe(expected?.ahead ?? 0);
        }
      }
    }
    expect(findNextLandmark([], 100, LOOP, out)).toBe(false);
    expect(out).toEqual({ index: -1, ahead: 0 });
  });
});

describe('hud/landmarks — landmarks in range', () => {
  it('lists the landmarks ahead within the range, nearest first', () => {
    const near = landmarksWithin(PLACES, 300, LOOP, 700);
    expect(near.map((n) => n.landmark.name)).toEqual(['Beech Hollow', 'Stone Viaduct']);
    expect(near.map((n) => n.ahead)).toEqual([120, 605]);
    expect(near.map((n) => n.index)).toEqual([0, 1]);
  });

  it('looks across the seam of a loop', () => {
    const near = landmarksWithin(PLACES, 2800, LOOP, 700);
    expect(near.map((n) => n.landmark.name)).toEqual(['Summit Gap', 'Beech Hollow']);
    expect(near.map((n) => n.ahead)).toEqual([60, 620]);
  });

  it('never lists a landmark twice, even with a range longer than the lap', () => {
    const all = landmarksWithin(PLACES, 1000, LOOP, 10_000);
    expect(all).toHaveLength(4);
    expect(new Set(all.map((n) => n.index)).size).toBe(4);
    for (let i = 1; i < all.length; i++) expect(all[i]!.ahead).toBeGreaterThan(all[i - 1]!.ahead);
  });

  it('stops at the end of an open road', () => {
    const open = normaliseLandmarks(PLACES, OPEN);
    expect(landmarksWithin(open, 2000, OPEN, 5000).map((n) => n.landmark.name)).toEqual(['Lake Overlook', 'Summit Gap']);
    expect(landmarksWithin(open, 2900, OPEN, 5000)).toEqual([]);
  });

  it('returns nothing for an empty list or a zero range', () => {
    expect(landmarksWithin([], 0, LOOP, 500)).toEqual([]);
    expect(landmarksWithin(PLACES, 0, LOOP, 0)).toEqual([]);
  });
});

describe('hud/landmarks — progress and passing', () => {
  it('reports progress along the route, per lap on a loop', () => {
    expect(routeProgress(0, LOOP)).toBe(0);
    expect(routeProgress(750, LOOP)).toBe(0.25);
    expect(routeProgress(3750, LOOP)).toBe(0.25);
    expect(routeProgress(3750, OPEN)).toBe(1);
    expect(routeProgress(-10, OPEN)).toBe(0);
    expect(routeProgress(10, { length: 0, closed: false })).toBe(0);
  });

  it('detects a landmark crossed between two frames', () => {
    expect(passedLandmark(PLACES, 900, 906, LOOP)).toBe(1);
    expect(passedLandmark(PLACES, 899, 904, LOOP)).toBe(-1);
    expect(passedLandmark(PLACES, 905, 906, LOOP)).toBe(-1); // already on it: counted the frame before
    expect(passedLandmark(PLACES, 904, 905, LOOP)).toBe(1); // reaching it exactly counts
  });

  it('detects a crossing across the seam of a loop', () => {
    const places = normaliseLandmarks([{ name: 'Start Arch', distance: 5 }], LOOP);
    expect(passedLandmark(places, 2998, 8, LOOP)).toBe(0);
    expect(passedLandmark(places, 2990, 2999, LOOP)).toBe(-1);
  });

  it('ignores reversing, standing still, teleports and bad input', () => {
    expect(passedLandmark(PLACES, 906, 900, LOOP)).toBe(-1);
    expect(passedLandmark(PLACES, 900, 900, LOOP)).toBe(-1);
    expect(passedLandmark(PLACES, 100, 2000, LOOP)).toBe(-1); // a reset, not a drive past three places
    expect(passedLandmark(PLACES, Number.NaN, 906, LOOP)).toBe(-1);
    expect(passedLandmark(PLACES, 900, Number.NaN, LOOP)).toBe(-1);
    expect(passedLandmark([], 900, 906, LOOP)).toBe(-1);
  });

  it('works on an open road', () => {
    const open = normaliseLandmarks(PLACES, OPEN);
    expect(passedLandmark(open, 2855, 2862, OPEN)).toBe(3);
    expect(passedLandmark(open, 2862, 2855, OPEN)).toBe(-1);
  });
});
