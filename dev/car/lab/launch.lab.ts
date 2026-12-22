// Full throttle from rest with the W key alone (no steering): does the car go straight?
// Flat straight road, each drive mode, the M4 and the stand-in coupe.
import { beforeAll, it } from 'vitest';
import { PHYSICS_DT } from '../../../src/app/types';
import type { DriveModeId } from '../../../src/car/modes';
import { DEFAULT_INPUT_TUNING } from '../../../src/input';
import { ramp } from '../../../src/input/filters';
import { coupeSpec, init, kmh, m4Spec, rig } from './rig';

beforeAll(init);

it('launch', () => {
  const T = DEFAULT_INPUT_TUNING;
  for (const [name, spec] of [['m4', m4Spec()], ['coupe', coupeSpec()]] as const) {
    for (const mode of ['comfort', 'sport', 'track'] as DriveModeId[]) {
      const r = rig(spec, { mode });
      r.tick({}, 120);
      const q0 = r.car.state().quaternion;
      const yaw = (): number => {
        const q = r.car.state().quaternion;
        // heading of the car's +X axis about Y
        const fx = 1 - 2 * (q.y * q.y + q.z * q.z);
        const fz = 2 * (q.x * q.z - q.w * q.y);
        return Math.atan2(-fz, fx);
      };
      const yaw0 = yaw();
      let throttle = 0;
      const rows: string[] = [];
      for (let i = 0; i <= 8 / PHYSICS_DT; i++) {
        throttle = ramp(throttle, 1, T.throttleRise, T.throttleFall, PHYSICS_DT);
        r.tick({ throttle });
        if (i % Math.round(1 / PHYSICS_DT) === 0) {
          const t = r.car.telemetry();
          rows.push(`${(i * PHYSICS_DT).toFixed(0)}s ${kmh(r.car.state().speedMps).toFixed(0)}km/h yaw ${(((yaw() - yaw0) * 180) / Math.PI).toFixed(1)}° g${t.gear} ${t.rpm.toFixed(0)}rpm`);
        }
      }
      void q0;
      console.log(`${name.padEnd(6)} ${mode.padEnd(7)} ${rows.join(' | ')}`);
    }
  }
});
