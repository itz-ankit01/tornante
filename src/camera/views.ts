/**
 * The player's camera views and the rigs behind the views that are not the chase, cockpit or
 * roadside camera.
 *
 *   1 chase     behind and above (chase.ts)
 *   2 cockpit   the driver's eye (cockpit.ts)
 *   3 bonnet    on the bonnet, just ahead of the windscreen, looking down the road
 *   4 left      beside the car on its left, looking across at it
 *   5 right     the same on the right
 *   6 front     ahead of the car, facing it
 *   7 top       high above the car, the car pointing up the screen
 *   8 roadside  trackside tripods (roadside.ts)
 *
 * Holding the look-back key turns each view round: the chase camera moves ahead of the car and
 * looks back over it, the cockpit looks out of the rear window, the bonnet camera moves to the
 * boot lid, left and right swap, the front camera becomes the chase camera, the top view turns the
 * car to point down the screen, and the roadside view gives way to the chase camera looking back.
 *
 * The car-mounted rigs here follow the car's heading through a stiff angle spring (no roll, no
 * pitch, so the horizon stays level) and its height through a soft one, which keeps body roll
 * and suspension chatter out of the picture while the car stays where it is in the frame. A
 * camera that would end up inside the ground (a cutting, a rock wall beside the road) is drawn in
 * along its boom towards the car, and is never lower than the road or the terrain under it.
 */
import { Quaternion, Vector3 } from 'three/webgpu';
import type { CameraMode } from '../app/types';
import type { Rig, RigFrame, RigOutput } from './rig';
import { clamp, expBlend } from './rig';
import type { SpringParams } from './spring';
import { createSpring1, snapSpring1, stepAngleSpring, stepSpring1, wrapPi } from './spring';

export type CameraView = 'chase' | 'cockpit' | 'bonnet' | 'left' | 'right' | 'front' | 'top' | 'roadside';

/** The order of the number keys, and of C. */
export const CAMERA_VIEWS: readonly CameraView[] = Object.freeze(['chase', 'cockpit', 'bonnet', 'left', 'right', 'front', 'top', 'roadside']);

export const CAMERA_VIEW_LABEL: Readonly<Record<CameraView, string>> = Object.freeze({
  chase: 'Chase camera',
  cockpit: 'Cockpit camera',
  bonnet: 'Bonnet camera',
  left: 'Left side camera',
  right: 'Right side camera',
  front: 'Front camera',
  top: 'Top camera',
  roadside: 'Roadside camera',
});

export function isCameraView(value: unknown): value is CameraView {
  return typeof value === 'string' && (CAMERA_VIEWS as readonly string[]).includes(value);
}

/**
 * The camera family of a view, as the shared contract (`CameraMode`) names it: the cockpit and the
 * bonnet ride in the car, the roadside stands still, every other view follows the car from outside.
 */
export function viewFamily(view: CameraView): CameraMode {
  return view === 'cockpit' || view === 'bonnet' ? 'fpv' : view === 'roadside' ? 'roadside' : 'tpv';
}

/** The view a `CameraMode` stands for when only the family is given (`setMode`, a resume). */
export function viewForMode(mode: CameraMode): CameraView {
  return mode === 'fpv' ? 'cockpit' : mode === 'roadside' ? 'roadside' : 'chase';
}

/** Where the sound is heard from in a view: inside the cabin only in the cockpit. */
export function viewListener(view: CameraView): CameraMode {
  return view === 'cockpit' ? 'fpv' : view === 'roadside' ? 'roadside' : 'tpv';
}

export interface Offset3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

/**
 * A camera carried along with the car at a fixed place in its heading frame (+x along the
 * heading, +y up, +z to the car's right), aimed at a point in the same frame.
 */
export interface OrbitTuning {
  /** design vertical FOV, degrees */
  readonly fovDeg: number;
  readonly near: number;
  readonly offset: Offset3;
  readonly target: Offset3;
  /** 'world': the horizon stays level; 'heading': looking down, the car's heading points up the screen */
  readonly up: 'world' | 'heading' | 'back';
  /** angle spring on the car's heading */
  readonly yaw: SpringParams;
  /** spring on the car's height (filters suspension and kerbs) */
  readonly height: SpringParams;
  /** never closer than this to the ground or the road under the camera, metres */
  readonly clearance: number;
  /** the boom is never drawn in to less than this share of its length */
  readonly minBoom: number;
  /** turns about the car, rad/s (0: a fixed place; the title screen's slow orbit uses it) */
  readonly orbitRate: number;
  /** half the arc the orbit swings through either side of `offset`, radians (0: all the way round) */
  readonly orbitSwing: number;
}

