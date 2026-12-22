/**
 * FPV cockpit camera at the car's `cockpitAnchor` (the driver's eye).
 *
 * Pose: the eye position and orientation come from the anchor's world transform, i.e. from the
 * same interpolated model the player sees, so the dash and steering wheel never swim against
 * the view. The anchor may follow the car frame (+X forward) or a camera frame (−Z forward,
 * as a glTF camera node does); the rig detects which of its axes points forward and up by
 * comparing it with the vehicle orientation, and keeps any small authored pitch.
 *
 * Head motion, all subtle and in the car frame:
 * - the head is a critically damped mass on the neck, driven by the car's acceleration: it
 *   moves forward and pitches down under braking, back and up when accelerating, outward and
 *   rolls slightly in corners, and soaks up suspension bumps;
 * - the gaze turns a few degrees into the bend with the yaw rate, as drivers look at the apex.
 */
import { Matrix4, Quaternion, Vector3 } from 'three/webgpu';
import type { Rig, RigFrame, RigOutput } from './rig';
import { clamp, expBlend, smoothstep } from './rig';
import { createSpring1, stepSpring1, wrapPi } from './spring';
import type { Spring1, SpringParams } from './spring';

export interface CockpitTuning {
  /** design vertical FOV, degrees */
  readonly fovDeg: number;
  readonly near: number;
  /** extra gaze pitch, degrees (positive looks up) */
  readonly pitchOffsetDeg: number;
  /** low-pass time constant on the car's acceleration, seconds */
  readonly accelSmoothing: number;
  /** head travel per m/s² of acceleration, metres (x fore-aft, y vertical, z lateral) */
  readonly headGain: Readonly<{ x: number; y: number; z: number }>;
  /** natural frequency of the head on the neck per axis, rad/s */
  readonly headOmega: Readonly<{ x: number; y: number; z: number }>;
  /** largest head travel per axis, metres */
  readonly headMax: number;
  /** gaze pitch per metre of fore-aft head travel, rad/m */
  readonly leanPitch: number;
  /** roll per metre of lateral head travel, rad/m */
  readonly leanRoll: number;
  /** gaze yaw per rad/s of yaw rate, seconds */
  readonly lookIntoTurn: number;
  /** largest gaze yaw into a bend, radians */
  readonly lookIntoTurnMax: number;
  /** how quickly the gaze turns, rad/s */
  readonly lookIntoTurnOmega: number;
  /** low-pass time constant on the yaw rate, seconds */
  readonly yawRateSmoothing: number;
}

export const DEFAULT_COCKPIT_TUNING: CockpitTuning = Object.freeze({
  fovDeg: 70,
  near: 0.08,
  pitchOffsetDeg: 0,
  accelSmoothing: 0.08,
  headGain: Object.freeze({ x: 0.0022, y: 0.001, z: 0.0018 }),
  headOmega: Object.freeze({ x: 8, y: 13, z: 8 }),
  headMax: 0.035,
  leanPitch: 1.1,
  leanRoll: 0.9,
  lookIntoTurn: 0.1,
  lookIntoTurnMax: 0.07,
  lookIntoTurnOmega: 3.5,
  yawRateSmoothing: 0.15,
});

const AXIS_X = new Vector3(1, 0, 0);
const AXIS_Y = new Vector3(0, 1, 0);
const AXIS_Z = new Vector3(0, 0, 1);
const DEG = Math.PI / 180;

