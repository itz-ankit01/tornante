/**
 * The camera of photo mode and the garage: it circles the standing car, held by the player.
 * Walls, ground and the tunnel stop it, so it never looks from inside something solid.
 */
import { MathUtils, PerspectiveCamera, Vector3 } from 'three/webgpu';
import type { PhysicsContext, Vec3 } from './types';

const PITCH_MIN = -4;
const PITCH_MAX = 70;
const DISTANCE_MIN = 2.9;
const DISTANCE_MAX = 16;
const FOV_MIN = 14;
const FOV_MAX = 70;
/** kept clear of what the camera would run into, metres */
const CLEARANCE = 0.3;
const LOOK_HEIGHT = 0.62;
/** how far the camera rises to see over something low, and in what steps, degrees */
const RISE_MAX = 42;
const RISE_STEP = 3;
const WIDEST = 80;
const PITCH_INSIDE = 14;

export interface PhotoCamera {
  readonly camera: PerspectiveCamera;
  /** Stands at the front corner of the car. `aside` moves the car off the middle of the picture (-1 .. 1, positive = car to the left). */
  frame(car: Vec3, forward: Vec3, aspect: number, aside: number): void;
  /** degrees */
  turn(yaw: number, pitch: number): void;
  /** above 1 = further away */
  dolly(factor: number): void;
  /** above 1 = a wider lens */
  zoom(factor: number): void;
  setAspect(aspect: number): void;
}

/** `enclosed`: the car stands in a tunnel, whose vault nothing in the physics marks */
export function createPhotoCamera(physics: PhysicsContext, heightAt: (x: number, z: number) => number, enclosed: () => boolean, far: number): PhotoCamera {
  const camera = new PerspectiveCamera(38, 1, 0.1, far);
  camera.name = 'photo-camera';
  const target = new Vector3();
  /** low on the car: what this point is seen from, sees the whole car */
  const sill = new Vector3();
  const direction = new Vector3();
  const across = new Vector3();
  let heading = 0;
  let yaw = 0;
  let pitch = 0;
  let distance = 6;
  let aside = 0;
  let fov = 38;
  const { RAPIER, world } = physics;

  /** how far the camera can stand off that way, up to `distance`; leaves the way in `direction` */
  const reachAt = (a: number, pitchDeg: number): number => {
    const p = MathUtils.degToRad(pitchDeg);
    direction.set(Math.cos(a) * Math.cos(p), Math.sin(p), Math.sin(a) * Math.cos(p));
    // the player's own car is the only dynamic body
    const hit = world.castRay(new RAPIER.Ray(sill, direction), distance + CLEARANCE, true, RAPIER.QueryFilterFlags.EXCLUDE_DYNAMIC);
    return hit === null ? distance : Math.max(1, hit.timeOfImpact - CLEARANCE);
  };

  const place = (): void => {
    const a = heading + MathUtils.degToRad(yaw);
    // a guard rail or a parapet in the way: look over it
    const inside = enclosed();
    let best = inside ? Math.min(pitch, PITCH_INSIDE) : pitch;
    let reach = reachAt(a, best);
    for (let p = best + RISE_STEP; !inside && reach < distance && p <= pitch + RISE_MAX; p += RISE_STEP) {
      const r = reachAt(a, p);
      if (r > reach + 0.2) {
        reach = r;
        best = p;
      }
    }
    reachAt(a, best);
    // a wall: as far back as it allows, with a lens wide enough to keep the picture
    const tan = Math.min(Math.tan(MathUtils.degToRad(WIDEST / 2)), (Math.tan(MathUtils.degToRad(fov / 2)) * distance) / reach);
    camera.fov = MathUtils.radToDeg(2 * Math.atan(tan));
    camera.position.copy(target).addScaledVector(direction, reach);
    // (a road or a floor the ray only grazed; far above it is the hill over a tunnel)
    const ground = heightAt(camera.position.x, camera.position.z) + CLEARANCE;
    if (camera.position.y < ground && ground - camera.position.y < 1.5) camera.position.y = ground;
    // looking past the car moves it off the middle, by a share of what the lens sees there
    across.set(Math.sin(a), 0, -Math.cos(a));
    const half = tan * camera.aspect * reach;
    camera.lookAt(target.x + across.x * half * aside, target.y, target.z + across.z * half * aside);
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld();
  };

  return {
    camera,
    frame(car, forward, aspect, side): void {
      const floor = Math.max(heightAt(car.x, car.z), car.y - 0.8);
      target.set(car.x, car.y + LOOK_HEIGHT, car.z);
      sill.set(car.x, Math.min(target.y, (enclosed() ? car.y : floor) + 0.35), car.z);
      heading = Math.atan2(forward.z, forward.x);
      yaw = -38; // the car's left front corner: the open side of the road
      pitch = 7;
      distance = side === 0 ? 6.4 : 8.6; // beside a panel there is less room
      fov = 38;
      camera.aspect = aspect;
      aside = side;
      place();
    },
    turn(byYaw, byPitch): void {
      yaw += byYaw;
      pitch = MathUtils.clamp(pitch + byPitch, PITCH_MIN, PITCH_MAX);
      place();
    },
    dolly(factor): void {
      distance = MathUtils.clamp(distance * factor, DISTANCE_MIN, DISTANCE_MAX);
      place();
    },
    zoom(factor): void {
      fov = MathUtils.clamp(fov * factor, FOV_MIN, FOV_MAX);
      place();
    },
    setAspect(aspect): void {
      camera.aspect = aspect;
      place();
    },
  };
}
