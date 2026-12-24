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
import { Color, Matrix4, Quaternion, type Scene, Vector3 } from 'three/webgpu';
import type { Action, AssetLoader, CarHandle, Controls, PhysicsContext, RoadPath, Vec3, VehicleState } from '../app/types';
import type { SteeringSettings } from '../input';
import { createAutopilot as makeAutopilot, type AutopilotOptions, type RoadAutopilot } from './autopilot';
import { DAMAGE, bodyShapeFromSpec, createDamageModel, type DamageModel } from './damage';
import { createContactProbe } from './damage-contacts';
import { createDamageFx, type DamageFx } from './damage-fx';
import { type DamageLookReport, installDamageLook } from './damage-look';
import type { ImpactEvent } from './impact';
import { rotateInv } from './math';
import { type CarLookOptions, type CarMaterials, type CarModel, STEERING_COLUMN_AXIS, STEERING_WHEEL_RATIO, loadCarModel } from './model';
import type { DriveModeId, DriveModeName } from './modes';
import type { CarSetup } from './setup';
import { type CarSpec, HYPERCAR_SPEC } from './spec';
import type { SurfaceId } from './tuning';
import { createVehicle, type VehicleTelemetry } from './vehicle';

export type { AutopilotOptions, AutopilotPhase, AutopilotTelemetry, EngageRefusal, EngageResult, RoadAutopilot } from './autopilot';
export { canEngage, takeoverRequested } from './autopilot';
export type { CarLookOptions, CarMaterials } from './model';
export { CAR_ASSET_ID, CAR_ASSET_PATH, CAR_PART_ZONE_KEY } from './model';
export type { VehicleTelemetry } from './vehicle';
export type { ImpactEvent, ImpactZone } from './impact';
export type { DamageModel, DamageImpact, ScrapeSample, Dent, Scrape } from './damage';
export { DAMAGE, bodyShapeFromSpec, createDamageModel } from './damage';
export type { DamageLookReport } from './damage-look';
export type { CarSpec, CarSpecPhysics, CarSpecReport, DrivetrainLayout } from './spec';
export { CarSpecError, HYPERCAR_SPEC, loadCarSpec, parseCarSpec, validateCarSpec } from './spec';
export type { CarSetup } from './setup';
export { deriveSetup } from './setup';
export type { DriveMode, DriveModeId, DriveModeName } from './modes';
export { DRIVE_MODES, DRIVE_MODE_ORDER } from './modes';
export { CAR_STEERING_DEFAULTS, sensitivityLockScale } from './steering';
export type { SurfaceId } from './tuning';
// the road's grip in the weather (the rain's wet asphalt), set once per drive from the scene
export { setRoadGrip, wetAsphaltGrip } from './tuning';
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

/**
 * The car's visible damage: dents, scrapes, broken lamps and glass, smoke and fire. It follows the
 * car's own impacts and contacts by itself; `car.resetTo()` repairs it (R, a restart, a recovery).
 */
export interface CarDamage {
  /** the numbers (dents, scrapes, lamps, windscreen, smoke, fire, total) */
  readonly model: DamageModel;
  /** 0 pristine .. 1 wrecked */
  readonly total01: number;
  /** what the look found on the model (meshes and materials it dents) */
  readonly report: DamageLookReport;
  /** sparks, smoke and flames (null where nothing is drawn) */
  readonly fx: DamageFx | null;
  /** everything as new */
  repair(): void;
  /** the camera this frame: the smoke is drawn in front of or behind the car's glass */
  view(camera: Vec3): void;
}

/** CarHandle plus extras for rendering, the HUD, sound and damage. */
export interface StradaCar extends CarHandle {
  /** visible damage (see CarDamage) */
  readonly damage: CarDamage;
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

