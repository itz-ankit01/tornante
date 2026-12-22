/**
 * Types of the game modes. Shared game contracts come from `src/app/types.ts`.
 */

/** `tour`: drive the loop from place to place. `trial`: one timed lap from a standing start. */
export type GameMode = 'tour' | 'trial';

/**
 * - `idle`: nothing is being timed (the title screen)
 * - `countdown`: time trial, the car is held on the grid
 * - `running`: a lap is under way
 * - `finished`: time trial, the lap is over and its result stands
 */
export type GamePhase = 'idle' | 'countdown' | 'running' | 'finished';

/** How clean a lap was: nothing happened, a little, or a lot. */
export type LapRating = 'clean' | 'tidy' | 'rough';

export interface SplitResult {
  readonly name: string;
  /** seconds from the start of the lap */
  readonly time: number;
  /** against the best lap's time at the same point; null when there is no best lap to compare with */
  readonly delta: number | null;
}

export interface LapSummary {
  readonly mode: GameMode;
  /** 1-based */
  readonly lap: number;
  readonly routeName: string;
  /** seconds */
  readonly time: number;
  /** metres of route covered on this lap */
  readonly distance: number;
  /** false when the lap was joined part of the way round (it began away from the line) */
  readonly full: boolean;
  /** route metres over lap seconds, m/s */
  readonly averageMps: number;
  readonly topSpeedMps: number;
  /** times the car left the paved road */
  readonly offRoad: number;
  /** times the car was put back on the road (R, or by itself after a crash) */
  readonly resets: number;
  /** times the body hit something */
  readonly impacts: number;
  /** the autopilot drove some of it */
  readonly assisted: boolean;
  readonly rating: LapRating;
  readonly splits: readonly SplitResult[];
  /** time trial only: the best lap after this one, the one before it, and whether this lap set it */
  readonly best: { readonly time: number; readonly previous: number | null; readonly isNew: boolean } | null;
  /** time trial only: why this lap could not count as a best lap, else null */
  readonly unrecorded: 'autopilot' | null;
}

export type GameEvent =
  /** time trial: a second of the countdown begins (3, 2, 1) */
  | { readonly type: 'countdown'; readonly seconds: number }
  /** time trial: the clock starts and the car is released */
  | { readonly type: 'go' }
  /** time trial: a split point was passed */
  | { readonly type: 'split'; readonly index: number; readonly split: SplitResult }
  /** the pointer came round to the line */
  | { readonly type: 'lap'; readonly summary: LapSummary }
  /** the car is driving against the route (once per excursion) */
  | { readonly type: 'wrongWay' }
  /** the car is ahead of where it left the route (a short cut or a jump): that stretch does not count */
  | { readonly type: 'offCourse' };

/** What the modes need to know each frame. */
export interface GameFrame {
  /** simulated seconds since the last frame (0 while the game is held) */
  readonly dt: number;
  /** RoadPath distance of the car */
  readonly routeDistance: number;
  /** signed metres from the centre line */
  readonly lateral: number;
  /** half the paved width at the car, metres */
  readonly halfWidth: number;
  /** signed speed along the car's forward axis, m/s */
  readonly speedMps: number;
  readonly autopilot: boolean;
}

/** Minimal Storage surface (localStorage in the browser, a fake in tests). */
export interface GameStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}
