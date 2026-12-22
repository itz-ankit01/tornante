import { beforeAll, it } from 'vitest';
import { type Controls, NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { rotate } from '../../../src/car/math';
import type { DriveModeId } from '../../../src/car/modes';
import { coupeSpec, init, kmh, rig, seconds } from './rig';

beforeAll(init);
const deg = (r: number): number => (r * 180) / Math.PI;

function beta(r: ReturnType<typeof rig>): number {
  const s = r.car.state();
  const right = rotate(s.quaternion, { x: 0, y: 0, z: 1 });
  const vR = s.linearVelocity.x * right.x + s.linearVelocity.y * right.y + s.linearVelocity.z * right.z;
  return Math.atan2(-vR, Math.abs(s.speedMps) + 1e-6);
}
function heading(r: ReturnType<typeof rig>): number {
  const f = rotate(r.car.state().quaternion, { x: 1, y: 0, z: 0 });
  return Math.atan2(-f.z, f.x);
}

for (const mode of ['comfort', 'sport', 'track'] as DriveModeId[]) {
  it(`coupe ${mode}: run wide onto the leaves at 100 km/h and come back`, () => {
    const r = rig(coupeSpec(), { mode }); // straight road, half width 3.2: asphalt is |z| < 3.2
    r.tick({}, seconds(0.5));
    r.until(() => r.car.state().speedMps >= 100 / 3.6, { throttle: 1 }, 30);
    const log: string[] = [];
    let maxB = 0, maxYaw = 0;
    // constant light throttle; steer right gently until all four wheels are off, hold 2 s, steer back
    let phase = 0;
    let tPhase = r.t;
    const v0 = r.car.state().speedMps;
    let vOff = 0, vBack = 0, zMax = 0;
    for (let i = 0; i < seconds(14); i++) {
      const z = r.car.state().position.z;
      const h = heading(r);
      let steer = 0;
      if (phase === 0) { steer = h > -0.06 ? -0.25 : 0.1; if (z > 4.6) { phase = 1; tPhase = r.t; vOff = r.car.state().speedMps; } }
      else if (phase === 1) { steer = -1.2 * h * 4; if (r.t - tPhase > 2) { phase = 2; tPhase = r.t; vBack = r.car.state().speedMps; } }
      else if (phase === 2) { steer = h < 0.08 ? 0.3 : -0.1; if (z < 2.2) { phase = 3; tPhase = r.t; } }
      else { steer = Math.max(-1, Math.min(1, -(h * 6) - (z - 1.6) * 0.25)); }
      const c: Controls = { ...NEUTRAL_CONTROLS, throttle: 0.25, steer: Math.max(-1, Math.min(1, steer)) };
      r.tick(c);
      maxB = Math.max(maxB, Math.abs(beta(r)));
      maxYaw = Math.max(maxYaw, Math.abs(r.car.telemetry().yawRate));
      zMax = Math.max(zMax, z);
      if (i % 60 === 0) log.push(`${(i / 120).toFixed(1)}s ph${phase} z=${z.toFixed(2)} v=${kmh(r.car.state().speedMps).toFixed(0)} β=${deg(beta(r)).toFixed(1)} yaw=${deg(r.car.telemetry().yawRate).toFixed(1)} surf=${r.car.telemetry().wheelSurface.map((s) => s[0]).join('')} steer=${c.steer.toFixed(2)} esc=${r.car.telemetry().esc ? 1 : 0}`);
    }
    console.log(`${mode}: v0 ${kmh(v0).toFixed(0)} → at edge ${kmh(vOff).toFixed(0)} → after 2 s on leaves ${kmh(vBack).toFixed(0)} km/h; max |β| ${deg(maxB).toFixed(1)}°, max yaw ${deg(maxYaw).toFixed(0)}°/s, widest z ${zMax.toFixed(2)}, end z ${r.car.state().position.z.toFixed(2)} heading ${deg(heading(r)).toFixed(1)}°\n  ` + log.join('\n  '));
  });

  it(`coupe ${mode}: hard braking and hard acceleration with the right wheels on leaves`, () => {
    const line = (r: ReturnType<typeof rig>, zt: number): number => Math.max(-1, Math.min(1, 0.35 * (r.car.state().position.z - zt) - 5 * heading(r)));
    // --- braking ---
    const r = rig(coupeSpec(), { mode });
    r.tick({}, seconds(0.5));
    r.until(() => r.car.state().speedMps >= 100 / 3.6, { throttle: 1 }, 30);
    for (let i = 0; i < seconds(6); i++) r.tick({ throttle: 0.3, steer: line(r, 2.75) }); // right wheels at z = 3.56, left at 1.94
    const x0 = r.car.state().position.x;
    const z0 = r.car.state().position.z;
    const v0 = r.car.state().speedMps;
    let maxB = 0, maxH = 0;
    const t0 = r.t;
    const surf = r.car.telemetry().wheelSurface.join(',');
    while (r.car.state().speedMps > 0.3 && r.t - t0 < 8) {
      r.tick({ brake: 1 });
      if (r.car.state().speedMps > 5) maxB = Math.max(maxB, Math.abs(beta(r)));
      maxH = Math.max(maxH, Math.abs(heading(r)));
    }
    console.log(`${mode} split-mu stop from ${kmh(v0).toFixed(0)}: ${(r.car.state().position.x - x0).toFixed(1)} m, z ${z0.toFixed(2)} → ${r.car.state().position.z.toFixed(2)}, max heading ${deg(maxH).toFixed(1)}°, max |β| ${deg(maxB).toFixed(1)}°, surf ${surf}`);
    // --- acceleration from 30 km/h ---
    const a = rig(coupeSpec(), { mode });
    a.tick({}, seconds(0.5));
    a.until(() => a.car.state().speedMps >= 30 / 3.6, { throttle: 0.5 }, 30);
    for (let i = 0; i < seconds(8); i++) a.tick({ throttle: a.car.state().speedMps < 30 / 3.6 ? 0.25 : 0, steer: line(a, 2.75) });
    const za = a.car.state().position.z;
    let maxHa = 0, maxYaw = 0;
    const ta = a.t;
    while (a.car.state().speedMps < 100 / 3.6 && a.t - ta < 12) {
      a.tick({ throttle: 1 });
      maxHa = Math.max(maxHa, Math.abs(heading(a)));
      maxYaw = Math.max(maxYaw, Math.abs(a.car.telemetry().yawRate));
    }
    console.log(`${mode} split-mu 30-100: ${(a.t - ta).toFixed(2)} s, z ${za.toFixed(2)} → ${a.car.state().position.z.toFixed(2)}, max heading ${deg(maxHa).toFixed(1)}°, max yaw ${deg(maxYaw).toFixed(1)}°/s`);
  });
}
void PHYSICS_DT;
