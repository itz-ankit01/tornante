/**
 * Damage on the traffic's cars, as numbers: one dent per car (where the player's car hit it, as
 * deep as the hits add up to) and its four lamp corners. view.ts draws it (the dent as vertex
 * displacement of every near part, dead lamps, scuffed paint). No three.js here.
 *
 * A car moved out of sight to keep the player company (sim.relocate, sim.place) is another car:
 * its damage is cleared then.
 */
import type { Vec3 } from '../app/types';
import type { TrafficVehicleInfo } from './config';

export const TRAFFIC_DAMAGE = Object.freeze({
  /** change of speed that counts as a wreck, m/s (the player's car uses the same scale) */
  wreckDeltaV: 14,
  /** depth per unit of strength, and the deepest dent, metres */
  depthGain: 0.45,
  maxDepth: 0.22,
  /** radius = base + span × strength^0.6, metres (strength of the hits added up) */
  radiusBase: 0.28,
  radiusSpan: 0.34,
  /** a later hit further than this from the dent, and harder than it was, moves the dent there */
  moveAfter: 0.8,
  /** lamps: how much a hit at a corner breaks it, how far its reach goes beyond the dent */
  lampGain: 2.5,
  lampReach: 0.6,
  lampDead: 0.7,
});

/** the world-space dent of one car for drawing: centre, radius, push × depth */
export interface TrafficDentDraw {
  cx: number; cy: number; cz: number; r: number;
  px: number; py: number; pz: number;
}

interface Quat {
  readonly qx: number; readonly qy: number; readonly qz: number; readonly qw: number;
  readonly x: number; readonly y: number; readonly z: number;
}

const clamp01 = (x: number): number => (x <= 0 ? 0 : x >= 1 ? 1 : x);
const smooth = (a: number, b: number, x: number): number => {
  const t = clamp01((x - a) / (b - a));
  return t * t * (3 - 2 * t);
};

/** v rotated by the pose's quaternion (inverse = false) or back (inverse = true) */
function rotate(q: Quat, v: Vec3, inverse: boolean): Vec3 {
  const qx = inverse ? -q.qx : q.qx;
  const qy = inverse ? -q.qy : q.qy;
  const qz = inverse ? -q.qz : q.qz;
  const cx = qy * v.z - qz * v.y;
  const cy = qz * v.x - qx * v.z;
  const cz = qx * v.y - qy * v.x;
  return {
    x: v.x + 2 * (q.qw * cx + (qy * cz - qz * cy)),
    y: v.y + 2 * (q.qw * cy + (qz * cx - qx * cz)),
    z: v.z + 2 * (q.qw * cz + (qx * cy - qy * cx)),
  };
}

export class TrafficDamage {
  /** per car: local dent centre xyz, radius, local push xyz (unit), depth */
  readonly dents: Float32Array;
  /** per car: strength of the hits so far (0 = untouched) */
  readonly strength: Float32Array;
  /** per car: lamps FL, FR, RL, RR, 0..1 broken */
  readonly lamps: Float32Array;
  /** goes up whenever any car's damage changes */
  version = 0;

  constructor(private readonly infos: readonly TrafficVehicleInfo[]) {
    const n = infos.length;
    this.dents = new Float32Array(n * 8);
    this.strength = new Float32Array(n);
    this.lamps = new Float32Array(n * 4);
  }

  get count(): number {
    return this.infos.length;
  }

