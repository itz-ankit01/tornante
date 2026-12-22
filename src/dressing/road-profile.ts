/**
 * Reading a RoadPath for dressing: a sampled profile (curvature, grade), bend detection, the
 * ground beside the road, stations spaced along an offset edge, and span arithmetic. Pure maths
 * on the shared RoadPath contract — no three.js — so it runs in Node tests.
 */
import type { RoadPath, RoadSample } from '../app/types';
import { clamp } from './math';
import type { Bend, GroundSampler, Side, Span } from './types';

/** The world road mesh's crown: the paved edge sits this far below the centre line. */
export const DEFAULT_CROWN_DROP = 0.065;
export const DEFAULT_SHOULDER_WIDTH = 1.2;
/**
 * How far a drawn ground may ride above the height its sampler reports: a terrain mesh chords
 * across a hollow (a swale 2 m wide and 20 cm deep, meshed every half metre, stands 15 mm proud
 * of its own formula). Loose things lying on sampled ground are raised by this, or they are buried.
 */
export const DEFAULT_GROUND_SLACK = 0.014;

export interface RoadProfile {
  /** metres between samples */
  readonly step: number;
  /** number of samples; sample i is at distance i * step */
  readonly n: number;
  readonly length: number;
  readonly closed: boolean;
  readonly halfWidth: number;
  /** signed curvature, 1/m, positive = turning left, smoothed over a few metres */
  readonly curvature: Float32Array;
  /** rise per metre in the direction of travel */
  readonly grade: Float32Array;
  /** centre-line elevation, metres */
  readonly elevation: Float32Array;
}

/** Samples the road every `step` metres (the last sample of an open road sits at its end). */
export function sampleRoadProfile(road: RoadPath, step = 2): RoadProfile {
  const length = road.length;
  if (!(length > 0)) throw new Error('dressing: road has no length');
  const n = road.closed ? Math.max(4, Math.round(length / step)) : Math.max(2, Math.round(length / step) + 1);
  const ds = road.closed ? length / n : length / (n - 1);
  const heading = new Float64Array(n);
  const grade = new Float32Array(n);
  const elevation = new Float32Array(n);
  let halfWidth = 3.2;
  for (let i = 0; i < n; i++) {
    const s = road.sample(i * ds);
    if (i === 0) halfWidth = s.halfWidth;
    // heading grows when turning left (+X forward, +Z right)
    heading[i] = Math.atan2(-s.tangent.z, s.tangent.x);
    const h = Math.hypot(s.tangent.x, s.tangent.z) || 1;
    grade[i] = s.tangent.y / h;
    elevation[i] = s.position.y;
  }
  // curvature from the change of heading between neighbours, unwrapped
  const raw = new Float32Array(n);
  const wrapPi = (a: number): number => a - Math.PI * 2 * Math.round(a / (Math.PI * 2));
  for (let i = 0; i < n; i++) {
    const a = road.closed ? (i - 1 + n) % n : Math.max(0, i - 1);
    const b = road.closed ? (i + 1) % n : Math.min(n - 1, i + 1);
    const span = road.closed ? 2 : b - a;
    raw[i] = span > 0 ? wrapPi(heading[b]! - heading[a]!) / (span * ds) : 0;
  }
  // smooth over ±6 m: spline roads have curvature steps at their knots
  const half = Math.max(1, Math.round(6 / ds));
  const curvature = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0, cnt = 0;
    for (let j = -half; j <= half; j++) {
      let k = i + j;
      if (road.closed) k = ((k % n) + n) % n;
      else if (k < 0 || k >= n) continue;
      sum += raw[k]!;
      cnt++;
    }
    curvature[i] = sum / cnt;
  }
  return { step: ds, n, length, closed: road.closed, halfWidth, curvature, grade, elevation };
}

export interface BendOptions {
  /** a sample is "in a bend" when its radius is below this, metres */
  detectRadius?: number;
  /** same-direction pieces closer than this are one bend, metres */
  mergeGap?: number;
  /** bends turning less than this are ignored, radians */
  minAngle?: number;
}

/**
 * Finds the bends of a profile: maximal stretches turning one way with a radius under
 * `detectRadius`. On a closed road a bend may wrap (its `to` then exceeds the road length).
 */
