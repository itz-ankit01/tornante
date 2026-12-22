/**
 * Car domain public API. Import the car only through this file.
 *
 *   const spec = await loadCarSpec(`${base}assets/car/coupe/spec.json`);   // optional: the built-in car needs none
 *   const car = await createCar({ scene, physics, road, assets, spawnDistance, spec });
 *   const autopilot = createAutopilot(road);
 *   // per physics step:   car.step(autopilot.engaged ? autopilot.compute(car.state()) : input, PHYSICS_DT); physics.step();
 *   // per frame:          car.syncVisual(alpha); cameras.update(car.visualState(), car.cockpitAnchor, dt);
 *   //                     hud.updateDrive({ ...car.hudDrive(), autopilot, damage01, routeDistance });
 *   //                     audio.update(car.audioFrame(frame));   frame.cameraMode = cameras.mode;
 *   // input actions:      const message = car.handleAction(action);  if (message) hud.flash(message);
 *   // crashes:            car.onImpact((hit) => audio.impact(hit.strength01, hit.pan));
 */
import type { Scene } from 'three/webgpu';
import type { Action, AssetLoader, CarHandle, Controls, PhysicsContext, RoadPath, Vec3, VehicleState } from '../app/types';
import type { SteeringSettings } from '../input';
import { createAutopilot as makeAutopilot, type AutopilotOptions, type RoadAutopilot } from './autopilot';
import type { ImpactEvent } from './impact';
import { type CarLookOptions, type CarMaterials, type CarModel, STEERING_COLUMN_AXIS, STEERING_WHEEL_RATIO, loadCarModel } from './model';
import type { DriveModeId, DriveModeName } from './modes';
import type { CarSetup } from './setup';
import { type CarSpec, HYPERCAR_SPEC } from './spec';
import type { SurfaceId } from './tuning';
import { createVehicle, type VehicleTelemetry } from './vehicle';

export type { AutopilotOptions, AutopilotPhase, AutopilotTelemetry, EngageRefusal, EngageResult, RoadAutopilot } from './autopilot';
export { canEngage, takeoverRequested } from './autopilot';
export type { CarLookOptions, CarMaterials } from './model';
export { CAR_ASSET_ID, CAR_ASSET_PATH } from './model';
export type { VehicleTelemetry } from './vehicle';
export type { ImpactEvent, ImpactZone } from './impact';
export type { CarSpec, CarSpecPhysics, CarSpecReport, DrivetrainLayout } from './spec';
export { CarSpecError, HYPERCAR_SPEC, loadCarSpec, parseCarSpec, validateCarSpec } from './spec';
export type { CarSetup } from './setup';
export { deriveSetup } from './setup';
export type { DriveMode, DriveModeId, DriveModeName } from './modes';
export { DRIVE_MODES, DRIVE_MODE_ORDER } from './modes';
export { CAR_STEERING_DEFAULTS, sensitivityLockScale } from './steering';
export type { SurfaceId } from './tuning';
export { CAR, DRIVETRAIN, STEERING, AUTOPILOT } from './config';

export interface CarContext {
  scene: Scene;
  physics: PhysicsContext;
  road: RoadPath;
  assets?: AssetLoader;
  /** arc length on the road where the car spawns (right-hand lane) */
  spawnDistance: number;
  /** the car to simulate; without it the built-in hypercar is used, as before */
  spec?: CarSpec;
  /** drive mode to start in (default Comfort) */
  driveMode?: DriveModeId;
  /** use the procedural stand-in instead of the glb (default: true only outside a browser without assets) */
  proxyModel?: boolean;
  /** override the glb URL when no AssetLoader is given */
  modelUrl?: string;
  /** paint colour, wheel finish and the other look options of the model (see CarLookOptions) */
  look?: CarLookOptions;
}

/** The driving fields of the HUD's `HudDriveState` that the car knows (the app adds the rest). */
export interface CarHudDrive {
  position: Vec3;
  /** `Math.atan2(forward.z, forward.x)` of the car's +X axis in world space */
  headingRad: number;
  speedMps: number;
  /** -1 reverse, 1.. forward gears */
  gear: number;
  /** revs as a fraction of the rev limit, 0..1 */
  rpm01: number;
  /** drive-mode name: "Comfort", "Sport" or "Track" */
  mode: DriveModeName;
  abs: boolean;
}

/**
 * Any object with room for the car's HUD fields. The HUD's own `HudDriveState` fits (its `gear`
 * and `mode` are wider), so one object can be kept and refilled every frame.
 */
export interface CarHudSink {
  position?: Vec3;
  headingRad?: number;
  speedMps?: number;
  gear?: number | string;
  rpm01?: number;
  mode?: string;
  abs?: boolean;
}

