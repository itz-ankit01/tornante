/**
 * Roadside shot selection: which anchor is on air. Pure numbers, no three.js.
 *
 * Rules, in the order a TV director applies them:
 * 1. Keep the current shot while the car is still approaching its anchor. A nearer anchor
 *    never steals the shot mid-approach (hysteresis), so there is no flicker.
 * 2. When the car passes (offset ≤ cutOffset), cut to the nearest anchor ahead that can already
 *    see the car, or failing that the nearest that will see it soon. The new shot must last
 *    at least `minLead` metres and `minShotSeconds` at the current speed, so fast driving skips
 *    anchors instead of cutting every second.
 * 3. Never cut again within `minHoldSeconds` of the previous cut while the car is in view.
 * 4. If nothing lies ahead (open road end), keep watching the car drive away while it stays in
 *    view; otherwise fall back to whichever anchor sees the car.
 * 5. If the current anchor has not seen the car for `patienceSeconds` (car stopped behind a
 *    bend), switch to an anchor that does.
 * Reversing flips "ahead" once the car moves backwards faster than `reverseSpeed`.
 */

export interface ShotWindow {
  readonly station: number;
  readonly visibleBefore: number;
  readonly visibleAfter: number;
  readonly cutOffset: number;
  readonly range: number;
}

export interface TrackInfo {
  readonly length: number;
  readonly closed: boolean;
}

export interface SelectionParams {
  /** a new shot must last at least this many metres of travel */
  readonly minLead: number;
  /** ...and at least this many seconds at the current speed */
  readonly minShotSeconds: number;
  /** no cut within this time of the previous one while the car is in view, seconds */
  readonly minHoldSeconds: number;
  /** anchors that see less road than this before their station are never chosen, metres */
  readonly minVisible: number;
  /** speed along the road that flips the travel direction, m/s */
  readonly reverseSpeed: number;
  /** switch away from an anchor that has not seen the car for this long, seconds */
  readonly patienceSeconds: number;
}

export const DEFAULT_SELECTION_PARAMS: SelectionParams = Object.freeze({
  minLead: 15,
  minShotSeconds: 2.2,
  minHoldSeconds: 1.4,
  minVisible: 20,
  reverseSpeed: 1.5,
  patienceSeconds: 3.5,
});

export interface SelectionState {
  /** index of the anchor on air, -1 before the first selection */
  current: number;
  /** seconds since the last cut */
  held: number;
  /** seconds the current anchor has not seen the car */
  hidden: number;
  /** +1 travelling toward increasing road distance, -1 against it */
  direction: 1 | -1;
}

export function createSelectionState(direction: 1 | -1 = 1): SelectionState {
  return { current: -1, held: 0, hidden: 0, direction };
}

/**
 * Road distance from the car to `station` measured along the travel direction: positive when
 * the anchor is ahead. On a closed road the result is wrapped into (-length/2, length/2].
 */
export function signedOffset(station: number, carDistance: number, direction: 1 | -1, track: TrackInfo): number {
  let offset = (station - carDistance) * direction;
  if (track.closed && track.length > 0) {
    offset -= track.length * Math.floor(offset / track.length);
    if (offset > track.length / 2) offset -= track.length;
  }
  return offset;
}

function seenBefore(w: ShotWindow, direction: 1 | -1): number {
  return direction === 1 ? w.visibleBefore : w.visibleAfter;
}

function seenAfter(w: ShotWindow, direction: 1 | -1): number {
  return direction === 1 ? w.visibleAfter : w.visibleBefore;
}

/** True when the anchor has a clear sight line to a car at `offset`. */
export function carInView(w: ShotWindow, offset: number, direction: 1 | -1): boolean {
  return offset <= seenBefore(w, direction) && offset >= -seenAfter(w, direction);
}

