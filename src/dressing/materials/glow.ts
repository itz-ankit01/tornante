/**
 * Light the tunnel lamps throw on the carriageway: a thin additive sheet lying on the road
 * (the road's material is the world's, so the kit cannot light it from within). The amount of
 * light is worked out per vertex by elements/tunnel.ts; this only tints and adds it.
 *
 * Geometry contract: `aData.x` = lamp light 0..1.
 */
import { AdditiveBlending, MeshBasicNodeMaterial, type UniformNode } from 'three/webgpu';
import { uniform, vec3 } from 'three/tsl';
import { LAMP_COLOR } from './rock';
import { aData } from './tsl';

/** What worn asphalt gives back of the light that falls on it. */
const ROAD_ALBEDO = 0.1;

/** `lamp`: the brightness of the tunnel lamps' light, shared with the rock material. */
export function createGlowMaterial(lamp: UniformNode<'float'> = uniform(1)): MeshBasicNodeMaterial {
  const mat = new MeshBasicNodeMaterial({ transparent: true, depthWrite: false, blending: AdditiveBlending });
  mat.name = 'dressing/glow';
  mat.polygonOffset = true;
  mat.polygonOffsetFactor = -3;
  mat.polygonOffsetUnits = -3;
  mat.colorNode = vec3(LAMP_COLOR[0], LAMP_COLOR[1], LAMP_COLOR[2]).mul(aData().x).mul(lamp).mul(ROAD_ALBEDO);
  return mat;
}
