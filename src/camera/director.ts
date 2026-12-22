/**
 * Camera director: one PerspectiveCamera shared by every view (views.ts): chase, cockpit, bonnet,
 * left, right, front, top and roadside, each of them also turned round while the player looks back,
 * plus a slow orbit for the title screen (`setShowcase`).
 *
 * `mode` (the shared contract's `CameraMode`) is the family of the view in use: 'fpv' for the
 * cockpit and the bonnet, 'roadside' for the roadside, 'tpv' for every other view. `setMode`
 * selects the chase, cockpit or roadside view; `setView` any of the eight.
 *
 * One camera object on purpose: three's CSMShadowNode and TRAA bind to the camera they were
 * built with, so swapping camera objects would silently break shadows and reprojection.
 * Switching modes is instant: the next `update()` places the new rig without any blend.
 *
 * Integration notes:
 * - Pass the render-time (interpolated) vehicle state to `update()`, e.g.
 *   `interpolator.sample(alpha)` from app/loop.ts, so the camera moves in step with the
 *   interpolated car model at any display rate.
 * - `projectionVersion` changes whenever FOV, near plane or aspect change (mode switches, new
 *   roadside shots, resize). CSM must then recompute its cascades
 *   (`csmShadowNode.updateFrustums()`); FOV is held constant within a shot so this is rare.
 * - `onCut` fires on every discontinuity (start, mode switch, new roadside shot, car
 *   teleport). TRAA history should be discarded on a cut to avoid one frame of ghosting.
 */
import { PerspectiveCamera, Quaternion, Vector3 } from 'three/webgpu';
import type { Object3D } from 'three/webgpu';
import { CAMERA_MODES, MAX_FRAME_DT } from '../app/types';
import type { CameraDirector, CameraMode, RoadPath, VehicleState } from '../app/types';
import { generateRoadsideAnchors } from './anchors';
import type { AnchorOptions, RoadsideAnchor } from './anchors';
import { createChaseRig, DEFAULT_CHASE_TUNING } from './chase';
import type { ChaseTuning } from './chase';
import { createCockpitRig, DEFAULT_COCKPIT_TUNING } from './cockpit';
import type { CockpitTuning } from './cockpit';
import { REFERENCE_ASPECT, verticalFovForAspect } from './fov';
import type { Lens, Rig, RigFrame } from './rig';
import { createRoadsideRig, DEFAULT_ROADSIDE_TUNING } from './roadside';
import type { RoadsideTuning } from './roadside';
import { DEFAULT_SELECTION_PARAMS } from './selection';
import type { SelectionParams } from './selection';
import {
  CAMERA_VIEWS,
  type CameraView,
  createMountRig,
  createOrbitRig,
  createTurnedRig,
  type HeightAt,
  isCameraView,
  viewFamily,
  viewForMode,
  type ViewTunings,
  viewTunings,
} from './views';

export interface CameraDirectorContext {
  readonly road: RoadPath;
  readonly aspect: number;
  /** terrain height under a point; keeps the outside views out of cuttings and rock walls */
  readonly heightAt?: HeightAt;
}

export interface CameraDirectorOptions {
  readonly initialMode?: CameraMode;
  /** the view to start in (wins over `initialMode`) */
  readonly initialView?: CameraView;
  /** far plane for every mode, metres (kept constant so CSM splits stay valid) */
  readonly far?: number;
  /** aspect at which each mode shows its design FOV (see fov.ts) */
  readonly referenceAspect?: number;
  /** a frame-to-frame jump of the car longer than this is a teleport, metres */
  readonly teleportDistance?: number;
  readonly tpv?: Partial<ChaseTuning>;
  readonly fpv?: Partial<CockpitTuning>;
  readonly roadside?: Partial<RoadsideTuning>;
  readonly anchors?: Partial<AnchorOptions>;
  readonly selection?: Partial<SelectionParams>;
  /** where the bonnet, side, front, top and look-back cameras stand (`fitCamerasToCar(spec).views`) */
  readonly views?: ViewTunings;
}

export type CameraCutReason = 'start' | 'mode' | 'shot' | 'teleport' | 'snap';

export interface CameraCut {
  readonly mode: CameraMode;
  readonly reason: CameraCutReason;
  /** running count of cuts, starting at 1 */
  readonly count: number;
}

