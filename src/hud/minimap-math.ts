/**
 * Maths behind the route card (the heading-up minimap). Pure, unit-tested in Node.
 *
 * World frame (src/app/types.ts): Y up, the car's forward axis is its local +X and its right-hand
 * side is +Z. A heading `h` is `atan2(forward.z, forward.x)`, so in the horizontal plane
 *   forward = (cos h, sin h)   and   right = (-sin h, cos h)     as (x, z) pairs.
 * The map is heading-up: forward points to the top of the card, right to the right.
 */
import type { Quat, RoadPath } from '../app/types';

/** The road centre line sampled at a fixed spacing, cached once per route. */
export interface RoutePolyline {
  readonly x: Float32Array;
  readonly z: Float32Array;
  /** number of points; for a closed route the seam is not duplicated */
  readonly count: number;
  /** metres between neighbouring points */
  readonly step: number;
  readonly length: number;
  readonly closed: boolean;
}

/**
 * Samples a RoadPath into a polyline. The spacing is `targetStep` metres unless that would need
 * more than `maxPoints` points, in which case the spacing grows.
 */
export function sampleRoute(road: RoadPath, targetStep = 3, maxPoints = 4096): RoutePolyline {
  const length = Number.isFinite(road.length) && road.length > 0 ? road.length : 0;
  const closed = road.closed === true;
  const min = closed ? 3 : 2;
  const cap = Math.max(min, Math.floor(maxPoints));
  if (closed) {
    const count = Math.max(min, Math.min(cap, Math.round(length / Math.max(0.25, targetStep))));
    const step = length / count;
    const x = new Float32Array(count);
    const z = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const p = road.sample(i * step).position;
      x[i] = p.x;
      z[i] = p.z;
    }
    return { x, z, count, step, length, closed };
  }
  const count = Math.max(min, Math.min(cap, Math.round(length / Math.max(0.25, targetStep)) + 1));
  const step = length / (count - 1);
  const x = new Float32Array(count);
  const z = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const p = road.sample(Math.min(length, i * step)).position;
    x[i] = p.x;
    z[i] = p.z;
  }
  return { x, z, count, step, length, closed };
}

/** Wraps (closed) or clamps (open) a route distance into [0, length). */
export function wrapRouteDistance(distance: number, length: number, closed: boolean): number {
  if (!Number.isFinite(distance) || !(length > 0)) return 0;
  if (closed) {
    const d = distance % length;
    return d < 0 ? d + length : d;
  }
  return distance < 0 ? 0 : distance > length ? length : distance;
}

/** Stretches of the route that turn tighter than a given radius: hairpins and sharp bends. */
export interface BendRuns {
  /** first and last polyline point of each run; on a closed route a run may wrap (end < start) */
  readonly start: Int32Array;
  readonly end: Int32Array;
  readonly count: number;
}

/**
 * Finds the tight bends of a route once, so the route card can pick them out in the accent colour.
 * A point is "tight" when the road there turns with a radius of `maxRadius` metres or less
 * (measured over about `window` metres, so a kink in the sampling does not count); neighbouring
 * tight stretches closer than `join` metres are one bend, and bends shorter than `minLength`
 * metres are dropped.
 */
