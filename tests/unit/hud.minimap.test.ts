import { describe, expect, it } from 'vitest';
import type { RoadPath, RoadSample } from '../../src/app/types';
import {
  BoxList,
  LABEL_SIDES,
  LABEL_SIDE_COUNT,
  PointCloud,
  TICK_COUNT,
  angleDelta,
  dampAngle,
  edgePoint,
  headingFromQuaternion,
  labelCandidate,
  labelSpotFree,
  makeLabelRequest,
  makeLabelSpot,
  makeView,
  mapRangeMetres,
  northOnScreen,
  onCard,
  placeLabel,
  projectX,
  projectY,
  routePoint,
  sampleRoute,
  tickPlan,
  tightBends,
  wrapRouteDistance,
  type LabelArea,
  type RoutePoint,
  type RoutePolyline,
} from '../../src/hud/minimap-math';

/** A circular road of the given radius, clockwise seen from above (the centre is on the right). */
function circleRoad(radius: number, samples = { count: 0 }): RoadPath {
  const length = 2 * Math.PI * radius;
  return {
    length,
    closed: true,
    sample(distance: number): RoadSample {
      samples.count++;
      const a = distance / radius;
      const tx = -Math.sin(a), tz = Math.cos(a);
      return {
        position: { x: radius * Math.cos(a), y: 0, z: radius * Math.sin(a) },
        tangent: { x: tx, y: 0, z: tz },
        up: { x: 0, y: 1, z: 0 },
        right: { x: -tz, y: 0, z: tx },
        distance,
        curvature: -1 / radius,
        halfWidth: 3.2,
      };
    },
    closest: () => ({ distance: 0, lateral: 0 }),
  };
}

/** A straight open road along +X. */
function straightRoad(length: number): RoadPath {
  return {
    length,
    closed: false,
    sample(distance: number): RoadSample {
      const d = Math.min(length, Math.max(0, distance));
      return {
        position: { x: d, y: 0, z: 0 },
        tangent: { x: 1, y: 0, z: 0 },
        up: { x: 0, y: 1, z: 0 },
        right: { x: 0, y: 0, z: 1 },
        distance: d,
        curvature: 0,
        halfWidth: 3.2,
      };
    },
    closest: () => ({ distance: 0, lateral: 0 }),
  };
}

const scratch = (): RoutePoint => ({ x: 0, z: 0, dx: 0, dz: 0 });