/** The fields of the sound engine's `AudioFrame` that the car knows (the app adds `cameraMode`). */
export interface CarAudioFrame {
  /** 0 at idle, 1 at the redline */
  rpm01: number;
  /** torque demand after the drive mode's pedal map and lag, 0..1 */
  throttle: number;
  speedMps: number;
  /** 0 = gripping, 1 = sliding freely (the worst wheel) */
  slip01: number;
  gear: number;
  /** false while all wheels are off the ground */
  onGround: boolean;
  surface: SurfaceId;
  /** the rev limiter is cutting fuel */
  limiter: boolean;
}

/**
 * Any object with room for the car's sound fields. The sound engine's `AudioFrame` fits (it
 * knows more surfaces than the car reports), so one frame can be kept and refilled.
 */
export interface CarAudioSink {
  rpm01?: number;
  throttle?: number;
  speedMps?: number;
  slip01?: number;
  gear?: number;
  onGround?: boolean;
  surface?: string;
  limiter?: boolean;
}

/** CarHandle plus extras for rendering, the HUD, sound and damage. */
export interface StradaCar extends CarHandle {
  /** pose interpolated at the last syncVisual() — pass this to the camera director for jitter-free cameras */
  visualState(): VehicleState;
  telemetry(): Readonly<VehicleTelemetry>;
  readonly spec: CarSpec;
  readonly setup: CarSetup;
  readonly materials: CarMaterials;
  readonly source: CarModel['source'];
  /** manual gear requests; false when the gearbox refuses (it would over-rev or stall) */
  shiftUp(): boolean;
  shiftDown(): boolean;
  readonly driveMode: DriveModeName;
  setDriveMode(id: DriveModeId): DriveModeName;
  /** Comfort → Sport → Track → Comfort; returns the new mode's name */
  cycleDriveMode(): DriveModeName;
  /** the player's steering settings in use */
  readonly steering: SteeringSettings;
  /**
   * The player's steering settings, `{ sensitivity: 1..10, returnSpeed: 1..10, assist }` (the
   * pause menu's shape). The car takes sensitivity (how far full lock goes at speed) and assist
   * (counter-steer help in a slide; off by default, when only the player turns the wheels).
   * Send the same object to `input.setSteering`, which takes sensitivity and return speed for the
   * keyboard ramp. Partial or out-of-range objects are normalised; kept across resets.
   */
  setSteering(settings: Partial<SteeringSettings>): SteeringSettings;
  /** false: daytime running lights; true: dipped beam (the tail lights follow) */
  readonly headlights: boolean;
  setHeadlights(on: boolean): boolean;
  toggleHeadlights(): boolean;
  /**
   * Handles the car's own input actions ('shiftUp', 'shiftDown', 'cycleDriveMode',
   * 'toggleHeadlights'). Returns a short message for the HUD ('' when there is nothing to say),
   * or null when the action is not one of the car's.
   */
  handleAction(action: Action): string | null;
  /** chassis impacts (trees, terrain, other cars); returns an unsubscribe function */
  onImpact(cb: (event: ImpactEvent) => void): () => void;
  /**
   * Fills (or creates) the car's part of the HUD drive state from the latest visual state.
   * Pass an object to refill, for example a kept `HudDriveState`; nothing is allocated then.
   */
  hudDrive<T extends CarHudSink>(out?: T): T & CarHudDrive;
  /**
   * Fills (or creates) the car's part of the sound engine's frame. Pass the `AudioFrame` that is
   * kept for `audio.update()`; nothing is allocated then.
   */
  audioFrame<T extends CarAudioSink>(out?: T): T & CarAudioFrame;
  dispose(): void;
}

