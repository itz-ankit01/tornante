import { beforeAll, it } from 'vitest';
import { coupeSpec, init, kmh, rig, seconds } from './rig';

beforeAll(init);

it('coupe launch trace (sport)', () => {
  const r = rig(coupeSpec(), { mode: 'sport' });
  r.tick({}, seconds(1));
  const rows: string[] = [];
  for (let i = 0; i < 360; i++) {
    r.tick({ throttle: 1 });
    const t = r.car.telemetry();
    if (i < 40 || i % 12 === 0) rows.push(`${(i / 120).toFixed(3)} v=${t.speedMps.toFixed(2)} a=${t.longitudinalAccel.toFixed(2)} rpm=${t.rpm.toFixed(0)} g=${t.gear} load=${t.engineLoad.toFixed(2)} tc=${t.tc ? 1 : 0} slipR=${t.wheelSlipRatio[2].toFixed(3)},${t.wheelSlipRatio[3].toFixed(3)} w=${t.wheelSpeed[2].toFixed(1)} loadR=${t.wheelLoad[2].toFixed(0)} loadF=${t.wheelLoad[0].toFixed(0)} hold=${t.hold ? 1 : 0}`);
  }
  console.log(rows.join('\n'));
});

it('coupe brake trace (comfort)', () => {
  const r = rig(coupeSpec(), { mode: 'comfort' });
  r.tick({}, seconds(1));
  r.until(() => r.car.state().speedMps >= 100 / 3.6, { throttle: 1 }, 20);
  r.tick({}, 6);
  const rows: string[] = [];
  let pv = r.car.state().speedMps;
  for (let i = 0; i < 120; i++) {
    r.tick({ brake: 1 });
    const t = r.car.telemetry();
    const v = r.car.state().speedMps;
    rows.push(`${(i / 120).toFixed(3)} v=${kmh(v).toFixed(1)} dec=${((pv - v) * 120).toFixed(1)} g=${t.gear} abs=${t.abs ? 1 : 0}${t.absPulse ? '*' : ' '} slip=${t.wheelSlipRatio.map((s) => s.toFixed(2)).join(',')} w=${t.wheelSpeed.map((s) => s.toFixed(0)).join(',')} load=${t.wheelLoad.map((s) => s.toFixed(0)).join(',')}`);
    pv = v;
  }
  console.log(rows.join('\n'));
});