/** A camera fixed to the body (bonnet, boot lid): the car frame, +X forward, +Y up, +Z right. */
export interface MountTuning {
  readonly fovDeg: number;
  readonly near: number;
  readonly offset: Offset3;
  /** degrees below the car's horizontal the camera looks */
  readonly pitchDeg: number;
  /** true: looks backwards */
  readonly back: boolean;
  /** time constant of the smoothing of the body's pitch and roll, seconds (0: rigid) */
  readonly smoothing: number;
}

/** Terrain height under a point, when the world can tell (otherwise only the road is known). */
export type HeightAt = (x: number, z: number) => number;

const YAW_FIRM: SpringParams = Object.freeze({ omega: 6, feedForward: 0.9 });
const HEIGHT_SOFT: SpringParams = Object.freeze({ omega: 5, feedForward: 1 });
/** how fast the boom is drawn in (fast, a wall is coming) and let out again (slow), per second */
const BOOM_IN_TAU = 0.08;
const BOOM_OUT_TAU = 0.6;
/** boom shares tested when the ground is in the way, longest first */
const BOOM_STEPS = [1, 0.85, 0.7, 0.55, 0.42, 0.3];

/**
 * Ground height under a point: the road surface where the point is over the road, the terrain
 * where the world gives one (the higher of the two), -Infinity when neither is known.
 */
function groundUnder(f: RigFrame, x: number, y: number, z: number, heightAt: HeightAt | null): number {
  let ground = Number.NEGATIVE_INFINITY;
  if (heightAt !== null) {
    const h = heightAt(x, z);
    if (Number.isFinite(h)) ground = h;
  }
  const point = { x, y, z };
  const nearest = f.road.closest(point, f.carDistance);
  const surface = f.road.sample(nearest.distance);
  if (Math.abs(nearest.lateral) <= surface.halfWidth + 1.5 && Number.isFinite(surface.position.y)) ground = Math.max(ground, surface.position.y);
  return ground;
}

export function createOrbitRig(tuning: OrbitTuning, heightAt: HeightAt | null): Rig {
  const yaw = createSpring1();
  const height = createSpring1();
  let boom = 1;
  // a swinging orbit starts near one end of its arc, already under way
  let swingPhase = 0.5;
  let orbit = tuning.orbitSwing * Math.cos(swingPhase);
  let lastYawTarget = 0;
  let lastHeightTarget = 0;
  let initialised = false;
  const lens = { fovDeg: tuning.fovDeg, near: tuning.near };
  const output: RigOutput = { lens, cut: false };
  const eye = new Vector3();
  const aim = new Vector3();
  const up = new Vector3();

  return {
    update(f: RigFrame): RigOutput {
      const snap = f.snap || !initialised;
      const dt = f.dt;
      const horizontal = Math.hypot(f.forward.x, f.forward.z);
      const yawTarget = horizontal > 0.15 ? Math.atan2(f.forward.z, f.forward.x) : lastYawTarget;
      const heightTarget = f.position.y;
      if (snap) {
        snapSpring1(yaw, yawTarget, 0, tuning.yaw);
        snapSpring1(height, heightTarget, 0, tuning.height);
        boom = 1;
      } else if (dt > 0) {
        stepAngleSpring(yaw, yawTarget, wrapPi(yawTarget - lastYawTarget) / dt, tuning.yaw, dt);
        stepSpring1(height, heightTarget, (heightTarget - lastHeightTarget) / dt, tuning.height, dt);
        if (tuning.orbitSwing > 0) {
          swingPhase = wrapPi(swingPhase + (tuning.orbitRate / tuning.orbitSwing) * dt);
          orbit = tuning.orbitSwing * Math.cos(swingPhase);
        } else orbit = wrapPi(orbit + tuning.orbitRate * dt);
      }
      lastYawTarget = yawTarget;
      lastHeightTarget = heightTarget;
      initialised = true;

      const a = yaw.value + orbit;
      const hx = Math.cos(a);
      const hz = Math.sin(a);
      // heading frame: forward (hx, 0, hz), right (-hz, 0, hx)
      const base = height.value;
      const px = f.position.x;
      const pz = f.position.z;
      const o = tuning.offset;
      const wantY = base + o.y;

      // draw the boom in while the ground at its end stands above the camera
      let share = BOOM_STEPS[BOOM_STEPS.length - 1]!;
      for (const s of BOOM_STEPS) {
        if (s < tuning.minBoom) break;
        const x = px + (hx * o.x - hz * o.z) * s;
        const z = pz + (hz * o.x + hx * o.z) * s;
        const ground = groundUnder(f, x, wantY, z, heightAt);
        if (!(ground + tuning.clearance > wantY)) {
          share = s;
          break;
        }
        share = Math.max(tuning.minBoom, s);
      }
      if (snap) boom = share;
      else boom += (share - boom) * expBlend(dt, share < boom ? BOOM_IN_TAU : BOOM_OUT_TAU);

      eye.set(px + (hx * o.x - hz * o.z) * boom, wantY, pz + (hz * o.x + hx * o.z) * boom);
      const ground = groundUnder(f, eye.x, eye.y, eye.z, heightAt);
      if (eye.y < ground + tuning.clearance) eye.y = ground + tuning.clearance;

      const t = tuning.target;
      aim.set(px + hx * t.x - hz * t.z, base + t.y, pz + hz * t.x + hx * t.z);
      if (tuning.up === 'heading') up.set(hx, 0, hz);
      else if (tuning.up === 'back') up.set(-hx, 0, -hz);
      else up.set(0, 1, 0);

      f.camera.position.copy(eye);
      f.camera.up.copy(up);
      f.camera.lookAt(aim);
      f.camera.up.set(0, 1, 0);

      lens.fovDeg = tuning.fovDeg;
      lens.near = tuning.near;
      return output;
    },
  };
}

