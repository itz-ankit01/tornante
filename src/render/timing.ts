/**
 * Frame timing: fps and frame ms from requestAnimationFrame deltas, and GPU ms from
 * timestamp queries when the backend supports them. Pure apart from the injected timer.
 */
import { ema } from './math';

const FRAME_EMA_ALPHA = 0.08;
const GPU_EMA_ALPHA = 0.15;
/** deltas longer than this are pauses (tab switch, debugger), not frames */
const MAX_FRAME_DELTA_MS = 500;

/** Smoothed frame delta from successive timestamps (performance.now() or rAF time). */
export class FrameClock {
  private lastMs = Number.NaN;
  private smoothed = Number.NaN;
  private latest = Number.NaN;

  /** Records a frame boundary; returns the raw delta in ms (NaN for the first or after a pause). */
  tick(nowMs: number): number {
    const delta = nowMs - this.lastMs;
    this.lastMs = nowMs;
    if (!Number.isFinite(delta) || delta <= 0 || delta > MAX_FRAME_DELTA_MS) {
      this.latest = Number.NaN;
      return Number.NaN;
    }
    this.latest = delta;
    this.smoothed = ema(this.smoothed, delta, FRAME_EMA_ALPHA);
    return delta;
  }

  /** forget the previous timestamp, e.g. after the loop was paused */
  resetTimestamp(): void {
    this.lastMs = Number.NaN;
  }

  /** latest raw delta (NaN until two frames were seen) */
  get lastFrameMs(): number {
    return this.latest;
  }

  /** smoothed frame time in ms (0 until measured) */
  get frameMs(): number {
    return Number.isNaN(this.smoothed) ? 0 : this.smoothed;
  }

  get fps(): number {
    return this.frameMs > 0 ? 1000 / this.frameMs : 0;
  }
}

/** The subset of three r188's GPUTimer the sampler needs. */
export interface GpuTimerLike {
  begin(): void;
  end(): Promise<{ delta: number } | null>;
}

/**
 * Wraps a GPU timer: one measurement per frame, a bounded number of readbacks in flight,
 * smoothed result. `ms` stays null until the first result (and forever without support).
 */
export class GpuTimeSampler {
  private inFlight = 0;
  private active = false;
  private smoothed = Number.NaN;
  private latest = Number.NaN;
  private failed = false;

  constructor(
    private readonly timer: GpuTimerLike | null,
    private readonly maxInFlight = 3,
  ) {}

  get supported(): boolean {
    return this.timer !== null && !this.failed;
  }

  /** smoothed GPU ms, or null when unsupported / not measured yet */
  get ms(): number | null {
    return Number.isNaN(this.smoothed) ? null : this.smoothed;
  }

  /** most recent raw GPU ms, or null */
  get lastMs(): number | null {
    return Number.isNaN(this.latest) ? null : this.latest;
  }

  begin(): void {
    if (this.timer === null || this.failed || this.active || this.inFlight >= this.maxInFlight) return;
    try {
      this.timer.begin();
      this.active = true;
    } catch {
      this.failed = true;
    }
  }

  end(): void {
    if (this.timer === null || !this.active) return;
    this.active = false;
    this.inFlight++;
    let pending: Promise<{ delta: number } | null>;
    try {
      pending = this.timer.end();
    } catch {
      this.inFlight--;
      this.failed = true;
      return;
    }
    pending.then(
      (result) => {
        this.inFlight--;
        if (result !== null && Number.isFinite(result.delta) && result.delta > 0 && result.delta < 1000) {
          this.latest = result.delta;
          this.smoothed = ema(this.smoothed, result.delta, GPU_EMA_ALPHA);
        }
      },
      () => {
        this.inFlight--;
      },
    );
  }
}