describe('hud/minimap-math — route sampling', () => {
  it('samples a closed road once, without duplicating the seam', () => {
    const calls = { count: 0 };
    const poly = sampleRoute(circleRoad(200, calls), 3);
    expect(poly.closed).toBe(true);
    expect(poly.length).toBeCloseTo(2 * Math.PI * 200, 9);
    expect(poly.count).toBe(Math.round(poly.length / 3));
    expect(poly.step).toBeCloseTo(poly.length / poly.count, 12);
    expect(calls.count).toBe(poly.count);
    // first and last points are one step apart, not coincident
    const gap = Math.hypot(poly.x[0]! - poly.x[poly.count - 1]!, poly.z[0]! - poly.z[poly.count - 1]!);
    expect(gap).toBeGreaterThan(poly.step * 0.9);
    expect(gap).toBeLessThan(poly.step * 1.1);
  });

  it('samples an open road end to end', () => {
    const poly = sampleRoute(straightRoad(300), 3);
    expect(poly.closed).toBe(false);
    expect(poly.count).toBe(101);
    expect(poly.x[0]).toBe(0);
    expect(poly.x[poly.count - 1]).toBeCloseTo(300, 4);
    expect(poly.step).toBeCloseTo(3, 9);
  });

  it('caps the number of points on a very long road', () => {
    const poly = sampleRoute(straightRoad(50_000), 3, 1000);
    expect(poly.count).toBe(1000);
    expect(poly.step).toBeCloseTo(50_000 / 999, 9);
  });

  it('survives a degenerate road', () => {
    const poly = sampleRoute({ ...straightRoad(0), length: Number.NaN }, 3);
    expect(poly.length).toBe(0);
    expect(poly.count).toBeGreaterThanOrEqual(2);
    expect(Number.isFinite(routePoint(poly, 10, scratch()).x)).toBe(true);
  });

  it('wraps closed distances and clamps open ones', () => {
    expect(wrapRouteDistance(1250, 1000, true)).toBe(250);
    expect(wrapRouteDistance(-50, 1000, true)).toBe(950);
    expect(wrapRouteDistance(1250, 1000, false)).toBe(1000);
    expect(wrapRouteDistance(-50, 1000, false)).toBe(0);
    expect(wrapRouteDistance(Number.NaN, 1000, true)).toBe(0);
    expect(wrapRouteDistance(5, 0, true)).toBe(0);
  });

  it('interpolates points and directions along the polyline', () => {
    const poly = sampleRoute(straightRoad(300), 3);
    const p = routePoint(poly, 100.5, scratch());
    expect(p.x).toBeCloseTo(100.5, 4);
    expect(p.z).toBeCloseTo(0, 9);
    expect(p.dx).toBeCloseTo(1, 9);
    expect(p.dz).toBeCloseTo(0, 9);
    // beyond the end of an open road: the last point
    expect(routePoint(poly, 9999, scratch()).x).toBeCloseTo(300, 4);
  });

  it('follows a closed road across the seam', () => {
    const radius = 150;
    const poly = sampleRoute(circleRoad(radius), 2);
    const out = scratch();
    for (const d of [0, 10, poly.length - 1, poly.length + 37, -20]) {
      routePoint(poly, d, out);
      // on the circle (chords cut inside by at most step²/8r)
      expect(Math.hypot(out.x, out.z)).toBeGreaterThan(radius - 0.01);
      expect(Math.hypot(out.x, out.z)).toBeLessThanOrEqual(radius + 1e-3);
      // direction is tangent to the circle, in the direction of travel
      const a = Math.atan2(out.z, out.x);
      expect(out.dx).toBeCloseTo(-Math.sin(a), 1);
      expect(out.dz).toBeCloseTo(Math.cos(a), 1);
      expect(Math.hypot(out.dx, out.dz)).toBeCloseTo(1, 9);
    }
  });
});

