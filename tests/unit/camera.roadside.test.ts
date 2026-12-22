import { describe, expect, it } from 'vitest';
import { DEFAULT_ANCHOR_OPTIONS, generateRoadsideAnchors, mulberry32 } from '../../src/camera/anchors';
import type { RoadsideAnchor } from '../../src/camera/anchors';
import {
  DEFAULT_SELECTION_PARAMS,
  carInView,
  createSelectionState,
  findNextShot,
  signedOffset,
  updateShot,
} from '../../src/camera/selection';
import type { ShotWindow, TrackInfo } from '../../src/camera/selection';
import type { RoadPath, RoadSample, Vec3 } from '../../src/app/types';

// ---------------------------------------------------------------------------------------------
// Synthetic RoadPath: a dense polyline with an arc-length table (the real one lives in world/).
// ---------------------------------------------------------------------------------------------

function makeRoad(curve: (t: number) => [number, number, number], closed: boolean, halfWidth = 3.2, n = 4000): RoadPath {
  const pts: Vec3[] = [];
  for (let i = 0; i <= n; i++) {
    const [x, y, z] = curve(i / n);
    pts.push({ x, y, z });
  }
  const cum = [0];
  for (let i = 1; i <= n; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    cum.push(cum[i - 1]! + Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z));
  }
  const length = cum[n]!;
  const locate = (d: number) => {
    let lo = 0;
    let hi = n - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (cum[mid]! <= d) lo = mid;
      else hi = mid - 1;
    }
    const span = cum[lo + 1]! - cum[lo]!;
    return { i: lo, f: span > 0 ? (d - cum[lo]!) / span : 0 };
  };
  const norm = (v: Vec3): Vec3 => {
    const l = Math.hypot(v.x, v.y, v.z) || 1;
    return { x: v.x / l, y: v.y / l, z: v.z / l };
  };
  const sample = (distance: number): RoadSample => {
    const d = closed ? distance - length * Math.floor(distance / length) : Math.min(Math.max(distance, 0), length);
    const { i, f } = locate(d);
    const a = pts[i]!;
    const b = pts[i + 1]!;
    const tangent = norm({ x: b.x - a.x, y: b.y - a.y, z: b.z - a.z });
    const right = norm({ x: -tangent.z, y: 0, z: tangent.x }); // tangent × up
    const up = norm({
      x: right.y * tangent.z - right.z * tangent.y,
      y: right.z * tangent.x - right.x * tangent.z,
      z: right.x * tangent.y - right.y * tangent.x,
    });
    return {
      position: { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, z: a.z + (b.z - a.z) * f },
      tangent,
      up,
      right,
      distance: d,
      curvature: 0,
      halfWidth,
    };
  };
  const closest = (point: Vec3) => {
    let best = Infinity;
    let bi = 0;
    for (let i = 0; i < n; i++) {
      const p = pts[i]!;
      const d2 = (p.x - point.x) ** 2 + (p.z - point.z) ** 2;
      if (d2 < best) {
        best = d2;
        bi = i;
      }
    }
    const s = sample(cum[bi]!);
    const lateral = (point.x - s.position.x) * s.right.x + (point.z - s.position.z) * s.right.z;
    return { distance: cum[bi]!, lateral };
  };
  return { length, closed, sample, closest };
}

/** ~1.9 km closed loop with gentle S-curves and mild elevation, like the spec's road. */
const loop = makeRoad((t) => {
  const a = t * Math.PI * 2;
  return [300 * Math.cos(a) + 45 * Math.cos(3 * a), 4 * Math.sin(2 * a), 200 * Math.sin(a) + 35 * Math.sin(2 * a)];
}, true);
const straight = makeRoad((t) => [t * 1000, 0, 0], false, 3.2, 1000);
const tightCircle = makeRoad((t) => [60 * Math.cos(t * Math.PI * 2), 0, 60 * Math.sin(t * Math.PI * 2)], true);

