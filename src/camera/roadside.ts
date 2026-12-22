/**
 * Roadside director: fixed trackside cameras that hand off as the car passes, plus occasional
 * drone shots from 20–35 m up.
 *
 * - The shot on air comes from `selection.ts` (nearest anchor ahead with hysteresis, cut after
 *   the car passes, minimum shot length, line-of-sight aware).
 * - Each shot's FOV is chosen at the cut and held for the whole shot: tighter (35°) when the
 *   car starts far away, wider (50°) when it starts close. Holding it keeps the projection,
 *   and with it the CSM cascades and TRAA history, stable during the shot.
 * - The camera aims at the car with lag (a spring with partial feed-forward) and a little lead
 *   room ahead of it, like an operator panning a tripod head; the car is never allowed to
 *   drift out of frame. Drones hover with a slow, small drift.
 */
import { Vector3 } from 'three/webgpu';
import type { RoadsideAnchor } from './anchors';
import type { Rig, RigFrame, RigOutput } from './rig';
import { smoothstep } from './rig';
import { DEFAULT_SELECTION_PARAMS, createSelectionState, updateShot } from './selection';
import type { SelectionParams, SelectionState, TrackInfo } from './selection';
import type { SpringParams } from './spring';
import { createSpring3, stepSpring3 } from './spring';

export interface RoadsideTuning {
  /** tripod FOV range, degrees [tight, wide] */
  readonly fovRangeDeg: readonly [number, number];
  /** car distance at the cut that maps to the wide and the tight FOV, metres [near, far] */
  readonly zoomDistance: readonly [number, number];
  readonly droneFovDeg: number;
  readonly tripodNear: number;
  readonly droneNear: number;
  /** aim height above the chassis origin, metres */
  readonly lookHeight: number;
  /** seconds of the car's motion added to the aim point (lead room) */
  readonly leadTime: number;
  /** aim spring: lag behind the car */
  readonly look: SpringParams;
  /** the car stays within this fraction of the half-FOV from the frame centre */
  readonly keepInFrame: number;
  /** drone hover drift amplitude, metres */
  readonly droneDrift: number;
}

export const DEFAULT_ROADSIDE_TUNING: RoadsideTuning = Object.freeze({
  fovRangeDeg: [35, 50] as const,
  zoomDistance: [15, 70] as const,
  droneFovDeg: 44,
  tripodNear: 0.2,
  droneNear: 0.5,
  lookHeight: 0.5,
  leadTime: 0.12,
  look: Object.freeze({ omega: 4.5, feedForward: 0.85 }),
  keepInFrame: 0.6,
  droneDrift: 0.35,
});

export interface RoadsideRig extends Rig {
  /** the selection state (current anchor index, travel direction) */
  readonly selection: Readonly<SelectionState>;
}

