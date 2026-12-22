import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { PHYSICS_DT } from '../../../src/app/types';
import { coupeSpec, HYPERCAR_SPEC, init, kmh, rig, seconds } from './rig';
import { createSlopePhysics, createStraightRoad } from '../fixtures';

beforeAll(init);

for (const [name, spec] of [['coupe', coupeSpec()], ['hypercar', HYPERCAR_SPEC]] as const) {
  it(`${name}: top speed, coast, creep`, () => {
    const r = rig(spec);
    r.tick({}, seconds(1));
    let vmax = 0, tTop = 0;
    const marks: string[] = [];
    let next = 50;
    for (let i = 0; i < seconds(90); i++) {
      r.tick({ throttle: 1 });
      const v = r.car.state().speedMps;
      if (kmh(v) >= next) { marks.push(`${next}@${(i / 120).toFixed(1)}s`); next += 50; }
      if (v > vmax + 1e-4) { vmax = v; tTop = i / 120; }
    }
    const tel = r.car.telemetry();
    console.log(name, 'top speed', kmh(vmax).toFixed(1), 'km/h reached at', tTop.toFixed(1), 's; gear', tel.gear, 'rpm', tel.rpm.toFixed(0), 'x', r.car.state().position.x.toFixed(0), 'z', r.car.state().position.z.toFixed(2), 'y', r.car.state().position.y.toFixed(3), 'wheels', tel.wheelsInContact, marks.join(' '));
    // coast down: lift at top speed
    const gears: string[] = [];
    let g = tel.gear;
    const t0 = r.t;
    const coast: string[] = [];
    let nextV = Math.floor(kmh(r.car.state().speedMps) / 50) * 50;
    while (r.t - t0 < 240 && r.car.state().speedMps > 0.2) {
      r.tick({});
      const t = r.car.telemetry();
      if (t.gear !== g) { gears.push(`${g}>${t.gear}@${t.speedKmh.toFixed(0)}`); g = t.gear; }
      if (t.speedKmh <= nextV) { coast.push(`${nextV}@${(r.t - t0).toFixed(0)}s`); nextV -= 50; }
      if (r.t - t0 > 120 && Math.abs(t.longitudinalAccel) < 0.002) break;
    }
    const t = r.car.telemetry();
    console.log(name, 'coast:', coast.join(' '), '| downshifts', gears.join(' '), '| settles at', t.speedKmh.toFixed(2), 'km/h rpm', t.rpm.toFixed(0), 'gear', t.gear, 'hold', t.hold, 'after', (r.t - t0).toFixed(0), 's');
    // brake to a stop, release: hold; tap throttle, release: creep
    r.until(() => r.car.state().speedMps < 0.05, { brake: 0.5 }, 10);
    r.tick({}, seconds(2));
    console.log(name, 'after stop+release: v', r.car.state().speedMps.toFixed(4), 'hold', r.car.telemetry().hold, 'gear', r.car.telemetry().gear);
    r.tick({ throttle: 0.3 }, seconds(0.6));
    const vTap = r.car.state().speedMps;
    r.tick({}, seconds(12));
    console.log(name, 'tap → v', vTap.toFixed(2), '→ creep', kmh(r.car.state().speedMps).toFixed(2), 'km/h rpm', r.car.telemetry().rpm.toFixed(0), 'gear', r.car.telemetry().gear);
    // reverse
    r.until(() => r.car.state().speedMps < 0.05, { brake: 0.6 }, 10);
    r.tick({ brake: 1 }, seconds(4));
    console.log(name, 'reverse: v', r.car.state().speedMps.toFixed(2), 'gear', r.car.telemetry().gear, 'rpm', r.car.telemetry().rpm.toFixed(0));
    r.tick({ throttle: 1 }, seconds(3));
    console.log(name, 'then forward: v', r.car.state().speedMps.toFixed(2), 'gear', r.car.telemetry().gear);
  });

  it(`${name}: parked on slopes`, () => {
    for (const grade of [0.05, 0.15, -0.1]) {
      for (const cross of [0, 0.06]) {
        const physics = createSlopePhysics(RAPIER, grade, cross);
        const r = rig(spec, { physics, road: createStraightRoad(3000, 3.2, 0, grade) });
        r.tick({}, seconds(3));
        const p0 = r.car.state().position;
        r.tick({}, seconds(20));
        const p1 = r.car.state().position;
        console.log(name, `grade ${grade} cross ${cross}: moved ${(Math.hypot(p1.x - p0.x, p1.y - p0.y, p1.z - p0.z) * 1000).toFixed(2)} mm in 20 s; hold ${r.car.telemetry().hold} wheels ${r.car.telemetry().wheelsInContact}`);
      }
    }
  });
}
void PHYSICS_DT;
