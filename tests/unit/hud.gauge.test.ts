import { describe, expect, it } from 'vitest';
import {
  ARC_START_DEG,
  ARC_SWEEP_DEG,
  DIAL,
  REDLINE_START,
  REV_STEPS,
  arcLength,
  arcPath,
  hairpinPaths,
  inRedline,
  polar,
  revAngleDeg,
  revFraction,
  revStep,
  stepSweepDeg,
  tickMarks,
} from '../../src/hud/gauge-math';
import { ART_HEIGHT, ART_WIDTH, switchbackPath } from '../../src/hud/title-art';

/** Numbers of an SVG path string, in order. */
const numbers = (path: string): number[] => (path.match(/-?\d+(\.\d+)?/g) ?? []).map(Number);

describe('hud/gauge-math — rev arc geometry', () => {
  it('uses SVG angles: 0° is 3 o\'clock and angles grow clockwise (y down)', () => {
    const right = polar(100, 100, 50, 0);
    expect(right.x).toBeCloseTo(150, 9);
    expect(right.y).toBeCloseTo(100, 9);
    const down = polar(100, 100, 50, 90);
    expect(down.x).toBeCloseTo(100, 9);
    expect(down.y).toBeCloseTo(150, 9);
  });

  it('sweeps 270° from lower left over the top to lower right, open at the bottom', () => {
    expect(ARC_START_DEG).toBe(135);
    expect(ARC_SWEEP_DEG).toBe(270);
    const c = DIAL.centre, r = DIAL.radius;
    const start = polar(c, c, r, revAngleDeg(0));
    const mid = polar(c, c, r, revAngleDeg(0.5));
    const end = polar(c, c, r, revAngleDeg(1));
    // start and end mirror each other about the vertical axis, below the centre
    expect(start.x).toBeLessThan(c);
    expect(end.x).toBeGreaterThan(c);
    expect(start.x + end.x).toBeCloseTo(2 * c, 9);
    expect(start.y).toBeCloseTo(end.y, 9);
    expect(start.y).toBeGreaterThan(c);
    // half revs is straight up
    expect(mid.x).toBeCloseTo(c, 9);
    expect(mid.y).toBeCloseTo(c - r, 9);
  });

  it('clamps revs to the sweep', () => {
    expect(revFraction(-0.5)).toBe(0);
    expect(revFraction(1.4)).toBe(1);
    expect(revFraction(Number.NaN)).toBe(0);
    expect(revAngleDeg(-1)).toBe(135);
    expect(revAngleDeg(2)).toBe(405);
    expect(revAngleDeg(1 / 3)).toBeCloseTo(225, 9);
  });

  it('builds a clockwise arc path with the right flags', () => {
    const full = arcPath(124, 124, 104, ARC_START_DEG, ARC_START_DEG + ARC_SWEEP_DEG);
    expect(full).toMatch(/^M [\d.]+ [\d.]+ A 104 104 0 1 1 [\d.]+ [\d.]+$/);
    const n = numbers(full);
    const start = polar(124, 124, 104, 135);
    const end = polar(124, 124, 104, 405);
    expect(n[0]).toBeCloseTo(start.x, 1);
    expect(n[1]).toBeCloseTo(start.y, 1);
    expect(n[n.length - 2]).toBeCloseTo(end.x, 1);
    expect(n[n.length - 1]).toBeCloseTo(end.y, 1);
    // a short arc does not use the large-arc flag
    expect(arcPath(124, 124, 104, 367, 405)).toContain(' 0 0 1 ');
  });

  it('never emits a degenerate path', () => {
    expect(arcPath(0, 0, 10, 90, 90)).toBe('M 0 10 A 10 10 0 0 1 0 10');
    expect(arcPath(0, 0, 10, 0, 720)).not.toContain('NaN');
    expect(arcPath(0, 0, 10, 0, 0)).not.toContain('-0');
  });

  it('measures arcs', () => {
    expect(arcLength(100, 360)).toBeCloseTo(2 * Math.PI * 100, 9);
    expect(arcLength(DIAL.radius, ARC_SWEEP_DEG)).toBeCloseTo(1.5 * Math.PI * DIAL.radius, 9);
  });

  it('quantises the needle to quarter degrees', () => {
    expect(REV_STEPS).toBe(1080);
    expect(revStep(0)).toBe(0);
    expect(revStep(1)).toBe(1080);
    expect(revStep(0.5)).toBe(540);
    expect(stepSweepDeg(revStep(0.5))).toBe(135);
    expect(stepSweepDeg(1)).toBe(0.25);
    // revs that differ by less than a quarter degree land on the same step
    expect(revStep(0.50001)).toBe(revStep(0.5));
    expect(revStep(0.51)).not.toBe(revStep(0.5));
  });

  it('knows the redline zone', () => {
    expect(inRedline(REDLINE_START - 0.01)).toBe(false);
    expect(inRedline(REDLINE_START)).toBe(true);
    expect(inRedline(3)).toBe(true);
  });

  it('lays tick marks evenly, with majors at the divisions and red ticks in the redline', () => {
    const ticks = tickMarks(8, 1);
    expect(ticks).toHaveLength(17);
    expect(ticks.filter((tick) => tick.major)).toHaveLength(9);
    expect(ticks[0]!.t).toBe(0);
    expect(ticks[16]!.t).toBe(1);
    for (let i = 1; i < ticks.length; i++) expect(ticks[i]!.t - ticks[i - 1]!.t).toBeCloseTo(1 / 16, 12);
    for (const tick of ticks) {
      const inner = Math.hypot(tick.inner.x - DIAL.centre, tick.inner.y - DIAL.centre);
      const outer = Math.hypot(tick.outer.x - DIAL.centre, tick.outer.y - DIAL.centre);
      expect(inner).toBeCloseTo(DIAL.tickInner, 9);
      expect(outer).toBeCloseTo(tick.major ? DIAL.tickMajor : DIAL.tickMinor, 9);
      expect(inner).toBeGreaterThan(DIAL.radius); // ticks sit outside the track
      expect(outer).toBeLessThan(DIAL.size / 2); // and inside the dial
      expect(tick.redline).toBe(tick.t >= REDLINE_START - 1e-9);
    }
    expect(ticks.filter((tick) => tick.redline).length).toBeGreaterThan(0);
  });
});

