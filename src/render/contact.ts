/**
 * The car's contact shadow: how much of the sky the car hides from the road under and around
 * it, computed from the car's box for every pixel instead of from a shadow map. At dusk nearly
 * all light is skylight, so this is what seats the car on the road: a dark core under the floor
 * and a soft falloff that reaches a little less than a metre beyond the body. The sun's own
 * shadow still comes from the cascades.
 *
 * `occlusion(worldPosition)` returns the share of ambient light that is left (1 = untouched).
 * It only darkens surfaces at or below the car's floor, so the body does not shade itself.
 */
import { Matrix4, type UniformNode, Vector3 } from 'three/webgpu';
import { float, length, max, min, smoothstep, uniform, vec2, vec4 } from 'three/tsl';
import type { VehicleLink } from './headlights';
import type { LooseNode } from './tsl-extras';

export interface ContactShadowUniforms {
  /** 0 = off, 1 = the car hides the sky completely under its floor */
  readonly strength: UniformNode<'float'>;
  /** metres the falloff reaches beyond the body */
  readonly reach: UniformNode<'float'>;
}

export interface ContactShadow {
  readonly uniforms: ContactShadowUniforms;
  /** share of ambient light left at a world position (a float node, 0..1) */
  occlusion(worldPosition: LooseNode): LooseNode;
  /** follows the vehicle (call once per frame); null switches the shadow off */
  update(vehicle: VehicleLink | null): void;
}

const _inverse = new Matrix4();

export function createContactShadow(): ContactShadow {
  const uniforms: ContactShadowUniforms = { strength: uniform(0.9), reach: uniform(0.85) };
  const worldToVehicle = uniform(new Matrix4());
  /** x: half length, y: floor height above the road, z: half width */
  const box = uniform(new Vector3(2.3, 0.14, 0.95));
  const centerOffset = uniform(0);
  /** local y of the road under the tyres */
  const groundOffset = uniform(0);
  const active = uniform(0);

  return {
    uniforms,
    occlusion(worldPosition: LooseNode): LooseNode {
      const local = worldToVehicle.mul(vec4(worldPosition, 1)).xyz;
      // signed distance to the body's footprint, a rectangle with rounded corners
      const corner = float(0.35);
      const half = vec2(box.x, box.z).sub(corner);
      const q = vec2(local.x.sub(centerOffset), local.z).abs().sub(half);
      const outside = length(max(q, 0)).add(min(max(q.x, q.y), 0)).sub(corner);
      const core = float(1).sub(smoothstep(-0.3, 0.06, outside));
      const fringe = float(1).sub(smoothstep(0, uniforms.reach, outside));
      const hidden = max(core.mul(0.94), fringe.mul(fringe).mul(0.6));
      const height = local.y.sub(groundOffset);
      // surfaces above the floor (the body itself, a kerb beside the sill) are not under the car
      const below = float(1).sub(smoothstep(box.y.mul(0.7), box.y.add(0.22), height));
      // and nothing far below it either (a road under a viaduct)
      const near = float(1).sub(smoothstep(0.6, 1.4, height.negate()));
      return float(1).sub(hidden.mul(below).mul(near).mul(uniforms.strength).mul(active));
    },
    update(vehicle: VehicleLink | null): void {
      if (vehicle === null) {
        active.value = 0;
        return;
      }
      active.value = 1;
      _inverse.copy(vehicle.object.matrixWorld).invert();
      worldToVehicle.value.copy(_inverse);
      box.value.set(vehicle.length / 2, vehicle.groundClearance ?? 0.14, vehicle.width / 2);
      centerOffset.value = vehicle.centerOffset ?? 0;
      groundOffset.value = vehicle.groundOffset ?? 0;
    },
  };
}