export interface StradaCameraDirector extends CameraDirector {
  /** the single camera every mode drives; valid before the first update */
  readonly camera: PerspectiveCamera;
  /** the view the player chose (the number keys, C) */
  readonly view: CameraView;
  /** Selects one of the eight views (a cut). */
  setView(view: CameraView): void;
  /** Next view in `CAMERA_VIEWS` order; returns it. (`cycle()` does the same and returns the family.) */
  cycleView(): CameraView;
  /** true while the player holds the look-back key */
  readonly lookBack: boolean;
  /** Looks back from the current view while on (a cut each way). */
  setLookBack(on: boolean): void;
  /** true while the title screen's slow orbit round the car is on */
  readonly showcase: boolean;
  /** The title screen's slow orbit round the car, in place of the player's view while on. */
  setShowcase(on: boolean): void;
  /** increments whenever fov, near, far or aspect change */
  readonly projectionVersion: number;
  readonly cutCount: number;
  /** roadside anchors along the road (for debugging and tests) */
  readonly anchors: readonly RoadsideAnchor[];
  /** index into `anchors` of the roadside shot on air, -1 if none */
  readonly roadsideAnchor: number;
  /** subscribe to cuts; returns an unsubscribe */
  onCut(cb: (cut: CameraCut) => void): () => void;
  /** place the active rig without smoothing on the next update (e.g. after `car.resetTo`) */
  snap(): void;
}

const DEFAULT_FAR = 1500;

/** Every rig the director can put on air: the eight views, their turned-round forms and the title orbit. */
type RigKey = CameraView | 'chaseBack' | 'cockpitBack' | 'boot' | 'topBack' | 'showcase';

/** The rig on air while the player looks back from a view. */
const LOOK_BACK: Readonly<Record<CameraView, RigKey>> = Object.freeze({
  chase: 'chaseBack',
  cockpit: 'cockpitBack',
  bonnet: 'boot',
  left: 'right',
  right: 'left',
  front: 'chase',
  top: 'topBack',
  roadside: 'chaseBack',
});

/** The built-in car's measurements, for a director given no `views` (see car-fit.ts). */
const DESIGN_VIEW_CAR = Object.freeze({ lengthM: 4.7, heightM: 1.07, frontM: 2.35, tailM: 2.35, chaseHeightM: 1.65 });
const TELEPORT_TURN = (55 * Math.PI) / 180;
/** A hinted road search answering farther than this from the centre line is re-run globally, metres. */
const STALE_HINT_LATERAL = 25;

