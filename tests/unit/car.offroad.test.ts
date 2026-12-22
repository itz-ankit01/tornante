/**
 * Off the road: the player's car (the M4) on leaf litter, the surface everywhere beyond the paved
 * edge. It must never be stuck with the engine running and its wheels on the ground: it climbs
 * what a car climbs on dirt, pulls away with one driven wheel light, and pushes through stems
 * thinner than an arm; trunks stop it and it can back away from them.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { type Controls, NEUTRAL_CONTROLS, PHYSICS_DT, type PhysicsContext } from '../../src/app/types';
import { rollingAt, SURFACES } from '../../src/car/tuning';
import { createVehicle, type Vehicle } from '../../src/car/vehicle';
import type { FloraIndex, SpeciesRecord } from '../../src/flora/catalog';
import { packBatch } from '../../src/flora/chunks';
import { FloraColliders } from '../../src/flora/colliders';
import { createSlopePhysics, createStraightRoad } from '../../dev/car/fixtures';
import { readM4Spec, readPublicText } from '../../dev/car/node';

vi.setConfig({ testTimeout: 600_000 });

beforeAll(async () => {
  await RAPIER.init();
});

const M4 = readM4Spec();
const steps = (s: number): number => Math.round(s / PHYSICS_DT);
const catalogue = JSON.parse(readPublicText('assets/flora/index.json')) as FloraIndex;
const species = (id: string): SpeciesRecord => {
  const r = catalogue.species.find((s) => s.id === id);
  if (!r) throw new Error(`no species ${id} in the flora catalogue`);
  return r;
};

interface Rig {
  physics: PhysicsContext;
  car: Vehicle;
  drive(c: Partial<Controls>, seconds: number, each?: () => void): void;
  x(): number;
  speed(): number;
}

/** The M4 at rest on a leaf-litter plane rising `grade` per metre along +X (the paved strip is 0.1 m wide). */
function rig(grade = 0, extra?: (physics: PhysicsContext) => void): Rig {
  const physics = createSlopePhysics(RAPIER, grade, 0, 3000);
  extra?.(physics);
  const road = createStraightRoad(4000, 0.1, 0, grade);
  const car = createVehicle(physics, road, 60, { spec: M4, mode: 'comfort' });
  const r: Rig = {
    physics,
    car,
    drive(c, seconds, each): void {
      for (let i = 0; i < steps(seconds); i++) {
        car.step({ ...NEUTRAL_CONTROLS, ...c }, PHYSICS_DT);
        physics.step();
        each?.();
      }
    },
    x: () => car.state().position.x,
    speed: () => car.state().speedMps,
  };
  r.drive({}, 1.5);
  return r;
}

describe('off the road on leaf litter', () => {
  it('drags more than asphalt at speed, but at a crawl only as much as soil does', () => {
    expect(rollingAt(SURFACES.leaves, 20)).toBeCloseTo(SURFACES.leaves.rolling, 6);
    expect(rollingAt(SURFACES.leaves, 0)).toBeLessThan(0.05);
    expect(rollingAt(SURFACES.leaves, 5)).toBeLessThan(rollingAt(SURFACES.leaves, 10));
    for (const v of [0, 3, 30]) expect(rollingAt(SURFACES.asphalt, v)).toBe(SURFACES.asphalt.rolling);
  });

  it('climbs a 30 % slope from rest with W held, and backs up a 25 % one with S held', () => {
    // before: the full leaf drag at walking pace held the M4 at 30 % forwards (0.0 m) and 25 % in reverse
    const up = rig(0.3);
    const x0 = up.x();
    up.drive({ throttle: 1 }, 6);
    expect(up.x() - x0).toBeGreaterThan(6);
    expect(up.car.telemetry().wheelSurface).toEqual(['leaves', 'leaves', 'leaves', 'leaves']);

    const back = rig(-0.25); // falls along +X: reversing (toward −X) climbs
    const b0 = back.x();
    back.drive({ brake: 1 }, 6);
    expect(back.car.telemetry().gear).toBe(-1);
    expect(b0 - back.x()).toBeGreaterThan(3);
  });

  it('pulls away with its right sill on a ridge and the right rear wheel light (a kerb, the lip of a ditch)', () => {
    // as in the lake's gutters: the traction control used to regulate on the light wheel, which
    // spins at once, and held the engine to what that wheel could carry (moved 0.2 m in 8 s)
    const grade = 0.08;
    const r = rig(grade, (physics) => {
      const ang = Math.atan(grade), top = 0.26, hy = 0.25, cx = 80;
      physics.world.createCollider(
        physics.RAPIER.ColliderDesc.cuboid(30, hy, 0.3)
          .setTranslation(cx - Math.sin(ang) * (top - hy), grade * cx + Math.cos(ang) * (top - hy), 1.2)
          .setRotation({ x: 0, y: 0, z: Math.sin(ang / 2), w: Math.cos(ang / 2) })
          .setFriction(1),
      );
    });
    const quarter = (M4.massKg * 9.81) / 4;
    expect(r.car.telemetry().wheelLoad[3] / quarter).toBeLessThan(0.3); // the right rear is light
    const x0 = r.x();
    r.drive({ throttle: 1 }, 8);
    expect(r.x() - x0).toBeGreaterThan(3);
    expect(r.speed()).toBeGreaterThan(1);
  });

  it('pushes through saplings and young stems thinner than an arm; a trunk stops it, and it backs away', () => {
    // the shipped catalogue, at scales the route plants these at (src/route/placement.ts)
    const records = ['birch-young-a', 'birch-young-b', 'fir-young-b', 'fir-young-c', 'fir-young-a'].map(species);
    const stand: [number, number][] = [[0, 1.25], [1, 1.0], [2, 1.0], [3, 0.9]];
    let trunk: RAPIER.Collider | null = null;
    const r = rig(0, (physics) => {
      const colliders = new FloraColliders(physics);
      const batches = stand.map(([s, scale], i) => packBatch({ species: records[s]!.id, transforms: Float32Array.from([90 + 9 * i, 0, 0.05 + (i % 2 ? 0.4 : -0.4), 0, scale]) }, s, { radius: 1, height: 5, keep: 1 })!);
      // then a young fir whose trunk is 14 cm across, square in the car's path
      batches.push(packBatch({ species: records[4]!.id, transforms: Float32Array.from([150, 0, 0.05, 0, 1]) }, 4, { radius: 1, height: 9, keep: 1 })!);
      colliders.add('stand', batches, records, (c, rec) => { if (rec.id === 'fir-young-a') trunk = c; });
    });
    expect(trunk).not.toBeNull();
    // up to 25 km/h on the leaves, then hold that through the undergrowth
    let least = Infinity;
    for (let i = 0; i < steps(16) && r.x() < 140; i++) {
      const v = r.speed();
      r.drive({ throttle: Math.max(0, Math.min(1, 0.3 + 0.4 * (25 / 3.6 - v))) }, PHYSICS_DT);
      if (r.x() > 85) least = Math.min(least, v);
    }
    expect(r.x()).toBeGreaterThan(125); // through all four stems
    expect(least * 3.6).toBeGreaterThan(18);
    // the trunk: W held into it, it stops there
    r.drive({ throttle: 1 }, 6);
    expect(r.x()).toBeLessThan(150);
    expect(Math.abs(r.speed())).toBeLessThan(0.5);
    // and S held backs it away from it
    const stopped = r.x();
    r.drive({ brake: 1 }, 5);
    expect(stopped - r.x()).toBeGreaterThan(3);
  });
});
