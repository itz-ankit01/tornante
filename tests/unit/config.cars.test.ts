/**
 * The car registry (src/config/cars.ts): which car the address asks for, how its files are
 * loaded, and the fallback to the built-in car when they cannot be. The last block builds real
 * cars in a real scene and physics world to check that a failed car leaves nothing behind.
 */
import RAPIER from '@dimforge/rapier3d-compat';
import { Group, Object3D, Scene } from 'three/webgpu';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { PhysicsContext } from '../../src/app/types';
import { type CarSpec, createCar, HYPERCAR_SPEC, loadCarSpec, parseCarSpec, type StradaCar } from '../../src/car';
import {
  BUILT_IN_CAR_ID,
  beginCarLoad,
  CAR_IDS,
  carCheckpoint,
  type CarLoad,
  CARS,
  type CarStartHost,
  DEFAULT_CAR_ID,
  describeCarStatus,
  isCarId,
  reasonOf,
  resolveCar,
  siteUrl,
  startCar,
  type StartedCar,
} from '../../src/config/cars';
import { createFlatPhysics, createStraightRoad } from '../../dev/car/fixtures';
import { publicFile, readCoupeSpec, readPublicText } from '../../dev/car/node';

const COUPE = readCoupeSpec();

interface NodeFs {
  existsSync(path: URL): boolean;
}
const fs = (globalThis as unknown as { process: { getBuiltinModule(id: string): unknown } }).process.getBuiltinModule('node:fs') as NodeFs;
const exists = (path: string): boolean => fs.existsSync(publicFile(path));

describe('the car registry', () => {
  it('knows the M4 (the default), the coupe stand-in and the built-in hypercar', () => {
    expect(CAR_IDS).toEqual(['m4', 'coupe', 'hyper']);
    expect(DEFAULT_CAR_ID).toBe('m4');
    expect(CARS.m4).toMatchObject({ id: 'm4', name: 'BMW M4 Competition', specFile: 'assets/car/m4/spec.json' });
    expect(CARS.coupe).toMatchObject({ id: 'coupe', specFile: 'assets/car/coupe/spec.json' });
    expect(BUILT_IN_CAR_ID).toBe('hyper');
    expect(CARS.hyper.specFile).toBeNull();
    for (const id of CAR_IDS) expect(CARS[id].id).toBe(id);
    expect(isCarId('m4')).toBe(true);
    expect(isCarId('toString')).toBe(false);
    expect(isCarId(4)).toBe(false);
  });

  it('points at spec files that parse and name a model that exists, wherever the files are present', () => {
    for (const id of CAR_IDS) {
      const { specFile } = CARS[id];
      if (specFile === null) continue;
      if (!exists(specFile)) {
        // the M4's files are prepared by another script; until they arrive the game falls back (tested below)
        expect(id, `${specFile} is missing`).toBe('m4');
        continue;
      }
      const spec = parseCarSpec(readPublicText(specFile), specFile);
      expect(spec.asset, `${specFile} must name its model`).toBeTruthy();
      expect(exists(spec.asset ?? ''), `${spec.asset} named by ${specFile}`).toBe(true);
      // the model sits next to its spec
      expect(spec.asset?.startsWith(specFile.replace(/spec\.json$/, ''))).toBe(true);
    }
  });

  it('the coupe stand-in is of the M4\'s size class', () => {
    expect(COUPE.lengthM).toBeCloseTo(4.794, 1);
    expect(COUPE.widthM).toBeCloseTo(1.887, 1);
    expect(COUPE.heightM).toBeCloseTo(1.393, 1);
    expect(COUPE.wheelbaseM).toBeCloseTo(2.857, 1);
  });
});

