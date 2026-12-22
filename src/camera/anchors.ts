/**
 * Roadside camera anchors (spec: "Roadside director").
 *
 * Anchors stand about every 70 m along the RoadPath, alternating sides, 1.2–4 m above the road
 * just beyond the paved edge, like tripods at a rally stage. One in `droneEvery` is a "drone"
 * 20–35 m up near the centreline for an aerial shot down the road.
 *
 * Each anchor also records how far along the road it has a clear line of sight to the car,
 * before and after its station. The forest is only clear in a corridor along the road, so on a
 * bend a camera cannot see far round it; the director uses these ranges to skip shots where
 * the car would be hidden behind trunks. Visibility is a heuristic from road geometry alone:
 * a sight line is clear while it stays within `clearance` metres of the paved edge, or higher
 * than `canopyHeight` above the road.
 */
import type { RoadPath, Vec3 } from '../app/types';

export type AnchorKind = 'tripod' | 'drone';

export interface RoadsideAnchor {
  readonly index: number;
  readonly kind: AnchorKind;
  /** road distance of the point the anchor stands beside, metres */
  readonly station: number;
  /** +1 right of the direction of increasing distance, -1 left */
  readonly side: 1 | -1;
  /** world-space camera position */
  readonly position: Readonly<Vec3>;
  /** height above the road surface, metres */
  readonly height: number;
  /** clear sight of the car this many metres of road before the station */
  readonly visibleBefore: number;
  /** clear sight of the car this many metres of road after the station */
  readonly visibleAfter: number;
  /**
   * Road offset (station − car, along travel) at which the shot ends: negative means after the
   * car has passed (tripods), positive means before it is underneath (drones look down steeply).
   */
  readonly cutOffset: number;
  /** farthest useful road distance from the station, metres */
  readonly range: number;
}

export interface AnchorOptions {
  /** mean distance between anchors along the road, metres */
  readonly spacing: number;
  /** random shift of each anchor, as a fraction of the spacing */
  readonly spacingJitter: number;
  /** tripod camera height above the road, metres [min, max] */
  readonly tripodHeight: readonly [number, number];
  /** tripod distance beyond the paved edge, metres [min, max] */
  readonly tripodEdgeOffset: readonly [number, number];
  /** one anchor in this many is a drone (0 or 1 disables drones) */
  readonly droneEvery: number;
  /** drone height above the road, metres [min, max] */
  readonly droneHeight: readonly [number, number];
  /** drone distance from the centreline, metres [min, max] */
  readonly droneLateral: readonly [number, number];
  /** clear ground beyond the paved edge before the first trunks, metres */
  readonly clearance: number;
  /** sight lines this high above the road pass over the trees, metres */
  readonly canopyHeight: number;
  /** longest tripod shot, metres of road */
  readonly tripodRange: number;
  /** longest drone shot, metres of road */
  readonly droneRange: number;
  /** a tripod shot ends this far after the car passes the station, metres */
  readonly passMargin: number;
  /**
   * Height of the point on the car's body the sight lines aim at, metres above the road. The
   * default suits the built-in car; `fitCamerasToCar` (car-fit.ts) scales it with the car's height.
   */
  readonly carTargetHeight: number;
  readonly seed: number;
}

export const DEFAULT_ANCHOR_OPTIONS: AnchorOptions = Object.freeze({
  spacing: 70,
  spacingJitter: 0.15,
  tripodHeight: [1.2, 4] as const,
  tripodEdgeOffset: [0.9, 3.2] as const,
  droneEvery: 5,
  droneHeight: [20, 35] as const,
  droneLateral: [0, 4.5] as const,
  clearance: 4.5,
  canopyHeight: 24,
  tripodRange: 160,
  droneRange: 240,
  passMargin: 6,
  carTargetHeight: 0.7,
  seed: 0x5eed,
});

/** Road distance between visibility checks, metres. */
const VISIBILITY_STEP = 5;
/** Spacing of the samples along one sight line, metres. */
const SIGHT_SAMPLE = 4;
/** Resolution of the road polyline used for the visibility probe, metres. */
const PROBE_STEP = 2;

