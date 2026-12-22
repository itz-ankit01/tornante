import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createPhysics, GRAVITY, initPhysics, type StradaPhysics } from '../../src/app/physics';
import { PHYSICS_DT } from '../../src/app/types';

describe('physics context', () => {
  let physics: StradaPhysics | null = null;

  beforeAll(async () => {
    await initPhysics();
  });

  afterEach(() => {
    physics?.dispose();
    physics = null;
  });

  it('shares one Rapier initialisation', async () => {
    const [a, b] = await Promise.all([initPhysics(), initPhysics()]);
    expect(a).toBe(b);
  });

  it('creates a Y-up world with Earth gravity and the fixed step', async () => {
    physics = await createPhysics();
    expect(physics.world.gravity).toEqual({ x: 0, y: GRAVITY, z: 0 });
    expect(GRAVITY).toBeCloseTo(-9.81, 10);
    // Rapier stores the step as f32
    expect(physics.world.timestep).toBe(Math.fround(PHYSICS_DT));
  });

  it('step() advances exactly one PHYSICS_DT (free fall)', async () => {
    physics = await createPhysics();
    const { RAPIER, world } = physics;
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 100, 0).setCanSleep(false));
    world.createCollider(RAPIER.ColliderDesc.ball(0.5), body);
    const steps = 120;
    for (let i = 0; i < steps; i++) physics.step();
    expect(physics.steps).toBe(steps);
    const t = steps * PHYSICS_DT;
    // the velocity pins the simulated time: exactly `steps` × PHYSICS_DT of gravity
    expect(body.linvel().y).toBeCloseTo(GRAVITY * t, 3);
    // the position lies between explicit and semi-implicit Euler, i.e. within half a step of g·t²/2
    const explicit = 100 + (GRAVITY * PHYSICS_DT * PHYSICS_DT * (steps * (steps - 1))) / 2;
    const semiImplicit = 100 + (GRAVITY * PHYSICS_DT * PHYSICS_DT * (steps * (steps + 1))) / 2;
    expect(body.translation().y).toBeGreaterThanOrEqual(semiImplicit - 1e-3);
    expect(body.translation().y).toBeLessThanOrEqual(explicit + 1e-3);
  });

  it('a fixed ground collider stops a falling body', async () => {
    physics = await createPhysics();
    const { RAPIER, world } = physics;
    world.createCollider(RAPIER.ColliderDesc.cuboid(50, 0.5, 50).setTranslation(0, -0.5, 0));
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.dynamic().setTranslation(0, 3, 0));
    world.createCollider(RAPIER.ColliderDesc.ball(0.5).setRestitution(0), body);
    for (let i = 0; i < 360; i++) physics.step();
    expect(body.translation().y).toBeGreaterThan(0.45);
    expect(body.translation().y).toBeLessThan(0.55);
  });

  it('dispose() frees the world once and makes step() a no-op', async () => {
    const p = await createPhysics();
    p.step();
    p.dispose();
    expect(() => p.dispose()).not.toThrow();
    expect(() => p.step()).not.toThrow();
    expect(p.steps).toBe(1);
  });
});