export function createCockpitRig(tuning: CockpitTuning): Rig {
  const eye = new Vector3();
  const scale = new Vector3();
  const anchorQuaternion = new Quaternion();
  const correction = new Quaternion();
  const inverseCar = new Quaternion();
  const turn = new Quaternion();
  const accel = new Vector3();
  const worldAccel = new Vector3();
  const bodyAccel = new Vector3();
  const lastVelocity = new Vector3();
  const offset = new Vector3();
  const head = { x: createSpring1(), y: createSpring1(), z: createSpring1() };
  const gaze = createSpring1();
  // The head targets are static offsets (no target velocity), so feed-forward plays no part.
  const headSpring = {
    x: { omega: tuning.headOmega.x, feedForward: 1 },
    y: { omega: tuning.headOmega.y, feedForward: 1 },
    z: { omega: tuning.headOmega.z, feedForward: 1 },
  };
  const gazeSpring = { omega: tuning.lookIntoTurnOmega, feedForward: 1 };
  let yawRate = 0;
  let lastHeading = 0;
  let initialised = false;
  const lens = { fovDeg: tuning.fovDeg, near: tuning.near };
  const output: RigOutput = { lens, cut: false };

  return {
    update(f: RigFrame): RigOutput {
      const anchor = f.cockpitAnchor;
      anchor.updateWorldMatrix(true, false);
      anchor.matrixWorld.decompose(eye, anchorQuaternion, scale);
      inverseCar.copy(f.quaternion).invert();
      anchorToCameraCorrection(inverseCar, anchorQuaternion, correction);

      const heading = Math.atan2(f.forward.z, f.forward.x);
      const dt = f.dt;
      if (f.snap || !initialised) {
        accel.set(0, 0, 0);
        for (const s of [head.x, head.y, head.z, gaze]) {
          s.value = 0;
          s.velocity = 0;
        }
        yawRate = 0;
      } else if (dt > 0) {
        worldAccel.subVectors(f.velocity, lastVelocity).divideScalar(dt);
        accel.lerp(worldAccel, expBlend(dt, tuning.accelSmoothing));
        bodyAccel.copy(accel).applyQuaternion(inverseCar);
        const max = tuning.headMax;
        stepHead(head.x, clamp(-tuning.headGain.x * bodyAccel.x, -max, max), headSpring.x, dt, max);
        stepHead(head.y, clamp(-tuning.headGain.y * bodyAccel.y, -max, max), headSpring.y, dt, max);
        stepHead(head.z, clamp(-tuning.headGain.z * bodyAccel.z, -max, max), headSpring.z, dt, max);

        // Heading angle grows when turning right (toward +Z); positive yaw rate = turning left.
        const rate = -wrapPi(heading - lastHeading) / dt;
        yawRate += (rate - yawRate) * expBlend(dt, tuning.yawRateSmoothing);
        const intoTurn =
          clamp(tuning.lookIntoTurn * yawRate, -tuning.lookIntoTurnMax, tuning.lookIntoTurnMax) *
          smoothstep(2, 12, Math.abs(f.state.speedMps));
        stepSpring1(gaze, intoTurn, 0, gazeSpring, dt);
      }
      lastVelocity.copy(f.velocity);
      lastHeading = heading;
      initialised = true;

      // Head offset is in the car frame (+X forward, +Y up, +Z right).
      offset.set(head.x.value, head.y.value, head.z.value).applyQuaternion(f.quaternion);
      f.camera.position.copy(eye).add(offset);

      // Camera-local axes: +X right, +Y up, −Z forward. Braking moves the head forward (+x)
      // and tips the gaze down; the head swinging outward (+z, right in a left turn) rolls the
      // view clockwise; a positive (left) gaze yaw turns toward −X.
      const q = f.camera.quaternion.copy(anchorQuaternion).multiply(correction);
      q.multiply(turn.setFromAxisAngle(AXIS_Y, gaze.value));
      q.multiply(turn.setFromAxisAngle(AXIS_X, tuning.pitchOffsetDeg * DEG - tuning.leanPitch * head.x.value));
      q.multiply(turn.setFromAxisAngle(AXIS_Z, -tuning.leanRoll * head.z.value));

      lens.fovDeg = tuning.fovDeg;
      lens.near = tuning.near;
      return output;
    },
  };
}

function stepHead(s: Spring1, target: number, p: SpringParams, dt: number, max: number): void {
  stepSpring1(s, target, 0, p, dt);
  if (s.value > max || s.value < -max) {
    s.value = clamp(s.value, -max, max);
    s.velocity = 0;
  }
}

const relative = new Quaternion();
const forwardInAnchor = new Vector3();
const upInAnchor = new Vector3();
const xImage = new Vector3();
const yImage = new Vector3();
const zImage = new Vector3();
const basis = new Matrix4();

/**
 * Rotation that turns the anchor's frame into a camera frame looking along the car's forward
 * axis. `inverseCar` is the inverse of the vehicle orientation. The result is a signed axis
 * permutation, so it only removes the naming convention (car frame vs camera frame) and keeps
 * any small authored tilt of the anchor.
 */
export function anchorToCameraCorrection(inverseCar: Quaternion, anchorWorld: Quaternion, out: Quaternion): Quaternion {
  // anchor-local → car frame, then its inverse maps the car's axes into anchor-local space
  relative.copy(inverseCar).multiply(anchorWorld).invert();
  forwardInAnchor.copy(AXIS_X).applyQuaternion(relative);
  upInAnchor.copy(AXIS_Y).applyQuaternion(relative);
  const forwardAxis = dominantAxis(forwardInAnchor, -1, zImage);
  dominantAxis(upInAnchor, forwardAxis, yImage);
  zImage.negate(); // camera −Z looks forward
  xImage.crossVectors(yImage, zImage);
  basis.makeBasis(xImage, yImage, zImage);
  return out.setFromRotationMatrix(basis);
}

/** Writes the signed unit axis closest to `v` (never axis `exclude`) into `out`; returns its index. */
function dominantAxis(v: Vector3, exclude: number, out: Vector3): number {
  let best = exclude === 0 ? 1 : 0;
  let value = best === 0 ? v.x : v.y;
  let magnitude = -1;
  for (let i = 0; i < 3; i++) {
    if (i === exclude) continue;
    const component = i === 0 ? v.x : i === 1 ? v.y : v.z;
    const size = Math.abs(component);
    if (size > magnitude) {
      magnitude = size;
      best = i;
      value = component;
    }
  }
  const sign = value < 0 ? -1 : 1;
  out.set(best === 0 ? sign : 0, best === 1 ? sign : 0, best === 2 ? sign : 0);
  return best;
}
