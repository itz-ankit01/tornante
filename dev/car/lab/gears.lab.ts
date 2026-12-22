import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { PHYSICS_DT } from '../../../src/app/types';
import type { DriveModeId } from '../../../src/car/modes';
import { createSlopePhysics, createStraightRoad } from '../fixtures';
import { coupeSpec, HYPERCAR_SPEC, init, kmh, rig, seconds } from './rig';

beforeAll(init);

for (const [name, spec] of [['coupe', coupeSpec()], ['hypercar', HYPERCAR_SPEC]] as const) {
  it(`${name}: steady climbs`, () => {
    for (const mode of ['comfort', 'sport'] as DriveModeId[]) {
      for (const grade of [0.04, 0.08, 0.12, 0.18]) {
        for (const throttle of [0.25, 0.4, 0.6, 1.0]) {
          const physics = createSlopePhysics(RAPIER, grade, 0, 40000);
          const r = rig(spec, { mode, physics, road: createStraightRoad(79000, 3.2, 0, grade) });
          r.tick({}, seconds(1));
          let gear = 1;
          const shifts: string[] = [];
          let late = 0;
          const T = 60;
          for (let i = 0; i < seconds(T); i++) {
            r.tick({ throttle });
            const t = r.car.telemetry();
            if (t.gear !== gear) {
              shifts.push(`${gear}>${t.gear}@${(i / 120).toFixed(1)}s/${t.speedKmh.toFixed(0)}`);
              gear = t.gear;
              if (i / 120 > 25) late++;
            }
          }
          const t = r.car.telemetry();
          if (late > 0 || throttle === 1) console.log(`${name} ${mode} grade ${grade} thr ${throttle}: ends ${t.speedKmh.toFixed(0)} km/h gear ${t.gear} rpm ${t.rpm.toFixed(0)} | late shifts ${late} | ${shifts.slice(-8).join(' ')}`);
        }
      }
    }
  });

  it(`${name}: kickdown, lift, manual`, () => {
    for (const mode of ['comfort', 'sport', 'track'] as DriveModeId[]) {
      const r = rig(spec, { mode });
      r.tick({}, seconds(0.5));
      const log: string[] = [];
      let gear = 1;
      const run = (label: string, secs: number, c: { throttle?: number; brake?: number }): void => {
        const from = r.car.telemetry().gear;
        const seq: string[] = [];
        for (let i = 0; i < seconds(secs); i++) {
          r.tick(c);
          const t = r.car.telemetry();
          if (t.gear !== gear) { seq.push(`${t.gear}@${(i / 120).toFixed(2)}s`); gear = t.gear; }
        }
        const t = r.car.telemetry();
        log.push(`${label}: ${from}→${seq.join(',') || '-'} | ${t.speedKmh.toFixed(0)} km/h rpm ${t.rpm.toFixed(0)}`);
      };
      run('light throttle 0.25 for 25 s', 25, { throttle: 0.25 });
      run('kickdown', 3, { throttle: 1 });
      run('lift 6 s', 6, {});
      run('light again 6 s', 6, { throttle: 0.2 });
      run('brake 0.4 for 2 s', 2, { brake: 0.4 });
      run('coast 3 s', 3, {});
      run('throttle 0.5 8 s', 8, { throttle: 0.5 });
      // manual
      const g0 = r.car.telemetry().gear;
      const okDown = r.car.shiftDown();
      run(`manual down (${okDown}) hold 0.3 thr 2 s`, 2, { throttle: 0.3 });
      const okDown2 = r.car.shiftDown();
      const okDown3 = r.car.shiftDown();
      run(`manual down x2 (${okDown2},${okDown3}) 1 s`, 1, { throttle: 0.3 });
      const manualAt = r.t;
      let back = -1;
      for (let i = 0; i < seconds(14); i++) { r.tick({ throttle: 0.3 }); if (back < 0 && !r.car.telemetry().manualShift) back = r.t - manualAt; if (r.car.telemetry().gear !== gear) gear = r.car.telemetry().gear; }
      log.push(`automatic again after ${back.toFixed(2)} s; from gear ${g0}; now ${r.car.telemetry().gear}`);
      const up = [r.car.shiftUp(), r.car.shiftUp(), r.car.shiftUp(), r.car.shiftUp(), r.car.shiftUp(), r.car.shiftUp(), r.car.shiftUp(), r.car.shiftUp()];
      log.push(`8 shiftUp requests in a row: ${up.join(',')} gear ${r.car.telemetry().gear}`);
      console.log(`${name} ${mode}\n   ` + log.join('\n   '));
    }
  });
}
void PHYSICS_DT; void kmh;