export function createRoadsideRig(
  anchors: readonly RoadsideAnchor[],
  track: TrackInfo,
  tuning: RoadsideTuning,
  selectionParams: SelectionParams = DEFAULT_SELECTION_PARAMS,
): RoadsideRig {
  let selection = createSelectionState();
  const look = createSpring3();
  const aim = new Vector3();
  const lastAim = new Vector3();
  const carAim = new Vector3();
  const position = new Vector3();
  const aimVelocity = new Vector3();
  const toLook = new Vector3();
  const toCar = new Vector3();
  const fallbackPosition = new Vector3();
  let hasFallback = false;
  let shotStart = 0;
  let shotFov = tuning.fovRangeDeg[0];
  let shotNear = tuning.tripodNear;
  const lens = { fovDeg: shotFov, near: shotNear };
  const output = { lens, cut: false };

  return {
    get selection() {
      return selection;
    },

    update(f: RigFrame): RigOutput {
      const tangent = f.road.sample(f.carDistance).tangent;
      const along = f.velocity.x * tangent.x + f.velocity.y * tangent.y + f.velocity.z * tangent.z;
      if (f.snap) {
        // Fresh director state; "ahead" follows the motion, or the way the car faces when parked.
        const facing = f.forward.x * tangent.x + f.forward.y * tangent.y + f.forward.z * tangent.z;
        const moving = Math.abs(along) > selectionParams.reverseSpeed;
        selection = createSelectionState((moving ? along : facing) >= 0 ? 1 : -1);
      }
      const changed = updateShot(anchors, track, f.carDistance, along, f.dt, selection, selectionParams);
      const anchor = selection.current >= 0 ? anchors[selection.current] : undefined;

      carAim.copy(f.position);
      carAim.y += tuning.lookHeight;
      aim.copy(carAim).addScaledVector(f.velocity, tuning.leadTime);
      const newShot = changed || f.snap;

      if (anchor === undefined) {
        // No usable anchor (degenerate road): a fixed camera beside the car, re-placed when the
        // car gets far away.
        if (newShot || !hasFallback || fallbackPosition.distanceTo(f.position) > 80) {
          fallbackPosition.copy(f.position).addScaledVector(f.forward, 14).addScaledVector(f.right, 6);
          fallbackPosition.y += 2.5;
          hasFallback = true;
        }
        position.copy(fallbackPosition);
        shotFov = tuning.fovRangeDeg[1];
        shotNear = tuning.tripodNear;
      } else {
        if (newShot) {
          shotStart = f.time;
          if (anchor.kind === 'drone') {
            shotFov = tuning.droneFovDeg;
            shotNear = tuning.droneNear;
          } else {
            const distance = Math.hypot(
              anchor.position.x - f.position.x,
              anchor.position.y - f.position.y,
              anchor.position.z - f.position.z,
            );
            const [tight, wide] = tuning.fovRangeDeg;
            shotFov = wide + (tight - wide) * smoothstep(tuning.zoomDistance[0], tuning.zoomDistance[1], distance);
            shotNear = tuning.tripodNear;
          }
        }
        position.set(anchor.position.x, anchor.position.y, anchor.position.z);
        if (anchor.kind === 'drone' && tuning.droneDrift > 0) {
          const t = f.time - shotStart;
          const phase = anchor.index * 1.7;
          position.x += tuning.droneDrift * Math.sin(t * 0.23 + phase);
          position.y += 0.6 * tuning.droneDrift * Math.sin(t * 0.31 + 2 * phase);
          position.z += tuning.droneDrift * Math.sin(t * 0.17 + 3 * phase);
        }
      }

      if (newShot) {
        // Open each shot with the car framed; the lag builds up from there.
        look.value.x = aim.x;
        look.value.y = aim.y;
        look.value.z = aim.z;
        look.velocity.x = f.velocity.x;
        look.velocity.y = f.velocity.y;
        look.velocity.z = f.velocity.z;
      } else if (f.dt > 0) {
        aimVelocity.subVectors(aim, lastAim).divideScalar(f.dt);
        stepSpring3(look, aim, aimVelocity, tuning.look, f.dt);
      }
      lastAim.copy(aim);

      // Keep the car in frame however fast it crosses (a close pass at speed).
      toLook.set(look.value.x - position.x, look.value.y - position.y, look.value.z - position.z);
      toCar.subVectors(carAim, position);
      const maxAngle = tuning.keepInFrame * ((shotFov * Math.PI) / 360);
      const angle = toLook.angleTo(toCar);
      if (angle > maxAngle && angle > 1e-6) {
        const pull = 1 - maxAngle / angle;
        look.value.x += (carAim.x - look.value.x) * pull;
        look.value.y += (carAim.y - look.value.y) * pull;
        look.value.z += (carAim.z - look.value.z) * pull;
      }

      f.camera.position.copy(position);
      f.camera.up.set(0, 1, 0);
      f.camera.lookAt(look.value.x, look.value.y, look.value.z);

      lens.fovDeg = shotFov;
      lens.near = shotNear;
      output.cut = changed;
      return output;
    },
  };
}
