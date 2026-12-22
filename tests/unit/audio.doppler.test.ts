import { describe, expect, it, vi } from 'vitest';
import { DOPPLER, SPEED_OF_SOUND } from '../../src/audio/config';
import { type DelayLinePort, DelayTracker, FrameClock } from '../../src/audio/doppler';
import { propagationDelayS } from '../../src/audio/mapping';
import { Prng } from '../../src/audio/prng';
import { sidebands } from '../../src/audio/tools/sidebands';

vi.setConfig({ testTimeout: 120_000 });

type Call = { line: number; kind: 'base' | 'ramp' | 'hold' | 'fade'; value: number; when: number; fadeS?: number };

/** two delay lines that only write down what they are asked to do */
function recorder(): { calls: Call[]; ports: [DelayLinePort, DelayLinePort] } {
  const calls: Call[] = [];
  const port = (line: number): DelayLinePort => ({
    setBase: (value, when) => void calls.push({ line, kind: 'base', value, when }),
    rampOffset: (value, when) => void calls.push({ line, kind: 'ramp', value, when }),
    holdOffset: (value, when) => void calls.push({ line, kind: 'hold', value, when }),
    fade: (value, when, fadeS) => void calls.push({ line, kind: 'fade', value, when, fadeS }),
  });
  return { calls, ports: [port(0), port(1)] };
}

const OPTIONS = { leadS: DOPPLER.leadS, cutFadeS: DOPPLER.cutFadeS };

describe('propagation delay tracker', () => {
  it('starts where the first frame is and then draws one straight line per frame', () => {
    const { calls, ports } = recorder();
    const tracker = new DelayTracker(ports, OPTIONS);
    tracker.update(1, 0.3, false);
    expect(calls).toEqual([{ line: 0, kind: 'base', value: 0.3, when: 1 }]);
    expect(tracker.activeLine).toBe(0);
    expect(tracker.target).toBeCloseTo(0.3, 12);
    // the car closes: every frame adds a point a little ahead on the audio clock
    for (let k = 1; k <= 5; k++) tracker.update(1 + k / 60, 0.3 - 0.002 * k, false);
    const ramps = calls.filter((c) => c.kind === 'ramp');
    expect(ramps.length).toBe(5);
    for (let k = 0; k < 5; k++) {
      expect(ramps[k]!.line).toBe(0);
      expect(ramps[k]!.when).toBeCloseTo(1 + (k + 1) / 60 + DOPPLER.leadS, 9);
      // the offset is relative to the base, which never moves while the line sounds
      expect(ramps[k]!.value).toBeCloseTo(-0.002 * (k + 1), 9);
    }
    // the first ramp is preceded by a hold one frame earlier, so the line starts moving then and not at time zero
    const hold = calls.find((c) => c.kind === 'hold')!;
    expect(hold.value).toBe(0);
    expect(hold.when).toBeCloseTo(ramps[0]!.when - 1 / 60, 9);
    expect(calls.filter((c) => c.kind === 'base').length).toBe(1);
    expect(tracker.target).toBeCloseTo(0.29, 9);
  });

  it('asks for nothing while the delay does not change, and restarts cleanly after a rest', () => {
    const { calls, ports } = recorder();
    const tracker = new DelayTracker(ports, OPTIONS);
    tracker.update(0, 0, false);
    for (let k = 1; k <= 600; k++) tracker.update(k / 60, 0, false);
    // ten seconds of a camera that travels with the car: not one call beyond the first
    expect(calls.length).toBe(1);
    // then the delay starts to move
    tracker.update(10.02, 0.001, false);
    tracker.update(10.04, 0.002, false);
    expect(calls.slice(1).map((c) => c.kind)).toEqual(['hold', 'ramp', 'ramp']);
    // the path is pinned one frame before its first new point, not left hanging ten seconds back
    expect(calls[1]!.when).toBeGreaterThan(10);
    expect(calls[1]!.when).toBeLessThan(calls[2]!.when);
    expect(calls[2]!.when - calls[1]!.when).toBeLessThanOrEqual(0.05);
  });

  it('jumps by switching to the other line and crossfading, never by sliding', () => {
    const { calls, ports } = recorder();
    const tracker = new DelayTracker(ports, OPTIONS);
    tracker.update(0, 0.2, false);
    tracker.update(0.016, 0.199, false);
    calls.length = 0;
    // a camera cut: the car is suddenly 150 m further away
    tracker.update(0.033, 0.64, true);
    expect(tracker.activeLine).toBe(1);
    expect(tracker.target).toBeCloseTo(0.64, 12);
    const base = calls.find((c) => c.kind === 'base')!;
    expect(base).toMatchObject({ line: 1, value: 0.64, when: 0.033 });
    const fades = calls.filter((c) => c.kind === 'fade');
    expect(fades).toEqual([
      { line: 1, kind: 'fade', value: 1, when: 0.033, fadeS: DOPPLER.cutFadeS },
      { line: 0, kind: 'fade', value: 0, when: 0.033, fadeS: DOPPLER.cutFadeS },
    ]);
    // the old line's offset goes home once it is silent, ready for the next cut
    const home = calls.find((c) => c.kind === 'hold')!;
    expect(home.line).toBe(0);
    expect(home.value).toBe(0);
    expect(home.when).toBeGreaterThan(0.033 + DOPPLER.cutFadeS);
    // nothing was ramped: a cut has no slope, so it has no pitch
    expect(calls.some((c) => c.kind === 'ramp')).toBe(false);
    // the new line then follows the car from its new base
    tracker.update(0.05, 0.639, false);
    const ramp = calls.filter((c) => c.kind === 'ramp').pop()!;
    expect(ramp.line).toBe(1);
    expect(ramp.value).toBeCloseTo(-0.001, 9);
    // and the next cut goes back to the first line
    tracker.update(1, 0.1, true);
    expect(tracker.activeLine).toBe(0);
  });

  it('ignores garbage and frames that arrive out of order', () => {
    const { calls, ports } = recorder();
    const tracker = new DelayTracker(ports, OPTIONS);
    tracker.update(1, 0.2, false);
    tracker.update(1.016, 0.199, false);
    const count = calls.length;
    tracker.update(Number.NaN, 0.19, false);
    tracker.update(1.03, Number.NaN, false);
    tracker.update(1.03, -1, false);
    tracker.update(0.5, 0.18, false); // the clock went backwards
    expect(calls.length).toBe(count);
    tracker.update(1.033, 0.198, false);
    expect(calls.length).toBe(count + 1);
    for (const c of calls) {
      expect(Number.isFinite(c.value)).toBe(true);
      expect(Number.isFinite(c.when)).toBe(true);
    }
  });
});