export function tightBends(poly: RoutePolyline, maxRadius = 42, window = 14, join = 12, minLength = 10): BendRuns {
  const n = poly.count;
  const empty: BendRuns = { start: new Int32Array(0), end: new Int32Array(0), count: 0 };
  if (n < 5 || !(poly.step > 0) || !(maxRadius > 0)) return empty;
  const k = Math.max(1, Math.round(window / 2 / poly.step));
  if (n < 2 * k + 1) return empty;
  const tight = new Uint8Array(n);
  let any = false;
  for (let i = 0; i < n; i++) {
    let a = i - k, b = i + k;
    if (poly.closed) {
      a = (a + n) % n;
      b %= n;
    } else if (a < 0 || b >= n) {
      continue;
    }
    const before = Math.atan2(poly.z[i]! - poly.z[a]!, poly.x[i]! - poly.x[a]!);
    const after = Math.atan2(poly.z[b]! - poly.z[i]!, poly.x[b]! - poly.x[i]!);
    // two chords of k steps each: their directions differ by (k × step) / radius
    if (Math.abs(angleDelta(before, after)) / (k * poly.step) >= 1 / maxRadius) {
      tight[i] = 1;
      any = true;
    }
  }
  if (!any) return empty;
  // walk the points once, starting (on a closed route) from one that is not tight so no run is split
  let origin = 0;
  if (poly.closed) {
    while (origin < n && tight[origin] === 1) origin++;
    if (origin === n) return { start: Int32Array.of(0), end: Int32Array.of(n - 1), count: 1 };
  }
  const joinPoints = Math.max(0, Math.round(join / poly.step));
  const minPoints = Math.max(1, Math.round(minLength / poly.step));
  const starts: number[] = [];
  const ends: number[] = [];
  let runStart = -1, runEnd = -1;
  const close = (): void => {
    if (runStart >= 0 && runEnd - runStart + 1 >= minPoints) {
      starts.push(runStart % n);
      ends.push(runEnd % n);
    }
    runStart = -1;
  };
  for (let step = 0; step < n; step++) {
    const i = origin + step;
    if (tight[i % n] === 1) {
      if (runStart >= 0 && i - runEnd - 1 > joinPoints) close();
      if (runStart < 0) runStart = i;
      runEnd = i;
    }
  }
  close();
  return { start: Int32Array.from(starts), end: Int32Array.from(ends), count: starts.length };
}

/** Scratch output for `routePoint`: position and unit direction of travel in the (x, z) plane. */
export interface RoutePoint {
  x: number;
  z: number;
  dx: number;
  dz: number;
}

/** Interpolated point on the polyline at a route distance, with the direction of travel there. */
export function routePoint(poly: RoutePolyline, distance: number, out: RoutePoint): RoutePoint {
  const n = poly.count;
  if (n === 0 || !(poly.step > 0)) {
    out.x = 0; out.z = 0; out.dx = 1; out.dz = 0;
    return out;
  }
  // (wrapRouteDistance, written out: a call that returns a number costs a heap number each time)
  const length = poly.length;
  let d = distance;
  if (d !== d || d === Infinity || d === -Infinity || !(length > 0)) d = 0;
  else if (poly.closed) {
    d %= length;
    if (d < 0) d += length;
  } else if (d < 0) d = 0;
  else if (d > length) d = length;
  const f = d / poly.step;
  let i0 = Math.floor(f);
  let t = f - i0;
  let i1: number;
  if (poly.closed) {
    i0 %= n;
    i1 = (i0 + 1) % n;
  } else {
    if (i0 >= n - 1) {
      i0 = n - 2;
      t = 1;
    }
    i1 = i0 + 1;
  }
  const ax = poly.x[i0] ?? 0, az = poly.z[i0] ?? 0;
  const bx = poly.x[i1] ?? ax, bz = poly.z[i1] ?? az;
  out.x = ax + (bx - ax) * t;
  out.z = az + (bz - az) * t;
  const len = Math.sqrt((bx - ax) * (bx - ax) + (bz - az) * (bz - az));
  if (len > 1e-9) {
    out.dx = (bx - ax) / len;
    out.dz = (bz - az) / len;
  } else {
    out.dx = 1;
    out.dz = 0;
  }
  return out;
}

/** The map transform for one frame. */
export interface MapView {
  /** world position at the map anchor (the car) */
  carX: number;
  carZ: number;
  /** cos and sin of the map heading */
  cos: number;
  sin: number;
  /** pixels per metre */
  scale: number;
  /** anchor position on the canvas, pixels */
  cx: number;
  cy: number;
}

