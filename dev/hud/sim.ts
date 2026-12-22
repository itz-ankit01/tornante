/**
 * Dev-page stand-ins for the game: a synthetic RoadPath (a closed loop with sweeping bends and
 * two hairpins) and a deterministic driving simulation that produces the data the HUD consumes.
 * Nothing here ships with the game.
 */
import type { RoadPath, RoadSample, Vec3 } from '../../src/app/types';
import type { HudDriveState, HudLandmark } from '../../src/hud';

// ---------------------------------------------------------------------------------------------
// Synthetic road
// ---------------------------------------------------------------------------------------------

/** Control points (x, z) in metres, clockwise seen from above; the loop is about 3.3 km. */
const CONTROL_POINTS: readonly (readonly [number, number])[] = [
  [0, 0], [150, -28], [300, 22], [450, -18], [590, 38], [684, 128], [706, 246], [668, 338],
  [548, 372], [404, 378], [326, 402], [318, 446], [366, 474], [470, 470], [566, 486], [604, 528],
  [584, 572], [508, 586], [372, 566], [232, 596], [92, 566], [-36, 482], [-92, 352], [-70, 224],
  [-104, 104], [-62, 22],
];

function catmullRom(
  p0: readonly [number, number], p1: readonly [number, number], p2: readonly [number, number], p3: readonly [number, number], f: number,
): [number, number] {
  // centripetal parameterisation (Barry–Goldman): no cusps or loops at the hairpins
  const knot = (a: readonly [number, number], b: readonly [number, number]): number => Math.max(1e-3, Math.pow(Math.hypot(b[0] - a[0], b[1] - a[1]), 0.5));
  const t0 = 0, t1 = t0 + knot(p0, p1), t2 = t1 + knot(p1, p2), t3 = t2 + knot(p2, p3);
  const t = t1 + (t2 - t1) * f;
  const mix = (a: readonly [number, number], b: readonly [number, number], ta: number, tb: number): [number, number] => {
    const w = (t - ta) / (tb - ta);
    return [a[0] + (b[0] - a[0]) * w, a[1] + (b[1] - a[1]) * w];
  };
  const a1 = mix(p0, p1, t0, t1), a2 = mix(p1, p2, t1, t2), a3 = mix(p2, p3, t2, t3);
  const b1 = mix(a1, a2, t0, t2), b2 = mix(a2, a3, t1, t3);
  return mix(b1, b2, t1, t2);
}

export interface LoopRoad extends RoadPath {
  /** heading (atan2(tangent.z, tangent.x)) at a distance, without allocating */
  headingAt(distance: number): number;
  curvatureAt(distance: number): number;
}

