/**
 * Heaps of fallen leaves: a CC0 leaf-litter scan on low mounded meshes. The heap is solid where
 * the leaves lie deep and breaks up toward its edge along the scan's own height map — the leaves
 * lying on top are the last to go — so the outline is made of leaf shapes, not of a soft blob or
 * a straight cut.
 *
 * Opaque and alpha-tested (it writes depth, so ambient occlusion and temporal anti-aliasing treat
 * it like any other solid thing on the ground).
 *
 * Geometry contract (elements/clutter.ts): `uv` = world (x, z) in metres;
 * `aData` = (cover 0 edge … 1 deep, thickness in metres, tint 0..1, damp 0..1).
 */
import { MeshStandardNodeMaterial, type Node } from 'three/webgpu';
import { float, mix, normalMap, smoothstep, texture, uv, vec2, vec3 } from 'three/tsl';
import { aData, grunge, luminance, unpackRG, type F, type PbrMaps, type V3 } from './tsl';

/** `leafTint`: the same linear multiplier the loose leaves take (materials/foliage.ts), so a heap matches what lies round it. */
export function createLitterMaterial(maps: PbrMaps, leafTint?: Node): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial({ alphaTest: 0.5 });
  mat.name = 'dressing/litter';
  // the thin edge of a heap lies on the surface under it
  mat.polygonOffset = true;
  mat.polygonOffsetFactor = -1;
  mat.polygonOffsetUnits = -2;
  const d = aData();
  const cover = d.x, thickness = d.y, tint = d.z, damp = d.w;
  const w = uv();
  // a turn of the scan per heap would need a matrix: an offset is enough to stop heaps matching
  const st = w.div(maps.tile).add(vec2(tint.mul(3.7), tint.mul(1.9)));
  const c = texture(maps.diff, st).rgb;
  const nr = texture(maps.nor, st);
  const aoh = maps.aoh ? texture(maps.aoh, st) : null;
  const height: F = aoh ? aoh.y : luminance(c).mul(1.6);
  const ao: F = aoh ? aoh.x : float(1);
  const big = grunge(w.mul(0.17));
  const fine = grunge(w.mul(1.3).add(0.31));

  // ---- where the heap is: sure in the deep, leaf by leaf at the edge
  const a = cover.mul(1.35).sub(0.42).add(height.sub(0.5).mul(1.5)).add(fine.r.sub(0.5).mul(0.9)).add(big.g.sub(0.5).mul(0.6));
  mat.opacityNode = smoothstep(0.4, 0.6, a);

  // ---- colour: the scan's own coppers and browns; a heap differs a little from its neighbour,
  // and the leaves at the thin edge and in the wet are darker
  // (a shade browner and duller than the scan: last month's leaves, not this morning's)
  let color: V3 = mix(c, vec3(luminance(c)), 0.42).mul(mix(vec3(1.02, 0.98, 0.9), vec3(0.9, 0.94, 0.95), tint));
  color = color.mul(mix(float(0.82), float(1.14), big.r));
  const thin = float(1).sub(smoothstep(0.004, 0.03, thickness));
  color = color.mul(mix(float(1), float(0.8), thin));
  if (leafTint) color = color.mul(leafTint as V3);
  color = mix(color, color.mul(vec3(0.6, 0.56, 0.52)), damp.mul(mix(float(0.5), float(1), big.a)));

  mat.colorNode = color;
  mat.roughnessNode = mix(nr.z.clamp(0.55, 1), float(0.45), damp.mul(0.5));
  mat.metalnessNode = float(0);
  mat.aoNode = ao.mul(mix(float(0.72), float(1), smoothstep(0.2, 0.9, height)));
  mat.normalNode = normalMap(unpackRG(nr.xy, 1).mul(0.5).add(0.5), float(1.25));
  return mat;
}