export function makeView(carX: number, carZ: number, headingRad: number, scale: number, cx: number, cy: number): MapView {
  return { carX, carZ, cos: Math.cos(headingRad), sin: Math.sin(headingRad), scale, cx, cy };
}

/** World (x, z) → canvas x. Points to the car's right land right of the anchor. */
export function projectX(view: MapView, wx: number, wz: number): number {
  return view.cx + view.scale * (-(wx - view.carX) * view.sin + (wz - view.carZ) * view.cos);
}

/** World (x, z) → canvas y. Points ahead of the car land above the anchor. */
export function projectY(view: MapView, wx: number, wz: number): number {
  return view.cy - view.scale * ((wx - view.carX) * view.cos + (wz - view.carZ) * view.sin);
}

const TAU = Math.PI * 2;

/** Signed smallest rotation from `from` to `to`, in (-π, π]. */
export function angleDelta(from: number, to: number): number {
  let d = (to - from) % TAU;
  if (d > Math.PI) d -= TAU;
  else if (d <= -Math.PI) d += TAU;
  return d;
}

/** Low-pass an angle towards a target along the shortest arc (time constant `tau` seconds). */
export function dampAngle(current: number, target: number, dt: number, tau: number): number {
  if (!Number.isFinite(current)) return target;
  if (!Number.isFinite(target)) return current;
  if (!(dt > 0)) return current;
  if (!(tau > 0)) return target;
  const next = current + angleDelta(current, target) * (1 - Math.exp(-dt / tau));
  // keep the stored angle bounded so precision never degrades on long drives
  if (next > Math.PI * 4 || next < -Math.PI * 4) return Math.atan2(Math.sin(next), Math.cos(next));
  return next;
}

/** Metres of road shown ahead of the car: the view opens up with speed. */
export function mapRangeMetres(speedMps: number): number {
  const v = Number.isFinite(speedMps) ? Math.abs(speedMps) : 0;
  return Math.min(460, 190 + v * 4.6);
}

export interface TickPlan {
  /** metres between ticks */
  readonly spacing: number;
  /** label for tick k (1-based) */
  label(k: number): string;
  /** unit suffix, shown once on the first labelled tick */
  readonly unit: string;
  /** ready-made label texts for ticks 1..TICK_COUNT (index k - 1), so drawing builds no strings */
  readonly labels: readonly string[];
  /** the same with the unit appended ("200 m", "0.2 mi") */
  readonly labelsWithUnit: readonly string[];
}

/** How many distance ticks a plan carries labels for. */
export const TICK_COUNT = 8;

function plan(spacing: number, unit: string, label: (k: number) => string): TickPlan {
  const labels: string[] = [];
  const labelsWithUnit: string[] = [];
  for (let k = 1; k <= TICK_COUNT; k++) {
    labels.push(label(k));
    labelsWithUnit.push(`${label(k)} ${unit}`);
  }
  return Object.freeze({ spacing, unit, label, labels: Object.freeze(labels), labelsWithUnit: Object.freeze(labelsWithUnit) });
}

const METRIC_TICKS = plan(100, 'm', (k) => String(k * 100));
const IMPERIAL_TICKS = plan(160.9344, 'mi', (k) => (k / 10).toFixed(1));

/** Distance ticks along the route ahead: every 100 m, or every tenth of a mile. */
export function tickPlan(units: 'kmh' | 'mph'): TickPlan {
  return units === 'mph' ? IMPERIAL_TICKS : METRIC_TICKS;
}

/** A point or direction on the canvas; the drawing code reuses one as scratch output. */
export interface ScreenPoint {
  x: number;
  y: number;
}

/**
 * Unit vector on screen pointing to north (world -Z) for a heading-up map: x to the right,
 * y downwards (canvas convention). Pass `out` to avoid allocating.
 */
export function northOnScreen(headingRad: number, out: ScreenPoint = { x: 0, y: 0 }): ScreenPoint {
  out.x = -Math.cos(headingRad);
  out.y = Math.sin(headingRad);
  return out;
}