describe('frame clock', () => {
  it('turns an audio clock that moves in coarse steps into frame times as even as the frames', () => {
    const clock = new FrameClock(DOPPLER.clockSmoothingS, DOPPLER.clockResyncS);
    const quantum = 512 / 48000; // 10.7 ms: what a browser's currentTime often advances by
    const offset = 3.21; // the audio clock started some time after the page
    let worstRaw = 0;
    let worstSmooth = 0;
    let previousRaw = 0;
    let previousSmooth = 0;
    for (let k = 0; k < 600; k++) {
      const page = 100 + k / 60;
      const audio = Math.floor((page - offset) / quantum) * quantum;
      const smooth = clock.frameTime(audio, page);
      if (k > 300) {
        worstRaw = Math.max(worstRaw, Math.abs(audio - previousRaw - 1 / 60));
        worstSmooth = Math.max(worstSmooth, Math.abs(smooth - previousSmooth - 1 / 60));
      }
      // it stays on the audio timeline: within one step of the audio clock's own reading
      expect(Math.abs(smooth - audio)).toBeLessThan(quantum + 1e-9);
      previousRaw = audio;
      previousSmooth = smooth;
    }
    // the raw readings are 10.7 or 21.3 ms apart; the smoothed ones 16.7 ms to within a few microseconds
    expect(worstRaw).toBeGreaterThan(0.004);
    expect(worstSmooth).toBeLessThan(0.0001);
  });

  it('re-aligns at once when the two clocks come apart, and after reset()', () => {
    const clock = new FrameClock(1.2, 0.12);
    expect(clock.frameTime(5, 100)).toBe(5);
    expect(clock.frameTime(5.016, 100.016)).toBeCloseTo(5.016, 9);
    // the context was suspended for two seconds: the audio clock stood still
    expect(clock.frameTime(5.02, 102.02)).toBeCloseTo(5.02, 9);
    // the page clock jumping backwards (it should not, but) is a re-alignment too
    expect(clock.frameTime(5.04, 50)).toBeCloseTo(5.04, 9);
    clock.reset();
    expect(clock.frameTime(9, 60)).toBe(9);
    // slow drift between the two is followed, not jumped to
    const drifting = new FrameClock(1, 0.12);
    drifting.frameTime(0, 0);
    const t = drifting.frameTime(0.016 + 0.01, 0.016);
    expect(t).toBeGreaterThan(0.016);
    expect(t).toBeLessThan(0.016 + 0.001);
  });
});