/** Index of the best next shot ahead of the car, or -1. */
export function findNextShot(
  windows: readonly ShotWindow[],
  track: TrackInfo,
  carDistance: number,
  speed: number,
  direction: 1 | -1,
  params: SelectionParams,
  exclude = -1,
): number {
  const needed = Math.max(params.minLead, Math.max(speed, 0) * params.minShotSeconds);
  let visible = -1;
  let visibleOffset = Infinity;
  let later = -1;
  let laterOffset = Infinity;
  for (let i = 0; i < windows.length; i++) {
    if (i === exclude) continue;
    const w = windows[i]!;
    const before = seenBefore(w, direction);
    if (before < params.minVisible) continue;
    const offset = signedOffset(w.station, carDistance, direction, track);
    if (offset - w.cutOffset < needed || offset > w.range) continue;
    if (offset <= before) {
      if (offset < visibleOffset) {
        visibleOffset = offset;
        visible = i;
      }
    } else if (offset < laterOffset) {
      laterOffset = offset;
      later = i;
    }
  }
  return visible >= 0 ? visible : later;
}

/** The anchor nearest the car (by road distance) that sees it, or -1. */
export function findShotInView(
  windows: readonly ShotWindow[],
  track: TrackInfo,
  carDistance: number,
  direction: 1 | -1,
): number {
  let best = -1;
  let bestDistance = Infinity;
  for (let i = 0; i < windows.length; i++) {
    const w = windows[i]!;
    const offset = signedOffset(w.station, carDistance, direction, track);
    if (!carInView(w, offset, direction)) continue;
    // Prefer anchors the car is approaching over ones it has passed.
    const score = offset >= w.cutOffset ? offset - w.cutOffset : 2 * (w.cutOffset - offset);
    if (score < bestDistance) {
      bestDistance = score;
      best = i;
    }
  }
  return best;
}

function cutTo(state: SelectionState, index: number): true {
  state.current = index;
  state.held = 0;
  state.hidden = 0;
  return true;
}

/**
 * Advance the director by one frame. `alongSpeed` is the car's signed speed along the road
 * tangent (m/s). Returns true when the shot changed.
 */
export function updateShot(
  windows: readonly ShotWindow[],
  track: TrackInfo,
  carDistance: number,
  alongSpeed: number,
  dt: number,
  state: SelectionState,
  params: SelectionParams = DEFAULT_SELECTION_PARAMS,
): boolean {
  if (alongSpeed > params.reverseSpeed) state.direction = 1;
  else if (alongSpeed < -params.reverseSpeed) state.direction = -1;
  const direction = state.direction;
  const speed = Math.abs(alongSpeed);
  const step = dt > 0 && Number.isFinite(dt) ? dt : 0;
  state.held += step;

  if (windows.length === 0) {
    const changed = state.current !== -1;
    state.current = -1;
    return changed;
  }

  const current = state.current >= 0 ? windows[state.current] : undefined;
  if (current === undefined) {
    const next = findNextShot(windows, track, carDistance, speed, direction, params);
    const inView = findShotInView(windows, track, carDistance, direction);
    // Opening shot: prefer an anchor that sees the car right now.
    const choice = next >= 0 && carInView(windows[next]!, signedOffset(windows[next]!.station, carDistance, direction, track), direction)
      ? next
      : inView >= 0
        ? inView
        : next;
    return choice >= 0 ? cutTo(state, choice) : false;
  }

  const offset = signedOffset(current.station, carDistance, direction, track);
  const inView = carInView(current, offset, direction);
  state.hidden = inView ? 0 : state.hidden + step;

  if (offset > current.cutOffset && offset <= current.range) {
    // Still approaching: hold the shot, unless the car has been hidden from it for too long.
    if (inView || state.hidden < params.patienceSeconds) return false;
    const seen = findShotInView(windows, track, carDistance, direction);
    return seen >= 0 && seen !== state.current ? cutTo(state, seen) : false;
  }

  // The car has passed the anchor (or left its range).
  const next = findNextShot(windows, track, carDistance, speed, direction, params, state.current);
  if (next >= 0) {
    if (inView && state.held < params.minHoldSeconds) return false;
    return cutTo(state, next);
  }
  if (inView) return false;
  const seen = findShotInView(windows, track, carDistance, direction);
  return seen >= 0 && seen !== state.current ? cutTo(state, seen) : false;
}
