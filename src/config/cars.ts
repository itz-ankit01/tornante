/**
 * The cars the game knows, and how one of them gets on the road at start-up.
 *
 * Pure data and pure functions: no DOM, no three.js, no Rapier. Everything that touches the page,
 * the network, the scene or the physics world is handed in by src/main.ts, so all of it runs in a
 * unit test (tests/unit/config.cars.test.ts) and in Node scripts (dev/cargame/capture.mjs reads
 * the table through type stripping: keep this file to erasable TypeScript and type-only imports).
 *
 *   const pick = resolveCar(location.search);                       // ?car=m4|coupe|hyper, default m4
 *   const load = beginCarLoad(pick, BASE_URL, { loadSpec, prefetch });   // at the top of boot()
 *   const { car, status } = await startCar(load, { create, checkpoint, warn });
 *
 * A car other than the built-in one lives in two files next to each other under public/: a spec
 * (`spec.json`, see src/car/spec.ts) and the model its `asset` field names. When either cannot be
 * loaded the game starts with the built-in car instead, says so once on the console and records
 * it in `status`, so nothing downstream can mistake the stand-in for the car that was asked for.
 */
import type { CarLookOptions, CarSpec } from '../car';

export type CarId = 'm4' | 'coupe' | 'hyper';

export interface CarEntry {
  readonly id: CarId;
  /** the name used in the console, the diagnostics and capture reports */
  readonly name: string;
  /** spec file relative to the site base, or null for the built-in car (createCar without a spec) */
  readonly specFile: string | null;
  /** paint colour, wheel finish and the other look options of this car (src/car CarLookOptions) */
  readonly look?: CarLookOptions;
}

/** The car the player drives unless the address says otherwise. */
export const DEFAULT_CAR_ID: CarId = 'm4';
/** The car that needs no files of its own: the last resort when another one cannot be loaded. */
export const BUILT_IN_CAR_ID: CarId = 'hyper';

export const CARS: Readonly<Record<CarId, CarEntry>> = Object.freeze({
  /** the player's car (prepared by scripts/car-m4 into public/assets/car/m4/) */
  m4: Object.freeze({ id: 'm4', name: 'BMW M4 Competition', specFile: 'assets/car/m4/spec.json' }),
  /** the stand-in of the same size class, used to tune cameras and physics before the M4 arrived */
  coupe: Object.freeze({ id: 'coupe', name: 'Crinale GT', specFile: 'assets/car/coupe/spec.json' }),
  /** the built-in hypercar (src/car HYPERCAR_SPEC, public/assets/car/strada-car.glb) */
  hyper: Object.freeze({ id: 'hyper', name: 'Hypercar', specFile: null }),
});

export const CAR_IDS: readonly CarId[] = Object.freeze(Object.keys(CARS) as CarId[]);

export function isCarId(value: unknown): value is CarId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CARS, value);
}

/**
 * The car the address asks for: `?car=<id>` (case and surrounding blanks do not matter).
 * A missing or unknown id gives the default car.
 */
export function resolveCar(search: string): CarEntry {
  const raw = new URLSearchParams(search).get('car');
  const id = raw === null ? '' : raw.trim().toLowerCase();
  return CARS[isCarId(id) ? id : DEFAULT_CAR_ID];
}

// ---------------------------------------------------------------------------------------------
// Loading a car's files
// ---------------------------------------------------------------------------------------------

/** What loading a spec file came to. Exactly one of the two is set. */
export interface CarFiles {
  readonly spec: CarSpec | null;
  /** why the spec cannot be used, on one line */
  readonly error: string | null;
}

export interface CarLoad {
  readonly car: CarEntry;
  /** settles when the spec file is in (it never rejects); null for the built-in car */
  readonly files: Promise<CarFiles> | null;
}

export interface CarLoadIo {
  /** fetches and validates a spec file (src/car `loadCarSpec`) */
  loadSpec(url: string): Promise<CarSpec>;
  /**
   * Starts downloading the model so that the car's own loader finds it in the browser's cache.
   * Optional and best effort: it must not throw, and nothing waits for it.
   */
  prefetch?(url: string): void;
}

