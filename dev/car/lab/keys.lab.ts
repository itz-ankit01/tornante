// Keyboard steering, through the input's own ramp and the player's steering settings:
//   tap    a 150 ms tap on A at 80 km/h: heading change and sideways step, sensitivity 1, 5, 10
//   hold   A held for 1.5 s at 60, 100, 140 km/h on the road's grip and on a wet grip (0.8 of it)
//   lake   a key-tapping driver round the lake route on its real colliders (key decisions every
//          100 or 160 ms), cruising at 60, 100, 140 km/h and slowing for the bends like a person
//   dev/car/lab/run.sh keys            KEYS=tap,hold,lake  KEYS_CAR=m4|coupe|hypercar  KEYS_SENS=5
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, it } from 'vitest';
import { NEUTRAL_CONTROLS, PHYSICS_DT } from '../../../src/app/types';
import { rotate } from '../../../src/car/math';
import type { DriveModeId } from '../../../src/car/modes';
import type { CarSpec } from '../../../src/car/spec';
import { createVehicle } from '../../../src/car/vehicle';
import { DEFAULT_INPUT_TUNING, type SteeringSettings, steeringRamp } from '../../../src/input';
import { keyboardSteer, ramp } from '../../../src/input/filters';
import { createFlatPhysics, createStraightRoad } from '../fixtures';
import { lakePhysics } from './lakeworld';
import { coupeSpec, HYPERCAR_SPEC, init, m4Spec } from './rig';
import { deg, env } from './scrape';

beforeAll(init);

const T = DEFAULT_INPUT_TUNING;
const want = (env('KEYS') ?? 'tap,hold,lake').split(',');
const carName = env('KEYS_CAR') ?? 'm4';
const specOf = (): CarSpec => (carName === 'coupe' ? coupeSpec() : carName === 'hypercar' ? HYPERCAR_SPEC : m4Spec());
const settings = (sensitivity: number, returnSpeed = 5, assist = false): SteeringSettings => ({ sensitivity, returnSpeed, assist });
/**
 * KEYS_OLD=1: the steering as it was before round 2's fix (key ramp 2.5 / 4.5 / 7 per second,
 * Comfort 0.7 of the grip at full lock with the rack slowed from 45 m/s, the assist always on),
 * for before-and-after numbers. Sensitivity has no effect then.
 */
const OLD = env('KEYS_OLD') === '1';
const OLD_RAMP = { steerIn: 2.5, centre: 4.5, counter: 7 };
const OLD_STEERING = {
  comfort: { gripShare: 0.7, rateIn: 3.4, rateOut: 5.5, calmSpeed: 45, weight: 0.075 },
  sport: { gripShare: 0.88, rateIn: 4.2, rateOut: 6.5, calmSpeed: 75, weight: 0.055 },
  track: { gripShare: 1.06, rateIn: 5.2, rateOut: 7.5, calmSpeed: 130, weight: 0.04 },
};
const rampFor = (s: SteeringSettings) => (OLD ? OLD_RAMP : steeringRamp(T.keyboardSteer, s));
const carSettings = (s: SteeringSettings): SteeringSettings => (OLD ? { sensitivity: 5, returnSpeed: 5, assist: true } : s);
const carOptions = OLD ? { steeringTuning: OLD_STEERING } : {};
const wetSpec = (spec: CarSpec, share: number): CarSpec => ({ ...spec, physics: { ...(spec.physics ?? {}), tyreGrip: (spec.physics?.tyreGrip ?? 1.2) * share } });

/** A car on a wide flat road near the origin, brought to `kmh` straight. */
function straight(spec: CarSpec, mode: DriveModeId, kmh: number, s: SteeringSettings) {
  const physics = createFlatPhysics(RAPIER, 3000);
  const road = createStraightRoad(5000, 300, 0, 0);
  const car = createVehicle(physics, road, 20, { spec, mode, ...carOptions });
  car.setSteering(carSettings(s));
  // lane centre is 150 m right of the line: put the car back near z = 0
  const p = car.body.translation();
  car.body.setTranslation({ x: -2400, y: p.y, z: 0 }, true);
  const tick = (c: Partial<typeof NEUTRAL_CONTROLS>): void => {
    car.step({ ...NEUTRAL_CONTROLS, ...c }, PHYSICS_DT);
    physics.step();
  };
  for (let i = 0; i < Math.round(0.5 / PHYSICS_DT); i++) tick({});
  for (let i = 0; i < Math.round(40 / PHYSICS_DT) && car.state().speedMps < kmh / 3.6; i++) tick({ throttle: 1 });
  const hold = (): number => Math.max(0, Math.min(1, 0.2 + 0.5 * (kmh / 3.6 - car.state().speedMps)));
  const heading = (): number => {
    const f = rotate(car.state().quaternion, { x: 1, y: 0, z: 0 });
    return Math.atan2(-f.z, f.x);
  };
  for (let i = 0; i < Math.round(1 / PHYSICS_DT); i++) tick({ throttle: hold() });
  return { car, tick, hold, heading };
}