/** Builds the synthetic loop, resampled to one point per metre. */
export function createLoopRoad(halfWidth = 3.2): LoopRoad {
  const n = CONTROL_POINTS.length;
  const dense: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    const p0 = CONTROL_POINTS[(i - 1 + n) % n]!, p1 = CONTROL_POINTS[i]!, p2 = CONTROL_POINTS[(i + 1) % n]!, p3 = CONTROL_POINTS[(i + 2) % n]!;
    const steps = Math.max(8, Math.ceil(Math.hypot(p2[0] - p1[0], p2[1] - p1[1]) * 2));
    for (let j = 0; j < steps; j++) dense.push(catmullRom(p0, p1, p2, p3, j / steps));
  }
  // cumulative length of the dense polyline (closed)
  const cumulative: number[] = [0];
  for (let i = 0; i < dense.length; i++) {
    const a = dense[i]!, b = dense[(i + 1) % dense.length]!;
    cumulative.push(cumulative[i]! + Math.hypot(b[0] - a[0], b[1] - a[1]));
  }
  const length = cumulative[dense.length]!;
  const count = Math.round(length);
  const step = length / count;
  const xs = new Float64Array(count);
  const zs = new Float64Array(count);
  let seg = 0;
  for (let i = 0; i < count; i++) {
    const d = i * step;
    while (seg < dense.length - 1 && cumulative[seg + 1]! < d) seg++;
    const a = dense[seg]!, b = dense[(seg + 1) % dense.length]!;
    const span = cumulative[seg + 1]! - cumulative[seg]!;
    const f = span > 0 ? (d - cumulative[seg]!) / span : 0;
    xs[i] = a[0] + (b[0] - a[0]) * f;
    zs[i] = a[1] + (b[1] - a[1]) * f;
  }
  // heading and curvature per sample, lightly smoothed
  const heading = new Float64Array(count);
  const curvature = new Float64Array(count);
  for (let i = 0; i < count; i++) {
    const a = (i - 2 + count) % count, b = (i + 2) % count;
    heading[i] = Math.atan2(zs[b]! - zs[a]!, xs[b]! - xs[a]!);
  }
  for (let i = 0; i < count; i++) {
    const a = (i - 3 + count) % count, b = (i + 3) % count;
    let dh = heading[b]! - heading[a]!;
    while (dh > Math.PI) dh -= 2 * Math.PI;
    while (dh < -Math.PI) dh += 2 * Math.PI;
    // heading grows towards +Z (the right-hand side), so a left turn is negative heading rate
    curvature[i] = -dh / (6 * step);
  }

  const wrap = (d: number): number => {
    const r = d % length;
    return r < 0 ? r + length : r;
  };
  const at = (d: number): { i: number; j: number; f: number } => {
    const u = wrap(d) / step;
    const i = Math.floor(u) % count;
    return { i, j: (i + 1) % count, f: u - Math.floor(u) };
  };
  const lerpAngle = (a: number, b: number, f: number): number => {
    let d = b - a;
    while (d > Math.PI) d -= 2 * Math.PI;
    while (d < -Math.PI) d += 2 * Math.PI;
    return a + d * f;
  };

  return {
    length,
    closed: true,
    sample(distance: number): RoadSample {
      const { i, j, f } = at(distance);
      const h = lerpAngle(heading[i]!, heading[j]!, f);
      const tx = Math.cos(h), tz = Math.sin(h);
      return {
        position: { x: xs[i]! + (xs[j]! - xs[i]!) * f, y: 0, z: zs[i]! + (zs[j]! - zs[i]!) * f },
        tangent: { x: tx, y: 0, z: tz },
        up: { x: 0, y: 1, z: 0 },
        right: { x: -tz, y: 0, z: tx },
        distance: wrap(distance),
        curvature: curvature[i]! + (curvature[j]! - curvature[i]!) * f,
        halfWidth,
      };
    },
    closest(point: Vec3): { distance: number; lateral: number } {
      let best = 0, bestD2 = Infinity;
      for (let i = 0; i < count; i++) {
        const dx = xs[i]! - point.x, dz = zs[i]! - point.z;
        const d2 = dx * dx + dz * dz;
        if (d2 < bestD2) { bestD2 = d2; best = i; }
      }
      const h = heading[best]!;
      const lateral = (point.x - xs[best]!) * -Math.sin(h) + (point.z - zs[best]!) * Math.cos(h);
      return { distance: best * step, lateral };
    },
    headingAt(distance: number): number {
      const { i, j, f } = at(distance);
      return lerpAngle(heading[i]!, heading[j]!, f);
    },
    curvatureAt(distance: number): number {
      const { i, j, f } = at(distance);
      return curvature[i]! + (curvature[j]! - curvature[i]!) * f;
    },
  };
}

/** Invented place names for the dev page only; the game supplies its own landmarks. */
export const DEV_LANDMARKS: readonly HudLandmark[] = [
  { name: 'Beech Hollow', distance: 420 },
  { name: 'Stone Viaduct', distance: 905 },
  { name: 'Mill Switchbacks', distance: 1540 },
  { name: 'Lake Overlook', distance: 2180 },
  { name: 'Summit Gap', distance: 2860 },
];

// ---------------------------------------------------------------------------------------------
// Driving simulation
// ---------------------------------------------------------------------------------------------

/** Road speed (m/s) at the rev limit of each gear. */
const GEAR_TOP: readonly number[] = [0, 17.5, 27.5, 37.5, 47, 56, 64.5, 73];
const IDLE = 0.13;
const LANE_OFFSET = 1.6;

export interface SimSnapshot extends HudDriveState {
  readonly time: number;
  readonly throttle: number;
  readonly brake: number;
  readonly curvature: number;
  readonly lateral: number;
}

export interface SimOptions {
  /** distance along the road at time 0 */
  readonly startDistance?: number;
}

export class DriveSim {
  readonly road: LoopRoad;
  time = 0;
  distance: number;
  speed = 0;
  gear = 1;
  rpm01 = IDLE;
  throttle = 0;
  brake = 0;
  abs = false;
  autopilot = false;
  mode = 'Sport';
  damage01 = 0;
  /** total metres driven (does not wrap) */
  odometer = 0;
  private shiftHold = 0;
  private readonly start: number;

  constructor(road: LoopRoad, options: SimOptions = {}) {
    this.road = road;
    this.start = options.startDistance ?? 60;
    this.distance = this.start;
  }

  reset(): void {
    this.time = 0;
    this.distance = this.start;
    this.speed = 0;
    this.gear = 1;
    this.rpm01 = IDLE;
    this.throttle = 0;
    this.brake = 0;
    this.abs = false;
    this.odometer = 0;
    this.shiftHold = 0;
  }

