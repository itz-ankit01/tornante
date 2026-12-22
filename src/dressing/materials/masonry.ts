/**
 * Built stone: dry-stone walls, mortared retaining walls and the ashlar of the viaduct and the
 * tunnel portal — one material class, three texture sets. Stones are UV-mapped in metres so
 * courses run level; weathering is layered on top and never repeats at the scale of a stone:
 *
 * - tone per panel, and broad patches several metres across (two samples of the grunge texture
 *   at unrelated scales and turned against each other, so neither shows its period);
 * - dark drips hanging from every edge that sheds water — the top of a wall, the string course,
 *   the impost at the springing of an arch — and a heavy stain below each water spout;
 * - pale lime where water has carried it out of the joints, most of all under arches;
 * - damp and shade where the sky never reaches (the underside of an arch, a pier's face beneath it);
 * - moss rooted in the joints and thick at the foot, lichen on the faces that take the weather.
 *
 * Geometry contract: `uv` in metres (u along the wall or round an arch, v up or radial);
 * `aData` = (tone 0..1, depth below the top edge in metres, moss 0..1, kind: 0 wall, 1 arch ring,
 * 2 dressed stone (copings, string courses), 3 soffit, 4 wall under an arch);
 * `uv1` = (wet from a spout above 0..1, metres below the impost or 0 where there is none).
 */
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { abs, float, fract, mix, normalMap, smoothstep, step, texture, uv, vec2, vec3 } from 'three/tsl';
import { MASONRY_KIND } from './kinds';
import { aData, grunge, luminance, saturate, unpackRG, uv1, type F, type PbrMaps, type V3 } from './tsl';

export interface MasonryOptions {
  name: string;
  /** multiplies the albedo (sets differ in exposure) */
  tint?: readonly [number, number, number];
  /** strength of the normal map */
  normal?: number;
  /** how readily moss takes (dry-stone walls are mossier than a viaduct in the sun) */
  moss?: number;
  /** length of the stones of rings and dressed courses, metres */
  jointSpacing?: number;
  /** how dark the joints between stones are drawn from the height map, 0..1 */
  joints?: number;
}

