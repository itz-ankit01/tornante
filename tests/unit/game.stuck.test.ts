import { describe, expect, it } from 'vitest';
import { createStuckDetector, DEFAULT_STUCK, type StuckSample } from '../../src/game';

const DT = 1 / 60;
const ON_LANE: StuckSample = { dt: DT, engaged: true, speedMps: 0, laneError: 0.1, headingError: 0.02 };
const OFF_LANE: StuckSample = { dt: DT, engaged: true, speedMps: 0.1, laneError: 2.4, headingError: 0.1 };

/** feeds `seconds` of the same sample; returns the time at which the detector fired, or null */
function feed(detector: ReturnType<typeof createStuckDetector>, sample: StuckSample, seconds: number): number | null {
  const frames = Math.round(seconds / DT);
  for (let i = 1; i <= frames; i++) if (detector.update(sample)) return i * DT;
  return null;
}

describe('stuck detector', () => {
  it('fires after a few seconds standing still off the lane', () => {
    const detector = createStuckDetector();
    const at = feed(detector, OFF_LANE, 10);
    expect(at).not.toBeNull();
    expect(at!).toBeCloseTo(DEFAULT_STUCK.offLaneSeconds, 1);
  });

  it('fires when the car points across the road, even on its lane', () => {
    const detector = createStuckDetector();
    expect(feed(detector, { ...ON_LANE, headingError: -1.2 }, 10)).toBeCloseTo(DEFAULT_STUCK.offLaneSeconds, 1);
  });

  it('waits longer for a car standing on its lane', () => {
    const detector = createStuckDetector();
    expect(feed(detector, ON_LANE, DEFAULT_STUCK.anywhereSeconds - 0.5)).toBeNull();
    expect(feed(detector, ON_LANE, 1)).not.toBeNull();
  });

  it('never fires while the car moves, the autopilot is off or the car is held', () => {
    const detector = createStuckDetector();
    expect(feed(detector, { ...OFF_LANE, speedMps: 3 }, 30)).toBeNull();
    expect(feed(detector, { ...OFF_LANE, speedMps: -2 }, 30)).toBeNull();
    expect(feed(detector, { ...OFF_LANE, engaged: false }, 30)).toBeNull();
    expect(feed(detector, { ...OFF_LANE, held: true }, 30)).toBeNull();
  });

  it('starts over when the car gets going again', () => {
    const detector = createStuckDetector();
    expect(feed(detector, OFF_LANE, 3)).toBeNull();
    expect(feed(detector, { ...OFF_LANE, speedMps: 4 }, 0.1)).toBeNull();
    expect(feed(detector, OFF_LANE, 3.5)).toBeNull();
    expect(feed(detector, OFF_LANE, 1)).not.toBeNull();
  });

  it('fires at once when the autopilot itself says it is stuck', () => {
    const detector = createStuckDetector();
    expect(detector.update({ ...ON_LANE, speedMps: 5, reported: true })).toBe(true);
    // and not again on the next frame without a new report
    expect(detector.update({ ...ON_LANE, speedMps: 5 })).toBe(false);
  });

  it('announces the seconds that are left once few remain', () => {
    const detector = createStuckDetector();
    feed(detector, OFF_LANE, 0.5);
    expect(detector.pending).toBeNull();
    feed(detector, OFF_LANE, 1);
    expect(detector.pending).not.toBeNull();
    expect(detector.pending!).toBeCloseTo(DEFAULT_STUCK.offLaneSeconds - 1.5, 1);
    feed(detector, { ...OFF_LANE, speedMps: 5 }, 0.1);
    expect(detector.pending).toBeNull();
  });

  it('does not count time that is not a number', () => {
    const detector = createStuckDetector();
    for (let i = 0; i < 2000; i++) expect(detector.update({ ...OFF_LANE, dt: Number.NaN })).toBe(false);
  });

  it('takes its thresholds from the options', () => {
    const detector = createStuckDetector({ offLaneSeconds: 1, laneError: 0.05 });
    expect(feed(detector, ON_LANE, 5)).toBeCloseTo(1, 1);
  });
});