// -------------------------------------------------------------------------------------------------
// The whole path, simulated: frames -> tracker -> parameter timeline -> low-pass -> delay of a tone
// -------------------------------------------------------------------------------------------------

const FS = 48000;

/** an AudioParam timeline holding only what the tracker schedules: values pinned and straight lines */
class Timeline {
  private readonly points: { t: number; v: number; ramp: boolean }[] = [{ t: -1, v: 0, ramp: false }];
  private at = 0;

  hold(v: number, t: number): void {
    this.points.push({ t, v, ramp: false });
  }

  ramp(v: number, t: number): void {
    this.points.push({ t, v, ramp: true });
  }

  /** value at time `t`; must be called with rising `t` */
  value(t: number): number {
    const p = this.points;
    while (this.at + 1 < p.length && p[this.at + 1]!.t <= t) this.at++;
    const a = p[this.at]!;
    const b = p[this.at + 1];
    if (b && b.ramp && b.t > a.t) return a.v + ((b.v - a.v) * (t - a.t)) / (b.t - a.t);
    return a.v;
  }
}

/** Web Audio's low-pass biquad (its Q is in decibels) */
function lowpass(hz: number, qDb: number): (x: number) => number {
  const w0 = (2 * Math.PI * hz) / FS;
  const alpha = Math.sin(w0) / (2 * Math.pow(10, qDb / 20));
  const cos = Math.cos(w0);
  const a0 = 1 + alpha;
  const b0 = (1 - cos) / 2 / a0;
  const b1 = (1 - cos) / a0;
  const a1 = (-2 * cos) / a0;
  const a2 = (1 - alpha) / a0;
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  return (x: number): number => {
    const y = b0 * x + b1 * x1 + b0 * x2 - a1 * y1 - a2 * y2;
    x2 = x1;
    x1 = x;
    y2 = y1;
    y1 = y;
    return y;
  };
}

const TONE_HZ = 800;
const SPEED = 46.5;
const SECONDS = 4;
/** the car drives straight at a camera 6 m beside the road and is still 60 m away at the end */
const distanceAt = (t: number): number => Math.hypot(6, 250 - SPEED * t);

interface Frames {
  /** frames a second */
  rate: number;
  /** each frame comes this much early or late at most, seconds */
  jitterS: number;
  /** the audio clock is read in steps of this size, seconds (0 = exact) */
  quantumS: number;
  /** move the page clock onto the audio timeline (what the game does for a context of its own) */
  frameClock: boolean;
  /**
   * An offline render has no clock of its own: a frame happens when the renderer stops for it, on
   * a render-quantum boundary, and the game state is taken at that same moment.
   */
  offline?: boolean;
}

/** An 800 Hz tone standing where the car is, heard through the tracked delay. */
function hearTone(frames: Frames): Float32Array {
  const timeline = new Timeline();
  let base = 0;
  const line: DelayLinePort = {
    setBase: (v) => {
      base = v;
    },
    rampOffset: (v, t) => timeline.ramp(v, t),
    holdOffset: (v, t) => timeline.hold(v, t),
    fade: () => {},
  };
  const idle: DelayLinePort = { setBase: () => {}, rampOffset: () => {}, holdOffset: () => {}, fade: () => {} };
  const tracker = new DelayTracker([line, idle], OPTIONS);
  const clock = new FrameClock(DOPPLER.clockSmoothingS, DOPPLER.clockResyncS);
  const prng = new Prng(31);
  const count = Math.floor(SECONDS * frames.rate);
  for (let k = 0; k < count; k++) {
    // when the frame really happens, what the audio clock says then, and what the game knows: the distance then
    let t = k / frames.rate + frames.jitterS * prng.bipolar();
    if (frames.offline && frames.quantumS > 0) t = Math.ceil(t / frames.quantumS - 1e-9) * frames.quantumS;
    const audio = frames.quantumS > 0 ? Math.floor(t / frames.quantumS + 1e-9) * frames.quantumS : t;
    const frameTime = frames.frameClock ? clock.frameTime(audio, t + 7) : audio;
    tracker.update(frameTime, propagationDelayS(distanceAt(t)), false);
  }
  const smooth = lowpass(DOPPLER.smoothingHz, DOPPLER.smoothingQDb);
  const n = Math.round(SECONDS * FS);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / FS;
    // a perfect delay line: the tone as it was `delay` seconds ago
    const delay = base + smooth(timeline.value(t));
    out[i] = 0.25 * Math.sin(2 * Math.PI * TONE_HZ * (t - delay));
  }
  return out;
}

