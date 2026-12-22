import { beforeAll, it } from 'vitest';
import { type Controls, NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { rotate } from '../../../src/car/math';
import type { DriveModeId } from '../../../src/car/modes';
import { coupeSpec, init, kmh, rig as baseRig, seconds } from './rig';
import { createStraightRoad } from '../fixtures';

beforeAll(init);
const deg = (r: number): number => (r * 180) / Math.PI;

for (const mode of ['sport', 'track'] as DriveModeId[]) {
  it(`coupe ${mode}: power-on in a bend, steering held`, () => {
    const r = baseRig(coupeSpec(), { mode, road: createStraightRoad(79000, 30000) });
    const v0 = 70 / 3.6;
    r.tick({}, seconds(0.5));
    r.until(() => r.car.state().speedMps >= v0, { throttle: 1 }, 60);
    let integral = 0.2;
    for (let i = 0; i < seconds(4); i++) {
      const v = r.car.state().speedMps;
      const err = v0 - v;
      integral = Math.max(0, Math.min(1, integral + err * 0.4 * PHYSICS_DT));
      r.tick({ ...NEUTRAL_CONTROLS, throttle: Math.max(0, Math.min(1, integral + err * 0.5)), steer: Math.min(0.6, i / 80) });
    }
    const rows: string[] = [];
    for (let i = 0; i < seconds(4); i++) {
      const c: Controls = { ...NEUTRAL_CONTROLS, steer: 0.6, throttle: 1 };
      r.tick(c);
      if (i % 12 === 0) {
        const s = r.car.state();
        const t = r.car.telemetry();
        const right = rotate(s.quaternion, { x: 0, y: 0, z: 1 });
        const vR = s.linearVelocity.x * right.x + s.linearVelocity.y * right.y + s.linearVelocity.z * right.z;
        rows.push(`${(i / 120).toFixed(2)} v=${kmh(s.speedMps).toFixed(0)} g=${t.gear} rpm=${t.rpm.toFixed(0)} load=${t.engineLoad.toFixed(2)} tc=${t.tc ? 1 : 0} esc=${t.esc ? 1 : 0} β=${deg(Math.atan2(-vR, Math.abs(s.speedMps))).toFixed(1)} yaw=${deg(t.yawRate).toFixed(0)} δ=${deg(t.steerAngle).toFixed(1)} assist=${deg(t.steerAssist).toFixed(1)} slipR=${t.wheelSlipRatio[2].toFixed(2)},${t.wheelSlipRatio[3].toFixed(2)} slipA=${deg(t.wheelSlipAngle[0]).toFixed(1)},${deg(t.wheelSlipAngle[2]).toFixed(1)},${deg(t.wheelSlipAngle[3]).toFixed(1)} n=${t.wheelSlip.map((x) => x.toFixed(1)).join(',')}`);
      }
    }
    console.log(rows.join('\n'));
  });
}