/** An error as one line of text (a list of problems, one per line with a dash, becomes "a; b"). */
export function reasonOf(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text
    .replace(/:\s*\n\s*-\s+/g, ': ')
    .replace(/\s*\n\s*-\s+/g, '; ')
    .replace(/\s*\n\s*/g, ' ')
    .trim();
}

/** `base` + `path` with exactly one slash between them (`base` is Vite's BASE_URL, e.g. "/" or "/game/"). */
export function siteUrl(base: string, path: string): string {
  return `${base.endsWith('/') ? base : `${base}/`}${path.replace(/^\/+/, '')}`;
}

/**
 * Starts loading the car's spec file and, as soon as the spec names it, its model. Call it at the
 * top of the boot sequence: the downloads then overlap the renderer start-up and the world's
 * assets. Nothing here rejects; a failure is reported by `startCar`.
 */
export function beginCarLoad(car: CarEntry, base: string, io: CarLoadIo): CarLoad {
  if (car.specFile === null) return { car, files: null };
  let pending: Promise<CarSpec>;
  try {
    pending = io.loadSpec(siteUrl(base, car.specFile)); // started now, not when somebody awaits it
  } catch (error) {
    pending = Promise.reject(error);
  }
  const files = pending.then(
    (spec): CarFiles => {
      if (spec.asset !== undefined && io.prefetch !== undefined) {
        try {
          io.prefetch(siteUrl(base, spec.asset));
        } catch {
          // a warm-up only: the car's loader fetches the file itself
        }
      }
      return { spec, error: null };
    },
    (error: unknown): CarFiles => ({ spec: null, error: reasonOf(error) }),
  );
  return { car, files };
}

// ---------------------------------------------------------------------------------------------
// Putting the car on the road, with the built-in car as the fallback
// ---------------------------------------------------------------------------------------------

/** What `startCar` needs to know of the car it was handed back (a src/car `StradaCar` fits). */
export interface StartedCar {
  /** 'gltf': the car's model file; 'proxy': the procedural stand-in shape */
  readonly source: string;
  readonly spec: { readonly id: string; readonly name: string; readonly asset?: string };
}

export interface CarStartHost<TCar extends StartedCar> {
  /**
   * Builds a car and adds it to the scene and the physics world (src/car `createCar`).
   * `spec` undefined asks for the built-in car.
   */
  create(spec: CarSpec | undefined, look: CarLookOptions | undefined): Promise<TCar>;
  /**
   * Called right before a car with a spec is built. The function it returns removes whatever a
   * failed build left behind in the scene and the physics world (see `carCheckpoint`).
   */
  checkpoint(): () => void;
  /** `console.warn` in the game */
  warn(message: string): void;
}

/**
 * Which car was asked for and which one is on screen: `window.__strada.car` in dev and test-mode
 * builds, the "[strada] ready" line, and the report of dev/cargame/capture.mjs.
 */
export interface CarStatus {
  /** the car the address asked for (or the default) */
  readonly requested: CarId;
  readonly requestedName: string;
  /** the car that is actually drawn and driven */
  readonly id: CarId;
  readonly name: string;
  /** what the loaded spec calls itself, and the model file it names */
  readonly specId: string;
  readonly specName: string;
  readonly asset: string | null;
  /** 'gltf': the car's model file; 'proxy': the procedural stand-in shape */
  readonly source: string;
  /** true when the requested car could not be loaded and the built-in car took its place */
  readonly fallback: boolean;
  /** why, on one line; null without a fallback */
  readonly reason: string | null;
}

/** The car's line in the game's diagnostics object (`window.__strada.car`); null until the car is built. */
export interface CarDiagnostics {
  readonly car: CarStatus | null;
}

function statusOf(requested: CarEntry, shown: CarEntry, car: StartedCar, reason: string | null): CarStatus {
  return Object.freeze({
    requested: requested.id,
    requestedName: requested.name,
    id: shown.id,
    name: shown.name,
    specId: car.spec.id,
    specName: car.spec.name,
    asset: car.spec.asset ?? null,
    source: car.source,
    fallback: shown.id !== requested.id,
    reason: shown.id !== requested.id ? (reason ?? 'unknown') : null,
  });
}

/**
 * Builds the requested car. If its spec or its model cannot be loaded, or building it fails, the
 * half-built car is taken out again (`host.checkpoint`), ONE warning names the car and the reason,
 * and the built-in car is built instead. Only a failure of the built-in car itself rejects.
 */