  // --- visible damage: the car's own hits dent it, its contacts scrape it and throw sparks
  const bodyShape = bodyShapeFromSpec(spec);
  const damage = createDamageModel(bodyShape);
  const damageLook = installDamageLook(model.root, bodyShape);
  const fx: DamageFx | null = createDamageFx(ctx.scene);
  const probe = createContactProbe(ctx.physics, vehicle.body);
  const paintLinear = new Color();
  const offImpact = vehicle.onImpact((hit) => {
    damage.noteImpact(hit);
    // a real hit throws pieces off: plastic, paint, and lamp glass where an end of the car was hit
    if (fx !== null && hit.strength01 >= 0.2) {
      paintLinear.set(materials.paintColor);
      const end = hit.zone === 'front' || hit.zone === 'rear';
      fx.debris(hit.point, hit.normal, vehicle.state().linearVelocity, hit.strength01, vehicle.state().position.y, { x: paintLinear.r, y: paintLinear.g, z: paintLinear.b }, end ? 0.25 : 0.05);
    }
  });
  /** simulated seconds since the car was made (the effects run on it, so they hold when the game does) */
  let simTime = 0;
  let fxTime = 0;
  const carMatrix = new Matrix4();
  const carQuat = new Quaternion();
  const carPos = new Vector3();
  const unitScale = new Vector3(1, 1, 1);
  const scrape = (dt: number): void => {
    const n = probe.sample();
    if (n === 0) return;
    const t = vehicle.body.translation();
    const q = vehicle.body.rotation();
    for (let i = 0; i < n; i++) {
      const c = probe.contacts[i];
      if (c === undefined || c.slideSpeed < DAMAGE.scrapeMinSpeed) continue;
      damage.noteScrape({
        point: rotateInv(q, { x: c.point.x - t.x, y: c.point.y - t.y, z: c.point.z - t.z }),
        normal: rotateInv(q, c.normal),
        slideSpeed: c.slideSpeed,
        slideDir: rotateInv(q, c.slideDir),
        impulse: c.impulse,
      });
      // metal or stone grinding past: sparks (a few at a brush, a shower at a hard scrape)
      if (fx !== null && c.hard && c.slideSpeed > 2.5) fx.sparks(c.point, c.velocity, c.normal, c.slideSpeed, Math.min(1, c.impulse / 40), dt);
    }
  };
  const repair = (): void => {
    damage.repair();
    fx?.clear();
  };
  const cabinBox = { x0: bodyShape.rearAxle + 0.35, x1: bodyShape.frontAxle - 0.45, y0: 0.35, y1: bodyShape.height, z: bodyShape.halfWidth - 0.08 };
  const viewLocal = new Vector3();
  const carDamage: CarDamage = {
    model: damage,
    get total01() {
      return damage.total01;
    },
    report: damageLook.report,
    fx,
    repair,
    view(camera: Vec3): void {
      if (fx === null) return;
      // the camera in the car frame: from the driver's seat the smoke is seen through the glass
      viewLocal.set(camera.x, camera.y, camera.z);
      model.root.worldToLocal(viewLocal);
      const inside = viewLocal.x > cabinBox.x0 && viewLocal.x < cabinBox.x1 && viewLocal.y > cabinBox.y0 && viewLocal.y < cabinBox.y1 && Math.abs(viewLocal.z) < cabinBox.z;
      fx.view(camera, inside);
    },
  };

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
    // dents, scratches, lamps, glass (uniforms, uploaded only when they changed), then smoke, fire and sparks
    damageLook.update(damage);
    if (fx !== null) {
      const dt = simTime - fxTime;
      fxTime = simTime;
      carPos.set(visual.position.x, visual.position.y, visual.position.z);
      carQuat.set(visual.quaternion.x, visual.quaternion.y, visual.quaternion.z, visual.quaternion.w);
      carMatrix.compose(carPos, carQuat, unitScale);
      fx.update(dt, carMatrix, visual.linearVelocity, { smoke01: damage.smoke01, fire01: damage.fire01, front: bodyShape.front });
    }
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
    damage: carDamage,
    step: (controls: Controls, dt: number) => {
      // the contacts of the world step that has just run: scrapes and sparks
      scrape(dt);
      vehicle.step(controls, dt);
      damage.step(dt);
      simTime += dt;
    },
    state: () => vehicle.state(),
    visualState: () => visual,
    telemetry: () => vehicle.telemetry(),
    syncVisual,
    resetTo(distance: number): void {
      vehicle.resetTo(distance);
      // a car put back on the road (R, a restart, a recovery, a new lap of the time trial) is as new
      repair();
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
      offImpact();
      fx?.dispose();
      damageLook.dispose();
      vehicle.dispose();
      model.dispose();
    },
  };
}

export function createAutopilot(road: RoadPath, options?: AutopilotOptions): RoadAutopilot {
  return makeAutopilot(road, options);
}
