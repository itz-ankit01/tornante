/**
 * Local frames beside the road for the element builders: a point on one side at an offset, with
 * horizontal "along" and "out" directions. Posts stand plumb (world up); heights are measured
 * from the paved edge, so rails and kerbs follow the road's grade and banking.
 */
import type { RoadSample } from '../../app/types';
import type { V3 } from '../math';
import type { RoadSurface } from '../road-profile';
import type { Side } from '../types';

export const UP: Readonly<V3> = [0, 1, 0];

export interface EdgeFrame {
  /** centre-line distance */
  d: number;
  /** the point `offset` metres out, at the elevation of the paved edge on this side */
  p: V3;
  /** ground elevation at that point */
  ground: number;
  /** unit, horizontal, direction of increasing distance */
  along: V3;
  /** unit, horizontal, away from the road */
  out: V3;
  /** rise per metre along the road */
  grade: number;
  sample: RoadSample;
}

export function edgeFrame(surface: RoadSurface, d: number, side: Side, offset: number): EdgeFrame {
  const s = surface.sample(d);
  const th = Math.hypot(s.tangent.x, s.tangent.z) || 1;
  const rh = Math.hypot(s.right.x, s.right.z) || 1;
  const along: V3 = [s.tangent.x / th, 0, s.tangent.z / th];
  const out: V3 = [(s.right.x / rh) * side, 0, (s.right.z / rh) * side];
  const x = s.position.x + out[0] * offset, z = s.position.z + out[2] * offset;
  const yEdge = surface.edgeHeight(s, side);
  // outside the pavement the ground comes from the world when it is known
  const ground = offset > s.halfWidth && surface.ground ? surface.ground(x, z) : offset > s.halfWidth ? surface.planeHeight(s, side * offset) : yEdge;
  return { d, p: [x, yEdge, z], ground, along, out, grade: s.tangent.y / th, sample: s };
}

/** `origin + along·a + up·y + out·o` in a frame. */
export function place(f: EdgeFrame, a: number, y: number, o: number, origin: Readonly<V3> = f.p): V3 {
  return [origin[0] + f.along[0] * a + f.out[0] * o, origin[1] + y, origin[2] + f.along[2] * a + f.out[2] * o];
}