describe('resolveCar', () => {
  it('gives the default car when the address names none', () => {
    expect(resolveCar('').id).toBe('m4');
    expect(resolveCar('?scene=lake&tier=high').id).toBe('m4');
    expect(resolveCar('?car=').id).toBe('m4');
  });

  it('reads ?car=<id>, whatever the case and the other parameters', () => {
    expect(resolveCar('?car=coupe')).toBe(CARS.coupe);
    expect(resolveCar('?car=hyper')).toBe(CARS.hyper);
    expect(resolveCar('?car=m4')).toBe(CARS.m4);
    expect(resolveCar('?scene=lake&car=COUPE&renderer=webgl2')).toBe(CARS.coupe);
    expect(resolveCar('?car=%20Hyper%20')).toBe(CARS.hyper);
    expect(resolveCar('car=coupe')).toBe(CARS.coupe);
  });

  it('gives the default car for an id it does not know', () => {
    expect(resolveCar('?car=m5').id).toBe('m4');
    expect(resolveCar('?car=constructor').id).toBe('m4');
    expect(resolveCar('?car=../coupe').id).toBe('m4');
  });
});

describe('beginCarLoad', () => {
  it('loads nothing for the built-in car', () => {
    const loadSpec = vi.fn();
    const load = beginCarLoad(CARS.hyper, '/', { loadSpec });
    expect(load).toEqual({ car: CARS.hyper, files: null });
    expect(loadSpec).not.toHaveBeenCalled();
  });

  it('fetches the spec under the site base, then warms the model the spec names', async () => {
    const loadSpec = vi.fn(async (_url: string) => COUPE);
    const prefetch = vi.fn();
    const load = beginCarLoad(CARS.coupe, '/game/', { loadSpec, prefetch });
    expect(loadSpec).toHaveBeenCalledWith('/game/assets/car/coupe/spec.json'); // at once, not when awaited
    expect(await load.files).toEqual({ spec: COUPE, error: null });
    expect(prefetch).toHaveBeenCalledTimes(1);
    expect(prefetch).toHaveBeenCalledWith(`/game/${COUPE.asset}`);
    expect(siteUrl('/', 'assets/a.json')).toBe('/assets/a.json');
    expect(siteUrl('/game', '/assets/a.json')).toBe('/game/assets/a.json');
  });

  it('never rejects: a missing or broken spec is reported in the result, on one line', async () => {
    const missing = beginCarLoad(CARS.m4, '/', { loadSpec: (url) => loadCarSpec(url, async () => ({ ok: false, status: 404, json: async () => ({}) })) });
    expect(await missing.files).toEqual({ spec: null, error: 'car spec: GET /assets/car/m4/spec.json → 404' });

    // a dev server answers a missing file with its page: not JSON
    const page = beginCarLoad(CARS.m4, '/', {
      loadSpec: (url) =>
        loadCarSpec(url, async () => ({
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError("Unexpected token '<'");
          },
        })),
    });
    const result = await page.files;
    expect(result?.spec).toBeNull();
    expect(result?.error).toMatch(/^\/assets\/car\/m4\/spec\.json is not usable: not valid JSON/);
    expect(result?.error).not.toContain('\n');
  });

  it('a loader that throws instead of rejecting is reported the same way', async () => {
    const load = beginCarLoad(CARS.m4, '/', {
      loadSpec: () => {
        throw new Error('fetch is not defined');
      },
    });
    expect(await load.files).toEqual({ spec: null, error: 'fetch is not defined' });
  });

  it('a model warm-up that throws does not cost the car', async () => {
    const load = beginCarLoad(CARS.coupe, '/', {
      loadSpec: async () => COUPE,
      prefetch: () => {
        throw new Error('no fetch here');
      },
    });
    expect((await load.files)?.spec).toBe(COUPE);
  });
});

// ---------------------------------------------------------------------------------------------
// startCar with a fake car factory
// ---------------------------------------------------------------------------------------------

interface FakeCar extends StartedCar {
  readonly look: unknown;
}

function fakeHost(options: { failSpecCar?: Error; failBuiltIn?: Error; failRollback?: Error } = {}) {
  const warnings: string[] = [];
  const created: (CarSpec | undefined)[] = [];
  let checkpoints = 0;
  let rollbacks = 0;
  const host: CarStartHost<FakeCar> = {
    async create(spec, look) {
      created.push(spec);
      if (spec !== undefined && options.failSpecCar) throw options.failSpecCar;
      if (spec === undefined && options.failBuiltIn) throw options.failBuiltIn;
      const s = spec ?? HYPERCAR_SPEC;
      return { source: 'gltf', spec: { id: s.id, name: s.name, asset: s.asset }, look };
    },
    checkpoint() {
      checkpoints += 1;
      return () => {
        rollbacks += 1;
        if (options.failRollback) throw options.failRollback;
      };
    },
    warn: (message) => warnings.push(message),
  };
  return {
    host,
    warnings,
    created,
    get checkpoints() {
      return checkpoints;
    },
    get rollbacks() {
      return rollbacks;
    },
  };
}