describe('hud/minimap-math — heading-up projection', () => {
  const scale = 0.5; // pixels per metre
  const cx = 116, cy = 200;

  it('puts points ahead above the car and points to the right on the right', () => {
    // heading 0: the car points along +X, its right-hand side is +Z
    const view = makeView(10, 20, 0, scale, cx, cy);
    expect(projectX(view, 10, 20)).toBeCloseTo(cx, 9);
    expect(projectY(view, 10, 20)).toBeCloseTo(cy, 9);
    expect(projectX(view, 110, 20)).toBeCloseTo(cx, 9);
    expect(projectY(view, 110, 20)).toBeCloseTo(cy - 50, 9); // 100 m ahead → 50 px up
    expect(projectX(view, 10, 60)).toBeCloseTo(cx + 20, 9); // 40 m to the right → 20 px right
    expect(projectY(view, 10, 60)).toBeCloseTo(cy, 9);
  });

  it('rotates with the heading so forward stays up', () => {
    for (const heading of [0.4, Math.PI / 2, -2.2, 3.1]) {
      const view = makeView(-30, 75, heading, scale, cx, cy);
      const fx = Math.cos(heading), fz = Math.sin(heading);
      const rx = -Math.sin(heading), rz = Math.cos(heading);
      // 80 m straight ahead
      expect(projectX(view, -30 + fx * 80, 75 + fz * 80)).toBeCloseTo(cx, 9);
      expect(projectY(view, -30 + fx * 80, 75 + fz * 80)).toBeCloseTo(cy - 40, 9);
      // 30 m to the right
      expect(projectX(view, -30 + rx * 30, 75 + rz * 30)).toBeCloseTo(cx + 15, 9);
      expect(projectY(view, -30 + rx * 30, 75 + rz * 30)).toBeCloseTo(cy, 9);
    }
  });

  it('is a rigid map: distances scale uniformly, with no mirroring', () => {
    const view = makeView(0, 0, 1.1, scale, cx, cy);
    const a = { x: projectX(view, 12, -7), y: projectY(view, 12, -7) };
    const b = { x: projectX(view, -40, 33), y: projectY(view, -40, 33) };
    expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeCloseTo(scale * Math.hypot(52, -40), 9);
    // a clockwise road (centre on the car's right) bends to the right on the card
    const road = circleRoad(100);
    const start = road.sample(0);
    const heading = Math.atan2(start.tangent.z, start.tangent.x);
    const v = makeView(start.position.x, start.position.z, heading, scale, cx, cy);
    const ahead = road.sample(60).position;
    expect(projectY(v, ahead.x, ahead.z)).toBeLessThan(cy);
    expect(projectX(v, ahead.x, ahead.z)).toBeGreaterThan(cx);
  });

  it('points north (world -Z) correctly for a heading-up map', () => {
    // facing east (+X): north is on the left
    expect(northOnScreen(0).x).toBeCloseTo(-1, 9);
    expect(northOnScreen(0).y).toBeCloseTo(0, 9);
    // facing north (-Z): north is up (canvas y is down)
    expect(northOnScreen(-Math.PI / 2).x).toBeCloseTo(0, 9);
    expect(northOnScreen(-Math.PI / 2).y).toBeCloseTo(-1, 9);
    // facing south (+Z): north is down
    expect(northOnScreen(Math.PI / 2).y).toBeCloseTo(1, 9);
    // and it agrees with the projection of a point to the north
    const heading = 0.7;
    const view = makeView(0, 0, heading, 1, 0, 0);
    const n = northOnScreen(heading);
    expect(projectX(view, 0, -10)).toBeCloseTo(n.x * 10, 9);
    expect(projectY(view, 0, -10)).toBeCloseTo(n.y * 10, 9);
  });

  it('pins a direction to the edge of the card, whatever the angle', () => {
    const w = 232, h = 272, inset = 10;
    // straight up, right, down, left
    expect(edgePoint(w, h, 0, -1, inset)).toEqual({ x: 116, y: 10 });
    expect(edgePoint(w, h, 1, 0, inset)).toEqual({ x: 222, y: 136 });
    expect(edgePoint(w, h, 0, 1, inset)).toEqual({ x: 116, y: 262 });
    expect(edgePoint(w, h, -1, 0, inset)).toEqual({ x: 10, y: 136 });
    // every direction lands exactly on the inset rectangle, never inside it
    for (let a = 0; a < Math.PI * 2; a += 0.137) {
      const p = edgePoint(w, h, Math.cos(a), Math.sin(a), inset);
      const onVertical = Math.abs(Math.abs(p.x - w / 2) - (w / 2 - inset)) < 1e-9;
      const onHorizontal = Math.abs(Math.abs(p.y - h / 2) - (h / 2 - inset)) < 1e-9;
      expect(onVertical || onHorizontal).toBe(true);
      expect(p.x).toBeGreaterThanOrEqual(inset - 1e-9);
      expect(p.x).toBeLessThanOrEqual(w - inset + 1e-9);
      expect(p.y).toBeGreaterThanOrEqual(inset - 1e-9);
      expect(p.y).toBeLessThanOrEqual(h - inset + 1e-9);
      // and in the direction asked for
      expect(Math.atan2(p.y - h / 2, p.x - w / 2)).toBeCloseTo(Math.atan2(Math.sin(a), Math.cos(a)), 9);
    }
    expect(edgePoint(w, h, 0, 0, inset)).toEqual({ x: 116, y: 136 });
  });

  it('knows what is on the card', () => {
    expect(onCard(10, 10, 232, 272, 0)).toBe(true);
    expect(onCard(-5, 10, 232, 272, 0)).toBe(false);
    expect(onCard(-5, 10, 232, 272, 30)).toBe(true);
    expect(onCard(240, 300, 232, 272, 30)).toBe(true);
    expect(onCard(270, 10, 232, 272, 30)).toBe(false);
  });
});

