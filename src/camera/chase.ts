/**
 * TPV chase camera: behind and above the car with a slight look-ahead.
 *
 * - Heading: an angle spring follows the car's yaw (blended a little toward the velocity
 *   direction, so slides show the car's angle). It lags slightly in corners, which shows the
 *   car's flank, like a camera car following on a gimbal.
 * - Pitch: follows half the road slope, so downhill the camera rises and the road stays in view.
 * - Position: a vector spring on the boom end with partial velocity feed-forward. At constant
 *   speed it trails by 2(1−k)v/ω (about 1.8 m at 220 km/h), a natural pull-back; it also
 *   lags under acceleration and closes in under braking.
 * - Look target: rigidly ahead of the car, lightly smoothed to filter suspension chatter.
 * - The horizon never rolls. The camera is kept above the road surface.
 *
 * All springs are exact, so the motion is the same at 30, 60 or 144 fps; with an interpolated
 * vehicle state there is no stepping between 120 Hz physics and the display rate.
 */
import { Vector3 } from 'three/webgpu';
import type { Rig, RigFrame, RigOutput } from './rig';
import { clamp, smoothstep } from './rig';
import type { SpringParams } from './spring';
import {
  createSpring1,
  createSpring3,
  snapSpring1,
  snapSpring3,
  stepAngleSpring,
  stepSpring1,
  stepSpring3,
  wrapPi,
} from './spring';

export interface ChaseTuning {
  /** design vertical FOV, degrees */
  readonly fovDeg: number;
  /** extra FOV at high speed, degrees (0 keeps the projection fixed, best for stable CSM) */
  readonly speedFovDeg: number;
  readonly near: number;
  /** boom length behind the chassis origin, metres */
  readonly distance: number;
  /** camera height above the chassis origin, metres */
  readonly height: number;
  /** aim height above the chassis origin, metres */
  readonly lookHeight: number;
  /** aim distance ahead of the car at standstill, metres */
  readonly lookAhead: number;
  /** extra aim distance per m/s of speed, seconds */
  readonly lookAheadPerMps: number;
  readonly lookAheadMax: number;
  /** share of the slide angle (velocity vs heading) the boom follows */
  readonly velocityHeadingBlend: number;
  /** largest slide angle followed, radians */
  readonly maxSlipFollow: number;
  /** share of the car's pitch the boom follows */
  readonly pitchFollow: number;
  readonly yaw: SpringParams;
  readonly pitch: SpringParams;
  readonly position: SpringParams;
  readonly look: SpringParams;
  /** minimum height above the road surface, metres */
  readonly minClearance: number;
}

export const DEFAULT_CHASE_TUNING: ChaseTuning = Object.freeze({
  fovDeg: 60,
  speedFovDeg: 0,
  near: 0.1,
  distance: 6.4,
  height: 1.65,
  lookHeight: 0.65,
  lookAhead: 1.5,
  lookAheadPerMps: 0.045,
  lookAheadMax: 4.5,
  velocityHeadingBlend: 0.35,
  maxSlipFollow: 0.45,
  pitchFollow: 0.5,
  yaw: Object.freeze({ omega: 4, feedForward: 0.6 }),
  pitch: Object.freeze({ omega: 3, feedForward: 0.5 }),
  position: Object.freeze({ omega: 6.5, feedForward: 0.9 }),
  look: Object.freeze({ omega: 16, feedForward: 1 }),
  minClearance: 0.6,
});

