/**
 * Colliders for low upstands beside the carriageway (kerbs, a viaduct's footway, a tunnel's
 * walkway). A 12 cm step is a wall to a low car, and no collider at all lets wheels pass through
 * what the eye sees; so an upstand is a 30° ramp from its foot to its top, and the flat behind it.
 */
import { cross3, madd3, norm3, sub3, type V3 } from '../math';
import { quatFromAxes, type ColliderBox } from '../mesh-builder';

const RAMP_ANGLE = Math.PI / 6;
const SIN = Math.sin(RAMP_ANGLE), COS = Math.cos(RAMP_ANGLE);
/** Thickness of the collider slabs, metres. */
const SLAB = 0.1;
/**
 * How far each slab reaches past its own ends, metres. Neighbouring slabs overlap by twice this,
 * so on a bend or a change of grade, where one slab's end stands a little above the other's top,
 * the raised end lies well inside its neighbour and only its rounded edge (createDressingColliders
 * rounds the kerb boxes' edges) meets a body sliding along the kerb.
 */
const OVERLAP = 0.15;
/**
 * The edge radius createDressingColliders gives the kerb boxes (dressing.ts). The ramp slab
 * reaches this far past its top edge, and further past its foot, so the rounding lies under the
 * pavement at the foot and only begins beyond the top edge: a wheel still meets a plain 30° face.
 */
export const UPSTAND_EDGE_RADIUS = 0.04;

/** Horizontal run of the ramp for an upstand of `height`. */
export const rampRun = (height: number): number => (height * COS) / SIN;

/**
 * The colliders of an upstand between `a` and `b`, two points along its foot at the level of the
 * pavement, standing `height` above them: the ramp, and a flat `top` metres wide behind it when
 * `top` > 0. `out` is the horizontal direction away from the road.
 */
export function upstandColliders(a: Readonly<V3>, b: Readonly<V3>, out: Readonly<V3>, height: number, kind: ColliderBox['kind'], top = 0): ColliderBox[] {
  const along = norm3(sub3(b as V3, a as V3));
  const len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  // square the outward direction to the run, then the up that goes with them
  const od = out[0] * along[0] + out[1] * along[1] + out[2] * along[2];
  const o = norm3([out[0] - along[0] * od, out[1] - along[1] * od, out[2] - along[2] * od]);
  let up = cross3(along, o);
  if (up[1] < 0) up = [-up[0], -up[1], -up[2]];
  const mid: V3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
  const boxes: ColliderBox[] = [];
  // ---- the ramp: its top face runs from the foot up to the top edge
  const slope: V3 = [o[0] * COS + up[0] * SIN, o[1] * COS + up[1] * SIN, o[2] * COS + up[2] * SIN];
  const normal: V3 = [-o[0] * SIN + up[0] * COS, -o[1] * SIN + up[1] * COS, -o[2] * SIN + up[2] * COS];
  const L = height / SIN;
  const ex = cross3(normal, slope);
  // along the slope the slab runs from below the foot (buried) to a little past the top edge
  const low = -(UPSTAND_EDGE_RADIUS + 0.02);
  const high = L + UPSTAND_EDGE_RADIUS;
  boxes.push({
    center: madd3(madd3(mid, slope, (low + high) / 2), normal, -SLAB / 2),
    half: [len / 2 + OVERLAP, SLAB / 2, (high - low) / 2],
    quat: quatFromAxes(ex, normal, slope),
    kind,
  });
  // ---- the flat behind it
  if (top > 0.02) {
    const run = rampRun(height);
    const ex2 = cross3(up, o);
    boxes.push({
      center: madd3(madd3(madd3(mid, o, run + top / 2), up, height - SLAB / 2), along, 0),
      half: [len / 2 + OVERLAP, SLAB / 2, top / 2 + 0.01],
      quat: quatFromAxes(ex2, up, o),
      kind,
    });
  }
  return boxes;
}
