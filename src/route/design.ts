/**
 * Laying a road out round the lake (pure maths; run by dev/route/tools/design.tool.ts, which
 * writes the result into src/config/scene-lake.ts — the game itself only reads the control points
 * that come out).
 *
 * The road is described the way a surveyor would: stretches that keep a given distance from the
 * shore at a given height, with gentle bends swung into them; stretches that climb or fall across
 * a hillside, staying on the ground (the bearing and the height are given, the distance from the
 * shore is where the designed landform has that height); and hairpins that turn the road back on
 * itself on a ledge.
 */
import type { Landform } from './landform';

const DEG = Math.PI / 180;

/** A stretch along the shore. Knots are interpolated smoothly in bearing. */
export interface ShoreLeg {
  kind: 'shore';
  name: string;
  knots: readonly {
    thetaDeg: number;
    /** metres outside the shoreline; left out, the road runs where the plain shore profile has its height */
    off?: number;
    /** road height above the lake; left out (with `off` given), the road lies on the plain shore profile there */
    y?: number;
    /** 0 = measure from the smooth oval, 1 = from the true shoreline with its bays and headlands */
    follow?: number;
    /** amplitude of the bends swung into the road here, metres (default 0) */
    sway?: number;
  }[];
  /** wavelength of the bends along the road (m) and their phase (turns) */
  sway?: { wavelength: number; phase: number };
}

/** A stretch across a hillside: the height is given, the ground decides how far from the shore it runs. */
export interface HillLeg {
  kind: 'hill';
  name: string;
  fromDeg: number;
  toDeg: number;
  fromY: number;
  toY: number;
  /** how far the road stands above the designed ground at its centre line, metres */
  lift?: number;
  /** 0 = measure from the smooth oval, 1 = from the true shoreline (default 1) */
  follow?: number;
  /** distance from the shore to start from / end at, blended into the hillside over `blend` metres of road (default 90) */
  fromOff?: number;
  toOff?: number;
  blend?: number;
  sway?: { amp: number; wavelength: number; phase: number };
}

/** A hairpin joining the leg before it to the leg after it. */
export interface HairpinLeg {
  kind: 'hairpin';
  name: string;
  radius: number;
  /** metres of each neighbouring leg over which it swings out to meet the turn */
  lead: number;
}

export type Leg = ShoreLeg | HillLeg | HairpinLeg;

export interface RouteDesign {
  legs: readonly Leg[];
  /** metres between the points the legs are traced at */
  step: number;
}

export interface TracePoint {
  x: number;
  y: number;
  z: number;
  /** index of the leg it belongs to */
  leg: number;
  /** bearing round the lake, degrees (not wrapped) */
  thetaDeg: number;
}

/** How far a shore stretch that stands "on the ground" is lifted above the plain profile, metres. */
const SHORE_LIFT = 0.6;

const smooth01 = (t: number): number => {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return c * c * (3 - 2 * c);
};
const smoother01 = (t: number): number => {
  const c = t <= 0 ? 0 : t >= 1 ? 1 : t;
  return c * c * c * (c * (c * 6 - 15) + 10);
};

/** Catmull–Rom through scalar knots at arbitrary abscissae. */
function interpolate(xs: readonly number[], ys: readonly number[], x: number): number {
  const n = xs.length;
  if (x <= xs[0]!) return ys[0]!;
  if (x >= xs[n - 1]!) return ys[n - 1]!;
  let i = 0;
  while (i < n - 2 && xs[i + 1]! < x) i++;
  const x0 = xs[i]!, x1 = xs[i + 1]!;
  const t = (x - x0) / (x1 - x0);
  const y0 = ys[i]!, y1 = ys[i + 1]!;
  const m0 = i > 0 ? ((y1 - ys[i - 1]!) / (x1 - xs[i - 1]!)) * (x1 - x0) : y1 - y0;
  const m1 = i < n - 2 ? ((ys[i + 2]! - y0) / (xs[i + 2]! - x0)) * (x1 - x0) : y1 - y0;
  const t2 = t * t, t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * y0 + (t3 - 2 * t2 + t) * m0 + (-2 * t3 + 3 * t2) * y1 + (t3 - t2) * m1;
}

interface RawLeg {
  points: TracePoint[];
  /** radial offsets of the points from the shore (for swinging out to a hairpin) */
  thetas: number[];
  offsets: number[];
  ys: number[];
  /** +1 when the bearing grows along the leg, -1 when it falls */
  dir: 1 | -1;
}

/**
 * Traces a leg as bearings, radial distances and heights, every ~`step` metres.
 * `shift` adds to the radial distance: (metres from the start, metres to the end) → metres.
 */
