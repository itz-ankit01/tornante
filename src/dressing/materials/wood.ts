/**
 * Fallen branches: the scan's own bark, lichen and broken ends (albedo with its ambient occlusion
 * baked in, normals and roughness), darkened a little where the wood is wet and varied from
 * branch to branch.
 *
 * Geometry contract (elements/clutter.ts): `uv` = the scan's unwrap; `aData` = (tone 0..1, 0, 0, kind).
 */
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { float, mix, normalMap, positionWorld, texture, uv, vec3 } from 'three/tsl';
import { aData, grunge, luminance, unpackRG, type PbrMaps } from './tsl';

export function createWoodMaterial(maps: PbrMaps): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial();
  mat.name = 'dressing/wood';
  const tone = aData().x;
  const c = texture(maps.diff, uv()).rgb;
  const nr = texture(maps.nor, uv());
  const blot = grunge(positionWorld.xz.mul(1.7).add(positionWorld.y.mul(0.9)));
  // a branch that has lain a season in the open is bleached: the scan is of fresh, damp wood.
  // Some greyer and drier, some darker.
  const bleached = mix(c, vec3(luminance(c)), 0.45).mul(vec3(2.7, 2.6, 2.45));
  let color = bleached.mul(mix(vec3(0.8, 0.79, 0.78), vec3(1.14, 1.1, 1.02), tone));
  color = color.mul(mix(float(0.86), float(1.08), blot.r));
  mat.colorNode = color;
  mat.roughnessNode = mix(nr.z, float(0.9), 0.4).clamp(0.5, 1);
  mat.metalnessNode = float(0);
  mat.normalNode = normalMap(unpackRG(nr.xy, 1).mul(0.5).add(0.5), float(1.2));
  return mat;
}