describe('hud/gauge-math — wordmark hairpin', () => {
  const paths = hairpinPaths(680, 46, 5, 400);

  it('runs out, turns through a half circle and comes back', () => {
    const run = numbers(paths.outerRun);
    // M 0 top H bendX A r r 0 0 1 bendX bottom
    expect(run[0]).toBe(0);
    expect(run[1]).toBe(0.5);
    const bendX = run[2]!;
    const radius = run[3]!;
    expect(bendX).toBeCloseTo(paths.bendX, 2);
    expect(run[run.length - 2]).toBeCloseTo(bendX, 2);
    expect(run[run.length - 1]).toBeCloseTo(0.5 + 2 * radius, 2);
    // the bend stays inside the box
    expect(bendX + radius).toBeLessThanOrEqual(680);
    const back = numbers(paths.outerBack);
    expect(back[0]).toBeCloseTo(bendX, 2);
    expect(back[back.length - 1]).toBe(400);
    expect(paths.backEndX).toBe(400);
  });

  it('keeps the two lines parallel: concentric bends, a constant gap apart', () => {
    const outer = numbers(paths.outerRun);
    const inner = numbers(paths.innerRun);
    expect(inner[1]! - outer[1]!).toBe(5);
    expect(outer[3]! - inner[3]!).toBe(5); // radii differ by the gap
    expect(inner[2]).toBe(outer[2]); // same bend centre
    expect(outer[outer.length - 1]! - inner[inner.length - 1]!).toBe(5);
  });

  it('reports how much of each run is straight, for the loading bar', () => {
    const r = (46 - 1) / 2;
    expect(paths.outerStraight).toBeCloseTo(paths.bendX / (paths.bendX + Math.PI * r), 9);
    expect(paths.innerStraight).toBeGreaterThan(paths.outerStraight);
    expect(paths.outerStraight).toBeGreaterThan(0.85);
    expect(paths.innerStraight).toBeLessThan(1);
  });

  it('copes with tiny or odd boxes', () => {
    for (const [w, h] of [[0, 0], [10, 3], [2000.4, 33.7], [40, 400]] as const) {
      const p = hairpinPaths(w, h, 5, w * 0.6);
      expect(p.outerRun + p.innerRun + p.outerBack + p.innerBack).not.toMatch(/NaN|Infinity/);
      expect(p.backEndX).toBeLessThan(p.bendX);
      expect(p.backEndX).toBeGreaterThanOrEqual(0);
    }
  });
});

describe('hud/title-art — the loading road', () => {
  it('is one continuous path inside its box (give or take the off-canvas entry)', () => {
    const d = switchbackPath();
    expect(d.startsWith('M ')).toBe(true);
    expect(d).not.toMatch(/NaN|Infinity/);
    expect(d.match(/M/g)).toHaveLength(1);
    const n = numbers(d);
    for (let i = 0; i < n.length; i += 2) {
      expect(n[i]!).toBeGreaterThanOrEqual(0);
      expect(n[i]!).toBeLessThanOrEqual(ART_WIDTH + 60);
      expect(n[i + 1]!).toBeGreaterThanOrEqual(0);
      expect(n[i + 1]!).toBeLessThanOrEqual(ART_HEIGHT + 40);
    }
  });

  it('climbs: every hairpin is higher and tighter than the one before', () => {
    const d = switchbackPath();
    // each hairpin is the cubic that follows a straight leg: "L x y C ... x2 y2"
    const hairpins = [...d.matchAll(/L ([\d.]+) ([\d.]+) C [\d.]+ [\d.]+ [\d.]+ [\d.]+ ([\d.]+) ([\d.]+)/g)].map((m) => ({
      fromY: Number(m[2]),
      toY: Number(m[4]),
      span: Math.hypot(Number(m[3]) - Number(m[1]), Number(m[4]) - Number(m[2])),
    }));
    expect(hairpins.length).toBeGreaterThanOrEqual(5);
    for (const pin of hairpins.slice(0, 5)) expect(pin.toY).toBeLessThan(pin.fromY);
    for (let i = 1; i < 5; i++) {
      expect(hairpins[i]!.fromY).toBeLessThan(hairpins[i - 1]!.fromY);
      expect(hairpins[i]!.span).toBeLessThan(hairpins[i - 1]!.span);
    }
  });
});