/** the stretch where the car is 190 to 75 m away and closing steadily */
const steadyStretch = (x: Float32Array): Float32Array => x.subarray(Math.round(1.3 * FS), Math.round(3.75 * FS));
const EXPECTED_HZ = TONE_HZ * (1 + SPEED / SPEED_OF_SOUND);

describe('Doppler from the tracked delay', () => {
  it('raises the pitch by the closing speed over the speed of sound', () => {
    const reading = sidebands(steadyStretch(hearTone({ rate: 60, jitterS: 0, quantumS: 0, frameClock: false })), FS, EXPECTED_HZ, 60, 30);
    // (the car is not driving exactly at the camera, so the closing speed is a shade under its road speed)
    expect(reading.carrierHz).toBeGreaterThan(EXPECTED_HZ - 1.5);
    expect(reading.carrierHz).toBeLessThanOrEqual(EXPECTED_HZ + 0.5);
  });

  it('leaves no flutter at the frame rate: sidebands stay below -40 dB at 60 frames a second', () => {
    // the test the old design fails (see the last case): evenly spaced frames, as in an offline render
    for (const rate of [30, 60, 120]) {
      const reading = sidebands(steadyStretch(hearTone({ rate, jitterS: 0, quantumS: 128 / FS, frameClock: false, offline: true })), FS, EXPECTED_HZ, rate, 30);
      expect(reading.sidebandDb).toBeLessThan(rate === 30 ? -40 : -55);
      expect(reading.wobbleHz).toBeLessThan(1);
    }
  });

  it('stays clean on a live context: uneven frames and an audio clock that moves in 10.7 ms steps', () => {
    const live = sidebands(steadyStretch(hearTone({ rate: 60, jitterS: 0.0012, quantumS: 512 / FS, frameClock: true })), FS, EXPECTED_HZ, 60, 30);
    expect(live.sidebandDb).toBeLessThan(-40);
    expect(live.wobbleHz).toBeLessThan(1);
    // without the frame clock the same frames are timed by the coarse audio clock alone: the delay
    // is right on average and wrong by up to 10 ms from frame to frame, which is heard as a rough pitch
    const coarse = sidebands(steadyStretch(hearTone({ rate: 60, jitterS: 0.0012, quantumS: 512 / FS, frameClock: false })), FS, EXPECTED_HZ, 60, 30);
    expect(coarse.wobbleHz).toBeGreaterThan(2 * live.wobbleHz);
  });

  it('tolerates a game whose frames vary by several milliseconds', () => {
    // update() is called at a different point in every frame: the distance it brings is right, its timing is 3 ms out either way
    const rough = sidebands(steadyStretch(hearTone({ rate: 60, jitterS: 0.003, quantumS: 512 / FS, frameClock: true })), FS, EXPECTED_HZ, 60, 30);
    expect(rough.sidebandDb).toBeLessThan(-40);
    expect(rough.wobbleHz).toBeLessThan(2.5);
  });

  it('would catch the old design: a delay stepped once a frame and chased with a 50 ms one-pole', () => {
    const n = Math.round(SECONDS * FS);
    const out = new Float32Array(n);
    let target = propagationDelayS(distanceAt(0));
    let delay = target;
    const k = 1 - Math.exp(-1 / (0.05 * FS));
    for (let i = 0; i < n; i++) {
      const t = i / FS;
      if (i % (FS / 60) === 0) target = propagationDelayS(distanceAt(t));
      delay += k * (target - delay);
      out[i] = 0.25 * Math.sin(2 * Math.PI * TONE_HZ * (t - delay));
    }
    const reading = sidebands(steadyStretch(out), FS, EXPECTED_HZ, 60, 30);
    // the reviewer measured -9 to -14 dB on the real thing; the bare mechanism alone is far above -40
    expect(reading.sidebandDb).toBeGreaterThan(-30);
  });
});