export async function startCar<TCar extends StartedCar>(load: CarLoad, host: CarStartHost<TCar>): Promise<{ car: TCar; status: CarStatus }> {
  const requested = load.car;
  const builtIn = CARS[BUILT_IN_CAR_ID];
  if (load.files === null) {
    const car = await host.create(undefined, requested.look);
    return { car, status: statusOf(requested, requested, car, null) };
  }

  let reason: string;
  const files = await load.files;
  if (files.spec !== null) {
    let rollback: (() => void) | null = null;
    let checkpointError: unknown = null;
    try {
      rollback = host.checkpoint();
    } catch (error) {
      checkpointError = error; // the car is still tried; only a failed build could then not be undone
    }
    try {
      const car = await host.create(files.spec, requested.look);
      return { car, status: statusOf(requested, requested, car, null) };
    } catch (error) {
      reason = reasonOf(error);
      try {
        if (rollback === null) throw checkpointError;
        rollback();
      } catch (cleanupError) {
        reason += ` (and the clean-up failed: ${reasonOf(cleanupError)})`;
      }
    }
  } else {
    reason = files.error ?? 'the spec file could not be loaded';
  }

  host.warn(`[strada] car "${requested.id}" (${requested.name}) is not available: ${reason} — starting with the built-in car "${builtIn.id}" (${builtIn.name}) instead.`);
  const car = await host.create(undefined, builtIn.look);
  return { car, status: statusOf(requested, builtIn, car, reason) };
}

/** `m4 "BMW M4 Competition" (gltf assets/car/m4/strada-m4.glb)`, with the fallback spelled out. */
export function describeCarStatus(status: CarStatus): string {
  const shown = `${status.id} "${status.name}" (${status.source}${status.asset === null ? '' : ` ${status.asset}`})`;
  return status.fallback ? `${shown}, the FALLBACK for ${status.requested} "${status.requestedName}"` : shown;
}

// ---------------------------------------------------------------------------------------------
// Taking a half-built car out again
// ---------------------------------------------------------------------------------------------

/** The part of a three.js Object3D the checkpoint uses. */
export interface CarSceneObject {
  getObjectByName(name: string): unknown;
  removeFromParent(): unknown;
}

/** The part of a Rapier rigid body the checkpoint uses. */
export interface CarWorldBody {
  isDynamic(): boolean;
}

/** The part of a Rapier world the checkpoint uses. */
export interface CarWorld<TBody extends CarWorldBody, TController> {
  readonly bodies: { getAll(): TBody[] };
  readonly vehicleControllers: Iterable<TController>;
  removeRigidBody(body: TBody): void;
  removeVehicleController(controller: TController): void;
}

/** A node every car model has (the glb contract of src/car/model.ts): it tells a car from scenery. */
const CAR_MARKER_NODE = 'cockpit_camera';

/**
 * Remembers what the scene and the physics world hold now. The function it returns undoes what a
 * failed `createCar` left behind since then: the car model it had already added to the scene, and
 * the chassis body and ray-cast vehicle controller it had already created. (`createCar` adds the
 * model before it builds the vehicle and does not clean up after itself when a later step throws.)
 *
 * Only car parts are removed: a top-level scene object that carries the car contract's
 * `cockpit_camera` node, dynamic rigid bodies, and vehicle controllers. Scenery that another
 * system added in the meantime (static bodies, streamed meshes) stays.
 */
export function carCheckpoint<TObject extends CarSceneObject, TBody extends CarWorldBody, TController>(scene: { readonly children: readonly TObject[] }, world: CarWorld<TBody, TController>): () => void {
  const objects = new Set<TObject>(scene.children);
  const bodies = new Set<TBody>(world.bodies.getAll());
  const controllers = new Set<TController>(world.vehicleControllers);
  return () => {
    for (const object of [...scene.children]) {
      if (!objects.has(object) && object.getObjectByName(CAR_MARKER_NODE) !== undefined) object.removeFromParent();
    }
    // the controller before its chassis body
    for (const controller of [...world.vehicleControllers]) {
      if (!controllers.has(controller)) world.removeVehicleController(controller);
    }
    for (const body of world.bodies.getAll()) {
      if (!bodies.has(body) && body.isDynamic()) world.removeRigidBody(body);
    }
  };
}