/**
 * Where a ray from the centre of a `width` × `height` box in direction (dx, dy) meets the box
 * inset by `inset` on every side. Used to pin the north pointer to the edge of the route card.
 * Pass `out` to avoid allocating.
 */
export function edgePoint(width: number, height: number, dx: number, dy: number, inset: number, out: ScreenPoint = { x: 0, y: 0 }): ScreenPoint {
  const halfW = Math.max(0, width / 2 - inset);
  const halfH = Math.max(0, height / 2 - inset);
  const ax = Math.abs(dx), ay = Math.abs(dy);
  if (ax < 1e-9 && ay < 1e-9) {
    out.x = width / 2;
    out.y = height / 2;
    return out;
  }
  const t = Math.min(ax > 1e-9 ? halfW / ax : Infinity, ay > 1e-9 ? halfH / ay : Infinity);
  out.x = width / 2 + dx * t;
  out.y = height / 2 + dy * t;
  return out;
}

/**
 * Heading (`atan2(forward.z, forward.x)`) of a body whose forward axis is local +X, from its
 * world-space orientation quaternion. Use this to fill `HudDriveState.headingRad`.
 */
export function headingFromQuaternion(q: Quat): number {
  // forward = q * (1, 0, 0) * q⁻¹
  const fx = 1 - 2 * (q.y * q.y + q.z * q.z);
  const fz = 2 * (q.x * q.z - q.w * q.y);
  if (Math.abs(fx) < 1e-9 && Math.abs(fz) < 1e-9) return 0;
  return Math.atan2(fz, fx);
}

/** True when a canvas point lies inside the card, grown by `margin` pixels on every side. */
export function onCard(x: number, y: number, width: number, height: number, margin: number): boolean {
  return x >= -margin && x <= width + margin && y >= -margin && y <= height + margin;
}

// ---------------------------------------------------------------------------------------------
// Label placement: names and distances are put beside their point where the road is not.
// ---------------------------------------------------------------------------------------------

/** Screen points of the road as drawn this frame, kept so labels can be placed clear of it. */
export class PointCloud {
  readonly x: Float32Array;
  readonly y: Float32Array;
  count = 0;
  private lastX = Number.NaN;
  private lastY = Number.NaN;

  constructor(capacity = 1024) {
    this.x = new Float32Array(capacity);
    this.y = new Float32Array(capacity);
  }

  clear(): void {
    this.count = 0;
    this.lastX = Number.NaN;
    this.lastY = Number.NaN;
  }

  /**
   * Adds a point, unless it lies within `minGap` pixels of the point added before it (a road
   * sampled every few metres is far denser on screen than a label test needs) or the cloud is full.
   */
  add(x: number, y: number, minGap = 0): void {
    if (this.count >= this.x.length) return;
    if (Math.abs(x - this.lastX) + Math.abs(y - this.lastY) < minGap) return;
    this.x[this.count] = x;
    this.y[this.count] = y;
    this.count++;
    this.lastX = x;
    this.lastY = y;
  }

  /** Breaks the run, so the next point is added whatever its distance from the last one. */
  gap(): void {
    this.lastX = Number.NaN;
    this.lastY = Number.NaN;
  }

  /** Number of points inside the box, counting no further than `limit`. */
  hits(x0: number, y0: number, x1: number, y1: number, limit = Infinity): number {
    const xs = this.x, ys = this.y;
    let n = 0;
    for (let i = 0; i < this.count; i++) {
      const px = xs[i]!, py = ys[i]!;
      if (px >= x0 && px <= x1 && py >= y0 && py <= y1 && ++n >= limit) break;
    }
    return n;
  }

