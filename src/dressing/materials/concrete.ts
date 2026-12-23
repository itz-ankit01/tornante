/**
 * Concrete and kerb stone: kerbs, the dished drainage channel, sign and post footings, the
 * viaduct's footways. Triplanar in world space; grimy where tyres and water run, mossy low down.
 *
 * Kerbs and channels are where the eye goes beside the road, so they carry the most weathering:
 * dark joints with moss and grit in them every stone, black tyre scuffs low on the traffic face,
 * chipped arrises, rain streaks, and in the channel the joints of its units, silt along the
 * invert and moss creeping in from the edges.
 *
 * Geometry contract: `uv` = (across the part 0..1, metres along);
 * `aData` = (tone 0..1, kind (materials/kinds.ts), height above the road edge in metres, wear);
 * `uv1.x` = lamp light 0..1 on a tunnel walkway; on a kerb stone `uv1` = (metres along the stone,
 * its length).
 */
import { MeshStandardNodeMaterial, type UniformNode } from 'three/webgpu';
import { abs, float, min, mix, normalWorldGeometry, positionWorld, smoothstep, uniform, uv, vec2, vec3 } from 'three/tsl';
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
  const kerb = stone.add(is(CONCRETE_KIND.kerbConcrete));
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
  // ---- kerbs: each joint a dark line of grit and moss, the arrises chipped, the traffic face
  // scuffed black by tyres and streaked by rain
  const along = uv1();
  const toJoint = min(along.x, along.y.sub(along.x)).mul(kerb).add(float(1).sub(kerb));
  const jointNoise = grunge(vec2(uv().y.mul(0.37), 0.71));
  // (the gap is a centimetre; the dirt and shade either side of it carry it to the eye: seen along
  // the kerb from the road a narrower line foreshortens to nothing)
  const gap = float(1).sub(smoothstep(0.004, 0.014, toJoint)).mul(kerb);
  const joint = float(1).sub(smoothstep(0.01, mix(float(0.05), float(0.09), jointNoise.r), toJoint)).mul(kerb);
  color = mix(color, color.mul(vec3(0.42, 0.42, 0.38)), joint.mul(0.8));
  color = mix(color, mix(vec3(0.025, 0.023, 0.02), vec3(0.04, 0.052, 0.02), jointNoise.a), gap);
  rough = mix(rough, float(0.95), joint);
  const faceUp = saturate(normalWorldGeometry.y);
  const scuff = smoothstep(0.62, 0.8, grunge(vec2(uv().y.mul(0.9), height.mul(7).add(0.3))).g).mul(smoothstep(0.0, 0.03, height)).mul(float(1).sub(smoothstep(0.06, 0.1, height))).mul(float(1).sub(faceUp)).mul(kerb);
  color = mix(color, vec3(0.03, 0.03, 0.032), scuff.mul(0.75));
  rough = mix(rough, float(0.55), scuff.mul(0.5));
  const chip = smoothstep(0.78, 0.9, fine.r.mul(0.6).add(big.a.mul(0.4))).mul(smoothstep(0.08, 0.115, height)).mul(kerb);
  color = mix(color, color.mul(1.35).add(0.03), chip.mul(0.7));
  const rainStreak = smoothstep(0.66, 0.9, grunge(vec2(uv().y.mul(2.3), height.mul(0.6))).g).mul(float(1).sub(faceUp)).mul(kerb);
  color = mix(color, color.mul(0.72), rainStreak.mul(0.5));

  // ---- the channel: the joints of its precast units every metre, silt along the invert
  const unit = abs(uv().y.fract().sub(0.5));
  const unitJoint = smoothstep(0.488, 0.497, unit).mul(channel);
  const silt = float(1).sub(smoothstep(0.06, 0.3, abs(uv().x.sub(0.5)).add(big.r.sub(0.5).mul(0.2)))).mul(smoothstep(0.35, 0.7, big.r.mul(0.7).add(fine.r.mul(0.3)))).mul(channel);
  color = mix(color, mix(vec3(0.09, 0.075, 0.055), vec3(0.06, 0.058, 0.045), fine.a), silt.mul(0.75));
  rough = mix(rough, float(0.95), silt);
  color = mix(color, vec3(0.04, 0.038, 0.034), unitJoint.mul(0.8));

  // moss and leaf stain where it stays damp (in the joints, at the edges of the channel)
  const edges = smoothstep(0.32, 0.48, abs(uv().x.sub(0.5))).mul(channel);
  const moss = saturate(smoothstep(0.5, 0.8, big.r.add(fine.r.sub(0.5).mul(0.4))).mul(wear.add(0.2)).mul(float(1).sub(smoothstep(0.02, 0.2, height)).mul(0.7).add(0.3)).add(wet.mul(0.2)).add(joint.mul(0.12)).add(edges.mul(0.3)).sub(0.12)).mul(float(1).sub(gap));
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
