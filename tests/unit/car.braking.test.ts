/** Space is the anti-lock brake: from high speed the car stops short, straight and steerable, and stays stopped. */
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { type Controls, NEUTRAL_CONTROLS, PHYSICS_DT } from '../../src/app/types';
import { bodyShapeFromSpec, createDamageModel, type DamageImpact } from '../../src/car/damage';
import { createVehicle } from '../../src/car/vehicle';
import { createSlopePhysics, createStraightRoad } from '../../dev/car/fixtures';
import { readM4Spec } from '../../dev/car/node';

vi.setConfig({ testTimeout: 600_000 });
beforeAll(async () => { await RAPIER.init(); });
const M4 = readM4Spec();
const steps = (s: number): number => Math.round(s / PHYSICS_DT);

function stopFrom(speed: number, brake: Partial<Controls>, steer: number, mode: 'comfort' | 'sport') {
  const physics = createSlopePhysics(RAPIER, 0, 0, 6000);
  const car = createVehicle(physics, createStraightRoad(6000, 60, 0, 0), 60, { spec: M4, mode });
  const drive = (c: Partial<Controls>, n: number, until?: () => boolean): void => {
    for (let i = 0; i < n && until?.() !== true; i++) { car.step({ ...NEUTRAL_CONTROLS, ...c }, PHYSICS_DT); physics.step(); }
  };
  drive({}, steps(1.5));
  drive({ throttle: 1 }, steps(40), () => car.state().speedMps >= speed);
  const from = { ...car.state().position };
  let worst = 0, abs = false;
  drive({ ...brake, steer }, steps(14), () => {
    const s = car.state(), v = s.linearVelocity, q = s.quaternion;
    // the angle between where the car points and where it goes
    if (s.speedMps > 6) {
      const fx = 1 - 2 * (q.y * q.y + q.z * q.z), fz = 2 * (q.x * q.z - q.w * q.y);
      worst = Math.max(worst, Math.abs(Math.atan2(fx * v.z - fz * v.x, fx * v.x + fz * v.z)));
    }
    abs ||= car.telemetry().abs;
    return s.speedMps < 0.2;
  });
  const to = { ...car.state().position };
  const metres = Math.hypot(to.x - from.x, to.z - from.z);
  drive(brake, steps(3));
  const after = car.state().position;
  return { metres, slipDeg: (worst * 180) / Math.PI, abs, crept: Math.hypot(after.x - to.x, after.z - to.z) };
}

describe('braking from high speed', () => {
  for (const mode of ['comfort', 'sport'] as const) {
    it(`Space from 200 km/h stops straight, with the wheel turned or not (${mode})`, () => {
      for (const steer of [0, 0.35, 1]) {
        const r = stopFrom(55, { handbrake: true }, steer, mode);
        console.info(`${mode} steer ${steer}: ${r.metres.toFixed(0)} m, sideways ${r.slipDeg.toFixed(1)}°, abs ${r.abs}`);
        expect(r.abs).toBe(true);
        expect(r.slipDeg).toBeLessThan(10);
        expect(r.metres).toBeLessThan(210);
        expect(r.crept).toBeLessThan(0.3); // held where it stopped, never into reverse
      }
    });
  }
  it('S brakes as steadily', () => {
    const r = stopFrom(55, { brake: 1 }, 0.35, 'sport');
    console.info(`S: ${r.metres.toFixed(0)} m, sideways ${r.slipDeg.toFixed(1)}°`);
    expect(r.slipDeg).toBeLessThan(10);
  });
});

describe('the damage meter', () => {
  const bump = (strength01: number, z = 0): DamageImpact => ({ zone: 'front', strength01, localPoint: { x: 2.2, y: 0.5, z }, localNormal: { x: -1, y: 0, z: 0 } });
  it('stays low for small accidents and fills in a real crash', () => {
    const at = (s: number, times = 1): number => {
      const m = createDamageModel(bodyShapeFromSpec(M4));
      for (let i = 0; i < times; i++) m.noteImpact(bump(s));
      return m.total01;
    };
    console.info(`meter: 15 km/h ${at(0.2).toFixed(2)}, ten of them ${at(0.2, 10).toFixed(2)}, 36 km/h ${at(0.5).toFixed(2)}, 72 km/h ${at(1).toFixed(2)}`);
    expect(at(0.2)).toBeLessThan(0.08);
    expect(at(0.2, 10)).toBeLessThan(0.25);
    expect(at(0.5)).toBeLessThan(0.4);
    expect(at(1)).toBeGreaterThan(0.85);
  });

  /** The real car into a fixed box: square on, or along it like a barrier. */
  const crash = (kmh: number, wall: 'across' | 'along', steer = 0): number => {
    const physics = createSlopePhysics(RAPIER, 0, 0, 6000);
    const car = createVehicle(physics, createStraightRoad(6000, 60, 0, 0), 60, { spec: M4, mode: 'comfort' });
    const m = createDamageModel(bodyShapeFromSpec(M4));
    car.onImpact((e) => m.noteImpact(e));
    const drive = (c: Partial<Controls>, n: number, until?: () => boolean): void => {
      for (let i = 0; i < n && until?.() !== true; i++) { car.step({ ...NEUTRAL_CONTROLS, ...c }, PHYSICS_DT); physics.step(); }
    };
    drive({}, steps(1.5));
    drive({ throttle: 0.6 }, steps(40), () => car.state().speedMps >= kmh / 3.6);
    const p = car.state().position;
    const box = wall === 'across' ? RAPIER.ColliderDesc.cuboid(0.5, 2, 10).setTranslation(p.x + 5, p.y + 1, p.z) : RAPIER.ColliderDesc.cuboid(200, 2, 0.5).setTranslation(p.x + 200, p.y + 1, p.z - 3.2);
    physics.world.createCollider(box);
    drive({ steer, throttle: wall === 'along' ? 0.3 : 0 }, steps(3));
    return m.total01;
  };
  it('reads a knock as a knock with the real car, and a crash as a crash', () => {
    const got = { w15: crash(15, 'across'), w30: crash(30, 'across'), w50: crash(50, 'across'), w90: crash(90, 'across'), scrape: crash(80, 'along', 0.15) };
    console.info(`wall at 15/30/50/90 km/h: ${[got.w15, got.w30, got.w50, got.w90].map((v) => v.toFixed(2)).join(' ')}; barrier scrape at 80: ${got.scrape.toFixed(2)}`);
    expect(got.w15).toBeLessThan(0.12);
    expect(got.w30).toBeLessThan(0.35);
    expect(got.w50).toBeLessThan(0.8);
    expect(got.w90).toBeGreaterThan(0.8);
    expect(got.scrape).toBeLessThan(0.25);
  });
});