  /** `hits` for a label's box grown by `grow` on every side (takes the box as an object: no numbers to pass). */
  hitsSpot(spot: LabelSpot, grow: number, limit: number): number {
    const xs = this.x, ys = this.y;
    const x0 = spot.x0 - grow, y0 = spot.y0 - grow, x1 = spot.x1 + grow, y1 = spot.y1 + grow;
    let n = 0;
    for (let i = 0; i < this.count; i++) {
      const px = xs[i]!, py = ys[i]!;
      if (px >= x0 && px <= x1 && py >= y0 && py <= y1 && ++n >= limit) break;
    }
    return n;
  }
}

/** Boxes already taken on the card: placed labels, the car marker, the north mark. */
export class BoxList {
  private readonly data: Float32Array;
  count = 0;

  constructor(capacity = 24) {
    this.data = new Float32Array(capacity * 4);
  }

  clear(): void {
    this.count = 0;
  }

  add(x0: number, y0: number, x1: number, y1: number): void {
    if (this.count * 4 >= this.data.length) return;
    const at = this.count * 4;
    this.data[at] = x0;
    this.data[at + 1] = y0;
    this.data[at + 2] = x1;
    this.data[at + 3] = y1;
    this.count++;
  }

  overlaps(x0: number, y0: number, x1: number, y1: number): boolean {
    const d = this.data;
    for (let i = 0; i < this.count * 4; i += 4) {
      if (x0 < d[i + 2]! && x1 > d[i]! && y0 < d[i + 3]! && y1 > d[i + 1]!) return true;
    }
    return false;
  }

  /** `add` and `overlaps` for a label's box (grown by `grow` for the overlap test). */
  addSpot(spot: LabelSpot): void {
    if (this.count * 4 >= this.data.length) return;
    const at = this.count * 4;
    this.data[at] = spot.x0;
    this.data[at + 1] = spot.y0;
    this.data[at + 2] = spot.x1;
    this.data[at + 3] = spot.y1;
    this.count++;
  }

  overlapsSpot(spot: LabelSpot, grow: number): boolean {
    const d = this.data;
    const x0 = spot.x0 - grow, y0 = spot.y0 - grow, x1 = spot.x1 + grow, y1 = spot.y1 + grow;
    for (let i = 0; i < this.count * 4; i += 4) {
      if (x0 < d[i + 2]! && x1 > d[i]! && y0 < d[i + 3]! && y1 > d[i + 1]!) return true;
    }
    return false;
  }
}