function lateralOf(road: RoadPath, anchor: RoadsideAnchor): number {
  const s = road.sample(anchor.station);
  return (anchor.position.x - s.position.x) * s.right.x + (anchor.position.z - s.position.z) * s.right.z;
}

describe('generateRoadsideAnchors', () => {
  const anchors = generateRoadsideAnchors(loop);

  it('places one anchor about every 70 m with jitter', () => {
    expect(loop.length).toBeGreaterThan(1600);
    expect(anchors.length).toBe(Math.round(loop.length / 70));
    const step = loop.length / anchors.length;
    for (let i = 1; i < anchors.length; i++) {
      const gap = anchors[i]!.station - anchors[i - 1]!.station;
      expect(gap).toBeGreaterThanOrEqual(step * 0.69);
      expect(gap).toBeLessThanOrEqual(step * 1.31);
    }
    for (const a of anchors) {
      expect(a.station).toBeGreaterThanOrEqual(0);
      expect(a.station).toBeLessThan(loop.length);
    }
  });

  it('alternates sides', () => {
    anchors.forEach((a, i) => expect(a.side).toBe(i % 2 === 0 ? 1 : -1));
  });

  it('puts tripods 1.2–4 m up just beyond the paved edge on their side', () => {
    const tripods = anchors.filter((a) => a.kind === 'tripod');
    expect(tripods.length).toBeGreaterThan(anchors.length * 0.7);
    for (const a of tripods) {
      const surface = loop.sample(a.station);
      expect(a.height).toBeGreaterThanOrEqual(1.2);
      expect(a.height).toBeLessThanOrEqual(4);
      expect(a.position.y - surface.position.y).toBeCloseTo(a.height, 6);
      const lateral = lateralOf(loop, a);
      expect(Math.sign(lateral)).toBe(a.side);
      expect(Math.abs(lateral)).toBeGreaterThanOrEqual(surface.halfWidth + 0.9 - 1e-6);
      expect(Math.abs(lateral)).toBeLessThanOrEqual(surface.halfWidth + 3.2 + 1e-6);
      expect(a.cutOffset).toBe(-DEFAULT_ANCHOR_OPTIONS.passMargin);
    }
  });

  it('makes about one in five anchors a drone 20–35 m up near the centreline', () => {
    const drones = anchors.filter((a) => a.kind === 'drone');
    expect(drones.length).toBeGreaterThanOrEqual(Math.floor(anchors.length / 5));
    expect(drones.length).toBeLessThanOrEqual(Math.ceil(anchors.length / 5));
    for (const a of drones) {
      expect(a.height).toBeGreaterThanOrEqual(20);
      expect(a.height).toBeLessThanOrEqual(35);
      expect(Math.abs(lateralOf(loop, a))).toBeLessThanOrEqual(4.5 + 1e-6);
      expect(a.cutOffset).toBeGreaterThanOrEqual(6); // cut before the car is underneath
      expect(a.range).toBe(DEFAULT_ANCHOR_OPTIONS.droneRange);
    }
    // never two drones in a row
    for (let i = 1; i < anchors.length; i++) {
      expect(anchors[i]!.kind === 'drone' && anchors[i - 1]!.kind === 'drone').toBe(false);
    }
  });

  it('is deterministic per seed', () => {
    expect(generateRoadsideAnchors(loop)).toEqual(anchors);
    const other = generateRoadsideAnchors(loop, { seed: 7 });
    expect(other.map((a) => a.station)).not.toEqual(anchors.map((a) => a.station));
  });

  it('honours options (spacing, no drones)', () => {
    const sparse = generateRoadsideAnchors(loop, { spacing: 140, droneEvery: 0 });
    expect(sparse.length).toBe(Math.round(loop.length / 140));
    expect(sparse.every((a) => a.kind === 'tripod')).toBe(true);
  });

  it('sees the full range down a straight road', () => {
    const line = generateRoadsideAnchors(straight, { droneEvery: 0 });
    expect(line.length).toBe(Math.round(1000 / 70));
    const middle = line.filter((a) => a.station > 200 && a.station < 800);
    expect(middle.length).toBeGreaterThan(5);
    for (const a of middle) {
      expect(a.visibleBefore).toBe(DEFAULT_ANCHOR_OPTIONS.tripodRange);
      expect(a.visibleAfter).toBe(DEFAULT_ANCHOR_OPTIONS.tripodRange);
    }
    // near the open ends the road simply runs out
    expect(line[0]!.visibleBefore).toBeLessThanOrEqual(line[0]!.station);
  });

  it('sees only part of a tight bend through the forest corridor', () => {
    const ring = generateRoadsideAnchors(tightCircle, { droneEvery: 0 });
    for (const a of ring) {
      expect(a.visibleBefore).toBeGreaterThanOrEqual(25);
      expect(a.visibleBefore).toBeLessThan(110);
    }
    // a tripod on the outside of the bend sees farther round it than one on the inside
    const outside = ring.filter((a) => a.side === -1); // circle runs counter-clockwise seen from +Y... check below
    const inside = ring.filter((a) => a.side === 1);
    const mean = (xs: RoadsideAnchor[]) => xs.reduce((s, a) => s + a.visibleBefore, 0) / xs.length;
    const radius = (a: RoadsideAnchor) => Math.hypot(a.position.x, a.position.z);
    const outer = radius(outside[0]!) > 60 ? outside : inside;
    const inner = outer === outside ? inside : outside;
    expect(mean(outer)).toBeGreaterThan(mean(inner));
  });

  it('builds the 2 km layout quickly (boot budget)', () => {
    const t0 = performance.now();
    for (let i = 0; i < 3; i++) generateRoadsideAnchors(loop, { seed: i });
    const perLayout = (performance.now() - t0) / 3;
    // Measured ~10–25 ms on an M4; keep generous headroom for CI machines.
    expect(perLayout).toBeLessThan(150);
  });

  it('returns no anchors for a degenerate road', () => {
    const empty: RoadPath = { length: 0, closed: false, sample: () => loop.sample(0), closest: () => ({ distance: 0, lateral: 0 }) };
    expect(generateRoadsideAnchors(empty)).toEqual([]);
  });

  it('mulberry32 is uniform enough and reproducible', () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    let sum = 0;
    for (let i = 0; i < 10000; i++) {
      const x = a();
      expect(x).toBe(b());
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
      sum += x;
    }
    expect(sum / 10000).toBeCloseTo(0.5, 1);
  });
});