const loaded = (car: (typeof CARS)[keyof typeof CARS], spec: CarSpec): CarLoad => ({ car, files: Promise.resolve({ spec, error: null }) });
const failed = (car: (typeof CARS)[keyof typeof CARS], error: string): CarLoad => ({ car, files: Promise.resolve({ spec: null, error }) });

describe('startCar', () => {
  it('builds the built-in car without a spec when that is the car asked for', async () => {
    const h = fakeHost();
    const { car, status } = await startCar({ car: CARS.hyper, files: null }, h.host);
    expect(h.created).toEqual([undefined]);
    expect(h.warnings).toEqual([]);
    expect(h.checkpoints).toBe(0);
    expect(car.spec.id).toBe(HYPERCAR_SPEC.id);
    expect(status).toEqual({
      requested: 'hyper',
      requestedName: 'Hypercar',
      id: 'hyper',
      name: 'Hypercar',
      specId: HYPERCAR_SPEC.id,
      specName: HYPERCAR_SPEC.name,
      asset: HYPERCAR_SPEC.asset,
      source: 'gltf',
      fallback: false,
      reason: null,
    });
    expect(describeCarStatus(status)).toBe('hyper "Hypercar" (gltf assets/car/strada-car.glb)');
  });

  it('builds the requested car from its spec and says so', async () => {
    const h = fakeHost();
    const { car, status } = await startCar(loaded(CARS.coupe, COUPE), h.host);
    expect(h.created).toEqual([COUPE]);
    expect(h.warnings).toEqual([]);
    expect(h.checkpoints).toBe(1);
    expect(h.rollbacks).toBe(0);
    expect(car.spec.id).toBe(COUPE.id);
    expect(status).toMatchObject({ requested: 'coupe', id: 'coupe', specId: COUPE.id, specName: COUPE.name, asset: COUPE.asset, source: 'gltf', fallback: false, reason: null });
    expect(describeCarStatus(status)).toBe(`coupe "Crinale GT" (gltf ${COUPE.asset})`);
  });

  it('hands the car its own look options', async () => {
    const h = fakeHost();
    const painted = { ...CARS.coupe, look: { paintColor: '#223344' } };
    const { car } = await startCar(loaded(painted, COUPE), h.host);
    expect(car.look).toEqual({ paintColor: '#223344' });
  });

  it('falls back to the built-in car with ONE warning when the spec file is missing', async () => {
    const h = fakeHost();
    const { car, status } = await startCar(failed(CARS.m4, 'car spec: GET /assets/car/m4/spec.json → 404'), h.host);
    expect(h.created).toEqual([undefined]);
    expect(h.checkpoints).toBe(0); // nothing was built, so there is nothing to take out
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain('car "m4" (BMW M4 Competition) is not available');
    expect(h.warnings[0]).toContain('car spec: GET /assets/car/m4/spec.json → 404');
    expect(h.warnings[0]).toContain('built-in car "hyper"');
    expect(car.spec.id).toBe(HYPERCAR_SPEC.id);
    expect(status).toMatchObject({
      requested: 'm4',
      requestedName: 'BMW M4 Competition',
      id: 'hyper',
      name: 'Hypercar',
      specId: HYPERCAR_SPEC.id,
      fallback: true,
      reason: 'car spec: GET /assets/car/m4/spec.json → 404',
    });
    expect(describeCarStatus(status)).toBe('hyper "Hypercar" (gltf assets/car/strada-car.glb), the FALLBACK for m4 "BMW M4 Competition"');
  });

  it('falls back when the model cannot be loaded or the car cannot be built, after taking the half-built car out', async () => {
    const h = fakeHost({ failSpecCar: new Error('Car model "/assets/car/m4/strada-m4.glb" could not be loaded:\n  404') });
    const m4Spec = { ...COUPE, id: 'm4', name: 'BMW M4 Competition', asset: 'assets/car/m4/strada-m4.glb' };
    const { status } = await startCar(loaded(CARS.m4, m4Spec), h.host);
    expect(h.created).toEqual([m4Spec, undefined]);
    expect(h.checkpoints).toBe(1);
    expect(h.rollbacks).toBe(1);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings[0]).toContain('Car model "/assets/car/m4/strada-m4.glb" could not be loaded: 404');
    expect(h.warnings[0]).not.toContain('\n');
    expect(status.fallback).toBe(true);
    expect(status.id).toBe('hyper');
    expect(status.requested).toBe('m4');
    expect(status.reason).toBe('Car model "/assets/car/m4/strada-m4.glb" could not be loaded: 404');
  });

  it('still falls back when the clean-up itself fails, and says so', async () => {
    const h = fakeHost({ failSpecCar: new Error('no model'), failRollback: new Error('scene is gone') });
    const { status } = await startCar(loaded(CARS.coupe, COUPE), h.host);
    expect(status.fallback).toBe(true);
    expect(status.reason).toBe('no model (and the clean-up failed: scene is gone)');
    expect(h.warnings).toHaveLength(1);
  });

  it('a checkpoint that cannot be taken does not stop the car, nor the fallback', async () => {
    const fine = fakeHost();
    fine.host.checkpoint = () => {
      throw new Error('no physics world');
    };
    expect((await startCar(loaded(CARS.coupe, COUPE), fine.host)).status).toMatchObject({ id: 'coupe', fallback: false });
    expect(fine.warnings).toEqual([]);

    const broken = fakeHost({ failSpecCar: new Error('no model') });
    broken.host.checkpoint = () => {
      throw new Error('no physics world');
    };
    const { status } = await startCar(loaded(CARS.coupe, COUPE), broken.host);
    expect(status).toMatchObject({ id: 'hyper', fallback: true, reason: 'no model (and the clean-up failed: no physics world)' });
    expect(broken.warnings).toHaveLength(1);
  });

  it('rejects only when the built-in car itself cannot be built', async () => {
    const asked = fakeHost({ failBuiltIn: new Error('strada-car.glb is gone') });
    await expect(startCar({ car: CARS.hyper, files: null }, asked.host)).rejects.toThrow('strada-car.glb is gone');
    const fallen = fakeHost({ failBuiltIn: new Error('strada-car.glb is gone') });
    await expect(startCar(failed(CARS.m4, '404'), fallen.host)).rejects.toThrow('strada-car.glb is gone');
    expect(fallen.warnings).toHaveLength(1);
  });

  it('reasonOf flattens any error to one line', () => {
    expect(reasonOf(new Error('spec.json is not usable:\n  - massKg is missing\n  - powerKw is missing'))).toBe('spec.json is not usable: massKg is missing; powerKw is missing');
    expect(reasonOf(new Error('could not be loaded:\n  404'))).toBe('could not be loaded: 404');
    expect(reasonOf('plain')).toBe('plain');
    expect(reasonOf(undefined)).toBe('undefined');
  });
});