function specModelUrl(spec: CarSpec): string | undefined {
  if (!spec.asset) return undefined;
  const base = (import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? '/';
  return `${base}${spec.asset}`;
}

export async function createCar(ctx: CarContext): Promise<StradaCar> {
  const spec = ctx.spec ?? HYPERCAR_SPEC;
  const builtIn = spec === HYPERCAR_SPEC;
  const proxy = ctx.proxyModel ?? (!ctx.assets && typeof document === 'undefined');
  // the asset loader knows the built-in car by id; any other car is loaded from its own file
  const model = await loadCarModel({
    assets: builtIn ? ctx.assets : undefined,
    url: ctx.modelUrl ?? (builtIn ? undefined : specModelUrl(spec)),
    proxy,
    look: ctx.look,
  });
  ctx.scene.add(model.root);
  const vehicle = createVehicle(ctx.physics, ctx.road, ctx.spawnDistance, { spec, mode: ctx.driveMode });
  const setup = vehicle.setup;
  const wheels = setup.wheels;
  let visual: VehicleState = vehicle.state();
  const materials = model.materials;
  const setHeadlights = (on: boolean): boolean => {
    materials.setHeadlights(on);
    return materials.headlights;
  };
  // the built-in car's model carries its own steering column; other cars describe theirs in the spec
  const column = builtIn ? STEERING_COLUMN_AXIS : STEERING_COLUMN_AXIS.clone().set(setup.steering.columnAxis.x, setup.steering.columnAxis.y, setup.steering.columnAxis.z);
  const wheelRatio = builtIn ? STEERING_WHEEL_RATIO : setup.steering.wheelRatio;

  const syncVisual = (alpha: number): void => {
    vehicle.pollImpacts();
    visual = vehicle.interpolatedState(alpha);
    const root = model.root;
    root.position.set(visual.position.x, visual.position.y, visual.position.z);
    root.quaternion.set(visual.quaternion.x, visual.quaternion.y, visual.quaternion.z, visual.quaternion.w);
    for (let i = 0; i < 4; i++) {
      const w = visual.wheels[i];
      const node = model.wheels[i];
      const hard = wheels[i]?.connection;
      if (!w || !node || !hard) continue;
      node.position.set(hard.x, hard.y - w.suspensionLength, hard.z);
      // q = qSteer(Y, steering) * qSpin(Z, -spin): spin about the axle first, then steer.
      // Forward rolling is a negative rotation about +Z (the vehicle's right).
      const sy = Math.sin(w.steering / 2);
      const cy = Math.cos(w.steering / 2);
      const sz = Math.sin(-w.spin / 2);
      const cz = Math.cos(-w.spin / 2);
      node.quaternion.set(sy * sz, sy * cz, cy * sz, cy * cz);
      const brake = model.brakes[i];
      if (brake) {
        brake.position.copy(node.position);
        brake.quaternion.set(0, sy, 0, cy);
      }
    }
    const t = vehicle.telemetry();
    if (model.steeringWheel) model.steeringWheel.quaternion.setFromAxisAngle(column, t.steerAngle * wheelRatio);
    // brake and reverse lamps, and the instrument display in the cabin (redrawn only when it changes)
    materials.update(t);
  };
  syncVisual(1);

  const modeMessage = (name: DriveModeName): string => `${name} mode`;

  return {
    model: model.root,
    cockpitAnchor: model.cockpitAnchor,
    materials,
    source: model.source,
    spec,
    setup,
    step: (controls: Controls, dt: number) => vehicle.step(controls, dt),
    state: () => vehicle.state(),
    visualState: () => visual,
    telemetry: () => vehicle.telemetry(),
    syncVisual,
    resetTo(distance: number): void {
      vehicle.resetTo(distance);
      syncVisual(1);
    },
    shiftUp: () => vehicle.shiftUp(),
    shiftDown: () => vehicle.shiftDown(),
    get driveMode(): DriveModeName {
      return vehicle.driveMode.name;
    },
    setDriveMode: (id: DriveModeId) => vehicle.setDriveMode(id).name,
    cycleDriveMode: () => vehicle.cycleDriveMode().name,
    get steering(): SteeringSettings {
      return vehicle.steering;
    },
    setSteering: (settings: Partial<SteeringSettings>) => vehicle.setSteering(settings),
    get headlights(): boolean {
      return materials.headlights;
    },
    setHeadlights,
    toggleHeadlights: () => setHeadlights(!materials.headlights),
    handleAction(action: Action): string | null {
      switch (action) {
        case 'shiftUp':
          vehicle.shiftUp();
          return '';
        case 'shiftDown':
          vehicle.shiftDown();
          return '';
        case 'cycleDriveMode':
          return modeMessage(vehicle.cycleDriveMode().name);
        case 'toggleHeadlights':
          return setHeadlights(!materials.headlights) ? 'Headlights on' : 'Headlights off';
        default:
          return null;
      }
    },
    onImpact: (cb) => vehicle.onImpact(cb),
    hudDrive<T extends CarHudSink>(out?: T): T & CarHudDrive {
      const t = vehicle.telemetry();
      const drive = (out ?? {}) as T & CarHudDrive;
      const q = visual.quaternion;
      // the car's +X axis in world space
      const fx = 1 - 2 * (q.y * q.y + q.z * q.z);
      const fz = 2 * (q.x * q.z - q.w * q.y);
      drive.position = visual.position;
      drive.headingRad = Math.atan2(fz, fx);
      drive.speedMps = visual.speedMps;
      drive.gear = t.gear;
      drive.rpm01 = t.rpmLimit01;
      drive.mode = t.driveMode;
      drive.abs = t.abs;
      return drive;
    },
    audioFrame<T extends CarAudioSink>(out?: T): T & CarAudioFrame {
      const t = vehicle.telemetry();
      const frame = (out ?? {}) as T & CarAudioFrame;
      frame.rpm01 = t.rpmBand01;
      frame.throttle = t.throttle;
      frame.speedMps = t.speedMps;
      frame.slip01 = t.slip01;
      frame.gear = t.gear;
      frame.onGround = t.onGround;
      frame.surface = t.surface;
      frame.limiter = t.limiter;
      return frame;
    },
    dispose(): void {
      vehicle.dispose();
      model.dispose();
    },
  };
}

export function createAutopilot(road: RoadPath, options?: AutopilotOptions): RoadAutopilot {
  return makeAutopilot(road, options);
}
