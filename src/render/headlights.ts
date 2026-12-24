/**
 * The car's dipped headlights: real spot lights (so wet asphalt glints, signs and trunks light
 * up and every material responds by itself) with a beam pattern instead of a round cone, and no
 * shadow maps, which keeps them cheap enough to leave on.
 *
 * The pattern is a function of the angle from the beam axis (SpotLight.colorNode, three r188):
 *  - a soft cut-off at the horizon, so oncoming eyes and the sky stay dark;
 *  - below it the intensity falls with the angle about as fast as the road comes closer, so the
 *    road is lit evenly far and near instead of burning in front of the bumper;
 *  - a hot spot straight ahead on a wide, dim spread; a little spill above the cut-off.
 *
 * Quality tiers use either one light per lamp or one light for both (HeadlightSettings.beams).
 * The lights always exist (switching changes their intensity, never the scene's light set, so
 * nothing recompiles); they follow the vehicle given to `attach`.
 */
import { Color, type Object3D, type Scene, SpotLight, Vector3 } from 'three/webgpu';
import { atan, exp, float, Fn, max, mix, pow, smoothstep } from 'three/tsl';
import type { LooseNode } from './tsl-extras';

/** The player's car as the renderer needs it: +X forward, +Y up, +Z right (the CarHandle.model frame). */
export interface VehicleLink {
  readonly object: Object3D;
  /** metres, bumper to bumper */
  readonly length: number;
  readonly width: number;
  readonly height: number;
  /** metres from the origin to the middle of the body along +X (default 0) */
  readonly centerOffset?: number;
  /** local y of the road under the tyres, i.e. minus the origin's height above the road (default 0) */
  readonly groundOffset?: number;
  /** metres between the road and the floor of the car (default 0.14) */
  readonly groundClearance?: number;
}

/** local-frame position of the middle between the two lamps */
function lampAnchor(vehicle: VehicleLink, forward: Vector3, up: Vector3, out: Vector3): Vector3 {
  return out
    .setFromMatrixPosition(vehicle.object.matrixWorld)
    .addScaledVector(forward, (vehicle.centerOffset ?? 0) + vehicle.length / 2 - 0.25)
    .addScaledVector(up, (vehicle.groundOffset ?? 0) + Math.min(0.72, vehicle.height * 0.48));
}

/** half cone of each spot light in radians: the pattern lives inside it */
const HALF_CONE = 0.78;
/** the beam axis points this far below the horizontal, degrees */
const PITCH_DEG = 2.2;
/** candela per lamp in pre-exposed units (see environment.ts for the scale of a dusk sky) */
const LAMP_INTENSITY = 260;
const RANGE = 150;
const RAD_TO_DEG = 180 / Math.PI;

/** Beam pattern: relative intensity for a light-projection coordinate (xy in 0..1, centre on the axis). */
function beamPattern(spread: number): LooseNode {
  const tanHalf = Math.tan(HALF_CONE);
  // SpotLight.colorNode is a TSL function of the light-projection coordinate (r188)
  return Fn(([coord]: [LooseNode]) => {
    const across: LooseNode = atan(coord.x.sub(0.5).mul(2 * tanHalf)).mul(RAD_TO_DEG).abs();
    const up: LooseNode = atan(coord.y.sub(0.5).mul(2 * tanHalf)).mul(RAD_TO_DEG);
    // degrees below the horizon
    const below = float(PITCH_DEG).sub(up);
    const cutoff = smoothstep(-0.7, 0.6, below);
    const knee = 1.3;
    const fall = pow(float(knee).div(max(below, knee)), 1.6);
    const spill = exp(max(below.negate(), 0).div(9).pow(2).negate()).mul(0.04);
    const hot = exp(across.div(10 * spread).pow(2).negate());
    const wide = exp(across.div(30 * spread).pow(2).negate()).mul(0.3);
    const foreground = exp(across.div(40 * spread).pow(2).negate()).mul(0.55);
    const sideways = mix(hot.add(wide), foreground, smoothstep(2, 15, below));
    return cutoff.mul(fall).add(spill).mul(sideways);
  });
}

const _origin = new Vector3();
const _forward = new Vector3();
const _up = new Vector3();
const _right = new Vector3();

export class Headlights {
  readonly lights: SpotLight[] = [];
  private vehicle: VehicleLink | null = null;
  private on = false;
  private strength = 1;

  constructor(
    private readonly scene: Scene,
    private readonly beams: 1 | 2,
  ) {
    for (let i = 0; i < beams; i++) {
      const light = new SpotLight(new Color(1, 0.93, 0.82), 0, RANGE, HALF_CONE, 0.2, 2);
      light.name = beams === 1 ? 'Headlights' : i === 0 ? 'HeadlightLeft' : 'HeadlightRight';
      light.castShadow = false;
      (light as unknown as { colorNode: LooseNode }).colorNode = beamPattern(beams === 1 ? 1.25 : 1);
      scene.add(light, light.target);
      this.lights.push(light);
    }
  }

  get isOn(): boolean {
    return this.on;
  }

  attach(vehicle: VehicleLink | null): void {
    this.vehicle = vehicle;
    this.applyIntensity();
  }

  setOn(on: boolean): void {
    this.on = on;
    this.applyIntensity();
  }

  /** 1 = the default lamp output; an artistic multiplier */
  setStrength(strength: number): void {
    this.strength = Math.max(0, strength);
    this.applyIntensity();
  }

  /** world position and forward direction of the lamps' midpoint, for retro-reflectors */
  source(position: Vector3, direction: Vector3): boolean {
    const vehicle = this.vehicle;
    if (vehicle === null) return false;
    const m = vehicle.object.matrixWorld;
    _forward.setFromMatrixColumn(m, 0).normalize();
    _up.setFromMatrixColumn(m, 1).normalize();
    lampAnchor(vehicle, _forward, _up, position);
    direction.copy(_forward);
    return true;
  }

  /** follows the vehicle (call once per frame after its matrices are current) */
  update(): void {
    const vehicle = this.vehicle;
    if (vehicle === null) return;
    const m = vehicle.object.matrixWorld;
    _forward.setFromMatrixColumn(m, 0).normalize();
    _up.setFromMatrixColumn(m, 1).normalize();
    _right.setFromMatrixColumn(m, 2).normalize();
    lampAnchor(vehicle, _forward, _up, _origin);
    const drop = Math.tan((PITCH_DEG * Math.PI) / 180);
    this.lights.forEach((light, i) => {
      const side = this.beams === 1 ? 0 : (i === 0 ? -1 : 1) * vehicle.width * 0.36;
      light.position.copy(_origin).addScaledVector(_right, side);
      light.target.position.copy(light.position).addScaledVector(_forward, 10).addScaledVector(_up, -10 * drop);
      light.updateMatrixWorld();
      light.target.updateMatrixWorld();
    });
  }

  dispose(): void {
    for (const light of this.lights) {
      this.scene.remove(light, light.target);
      light.dispose();
    }
    this.lights.length = 0;
  }

  private applyIntensity(): void {
    const lit = this.on && this.vehicle !== null;
    // one merged light carries both lamps
    const each = lit ? LAMP_INTENSITY * this.strength * (this.beams === 1 ? 2 : 1) : 0;
    for (const light of this.lights) light.intensity = each;
  }
}