export function findBends(profile: RoadProfile, opts: BendOptions = {}): Bend[] {
  const kMin = 1 / (opts.detectRadius ?? 260);
  const mergeGap = opts.mergeGap ?? 18;
  const minAngle = opts.minAngle ?? (12 * Math.PI) / 180;
  const { n, step, curvature, closed, length } = profile;
  const sign = (i: number): number => (curvature[i]! > kMin ? 1 : curvature[i]! < -kMin ? -1 : 0);

  // runs of constant non-zero sign, as [startIndex, endIndex] inclusive, in a linear pass
  interface Run { a: number; b: number; dir: 1 | -1 }
  const runs: Run[] = [];
  let i = 0;
  while (i < n) {
    const d = sign(i);
    if (d === 0) { i++; continue; }
    let j = i;
    while (j + 1 < n && sign(j + 1) === d) j++;
    runs.push({ a: i, b: j, dir: d as 1 | -1 });
    i = j + 1;
  }
  // merge neighbours of the same direction across short straight gaps
  const merged: Run[] = [];
  for (const r of runs) {
    const last = merged[merged.length - 1];
    if (last && last.dir === r.dir && (r.a - last.b - 1) * step <= mergeGap) last.b = r.b;
    else merged.push({ ...r });
  }
  // closed road: a run touching the end joins a same-direction run touching the start
  if (closed && merged.length > 1) {
    const first = merged[0]!, last = merged[merged.length - 1]!;
    const gap = (first.a + (n - 1 - last.b)) * step;
    if (first.dir === last.dir && gap <= mergeGap) {
      last.b = first.b + n;
      merged.shift();
    }
  }
  const bends: Bend[] = [];
  for (const r of merged) {
    let angle = 0, kMax = 0, apex = r.a;
    for (let k = r.a; k <= r.b; k++) {
      const c = Math.abs(curvature[k % n]!);
      angle += c * step;
      if (c > kMax) { kMax = c; apex = k; }
    }
    if (angle < minAngle || kMax <= 0) continue;
    // the far end of an open road's last sample is the road end itself
    const to = Math.min((r.b + 1) * step, closed ? Infinity : length);
    bends.push({ from: r.a * step, to, apex: apex * step, dir: r.dir, radius: 1 / kMax, angle });
  }
  return bends;
}

// ---------------------------------------------------------------- ground beside the road

export interface SurfaceOptions {
  ground?: GroundSampler;
  crownDrop?: number;
  shoulderWidth?: number;
  /** see DEFAULT_GROUND_SLACK; only used with a `ground` sampler */
  groundSlack?: number;
}

export interface SurfacePoint {
  x: number; y: number; z: number;
}

/**
 * Where things stand: the paved surface (crowned) inside the half width, and outside it the
 * world's ground when a sampler is given, otherwise the road's own plane falling gently across
 * the shoulder.
 */
export class RoadSurface {
  readonly ground: GroundSampler | undefined;
  readonly crownDrop: number;
  readonly shoulderWidth: number;
  /** metres to raise loose clutter lying on sampled ground (0 without a sampler: the kit's own plane is exact) */
  readonly slack: number;

  constructor(readonly road: RoadPath, opts: SurfaceOptions = {}) {
    this.ground = opts.ground;
    this.crownDrop = opts.crownDrop ?? DEFAULT_CROWN_DROP;
    this.shoulderWidth = opts.shoulderWidth ?? DEFAULT_SHOULDER_WIDTH;
    this.slack = opts.ground ? Math.max(0, opts.groundSlack ?? DEFAULT_GROUND_SLACK) : 0;
  }

  sample(distance: number): RoadSample {
    return this.road.sample(this.road.closed ? distance : clamp(distance, 0, this.road.length));
  }

  /** Elevation of the paved surface or the road's own shoulder plane at a signed lateral. */
  planeHeight(s: RoadSample, lateral: number): number {
    const hw = s.halfWidth;
    const a = Math.abs(lateral);
    const banked = s.position.y + s.right.y * lateral;
    if (a <= hw) return banked - this.crownDrop * (a / hw) ** 2;
    return banked - this.crownDrop - 0.05 * Math.min(1, (a - hw) / this.shoulderWidth);
  }

  /** World point at (distance, signed lateral): on the pavement inside the half width, on the ground outside. */
  point(distance: number, lateral: number, out: SurfacePoint = { x: 0, y: 0, z: 0 }): SurfacePoint {
    return this.pointOn(this.sample(distance), lateral, out);
  }

  pointOn(s: RoadSample, lateral: number, out: SurfacePoint = { x: 0, y: 0, z: 0 }): SurfacePoint {
    // horizontal offset along the horizontal part of `right`, so banking does not pull points inward
    const h = Math.hypot(s.right.x, s.right.z) || 1;
    out.x = s.position.x + (s.right.x / h) * lateral;
    out.z = s.position.z + (s.right.z / h) * lateral;
    out.y = Math.abs(lateral) > s.halfWidth && this.ground ? this.ground(out.x, out.z) : this.planeHeight(s, lateral);
    return out;
  }

  /** Elevation of the paved edge on a side (the reference level for rails, kerbs and posts). */
  edgeHeight(s: RoadSample, side: Side): number {
    return this.planeHeight(s, side * s.halfWidth);
  }
}

/**
 * Centre-line distances whose points on the edge `offset` metres out on `side` are `spacing`
 * metres apart measured along that edge (so guardrail posts stay 4 m apart on the inside and the
 * outside of a bend alike). Always includes `from`; the last station is at or just before `to`.
 */