const AXIS_X = new Vector3(1, 0, 0);
const AXIS_Y = new Vector3(0, 1, 0);
const DEG = Math.PI / 180;

export function createMountRig(tuning: MountTuning): Rig {
  const body = new Quaternion();
  const smoothed = new Quaternion();
  const turn = new Quaternion();
  const offset = new Vector3();
  let initialised = false;
  const lens = { fovDeg: tuning.fovDeg, near: tuning.near };
  const output: RigOutput = { lens, cut: false };
  // car frame → camera frame (the camera looks down its −Z): a quarter turn about +Y, plus a half
  // turn for a camera that looks backwards
  const toCamera = new Quaternion().setFromAxisAngle(AXIS_Y, tuning.back ? Math.PI / 2 : -Math.PI / 2);
  const pitch = new Quaternion().setFromAxisAngle(AXIS_X, -clamp(tuning.pitchDeg, -30, 30) * DEG);

  return {
    update(f: RigFrame): RigOutput {
      body.copy(f.quaternion);
      if (f.snap || !initialised || !(tuning.smoothing > 0)) smoothed.copy(body);
      else smoothed.slerp(body, expBlend(f.dt, tuning.smoothing));
      // the heading is never smoothed: the camera must not swing against the car it sits on
      const yawNow = Math.atan2(f.forward.z, f.forward.x);
      const fwd = offset.set(1, 0, 0).applyQuaternion(smoothed);
      const yawSmoothed = Math.atan2(fwd.z, fwd.x);
      turn.setFromAxisAngle(AXIS_Y, -wrapPi(yawNow - yawSmoothed));
      smoothed.premultiply(turn);
      initialised = true;

      offset.set(tuning.offset.x, tuning.offset.y, tuning.offset.z).applyQuaternion(f.quaternion);
      f.camera.position.copy(f.position).add(offset);
      f.camera.quaternion.copy(smoothed).multiply(toCamera).multiply(pitch);

      lens.fovDeg = tuning.fovDeg;
      lens.near = tuning.near;
      return output;
    },
  };
}

/** A rig whose view is the inner rig's turned round about the camera's own vertical axis. */
export function createTurnedRig(inner: Rig): Rig {
  const half = new Quaternion().setFromAxisAngle(AXIS_Y, Math.PI);
  return {
    update(f: RigFrame): RigOutput {
      const out = inner.update(f);
      f.camera.quaternion.multiply(half);
      return out;
    },
  };
}

/** The car-dependent tunings of the extra views (see `fitCamerasToCar`). */
export interface ViewTunings {
  readonly bonnet: MountTuning;
  readonly boot: MountTuning;
  readonly left: OrbitTuning;
  readonly right: OrbitTuning;
  readonly front: OrbitTuning;
  readonly top: OrbitTuning;
  readonly topBack: OrbitTuning;
  readonly chaseBack: OrbitTuning;
  readonly showcase: OrbitTuning;
}