// ---------------------------------------------------------------------------------------------
// The real thing: createCar in a three.js scene and a Rapier world
// ---------------------------------------------------------------------------------------------

beforeAll(async () => {
  await RAPIER.init();
});

/** A physics context on the same world whose vehicle controller cannot be created: createCar fails half-way. */
function breakVehicleController(physics: PhysicsContext): PhysicsContext {
  const world = new Proxy(physics.world, {
    get(target, key) {
      if (key === 'createVehicleController') {
        return () => {
          throw new Error('no vehicle controller today');
        };
      }
      const value: unknown = Reflect.get(target, key, target);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
  return { ...physics, world };
}

const carsIn = (scene: Scene): Object3D[] => scene.children.filter((child) => child.getObjectByName('cockpit_camera') !== undefined);
const dynamicBodies = (physics: PhysicsContext): number => physics.world.bodies.getAll().filter((body) => body.isDynamic()).length;

describe('carCheckpoint with a real scene and physics world', () => {
  it('createCar leaves its model and its chassis body behind when the vehicle cannot be built', async () => {
    // the reason the checkpoint exists (src/car/index.ts adds the model before it builds the vehicle)
    const scene = new Scene();
    const physics = createFlatPhysics(RAPIER, 400);
    const road = createStraightRoad(300, 3.5);
    await expect(createCar({ scene, physics: breakVehicleController(physics), road, spawnDistance: 20, proxyModel: true, spec: COUPE })).rejects.toThrow('no vehicle controller today');
    expect(carsIn(scene)).toHaveLength(1);
    expect(dynamicBodies(physics)).toBe(1);
  });

  it('a car that fails half-way is taken out again and the built-in car stands alone', async () => {
    const scene = new Scene();
    const physics = createFlatPhysics(RAPIER, 400);
    const road = createStraightRoad(300, 3.5);
    const scenery = new Group();
    scenery.name = 'scenery';
    scene.add(scenery);
    const staticBodies = physics.world.bodies.len();
    const warnings: string[] = [];
    let lateScenery: Object3D | null = null;

    const { car, status } = await startCar<StradaCar>(loaded(CARS.coupe, COUPE), {
      async create(spec, look) {
        if (spec !== undefined) {
          // something else adds scenery and a static body while the car is being built
          lateScenery = new Group();
          scene.add(lateScenery);
          physics.world.createRigidBody(RAPIER.RigidBodyDesc.fixed());
        }
        return createCar({ scene, physics: spec === undefined ? physics : breakVehicleController(physics), road, spawnDistance: 20, proxyModel: true, spec, look });
      },
      checkpoint: () => carCheckpoint(scene, physics.world),
      warn: (message) => warnings.push(message),
    });

    expect(status.fallback).toBe(true);
    expect(status.reason).toBe('no vehicle controller today');
    expect(warnings).toHaveLength(1);
    // one car in the scene: the built-in one
    expect(carsIn(scene)).toEqual([car.model]);
    expect(car.spec).toBe(HYPERCAR_SPEC);
    // one dynamic body and one vehicle controller in the world: the built-in car's
    expect(dynamicBodies(physics)).toBe(1);
    expect(physics.world.vehicleControllers.size).toBe(1);
    // what was there before, and what others added meanwhile, is untouched
    expect(scene.children).toContain(scenery);
    expect(scene.children).toContain(lateScenery);
    expect(physics.world.bodies.len()).toBe(staticBodies + 1 + 1);
    // and the survivor drives
    car.step({ throttle: 0, brake: 0, steer: 0, handbrake: false }, 1 / 120);
    physics.step();
    car.syncVisual(1);
    expect(Number.isFinite(car.state().position.y)).toBe(true);
    car.dispose();
    expect(carsIn(scene)).toHaveLength(0);
    expect(dynamicBodies(physics)).toBe(0);
  });

  it('removes a leftover vehicle controller together with its chassis', async () => {
    const scene = new Scene();
    const physics = createFlatPhysics(RAPIER, 400);
    const road = createStraightRoad(300, 3.5);
    const rollback = carCheckpoint(scene, physics.world);
    // a whole car built after the checkpoint stands for a build that failed in its last step
    await createCar({ scene, physics, road, spawnDistance: 20, proxyModel: true, spec: COUPE });
    expect(physics.world.vehicleControllers.size).toBe(1);
    rollback();
    expect(carsIn(scene)).toHaveLength(0);
    expect(dynamicBodies(physics)).toBe(0);
    expect(physics.world.vehicleControllers.size).toBe(0);
    rollback(); // harmless when there is nothing left
    physics.step();
  });

  it('a car built before the checkpoint is not touched', async () => {
    const scene = new Scene();
    const physics = createFlatPhysics(RAPIER, 400);
    const road = createStraightRoad(300, 3.5);
    const first = await createCar({ scene, physics, road, spawnDistance: 20, proxyModel: true });
    carCheckpoint(scene, physics.world)();
    expect(carsIn(scene)).toEqual([first.model]);
    expect(dynamicBodies(physics)).toBe(1);
    expect(physics.world.vehicleControllers.size).toBe(1);
  });
});
