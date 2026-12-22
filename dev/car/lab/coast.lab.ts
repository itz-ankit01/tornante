import { beforeAll, it } from 'vitest';
import { createStraightRoad } from '../fixtures';
import { coupeSpec, init, kmh, rig, seconds } from './rig';

beforeAll(init);

it('coast on leaves vs road', () => {
  for (const hw of [20000, 0.1]) {
    const r = rig(coupeSpec(), { mode: 'sport', road: createStraightRoad(58000, hw) });
    r.tick({}, seconds(1));
    r.until(() => r.car.state().speedMps >= 80 / 3.6, { throttle: 1 }, 30);
    const rows: string[] = [];
    for (let k = 0; k < 6; k++) {
      const v0 = r.car.state().speedMps;
      r.tick({}, seconds(0.5));
      const t = r.car.telemetry();
      rows.push(`dec ${((v0 - r.car.state().speedMps) / 0.5).toFixed(2)} v ${kmh(t.speedMps).toFixed(0)} gear ${t.gear} rpm ${t.rpm.toFixed(0)} surf ${t.wheelSurface.join(',')} load ${t.engineLoad.toFixed(2)} slipR ${t.wheelSlipRatio.map((x) => x.toFixed(3)).join(',')} z ${r.car.state().position.z.toFixed(2)}`);
    }
    console.log(`halfWidth ${hw}\n` + rows.join('\n'));
  }
});