  /**
   * The player's car hit car `i` (world space): the impulse the player's car got (N s; the traffic
   * car got the opposite), where, and the car's pose then.
   */
  noteHit(i: number, impulseX: number, impulseZ: number, point: Vec3, pose: Quat): boolean {
    const info = this.infos[i];
    if (info === undefined) return false;
    const size = Math.hypot(impulseX, impulseZ);
    if (!(size > 0) || !Number.isFinite(point.x + point.y + point.z)) return false;
    const s = Math.min(1, size / (info.massKg * TRAFFIC_DAMAGE.wreckDeltaV));
    const local = rotate(pose, { x: point.x - pose.x, y: point.y - pose.y, z: point.z - pose.z }, true);
    const pushLocal = rotate(pose, { x: -impulseX / size, y: 0, z: -impulseZ / size }, true);
    // onto the body's outline, on the side the push came from
    const hw = info.widthM / 2;
    const p = {
      x: Math.max(-info.rearM, Math.min(info.frontM, local.x)),
      y: Math.max(0.35, Math.min(info.heightM * 0.7, local.y)),
      z: Math.max(-hw, Math.min(hw, local.z)),
    };
    if (Math.abs(pushLocal.x) >= Math.abs(pushLocal.z)) p.x = pushLocal.x < 0 ? info.frontM : -info.rearM;
    else p.z = pushLocal.z < 0 ? hw : -hw;

    const o = i * 8;
    const d = this.dents;
    const before = this.strength[i] as number;
    const total = Math.min(1, before + s);
    const gap = Math.hypot(p.x - (d[o] as number), p.y - (d[o + 1] as number), p.z - (d[o + 2] as number));
    if (before === 0 || (gap > TRAFFIC_DAMAGE.moveAfter && s > before)) {
      d[o] = p.x;
      d[o + 1] = p.y;
      d[o + 2] = p.z;
      d[o + 4] = pushLocal.x;
      d[o + 5] = pushLocal.y;
      d[o + 6] = pushLocal.z;
    }
    d[o + 3] = TRAFFIC_DAMAGE.radiusBase + TRAFFIC_DAMAGE.radiusSpan * total ** 0.6;
    d[o + 7] = Math.min(TRAFFIC_DAMAGE.maxDepth, (d[o + 7] as number) + TRAFFIC_DAMAGE.depthGain * s);
    this.strength[i] = total;

    // the lamps at the corners near the hit
    const cz = Math.max(0.2, hw - 0.3);
    const corners = [
      [info.frontM - 0.3, -cz],
      [info.frontM - 0.3, cz],
      [-info.rearM + 0.25, -cz],
      [-info.rearM + 0.25, cz],
    ] as const;
    for (let k = 0; k < 4; k++) {
      const c = corners[k] as readonly [number, number];
      const sameEnd = k < 2 ? p.x > 0 : p.x < 0;
      if (!sameEnd) continue;
      const close = 1 - smooth(0, (d[o + 3] as number) + TRAFFIC_DAMAGE.lampReach, Math.hypot(p.x - c[0], p.z - c[1]));
      this.lamps[i * 4 + k] = clamp01((this.lamps[i * 4 + k] as number) + s * TRAFFIC_DAMAGE.lampGain * close);
    }
    this.version++;
    return true;
  }

  clear(i: number): void {
    if ((this.strength[i] ?? 0) === 0) return;
    this.dents.fill(0, i * 8, i * 8 + 8);
    this.lamps.fill(0, i * 4, i * 4 + 4);
    this.strength[i] = 0;
    this.version++;
  }

  clearAll(): void {
    this.dents.fill(0);
    this.lamps.fill(0);
    this.strength.fill(0);
    this.version++;
  }

  /** car `i`'s dent in world space for its pose now (radius 0 when it has none) */
  worldDent(i: number, pose: Quat, out: TrafficDentDraw): TrafficDentDraw {
    const o = i * 8;
    const d = this.dents;
    const depth = d[o + 7] as number;
    if (!(depth > 0)) {
      out.cx = out.cy = out.cz = out.r = out.px = out.py = out.pz = 0;
      return out;
    }
    const c = rotate(pose, { x: d[o] as number, y: d[o + 1] as number, z: d[o + 2] as number }, false);
    const push = rotate(pose, { x: d[o + 4] as number, y: d[o + 5] as number, z: d[o + 6] as number }, false);
    out.cx = pose.x + c.x;
    out.cy = pose.y + c.y;
    out.cz = pose.z + c.z;
    out.r = d[o + 3] as number;
    out.px = push.x * depth;
    out.py = push.y * depth;
    out.pz = push.z * depth;
    return out;
  }
}
