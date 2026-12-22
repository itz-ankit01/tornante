// What stands beside the lake road at given distances: every roadside collider box within reach,
// with how far its nearest face is from the centre line and how it is turned against the road.
//   LB_AT=112,242 LB_SIDE=-1 dev/car/lab/run.sh lakeboxes
import { it } from 'vitest';
import { lakeColliders } from './lakeworld';
import { deg, env } from './scrape';

it('lakeboxes', () => {
  const { road, boxes } = lakeColliders();
  const at = (env('LB_AT') ?? '112,242').split(',').map(Number);
  const side = Number(env('LB_SIDE') ?? -1);
  const reach = Number(env('LB_REACH') ?? 14);
  const rows: string[] = [`road half width ${road.halfWidth}`];
  for (const d0 of at) {
    rows.push(`around ${d0} m (side ${side}):`);
    const found: { d: number; line: string }[] = [];
    for (const b of boxes) {
      const c = { x: b.center[0], y: b.center[1], z: b.center[2] };
      const fix = road.closest(c, d0);
      if (Math.abs(fix.distance - d0) > reach || Math.sign(fix.lateral) !== side || Math.abs(fix.lateral) > road.halfWidth + 6) continue;
      const s = road.sample(fix.distance);
      // the box's axes in world space
      const [qx, qy, qz, qw] = b.quat;
      const axis = (v: [number, number, number]): [number, number, number] => {
        // rotate v by the quaternion
        const [vx, vy, vz] = v;
        const ix = qw * vx + qy * vz - qz * vy, iy = qw * vy + qz * vx - qx * vz, iz = qw * vz + qx * vy - qy * vx, iw = -qx * vx - qy * vy - qz * vz;
        return [ix * qw + iw * -qx + iy * -qz - iz * -qy, iy * qw + iw * -qy + iz * -qx - ix * -qz, iz * qw + iw * -qz + ix * -qy - iy * -qx];
      };
      const ex = axis([1, 0, 0]), ey = axis([0, 1, 0]), ez = axis([0, 0, 1]);
      // nearest lateral reach of the box toward the road: project its 8 corners onto the road's right
      let inner = Infinity, top = -Infinity, bottom = Infinity;
      for (const sx of [-1, 1]) for (const sy of [-1, 1]) for (const sz of [-1, 1]) {
        const p = { x: c.x + ex[0] * b.half[0] * sx + ey[0] * b.half[1] * sy + ez[0] * b.half[2] * sz, y: c.y + ex[1] * b.half[0] * sx + ey[1] * b.half[1] * sy + ez[1] * b.half[2] * sz, z: c.z + ex[2] * b.half[0] * sx + ey[2] * b.half[1] * sy + ez[2] * b.half[2] * sz };
        const lat = (p.x - s.position.x) * s.right.x + (p.z - s.position.z) * s.right.z;
        inner = Math.min(inner, Math.abs(lat));
        top = Math.max(top, p.y - s.position.y);
        bottom = Math.min(bottom, p.y - s.position.y);
      }
      // the longest horizontal axis against the road's tangent
      const long = b.half[0] >= b.half[2] ? ex : ez;
      const yaw = Math.atan2(long[0] * s.tangent.z - long[2] * s.tangent.x, long[0] * s.tangent.x + long[2] * s.tangent.z);
      const yawFold = ((deg(yaw) + 270) % 180) - 90;
      found.push({ d: fix.distance, line: `  ${b.kind.padEnd(9)} d ${fix.distance.toFixed(1).padStart(6)} centre lat ${fix.lateral.toFixed(2).padStart(6)} nearest ${inner.toFixed(2)} m  height ${bottom.toFixed(2)}..${top.toFixed(2)} m  half ${b.half.map((h) => h.toFixed(2)).join('×')}  turned ${yawFold.toFixed(0)}° to the road` });
    }
    found.sort((a, b) => a.d - b.d);
    rows.push(...found.map((f) => f.line));
  }
  console.log(rows.join('\n'));
});
