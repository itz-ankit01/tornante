/**
 * Road distance + lateral offset + heading → a world pose for a traffic car, allocation-free.
 *
 * The car stands on the crowned pavement: its height is the centre line's less the crown at its
 * offset, it leans with the crown's slope there and pitches with the road's grade. Its heading is
 * the road's (reversed for the other direction), turned by its sideways motion and any yaw a hit
 * left it with. Car frame: +X forward, +Y up, +Z right (src/app/types.ts).
 */
import type { RoadPath, Vec3 } from '../app/types';

export interface PoseFrame {
  px: number; py: number; pz: number;
  tx: number; ty: number; tz: number;
  rx: number; rz: number;
  curvature: number;
}

/** A road that can fill a frame without allocating (CatmullRomRoadPath can). */
interface FramedRoad extends RoadPath {
  frameAt?(distance: number, out: PoseFrame & { ux: number; uy: number; uz: number; distance: number }): unknown;
}

export interface Pose {
  /** world position of the car's origin (on the ground under mid-wheelbase) */
  x: number; y: number; z: number;
  /** rotation */
  qx: number; qy: number; qz: number; qw: number;
  /** forward and right unit vectors (world) */
  fx: number; fy: number; fz: number;
  rx: number; ry: number; rz: number;
  /** signed curvature of the path in the car's direction of travel, 1/m (+ = turning left) */
  curvature: number;
}

export const createPose = (): Pose => ({ x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, fx: 1, fy: 0, fz: 0, rx: 0, ry: 0, rz: 1, curvature: 0 });

export class PoseSolver {
  private readonly frame = { px: 0, py: 0, pz: 0, tx: 1, ty: 0, tz: 0, rx: 0, rz: 1, ux: 0, uy: 1, uz: 0, curvature: 0, distance: 0 };

  constructor(
    private readonly road: FramedRoad,
    /** paved half width and the crown's drop at the edge, m */
    private readonly halfWidth: number,
    private readonly crownDrop = 0,
    /**
     * the surface a car stands on at a world point (the world's heightAt): used beyond the paved
     * edge, where a car pushed off the road by a hit would otherwise hang at the pavement's height
     */
    private readonly groundAt?: (x: number, z: number) => number,
  ) {}

  /** height of a car at a world point `lat` metres from the centre line */
  private standHeight(centreY: number, lat: number, x: number, z: number): number {
    const paved = centreY + this.crownAt(lat);
    if (this.groundAt === undefined) return paved;
    const beyond = Math.abs(lat) - this.halfWidth;
    if (beyond <= 0) return paved;
    const ground = this.groundAt(x, z);
    if (!Number.isFinite(ground)) return paved;
    // over the first half metre beyond the edge the car settles from the pavement onto the ground
    const t = Math.min(1, beyond / 0.5);
    return paved + (ground - paved) * t;
  }

  /** the centre-line frame at a distance */
  frameAt(distance: number): Readonly<PoseFrame> {
    const f = this.frame;
    if (this.road.frameAt) {
      this.road.frameAt(distance, f);
      return f;
    }
    const s = this.road.sample(distance);
    f.px = s.position.x; f.py = s.position.y; f.pz = s.position.z;
    f.tx = s.tangent.x; f.ty = s.tangent.y; f.tz = s.tangent.z;
    const h = Math.hypot(f.tx, f.tz) || 1;
    f.rx = -f.tz / h; f.rz = f.tx / h;
    f.curvature = s.curvature;
    return f;
  }

  /** height of the crowned pavement at an offset, relative to the centre line */
  crownAt(lat: number): number {
    const u = Math.min(1, Math.abs(lat) / this.halfWidth);
    return -this.crownDrop * u * u;
  }

  /** where a car at (distance, lat) stands, without turning it (for visibility tests) */
  position(distance: number, lat: number, out: Vec3): Vec3 {
    const f = this.frameAt(distance);
    out.x = f.px + f.rx * lat;
    out.y = f.py + this.crownAt(lat);
    out.z = f.pz + f.rz * lat;
    return out;
  }

