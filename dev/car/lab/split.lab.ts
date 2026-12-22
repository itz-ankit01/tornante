import { beforeAll, it } from 'vitest';
import { rotate } from '../../../src/car/math';
import { coupeSpec, init, kmh, rig, seconds } from './rig';

beforeAll(init);
const deg = (r: number): number => (r * 180) / Math.PI;

it('split-mu braking trace (comfort)', () => {
  const r = rig(coupeSpec(), { mode: 'comfort' });
  const heading = (): number => { const f = rotate(r.car.state().quaternion, { x: 1, y: 0, z: 0 }); return Math.atan2(-f.z, f.x); };
  const line = (zt: number): number => Math.max(-1, Math.min(1, 0.35 * (r.car.state().position.z - zt) - 5 * heading()));
  r.tick({}, seconds(0.5));
  r.until(() => r.car.state().speedMps >= 100 / 3.6, { throttle: 1 }, 30);
  for (let i = 0; i < seconds(6); i++) r.tick({ throttle: 0.3, steer: line(2.75) });
  const rows: string[] = [];
  for (let i = 0; i < seconds(3) && r.car.state().speedMps > 0.5; i++) {
    r.tick({ brake: 1 });
    if (i % 10 === 0) {
      const t = r.car.telemetry();
      rows.push(`${(i / 120).toFixed(2)} v=${kmh(t.speedMps).toFixed(0)} z=${r.car.state().position.z.toFixed(2)} head=${deg(heading()).toFixed(2)} yaw=${deg(t.yawRate).toFixed(1)} esc=${t.esc ? 1 : 0} abs=${t.abs ? 1 : 0} slipR=${t.wheelSlipRatio.map((x) => x.toFixed(2)).join(',')} slipA=${t.wheelSlipAngle.map((x) => deg(x).toFixed(1)).join(',')} load=${t.wheelLoad.map((x) => x.toFixed(0)).join(',')} n=${t.wheelSlip.map((x) => x.toFixed(1)).join(',')}`);
    }
  }
  console.log(rows.join('\n'));
});