if (want.includes('tap')) {
  it('keys: a 150 ms tap at 80 km/h', () => {
    const rows: string[] = [];
    for (const mode of ['comfort', 'sport'] as DriveModeId[]) {
      for (const sens of [1, 3, 5, 7, 10]) {
        const s = settings(sens);
        const rates = rampFor(s);
        const { car, tick, hold, heading } = straight(specOf(), mode, 80, s);
        const h0 = heading();
        const z0 = car.state().position.z;
        let steer = 0, peakAngle = 0, peakYaw = 0;
        for (let i = 0; i < Math.round(3 / PHYSICS_DT); i++) {
          steer = keyboardSteer(steer, i * PHYSICS_DT < 0.15 ? 1 : 0, PHYSICS_DT, rates);
          tick({ throttle: hold(), steer });
          peakAngle = Math.max(peakAngle, car.telemetry().steerAngle);
          peakYaw = Math.max(peakYaw, car.telemetry().yawRate);
        }
        rows.push(`${carName} ${mode.padEnd(7)} sensitivity ${String(sens).padStart(2)}: peak steer ${(steer === 0 ? 'back to 0' : steer.toFixed(3))}, road wheel ${deg(peakAngle).toFixed(2)}°, yaw ${deg(peakYaw).toFixed(1)}°/s, heading after 3 s ${deg(heading() - h0).toFixed(2)}°, sideways ${(z0 - car.state().position.z).toFixed(2)} m`);
      }
    }
    console.log(rows.join('\n'));
  });
}

if (want.includes('hold')) {
  it('keys: A held for 1.5 s', () => {
    const rows: string[] = [];
    for (const [gripName, share] of [['road', 1], ['wet', 0.8]] as const) {
      for (const mode of ['comfort', 'sport'] as DriveModeId[]) {
        for (const sens of [5, 10]) {
          for (const kmh of [60, 100, 140]) {
            const s = settings(sens);
            const rates = rampFor(s);
            const { car, tick, hold, heading } = straight(wetSpec(specOf(), share), mode, kmh, s);
            const h0 = heading();
            let steer = 0, maxSlip = 0, maxLat = 0, maxYaw = 0, esc = 0, spun = false;
            for (let i = 0; i < Math.round(2.5 / PHYSICS_DT); i++) {
              steer = keyboardSteer(steer, i * PHYSICS_DT < 1.5 ? 1 : 0, PHYSICS_DT, rates);
              tick({ throttle: hold(), steer });
              const st = car.state();
              const f = rotate(st.quaternion, { x: 1, y: 0, z: 0 });
              const r = rotate(st.quaternion, { x: 0, y: 0, z: 1 });
              const vf = st.linearVelocity.x * f.x + st.linearVelocity.z * f.z;
              const vr = st.linearVelocity.x * r.x + st.linearVelocity.z * r.z;
              const slip = Math.abs(Math.atan2(vr, Math.max(1, Math.abs(vf))));
              maxSlip = Math.max(maxSlip, slip);
              if (slip > Math.PI / 4) spun = true;
              const t = car.telemetry();
              maxLat = Math.max(maxLat, Math.abs(t.lateralAccel));
              maxYaw = Math.max(maxYaw, Math.abs(t.yawRate));
              if (t.esc) esc++;
            }
            rows.push(`${carName} ${gripName.padEnd(4)} ${mode.padEnd(7)} sens ${String(sens).padStart(2)} ${String(kmh).padStart(3)} km/h: turned ${deg(heading() - h0).toFixed(0).padStart(4)}° in 2.5 s, lat max ${maxLat.toFixed(1)} m/s², yaw max ${deg(maxYaw).toFixed(0)}°/s, body slip max ${deg(maxSlip).toFixed(1)}°, esc ${(100 * esc * PHYSICS_DT / 2.5).toFixed(0)} %, end ${(car.state().speedMps * 3.6).toFixed(0)} km/h${spun ? '  SPUN' : ''}`);
          }
        }
      }
    }
    console.log(rows.join('\n'));
  });
}