// ---------------------------------------------------------------------------------------------
// Selection: pure numbers
// ---------------------------------------------------------------------------------------------

function windowAt(station: number, extra: Partial<ShotWindow> = {}): ShotWindow {
  return { station, visibleBefore: 120, visibleAfter: 120, cutOffset: -6, range: 160, ...extra };
}

const OPEN: TrackInfo = { length: 2000, closed: false };
const LOOP: TrackInfo = { length: 1000, closed: true };
const P = DEFAULT_SELECTION_PARAMS;

/** Drive along the road at `speed` for `seconds`, returning the anchor index on air per frame. */
function drive(windows: ShotWindow[], track: TrackInfo, start: number, speed: number, seconds: number, dt = 1 / 60) {
  const state = createSelectionState();
  const onAir: number[] = [];
  let cuts = 0;
  let distance = start;
  for (let t = 0; t < seconds; t += dt) {
    if (updateShot(windows, track, distance, speed, dt, state, P)) cuts += 1;
    onAir.push(state.current);
    distance += speed * dt;
    if (track.closed) distance -= track.length * Math.floor(distance / track.length);
  }
  return { onAir, cuts, state };
}

describe('signedOffset', () => {
  it('measures ahead along the travel direction and wraps on loops', () => {
    expect(signedOffset(100, 40, 1, OPEN)).toBe(60);
    expect(signedOffset(100, 40, -1, OPEN)).toBe(-60);
    expect(signedOffset(20, 980, 1, LOOP)).toBe(40); // just past the seam
    expect(signedOffset(980, 20, 1, LOOP)).toBe(-40);
    expect(signedOffset(600, 0, 1, LOOP)).toBe(-400);
  });
});

