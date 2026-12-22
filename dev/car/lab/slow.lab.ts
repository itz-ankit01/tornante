import { beforeAll, it } from 'vitest';
import { createStraightRoad } from '../fixtures';
import { coupeSpec, HYPERCAR_SPEC, init, kmh, rig, seconds } from './rig';

beforeAll(init);
const deg = (r: number): number => (r * 180) / Math.PI;

it('parking-speed manoeuvres', () => {
  for (const spec of [coupeSpec(), HYPERCAR_SPEC]) {
    // full-lock circle on the idle creep and on a light throttle
    for (const throttle of [0, 0.12]) {
      const r = rig(spec, { road: createStraightRoad(79000, 30000) });
      r.tick({}, seconds(1));
      r.tick({ throttle: 0.3 }, seconds(0.5));
      let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9, maxSlip = 0, maxYawJerk = 0, prevYaw = 0, vSum = 0, n = 0;
      r.tick({ throttle, steer: 1 }, seconds(4));
      prevYaw = r.car.telemetry().yawRate;
      for (let i = 0; i < seconds(30); i++) {
        r.tick({ throttle, steer: 1 });
        const s = r.car.state();
        minX = Math.min(minX, s.position.x); maxX = Math.max(maxX, s.position.x);
        minZ = Math.min(minZ, s.position.z); maxZ = Math.max(maxZ, s.position.z);
        const t = r.car.telemetry();
        maxSlip = Math.max(maxSlip, ...t.wheelSlip);
        maxYawJerk = Math.max(maxYawJerk, Math.abs(t.yawRate - prevYaw) * 120);
        prevYaw = t.yawRate;
        vSum += s.speedMps; n++;
      }
      const t = r.car.telemetry();
      console.log(`${spec.id} full lock, throttle ${throttle}: circle ${(maxX - minX).toFixed(2)} × ${(maxZ - minZ).toFixed(2)} m (centre path), mean speed ${kmh(vSum / n).toFixed(1)} km/h, steer ${deg(t.steerAngle).toFixed(1)}° wheels ${r.car.state().wheels.slice(0, 2).map((w) => deg(w.steering).toFixed(1)).join('/')}, max tyre slip ${maxSlip.toFixed(2)}, max yaw accel ${maxYawJerk.toFixed(2)} rad/s², gear ${t.gear} rpm ${t.rpm.toFixed(0)}`);
    }
    // reverse in an arc, then stop
    const r = rig(spec, { road: createStraightRoad(79000, 30000) });
    r.tick({}, seconds(1));
    let turned = 0, yawAtOneSecond = 0, maxYawStep = 0, prevRate = 0, maxSlipRev = 0;
    for (let i = 0; i < seconds(5); i++) {
      r.tick({ brake: 0.5, steer: 1 });
      const t = r.car.telemetry();
      turned += t.yawRate / 120;
      if (i === seconds(1.5)) yawAtOneSecond = t.yawRate;
      if (i > 0) maxYawStep = Math.max(maxYawStep, Math.abs(t.yawRate - prevRate) * 120);
      prevRate = t.yawRate;
      maxSlipRev = Math.max(maxSlipRev, ...t.wheelSlip);
    }
    console.log(`${spec.id} reversing 5 s with LEFT lock: speed ${r.car.state().speedMps.toFixed(2)} m/s, yaw rate at 1.5 s ${yawAtOneSecond.toFixed(3)} rad/s (negative = nose swings right, as it must), turned ${deg(turned).toFixed(0)}°, max yaw accel ${maxYawStep.toFixed(2)} rad/s², max tyre slip ${maxSlipRev.toFixed(2)}, gear ${r.car.telemetry().gear}`);
    r.tick({ throttle: 0.4 }, seconds(1.2));
    console.log(`   throttle in reverse brakes then selects drive: speed ${r.car.state().speedMps.toFixed(2)} gear ${r.car.telemetry().gear}`);
    r.tick({ throttle: 0.4 }, seconds(1.5));
    console.log(`   1.5 s later: speed ${r.car.state().speedMps.toFixed(2)} gear ${r.car.telemetry().gear}`);
    // stand still with the wheel turned lock to lock: nothing moves
    const s = rig(spec);
    s.tick({}, seconds(1));
    const p0 = { ...s.car.state().position };
    for (let k = 0; k < 6; k++) s.tick({ steer: k % 2 ? 1 : -1 }, seconds(0.6));
    const p1 = s.car.state().position;
    console.log(`   steering lock to lock at rest moved the car ${(Math.hypot(p1.x - p0.x, p1.z - p0.z) * 1000).toFixed(2)} mm`);
  }
});
