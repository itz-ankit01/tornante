/**
 * Geometry of the rev arc in the speed cluster. Pure maths, unit-tested in Node.
 *
 * Angles are SVG angles in degrees: 0° points along +X (3 o'clock) and angles grow clockwise on
 * screen because SVG's Y axis points down. The arc starts at 135° (lower left), sweeps 270°
 * clockwise over the top and ends at 45° (lower right), leaving a 90° opening at the bottom where
 * the gear indicator sits.
 */

export const ARC_START_DEG = 135;
export const ARC_SWEEP_DEG = 270;
/** Fraction of the rev range where the redline zone begins. */
export const REDLINE_START = 0.86;
/** The arc is quantised to quarter degrees: 1080 distinct positions over the sweep. */
export const REV_STEPS = ARC_SWEEP_DEG * 4;

/** Dial geometry in viewBox units (the SVG scales with the cluster). */
export const DIAL = Object.freeze({
  size: 248,
  centre: 124,
  /** radius of the rev track */
  radius: 104,
  /** tick marks sit just outside the track */
  tickInner: 110,
  tickMajor: 117,
  tickMinor: 113.5,
});

export interface Point {
  readonly x: number;
  readonly y: number;
}

const DEG = Math.PI / 180;

function round2(value: number): number {
  const r = Math.round(value * 100) / 100;
  return r === 0 ? 0 : r; // no "-0" in path strings
}

/** Point on a circle at an SVG angle. */
export function polar(cx: number, cy: number, radius: number, angleDeg: number): Point {
  const a = angleDeg * DEG;
  return { x: cx + radius * Math.cos(a), y: cy + radius * Math.sin(a) };
}

/** SVG path for a clockwise circular arc from `startDeg` to `endDeg` (endDeg ≥ startDeg, sweep < 360°). */
export function arcPath(cx: number, cy: number, radius: number, startDeg: number, endDeg: number): string {
  const sweep = Math.min(359.99, Math.max(0, endDeg - startDeg));
  const a = polar(cx, cy, radius, startDeg);
  const b = polar(cx, cy, radius, startDeg + sweep);
  const large = sweep > 180 ? 1 : 0;
  return `M ${round2(a.x)} ${round2(a.y)} A ${round2(radius)} ${round2(radius)} 0 ${large} 1 ${round2(b.x)} ${round2(b.y)}`;
}

/** Revs (0..1, clamped) → fraction of the sweep. */
export function revFraction(rpm01: number): number {
  if (!Number.isFinite(rpm01)) return 0;
  return rpm01 < 0 ? 0 : rpm01 > 1 ? 1 : rpm01;
}

/** Revs → SVG angle of the needle, 135°..405°. */
export function revAngleDeg(rpm01: number): number {
  return ARC_START_DEG + ARC_SWEEP_DEG * revFraction(rpm01);
}

/** Length of an arc of `sweepDeg` degrees at `radius`. */
export function arcLength(radius: number, sweepDeg: number): number {
  return 2 * Math.PI * radius * (sweepDeg / 360);
}

/** Revs → integer step on the quantised arc (0..REV_STEPS). */
export function revStep(rpm01: number): number {
  return Math.round(revFraction(rpm01) * REV_STEPS);
}

/** Step → degrees of sweep covered by the fill. */
export function stepSweepDeg(step: number): number {
  return step / 4;
}

export function inRedline(rpm01: number): boolean {
  return revFraction(rpm01) >= REDLINE_START;
}

export interface TickMark {
  /** position along the sweep, 0..1 */
  readonly t: number;
  readonly major: boolean;
  readonly redline: boolean;
  readonly inner: Point;
  readonly outer: Point;
}

/**
 * Tick marks around the track: `majors` equal divisions (so `majors + 1` major ticks) with
 * `minorsPerMajor` minor ticks between each pair.
 */
export function tickMarks(majors = 8, minorsPerMajor = 1): TickMark[] {
  const ticks: TickMark[] = [];
  const perMajor = minorsPerMajor + 1;
  const total = majors * perMajor;
  for (let i = 0; i <= total; i++) {
    const t = i / total;
    const major = i % perMajor === 0;
    const angle = ARC_START_DEG + ARC_SWEEP_DEG * t;
    ticks.push({
      t,
      major,
      redline: t >= REDLINE_START - 1e-9,
      inner: polar(DIAL.centre, DIAL.centre, DIAL.tickInner, angle),
      outer: polar(DIAL.centre, DIAL.centre, major ? DIAL.tickMajor : DIAL.tickMinor, angle),
    });
  }
  return ticks;
}

/**
 * Paths of the title wordmark's signature: a double centre line that runs out under the word,
 * turns through a hairpin at the right-hand end and comes back to meet the tagline. Each of the
 * two parallel lines is returned as the outbound run plus the bend (`run`) and the return leg
 * (`back`), so the outbound run can double as the loading bar and the rest can be drawn in when
 * loading completes.
 *
 * `width` and `height` are the box in pixels, `gap` the distance between the parallel lines and
 * `backEndX` the x at which the return leg stops. Lines sit on half pixels so they stay crisp.
 */
export interface HairpinPaths {
  readonly outerRun: string;
  readonly innerRun: string;
  readonly outerBack: string;
  readonly innerBack: string;
  /** fraction of `outerRun` / `innerRun` that is the straight outbound part */
  readonly outerStraight: number;
  readonly innerStraight: number;
  /** x of the bend's centre (where the straight parts end) */
  readonly bendX: number;
  /** x where the return leg ends */
  readonly backEndX: number;
}

export function hairpinPaths(width: number, height: number, gap: number, backEndX: number): HairpinPaths {
  const w = Math.max(16, Math.floor(width));
  const top = 0.5;
  const bottom = Math.max(top + 6, Math.floor(height) - 0.5);
  const ro = (bottom - top) / 2; // outer radius
  const g = Math.max(1, Math.min(Math.round(gap), Math.floor(ro) - 1));
  const ri = ro - g; // inner radius
  const bendX = Math.max(ro + 1, w - ro - 0.5);
  const end = Math.min(bendX - 1, Math.max(0, backEndX));
  const outerRun = `M 0 ${round2(top)} H ${round2(bendX)} A ${round2(ro)} ${round2(ro)} 0 0 1 ${round2(bendX)} ${round2(bottom)}`;
  const innerRun = `M 0 ${round2(top + g)} H ${round2(bendX)} A ${round2(ri)} ${round2(ri)} 0 0 1 ${round2(bendX)} ${round2(bottom - g)}`;
  const outerBack = `M ${round2(bendX)} ${round2(bottom)} H ${round2(end)}`;
  const innerBack = `M ${round2(bendX)} ${round2(bottom - g)} H ${round2(end)}`;
  return {
    outerRun,
    innerRun,
    outerBack,
    innerBack,
    outerStraight: bendX / (bendX + Math.PI * ro),
    innerStraight: bendX / (bendX + Math.PI * ri),
    bendX,
    backEndX: end,
  };
}