describe('updateShot', () => {
  const evenly = [70, 140, 210, 280, 350, 420, 490].map((s) => windowAt(s));

  it('opens on the nearest anchor ahead that sees the car', () => {
    const state = createSelectionState();
    expect(updateShot(evenly, OPEN, 50, 5, 1 / 60, state, P)).toBe(true);
    expect(state.current).toBe(0); // 20 m ahead: a 26 m shot at 5 m/s
  });

  it('skips an anchor too close to make a shot', () => {
    const state = createSelectionState();
    updateShot(evenly, OPEN, 62, 0, 1 / 60, state, P); // anchor 0: 8 m ahead + 6 m pass margin < minLead
    expect(state.current).toBe(1);
    // ...and one that would be over too soon at speed: 20 m + 6 m at 20 m/s is only 1.3 s
    const fast = createSelectionState();
    updateShot(evenly, OPEN, 50, 20, 1 / 60, fast, P);
    expect(fast.current).toBe(1);
  });

  it('holds the shot while the car approaches and cuts once it has passed', () => {
    const { onAir, cuts } = drive(evenly, OPEN, 30, 20, 12);
    expect(cuts).toBe(new Set(onAir).size);
    // first frame on anchor 0 (40 m ahead), then each anchor in order, never going back
    expect(onAir[0]).toBe(0);
    for (let i = 1; i < onAir.length; i++) expect(onAir[i]!).toBeGreaterThanOrEqual(onAir[i - 1]!);
    // the cut away from anchor 0 happens as the car reaches 70 + 6 m
    const leave = onAir.findIndex((a) => a !== 0);
    const distanceAtCut = 30 + 20 * leave * (1 / 60);
    expect(distanceAtCut).toBeGreaterThanOrEqual(76 - 1e-9);
    expect(distanceAtCut).toBeLessThan(76 + 20 / 60 + 1e-9);
  });

  it('never flickers when the car dithers at the cut point', () => {
    const state = createSelectionState();
    updateShot(evenly, OPEN, 40, 10, 1 / 60, state, P);
    let cuts = 0;
    for (let i = 0; i < 600; i++) {
      // creep around 70 + 6 = 76 m at walking pace (below the reverse threshold)
      const d = 76 + Math.sin(i * 0.2) * 1.5;
      if (updateShot(evenly, OPEN, d, Math.cos(i * 0.2) * 1.2, 1 / 60, state, P)) cuts += 1;
    }
    expect(cuts).toBeLessThanOrEqual(1);
  });

  it('respects the minimum hold time while the car is in view', () => {
    const state = createSelectionState();
    updateShot(evenly, OPEN, 62, 0, 0.01, state, P); // opens on anchor 1 (78 m ahead)
    expect(state.current).toBe(1);
    // teleport-like jump past anchor 1 straight away: still in view, so hold
    expect(updateShot(evenly, OPEN, 150, 20, 0.1, state, P)).toBe(false);
    expect(updateShot(evenly, OPEN, 152, 20, P.minHoldSeconds, state, P)).toBe(true);
    expect(state.current).toBeGreaterThan(1);
  });

  it('skips anchors at high speed so every shot lasts long enough', () => {
    const { onAir } = drive(evenly, OPEN, 10, 45, 6);
    const shots: number[] = [];
    for (const a of onAir) if (shots[shots.length - 1] !== a) shots.push(a);
    // 45 m/s needs ≥ 99 m per shot: consecutive shots are at least two anchors apart
    for (let i = 1; i < shots.length; i++) expect(shots[i]! - shots[i - 1]!).toBeGreaterThanOrEqual(2);
  });

  it('prefers an anchor that already sees the car over a nearer blind one', () => {
    const windows = [windowAt(100, { visibleBefore: 30 }), windowAt(150)];
    const state = createSelectionState();
    updateShot(windows, OPEN, 40, 20, 1 / 60, state, P);
    expect(state.current).toBe(1);
    // ...but takes the blind one when nothing else is available
    const lone = [windowAt(100, { visibleBefore: 30 })];
    const s2 = createSelectionState();
    updateShot(lone, OPEN, 40, 20, 1 / 60, s2, P);
    expect(s2.current).toBe(0);
  });

  it('never picks an anchor that sees less than minVisible', () => {
    expect(findNextShot([windowAt(100, { visibleBefore: 10 })], OPEN, 0, 10, 1, P)).toBe(-1);
  });

  it('wraps round a closed loop', () => {
    const ring = [100, 300, 500, 700, 900].map((s) => windowAt(s));
    const { onAir } = drive(ring, LOOP, 850, 25, 20);
    const shots: number[] = [];
    for (const a of onAir) if (shots[shots.length - 1] !== a) shots.push(a);
    expect(shots.slice(0, 4)).toEqual([4, 0, 1, 2]);
  });

  it('follows the car when it reverses', () => {
    const state = createSelectionState();
    updateShot(evenly, OPEN, 200, 15, 1 / 60, state, P);
    expect(evenly[state.current]!.station).toBe(280);
    // now drive backwards for 5 s: 200 → 125, passing the anchor at 140
    let distance = 200;
    const stations = new Set<number>();
    for (let i = 0; i < 300; i++) {
      distance -= 15 / 60;
      updateShot(evenly, OPEN, distance, -15, 1 / 60, state, P);
      stations.add(evenly[state.current]!.station);
    }
    expect(state.direction).toBe(-1);
    expect(evenly[state.current]!.station).toBe(70); // the next anchor in the reverse direction
    expect([...stations]).toEqual([280, 140, 70]);
  });

  it('keeps watching the car drive away when the road runs out', () => {
    const end = [windowAt(1900, { visibleAfter: 90 })];
    const state = createSelectionState();
    updateShot(end, OPEN, 1850, 20, 1 / 60, state, P);
    expect(state.current).toBe(0);
    expect(updateShot(end, OPEN, 1950, 20, 1 / 60, state, P)).toBe(false);
    expect(state.current).toBe(0);
    expect(carInView(end[0]!, signedOffset(1900, 1950, 1, OPEN), 1)).toBe(true);
  });

  it('gives up on an anchor that has not seen the car for a while', () => {
    const windows = [windowAt(100, { visibleBefore: 25 }), windowAt(40, { visibleAfter: 120, visibleBefore: 120 })];
    const state = createSelectionState();
    state.current = 0; // on air, but the car (stopped at 60 m) is hidden from it
    expect(updateShot(windows, OPEN, 60, 0, 1, state, P)).toBe(false);
    expect(updateShot(windows, OPEN, 60, 0, P.patienceSeconds, state, P)).toBe(true);
    expect(state.current).toBe(1);
  });

  it('handles no anchors', () => {
    const state = createSelectionState();
    expect(updateShot([], OPEN, 0, 10, 1 / 60, state, P)).toBe(false);
    state.current = 3;
    expect(updateShot([], OPEN, 0, 10, 1 / 60, state, P)).toBe(true);
    expect(state.current).toBe(-1);
  });

  it('runs on generated anchors round the whole loop without rapid cuts', () => {
    const anchors = generateRoadsideAnchors(loop);
    const track: TrackInfo = { length: loop.length, closed: true };
    const { onAir } = drive(anchors, track, 0, 22, loop.length / 22);
    const shots: number[] = [];
    const lengths: number[] = [];
    let run = 0;
    for (let i = 0; i < onAir.length; i++) {
      run += 1;
      if (i === onAir.length - 1 || onAir[i + 1] !== onAir[i]) {
        shots.push(onAir[i]!);
        lengths.push(run / 60);
        run = 0;
      }
    }
    expect(shots.every((a) => a >= 0)).toBe(true);
    expect(shots.length).toBeGreaterThan(anchors.length * 0.4);
    // every shot but the (truncated) last one lasts at least the hold time
    for (const seconds of lengths.slice(0, -1)) expect(seconds).toBeGreaterThanOrEqual(P.minHoldSeconds - 1e-9);
  });
});