/** A person on the keys round the lake: preview of where the car will be, decisions every `period` s. */
function lakeLap(mode: DriveModeId, cruiseKmh: number, period: number, s: SteeringSettings, latAccel: number): string {
  const spec = specOf();
  const { physics, lake, kindOf } = lakePhysics();
  const road = lake.road;
  const car = createVehicle(physics, road, lake.spawnDistance, { spec, mode, ...carOptions });
  car.setSteering(carSettings(s));
  const rates = rampFor(s);
  let steer = 0, throttle = 0, brake = 0, key = 0, hint: number | undefined;
  let t = 0, travelled = 0, last = lake.spawnDistance, nextDecision = 0;
  let maxErr = 0, sumErr = 0, n = 0, over = 0, hits = 0, maxSlip = 0, spun = 0, minV = Infinity, maxV = 0, presses = 0;
  const preview = 0.7, deadband = 0.22;
  let wasHit = false;
  while (travelled < road.length && t < 600) {
    const st = car.state();
    const near = road.closest(st.position, hint);
    hint = near.distance;
    const here = road.sample(near.distance);
    const f = rotate(st.quaternion, { x: 1, y: 0, z: 0 });
    const v = Math.max(0, st.speedMps);
    const tel = car.telemetry();
    const laneError = near.lateral - here.halfWidth / 2;
    const heading = Math.atan2(-(f.x * here.right.x + f.z * here.right.z), f.x * here.tangent.x + f.z * here.tangent.z);
    if (t >= nextDecision) {
      nextDecision = t + period;
      const ahead = road.sample(near.distance + v * preview);
      const kAhead = (here.curvature + ahead.curvature) / 2;
      const predicted = laneError - v * Math.sin(heading) * preview - 0.5 * (tel.yawRate - v * kAhead) * v * preview * preview;
      const k = predicted > deadband ? 1 : predicted < -deadband ? -1 : 0;
      if (k !== key && k !== 0) presses++;
      key = k;
    }
    steer = keyboardSteer(steer, key, PHYSICS_DT, rates);
    // speed: slow for the bends ahead like a brisk human, otherwise hold the cruise
    let vTarget = cruiseKmh / 3.6;
    for (let ds = 0; ds < v * 3 + 25; ds += 5) {
      const kk = Math.abs(road.sample(near.distance + ds).curvature);
      if (kk > 1e-4) vTarget = Math.min(vTarget, Math.sqrt(latAccel / kk + 2 * 4 * Math.max(0, ds - 5)));
    }
    const pedal = v < vTarget - 1 ? 1 : v > vTarget + 2 ? -1 : 0;
    throttle = ramp(throttle, pedal === 1 ? 1 : 0, T.throttleRise, T.throttleFall, PHYSICS_DT);
    brake = ramp(brake, pedal === -1 ? 1 : 0, T.brakeRise, T.brakeFall, PHYSICS_DT);
    car.step({ throttle, brake, steer, handbrake: false }, PHYSICS_DT);
    physics.step();
    t += PHYSICS_DT;
    let dd = near.distance - last;
    if (dd < -road.length / 2) dd += road.length;
    if (dd > road.length / 2) dd -= road.length;
    travelled += dd;
    last = near.distance;
    if (t > 6) {
      maxErr = Math.max(maxErr, Math.abs(laneError));
      sumErr += Math.abs(laneError);
      n++;
      if (Math.abs(near.lateral) + spec.widthM / 2 > here.halfWidth) over += PHYSICS_DT;
      const r = rotate(st.quaternion, { x: 0, y: 0, z: 1 });
      const vr = st.linearVelocity.x * r.x + st.linearVelocity.y * r.y + st.linearVelocity.z * r.z;
      const slip = Math.abs(Math.atan2(vr, Math.max(1, v)));
      maxSlip = Math.max(maxSlip, slip);
      if (Math.abs(heading) > Math.PI / 2) spun++;
      minV = Math.min(minV, v);
      maxV = Math.max(maxV, v);
      let hit = false;
      for (let c = 0; c < car.body.numColliders() && !hit; c++) {
        physics.world.contactPairsWith(car.body.collider(c), (other) => {
          if (kindOf(other.handle) !== 'ground') physics.world.contactPair(car.body.collider(c), other, (m) => { if (m.numContacts() > 0) hit = true; });
        });
      }
      if (hit && !wasHit) hits++;
      wasHit = hit;
    }
  }
  const done = travelled >= road.length ? 'lap' : `stuck at ${travelled.toFixed(0)} m`;
  return `${carName} ${mode.padEnd(7)} cruise ${String(cruiseKmh).padStart(3)} keys every ${(period * 1000).toFixed(0)} ms sens ${s.sensitivity}: ${done} in ${t.toFixed(0)} s, ${(minV * 3.6).toFixed(0)}..${(maxV * 3.6).toFixed(0)} km/h, lane err max ${maxErr.toFixed(2)} mean ${(sumErr / Math.max(1, n)).toFixed(2)} m, over the edge ${over.toFixed(1)} s, hits ${hits}, slip max ${deg(maxSlip).toFixed(1)}°, ${spun > 0 ? `SPUN ${(spun * PHYSICS_DT).toFixed(1)} s` : 'no spin'}, presses ${(presses / Math.max(1, t - 6)).toFixed(2)}/s`;
}

if (want.includes('lake')) {
  it('keys: a lap of the lake on the keys', () => {
    const rows: string[] = [];
    const sens = Number(env('KEYS_SENS') ?? 5);
    for (const mode of ['comfort', 'sport'] as DriveModeId[]) {
      for (const [cruise, lat] of [[60, 4], [100, 5.5], [140, 7]] as const) {
        for (const period of [0.1, 0.16]) rows.push(lakeLap(mode, cruise, period, settings(sens), lat));
      }
    }
    console.log(rows.join('\n'));
  });
}