/** Where a label goes: the text position for `textBaseline = 'middle'`, its alignment and its box. */
export interface LabelSpot {
  /** x passed to fillText */
  x: number;
  /** y of the text's middle */
  y: number;
  /** 0 left-aligned at x, 1 right-aligned at x, 2 centred on x */
  align: 0 | 1 | 2;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export function makeLabelSpot(): LabelSpot {
  return { x: 0, y: 0, align: 0, x0: 0, y0: 0, x1: 0, y1: 0 };
}

/** Candidate positions around the anchor, in the order they are tried. */
export const LABEL_SIDES = Object.freeze({ RIGHT: 0, LEFT: 1, ABOVE: 2, BELOW: 3, UPPER_RIGHT: 4, LOWER_RIGHT: 5, UPPER_LEFT: 6, LOWER_LEFT: 7 } as const);
export const LABEL_SIDE_COUNT = 8;

/**
 * What is to be placed: the anchor point, the label's size and its distance from the anchor.
 * The drawing code keeps one and overwrites it for each label — passing an object costs nothing,
 * where five loose numbers would each be boxed on the heap for the call.
 */
export interface LabelRequest {
  ax: number;
  ay: number;
  width: number;
  height: number;
  gap: number;
}

export function makeLabelRequest(ax = 0, ay = 0, width = 0, height = 0, gap = 0): LabelRequest {
  return { ax, ay, width, height, gap };
}

/** Fills `out` with candidate `side` for the requested label. */
export function labelCandidate(out: LabelSpot, side: number, request: LabelRequest): LabelSpot {
  const { ax, ay, width, height, gap } = request;
  const half = height / 2;
  let x0: number, cy: number;
  let align: 0 | 1 | 2;
  switch (side) {
    case LABEL_SIDES.LEFT: x0 = ax - gap - width; cy = ay; align = 1; break;
    case LABEL_SIDES.ABOVE: x0 = ax - width / 2; cy = ay - gap - half; align = 2; break;
    case LABEL_SIDES.BELOW: x0 = ax - width / 2; cy = ay + gap + half; align = 2; break;
    case LABEL_SIDES.UPPER_RIGHT: x0 = ax + gap * 0.6; cy = ay - gap * 0.6 - half; align = 0; break;
    case LABEL_SIDES.LOWER_RIGHT: x0 = ax + gap * 0.6; cy = ay + gap * 0.6 + half; align = 0; break;
    case LABEL_SIDES.UPPER_LEFT: x0 = ax - gap * 0.6 - width; cy = ay - gap * 0.6 - half; align = 1; break;
    case LABEL_SIDES.LOWER_LEFT: x0 = ax - gap * 0.6 - width; cy = ay + gap * 0.6 + half; align = 1; break;
    default: x0 = ax + gap; cy = ay; align = 0; break;
  }
  out.x0 = x0;
  out.x1 = x0 + width;
  out.y0 = cy - half;
  out.y1 = cy + half;
  out.y = cy;
  out.align = align;
  out.x = align === 0 ? x0 : align === 1 ? x0 + width : x0 + width / 2;
  return out;
}

export interface LabelArea {
  /** card size in pixels */
  readonly width: number;
  readonly height: number;
  /** labels keep this far from the card's edges */
  readonly margin: number;
  /** labels keep this far from the road and from each other */
  readonly clearance: number;
}

const onArea = (spot: LabelSpot, area: LabelArea): boolean =>
  spot.x0 >= area.margin && spot.x1 <= area.width - area.margin && spot.y0 >= area.margin && spot.y1 <= area.height - area.margin;

/** True when candidate `side` lies on the card, clear of the road and of everything placed so far. */
export function labelSpotFree(out: LabelSpot, side: number, request: LabelRequest, area: LabelArea, cloud: PointCloud, taken: BoxList): boolean {
  labelCandidate(out, side, request);
  if (!onArea(out, area)) return false;
  if (taken.overlapsSpot(out, area.clearance)) return false;
  return cloud.hitsSpot(out, area.clearance, 1) === 0;
}

/**
 * Chooses a place for a label beside its anchor: the first candidate that lies on the card, clear
 * of the road (`cloud`) and of everything already placed (`taken`). `first` is tried before the
 * others — pass the side the label had last frame and it stays put instead of hopping between two
 * equally good places as the map turns.
 *
 * With `mustPlace`, a label that cannot be clear of the road takes the place that crosses the
 * least of it (a place name is worth more than a clean line); otherwise it is left out.
 * Returns the chosen side, or -1 when the label is not drawn. The chosen box is added to `taken`.
 */
export function placeLabel(out: LabelSpot, request: LabelRequest, area: LabelArea, cloud: PointCloud, taken: BoxList, first: number, mustPlace: boolean): number {
  let best = -1;
  let bestHits = 0x7fffffff;
  for (let k = -1; k < LABEL_SIDE_COUNT; k++) {
    const side = k < 0 ? first : k;
    if (side < 0 || side >= LABEL_SIDE_COUNT || (k >= 0 && side === first)) continue;
    labelCandidate(out, side, request);
    if (!onArea(out, area)) continue;
    if (taken.overlapsSpot(out, area.clearance)) continue;
    const hits = cloud.hitsSpot(out, area.clearance, bestHits);
    if (hits === 0) {
      taken.addSpot(out);
      return side;
    }
    if (hits < bestHits) {
      bestHits = hits;
      best = side;
    }
  }
  if (!mustPlace || best < 0) return -1;
  labelCandidate(out, best, request);
  taken.addSpot(out);
  return best;
}