function traceLeg(land: Landform, leg: ShoreLeg | HillLeg, index: number, step: number, shift: (fromStart: number, toEnd: number) => number): RawLeg {
  const from = leg.kind === 'shore' ? leg.knots[0]!.thetaDeg : leg.fromDeg;
  const to = leg.kind === 'shore' ? leg.knots[leg.knots.length - 1]!.thetaDeg : leg.toDeg;
  const dir: 1 | -1 = to >= from ? 1 : -1;
  const sign = dir;
  // first pass: bearings spaced about `step` apart along the ground, with their distance and height
  const radial = (thDeg: number): { s: number; y: number; follow: number; sway: number } => {
    if (leg.kind === 'shore') {
      const xs = leg.knots.map((k) => k.thetaDeg);
      // a knot without a height lies on the ground at its offset; one without an offset stands
      // where the plain profile has its height
      const knotY = (k: ShoreLeg['knots'][number]): number => {
        if (k.y !== undefined) return k.y;
        if (k.off === undefined) throw new Error(`route design: the knot at ${k.thetaDeg}° of "${leg.name}" has neither a height nor an offset`);
        // (measured from the shoreline the knot follows: the true one's distance, as the profile is)
        const th = k.thetaDeg * DEG;
        const f = Math.min(1, Math.max(0, k.follow ?? 1));
        const sTrue = k.off + (1 - f) * (land.baseRadius(th) - land.shoreRadius(th)) * land.metric(th);
        return land.profileHeight(th, sTrue) + SHORE_LIFT;
      };
      const y = interpolate(xs, leg.knots.map(knotY), thDeg);
      const offs = leg.knots.map((k) => k.off ?? land.profileContour(k.thetaDeg * DEG, knotY(k) - SHORE_LIFT));
      const onGround = interpolate(xs, leg.knots.map((k) => (k.off === undefined ? 1 : 0)), thDeg);
      const fixed = interpolate(xs, offs, thDeg);
      const s = onGround > 0.001 ? fixed + (land.profileContour(thDeg * DEG, y - SHORE_LIFT) - fixed) * Math.min(1, Math.max(0, onGround)) : fixed;
      return {
        s,
        y,
        follow: Math.min(1, Math.max(0, interpolate(xs, leg.knots.map((k) => k.follow ?? 1), thDeg))),
        sway: Math.max(0, interpolate(xs, leg.knots.map((k) => k.sway ?? 0), thDeg)),
      };
    }
    const t = (thDeg - leg.fromDeg) / (leg.toDeg - leg.fromDeg);
    const y = leg.fromY + (leg.toY - leg.fromY) * t;
    return { s: land.profileContour(thDeg * DEG, y - (leg.lift ?? 0.6)), y, follow: leg.follow ?? 1, sway: leg.sway?.amp ?? 0 };
  };
  const place = (thDeg: number, s: number, follow: number): [number, number] => {
    const th = thDeg * DEG;
    const [bx, bz] = land.pointAt(th, s, true);
    const [sx, sz] = land.pointAt(th, s, false);
    return [bx + (sx - bx) * follow, bz + (sz - bz) * follow];
  };
  const thetas: number[] = [];
  const base: { s: number; y: number; follow: number; sway: number }[] = [];
  let th = from;
  let prev: [number, number] | null = null;
  const lengths: number[] = [];
  let acc = 0;
  for (let guard = 0; guard < 100000; guard++) {
    const r = radial(th);
    const p = place(th, r.s, r.follow);
    if (prev) acc += Math.hypot(p[0] - prev[0], p[1] - prev[1]);
    thetas.push(th);
    base.push(r);
    lengths.push(acc);
    prev = p;
    if (th === to) break;
    // advance by about `step` metres of ground
    const dTh = (step / land.metric(th * DEG) / DEG) * sign;
    th = sign > 0 ? Math.min(to, th + dTh) : Math.max(to, th + dTh);
  }
  const total = acc;
  const points: TracePoint[] = [];
  const offsets: number[] = [];
  const ys: number[] = [];
  for (let i = 0; i < thetas.length; i++) {
    const fromStart = lengths[i]!, toEnd = total - fromStart;
    let s = base[i]!.s;
    if (leg.kind === 'hill') {
      const blend = leg.blend ?? 90;
      if (leg.fromOff !== undefined) s += (leg.fromOff - s) * (1 - smooth01(fromStart / blend));
      if (leg.toOff !== undefined) s += (leg.toOff - s) * (1 - smooth01(toEnd / blend));
    }
    s += shift(fromStart, toEnd);
    if (leg.sway && base[i]!.sway > 0) {
      // the bends die away toward the ends of the leg so that it meets its neighbours cleanly
      const taper = smooth01(fromStart / 60) * smooth01(toEnd / 60);
      s += base[i]!.sway * taper * Math.sin(((fromStart / leg.sway.wavelength) + leg.sway.phase) * Math.PI * 2);
    }
    const [x, z] = place(thetas[i]!, s, base[i]!.follow);
    points.push({ x, y: base[i]!.y, z, leg: index, thetaDeg: thetas[i]! });
    offsets.push(s);
    ys.push(base[i]!.y);
  }
  return { points, thetas, offsets, ys, dir };
}

