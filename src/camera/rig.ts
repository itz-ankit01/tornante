/**
 * Shared shape of the three camera rigs. A rig writes the camera's position and orientation
 * and asks for a lens; the director owns the camera's projection and the cut bookkeeping.
 */
import type { Object3D, PerspectiveCamera, Quaternion, Vector3 } from 'three/webgpu';
import type { RoadPath, VehicleState } from '../app/types';

export interface Lens {
  /** design vertical FOV at the reference aspect, degrees */
  fovDeg: number;
  /** near plane, metres */
  near: number;
}

export interface RigFrame {
  /** render-time (interpolated) vehicle state */
  readonly state: VehicleState;
  readonly cockpitAnchor: Object3D;
  /** seconds since the previous update, 0..MAX_FRAME_DT */
  readonly dt: number;
  /** seconds since the director was created */
  readonly time: number;
  /** place the camera without smoothing (first frame of a shot) */
  readonly snap: boolean;
  readonly road: RoadPath;
  /** the car's arc-length position on the road, metres */
  readonly carDistance: number;
  readonly camera: PerspectiveCamera;
  /** the car's pose and axes in world space (car frame: +X forward, +Y up, +Z right) */
  readonly position: Vector3;
  readonly quaternion: Quaternion;
  readonly forward: Vector3;
  readonly up: Vector3;
  readonly right: Vector3;
  readonly velocity: Vector3;
}

export interface RigOutput {
  readonly lens: Lens;
  /** the rig cut to a new shot this frame (roadside anchor change) */
  readonly cut: boolean;
}

export interface Rig {
  update(frame: RigFrame): RigOutput;
}

export function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** Blend factor of an exponential filter with time constant `tau` over `dt` (0 when dt is 0). */
export function expBlend(dt: number, tau: number): number {
  if (!(dt > 0)) return 0;
  if (!(tau > 0)) return 1;
  return 1 - Math.exp(-dt / tau);
}
