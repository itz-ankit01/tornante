/**
 * Loose stone and earth on the ground: gravel shoulder strips beside the pavement, the apron of
 * scree at the foot of rock faces, and the dark soil that creeps from the lip of a cut onto the
 * ground behind it. Ribbons hug the terrain a couple of centimetres above it; their edges are
 * ragged and feathered (blended against noise) so no line shows where they end.
 *
 * Geometry contract: `uv` = world (x, z) in metres;
 * `aData` = (across 0 inner … 1 outer, end fade 0 at the ribbon's ends … 1, scree 0..1, kind: 0 shoulder, 1 apron, 2 soil).
 */
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { abs, float, min, mix, normalMap, smoothstep, texture, uv, vec3, vec4 } from 'three/tsl';
import { GRAVEL_KIND } from './kinds';
import { aData, grunge, luminance, saturate, unpackRG, type F, type PbrMaps, type V3 } from './tsl';

export function createGravelMaterial(gravel: PbrMaps, scree: PbrMaps): MeshStandardNodeMaterial {
  // blended, not cut out: loose stone thins away over the asphalt and into the verge
  const mat = new MeshStandardNodeMaterial({ transparent: true, depthWrite: false });
  mat.name = 'dressing/gravel';
  mat.polygonOffset = true;
  mat.polygonOffsetFactor = -2;
  mat.polygonOffsetUnits = -2;
  const d = aData();
  const across = d.x, ends = d.y, screeMix = d.z;
  const soil = float(1).sub(smoothstep(0.4, 0.6, abs(d.w.sub(GRAVEL_KIND.soil))));
  const w = uv();
  const g = { c: texture(gravel.diff, w.div(gravel.tile)), n: texture(gravel.nor, w.div(gravel.tile)), a: gravel.aoh ? texture(gravel.aoh, w.div(gravel.tile)) : null };
  const s = { c: texture(scree.diff, w.div(scree.tile)), n: texture(scree.nor, w.div(scree.tile)), a: scree.aoh ? texture(scree.aoh, w.div(scree.tile)) : null };
  const big = grunge(w.mul(0.083));
  const mid = grunge(w.mul(0.61));
  const t = saturate(screeMix.add(big.r.sub(0.5).mul(0.5).mul(screeMix)));

  // crushed limestone is nearly white when new: a shoulder is grey-brown with dust, oil and leaf mould
  const dusty = mix(g.c.rgb, vec3(luminance(g.c.rgb)), 0.2).mul(vec3(0.62, 0.59, 0.54));
  let color: V3 = mix(dusty, s.c.rgb.mul(vec3(0.8, 0.76, 0.7)), t);
  const nxy = mix(g.n.xy, s.n.xy, t);
  let rough: F = mix(g.n.z, s.n.z, t);
  const ao: F = mix(g.a ? g.a.x : float(1), s.a ? s.a.x : float(1), t);

  color = color.mul(mix(float(0.78), float(1.08), big.a));
  // darker and oilier against the asphalt, weeds and leaf stain creeping in from the verge
  const inner = float(1).sub(smoothstep(0, 0.3, across));
  color = mix(color, color.mul(0.6), inner.mul(0.6).mul(float(1).sub(t)));
  const verge = smoothstep(0.55, 1, across.add(mid.r.sub(0.5).mul(0.5)));
  color = mix(color, mix(vec3(0.16, 0.13, 0.07), vec3(0.13, 0.16, 0.06), mid.a), verge.mul(0.55));
  const stain = smoothstep(0.6, 0.85, big.r.mul(0.6).add(mid.r.mul(0.4)));
  color = mix(color, vec3(0.2, 0.13, 0.07), stain.mul(0.35));
  rough = mix(rough, float(0.95), verge.mul(0.5));
  // topsoil and leaf mould: dark, with only the grain of the stone showing through
  const earth = mix(vec3(0.1, 0.075, 0.05), vec3(0.21, 0.16, 0.095), mid.r).mul(luminance(s.c.rgb).mul(2.2).add(0.45));
  color = mix(color, earth, soil.mul(0.9));
  rough = mix(rough, float(0.96), soil);

  // ragged edges: fade both sides and both ends against noise
  const edge = min(min(across, float(1).sub(across)).mul(3.2), ends);
  const alpha = smoothstep(0.12, 0.62, edge.mul(1.5).add(mid.r.sub(0.5).mul(0.9)).add(mid.a.sub(0.5).mul(0.6)));

  // soil is a stain on the ground more than a layer over it: thinner, and in patches
  mat.colorNode = vec4(color, alpha.mul(mix(float(1), smoothstep(0.25, 0.7, big.r.mul(0.5).add(mid.a.mul(0.5))).mul(0.72), soil)));
  mat.roughnessNode = rough.clamp(0.4, 1);
  mat.metalnessNode = float(0);
  mat.aoNode = ao;
  mat.normalNode = normalMap(unpackRG(nxy, 1).mul(0.5).add(0.5), float(1));
  return mat;
}
