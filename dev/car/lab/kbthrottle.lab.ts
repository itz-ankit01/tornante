// Holding a speed with the W key alone (pressed or not, through the input lane's ramp): how busy
// are the gearbox and the engine? Flat straight road, each mode, both cars.
import { beforeAll, it } from 'vitest';
import { PHYSICS_DT } from '../../../src/app/types';
import type { DriveModeId } from '../../../src/car/modes';
import { DEFAULT_INPUT_TUNING } from '../../../src/input';
import { ramp } from '../../../src/input/filters';
import { createStraightRoad } from '../fixtures';
import { coupeSpec, HYPERCAR_SPEC, init, kmh, rig } from './rig';

beforeAll(init);

it('keyboard cruise', () => {
  const T = DEFAULT_INPUT_TUNING;
  for (const spec of [coupeSpec(), HYPERCAR_SPEC]) {
    for (const mode of ['comfort', 'sport', 'track'] as DriveModeId[]) {
      for (const target of [60, 90, 120]) {
        const r = rig(spec, { mode, road: createStraightRoad(79000, 30000) });
        r.tick({}, 60);
        let throttle = 0, key = 0, shifts = 0, lastGear = 1, t = 0, presses = 0, held = 0;
        let minRpm = 1e9, maxRpm = 0, sumRpm = 0, n = 0, maxAcc = 0, minAcc = 0, sumJerk = 0, prevAcc = 0, gearTime: Record<number, number> = {};
        const log: string[] = [];
        while (t < 75) {
          const v = r.car.state().speedMps;
          // a driver holding a speed: on the key below the target, off it above, with a human's 0.25 s of delay
          const want = v < target / 3.6 - 0.6 ? 1 : v > target / 3.6 + 0.4 ? 0 : key;
          if (want !== key) { if (want === 1) presses++; key = want; }
          throttle = ramp(throttle, key, T.throttleRise, T.throttleFall, PHYSICS_DT);
          r.tick({ throttle });
          t += PHYSICS_DT;
          const tel = r.car.telemetry();
          if (t > 15) {
            if (key) held++;
            if (tel.gear !== lastGear) { shifts++; if (log.length < 14) log.push(`${lastGear}>${tel.gear}@${t.toFixed(1)}s`); }
            minRpm = Math.min(minRpm, tel.rpm); maxRpm = Math.max(maxRpm, tel.rpm); sumRpm += tel.rpm; n++;
            maxAcc = Math.max(maxAcc, tel.longitudinalAccel); minAcc = Math.min(minAcc, tel.longitudinalAccel);
            sumJerk += Math.abs(tel.longitudinalAccel - prevAcc) / PHYSICS_DT;
            gearTime[tel.gear] = (gearTime[tel.gear] ?? 0) + PHYSICS_DT;
          } else presses = 0;
          lastGear = tel.gear;
          prevAcc = tel.longitudinalAccel;
        }
        const gears = Object.entries(gearTime).map(([g, s]) => `${g}:${Math.round(s)}s`).join(' ');
        console.log(`${spec.id.padEnd(15)} ${mode.padEnd(7)} hold ${target}: ${shifts} gear changes/min, ${presses} presses/min (key down ${(100 * held / n).toFixed(0)} %), rpm ${minRpm.toFixed(0)}..${maxRpm.toFixed(0)} (mean ${(sumRpm / n).toFixed(0)}), accel ${minAcc.toFixed(1)}..${maxAcc.toFixed(1)} m/s², mean jerk ${(sumJerk / n).toFixed(1)} m/s³, gears ${gears}  ${log.slice(0, 8).join(' ')}`);
      }
    }
  }
});