/** Car measurements the views are placed by (car frame, origin on the road at mid-wheelbase). */
export interface ViewCarSize {
  readonly lengthM: number;
  readonly heightM: number;
  /** origin to the front bumper, metres */
  readonly frontM: number;
  /** origin to the rear bumper, metres */
  readonly tailM: number;
  /** the chase camera's height above the origin, metres (the look-back camera matches it) */
  readonly chaseHeightM: number;
}

/** the title's arc: metres from the car, its middle and half its sweep (radians to the left of the nose) */
const SHOWCASE_REACH = 5.5;
const SHOWCASE_MIDDLE = 1.4;
const SHOWCASE_SWING = 0.95;

const orbit = (o: Partial<OrbitTuning> & Pick<OrbitTuning, 'offset' | 'target'>): OrbitTuning =>
  Object.freeze({
    fovDeg: 50,
    near: 0.1,
    up: 'world',
    yaw: YAW_FIRM,
    height: HEIGHT_SOFT,
    clearance: 0.45,
    minBoom: 0.3,
    orbitRate: 0,
    orbitSwing: 0,
    ...o,
  });

/**
 * Where each extra view stands for a car of this size. For the M4 (4.78 m long, 1.41 m tall) the
 * side cameras stand 5.7 m out at roof height, the front camera 4.3 m ahead of the bumper,
 * the top camera 15 m up, the bonnet camera 1.25 m up just ahead of the windscreen.
 */
export function viewTunings(car: ViewCarSize): ViewTunings {
  const L = car.lengthM;
  const H = car.heightM;
  // beside the car at roof height: high enough to see the body over a guard rail or verge plants
  const side = L * 1.1 + 0.4;
  const aimY = H * 0.42;
  return Object.freeze({
    bonnet: Object.freeze({ fovDeg: 62, near: 0.05, offset: { x: car.frontM - 0.4 * L, y: 0.89 * H, z: 0 }, pitchDeg: 2.5, back: false, smoothing: 0.06 }),
    boot: Object.freeze({ fovDeg: 62, near: 0.05, offset: { x: -car.tailM + 0.55, y: 0.85 * H, z: 0 }, pitchDeg: 3, back: true, smoothing: 0.06 }),
    left: orbit({ offset: { x: 0.25, y: H * 1.0, z: -side }, target: { x: 0.25, y: aimY, z: 0 } }),
    right: orbit({ offset: { x: 0.25, y: H * 1.0, z: side }, target: { x: 0.25, y: aimY, z: 0 } }),
    front: orbit({ offset: { x: car.frontM + 4.3, y: H * 0.95, z: 0 }, target: { x: 0, y: aimY, z: 0 }, minBoom: 0.55 }),
    // 15 m up; the near plane at 6 m cuts away leaves and branches at the lens (a forest canopy)
    // and nothing of the car or the road, which are twice as far
    top: orbit({ fovDeg: 55, near: 6, offset: { x: -0.6, y: 15, z: 0 }, target: { x: 1.8, y: 0, z: 0 }, up: 'heading', yaw: { omega: 3.5, feedForward: 0.9 }, minBoom: 1 }),
    topBack: orbit({ fovDeg: 55, near: 6, offset: { x: 0.6, y: 15, z: 0 }, target: { x: -1.8, y: 0, z: 0 }, up: 'back', yaw: { omega: 3.5, feedForward: 0.9 }, minBoom: 1 }),
    chaseBack: orbit({ fovDeg: 58, offset: { x: car.frontM + 3.3, y: car.chaseHeightM, z: 0 }, target: { x: -car.tailM - 4, y: H * 0.3, z: 0 }, minBoom: 0.6 }),
    // the title: to and fro on the open-road side of the car (its left), from its nose to its tail. Right
    // round, the camera went behind the rail and the start gate, and a post stood across the car
    showcase: orbit({ fovDeg: 42, offset: { x: SHOWCASE_REACH * Math.cos(SHOWCASE_MIDDLE), y: H * 0.85, z: -SHOWCASE_REACH * Math.sin(SHOWCASE_MIDDLE) }, target: { x: 0, y: H * 0.4, z: 0 }, orbitRate: 0.09, orbitSwing: SHOWCASE_SWING, minBoom: 0.5 }),
  });
}
