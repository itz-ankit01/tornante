/**
 * Notices an autopilot that is going nowhere, so the app can put the car back on the road.
 *
 * Stuck means: the autopilot is driving, the car is all but standing still, and has been for a
 * few seconds while off its lane (against a rail, on the verge, across the road), or for longer
 * wherever it is. An autopilot that says so itself counts at once.
 */

export interface StuckOptions {
  /** slower than this is standing still, m/s */
  readonly stillSpeed: number;
  /** seconds standing still off the lane before the car is put back */
  readonly offLaneSeconds: number;
  /** seconds standing still anywhere before the car is put back */
  readonly anywhereSeconds: number;
  /** further than this from the lane centre is off the lane, metres */
  readonly laneError: number;
  /** pointing further than this from the road's direction is off the lane, radians */
  readonly headingError: number;
  /** the wait is announced once no more than this many seconds of it are left */
  readonly announceWithin: number;
}

export const DEFAULT_STUCK: StuckOptions = Object.freeze({
  stillSpeed: 0.5,
  offLaneSeconds: 4,
  anywhereSeconds: 10,
  laneError: 1.2,
  headingError: 0.6,
  announceWithin: 3,
});

export interface StuckSample {
  /** seconds of simulated time since the last sample */
  readonly dt: number;
  readonly engaged: boolean;
  readonly speedMps: number;
  /** signed metres from the lane centre the autopilot aims for */
  readonly laneError: number;
  /** radians between the car's heading and the road's direction */
  readonly headingError: number;
  /** the autopilot itself reports that it is stuck */
  readonly reported?: boolean;
  /** the car is being held on purpose (countdown, menu): nothing counts */
  readonly held?: boolean;
}

export interface StuckDetector {
  /** True on the frame the car should be put back on the road (the timers start over). */
  update(sample: StuckSample): boolean;
  /** Seconds until that happens once it is worth announcing, else null. */
  readonly pending: number | null;
  reset(): void;
}

export function createStuckDetector(options: Partial<StuckOptions> = {}): StuckDetector {
  const o: StuckOptions = { ...DEFAULT_STUCK, ...options };
  let still = 0;
  let offLane = 0;
  let pending: number | null = null;
  const clear = (): void => {
    still = 0;
    offLane = 0;
    pending = null;
  };
  return {
    update(sample: StuckSample): boolean {
      if (!sample.engaged || sample.held === true) {
        clear();
        return false;
      }
      if (sample.reported === true) {
        clear();
        return true;
      }
      const dt = Number.isFinite(sample.dt) && sample.dt > 0 ? sample.dt : 0;
      if (!(Math.abs(sample.speedMps) < o.stillSpeed)) {
        clear();
        return false;
      }
      still += dt;
      const astray = Math.abs(sample.laneError) > o.laneError || Math.abs(sample.headingError) > o.headingError;
      offLane = astray ? offLane + dt : 0;
      if (offLane >= o.offLaneSeconds || still >= o.anywhereSeconds) {
        clear();
        return true;
      }
      const left = Math.min(astray ? o.offLaneSeconds - offLane : Number.POSITIVE_INFINITY, o.anywhereSeconds - still);
      pending = left <= o.announceWithin ? left : null;
      return false;
    },
    get pending() {
      return pending;
    },
    reset: clear,
  };
}
