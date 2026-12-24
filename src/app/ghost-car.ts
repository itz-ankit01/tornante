/**
 * The ghost: the player's own car again, as a pale outline of light that drives a recorded lap
 * (src/game/ghost.ts). It shares the car's geometry, touches nothing and casts no shadow. Close to
 * the camera's car it fades out, so it never hides the road or fills the view on the grid.
 */
import { Group, Mesh, MeshBasicNodeMaterial, type Object3D, type Scene, Vector3 } from 'three/webgpu';
import { cameraPosition, float, normalWorld, positionWorld, uniform, vec3 } from 'three/tsl';
import { CAR_PART_ZONE_KEY } from '../car';
import { type GhostPlace, wrapDistance } from '../game';
import type { RoadPath, Vec3 } from './types';

/** the parts that draw the car's shape */
const PARTS = /^(paint|carbon|glass|matte_black|trim_black|wheel|tyre|light_rear)/;
/** fully faded nearer than this to the player's car, fully there beyond, metres */
const FADE_NEAR = 3;
const FADE_FAR = 9;

export interface GhostCar {
  /** `place` null hides it */
  show(place: GhostPlace | null, player: Vec3): void;
  /** how high the car stands over the road's centre line at rest, metres */
  setRise(rise: number): void;
}

export interface GhostCarOptions {
  readonly scene: Scene;
  /** the player's car (its geometry is shared) */
  readonly model: Object3D;
  readonly road: RoadPath;
  readonly startDistance: number;
}

export function createGhostCar(options: GhostCarOptions): GhostCar {
  const { scene, model, road, startDistance } = options;
  const strength = uniform(0);
  const material = new MeshBasicNodeMaterial({ name: 'ghost-car' });
  material.transparent = true;
  material.depthWrite = false;
  material.fog = false;
  const facing = normalWorld.dot(cameraPosition.sub(positionWorld).normalize()).abs().clamp(0, 1);
  material.colorNode = vec3(0.62, 0.86, 1);
  material.opacityNode = float(1).sub(facing).pow(1.6).mul(0.72).add(0.16).mul(strength);

  // its depth goes in first, so only the surface nearest the camera is drawn and not every layer inside
  const depth = new MeshBasicNodeMaterial({ name: 'ghost-car-depth' });
  depth.transparent = true; // drawn with the transparent things, after the world
  depth.colorWrite = false;
  depth.fog = false;
  // a hair further away: the two passes do not work out quite the same depth
  depth.polygonOffset = true;
  depth.polygonOffsetFactor = 2;
  depth.polygonOffsetUnits = 4;

  const root = new Group();
  root.name = 'ghost_car';
  model.updateWorldMatrix(true, true);
  const toCar = model.matrixWorld.clone().invert();
  model.traverse((node) => {
    const part = node as Mesh;
    if (part.userData[CAR_PART_ZONE_KEY] === 'cockpit' || !part.isMesh || !part.visible || Array.isArray(part.material) || !PARTS.test(part.material.name)) return;
    // both before the glass of the player's own car (8)
    for (const [order, m] of [[6, depth], [7, material]] as const) {
      const copy = new Mesh(part.geometry, m);
      copy.matrixAutoUpdate = false;
      copy.matrix.multiplyMatrices(toCar, part.matrixWorld);
      copy.renderOrder = order;
      root.add(copy);
    }
  });
  root.matrixAutoUpdate = false;
  scene.add(root);

  let rise = 0;
  let shown = false;
  const forward = new Vector3();
  const up = new Vector3();
  const right = new Vector3();
  return {
    setRise(next: number): void {
      if (Number.isFinite(next)) rise = next;
    },
    show(place: GhostPlace | null, player: Vec3): void {
      if (place === null) {
        root.visible = false;
        return;
      }
      const s = road.sample(wrapDistance(startDistance + place.offset, road.length));
      up.set(s.up.x, s.up.y, s.up.z);
      right.set(s.right.x, s.right.y, s.right.z);
      forward.set(s.tangent.x, s.tangent.y, s.tangent.z).addScaledVector(right, place.drift).normalize();
      right.crossVectors(forward, up).normalize();
      up.crossVectors(right, forward);
      // the car's own axes: +X forward, +Y up, +Z right
      root.matrix.makeBasis(forward, up, right);
      root.matrix.setPosition(s.position.x + s.right.x * place.lateral + s.up.x * rise, s.position.y + s.right.y * place.lateral + s.up.y * rise, s.position.z + s.right.z * place.lateral + s.up.z * rise);
      root.matrixWorldNeedsUpdate = true;
      const e = root.matrix.elements;
      const away = Math.hypot(e[12]! - player.x, e[13]! - player.y, e[14]! - player.z);
      const t = Math.min(1, Math.max(0, (away - FADE_NEAR) / (FADE_FAR - FADE_NEAR)));
      strength.value = place.finished ? 0 : t * t * (3 - 2 * t);
      // (the first time it is in view whatever its strength, for its shaders to be built)
      root.visible = !shown || strength.value > 0;
      shown = true;
    },
  };
}