export function generateRoadsideAnchors(road: RoadPath, overrides: Partial<AnchorOptions> = {}): RoadsideAnchor[] {
  const o: AnchorOptions = { ...DEFAULT_ANCHOR_OPTIONS, ...overrides };
  const length = road.length;
  if (!(length > 0) || !Number.isFinite(length)) return [];

  const probe = buildProbe(road);
  const random = mulberry32(o.seed);
  const spacing = Math.max(o.spacing, 1);
  const count = road.closed ? Math.max(2, Math.round(length / spacing)) : Math.max(1, Math.round(length / spacing));
  const step = length / count;
  const dronesEnabled = o.droneEvery > 1 && count >= o.droneEvery;
  const droneSlot = Math.floor(random() * Math.max(o.droneEvery, 1));

  const anchors: RoadsideAnchor[] = [];
  for (let i = 0; i < count; i++) {
    // Draw every random number up front so one anchor's kind never shifts the others.
    const jitterRoll = random();
    const heightRoll = random();
    const lateralRoll = random();

    let station = (i + 0.5) * step + (jitterRoll * 2 - 1) * o.spacingJitter * step;
    station = road.closed ? wrap(station, length) : clamp(station, 0, length);
    const kind: AnchorKind = dronesEnabled && i % o.droneEvery === droneSlot ? 'drone' : 'tripod';
    let side: 1 | -1 = i % 2 === 0 ? 1 : -1;

    const sample = road.sample(station);
    const height = kind === 'drone' ? lerp(o.droneHeight, heightRoll) : lerp(o.tripodHeight, heightRoll);
    const lateral =
      kind === 'drone' ? lerp(o.droneLateral, lateralRoll) : sample.halfWidth + lerp(o.tripodEdgeOffset, lateralRoll);

    const place = (s: 1 | -1): Vec3 => ({
      x: sample.position.x + sample.right.x * s * lateral,
      y: sample.position.y + sample.right.y * s * lateral + height,
      z: sample.position.z + sample.right.z * s * lateral,
    });

    let position = place(side);
    if (kind === 'tripod' && standsOnOtherRoad(probe, position, station)) {
      // A tight bend or a returning loop can put the tripod on another stretch of road.
      side = side === 1 ? -1 : 1;
      position = place(side);
      if (standsOnOtherRoad(probe, position, station)) continue;
    }

    const range = kind === 'drone' ? o.droneRange : o.tripodRange;
    anchors.push({
      index: anchors.length,
      kind,
      station,
      side,
      position,
      height,
      visibleBefore: scanVisibility(probe, position, station, -1, range, o),
      visibleAfter: scanVisibility(probe, position, station, 1, range, o),
      cutOffset: kind === 'drone' ? Math.max(6, 0.55 * height) : -o.passMargin,
      range,
    });
  }
  return anchors;
}

// ---------------------------------------------------------------------------------------------
// Road probe: the road as a 2 m polyline, for cheap nearest-point queries. It only calls
// RoadPath.sample at build time, so visibility costs do not depend on RoadPath.closest.
// ---------------------------------------------------------------------------------------------

interface RoadProbe {
  readonly length: number;
  readonly closed: boolean;
  readonly step: number;
  readonly count: number;
  readonly xs: Float64Array;
  readonly ys: Float64Array;
  readonly zs: Float64Array;
  readonly halfWidths: Float64Array;
}

interface ProbeHit {
  /** horizontal distance to the centreline, metres */
  lateral: number;
  /** probe vertex index of the nearest point */
  index: number;
}

function buildProbe(road: RoadPath): RoadProbe {
  const length = road.length;
  const count = road.closed ? Math.max(8, Math.ceil(length / PROBE_STEP)) : Math.max(2, Math.ceil(length / PROBE_STEP) + 1);
  const step = road.closed ? length / count : length / (count - 1);
  const xs = new Float64Array(count);
  const ys = new Float64Array(count);
  const zs = new Float64Array(count);
  const halfWidths = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const sample = road.sample(Math.min(i * step, length));
    xs[i] = sample.position.x;
    ys[i] = sample.position.y;
    zs[i] = sample.position.z;
    halfWidths[i] = sample.halfWidth;
  }
  return { length, closed: road.closed, step, count, xs, ys, zs, halfWidths };
}

function probeIndexAt(probe: RoadProbe, station: number): number {
  const i = Math.round(station / probe.step);
  return probe.closed ? wrapIndex(i, probe.count) : clamp(i, 0, probe.count - 1);
}

function distanceSq(probe: RoadProbe, index: number, x: number, z: number): number {
  const dx = probe.xs[index]! - x;
  const dz = probe.zs[index]! - z;
  return dx * dx + dz * dz;
}

/** The neighbouring vertex index, wrapping on closed roads; -1 past the end of an open road. */
function neighbour(probe: RoadProbe, index: number, direction: 1 | -1): number {
  const next = index + direction;
  if (probe.closed) return next < 0 ? next + probe.count : next >= probe.count ? next - probe.count : next;
  return next < 0 || next >= probe.count ? -1 : next;
}

