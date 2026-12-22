/**
 * Concrete and kerb stone: kerbs, the dished drainage channel, sign and post footings, the
 * viaduct's footways. Triplanar in world space; grimy where tyres and water run, mossy low down.
 *
 * Geometry contract: `uv` = (across the part 0..1, metres along);
 * `aData` = (tone 0..1, kind (materials/kinds.ts), height above the road edge in metres, wear);
 * `uv1.x` = lamp light 0..1 on a tunnel walkway.
 */
import { MeshStandardNodeMaterial, type UniformNode } from 'three/webgpu';
import { abs, float, mix, normalWorldGeometry, positionWorld, smoothstep, uniform, uv, vec2, vec3 } from 'three/tsl';
import { CONCRETE_KIND } from './kinds';
import { LAMP_COLOR } from './rock';
import { aData, grunge, luminance, saturate, triplanar, uv1, worldNormalToView, type F, type PbrMaps, type V3 } from './tsl';

/** `lamp`: the brightness of the tunnel lamps' light, shared with the rock material. */
export function createConcreteMaterial(maps: PbrMaps, lamp: UniformNode<'float'> = uniform(1)): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial();
  mat.name = 'dressing/concrete';
  const d = aData();
  const tone = d.x, kind = d.y, height = d.z;
  const is = (k: number): F => float(1).sub(smoothstep(0.4, 0.6, abs(kind.sub(k))));
  const stone = is(CONCRETE_KIND.kerbStone), channel = is(CONCRETE_KIND.channel), pipe = is(CONCRETE_KIND.pipe), enclosed = is(CONCRETE_KIND.enclosed);
  // a tunnel walkway carries its enclosure where other parts carry wear
  const wear = mix(d.w, float(0.6), enclosed);
  const enclosure = d.w.mul(enclosed);
  const p = positionWorld;
  const s = triplanar(maps, p, 0.9, 4);
  const big = grunge(p.xz.mul(0.11).add(p.y.mul(0.07)));
  const fine = grunge(p.xz.mul(2.9).add(p.y.mul(1.7)));

  let color: V3 = s.color.mul(mix(float(0.72), float(1.0), tone)).mul(mix(float(0.88), float(1.08), big.r));
  let rough: F = s.roughness;
  // kerb stone: a cool speckled granite rather than cast concrete
  const granite = mix(vec3(0.33, 0.335, 0.34), vec3(0.5, 0.5, 0.49), fine.a).mul(mix(float(0.8), float(1.1), tone));
  color = mix(color, mix(granite, vec3(luminance(color)), 0.3), stone.mul(0.85));
  rough = mix(rough, float(0.7), stone);

  // tyre dust and oil low on the traffic face; a dark damp line down the middle of a channel
  const grime = float(1).sub(smoothstep(0.0, 0.13, height)).mul(mix(float(0.45), float(1), big.a)).mul(wear.mul(0.6).add(0.5));
  color = mix(color, vec3(0.085, 0.08, 0.075), grime.mul(0.6));
  const invert = float(1).sub(smoothstep(0.08, 0.42, abs(uv().x.sub(0.5)))).mul(channel);
  const wet = invert.mul(mix(float(0.45), float(1), grunge(vec2(uv().y.mul(0.13), 0.3)).r));
  color = color.mul(mix(float(1), float(0.5), wet));
  rough = mix(rough, float(0.4), wet.mul(0.7));
  // moss and leaf stain where it stays damp
  const moss = saturate(smoothstep(0.5, 0.8, big.r.add(fine.r.sub(0.5).mul(0.4))).mul(wear.add(0.2)).mul(float(1).sub(smoothstep(0.02, 0.2, height)).mul(0.7).add(0.3)).add(wet.mul(0.2)).sub(0.12));
  color = mix(color, mix(vec3(0.09, 0.12, 0.04), vec3(0.2, 0.16, 0.07), fine.a), moss.mul(0.7));
  rough = mix(rough, float(0.95), moss);
  // drain pipes and weep holes: dark inside
  color = mix(color, vec3(0.03, 0.028, 0.026), pipe);
  // deep in a tunnel neither sky nor sun reaches: what the lamps light is the concrete as it is,
  // and to the scene's own lights it stops answering a few metres in
  const lampLit = color.mul(0.6);
  color = color.mul(float(1).sub(smoothstep(0.0, 0.55, enclosure)).mul(0.97).add(0.03));

  mat.colorNode = color;
  mat.roughnessNode = rough.clamp(0.3, 1);
  mat.metalnessNode = float(0);
  mat.aoNode = s.ao.mul(mix(float(1), float(0.08), enclosure));
  mat.emissiveNode = lampLit.mul(vec3(LAMP_COLOR[0], LAMP_COLOR[1], LAMP_COLOR[2])).mul(uv1().x.mul(enclosed)).mul(lamp);
  mat.normalNode = worldNormalToView(mix(s.normal, normalWorldGeometry, moss.mul(0.4)).normalize());
  return mat;
}