export function createChaseRig(tuning: ChaseTuning): Rig {
  const yaw = createSpring1();
  const pitch = createSpring1();
  const position = createSpring3();
  const look = createSpring3();
  const desired = new Vector3();
  const aim = new Vector3();
  const lastDesired = new Vector3();
  const lastAim = new Vector3();
  const boom = new Vector3();
  const heading = new Vector3();
  const targetVelocity = new Vector3();
  let lastYawTarget = 0;
  let lastPitchTarget = 0;
  let initialised = false;
  const lens = { fovDeg: tuning.fovDeg, near: tuning.near };
  const output: RigOutput = { lens, cut: false };

  return {
    update(f: RigFrame): RigOutput {
      const { forward, velocity } = f;
      const dt = f.dt;
      const snap = f.snap || !initialised;

      // Heading the boom points along: the car's yaw, nudged toward its direction of travel.
      const horizontal = Math.hypot(forward.x, forward.z);
      let yawTarget = horizontal > 0.15 ? Math.atan2(forward.z, forward.x) : lastYawTarget;
      const travel = Math.hypot(velocity.x, velocity.z);
      if (f.state.speedMps > 1 && travel > 3) {
        const slip = clamp(
          wrapPi(Math.atan2(velocity.z, velocity.x) - yawTarget),
          -tuning.maxSlipFollow,
          tuning.maxSlipFollow,
        );
        yawTarget = wrapPi(yawTarget + slip * tuning.velocityHeadingBlend * smoothstep(3, 12, travel));
      }
      const pitchTarget = clamp(Math.asin(clamp(forward.y, -1, 1)), -0.4, 0.4) * tuning.pitchFollow;

      if (snap) {
        snapSpring1(yaw, yawTarget, 0, tuning.yaw);
        snapSpring1(pitch, pitchTarget, 0, tuning.pitch);
      } else if (dt > 0) {
        stepAngleSpring(yaw, yawTarget, wrapPi(yawTarget - lastYawTarget) / dt, tuning.yaw, dt);
        stepSpring1(pitch, pitchTarget, (pitchTarget - lastPitchTarget) / dt, tuning.pitch, dt);
      }
      lastYawTarget = yawTarget;
      lastPitchTarget = pitchTarget;

      const cosPitch = Math.cos(pitch.value);
      boom.set(cosPitch * Math.cos(yaw.value), Math.sin(pitch.value), cosPitch * Math.sin(yaw.value));
      desired.copy(f.position).addScaledVector(boom, -tuning.distance);
      desired.y += tuning.height;

      heading.set(forward.x, 0, forward.z);
      if (heading.lengthSq() < 1e-6) heading.set(boom.x, 0, boom.z);
      heading.normalize();
      const speed = Math.abs(f.state.speedMps);
      const ahead = Math.min(tuning.lookAhead + tuning.lookAheadPerMps * speed, tuning.lookAheadMax);
      aim.copy(f.position).addScaledVector(heading, ahead);
      aim.y += tuning.lookHeight;

      if (snap) {
        snapSpring3(position, desired, velocity, tuning.position);
        snapSpring3(look, aim, velocity, tuning.look);
      } else if (dt > 0) {
        targetVelocity.subVectors(desired, lastDesired).divideScalar(dt);
        stepSpring3(position, desired, targetVelocity, tuning.position, dt);
        targetVelocity.subVectors(aim, lastAim).divideScalar(dt);
        stepSpring3(look, aim, targetVelocity, tuning.look, dt);
      }
      lastDesired.copy(desired);
      lastAim.copy(aim);
      initialised = true;

      keepAboveRoad(f, position.value, position.velocity, tuning.minClearance);

      f.camera.position.set(position.value.x, position.value.y, position.value.z);
      f.camera.up.set(0, 1, 0);
      f.camera.lookAt(look.value.x, look.value.y, look.value.z);

      lens.fovDeg = tuning.fovDeg + tuning.speedFovDeg * smoothstep(8, 60, speed);
      lens.near = tuning.near;
      return output;
    },
  };
}

function keepAboveRoad(
  f: RigFrame,
  value: { x: number; y: number; z: number },
  velocity: { y: number },
  clearance: number,
): void {
  const nearest = f.road.closest(value, f.carDistance);
  const surface = f.road.sample(nearest.distance);
  if (Math.abs(nearest.lateral) > surface.halfWidth + 6) return;
  const minY = surface.position.y + clearance;
  if (value.y < minY) {
    value.y = minY;
    if (velocity.y < 0) velocity.y = 0;
  }
}
