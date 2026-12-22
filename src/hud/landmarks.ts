/**
 * Landmark selection for the journey chip and the route card. Pure logic, unit-tested in Node.
 * Distances are RoadPath distances in metres; a closed route wraps at `length`.
 */
import type { HudLandmark } from './types';

export interface RouteInfo {
  readonly length: number;
  readonly closed: boolean;
}

function wrap(distance: number, route: RouteInfo): number {
  if (!Number.isFinite(distance) || !(route.length > 0)) return 0;
  if (route.closed) {
    const d = distance % route.length;
    return d < 0 ? d + route.length : d;
  }
  return distance < 0 ? 0 : distance > route.length ? route.length : distance;
}

/**
 * Cleans a landmark list: drops unnamed entries and non-finite distances, wraps or clamps the
 * distances onto the route, sorts by distance and removes exact duplicates.
 */
export function normaliseLandmarks(landmarks: readonly HudLandmark[], route: RouteInfo): HudLandmark[] {
  const out: HudLandmark[] = [];
  for (const lm of landmarks) {
    if (lm === null || typeof lm !== 'object') continue;
    const name = typeof lm.name === 'string' ? lm.name.trim() : '';
    if (name === '' || !Number.isFinite(lm.distance)) continue;
    out.push({ name, distance: wrap(lm.distance, route) });
  }
  out.sort((a, b) => a.distance - b.distance || a.name.localeCompare(b.name));
  return out.filter((lm, i) => i === 0 || lm.distance !== out[i - 1]!.distance || lm.name !== out[i - 1]!.name);
}

/**
 * Distance to travel forwards from `from` to reach `to`. On a closed route the result is in
 * [0, length); on an open route it is negative when `to` lies behind.
 */
export function distanceAhead(from: number, to: number, route: RouteInfo): number {
  if (route.closed) {
    if (!(route.length > 0)) return 0;
    const d = (wrap(to, route) - wrap(from, route)) % route.length;
    return d < 0 ? d + route.length : d;
  }
  return wrap(to, route) - wrap(from, route);
}

export interface LandmarkAhead {
  readonly index: number;
  readonly landmark: HudLandmark;
  /** metres to drive until the landmark */
  readonly ahead: number;
}

/** Scratch result of `findNextLandmark`. */
export interface NextLandmark {
  /** index into the sorted list, or -1 */
  index: number;
  /** metres to drive until it */
  ahead: number;
}

/**
 * The next landmark at or beyond `distance` (within `tolerance` metres behind still counts as
 * "next", so the chip does not skip a place the instant its exact point is crossed), written into
 * `out` without allocating — this is the form the per-frame path uses.
 * `sorted` must come from `normaliseLandmarks`. Returns false (and index -1) when nothing lies ahead.
 */
export function findNextLandmark(sorted: readonly HudLandmark[], distance: number, route: RouteInfo, out: NextLandmark, tolerance = 0): boolean {
  const n = sorted.length;
  out.index = -1;
  out.ahead = 0;
  if (n === 0) return false;
  const at = wrap(distance, route);
  const d = at - Math.max(0, tolerance);
  // binary search for the first landmark with distance >= d
  let lo = 0, hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]!.distance < d) lo = mid + 1;
    else hi = mid;
  }
  if (lo < n) {
    out.index = lo;
    out.ahead = Math.max(0, sorted[lo]!.distance - at);
    return true;
  }
  if (!route.closed) return false;
  out.index = 0;
  out.ahead = distanceAhead(distance, sorted[0]!.distance, route);
  return true;
}

/** As `findNextLandmark`, returning a fresh object (or null when nothing lies ahead). */
export function nextLandmark(sorted: readonly HudLandmark[], distance: number, route: RouteInfo, tolerance = 0): LandmarkAhead | null {
  const found: NextLandmark = { index: -1, ahead: 0 };
  if (!findNextLandmark(sorted, distance, route, found, tolerance)) return null;
  return { index: found.index, landmark: sorted[found.index]!, ahead: found.ahead };
}

/** Landmarks within `range` metres ahead of `distance`, nearest first (at most one lap). */
export function landmarksWithin(sorted: readonly HudLandmark[], distance: number, route: RouteInfo, range: number): LandmarkAhead[] {
  const out: LandmarkAhead[] = [];
  const n = sorted.length;
  if (n === 0 || !(range > 0)) return out;
  const first = nextLandmark(sorted, distance, route);
  if (first === null) return out;
  for (let k = 0; k < n; k++) {
    const index = first.index + k;
    if (!route.closed && index >= n) break;
    const landmark = sorted[index % n]!;
    const ahead = route.closed ? distanceAhead(distance, landmark.distance, route) : landmark.distance - wrap(distance, route);
    if (ahead < 0 || ahead > range) break;
    if (k > 0 && route.closed && ahead < out[out.length - 1]!.ahead) break; // wrapped past the car
    out.push({ index: index % n, landmark, ahead });
  }
  return out;
}

/** Fraction of the route covered, 0..1 (per lap on a closed route). */
export function routeProgress(distance: number, route: RouteInfo): number {
  if (!(route.length > 0)) return 0;
  return wrap(distance, route) / route.length;
}

/**
 * Index of a landmark crossed while moving forwards from `previous` to `current`, or -1.
 * Steps longer than `maxStep` metres (a reset or a teleport) and backward motion never count.
 */
export function passedLandmark(sorted: readonly HudLandmark[], previous: number, current: number, route: RouteInfo, maxStep = 60): number {
  if (sorted.length === 0 || !Number.isFinite(previous) || !Number.isFinite(current)) return -1;
  const moved = route.closed ? distanceAhead(previous, current, route) : wrap(current, route) - wrap(previous, route);
  if (!(moved > 0) || moved > maxStep) return -1;
  for (let i = 0; i < sorted.length; i++) {
    const to = distanceAhead(previous, sorted[i]!.distance, route);
    if (to > 0 && to <= moved) return i;
  }
  return -1;
}