export function createCameraDirector(
  ctx: CameraDirectorContext,
  options: CameraDirectorOptions = {},
): StradaCameraDirector {
  const road = ctx.road;
  const far = options.far ?? DEFAULT_FAR;
  const referenceAspect = options.referenceAspect ?? REFERENCE_ASPECT;
  const teleportDistance = options.teleportDistance ?? 6;
  let aspect = validAspect(ctx.aspect) ? ctx.aspect : 16 / 9;

  const chaseTuning: ChaseTuning = { ...DEFAULT_CHASE_TUNING, ...options.tpv };
  const cockpitTuning: CockpitTuning = { ...DEFAULT_COCKPIT_TUNING, ...options.fpv };
  const roadsideTuning: RoadsideTuning = { ...DEFAULT_ROADSIDE_TUNING, ...options.roadside };
  const selectionParams: SelectionParams = { ...DEFAULT_SELECTION_PARAMS, ...options.selection };

  const anchors = generateRoadsideAnchors(road, options.anchors);
  const roadside = createRoadsideRig(anchors, { length: road.length, closed: road.closed }, roadsideTuning, selectionParams);
  const viewSet = options.views ?? viewTunings(DESIGN_VIEW_CAR);
  const heightAt = ctx.heightAt ?? null;
  const cockpitRig = createCockpitRig(cockpitTuning);
  const rigs: Record<RigKey, Rig> = {
    chase: createChaseRig(chaseTuning),
    cockpit: cockpitRig,
    roadside,
    bonnet: createMountRig(viewSet.bonnet),
    left: createOrbitRig(viewSet.left, heightAt),
    right: createOrbitRig(viewSet.right, heightAt),
    front: createOrbitRig(viewSet.front, heightAt),
    top: createOrbitRig(viewSet.top, heightAt),
    chaseBack: createOrbitRig(viewSet.chaseBack, heightAt),
    cockpitBack: createTurnedRig(cockpitRig),
    boot: createMountRig(viewSet.boot),
    topBack: createOrbitRig(viewSet.topBack, heightAt),
    showcase: createOrbitRig(viewSet.showcase, heightAt),
  };
  const initialLens: Record<CameraMode, Lens> = {
    tpv: { fovDeg: chaseTuning.fovDeg, near: chaseTuning.near },
    fpv: { fovDeg: cockpitTuning.fovDeg, near: cockpitTuning.near },
    roadside: { fovDeg: roadsideTuning.fovRangeDeg[0], near: roadsideTuning.tripodNear },
  };

  let view: CameraView = isCameraView(options.initialView)
    ? options.initialView
    : options.initialMode !== undefined && CAMERA_MODES.includes(options.initialMode)
      ? viewForMode(options.initialMode)
      : 'chase';
  let lookBack = false;
  let showcase = false;
  let onAir: RigKey = view;
  const familyOf = (): CameraMode => viewFamily(view);
  const camera = new PerspectiveCamera(60, aspect, initialLens[familyOf()].near, far);
  camera.name = 'strada-camera';
  let projectionVersion = 0;
  const lens: Lens = { ...initialLens[familyOf()] };
  applyProjection();
  placeAtRoadStart();

  let pendingCut: CameraCutReason | null = 'start';
  let cutCount = 0;
  const cutListeners = new Set<(cut: CameraCut) => void>();
  let time = 0;
  let carDistance: number | undefined;
  let hasPrevious = false;
  const previousPosition = new Vector3();
  const previousQuaternion = new Quaternion();

  // Reused every frame; `state` and `cockpitAnchor` are filled in before any rig sees it.
  const frame: { -readonly [K in keyof RigFrame]: RigFrame[K] } = {
    state: undefined as unknown as VehicleState,
    cockpitAnchor: undefined as unknown as Object3D,
    dt: 0,
    time: 0,
    snap: true,
    road,
    carDistance: 0,
    camera,
    position: new Vector3(),
    quaternion: new Quaternion(),
    forward: new Vector3(),
    up: new Vector3(),
    right: new Vector3(),
    velocity: new Vector3(),
  };

  function applyProjection(): void {
    const fov = verticalFovForAspect(lens.fovDeg, aspect, referenceAspect);
    if (camera.fov === fov && camera.near === lens.near && camera.far === far && camera.aspect === aspect) return;
    camera.fov = fov;
    camera.near = lens.near;
    camera.far = far;
    camera.aspect = aspect;
    camera.updateProjectionMatrix();
    projectionVersion += 1;
  }

  function placeAtRoadStart(): void {
    if (!(road.length > 0)) return;
    const start = road.sample(0);
    camera.position.set(start.position.x, start.position.y + 3, start.position.z);
    camera.lookAt(start.position.x + start.tangent.x * 20, start.position.y + 1, start.position.z + start.tangent.z * 20);
    camera.updateMatrixWorld();
  }

  function emitCut(reason: CameraCutReason): void {
    cutCount += 1;
    const cut: CameraCut = { mode: familyOf(), reason, count: cutCount };
    for (const listener of [...cutListeners]) {
      try {
        listener(cut);
      } catch (error) {
        console.error('[camera] cut listener failed:', error);
      }
    }
  }

  /**
   * The car's arc-length position. The previous frame's value is a hint for RoadPath's windowed
   * search; after a start, teleport or snap (car reset) there is no valid hint. A hinted result
   * that lands implausibly far from the road means the hint was stale, so search globally.
   */
  function locateCar(hint: number | undefined): number {
    if (!(road.length > 0)) return 0;
    let nearest = road.closest(frame.position, hint);
    if (hint !== undefined && !(Math.abs(nearest.lateral) <= STALE_HINT_LATERAL)) nearest = road.closest(frame.position);
    return Number.isFinite(nearest.distance) ? nearest.distance : 0;
  }

  function setView(next: CameraView): void {
    if (!isCameraView(next) || next === view) return;
    view = next;
    pendingCut = 'mode';
  }

  function setMode(next: CameraMode): void {
    if (!CAMERA_MODES.includes(next)) return;
    setView(viewForMode(next));
  }

  function rigKey(): RigKey {
    if (showcase) return 'showcase';
    return lookBack ? LOOK_BACK[view] : view;
  }

  return {
    get mode() {
      return familyOf();
    },
    get view() {
      return view;
    },
    get lookBack() {
      return lookBack;
    },
    get showcase() {
      return showcase;
    },
    setView,
    cycleView(): CameraView {
      const index = CAMERA_VIEWS.indexOf(view);
      setView(CAMERA_VIEWS[(index + 1) % CAMERA_VIEWS.length] ?? 'chase');
      return view;
    },
    setLookBack(on: boolean): void {
      lookBack = on === true;
    },
    setShowcase(on: boolean): void {
      showcase = on === true;
    },
    camera,
    get projectionVersion() {
      return projectionVersion;
    },
    get cutCount() {
      return cutCount;
    },
    anchors,
    get roadsideAnchor() {
      return roadside.selection.current;
    },

    cycle(): CameraMode {
      const index = CAMERA_VIEWS.indexOf(view);
      setView(CAMERA_VIEWS[(index + 1) % CAMERA_VIEWS.length] ?? 'chase');
      return familyOf();
    },

    setMode,

    setAspect(next: number): void {
      if (!validAspect(next) || next === aspect) return;
      aspect = next;
      applyProjection();
    },

    onCut(cb) {
      cutListeners.add(cb);
      return () => {
        cutListeners.delete(cb);
      };
    },

    snap(): void {
      pendingCut ??= 'snap';
    },

    update(state: VehicleState, cockpitAnchor: Object3D, dt: number): PerspectiveCamera {
      const step = Number.isFinite(dt) && dt > 0 ? Math.min(dt, MAX_FRAME_DT) : 0;
      if (!isFiniteState(state)) {
        // A physics blow-up: hold the last view and re-place cleanly once the state recovers.
        hasPrevious = false;
        pendingCut ??= 'teleport';
        return camera;
      }
      time += step;

      // a change of view, of look-back or of the title orbit is a cut: the new rig is placed at once
      const key = rigKey();
      if (key !== onAir) {
        onAir = key;
        pendingCut ??= 'mode';
      }

      frame.position.set(state.position.x, state.position.y, state.position.z);
      frame.quaternion.set(state.quaternion.x, state.quaternion.y, state.quaternion.z, state.quaternion.w).normalize();
      frame.velocity.set(state.linearVelocity.x, state.linearVelocity.y, state.linearVelocity.z);
      frame.forward.set(1, 0, 0).applyQuaternion(frame.quaternion);
      frame.up.set(0, 1, 0).applyQuaternion(frame.quaternion);
      frame.right.set(0, 0, 1).applyQuaternion(frame.quaternion);

      if (hasPrevious && pendingCut === null) {
        const jump = frame.position.distanceTo(previousPosition);
        const allowed = Math.max(teleportDistance, frame.velocity.length() * step * 3 + 2);
        const turned = 2 * Math.acos(Math.min(1, Math.abs(frame.quaternion.dot(previousQuaternion))));
        if (jump > allowed || turned > TELEPORT_TURN) pendingCut = 'teleport';
      }
      previousPosition.copy(frame.position);
      previousQuaternion.copy(frame.quaternion);
      hasPrevious = true;

      const reason = pendingCut;
      pendingCut = null;
      carDistance = locateCar(reason === null || reason === 'mode' ? carDistance : undefined);

      frame.state = state;
      frame.cockpitAnchor = cockpitAnchor;
      frame.dt = reason === null ? step : 0;
      frame.time = time;
      frame.snap = reason !== null;
      frame.carDistance = carDistance;

      const out = rigs[onAir].update(frame);
      lens.fovDeg = out.lens.fovDeg;
      lens.near = out.lens.near;
      applyProjection();
      camera.updateMatrixWorld();

      if (reason !== null) emitCut(reason);
      else if (out.cut) emitCut('shot');
      return camera;
    },
  };
}

function validAspect(aspect: number): boolean {
  return Number.isFinite(aspect) && aspect > 0;
}

function isFiniteState(state: VehicleState): boolean {
  const p = state.position;
  const q = state.quaternion;
  const v = state.linearVelocity;
  return (
    Number.isFinite(p.x) &&
    Number.isFinite(p.y) &&
    Number.isFinite(p.z) &&
    Number.isFinite(q.x) &&
    Number.isFinite(q.y) &&
    Number.isFinite(q.z) &&
    Number.isFinite(q.w) &&
    q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w > 1e-12 &&
    Number.isFinite(v.x) &&
    Number.isFinite(v.y) &&
    Number.isFinite(v.z)
  );
}