describe('hud/minimap-math — smooth rotation', () => {
  it('measures the shortest rotation', () => {
    expect(angleDelta(0, 0.5)).toBeCloseTo(0.5, 12);
    expect(angleDelta(0.5, 0)).toBeCloseTo(-0.5, 12);
    expect(angleDelta(3.1, -3.1)).toBeCloseTo(2 * Math.PI - 6.2, 12);
    expect(angleDelta(-3.1, 3.1)).toBeCloseTo(-(2 * Math.PI - 6.2), 12);
    // half a turn either way is the same rotation: only the size is defined
    expect(Math.abs(angleDelta(0, 7 * Math.PI))).toBeCloseTo(Math.PI, 9);
    expect(Math.abs(angleDelta(1, 1 + 40 * Math.PI))).toBeLessThan(1e-9);
  });

  it('turns the short way across the ±π seam', () => {
    // from just short of +π to just past -π is a small step, not a full turn back
    const next = dampAngle(3.1, -3.1, 1 / 60, 0.14);
    expect(next).toBeGreaterThan(3.1);
    expect(next - 3.1).toBeLessThan(0.02);
  });

  it('converges on the target without overshoot or jitter', () => {
    let angle = 0;
    let previous = 0;
    for (let i = 0; i < 120; i++) {
      angle = dampAngle(angle, 1, 1 / 60, 0.14);
      expect(angle).toBeGreaterThanOrEqual(previous);
      expect(angle).toBeLessThanOrEqual(1);
      previous = angle;
    }
    expect(angle).toBeCloseTo(1, 4);
  });

  it('filters a noisy heading', () => {
    // ±0.5° of physics noise on a steady heading becomes a tenth of that on the card
    let angle = 0.3;
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < 600; i++) {
      const noisy = 0.3 + (i % 2 === 0 ? 1 : -1) * 0.0087;
      angle = dampAngle(angle, noisy, 1 / 60, 0.14);
      if (i > 60) {
        min = Math.min(min, angle);
        max = Math.max(max, angle);
      }
    }
    expect(max - min).toBeLessThan(0.0022);
  });

  it('is frame-rate independent and stays bounded on long drives', () => {
    const one = dampAngle(0, 1, 1 / 30, 0.14);
    const two = dampAngle(dampAngle(0, 1, 1 / 60, 0.14), 1, 1 / 60, 0.14);
    expect(two).toBeCloseTo(one, 12);
    // many laps in the same direction never grow the stored angle without limit
    let angle = 0;
    for (let i = 0; i < 20_000; i++) angle = dampAngle(angle, angle + 0.05, 1 / 60, 0.14);
    expect(Math.abs(angle)).toBeLessThanOrEqual(4 * Math.PI + 0.1);
  });

  it('ignores bad input', () => {
    expect(dampAngle(Number.NaN, 0.4, 0.016, 0.14)).toBe(0.4);
    expect(dampAngle(0.2, Number.NaN, 0.016, 0.14)).toBe(0.2);
    expect(dampAngle(0.2, 0.4, 0, 0.14)).toBe(0.2);
    expect(dampAngle(0.2, 0.4, 0.016, 0)).toBe(0.4);
  });
});