export function stationsAlongEdge(surface: RoadSurface, side: Side, offset: number, from: number, to: number, spacing: number, resolution = 0.5): number[] {
  const out: number[] = [from];
  if (!(to > from) || !(spacing > 0)) return out;
  const steps = Math.max(1, Math.ceil((to - from) / resolution));
  const ds = (to - from) / steps;
  const p = { x: 0, y: 0, z: 0 };
  const edge = (d: number): void => {
    const s = surface.sample(d);
    const h = Math.hypot(s.right.x, s.right.z) || 1;
    p.x = s.position.x + (s.right.x / h) * side * offset;
    p.z = s.position.z + (s.right.z / h) * side * offset;
    p.y = s.position.y + s.right.y * side * offset;
  };
  edge(from);
  let lx = p.x, ly = p.y, lz = p.z;
  let acc = 0, next = spacing;
  for (let i = 1; i <= steps; i++) {
    const d = from + i * ds;
    edge(d);
    const seg = Math.hypot(p.x - lx, p.y - ly, p.z - lz);
    while (acc + seg >= next) {
      const f = seg > 0 ? (next - acc) / seg : 0;
      out.push(d - ds + ds * f);
      next += spacing;
    }
    acc += seg;
    lx = p.x; ly = p.y; lz = p.z;
  }
  return out;
}

/** Length of the edge `offset` metres out on `side` between two centre-line distances. */
export function edgeLength(surface: RoadSurface, side: Side, offset: number, from: number, to: number, resolution = 0.5): number {
  if (!(to > from)) return 0;
  const steps = Math.max(1, Math.ceil((to - from) / resolution));
  const ds = (to - from) / steps;
  let lx = 0, ly = 0, lz = 0, acc = 0;
  for (let i = 0; i <= steps; i++) {
    const s = surface.sample(from + i * ds);
    const h = Math.hypot(s.right.x, s.right.z) || 1;
    const x = s.position.x + (s.right.x / h) * side * offset;
    const z = s.position.z + (s.right.z / h) * side * offset;
    const y = s.position.y + s.right.y * side * offset;
    if (i > 0) acc += Math.hypot(x - lx, y - ly, z - lz);
    lx = x; ly = y; lz = z;
  }
  return acc;
}

// ---------------------------------------------------------------- spans

/** Sorts and merges spans, joining those closer than `gap`. */
export function mergeSpans(spans: readonly Span[], gap = 0): Span[] {
  const sorted = spans.filter((s) => s.to > s.from).map((s) => ({ from: s.from, to: s.to })).sort((a, b) => a.from - b.from);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.from - last.to <= gap) last.to = Math.max(last.to, s.to);
    else out.push(s);
  }
  return out;
}

/** `spans` with every part covered by `holes` removed. Both lists are linear (no wrapping). */
export function subtractSpans(spans: readonly Span[], holes: readonly Span[]): Span[] {
  let cur = mergeSpans(spans);
  for (const h of mergeSpans(holes)) {
    const next: Span[] = [];
    for (const s of cur) {
      if (h.to <= s.from || h.from >= s.to) { next.push(s); continue; }
      if (h.from > s.from) next.push({ from: s.from, to: h.from });
      if (h.to < s.to) next.push({ from: h.to, to: s.to });
    }
    cur = next;
  }
  return cur;
}

/**
 * Splits spans that run past the road length into linear pieces inside [0, length] (closed
 * roads), or clamps them (open roads), so they can be merged and subtracted.
 */
export function linearise(spans: readonly Span[], length: number, closed: boolean): Span[] {
  const out: Span[] = [];
  for (const s of spans) {
    if (!(s.to > s.from)) continue;
    if (!closed) {
      const a = clamp(s.from, 0, length), b = clamp(s.to, 0, length);
      if (b > a) out.push({ from: a, to: b });
      continue;
    }
    if (s.to - s.from >= length) { out.push({ from: 0, to: length }); continue; }
    const a = ((s.from % length) + length) % length;
    const b = a + (s.to - s.from);
    if (b <= length) out.push({ from: a, to: b });
    else { out.push({ from: a, to: length }); out.push({ from: 0, to: b - length }); }
  }
  return out;
}

/**
 * Inverse of `linearise` for closed roads: a piece ending at the road length and a piece starting
 * at 0 become one span whose `to` exceeds the length.
 */
export function rejoin(spans: readonly Span[], length: number, closed: boolean, gap = 0): Span[] {
  const merged = mergeSpans(spans, gap);
  if (!closed || merged.length < 2) return merged;
  const first = merged[0]!, last = merged[merged.length - 1]!;
  if (first.from <= gap && last.to >= length - gap && !(first.from === 0 && first.to >= length)) {
    merged.pop();
    merged.shift();
    merged.push({ from: last.from, to: length + first.to });
  }
  return merged;
}

/** True when `distance` (wrapped on closed roads) lies inside any span, with `margin` metres added to both ends. */
export function inSpans(spans: readonly Span[], distance: number, length: number, closed: boolean, margin = 0): boolean {
  for (const s of spans) {
    const a = s.from - margin, b = s.to + margin;
    if (distance >= a && distance <= b) return true;
    if (closed && ((distance + length >= a && distance + length <= b) || (distance - length >= a && distance - length <= b))) return true;
  }
  return false;
}

/** Shortest separation of two distances along the road (wrapping when closed). */
export function separation(a: number, b: number, length: number, closed: boolean): number {
  const d = Math.abs(a - b);
  if (!closed) return d;
  const m = d % length;
  return Math.min(m, length - m);
}