/**
 * Traces the whole route as a closed polyline. Hairpins are semicircles on the uphill side of the
 * leg that arrives; the legs either side swing radially in and out by the radius to meet them.
 */
export function traceRoute(land: Landform, design: RouteDesign): TracePoint[] {
  const { legs, step } = design;
  const n = legs.length;
  const out: TracePoint[] = [];
  const isHairpin = (i: number): HairpinLeg | null => {
    const l = legs[((i % n) + n) % n]!;
    return l.kind === 'hairpin' ? l : null;
  };
  const traced: (RawLeg | null)[] = legs.map((leg, i) => {
    if (leg.kind === 'hairpin') return null;
    const before = isHairpin(i - 1), after = isHairpin(i + 1);
    // the leg below a hairpin ends `radius` inside its line and the leg above starts `radius` outside it
    const shift = (fromStart: number, toEnd: number): number => {
      let d = 0;
      // (a smoother step: the leg must run straight into the turn, with no curvature of its own left)
      if (before) d += before.radius * (1 - smoother01(fromStart / before.lead));
      if (after) d -= after.radius * (1 - smoother01(toEnd / after.lead));
      return d;
    };
    return traceLeg(land, leg, i, step, shift);
  });
  for (let i = 0; i < n; i++) {
    const leg = legs[i]!;
    if (leg.kind !== 'hairpin') {
      out.push(...traced[i]!.points);
      continue;
    }
    const a = traced[(i - 1 + n) % n], b = traced[(i + 1) % n];
    if (!a || !b) throw new Error(`route design: hairpin "${leg.name}" needs a leg on both sides`);
    const p0 = a.points[a.points.length - 1]!, p1 = b.points[0]!;
    // One circular arc that leaves the first leg along its own heading and meets the second
    // along its heading, with a short straight on whichever side needs it. (The legs are not
    // parallel: each climbs across the slope and follows the shore's bays.)
    const unit = (x: number, z: number): [number, number] => { const l = Math.hypot(x, z) || 1; return [x / l, z / l]; };
    const q0 = a.points[a.points.length - 2]!, q1 = b.points[1]!;
    const h0 = unit(p0.x - q0.x, p0.z - q0.z), h1 = unit(q1.x - p1.x, q1.z - p1.z);
    const left = (h: [number, number]): [number, number] => [h[1], -h[0]];
    const dx = p1.x - p0.x, dz = p1.z - p0.z;
    const side = dx * left(h0)[0] + dz * left(h0)[1] >= 0 ? 1 : -1; // +1 = a left turn
    const n0: [number, number] = [left(h0)[0] * side, left(h0)[1] * side];
    const n1: [number, number] = [left(h1)[0] * side, left(h1)[1] * side];
    const dot01 = n0[0] * n1[0] + n0[1] * n1[1];
    // the arc starts at p0; a straight then leads on to p1 …
    let radius = (dx * n1[0] + dz * n1[1]) / (dot01 - 1);
    let start: [number, number] = [p0.x, p0.z];
    let end: [number, number] = [p0.x + (n0[0] - n1[0]) * radius, p0.z + (n0[1] - n1[1]) * radius];
    if ((p1.x - end[0]) * h1[0] + (p1.z - end[1]) * h1[1] < 0) {
      // … or the straight comes first and the arc ends at p1
      radius = (dx * n0[0] + dz * n0[1]) / (1 - dot01);
      end = [p1.x, p1.z];
      start = [p1.x + (n1[0] - n0[0]) * radius, p1.z + (n1[1] - n0[1]) * radius];
    }
    if (!(radius > 4)) throw new Error(`route design: hairpin "${leg.name}" does not fit between its legs (radius ${radius.toFixed(1)} m)`);
    const cx = start[0] + n0[0] * radius, cz = start[1] + n0[1] * radius;
    const a0 = Math.atan2(h0[1], h0[0]);
    let sweep = Math.atan2(h1[1], h1[0]) - a0;
    // a left turn takes the heading toward smaller angles of atan2(z, x) (z points south)
    if (side > 0) { while (sweep > 0) sweep -= Math.PI * 2; while (sweep <= -Math.PI * 2) sweep += Math.PI * 2; }
    else { while (sweep < 0) sweep += Math.PI * 2; while (sweep >= Math.PI * 2) sweep -= Math.PI * 2; }
    const lead0 = Math.hypot(start[0] - p0.x, start[1] - p0.z), arc = Math.abs(sweep) * radius, lead1 = Math.hypot(p1.x - end[0], p1.z - end[1]);
    const total = lead0 + arc + lead1;
    const count = Math.max(8, Math.round(total / step));
    for (let j = 1; j < count; j++) {
      const d = (j / count) * total;
      let x: number, z: number;
      if (d < lead0) { x = p0.x + h0[0] * d; z = p0.z + h0[1] * d; }
      else if (d <= lead0 + arc) {
        const ang = a0 + sweep * ((d - lead0) / arc);
        const hx = Math.cos(ang), hz = Math.sin(ang);
        x = cx - hz * side * radius;
        z = cz + hx * side * radius;
      } else { const e = d - lead0 - arc; x = end[0] + h1[0] * e; z = end[1] + h1[1] * e; }
      out.push({ x, y: p0.y + (p1.y - p0.y) * (j / count), z, leg: i, thetaDeg: p0.thetaDeg });
    }
  }
  return out;
}