describe('hud/minimap-math — range, ticks and heading', () => {
  it('opens the view with speed, within limits', () => {
    expect(mapRangeMetres(0)).toBe(190);
    expect(mapRangeMetres(30)).toBeCloseTo(328, 9);
    expect(mapRangeMetres(-30)).toBeCloseTo(328, 9);
    expect(mapRangeMetres(500)).toBe(460);
    expect(mapRangeMetres(Number.NaN)).toBe(190);
    expect(mapRangeMetres(20)).toBeGreaterThan(mapRangeMetres(10));
  });

  it('plans distance ticks every 100 m or every tenth of a mile', () => {
    const metric = tickPlan('kmh');
    expect(metric.spacing).toBe(100);
    expect(metric.unit).toBe('m');
    expect(metric.label(1)).toBe('100');
    expect(metric.label(3)).toBe('300');
    const imperial = tickPlan('mph');
    expect(imperial.spacing).toBeCloseTo(160.9344, 9);
    expect(imperial.unit).toBe('mi');
    expect(imperial.label(1)).toBe('0.1');
    expect(imperial.label(4)).toBe('0.4');
  });

  it('carries its label texts ready-made, so drawing builds no strings', () => {
    for (const units of ['kmh', 'mph'] as const) {
      const plan = tickPlan(units);
      expect(plan.labels).toHaveLength(TICK_COUNT);
      expect(plan.labelsWithUnit).toHaveLength(TICK_COUNT);
      for (let k = 1; k <= TICK_COUNT; k++) {
        expect(plan.labels[k - 1]).toBe(plan.label(k));
        expect(plan.labelsWithUnit[k - 1]).toBe(`${plan.label(k)} ${plan.unit}`);
      }
      expect(tickPlan(units)).toBe(plan); // the same object every time: nothing allocated per call
    }
    expect(tickPlan('kmh').labelsWithUnit[1]).toBe('200 m');
    expect(tickPlan('mph').labelsWithUnit[1]).toBe('0.2 mi');
  });

  it('writes north and edge points into a scratch object when given one', () => {
    const scratch = { x: 0, y: 0 };
    expect(northOnScreen(0, scratch)).toBe(scratch);
    expect(scratch.x).toBeCloseTo(-1, 9);
    expect(edgePoint(232, 272, 0, -1, 10, scratch)).toBe(scratch);
    expect(scratch).toEqual({ x: 116, y: 10 });
  });

  it('derives the heading from a body quaternion (forward is local +X)', () => {
    // identity: pointing along +X
    expect(headingFromQuaternion({ x: 0, y: 0, z: 0, w: 1 })).toBeCloseTo(0, 12);
    // a yaw of θ about +Y turns +X towards -Z, so the heading is -θ
    for (const yaw of [0.3, 1.2, -0.8, 2.9, -3.0]) {
      const q = { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
      expect(headingFromQuaternion(q)).toBeCloseTo(-yaw, 9);
    }
    // quarter turn to the right (towards +Z)
    const right = { x: 0, y: Math.sin(-Math.PI / 4), z: 0, w: Math.cos(-Math.PI / 4) };
    expect(headingFromQuaternion(right)).toBeCloseTo(Math.PI / 2, 9);
  });

  it('ignores pitch and roll when taking the heading', () => {
    // yaw 0.6, then pitch the nose up 0.2 about the body's own lateral axis
    const yaw = 0.6, pitch = 0.2;
    const qy = { x: 0, y: Math.sin(yaw / 2), z: 0, w: Math.cos(yaw / 2) };
    const qz = { x: 0, y: 0, z: Math.sin(pitch / 2), w: Math.cos(pitch / 2) };
    // q = qy * qz
    const q = {
      w: qy.w * qz.w - qy.x * qz.x - qy.y * qz.y - qy.z * qz.z,
      x: qy.w * qz.x + qy.x * qz.w + qy.y * qz.z - qy.z * qz.y,
      y: qy.w * qz.y - qy.x * qz.z + qy.y * qz.w + qy.z * qz.x,
      z: qy.w * qz.z + qy.x * qz.y - qy.y * qz.x + qy.z * qz.w,
    };
    expect(headingFromQuaternion(q)).toBeCloseTo(-yaw, 9);
    // pointing straight up has no heading; the helper stays finite
    const up = { x: 0, y: 0, z: Math.sin(Math.PI / 4), w: Math.cos(Math.PI / 4) };
    expect(Number.isFinite(headingFromQuaternion(up))).toBe(true);
  });
});

describe('hud/minimap-math — tight bends', () => {
  /** A polyline through the given points, resampled to a fixed spacing, open or closed. */
  function polyline(pts: readonly (readonly [number, number])[], closed: boolean, step = 3): RoutePolyline {
    const xs: number[] = [];
    const zs: number[] = [];
    const n = pts.length;
    const segments = closed ? n : n - 1;
    let carry = 0;
    let length = 0;
    for (let i = 0; i < segments; i++) {
      const a = pts[i]!, b = pts[(i + 1) % n]!;
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      for (let d = carry; d < len; d += step) {
        xs.push(a[0] + ((b[0] - a[0]) * d) / len);
        zs.push(a[1] + ((b[1] - a[1]) * d) / len);
      }
      carry = (carry - len) % step;
      if (carry < 0) carry += step;
      length += len;
    }
    return { x: Float32Array.from(xs), z: Float32Array.from(zs), count: xs.length, step, length, closed };
  }

  /** Points of an arc of the given radius, every `spacing` metres, turning through `turn` radians. */
  function arc(cx: number, cz: number, radius: number, from: number, turn: number, spacing = 3): [number, number][] {
    const out: [number, number][] = [];
    const steps = Math.max(1, Math.round((Math.abs(turn) * radius) / spacing));
    for (let i = 0; i <= steps; i++) {
      const a = from + (turn * i) / steps;
      out.push([cx + radius * Math.cos(a), cz + radius * Math.sin(a)]);
    }
    return out;
  }

  it('finds nothing on a straight road or a gentle sweep', () => {
    expect(tightBends(polyline([[0, 0], [900, 0]], false)).count).toBe(0);
    // a quarter circle of 200 m radius: a fast sweeper, not a tight bend
    const sweep = polyline(arc(0, 0, 200, 0, Math.PI / 2), false);
    expect(tightBends(sweep, 60).count).toBe(0);
  });

  it('finds a hairpin between two straights, and only the hairpin', () => {
    // 300 m straight, a 25 m radius hairpin, 300 m back
    const pts: [number, number][] = [[0, 0], [300, 0], ...arc(300, 25, 25, -Math.PI / 2, Math.PI), [0, 50]];
    const poly = polyline(pts, false);
    const bends = tightBends(poly, 60);
    expect(bends.count).toBe(1);
    const from = bends.start[0]! * poly.step, to = bends.end[0]! * poly.step;
    // the hairpin runs from 300 m to 300 + π × 25 ≈ 379 m along the road
    expect(from).toBeGreaterThan(280);
    expect(from).toBeLessThan(312);
    expect(to).toBeGreaterThan(366);
    expect(to).toBeLessThan(398);
  });

  it('respects the radius asked for', () => {
    const pts: [number, number][] = [[0, 0], [300, 0], ...arc(300, 50, 50, -Math.PI / 2, Math.PI), [0, 100]];
    const poly = polyline(pts, false);
    expect(tightBends(poly, 60).count).toBe(1);
    expect(tightBends(poly, 40).count).toBe(0);
  });

  it('keeps two hairpins apart and joins the halves of one', () => {
    const pts: [number, number][] = [
      [0, 0], [300, 0], ...arc(300, 25, 25, -Math.PI / 2, Math.PI), [100, 50],
      ...arc(100, 75, 25, -Math.PI / 2, -Math.PI), [400, 100],
    ];
    const bends = tightBends(polyline(pts, false), 60);
    expect(bends.count).toBe(2);
    expect(bends.start[1]!).toBeGreaterThan(bends.end[0]!);
  });

  it('handles a closed route, where a bend may sit across the seam', () => {
    // a stadium: two 30 m radius ends joined by 200 m straights, starting in the middle of an end
    const pts: [number, number][] = [
      ...arc(0, 0, 30, Math.PI, Math.PI / 2), [200, -30],
      ...arc(200, 0, 30, -Math.PI / 2, Math.PI), [0, 30],
      ...arc(0, 0, 30, Math.PI / 2, Math.PI / 2 - 0.1),
    ];
    const poly = polyline(pts, true);
    const bends = tightBends(poly, 60);
    expect(bends.count).toBe(2);
    // one of the two wraps: it ends before it starts
    const wraps = [0, 1].filter((b) => bends.end[b]! < bends.start[b]!);
    expect(wraps).toHaveLength(1);
    // a circle is one endless bend
    const circle = polyline(arc(0, 0, 30, 0, Math.PI * 2 - 0.1), true);
    expect(tightBends(circle, 60).count).toBe(1);
  });

  it('copes with degenerate input', () => {
    expect(tightBends({ x: new Float32Array(0), z: new Float32Array(0), count: 0, step: 3, length: 0, closed: false }).count).toBe(0);
    expect(tightBends(polyline([[0, 0], [5, 0]], false)).count).toBe(0);
    expect(tightBends(polyline([[0, 0], [900, 0]], false), 0).count).toBe(0);
  });
});

describe('hud/minimap-math — label placement', () => {
  const area: LabelArea = { width: 232, height: 272, margin: 7, clearance: 2.5 };

  /** A road running straight up the middle of the card (x = 116). */
  function verticalRoad(): PointCloud {
    const cloud = new PointCloud();
    for (let y = 0; y <= 272; y += 3) cloud.add(116, y);
    return cloud;
  }

  it('lays the eight candidates out around the anchor', () => {
    const spot = makeLabelSpot();
    const w = 60, h = 12, gap = 10;
    labelCandidate(spot, LABEL_SIDES.RIGHT, makeLabelRequest(100, 100, w, h, gap));
    expect(spot).toMatchObject({ x0: 110, x1: 170, y0: 94, y1: 106, x: 110, y: 100, align: 0 });
    labelCandidate(spot, LABEL_SIDES.LEFT, makeLabelRequest(100, 100, w, h, gap));
    expect(spot).toMatchObject({ x0: 30, x1: 90, x: 90, align: 1 });
    labelCandidate(spot, LABEL_SIDES.ABOVE, makeLabelRequest(100, 100, w, h, gap));
    expect(spot).toMatchObject({ x0: 70, x1: 130, y0: 78, y1: 90, x: 100, align: 2 });
    labelCandidate(spot, LABEL_SIDES.BELOW, makeLabelRequest(100, 100, w, h, gap));
    expect(spot).toMatchObject({ y0: 110, y1: 122, align: 2 });
    // no candidate covers the anchor itself, and all eight differ
    const seen = new Set<string>();
    for (let side = 0; side < LABEL_SIDE_COUNT; side++) {
      labelCandidate(spot, side, makeLabelRequest(100, 100, w, h, gap));
      expect(spot.x0 <= 100 && spot.x1 >= 100 && spot.y0 <= 100 && spot.y1 >= 100).toBe(false);
      expect(spot.x1 - spot.x0).toBeCloseTo(w, 9);
      expect(spot.y1 - spot.y0).toBeCloseTo(h, 9);
      seen.add(`${spot.x0},${spot.y0}`);
    }
    expect(seen.size).toBe(LABEL_SIDE_COUNT);
  });

  it('counts road points in a box, and can stop early', () => {
    const cloud = verticalRoad();
    expect(cloud.hits(100, 50, 130, 62)).toBe(4); // y = 51, 54, 57, 60
    expect(cloud.hits(100, 50, 130, 62, 2)).toBe(2);
    expect(cloud.hits(120, 50, 180, 62)).toBe(0);
  });

  it('thins the cloud: points closer than the gap to the last one are skipped', () => {
    const cloud = new PointCloud(8);
    cloud.add(0, 0, 2.5);
    cloud.add(1, 1, 2.5); // 2 px away (Manhattan): skipped
    cloud.add(2, 2, 2.5);
    expect(cloud.count).toBe(2);
    cloud.gap();
    cloud.add(2.5, 2.5, 2.5); // after a break in the line, the next point always counts
    expect(cloud.count).toBe(3);
    for (let i = 0; i < 20; i++) cloud.add(i * 10, 0, 2.5);
    expect(cloud.count).toBe(8); // full: further points are dropped, never an error
    cloud.clear();
    expect(cloud.count).toBe(0);
  });

  it('puts a label on the side it is asked to try first when that side is free', () => {
    const spot = makeLabelSpot();
    const taken = new BoxList();
    const cloud = verticalRoad();
    // a pin on the road: right of it is clear
    expect(placeLabel(spot, makeLabelRequest(116, 100, 60, 12, 10), area, cloud, taken, LABEL_SIDES.RIGHT, false)).toBe(LABEL_SIDES.RIGHT);
    expect(spot.x0).toBe(126);
    expect(taken.count).toBe(1);
    // asked to try the left first, it goes left
    const other = new BoxList();
    expect(placeLabel(spot, makeLabelRequest(116, 100, 60, 12, 10), area, cloud, other, LABEL_SIDES.LEFT, false)).toBe(LABEL_SIDES.LEFT);
  });

  it('moves a label off the road instead of drawing it across', () => {
    const spot = makeLabelSpot();
    const cloud = verticalRoad();
    // an anchor left of the road: a label to its right would run across the line
    const side = placeLabel(spot, makeLabelRequest(96, 100, 60, 12, 10), area, cloud, new BoxList(), LABEL_SIDES.RIGHT, false);
    expect(side).not.toBe(LABEL_SIDES.RIGHT);
    expect(side).toBe(LABEL_SIDES.LEFT);
    expect(cloud.hits(spot.x0, spot.y0, spot.x1, spot.y1)).toBe(0);
  });

  it('keeps labels off each other and on the card', () => {
    const spot = makeLabelSpot();
    const taken = new BoxList();
    const cloud = new PointCloud();
    const first = placeLabel(spot, makeLabelRequest(60, 100, 60, 12, 10), area, cloud, taken, LABEL_SIDES.RIGHT, false);
    expect(first).toBe(LABEL_SIDES.RIGHT);
    // a second label from an anchor just below would land on the first: it goes elsewhere
    const second = placeLabel(spot, makeLabelRequest(62, 104, 60, 12, 10), area, cloud, taken, LABEL_SIDES.RIGHT, false);
    expect(second).not.toBe(LABEL_SIDES.RIGHT);
    expect(second).toBeGreaterThanOrEqual(0);
    // near the right edge there is no room on the right
    const edge = placeLabel(spot, makeLabelRequest(220, 200, 60, 12, 10), area, cloud, new BoxList(), LABEL_SIDES.RIGHT, false);
    expect(edge).toBe(LABEL_SIDES.LEFT);
    expect(spot.x0).toBeGreaterThanOrEqual(area.margin);
    expect(spot.x1).toBeLessThanOrEqual(area.width - area.margin);
  });

  it('leaves a label out when nothing is free, unless it must be shown', () => {
    const spot = makeLabelSpot();
    // a road everywhere: a dense lattice of points
    const cloud = new PointCloud(8192);
    for (let x = 0; x <= 232; x += 8) for (let y = 0; y <= 272; y += 4) cloud.add(x, y);
    expect(placeLabel(spot, makeLabelRequest(116, 136, 60, 12, 10), area, cloud, new BoxList(), LABEL_SIDES.RIGHT, false)).toBe(-1);
    const taken = new BoxList();
    const forced = placeLabel(spot, makeLabelRequest(116, 136, 60, 12, 10), area, cloud, taken, LABEL_SIDES.RIGHT, true);
    expect(forced).toBeGreaterThanOrEqual(0);
    expect(taken.count).toBe(1);
    // but never off the card, even when it must be shown
    expect(placeLabel(spot, makeLabelRequest(116, 136, 400, 12, 10), area, cloud, new BoxList(), LABEL_SIDES.RIGHT, true)).toBe(-1);
  });

  it('tests a single place without taking it', () => {
    const spot = makeLabelSpot();
    const taken = new BoxList();
    const cloud = verticalRoad();
    expect(labelSpotFree(spot, LABEL_SIDES.RIGHT, makeLabelRequest(116, 100, 60, 12, 10), area, cloud, taken)).toBe(true);
    expect(labelSpotFree(spot, LABEL_SIDES.ABOVE, makeLabelRequest(116, 100, 60, 12, 10), area, cloud, taken)).toBe(false); // on the road
    expect(taken.count).toBe(0);
    taken.add(120, 90, 200, 110);
    expect(labelSpotFree(spot, LABEL_SIDES.RIGHT, makeLabelRequest(116, 100, 60, 12, 10), area, cloud, taken)).toBe(false);
  });
});