  private cornerSpeed(distance: number, lateralG: number): number {
    const k = Math.abs(this.road.curvatureAt(distance));
    return Math.sqrt(lateralG / Math.max(k, 1e-4));
  }

  step(dt: number): void {
    this.time += dt;
    const sport = this.mode.toLowerCase() === 'sport' && !this.autopilot;
    const vMax = this.autopilot ? 21 : sport ? 58 : 36;
    const lateralG = this.autopilot ? 3.2 : sport ? 9.5 : 5.5;
    const brakeG = this.autopilot ? 4 : sport ? 10.5 : 6;

    // look ahead: the highest speed from which every corner ahead can still be made
    let target = vMax;
    for (let look = 0; look <= 220; look += 6) {
      const corner = this.cornerSpeed(this.distance + look, lateralG);
      const allowed = Math.sqrt(corner * corner + 2 * brakeG * 0.82 * look);
      if (allowed < target) target = allowed;
    }
    target *= 1 - 0.12 * this.damage01;

    const error = target - this.speed;
    let accel: number;
    if (error >= 0) {
      const available = (sport ? 9.2 : 5.2) * (1 - Math.pow(this.speed / 82, 1.5)) * (this.shiftHold > 0 ? 0.15 : 1);
      accel = Math.min(available, error * 2.2);
      this.throttle = Math.min(1, Math.max(0, accel / Math.max(0.5, available)));
      this.brake = 0;
    } else {
      accel = Math.max(-brakeG, error * 3.2);
      this.throttle = 0;
      this.brake = Math.min(1, -accel / brakeG);
    }
    this.abs = this.brake > 0.86 && this.speed > 9;
    this.speed = Math.max(0, this.speed + accel * dt);
    this.distance = (this.distance + this.speed * dt) % this.road.length;
    this.odometer += this.speed * dt;

    // gearbox
    if (this.shiftHold > 0) this.shiftHold -= dt;
    const top = GEAR_TOP[this.gear] ?? 73;
    let revs = IDLE + (1 - IDLE) * (this.speed / top);
    if (this.shiftHold <= 0) {
      // sport holds each gear to the limit; comfort and autopilot shift up early
      const upAt = sport ? 0.93 : 0.6;
      const downAt = sport ? (this.brake > 0.2 ? 0.8 : 0.56) : 0.36;
      if (revs > upAt && this.gear < GEAR_TOP.length - 1) {
        this.gear++;
        this.shiftHold = 0.14;
      } else if (this.gear > 1) {
        const lower = GEAR_TOP[this.gear - 1] ?? 17.5;
        const downRevs = IDLE + (1 - IDLE) * (this.speed / lower);
        if (downRevs < downAt) {
          this.gear--;
          this.shiftHold = 0.1;
        }
      }
      revs = IDLE + (1 - IDLE) * (this.speed / (GEAR_TOP[this.gear] ?? 73));
    }
    // a little load-dependent flutter so the needle is alive
    const flutter = 0.006 * Math.sin(this.time * 31) * this.throttle;
    this.rpm01 = Math.min(1, Math.max(IDLE, revs + flutter));
  }

  /** Advance by `seconds` in fixed 1/120 s steps (deterministic). */
  advance(seconds: number): void {
    const steps = Math.max(0, Math.round(seconds * 120));
    for (let i = 0; i < steps; i++) this.step(1 / 120);
  }

  snapshot(): SimSnapshot {
    const sample = this.road.sample(this.distance);
    const curvature = sample.curvature;
    // the car sits in the right-hand lane and yaws a touch into the corner
    const lateral = LANE_OFFSET + 0.18 * Math.sin(this.time * 0.7);
    const slip = Math.max(-0.05, Math.min(0.05, -curvature * this.speed * 0.045));
    const heading = Math.atan2(sample.tangent.z, sample.tangent.x) + slip;
    return {
      time: this.time,
      position: {
        x: sample.position.x + sample.right.x * lateral,
        y: 0,
        z: sample.position.z + sample.right.z * lateral,
      },
      headingRad: heading,
      speedMps: this.speed,
      gear: this.speed < 0.3 && this.throttle === 0 ? 0 : this.gear,
      rpm01: this.rpm01,
      mode: this.autopilot ? 'Comfort' : this.mode,
      abs: this.abs,
      autopilot: this.autopilot,
      damage01: this.damage01,
      routeDistance: this.distance,
      throttle: this.throttle,
      brake: this.brake,
      curvature,
      lateral,
    };
  }
}