  /**
   * The pose of a car: `dir` its direction of travel, `yaw` its heading relative to that
   * direction (+ = left), `pitch` and `roll` extra body motion (+ pitch = nose up, + roll = leaning
   * right), in radians.
   */
  solve(distance: number, lat: number, dir: 1 | -1, yaw: number, pitch: number, roll: number, out: Pose): Pose {
    const f = this.frameAt(distance);
    out.x = f.px + f.rx * lat;
    out.z = f.pz + f.rz * lat;
    out.y = this.standHeight(f.py, lat, out.x, out.z);
    out.curvature = dir * f.curvature;
    // direction of travel along the road, with its grade
    let fx = dir * f.tx, fy = dir * f.ty, fz = dir * f.tz;
    // turn about world up by the yaw (+ = left, i.e. counter-clockwise seen from above)
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    // rotation about +Y by angle a: x' = x cos a + z sin a, z' = -x sin a + z cos a
    const nx = fx * cy + fz * sy;
    const nz = -fx * sy + fz * cy;
    fx = nx;
    fz = nz;
    // grade plus the extra pitch
    const horiz = Math.hypot(fx, fz) || 1;
    const grade = Math.atan2(fy, horiz) + pitch;
    const cg = Math.cos(grade), sg = Math.sin(grade);
    fx = (fx / horiz) * cg;
    fz = (fz / horiz) * cg;
    fy = sg;
    // right: horizontal, perpendicular to forward; then lean by the crown's slope and the roll
    let rx = -fz, rz = fx;
    const rh = Math.hypot(rx, rz) || 1;
    rx /= rh;
    rz /= rh;
    // the crown falls away from the centre line: a car right of it leans right (and left of it, left)
    const slope = this.halfWidth > 0 ? (2 * this.crownDrop * Math.min(Math.abs(lat), this.halfWidth)) / (this.halfWidth * this.halfWidth) : 0;
    // the crown's fall towards the outside, as seen from the car's own right side
    const side = Math.sign(lat) * (rx * f.rx + rz * f.rz);
    const lean = Math.atan(slope) * side + roll;
    const cl = Math.cos(lean), sl = Math.sin(lean);
    // up = right × forward, with right = (rx, 0, rz)
    const upx = -rz * fy;
    const upy = rz * fx - rx * fz;
    const upz = rx * fy;
    // a lean to the right lowers the right side: right' = r cos l - up sin l, up' = up cos l + r sin l
    const Rx = rx * cl - upx * sl, Ry = -upy * sl, Rz = rz * cl - upz * sl;
    const Ux = upx * cl + rx * sl, Uy = upy * cl, Uz = upz * cl + rz * sl;
    out.fx = fx; out.fy = fy; out.fz = fz;
    out.rx = Rx; out.ry = Ry; out.rz = Rz;
    // rotation matrix columns: X = forward, Y = up, Z = right
    quatFromBasis(fx, fy, fz, Ux, Uy, Uz, Rx, Ry, Rz, out);
    return out;
  }
}

/** quaternion of the rotation whose columns are X = (ax, ay, az), Y = (bx, by, bz), Z = (cx, cy, cz) */
function quatFromBasis(ax: number, ay: number, az: number, bx: number, by: number, bz: number, cx: number, cy: number, cz: number, out: Pose): void {
  // m = [[ax, bx, cx], [ay, by, cy], [az, bz, cz]]
  const m00 = ax, m01 = bx, m02 = cx;
  const m10 = ay, m11 = by, m12 = cy;
  const m20 = az, m21 = bz, m22 = cz;
  const trace = m00 + m11 + m22;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    out.qw = 0.25 / s;
    out.qx = (m21 - m12) * s;
    out.qy = (m02 - m20) * s;
    out.qz = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
    out.qw = (m21 - m12) / s;
    out.qx = 0.25 * s;
    out.qy = (m01 + m10) / s;
    out.qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
    out.qw = (m02 - m20) / s;
    out.qx = (m01 + m10) / s;
    out.qy = 0.25 * s;
    out.qz = (m12 + m21) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
    out.qw = (m10 - m01) / s;
    out.qx = (m02 + m20) / s;
    out.qy = (m12 + m21) / s;
    out.qz = 0.25 * s;
  }
  const n = Math.hypot(out.qx, out.qy, out.qz, out.qw) || 1;
  out.qx /= n; out.qy /= n; out.qz /= n; out.qw /= n;
}
