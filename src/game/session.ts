/**
 * The game modes as one small state machine. No DOM, no three.js, no timers: the app feeds it one
 * `GameFrame` per rendered frame and listens for events.
 *
 *   Tour        the lap starts where the car is. Each time the pointer comes round to the start
 *               line the lap is summed up (time, average and top speed, how clean it was) and the
 *               next one begins.
 *   Time trial  the app puts the car on the grid, then `startTrial()`: a countdown during which
 *               the car is to be held (`holdCar`), split times against the best lap, and a result
 *               when the line is crossed. A lap the autopilot drove part of is not recorded.
 *
 * The clock is fed simulated time, so a slow frame or a pause never costs the player anything,
 * and the pointer of `progress.ts` makes sure a reset or a wrong-way drive gains nothing.
 */
import { type BestLap, type BestLapKey, loadBestLap, saveBestLap } from './best';
import { arc, createLapProgress } from './progress';
import { type GameRoute, type SplitPoint, splitPoints } from './route';
import type { GameEvent, GameFrame, GameMode, GamePhase, GameStore, LapRating, LapSummary, SplitResult } from './types';

export interface GameSessionOptions {
  readonly route: GameRoute;
  /** where best laps are kept (localStorage); null or absent keeps them for this session only */
  readonly store?: GameStore | null;
  /** milliseconds since the epoch, for the date of a best lap (default `Date.now`) */
  readonly now?: () => number;
  /** length of the time-trial countdown, seconds (default 3) */
  readonly countdownSeconds?: number;
}

export interface GameSession {
  readonly route: GameRoute;
  readonly mode: GameMode;
  readonly phase: GamePhase;
  /** 1-based number of the lap under way */
  readonly lap: number;
  /** seconds on the clock of the lap under way (the final time once a trial is finished) */
  readonly lapTime: number;
  /** metres past the start line, never below zero */
  readonly offset: number;
  /** seconds of countdown left (0 outside the countdown) */
  readonly countdown: number;
  /** true while the car must not move (time-trial countdown) */
  readonly holdCar: boolean;
  /** the best time-trial lap on this route, if any */
  readonly best: BestLap | null;
  /** time trial: difference to the best lap at the last split passed on this lap, else null */
  readonly splitDelta: number | null;
  /** the lap finished last */
  readonly lastSummary: LapSummary | null;
  readonly splits: readonly SplitPoint[];
  /** Tour from where the car is now. */
  startTour(routeDistance: number): void;
  /** Time trial: the car stands at `route.gridDistance`; the countdown begins. */
  startTrial(): void;
  /** Nothing is timed any more (back to the title). */
  stop(): void;
  update(frame: GameFrame): void;
  /** The car was put back on the road (R, or by itself after a crash). */
  noteReset(): void;
  /** The body hit something. */
  noteImpact(): void;
  /** Where a reset may put the car without gaining ground: see `LapProgress.resetTarget`. */
  resetTarget(closestDistance: number): number;
  onEvent(cb: (event: GameEvent) => void): () => void;
}

/** beyond the paved edge by this much is off the road, metres */
export const OFF_ROAD_MARGIN = 0.2;
/** an excursion shorter than this is a wheel over the line, not a moment off the road, seconds */
export const OFF_ROAD_SECONDS = 0.25;
/** this far behind the pointer while moving is driving the wrong way, metres */
export const WRONG_WAY_DISTANCE = 25;
/** this far forward again and the next wrong-way drive is announced anew, metres */
const WRONG_WAY_RELEASE = 5;
/** a move of more than this between two frames is a reset or a jump, not driving, metres */
const TELEPORT_DISTANCE = 30;
/** a lap that covered less than this share of the route was joined part of the way round */
const FULL_LAP_SHARE = 0.98;

export function rateLap(offRoad: number, resets: number, impacts: number): LapRating {
  const incidents = offRoad + resets + impacts;
  return incidents === 0 ? 'clean' : incidents <= 2 ? 'tidy' : 'rough';
}

