import { beforeAll, it } from 'vitest';
import { type Controls, NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { rotate } from '../../../src/car/math';
import type { DriveModeId } from '../../../src/car/modes';
import type { CarSpec } from '../../../src/car/spec';
import { coupeSpec, HYPERCAR_SPEC, init, kmh, type Rig, rig as baseRig, seconds } from './rig';
import { createStraightRoad } from '../fixtures';

// an endless sheet of asphalt: the surface model only sees tarmac
const rig = (spec: CarSpec, opts: { mode?: DriveModeId } = {}): Rig => baseRig(spec, { ...opts, road: createStraightRoad(79000, 30000) });

beforeAll(init);

const deg = (r: number): number => (r * 180) / Math.PI;

interface Sample { t: number; v: number; yaw: number; beta: number; ay: number; heading: number; z: number; x: number; roll: number; steerAngle: number }

function sample(r: Rig): Sample {
  const s = r.car.state();
  const tel = r.car.telemetry();
  const f = rotate(s.quaternion, { x: 1, y: 0, z: 0 });
  const right = rotate(s.quaternion, { x: 0, y: 0, z: 1 });
  const up = rotate(s.quaternion, { x: 0, y: 1, z: 0 });
  const vF = s.speedMps;
  const vR = s.linearVelocity.x * right.x + s.linearVelocity.y * right.y + s.linearVelocity.z * right.z;
  return {
    t: r.t, v: vF, yaw: tel.yawRate, beta: Math.atan2(-vR, Math.abs(vF) + 1e-6), ay: tel.yawRate * vF,
    heading: Math.atan2(-f.z, f.x), z: s.position.z, x: s.position.x, roll: Math.asin(Math.max(-1, Math.min(1, right.y))) , steerAngle: tel.steerAngle,
  };
  void up;
}

/** Brings the car to `speed` (m/s) on the straight and settles there. */
function cruise(r: Rig, speed: number): void {
  r.tick({}, seconds(0.5));
  r.until(() => r.car.state().speedMps >= speed, { throttle: 1 }, 60);
  hold(r, speed, 2, () => 0);
}

/** Holds `speed` with a simple throttle/brake controller while `steer(t)` runs for `secs`. */
function hold(r: Rig, speed: number, secs: number, steer: (t: number) => number, each?: (s: Sample, c: Controls) => void, pedal?: (t: number) => Partial<Controls> | null): void {
  let integral = 0.2;
  const t0 = r.t;
  for (let i = 0; i < seconds(secs); i++) {
    const v = r.car.state().speedMps;
    const err = speed - v;
    integral = Math.max(0, Math.min(1, integral + err * 0.4 * PHYSICS_DT));
    let c: Controls = { ...NEUTRAL_CONTROLS, throttle: Math.max(0, Math.min(1, integral + err * 0.5)), brake: err < -1.5 ? Math.min(1, (-err - 1.5) * 0.3) : 0, steer: steer(r.t - t0) };
    const over = pedal?.(r.t - t0);
    if (over) c = { ...c, ...over };
    r.tick(c);
    each?.(sample(r), c);
  }
}

const cars: [string, CarSpec][] = [['coupe', coupeSpec()], ['hypercar', HYPERCAR_SPEC]];
const modes: DriveModeId[] = ['comfort', 'sport', 'track'];

for (const [name, spec] of cars) {
  it(`${name}: steady-state cornering (slow steering ramp at 80 and 120 km/h)`, () => {
    for (const mode of modes) {
      for (const speedKmh of [80, 120]) {
        const r = rig(spec, { mode });
        const v = speedKmh / 3.6;
        cruise(r, v);
        const rows: string[] = [];
        let maxAy = 0, maxBeta = 0, maxRoll = 0;
        let lastPrinted = -1;
        hold(r, v, 16, (t) => Math.min(1, t / 14), (s, c) => {
          maxAy = Math.max(maxAy, s.ay);
          maxBeta = Math.max(maxBeta, Math.abs(s.beta));
          maxRoll = Math.max(maxRoll, Math.abs(s.roll));
          const stepIdx = Math.floor(c.steer * 10);
          if (stepIdx > lastPrinted && c.steer > 0.05) {
            lastPrinted = stepIdx;
            const L = r.car.setup.wheelbase;
            const kin = Math.atan((L * s.yaw) / Math.max(s.v, 1));
            rows.push(`steer ${c.steer.toFixed(2)} δ ${deg(s.steerAngle).toFixed(2)}° ay ${(s.ay / 9.81).toFixed(2)}g β ${deg(s.beta).toFixed(1)}° roll ${deg(s.roll).toFixed(1)}° δ-kin ${deg(s.steerAngle - kin).toFixed(2)}° v ${kmh(s.v).toFixed(0)} esc ${r.car.telemetry().esc ? 1 : 0} slip ${r.car.telemetry().wheelSlip.map((x) => x.toFixed(2)).join(',')}`);
          }
        });
        console.log(`${name} ${mode} ${speedKmh} km/h: max ay ${(maxAy / 9.81).toFixed(2)} g, max |β| ${deg(maxBeta).toFixed(1)}°, max roll ${deg(maxRoll).toFixed(1)}°\n   ` + rows.join('\n   '));
      }
    }
  });

  it(`${name}: step steer and double lane change at 100 km/h`, () => {
    for (const mode of modes) {
      // step: keyboard-like ramp to 0.35 in 0.14 s
      const r = rig(spec, { mode });
      const v = 100 / 3.6;
      cruise(r, v);
      let peakYaw = 0, tPeak = 0, t90 = 0, final = 0;
      const series: Sample[] = [];
      hold(r, v, 3, (t) => Math.min(0.35, t * 2.5), (s) => { series.push(s); });
      final = series[series.length - 1]!.yaw;
      for (const s of series) {
        if (Math.abs(s.yaw) > Math.abs(peakYaw)) { peakYaw = s.yaw; tPeak = s.t - series[0]!.t; }
        if (!t90 && Math.abs(s.yaw) >= 0.9 * Math.abs(final)) t90 = s.t - series[0]!.t;
      }
      const maxBeta = Math.max(...series.map((s) => Math.abs(s.beta)));
      console.log(`${name} ${mode} step 0.35: steady yaw ${deg(final).toFixed(1)}°/s (${(final * v / 9.81).toFixed(2)} g), t90 ${t90.toFixed(2)} s, overshoot ${((Math.abs(peakYaw) / Math.abs(final) - 1) * 100).toFixed(0)}% at ${tPeak.toFixed(2)} s, max β ${deg(maxBeta).toFixed(1)}°`);

      // double lane change with key presses through the input-like ramp: left 0.5 s, right 1.0 s, left 0.5 s
      for (const amp of [0.6, 1.0]) {
        const d = rig(spec, { mode });
        cruise(d, v);
        const z0 = d.car.state().position.z;
        let key = 0;
        let steer = 0;
        let maxB = 0, maxYaw = 0, minZ = z0, maxZ = z0;
        const keys = (t: number): number => (t < 0.5 ? 1 : t < 1.5 ? -1 : t < 2.0 ? 1 : 0);
        hold(d, v, 6, (t) => {
          key = keys(t) * amp;
          // the input lane's keyboard ramp: 2.5/s in, 4.5/s centre, 7/s counter
          const rate = key === 0 ? 4.5 : Math.sign(key) !== Math.sign(steer) && steer !== 0 ? 7 : 2.5;
          const dmax = rate * PHYSICS_DT;
          steer += Math.max(-dmax, Math.min(dmax, key - steer));
          return steer;
        }, (s) => { maxB = Math.max(maxB, Math.abs(s.beta)); maxYaw = Math.max(maxYaw, Math.abs(s.yaw)); minZ = Math.min(minZ, s.z); maxZ = Math.max(maxZ, s.z); });
        const e = sample(d);
        console.log(`${name} ${mode} lane change amp ${amp}: max β ${deg(maxB).toFixed(1)}°, max yaw ${deg(maxYaw).toFixed(0)}°/s, z range ${(minZ - z0).toFixed(2)}..${(maxZ - z0).toFixed(2)} m, end heading ${deg(e.heading).toFixed(1)}°, yaw ${deg(e.yaw).toFixed(2)}°/s, β ${deg(e.beta).toFixed(2)}°, v ${kmh(e.v).toFixed(0)}`);
      }
    }
  });

  it(`${name}: limit behaviour: lift-off, power-on and braking in a bend`, () => {
    for (const mode of modes) {
      for (const scenario of ['lift', 'power', 'brake'] as const) {
        const r = rig(spec, { mode });
        const v = (scenario === 'power' ? 70 : 110) / 3.6;
        cruise(r, v);
        // settle into a steady left turn at about 0.75 of the steering range
        const steerLevel = scenario === 'power' ? 0.6 : 0.8;
        hold(r, v, 4, (t) => Math.min(steerLevel, t * 1.5));
        const b0 = sample(r);
        let maxB = 0, spun = false, maxYaw = 0;
        const t0 = r.t;
        let tSettle = 0;
        for (let i = 0; i < seconds(6); i++) {
          const t = r.t - t0;
          const c: Controls = { ...NEUTRAL_CONTROLS, steer: steerLevel };
          if (scenario === 'power') c.throttle = 1;
          if (scenario === 'brake') c.brake = t < 1.5 ? 1 : 0;
          r.tick(c);
          const s = sample(r);
          maxB = Math.max(maxB, Math.abs(s.beta));
          maxYaw = Math.max(maxYaw, Math.abs(s.yaw));
          if (Math.abs(s.beta) > Math.PI / 3) spun = true;
          if (Math.abs(s.beta) > 0.14) tSettle = t;
        }
        const e = sample(r);
        console.log(`${name} ${mode} ${scenario}: before β ${deg(b0.beta).toFixed(1)}° ay ${(b0.ay / 9.81).toFixed(2)} g → max |β| ${deg(maxB).toFixed(1)}°, max yaw ${deg(maxYaw).toFixed(0)}°/s, spun ${spun}, last time |β|>8° at ${tSettle.toFixed(2)} s, end v ${kmh(e.v).toFixed(0)} β ${deg(e.beta).toFixed(1)}° esc ${r.car.telemetry().esc ? 1 : 0}`);
      }
    }
  });
}
