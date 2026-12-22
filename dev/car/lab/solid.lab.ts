// What happens when a wheel's suspension ray starts inside a solid, or grazes a wall: a box is
// dropped onto a wheel's hard point of a parked car, and a car is slid sideways into a kerb, a
// low wall and a guard rail.
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { rotate } from '../../../src/car/math';
import { createStraightRoad } from '../fixtures';
import { coupeSpec, HYPERCAR_SPEC, init, kmh, rig, seconds } from './rig';

beforeAll(init);
const deg = (r: number): number => (r * 180) / Math.PI;

function box(physics: { world: RAPIER.World }, x: number, y: number, z: number, hx: number, hy: number, hz: number): void {
  physics.world.createCollider(RAPIER.ColliderDesc.cuboid(hx, hy, hz).setTranslation(x, y, z).setFriction(0.6).setRestitution(0.05));
}

it('a box appears on a wheel of a parked car', () => {
  for (const spec of [coupeSpec(), HYPERCAR_SPEC]) {
    const r = rig(spec, { road: createStraightRoad(79000, 30000) });
    r.tick({}, seconds(1));
    const s0 = r.car.state();
    const c = spec.wheelCentres.FL;
    box(r.physics, s0.position.x + c[0], 1.0, s0.position.z + c[2], 0.15, 1.0, 0.15);
    let maxRise = 0, maxSpeed = 0, maxTilt = 0, bad = false, minWheels = 4;
    for (let i = 0; i < seconds(4); i++) {
      r.tick({});
      const s = r.car.state();
      if (!Number.isFinite(s.position.x + s.position.y + s.position.z + s.speedMps)) bad = true;
      maxRise = Math.max(maxRise, s.position.y);
      maxSpeed = Math.max(maxSpeed, Math.hypot(s.linearVelocity.x, s.linearVelocity.y, s.linearVelocity.z));
      const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
      maxTilt = Math.max(maxTilt, Math.acos(Math.max(-1, Math.min(1, up.y))));
      minWheels = Math.min(minWheels, r.car.telemetry().wheelsInContact);
    }
    const s = r.car.state();
    console.log(`${spec.id}: box on the FL hard point → finite ${!bad}, max rise ${maxRise.toFixed(3)} m, max speed ${maxSpeed.toFixed(2)} m/s, max tilt ${deg(maxTilt).toFixed(1)}°, moved ${(Math.hypot(s.position.x - s0.position.x, s.position.z - s0.position.z)).toFixed(2)} m, final y ${s.position.y.toFixed(3)} speed ${s.speedMps.toFixed(3)} wheels ${r.car.telemetry().wheelsInContact} (min ${minWheels})`);
  }
});

it('sliding sideways into a kerb, a low wall and a rail', () => {
  for (const spec of [coupeSpec(), HYPERCAR_SPEC]) {
    for (const [name, hy, yc, thick] of [['kerb 12 cm', 0.06, 0.06, 0.15], ['low wall 40 cm', 0.2, 0.2, 0.2], ['wall 1 m', 0.5, 0.5, 0.25], ['rail beam 45-75 cm', 0.15, 0.6, 0.05]] as const) {
      for (const speed of [40, 90]) {
        const r = rig(spec, { road: createStraightRoad(79000, 30000), mode: 'track' });
        r.tick({}, seconds(0.5));
        r.until(() => r.car.state().speedMps >= speed / 3.6, { throttle: 1 }, 40);
        const s0 = r.car.state();
        // a long barrier to the right, converging: the car is steered into it at about 12 degrees
        const zWall = s0.position.z + 6;
        box(r.physics, s0.position.x + 400, yc, zWall + thick, 500, hy, thick);
        let maxRise = 0, maxTilt = 0, bad = false, maxUp = 0, minWheels = 4, hits = 0, maxYawRate = 0;
        r.car.onImpact(() => hits++);
        for (let i = 0; i < seconds(6); i++) {
          const t = i / 120;
          r.tick({ throttle: 0.3, steer: t < 0.5 ? -0.6 : 0 });
          const s = r.car.state();
          if (!Number.isFinite(s.position.x + s.position.y + s.position.z + s.speedMps)) bad = true;
          maxRise = Math.max(maxRise, s.position.y);
          maxUp = Math.max(maxUp, s.linearVelocity.y);
          const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
          maxTilt = Math.max(maxTilt, Math.acos(Math.max(-1, Math.min(1, up.y))));
          minWheels = Math.min(minWheels, r.car.telemetry().wheelsInContact);
          maxYawRate = Math.max(maxYawRate, Math.abs(r.car.telemetry().yawRate));
        }
        const s = r.car.state();
        console.log(`${spec.id.padEnd(15)} ${name.padEnd(18)} at ${speed}: finite ${!bad}, impacts ${hits}, max rise ${maxRise.toFixed(2)} m, max up-speed ${maxUp.toFixed(2)} m/s, max tilt ${deg(maxTilt).toFixed(0)}°, max yaw ${maxYawRate.toFixed(2)} rad/s, min wheels ${minWheels}, end z-zWall ${(s.position.z - zWall).toFixed(2)} y ${s.position.y.toFixed(2)} v ${kmh(s.speedMps).toFixed(0)} km/h`);
      }
    }
  }
});
