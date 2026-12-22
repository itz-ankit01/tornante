import { beforeAll, it } from 'vitest';
import { coupeSpec, HYPERCAR_SPEC, init, kmh, rig, seconds } from './rig';
import type { DriveModeId } from '../../../src/car/modes';

beforeAll(init);

for (const [name, spec] of [['coupe', coupeSpec()], ['hypercar', HYPERCAR_SPEC]] as const) {
  it(`${name}: settle, launch, brake`, () => {
    const s0 = rig(spec);
    s0.tick({}, seconds(3));
    const st = s0.car.state();
    console.log(name, 'settled y', st.position.y.toFixed(4), 'speed', st.speedMps.toFixed(4), 'wheel y', st.wheels.map((w) => w.position.y.toFixed(3)).join(','), 'susp', st.wheels.map((w) => w.suspensionLength.toFixed(3)).join(','), 'loads', s0.car.telemetry().wheelLoad.map((l) => l.toFixed(0)).join(','));
    for (const mode of ['comfort', 'sport', 'track'] as DriveModeId[]) {
      const r = rig(spec, { mode });
      r.tick({}, seconds(1));
      const t0 = r.t;
      let t60 = 0, t100 = 0, t200 = 0, maxSlip = 0, shifts = '';
      let gear = 1;
      const x0 = r.car.state().position.x;
      let x100 = 0;
      while (r.t - t0 < 30) {
        r.tick({ throttle: 1 });
        const tel = r.car.telemetry();
        const v = tel.speedMps;
        if (tel.gear !== gear) { shifts += ` ${gear}>${tel.gear}@${kmh(v).toFixed(0)}(${(r.t - t0).toFixed(2)}s)`; gear = tel.gear; }
        maxSlip = Math.max(maxSlip, tel.wheelSlipRatio[2], tel.wheelSlipRatio[3]);
        if (!t60 && v >= 60 / 3.6) t60 = r.t - t0;
        if (!t100 && v >= 100 / 3.6) { t100 = r.t - t0; x100 = r.car.state().position.x - x0; }
        if (!t200 && v >= 200 / 3.6) { t200 = r.t - t0; break; }
      }
      console.log(`${name} ${mode}: 0-60 ${t60.toFixed(2)} 0-100 ${t100.toFixed(2)} (${x100.toFixed(1)} m) 0-200 ${t200.toFixed(2)} maxSlip ${maxSlip.toFixed(2)} z ${r.car.state().position.z.toFixed(3)} shifts${shifts}`);
      // brake from 100
      const b = rig(spec, { mode });
      b.tick({}, seconds(1));
      b.until(() => b.car.state().speedMps >= 100 / 3.6, { throttle: 1 }, 20);
      b.tick({}, 6);
      const xb = b.car.state().position.x;
      const vb = b.car.state().speedMps;
      let absSteps = 0, steps = 0, minDec = 0;
      const tb = b.t;
      let pv = vb;
      let decs: number[] = [];
      while (b.car.state().speedMps > 0.05 && b.t - tb < 8) {
        b.tick({ brake: 1 });
        steps++;
        if (b.car.telemetry().abs) absSteps++;
        const v = b.car.state().speedMps;
        decs.push((pv - v) * 120);
        pv = v;
      }
      const dist = b.car.state().position.x - xb;
      decs = decs.slice(12, -12);
      const mean = decs.reduce((a, c) => a + c, 0) / decs.length;
      const sd = Math.sqrt(decs.reduce((a, c) => a + (c - mean) ** 2, 0) / decs.length);
      console.log(`${name} ${mode}: brake from ${kmh(vb).toFixed(1)} km/h: ${dist.toFixed(2)} m in ${(b.t - tb).toFixed(2)} s, abs ${(100 * absSteps / steps).toFixed(0)}% cycles ${(b.car as unknown as { }) && ''} mean decel ${mean.toFixed(2)} sd ${sd.toFixed(2)} final v ${b.car.state().speedMps.toFixed(3)} z ${b.car.state().position.z.toFixed(3)}`);
      b.tick({}, seconds(1));
      console.log(`   after release: v ${b.car.state().speedMps.toFixed(4)} hold ${b.car.telemetry().hold} gear ${b.car.telemetry().gear}`);
    }
  });
}