export function createMasonryMaterial(maps: PbrMaps, opts: MasonryOptions): MeshStandardNodeMaterial {
  const mat = new MeshStandardNodeMaterial();
  mat.name = `dressing/${opts.name}`;
  const d = aData();
  const tone = d.x, depth = d.y, mossIn = d.z, kind = d.w;
  const is = (k: number): F => float(1).sub(smoothstep(0.4, 0.6, abs(kind.sub(k))));
  const ring = is(MASONRY_KIND.ring), dressed = is(MASONRY_KIND.dressed), soffit = is(MASONRY_KIND.soffit), under = is(MASONRY_KIND.under);
  const spout = uv1().x, belowImpost = uv1().y;
  const m = uv();
  const st = m.div(maps.tile);
  const c = texture(maps.diff, st);
  const nr = texture(maps.nor, st);
  const aoh = maps.aoh ? texture(maps.aoh, st) : null;
  const ao: F = aoh ? aoh.x : float(1);
  const height: F = aoh ? aoh.y : float(0.5);
  const tint = opts.tint ?? [1, 1, 1];

  // two looks at the grunge, at scales with no common measure and turned 37° against each other
  const big = grunge(m.mul(0.043).add(vec2(0.3, 0.6)));
  const turned = vec2(m.x.mul(0.8).sub(m.y.mul(0.6)), m.x.mul(0.6).add(m.y.mul(0.8)));
  const mid = grunge(turned.mul(0.117).add(vec2(0.71, 0.19)));
  const fine = grunge(m.mul(0.61));
  let color: V3 = c.rgb.mul(vec3(tint[0], tint[1], tint[2])).mul(mix(float(0.82), float(1.1), tone));
  color = color.mul(mix(float(0.78), float(1.14), big.r)).mul(mix(float(0.9), float(1.08), mid.r));
  // warmer and cooler stretches of wall
  color = mix(color.mul(vec3(1.05, 1.0, 0.93)), color.mul(vec3(0.95, 0.98, 1.03)), mid.a);
  let rough: F = nr.z;

  // the joints between stones: in shadow, and where the dirt sits
  const inJoint = float(1).sub(smoothstep(0.2, 0.5, height));
  color = color.mul(mix(float(1), float(0.62), inJoint.mul(opts.joints ?? 0.5)));

  // dressed courses and arch rings: cut stone, paler and smoother, with regular joints
  const spacing = opts.jointSpacing ?? 0.45;
  const cut = saturate(ring.add(dressed));
  color = mix(color, mix(color, vec3(luminance(color)), 0.25).mul(1.1), cut);
  const along = abs(fract(m.x.div(spacing).add(0.5)).sub(0.5)).mul(spacing);
  const joint = float(1).sub(smoothstep(0.004, 0.022, along)).mul(cut);
  color = color.mul(mix(float(1), float(0.4), joint));
  rough = mix(rough, float(0.95), joint);

  // ---- water: dark drips below every edge that sheds it, heavy below a spout
  const drips = grunge(vec2(m.x.mul(0.55), m.y.mul(0.045)));
  const wide = grunge(vec2(m.x.mul(0.13).add(0.4), m.y.mul(0.021)));
  const streak = smoothstep(0.5, 0.8, drips.g).mul(mix(float(0.35), float(1), wide.g));
  // from the top edge (a coping, a string course): strongest just under it
  const hang = smoothstep(4.5, 0, depth).mul(0.75).add(0.25);
  // from the impost at the springing of an arch
  const hang2 = step(0.0005, belowImpost).mul(smoothstep(3.6, 0.0, belowImpost));
  const stain = saturate(streak.mul(hang.add(hang2.mul(0.9))).mul(mix(float(0.4), float(1), big.a)).add(spout.mul(smoothstep(7.5, 0.3, depth)).mul(drips.g.mul(0.5).add(0.6))));
  color = mix(color, color.mul(vec3(0.4, 0.385, 0.37)), stain.mul(0.78));
  rough = mix(rough, float(0.6), spout.mul(0.5));
  const lime = smoothstep(0.7, 0.92, drips.r.mul(0.5).add(fine.r.mul(0.5))).mul(soffit.mul(0.8).add(under.mul(0.35)).add(stain.mul(0.25)));
  color = mix(color, vec3(0.72, 0.71, 0.66), lime.mul(0.55));
  // the underside of an arch never dries, and the faces beneath it see little sky
  const shelter = saturate(soffit.add(under.mul(0.8)));
  color = color.mul(mix(float(1), float(0.66), shelter));
  rough = mix(rough, float(0.62), soffit.mul(fine.r));

  // ---- moss: first in the joints (low in the height map), then over the faces where it is asked for
  const mossAmount = opts.moss ?? 1;
  const patch = mid.r.mul(0.6).add(fine.r.mul(0.4));
  const moss = saturate(mossIn.mul(1.5).mul(inJoint.mul(0.7).add(0.5)).add(inJoint.mul(0.22)).add(patch.sub(0.6).mul(1.2).mul(mossIn.add(0.25))).add(spout.mul(0.25)).sub(0.2)).mul(mossAmount);
  color = mix(color, mix(vec3(0.075, 0.11, 0.03), vec3(0.19, 0.21, 0.06), fine.a), moss.mul(0.88));
  rough = mix(rough, float(0.96), moss);
  // lichen: pale crusts on open stone
  const lichen = smoothstep(0.72, 0.88, grunge(turned.mul(0.43).add(0.3)).r).mul(float(1).sub(moss)).mul(float(1).sub(stain)).mul(float(1).sub(shelter));
  color = mix(color, mix(vec3(0.56, 0.56, 0.47), vec3(0.5, 0.45, 0.22), fine.a), lichen.mul(0.28));

  mat.colorNode = color;
  mat.roughnessNode = rough.clamp(0.35, 1);
  mat.metalnessNode = float(0);
  mat.aoNode = ao.mul(mix(float(1), float(0.55), shelter)).mul(mix(float(1), float(0.8), inJoint));
  const strength = opts.normal ?? 1;
  mat.normalNode = normalMap(unpackRG(nr.xy, 1).mul(0.5).add(0.5), mix(float(strength), float(strength * 0.45), saturate(moss.add(dressed.mul(0.5)))));
  return mat;
}