export function createGameSession(options: GameSessionOptions): GameSession {
  const route = options.route;
  const store = options.store ?? null;
  const now = options.now ?? ((): number => Date.now());
  const countdownSeconds = options.countdownSeconds ?? 3;
  const splits = splitPoints(route);
  const bestKey: BestLapKey = { routeId: route.id, length: route.length, splitCount: splits.length };
  const progress = createLapProgress(route.length, route.startDistance);
  const listeners = new Set<(event: GameEvent) => void>();

  let mode: GameMode = 'tour';
  let phase: GamePhase = 'idle';
  let lap = 1;
  let clock = 0;
  let countdown = 0;
  let best: BestLap | null = loadBestLap(store, bestKey);
  let lastSummary: LapSummary | null = null;

  // the lap under way
  let topSpeed = 0;
  let offRoad = 0;
  let resets = 0;
  let impacts = 0;
  let assisted = false;
  let offTimer = 0;
  let offCounted = false;
  let nextSplit = 0;
  let splitTimes: number[] = [];
  let splitDelta: number | null = null;
  let wrongWay = false;
  let offCourse = false;
  // which way the car itself is moving along the route, whatever the pointer says
  let lastDistance = Number.NaN;
  let reversed = 0;
  let forward = 0;

  const emit = (event: GameEvent): void => {
    for (const cb of Array.from(listeners)) cb(event);
  };

  const resetLapStats = (): void => {
    topSpeed = 0;
    offRoad = 0;
    resets = 0;
    impacts = 0;
    assisted = false;
    offTimer = 0;
    offCounted = false;
    nextSplit = 0;
    splitTimes = [];
    splitDelta = null;
    wrongWay = false;
    offCourse = false;
    lastDistance = Number.NaN;
    reversed = 0;
    forward = 0;
  };

  const splitResult = (index: number, time: number): SplitResult => {
    const reference = best?.splits[index];
    return { name: splits[index]!.name, time, delta: reference === undefined ? null : time - reference };
  };

  const finishLap = (time: number): LapSummary => {
    const distance = progress.covered;
    const full = distance >= route.length * FULL_LAP_SHARE;
    let bestInfo: LapSummary['best'] = null;
    let unrecorded: LapSummary['unrecorded'] = null;
    const results = splitTimes.map((t, i) => splitResult(i, t));
    if (mode === 'trial') {
      const previous = best?.time ?? null;
      if (assisted) {
        unrecorded = 'autopilot';
        bestInfo = previous === null ? null : { time: previous, previous, isNew: false };
      } else if (full && (previous === null || time < previous)) {
        best = { time, splits: [...splitTimes], setAt: now() };
        saveBestLap(store, bestKey, best);
        bestInfo = { time, previous, isNew: true };
      } else if (previous !== null) {
        bestInfo = { time: previous, previous, isNew: false };
      }
    }
    return {
      mode,
      lap,
      routeName: route.name,
      time,
      distance,
      full,
      averageMps: time > 0 ? distance / time : 0,
      topSpeedMps: topSpeed,
      offRoad,
      resets,
      impacts,
      assisted,
      rating: rateLap(offRoad, resets, impacts),
      splits: results,
      best: bestInfo,
      unrecorded,
    };
  };

  return {
    route,
    splits,
    get mode() {
      return mode;
    },
    get phase() {
      return phase;
    },
    get lap() {
      return lap;
    },
    get lapTime() {
      return clock;
    },
    get offset() {
      return Math.max(0, Math.min(route.length, progress.offset));
    },
    get countdown() {
      return phase === 'countdown' ? Math.max(0, countdown) : 0;
    },
    get holdCar() {
      return phase === 'countdown';
    },
    get best() {
      return best;
    },
    get splitDelta() {
      return splitDelta;
    },
    get lastSummary() {
      return lastSummary;
    },

    startTour(routeDistance: number): void {
      mode = 'tour';
      phase = 'running';
      lap = 1;
      clock = 0;
      countdown = 0;
      resetLapStats();
      progress.begin(routeDistance);
    },

    startTrial(): void {
      mode = 'trial';
      phase = 'countdown';
      lap = 1;
      clock = 0;
      countdown = countdownSeconds;
      resetLapStats();
      progress.begin(route.gridDistance);
      emit({ type: 'countdown', seconds: Math.ceil(countdownSeconds) });
    },

    stop(): void {
      phase = 'idle';
      clock = 0;
      countdown = 0;
    },

    update(frame: GameFrame): void {
      const dt = Number.isFinite(frame.dt) && frame.dt > 0 ? frame.dt : 0;

      if (phase === 'countdown') {
        const before = Math.ceil(countdown);
        countdown -= dt;
        if (countdown <= 0) {
          countdown = 0;
          phase = 'running';
          clock = 0;
          emit({ type: 'go' });
        } else if (Math.ceil(countdown) < before) {
          emit({ type: 'countdown', seconds: Math.ceil(countdown) });
        }
        return;
      }
      if (phase !== 'running') return;

      const startOfFrame = clock;
      clock += dt;
      const speed = Math.abs(frame.speedMps);
      if (Number.isFinite(speed) && speed > topSpeed) topSpeed = speed;
      if (frame.autopilot) assisted = true;

      // moments off the paved road: one per excursion, and only once it has lasted
      const beyond = Math.abs(frame.lateral) - frame.halfWidth;
      if (Number.isFinite(beyond) && beyond > OFF_ROAD_MARGIN) {
        offTimer += dt;
        if (!offCounted && offTimer >= OFF_ROAD_SECONDS) {
          offCounted = true;
          offRoad += 1;
        }
      } else if (!(beyond > -OFF_ROAD_MARGIN)) {
        offTimer = 0;
        offCounted = false;
      }

      // driving against the route: metres the car itself has moved backwards along it in one go
      const moved = Number.isFinite(lastDistance) ? arc(lastDistance, frame.routeDistance, route.length) : 0;
      lastDistance = frame.routeDistance;
      if (Math.abs(moved) > TELEPORT_DISTANCE) {
        reversed = 0;
        forward = 0;
      } else if (moved < 0) {
        reversed -= moved;
        forward = 0;
        if (reversed > WRONG_WAY_DISTANCE && !wrongWay) {
          wrongWay = true;
          emit({ type: 'wrongWay' });
        }
      } else if (moved > 0) {
        forward += moved;
        if (forward > WRONG_WAY_RELEASE) {
          reversed = 0;
          wrongWay = false;
        }
      }

      const step = progress.update(frame.routeDistance);
      if (step.advanced > 0) {
        offCourse = false;
      } else if (step.ahead > 0 && !offCourse) {
        offCourse = true;
        emit({ type: 'offCourse' });
      }
      if (!(step.advanced > 0)) return;

      // where in this frame's advance a point of the lap was passed, as a time on the clock
      const timeAt = (offset: number): number => startOfFrame + dt * Math.min(1, Math.max(0, (offset - step.from) / step.advanced));

      // Split times belong to the time trial, which always starts on the grid: the pointer only
      // moves through the split points, in order, so none can be missed.
      while (mode === 'trial' && nextSplit < splits.length && step.to >= splits[nextSplit]!.offset) {
        const index = nextSplit;
        nextSplit += 1;
        const time = timeAt(splits[index]!.offset);
        splitTimes.push(time);
        const result = splitResult(index, time);
        splitDelta = result.delta;
        emit({ type: 'split', index, split: result });
      }

      if (!step.finished) return;
      const lapTime = timeAt(route.length);
      const summary = finishLap(lapTime);
      lastSummary = summary;
      if (mode === 'trial') {
        phase = 'finished';
        clock = lapTime;
      } else {
        lap += 1;
        clock = Math.max(0, clock - lapTime);
        resetLapStats();
        progress.nextLap();
      }
      emit({ type: 'lap', summary });
    },

    noteReset(): void {
      if (phase === 'running') resets += 1;
      lastDistance = Number.NaN;
    },

    noteImpact(): void {
      if (phase === 'running') impacts += 1;
    },

    resetTarget(closestDistance: number): number {
      return phase === 'idle' ? closestDistance : progress.resetTarget(closestDistance);
    },

    onEvent(cb: (event: GameEvent) => void): () => void {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
  };
}
