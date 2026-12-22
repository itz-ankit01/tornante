/**
 * Lap progress that cannot be cheated.
 *
 * A pointer runs round the lap with the car. It only ever moves forward, and only by what the car
 * can really have driven since the last frame: a few metres. Driving backwards leaves it where it
 * is. A jump ahead (a reset that lands further on, a short cut across a hairpin, a teleport) does
 * not move it either: the car is then "ahead of the pointer" and counts for nothing until it is
 * back where it left the route. The lap is done when the pointer comes round to the line.
 *
 * `offset` is metres past the start line. It starts below zero for a car standing on the grid
 * just behind the line.
 */
import { wrapDistance } from './route';

/** The furthest a car can honestly advance between two frames, metres (300 km/h at 4 fps is 21 m). */
export const PROGRESS_WINDOW = 45;
/** A car this close behind the line when a lap is set up starts below zero instead of at the far end of the lap. */
export const GRID_ZONE = 60;

export interface ProgressStep {
  /** metres the pointer moved this frame (0 when the car stood, reversed or was off the pointer) */
  readonly advanced: number;
  /** pointer before and after the frame, metres past the line (after is not yet wrapped at the finish) */
  readonly from: number;
  readonly to: number;
  /** the pointer came round to the line during this frame */
  readonly finished: boolean;
  /** how far the car is ahead of the pointer when it is further than a frame can explain, else 0 */
  readonly ahead: number;
  /** how far the car is behind the pointer, metres (driving the wrong way, or rolled back), else 0 */
  readonly behind: number;
}

export interface LapProgress {
  /** metres past the start line; below zero on the grid */
  readonly offset: number;
  /** metres the pointer has covered since `begin` */
  readonly covered: number;
  /** metres one lap takes from where this one began (the lap length, plus the run-up from the grid) */
  readonly lapLength: number;
  /** RoadPath distance of the pointer */
  readonly distance: number;
  /** Puts the pointer where the car is and starts a lap there. */
  begin(routeDistance: number): void;
  /** Starts the next lap from the line (after `finished`), keeping what was overrun. */
  nextLap(): void;
  update(routeDistance: number): ProgressStep;
  /**
   * Where a reset may put the car: the closest road point it asks for, unless that lies ahead of
   * the pointer by more than a frame can explain; then the pointer itself.
   */
  resetTarget(closestDistance: number): number;
}

/** Signed shortest way round the loop from `from` to `to`: (-length/2, length/2]. */
export function arc(from: number, to: number, length: number): number {
  if (!(length > 0)) return to - from;
  let d = wrapDistance(to - from, length);
  if (d > length / 2) d -= length;
  return d;
}

export function createLapProgress(length: number, startDistance: number, window: number = PROGRESS_WINDOW): LapProgress {
  const lap = length > 0 ? length : 1;
  let offset = 0;
  let covered = 0;
  const pointerDistance = (): number => wrapDistance(startDistance + offset, lap);
  const step = { advanced: 0, from: 0, to: 0, finished: false, ahead: 0, behind: 0 };

  return {
    get offset() {
      return offset;
    },
    get covered() {
      return covered;
    },
    get lapLength() {
      return lap;
    },
    get distance() {
      return pointerDistance();
    },

    begin(routeDistance: number): void {
      const past = wrapDistance(routeDistance - startDistance, lap);
      offset = past > lap - GRID_ZONE ? past - lap : past;
      covered = 0;
    },

    nextLap(): void {
      if (offset >= lap) offset -= lap;
      covered = Math.max(0, offset);
    },

    update(routeDistance: number): ProgressStep {
      step.advanced = 0;
      step.from = offset;
      step.to = offset;
      step.finished = false;
      step.ahead = 0;
      step.behind = 0;
      if (!Number.isFinite(routeDistance)) return step;
      const delta = arc(pointerDistance(), routeDistance, lap);
      if (delta > window) {
        step.ahead = delta;
      } else if (delta > 0) {
        offset += delta;
        covered += delta;
        step.advanced = delta;
        step.to = offset;
        step.finished = step.from < lap && offset >= lap;
      } else {
        step.behind = -delta;
      }
      return step;
    },

    resetTarget(closestDistance: number): number {
      if (!Number.isFinite(closestDistance)) return pointerDistance();
      return arc(pointerDistance(), closestDistance, lap) > window ? pointerDistance() : wrapDistance(closestDistance, lap);
    },
  };
}