/** Laplacian smoothing of a closed polyline in plan and height; `fixed` points keep their place. */
export function smoothTrace(points: TracePoint[], passes: number, weight = 0.5): TracePoint[] {
  let cur = points.map((p) => ({ ...p }));
  const n = cur.length;
  for (let pass = 0; pass < passes; pass++) {
    const next = cur.map((p) => ({ ...p }));
    for (let i = 0; i < n; i++) {
      const a = cur[(i - 1 + n) % n]!, b = cur[(i + 1) % n]!, p = cur[i]!;
      next[i]!.x = p.x + ((a.x + b.x) / 2 - p.x) * weight;
      next[i]!.z = p.z + ((a.z + b.z) / 2 - p.z) * weight;
      next[i]!.y = p.y + ((a.y + b.y) / 2 - p.y) * weight;
    }
    cur = next;
  }
  return cur;
}

/** Radius of the circle through three points in plan (Infinity when they are in line). */
export function planRadius(a: { x: number; z: number }, b: { x: number; z: number }, c: { x: number; z: number }): number {
  const ab = Math.hypot(b.x - a.x, b.z - a.z), bc = Math.hypot(c.x - b.x, c.z - b.z), ca = Math.hypot(a.x - c.x, a.z - c.z);
  const cross = Math.abs((b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x));
  return cross < 1e-9 ? Infinity : (ab * bc * ca) / (2 * cross);
}

/**
 * Control points for a centripetal Catmull–Rom spline along a traced route: closer together
 * where the road bends (about a third of the radius), never more than `maxSpacing` apart, and
 * with the spacing changing gradually along the road — a spline through points whose spacing
 * jumps has curvature spikes at the jump.
 */
export function pickControlPoints(trace: readonly TracePoint[], minSpacing = 8, maxSpacing = 40): TracePoint[] {
  const n = trace.length;
  const seg = new Float64Array(n); // length of the piece from point i to point i + 1
  for (let i = 0; i < n; i++) {
    const a = trace[i]!, b = trace[(i + 1) % n]!;
    seg[i] = Math.hypot(b.x - a.x, b.z - a.z);
  }
  const radius = (i: number): number => planRadius(trace[(i - 3 + n) % n]!, trace[i]!, trace[(i + 3) % n]!);
  const want = new Float64Array(n);
  for (let i = 0; i < n; i++) want[i] = Math.min(maxSpacing, Math.max(minSpacing, radius(i) * 0.34));
  // the spacing may grow by at most `growth` metres per metre of road, either way (two passes round the loop)
  const growth = 0.28;
  for (let pass = 0; pass < 2; pass++) {
    for (let i = 1; i < 2 * n; i++) {
      const k = i % n, prev = (i - 1) % n;
      want[k] = Math.min(want[k]!, want[prev]! + seg[prev]! * growth);
    }
    for (let i = 2 * n - 2; i >= 0; i--) {
      const k = i % n, next = (i + 1) % n;
      want[k] = Math.min(want[k]!, want[next]! + seg[k]! * growth);
    }
  }
  const out: TracePoint[] = [trace[0]!];
  let since = 0;
  for (let i = 1; i < n; i++) {
    since += seg[i - 1]!;
    if (since >= want[i]!) {
      out.push(trace[i]!);
      since = 0;
    }
  }
  // the last gap must not be a sliver
  if (out.length > 3) {
    const a = out[0]!, b = out[out.length - 1]!;
    if (Math.hypot(a.x - b.x, a.z - b.z) < want[0]! * 0.6) out.pop();
  }
  return out;
}
