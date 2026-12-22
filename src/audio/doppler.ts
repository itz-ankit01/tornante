/**
 * Propagation delay for the roadside camera, and with it the Doppler shift.
 *
 * Sound from a car `d` metres away arrives `d / c` seconds late. Run the car's sound through a
 * delay line set to that, and as the car closes the delay shrinks, so everything the line carries
 * is heard raised in pitch; as it leaves, lowered. The pitch shift is the *slope* of the delay, so
 * the delay has to move as smoothly as the car does. A value that is stepped once per frame (or
 * chased with a one-pole) has a slope that ripples at the frame rate, and that is heard as a
 * flutter of the engine note. So:
 *
 *  - each frame's delay is scheduled a little ahead on the audio clock as the next point of a
 *    straight-line path: between two frames the delay moves at exactly the speed the car closed
 *    at, whatever the frame rate;
 *  - the path then passes a gentle low-pass (in the graph), which rounds its corners;
 *  - frame times come from a clock that is steadier than the audio context's own (see
 *    `FrameClock`), because an error in *when* a distance was true is an error in the slope;
 *  - a camera cut cannot be a slope at all, so there are two delay lines: the new distance is set
 *    on the idle one and the two are crossfaded.
 *
 * This file is the logic only (no Web Audio): it tells two `DelayLinePort`s what to schedule.
 */

/** One delay line as the tracker sees it: a base that jumps, an offset that glides, a level that fades. */
export interface DelayLinePort {
  /** set the base delay at once, at `when` */
  setBase(seconds: number, when: number): void;
  /** continue the offset's straight-line path to `seconds` at `when` */
  rampOffset(seconds: number, when: number): void;
  /** pin the offset to `seconds` at `when` (the start of a path, or its return to zero) */
  holdOffset(seconds: number, when: number): void;
  /** fade the line's output towards `level` (0 or 1) from `when`, over about `fadeS` */
  fade(level: number, when: number, fadeS: number): void;
}

export interface DelayTrackerOptions {
  /** each frame's delay is scheduled this far ahead on the audio clock, seconds */
  leadS: number;
  /** length of the crossfade between the two lines at a cut, seconds */
  cutFadeS: number;
}

/** offsets closer than this to the last scheduled one are the same delay (a tenth of a sample at 96 kHz) */
const SAME_DELAY_S = 1e-6;

export class DelayTracker {
  private readonly lines: readonly [DelayLinePort, DelayLinePort];
  private readonly leadS: number;
  private readonly cutFadeS: number;
  // numeric state in a typed array: these change every frame, and fields of a plain object would box
  private readonly s = new Float64Array(6);
  private active = 0;
  private held = true;
  private started = false;

  constructor(lines: readonly [DelayLinePort, DelayLinePort], options: DelayTrackerOptions) {
    this.lines = lines;
    this.leadS = options.leadS;
    this.cutFadeS = options.cutFadeS;
  }

  /** index (0 or 1) of the line that is sounding */
  get activeLine(): number {
    return this.active;
  }

  /** the delay the sounding line is heading for, seconds */
  get target(): number {
    return this.s[BASE]! + this.s[OFFSET]!;
  }

  /**
   * One frame. `time` is the audio-clock time the frame belongs to, `delayS` the propagation
   * delay wanted now, and `cut` says the listener has jumped (camera cut) so the delay must jump
   * too. Allocation-free.
   */
  update(time: number, delayS: number, cut: boolean): void {
    const s = this.s;
    if (!(delayS >= 0) || !(time >= 0)) return;
    if (!this.started) {
      // the first line starts where the first frame is, with nothing to fade from
      this.started = true;
      this.lines[0].setBase(delayS, time);
      s[BASE] = delayS;
      s[OFFSET] = 0;
      s[VERTEX_TIME] = time;
      s[FRAME_TIME] = time;
      this.held = true;
      return;
    }
    if (cut) {
      const from = this.lines[this.active]!;
      this.active = 1 - this.active;
      const to = this.lines[this.active]!;
      // the idle line's offset has been back at zero since it was last faded out
      to.setBase(delayS, time);
      to.fade(1, time, this.cutFadeS);
      from.fade(0, time, this.cutFadeS);
      // once it is silent, bring the old line's offset home, ready for the next cut
      from.holdOffset(0, Math.max(time + this.leadS, s[VERTEX_TIME]!) + this.cutFadeS * 2);
      s[BASE] = delayS;
      s[OFFSET] = 0;
      s[VERTEX_TIME] = time;
      s[FRAME_TIME] = time;
      this.held = true;
      return;
    }
    const line = this.lines[this.active]!;
    const offset = delayS - s[BASE]!;
    const when = time + this.leadS;
    const change = offset - s[OFFSET]!;
    if (change < SAME_DELAY_S && change > -SAME_DELAY_S) {
      // nothing moved: the path simply rests at its last point
      this.held = true;
      s[FRAME_TIME] = time;
      return;
    }
    // points must go forward in time (a frame that arrives out of order is dropped)
    if (when <= s[VERTEX_TIME]!) return;
    if (this.held) {
      // the path rested: it starts moving one frame ago, not at its last point long ago
      let frame = time - s[FRAME_TIME]!;
      if (!(frame > 0.002)) frame = 0.002;
      else if (frame > 0.05) frame = 0.05;
      const restart = when - frame;
      if (restart > s[VERTEX_TIME]!) line.holdOffset(s[OFFSET]!, restart);
      this.held = false;
    }
    line.rampOffset(offset, when);
    s[OFFSET] = offset;
    s[VERTEX_TIME] = when;
    s[FRAME_TIME] = time;
  }
}

const BASE = 0;
const OFFSET = 1;
const VERTEX_TIME = 2;
const FRAME_TIME = 3;

/**
 * A steady frame clock on the audio timeline.
 *
 * `AudioContext.currentTime` advances in steps of a render quantum or more (often 10 ms at a
 * time), so two frames 16.7 ms apart can read 10.7 or 21.3 ms apart. The page's own clock
 * (`performance.now()`) has no such steps. This keeps a slowly adapting estimate of the offset
 * between the two and returns the page clock shifted onto the audio timeline: frame times that
 * are as regular as the frames themselves.
 */
export class FrameClock {
  private readonly smoothingS: number;
  private readonly resyncS: number;
  private offset = 0;
  private last = 0;
  private valid = false;

  constructor(smoothingS: number, resyncS: number) {
    this.smoothingS = smoothingS;
    this.resyncS = resyncS;
  }

  /**
   * @param audioTime the context's currentTime, seconds
   * @param pageTime the page clock at the same moment, seconds
   * @returns this frame's time on the audio timeline
   */
  frameTime(audioTime: number, pageTime: number): number {
    const raw = audioTime - pageTime;
    const error = raw - this.offset;
    if (!this.valid || error > this.resyncS || error < -this.resyncS || !(pageTime >= this.last)) {
      // first frame, or the two clocks came apart (a suspended context, a sleeping tab)
      this.offset = raw;
      this.valid = true;
    } else {
      const dt = pageTime - this.last;
      this.offset += error * (dt >= this.smoothingS ? 1 : dt / this.smoothingS);
    }
    this.last = pageTime;
    return pageTime + this.offset;
  }

  reset(): void {
    this.valid = false;
  }
}
