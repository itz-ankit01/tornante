/**
 * Loose stone and earth on the ground: gravel shoulder strips beside the pavement, the verge
 * strip of grit, soil and weeds along every bare paved edge, the apron of scree at the foot of
 * rock faces, and the dark soil that creeps from the lip of a cut onto the ground behind it.
 * Ribbons hug the terrain a couple of centimetres above it; their edges are ragged and feathered
 * (blended against noise) so no line shows where they end.
 *
 * The verge strip is what stops the asphalt ending at a ruler line: grit and dust thrown off by
 * the traffic over the last hand's breadth of asphalt, then dirty gravel and soil with leaves
 * blown into it, then weeds and grass creeping over it from the verge.
 *
 * Geometry contract: `uv` = world (x, z) in metres;
 * `aData` = (across 0 inner … 1 outer, end fade 0 at the ribbon's ends … 1, scree 0..1 — a verge
 * strip's width in metres —, kind: 0 shoulder, 1 apron, 2 soil, 3 verge).
 */
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { abs, float, min, mix, normalMap, smoothstep, texture, uv, vec3, vec4 } from 'three/tsl';
import { GRAVEL_KIND } from './kinds';
import { aData, grunge, luminance, saturate, unpackRG, type F, type PbrMaps, type V3 } from './tsl';