/**
 * Nearest probe vertex, found by walking downhill from `start`. Inside the forest corridor the
 * distance to the road is unimodal along it (the corridor is far narrower than any bend's
 * radius), so the walk finds the true nearest vertex in a few steps. Far outside the corridor
 * it may stop at a local minimum, but that is still far away, so the verdict is unchanged.
 */
function probeDescend(probe: RoadProbe, x: number, z: number, start: number, out: ProbeHit): ProbeHit {
  let index = start;
  let best = distanceSq(probe, index, x, z);
  let direction: 1 | -1 = 1;
  let next = neighbour(probe, index, 1);
  let nextDistance = next >= 0 ? distanceSq(probe, next, x, z) : Infinity;
  if (!(nextDistance < best)) {
    direction = -1;
    next = neighbour(probe, index, -1);
    nextDistance = next >= 0 ? distanceSq(probe, next, x, z) : Infinity;
  }
  for (let guard = probe.count; next >= 0 && nextDistance < best && guard > 0; guard--) {
    best = nextDistance;
    index = next;
    next = neighbour(probe, index, direction);
    nextDistance = next >= 0 ? distanceSq(probe, next, x, z) : Infinity;
  }
  out.lateral = Math.sqrt(best);
  out.index = index;
  return out;
}

/** True when `position` is on or at the edge of a stretch of road far from its own station. */
function standsOnOtherRoad(probe: RoadProbe, position: Vec3, station: number): boolean {
  for (let j = 0; j < probe.count; j++) {
    const along = j * probe.step;
    const gap = probe.closed ? Math.abs(wrapSigned(along - station, probe.length)) : Math.abs(along - station);
    if (gap < 30) continue;
    const reach = probe.halfWidths[j]! + 1.5;
    if (distanceSq(probe, j, position.x, position.z) < reach * reach) return true;
  }
  return false;
}

const hit: ProbeHit = { lateral: 0, index: 0 };

/** Whether the straight line from the anchor to `to` stays in the clear corridor (or above it). */
function sightLineClear(probe: RoadProbe, from: Vec3, fromIndex: number, to: Vec3, o: AnchorOptions): boolean {
  const length = Math.hypot(to.x - from.x, to.y - from.y, to.z - from.z);
  const samples = Math.max(2, Math.ceil(length / SIGHT_SAMPLE));
  let index = fromIndex;
  for (let i = 1; i < samples; i++) {
    const f = i / samples;
    const x = from.x + (to.x - from.x) * f;
    const y = from.y + (to.y - from.y) * f;
    const z = from.z + (to.z - from.z) * f;
    // Consecutive samples are a few metres apart, so the previous nearest vertex is an
    // excellent start for the next descent (typically 1–3 steps).
    index = probeDescend(probe, x, z, index, hit).index;
    if (y - probe.ys[index]! > o.canopyHeight) continue;
    if (hit.lateral > probe.halfWidths[index]! + o.clearance) return false;
  }
  return true;
}

function scanVisibility(
  probe: RoadProbe,
  position: Vec3,
  station: number,
  direction: 1 | -1,
  range: number,
  o: AnchorOptions,
): number {
  const fromIndex = probeDescend(probe, position.x, position.z, probeIndexAt(probe, station), hit).index;
  const point = { x: 0, y: 0, z: 0 };
  let visible = 0;
  for (let d = VISIBILITY_STEP; d <= range + 1e-9; d += VISIBILITY_STEP) {
    const s = station + direction * d;
    if (!probe.closed && (s < 0 || s > probe.length)) break;
    const target = probeIndexAt(probe, probe.closed ? wrap(s, probe.length) : s);
    point.x = probe.xs[target]!;
    point.y = probe.ys[target]! + o.carTargetHeight;
    point.z = probe.zs[target]!;
    if (!sightLineClear(probe, position, fromIndex, point, o)) break;
    visible = d;
  }
  return visible;
}

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------

/** Small, fast, seedable PRNG (mulberry32) so anchor layouts are reproducible. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function lerp(range: readonly [number, number], t: number): number {
  return range[0] + (range[1] - range[0]) * t;
}

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function wrap(v: number, length: number): number {
  const w = v - length * Math.floor(v / length);
  return w >= length ? 0 : w;
}

function wrapSigned(v: number, length: number): number {
  const w = wrap(v, length);
  return w > length / 2 ? w - length : w;
}

function wrapIndex(i: number, count: number): number {
  return ((i % count) + count) % count;
}