export function createGravelMaterial(gravel: PbrMaps, scree: PbrMaps, litter?: PbrMaps): MeshStandardNodeMaterial {
  // blended, not cut out: loose stone thins away over the asphalt and into the verge
  const mat = new MeshStandardNodeMaterial({ transparent: true, depthWrite: false });
  mat.name = 'dressing/gravel';
  mat.polygonOffset = true;
  mat.polygonOffsetFactor = -2;
  mat.polygonOffsetUnits = -2;
  const d = aData();
  const is = (k: number): F => float(1).sub(smoothstep(0.4, 0.6, abs(d.w.sub(k))));
  const soil = is(GRAVEL_KIND.soil), verge = is(GRAVEL_KIND.verge);
  const across = d.x, ends = d.y, screeMix = d.z.mul(float(1).sub(verge));
  const w = uv();
  const g = { c: texture(gravel.diff, w.div(gravel.tile)), n: texture(gravel.nor, w.div(gravel.tile)), a: gravel.aoh ? texture(gravel.aoh, w.div(gravel.tile)) : null };
  const s = { c: texture(scree.diff, w.div(scree.tile)), n: texture(scree.nor, w.div(scree.tile)), a: scree.aoh ? texture(scree.aoh, w.div(scree.tile)) : null };
  const big = grunge(w.mul(0.083));
  const mid = grunge(w.mul(0.61));
  const t = saturate(screeMix.add(big.r.sub(0.5).mul(0.5).mul(screeMix)));

  // dirty roadside gravel: grey-brown with dust, oil and leaf mould
  const dusty = mix(g.c.rgb, vec3(luminance(g.c.rgb)), 0.15).mul(vec3(0.97, 0.93, 0.86));
  let color: V3 = mix(dusty, s.c.rgb.mul(vec3(0.8, 0.76, 0.7)), t);
  let nxy = mix(g.n.xy, s.n.xy, t);
  let rough: F = mix(g.n.z, s.n.z, t);
  const ao: F = mix(g.a ? g.a.x : float(1), s.a ? s.a.x : float(1), t);

  color = color.mul(mix(float(0.8), float(1.1), big.a));
  // darker and oilier against the asphalt, weeds and leaf stain creeping in from the verge
  const inner = float(1).sub(smoothstep(0, 0.3, across));
  color = mix(color, color.mul(0.72), inner.mul(0.5).mul(float(1).sub(t)).mul(float(1).sub(verge)));
  const outer = smoothstep(0.5, 1, across.add(mid.r.sub(0.5).mul(0.5)));
  const weeds = mix(vec3(0.075, 0.07, 0.035), vec3(0.07, 0.095, 0.03), mid.a).mul(mix(float(0.75), float(1.3), luminance(g.c.rgb).mul(5)));
  color = mix(color, weeds, outer.mul(mix(float(0.5), float(0.7), verge)));
  const stain = smoothstep(0.6, 0.85, big.r.mul(0.6).add(mid.r.mul(0.4)));
  color = mix(color, vec3(0.1, 0.075, 0.045), stain.mul(0.3));
  rough = mix(rough, float(0.95), outer.mul(0.5));

  // the verge: grit and dust over the asphalt's last few centimetres, soil showing through further
  // out, leaves blown in and caught
  const dust = float(1).sub(smoothstep(0.08, 0.38, across.add(mid.r.sub(0.5).mul(0.3))));
  color = mix(color, color.mul(vec3(0.84, 0.8, 0.74)), verge);
  color = mix(color, color.mul(vec3(1.18, 1.12, 1.02)), dust.mul(0.5).mul(verge));
  const earthy = smoothstep(0.3, 0.7, big.r.mul(0.5).add(mid.a.mul(0.3)).add(across.mul(0.45)));
  color = mix(color, vec3(0.06, 0.047, 0.033).mul(mix(float(0.8), float(1.3), luminance(g.c.rgb).mul(5))), earthy.mul(0.6).mul(verge));
  if (litter) {
    const l = texture(litter.diff, w.div(litter.tile).add(0.29));
    const shape = luminance(l.rgb).sub(0.05).mul(7).clamp(0, 1);
    const clumps = smoothstep(0.42, 0.72, big.r.mul(0.6).add(mid.r.mul(0.4)));
    const leaves = smoothstep(0.88, 0.98, shape.mul(0.55).add(clumps.mul(0.55)).add(across.mul(0.2))).mul(verge.add(float(1).sub(verge).mul(0.5)));
    color = mix(color, mix(l.rgb, vec3(luminance(l.rgb)), 0.3).mul(0.78), leaves);
    rough = mix(rough, float(0.86), leaves);
    nxy = mix(nxy, texture(litter.nor, w.div(litter.tile).add(0.29)).xy, leaves.mul(0.7));
  }

  // topsoil and leaf mould: dark, with only the grain of the stone showing through
  const earth = mix(vec3(0.1, 0.075, 0.05), vec3(0.21, 0.16, 0.095), mid.r).mul(luminance(s.c.rgb).mul(2.2).add(0.45));
  color = mix(color, earth, soil.mul(0.9));
  rough = mix(rough, float(0.96), soil);

  // ragged edges: fade both sides and both ends against noise
  const edge = min(min(across, float(1).sub(across)).mul(3.2), ends);
  const alphaStrip = smoothstep(0.12, 0.62, edge.mul(1.5).add(mid.r.sub(0.5).mul(0.9)).add(mid.a.sub(0.5).mul(0.6)));
  // a verge thins out over the asphalt in a broken line (grit, not paint), and runs out into the
  // grass in tongues
  const vIn = smoothstep(0.02, 0.3, across.add(mid.r.sub(0.5).mul(0.34)).add(g.c.g.sub(0.12).mul(0.6)));
  const vOut = float(1).sub(smoothstep(0.62, 0.98, across.add(big.r.sub(0.5).mul(0.5)).add(mid.a.sub(0.5).mul(0.25))));
  const alphaVerge = vIn.mul(vOut).mul(smoothstep(0, 0.6, ends));
  const alpha = mix(alphaStrip, alphaVerge, verge);

  // soil is a stain on the ground more than a layer over it: thinner, and in patches
  mat.colorNode = vec4(color, alpha.mul(mix(float(1), smoothstep(0.25, 0.7, big.r.mul(0.5).add(mid.a.mul(0.5))).mul(0.72), soil)));
  mat.roughnessNode = rough.clamp(0.4, 1);
  mat.metalnessNode = float(0);
  mat.aoNode = ao;
  mat.normalNode = normalMap(unpackRG(nxy, 1).mul(0.5).add(0.5), float(1));
  return mat;
}
